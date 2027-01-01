import { isSafeLink, markdownToDocument } from '@notnote/editor';
import type { EditorDocument, EditorNode } from '@notnote/editor';
import { formatFileSize } from '../file-client.js';

export const MAX_MARKDOWN_FILES = 50;
export const MAX_MARKDOWN_FILE_BYTES = 1_048_576;

export interface MarkdownImportInput {
  readonly name: string;
  readonly size: number;
  /** Missing when the file is not a `.md` file, too large, or could not be read. */
  readonly bytes?: Uint8Array;
}

export interface MarkdownImportUnsupported {
  readonly kind: string;
  readonly count: number;
}

export interface MarkdownImportReadyFile {
  readonly name: string;
  readonly title: string;
  readonly document: EditorDocument;
  readonly unsupported: readonly MarkdownImportUnsupported[];
}

export type MarkdownImportRefusalReason =
  'not_markdown' | 'too_large' | 'not_utf8' | 'unreadable' | 'too_many' | 'conversion_failed';

export type MarkdownImportPlannedFile =
  | { readonly ok: true; readonly file: MarkdownImportReadyFile }
  | {
      readonly ok: false;
      readonly name: string;
      readonly reason: MarkdownImportRefusalReason;
      readonly message: string;
    };

export interface MarkdownImportPlan {
  /** Set when the whole selection is refused before any file is read or created. */
  readonly batchError: string | null;
  readonly files: readonly MarkdownImportPlannedFile[];
}

export interface MarkdownImportLimits {
  readonly maxFiles?: number;
  readonly maxBytes?: number;
}

export interface MarkdownImportAsyncPlan {
  readonly batchError: string | null;
  /** The files planned before cancellation; the rest were not started. */
  readonly files: readonly MarkdownImportPlannedFile[];
  readonly cancelled: boolean;
}

export interface MarkdownImportAsyncPlanOptions {
  readonly signal?: AbortSignal;
  /** Lets the caller yield to the browser or tests between planning steps. */
  readonly yieldControl?: () => Promise<void>;
}

type PreparedMarkdownFile =
  | { readonly ok: false; readonly entry: MarkdownImportPlannedFile }
  | { readonly ok: true; readonly name: string; readonly text: string };

const TITLE_LIMIT = 500;

function finiteLimit(value: number | undefined, max: number): number {
  return value === undefined || !Number.isFinite(value) ? max : Math.min(value, max);
}

const MAX_PARENTHESES = 32;
const URL_IN_BRACKETS = /<[a-z][a-z0-9+.-]{1,31}:[^\s<>]*>/iy;
const EMAIL_IN_BRACKETS = /<[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+>/iy;
const TAG = /<[a-z][^<>]*>/iy;

interface MarkdownTarget {
  readonly url: string;
  readonly end: number;
}

function isAsciiPunctuation(char: string): boolean {
  if (char === '') return false;
  const code = char.charCodeAt(0);
  return (
    (code >= 33 && code <= 47) ||
    (code >= 58 && code <= 64) ||
    (code >= 91 && code <= 96) ||
    (code >= 123 && code <= 126)
  );
}

function isEntityDigit(char: string, hex: boolean): boolean {
  const code = char.charCodeAt(0);
  if (code >= 48 && code <= 57) return true;
  if (!hex) return false;
  return (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function entityEnd(text: string, start: number): number {
  let pos = start + 1;
  if (text.charAt(pos) === '#') {
    pos += 1;
    const hex = text.charAt(pos) === 'x' || text.charAt(pos) === 'X';
    if (hex) pos += 1;
    const digitsStart = pos;
    const maxDigits = hex ? 6 : 7;
    while (pos - digitsStart < maxDigits && isEntityDigit(text.charAt(pos), hex)) pos += 1;
    if (pos === digitsStart) return -1;
    return text.charAt(pos) === ';' ? pos + 1 : -1;
  }
  for (const name of ['amp;', 'lt;', 'gt;', 'quot;']) {
    if (text.startsWith(name, pos)) return pos + name.length;
  }
  return -1;
}

function decodeEntity(entity: string): string {
  if (entity === '&amp;') return '&';
  if (entity === '&lt;') return '<';
  if (entity === '&gt;') return '>';
  if (entity === '&quot;') return '"';
  const body = entity.slice(2, -1);
  const hex = body.charAt(0) === 'x' || body.charAt(0) === 'X';
  const code = hex ? Number.parseInt(body.slice(1), 16) : Number.parseInt(body, 10);
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\ufffd';
  return String.fromCodePoint(code);
}

function unescapeMarkdown(text: string): string {
  let out = '';
  let pos = 0;
  while (pos < text.length) {
    const char = text.charAt(pos);
    if (char === '\\' && isAsciiPunctuation(text.charAt(pos + 1))) {
      out += text.charAt(pos + 1);
      pos += 2;
      continue;
    }
    if (char === '&') {
      const end = entityEnd(text, pos);
      if (end > 0) {
        out += decodeEntity(text.slice(pos, end));
        pos = end;
        continue;
      }
    }
    out += char;
    pos += 1;
  }
  return out;
}

function runLength(text: string, start: number): number {
  const char = text.charAt(start);
  let end = start;
  while (end < text.length && text.charAt(end) === char) end += 1;
  return end - start;
}

function trimRightBlank(text: string): string {
  let end = text.length;
  while (end > 0) {
    const char = text.charAt(end - 1);
    if (char !== ' ' && char !== '\t') break;
    end -= 1;
  }
  return text.slice(0, end);
}

function isDivider(text: string): boolean {
  const marker = text.charAt(0);
  if (marker !== '-' && marker !== '*' && marker !== '_') return false;
  let count = 0;
  for (let pos = 0; pos < text.length; pos += 1) {
    const char = text.charAt(pos);
    if (char === marker) count += 1;
    else if (char !== ' ' && char !== '\t') return false;
  }
  return count >= 3;
}

function isHeading(text: string): boolean {
  if (text.charAt(0) !== '#') return false;
  let level = 0;
  while (text.charAt(level) === '#') level += 1;
  if (level > 6) return false;
  const next = text.charAt(level);
  return next === '' || next === ' ' || next === '\t';
}

function listMarker(
  text: string,
): { readonly length: number; readonly interrupts: boolean } | null {
  let length = 0;
  while (length < 9 && length < text.length) {
    const char = text.charAt(length);
    if (char < '0' || char > '9') break;
    length += 1;
  }
  const ordered = length > 0;
  const mark = text.charAt(length);
  if (ordered ? mark !== '.' && mark !== ')' : mark !== '-' && mark !== '*' && mark !== '+') {
    return null;
  }
  length += 1;
  const next = text.charAt(length);
  if (next !== '' && next !== ' ' && next !== '\t') return null;
  const isOne = !ordered || Number(text.slice(0, length - 1)) === 1;
  return { length, interrupts: isOne && trimRightBlank(text).length > length };
}

function stripListPadding(text: string): string {
  if (text === '') return '';
  let columns = 0;
  let offset = 0;
  while (offset < text.length) {
    const char = text.charAt(offset);
    if (char === ' ') {
      columns += 1;
      offset += 1;
    } else if (char === '\t') {
      columns += 4 - (columns % 4);
      offset += 1;
    } else {
      break;
    }
  }
  if (columns === 0) return text;
  if (columns <= 4) return text.slice(offset);
  return text.slice(1);
}

function stripContainers(input: string, hasOpenParagraph: boolean): string {
  let text = input;
  let blockStarted = !hasOpenParagraph;
  for (let depth = 0; depth < 100; depth += 1) {
    if (isDivider(text)) break;
    if (text.startsWith('>')) {
      text = text.slice(1);
      if (text.charAt(0) === ' ' || text.charAt(0) === '\t') text = text.slice(1);
      blockStarted = true;
      continue;
    }
    const marker = listMarker(text);
    if (marker === null) break;
    if (!blockStarted && !marker.interrupts) break;
    text = stripListPadding(text.slice(marker.length));
    blockStarted = true;
  }
  return text;
}

function fenceOpening(text: string): { readonly char: string; readonly length: number } | null {
  const char = text.charAt(0);
  if (char !== '`' && char !== '~') return null;
  const length = runLength(text, 0);
  if (length < 3) return null;
  if (char === '`' && text.slice(length).includes('`')) return null;
  return { char, length };
}

function closesFence(
  text: string,
  fence: { readonly char: string; readonly length: number },
): boolean {
  if (text.charAt(0) !== fence.char) return false;
  const length = runLength(text, 0);
  if (length < fence.length) return false;
  return trimRightBlank(text).length === length;
}

function equationKind(text: string): 'open' | 'single' | null {
  const trimmed = trimRightBlank(text);
  if (trimmed === '$$') return 'open';
  if (!trimmed.startsWith('$$') || trimmed.indexOf('$$', 2) !== trimmed.length - 2) return null;
  return trimmed.slice(2, -2).trim() === '' ? null : 'single';
}

class UnsafeLinkScanner {
  private pos = 0;
  private dropped = 0;
  private readonly brackets: { readonly image: boolean }[] = [];
  private inactiveBrackets = 0;
  private backticks: Map<number, { readonly starts: number[]; next: number }> | null = null;

  constructor(private readonly source: string) {}

  scan(): number {
    while (this.pos < this.source.length) this.readNext();
    return this.dropped;
  }

  private readNext(): void {
    const { source } = this;
    const char = source.charAt(this.pos);
    switch (char) {
      case '\\': {
        const next = source.charAt(this.pos + 1);
        if (next === '\n' || isAsciiPunctuation(next)) this.pos += 2;
        else this.pos += 1;
        return;
      }
      case '`':
        this.readCode();
        return;
      case '!':
        if (source.charAt(this.pos + 1) === '[') {
          this.brackets.push({ image: true });
          this.pos += 2;
        } else {
          this.pos += 1;
        }
        return;
      case '[':
        this.brackets.push({ image: false });
        this.pos += 1;
        return;
      case ']':
        this.closeBracket();
        return;
      case '<':
        if (this.readAngleBrackets()) return;
        this.pos += 1;
        return;
      default:
        this.pos += 1;
    }
  }

  private readCode(): void {
    const length = runLength(this.source, this.pos);
    const start = this.pos + length;
    const end = this.findBackticks(length, start);
    if (end < 0) {
      this.pos = start;
      return;
    }
    this.pos = end + length;
  }

  private findBackticks(length: number, from: number): number {
    const { source } = this;
    if (this.backticks === null) {
      this.backticks = new Map();
      let start = source.indexOf('`', from);
      while (start >= 0) {
        const size = runLength(source, start);
        const runs = this.backticks.get(size);
        if (runs === undefined) this.backticks.set(size, { starts: [start], next: 0 });
        else runs.starts.push(start);
        start = source.indexOf('`', start + size);
      }
    }
    const runs = this.backticks.get(length);
    if (runs === undefined) return -1;
    while ((runs.starts[runs.next] ?? from) < from) runs.next += 1;
    return runs.starts[runs.next] ?? -1;
  }

  private closeBracket(): void {
    const { source } = this;
    const bracket = this.brackets.pop();
    const depth = this.brackets.length;
    const isActive = bracket !== undefined && (bracket.image || depth >= this.inactiveBrackets);
    this.inactiveBrackets = Math.min(this.inactiveBrackets, depth);
    const target =
      isActive && source.charAt(this.pos + 1) === '(' ? this.readTarget(this.pos + 2) : null;
    if (bracket === undefined || target === null) {
      this.pos += 1;
      return;
    }
    this.pos = target.end;
    if (!bracket.image) this.inactiveBrackets = depth;
    if (!isSafeLink(target.url)) this.dropped += 1;
  }

  private readTarget(start: number): MarkdownTarget | null {
    const { source } = this;
    const urlStart = this.skipSpace(start);
    const urlEnd = this.findUrlEnd(urlStart);
    if (urlEnd < 0) return null;
    let pos = this.skipSpace(urlEnd);
    if (pos > urlEnd && source.charAt(pos) !== ')') {
      pos = this.findTitleEnd(pos);
      if (pos < 0) return null;
      pos = this.skipSpace(pos);
    }
    if (source.charAt(pos) !== ')') return null;
    const raw = source.slice(urlStart, urlEnd);
    const url = unescapeMarkdown(raw.startsWith('<') ? raw.slice(1, -1) : raw);
    return { url, end: pos + 1 };
  }

  private skipSpace(start: number): number {
    const { source } = this;
    let pos = start;
    for (;;) {
      const char = source.charAt(pos);
      if (char === ' ' || char === '\t' || char === '\n') pos += 1;
      else return pos;
    }
  }

  private findUrlEnd(start: number): number {
    const { source } = this;
    const inBrackets = source.charAt(start) === '<';
    let depth = 0;
    for (let pos = inBrackets ? start + 1 : start; pos < source.length; pos += 1) {
      const char = source.charAt(pos);
      if (char === '\\' && isAsciiPunctuation(source.charAt(pos + 1))) {
        pos += 1;
      } else if (inBrackets) {
        if (char === '>') return pos + 1;
        if (char === '<' || char === '\n') return -1;
      } else if (char <= ' ' || char === '\u007f') {
        return depth === 0 ? pos : -1;
      } else if (char === '(') {
        depth += 1;
        if (depth > MAX_PARENTHESES) return -1;
      } else if (char === ')') {
        if (depth === 0) return pos;
        depth -= 1;
      }
    }
    return -1;
  }

  private findTitleEnd(start: number): number {
    const { source } = this;
    const open = source.charAt(start);
    if (open !== '"' && open !== "'" && open !== '(') return -1;
    const close = open === '(' ? ')' : open;
    for (let pos = start + 1; pos < source.length; pos += 1) {
      const char = source.charAt(pos);
      if (char === '\\') pos += 1;
      else if (char === close) return pos + 1;
      else if (char === '(' && open === '(') return -1;
    }
    return -1;
  }

  private readAngleBrackets(): boolean {
    const url = this.matchAt(URL_IN_BRACKETS);
    if (url !== null) {
      const address = url.slice(1, -1);
      this.pos += url.length;
      if (!isSafeLink(address)) this.dropped += 1;
      return true;
    }
    const email = this.matchAt(EMAIL_IN_BRACKETS);
    if (email !== null) {
      const address = email.slice(1, -1);
      this.pos += email.length;
      if (!isSafeLink(`mailto:${address}`)) this.dropped += 1;
      return true;
    }
    const tag = this.matchAt(TAG);
    if (tag === null || !tag.includes('=')) return false;
    this.pos += tag.length;
    return true;
  }

  private matchAt(pattern: RegExp): string | null {
    pattern.lastIndex = this.pos;
    return pattern.exec(this.source)?.[0] ?? null;
  }
}

function countUnsafeLinks(source: string): number {
  let total = 0;
  let inlineLines: string[] = [];
  let fence: { readonly char: string; readonly length: number } | null = null;
  let inEquation = false;
  const flush = (): void => {
    if (inlineLines.length === 0) return;
    const chunk = inlineLines.join('\n');
    inlineLines = [];
    total += new UnsafeLinkScanner(chunk).scan();
  };

  for (const line of source.split(/\r\n|\r|\n/)) {
    let offset = 0;
    let columns = 0;
    while (offset < line.length) {
      const char = line.charAt(offset);
      if (char === ' ') {
        columns += 1;
        offset += 1;
      } else if (char === '\t') {
        columns += 4 - (columns % 4);
        offset += 1;
      } else {
        break;
      }
    }
    const content = line.slice(offset);
    if (fence !== null) {
      if (columns < 4 && closesFence(content, fence)) fence = null;
      continue;
    }
    if (inEquation) {
      if (trimRightBlank(content).endsWith('$$')) inEquation = false;
      continue;
    }
    if (content === '') {
      flush();
      continue;
    }
    if (columns >= 4) {
      if (inlineLines.length > 0) inlineLines.push(content);
      continue;
    }
    const hasParagraph = inlineLines.length > 0;
    const effective = stripContainers(content, hasParagraph);
    const interrupts = content.startsWith('>') || listMarker(content)?.interrupts === true;
    if (interrupts) flush();
    const opening = fenceOpening(effective);
    if (opening !== null) {
      flush();
      fence = opening;
      continue;
    }
    const equation = equationKind(effective);
    if (equation === 'open') {
      flush();
      inEquation = true;
      continue;
    }
    if (equation === 'single') {
      flush();
      continue;
    }
    if (isDivider(effective)) {
      flush();
      continue;
    }
    if (isHeading(effective)) {
      flush();
      inlineLines.push(effective);
      flush();
      continue;
    }
    inlineLines.push(effective);
  }
  flush();
  return total;
}

function cleanTitle(value: string): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0) continue;
    out += code >= 0xd800 && code <= 0xdfff ? '\uFFFD' : char;
  }
  const trimmed = out.trim();
  if (trimmed === '') return 'Untitled';
  let cut = trimmed.slice(0, TITLE_LIMIT);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

function plainHeadingText(node: EditorNode): string | null {
  if (node.type !== 'heading' || node.content === undefined || node.content.length === 0) {
    return null;
  }
  let text = '';
  for (const child of node.content) {
    if (child.type !== 'text' || (child.marks !== undefined && child.marks.length > 0)) return null;
    text += child.text ?? '';
  }
  const trimmed = text.trim();
  return trimmed === '' ? null : trimmed;
}

function titleAndDocument(
  name: string,
  document: EditorDocument,
): { readonly title: string; readonly document: EditorDocument } {
  const fileName = name.slice(0, Math.max(0, name.length - 3));
  const [first] = document.content;
  const heading = first === undefined ? null : plainHeadingText(first);
  if (heading === null) return { title: cleanTitle(fileName), document };
  const headingTitle = cleanTitle(heading);
  if (headingTitle !== heading) return { title: cleanTitle(fileName), document };
  return {
    title: headingTitle,
    document: { type: 'doc', content: document.content.slice(1) },
  };
}

function refuse(
  name: string,
  reason: MarkdownImportRefusalReason,
  message: string,
): MarkdownImportPlannedFile {
  return { ok: false, name, reason, message };
}

function prepareFile(file: MarkdownImportInput, maxBytes: number): PreparedMarkdownFile {
  const { name, size, bytes } = file;
  if (!name.toLowerCase().endsWith('.md')) {
    return {
      ok: false,
      entry: refuse(name, 'not_markdown', `"${name}" is not a Markdown (.md) file.`),
    };
  }
  if (size > maxBytes || (bytes !== undefined && bytes.byteLength > maxBytes)) {
    return {
      ok: false,
      entry: refuse(
        name,
        'too_large',
        `"${name}" is ${formatFileSize(Math.max(size, bytes?.byteLength ?? 0))}, larger than the ${formatFileSize(maxBytes)} limit.`,
      ),
    };
  }
  if (bytes === undefined) {
    return { ok: false, entry: refuse(name, 'unreadable', `"${name}" could not be read.`) };
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, entry: refuse(name, 'not_utf8', `"${name}" is not UTF-8 text.`) };
  }
  if (text.includes('\u0000')) {
    return { ok: false, entry: refuse(name, 'not_utf8', `"${name}" is not UTF-8 text.`) };
  }
  return { ok: true, name, text };
}

function conversionMessage(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : 'Conversion failed';
}

function planPreparedFile(name: string, text: string): MarkdownImportPlannedFile {
  try {
    const { document, unsupported } = markdownToDocument(text);
    const counts = new Map(unsupported);
    const unsafeLinks = countUnsafeLinks(text);
    if (unsafeLinks > 0) counts.set('link', (counts.get('link') ?? 0) + unsafeLinks);
    const { title, document: content } = titleAndDocument(name, document);
    const unsupportedList = [...counts.entries()]
      .map(([kind, count]) => ({ kind, count }))
      .sort((left, right) => (left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0));
    return {
      ok: true,
      file: { name, title, document: content, unsupported: unsupportedList },
    };
  } catch (error) {
    return refuse(
      name,
      'conversion_failed',
      `"${name}" could not be converted: ${conversionMessage(error)}`,
    );
  }
}

function planFile(file: MarkdownImportInput, maxBytes: number): MarkdownImportPlannedFile {
  const prepared = prepareFile(file, maxBytes);
  if (!prepared.ok) return prepared.entry;
  return planPreparedFile(prepared.name, prepared.text);
}

function batchRefusal(
  files: readonly MarkdownImportInput[],
  maxFiles: number,
): { readonly batchError: string; readonly files: readonly MarkdownImportPlannedFile[] } {
  const batchError = `At most ${maxFiles} Markdown files can be imported at once (${files.length} were chosen).`;
  return {
    batchError,
    files: files.map((file) =>
      refuse(
        file.name,
        'too_many',
        `"${file.name}" was not imported: at most ${maxFiles} Markdown files can be imported at once (${files.length} were chosen).`,
      ),
    ),
  };
}

/**
 * Checks and reads every chosen Markdown file before the caller creates anything.
 *
 * More than `maxFiles` files refuse the whole selection. A file that is not `.md`, larger than
 * `maxBytes`, unreadable or not UTF-8 text is refused on its own and does not stop the others.
 */
export function planMarkdownImport(
  files: readonly MarkdownImportInput[],
  limits: MarkdownImportLimits = {},
): MarkdownImportPlan {
  const maxFiles = finiteLimit(limits.maxFiles, MAX_MARKDOWN_FILES);
  const maxBytes = finiteLimit(limits.maxBytes, MAX_MARKDOWN_FILE_BYTES);
  if (files.length > maxFiles) return batchRefusal(files, maxFiles);
  return { batchError: null, files: files.map((file) => planFile(file, maxBytes)) };
}

function yieldToMain(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * Plans files between event-loop turns so the page stays usable and cancellation can stop it.
 *
 * `files` holds the entries planned before cancellation; the rest were not started. When the
 * selection is cancelled during planning, nothing has been created yet.
 */
export async function planMarkdownImportAsync(
  files: readonly MarkdownImportInput[],
  limits: MarkdownImportLimits = {},
  options: MarkdownImportAsyncPlanOptions = {},
): Promise<MarkdownImportAsyncPlan> {
  const maxFiles = finiteLimit(limits.maxFiles, MAX_MARKDOWN_FILES);
  const maxBytes = finiteLimit(limits.maxBytes, MAX_MARKDOWN_FILE_BYTES);
  if (files.length > maxFiles) return { ...batchRefusal(files, maxFiles), cancelled: false };
  const yieldControl = options.yieldControl ?? yieldToMain;
  const aborted = (): boolean => options.signal?.aborted === true;
  const planned: MarkdownImportPlannedFile[] = [];
  for (let index = 0; index < files.length; index += 1) {
    if (aborted()) return { batchError: null, files: planned, cancelled: true };
    if (index > 0) {
      await yieldControl();
      if (aborted()) return { batchError: null, files: planned, cancelled: true };
    }
    const file = files[index];
    if (file === undefined) continue;
    const prepared = prepareFile(file, maxBytes);
    if (!prepared.ok) {
      planned.push(prepared.entry);
      continue;
    }
    await yieldControl();
    if (aborted()) return { batchError: null, files: planned, cancelled: true };
    const plannedFile = planPreparedFile(prepared.name, prepared.text);
    if (aborted()) return { batchError: null, files: planned, cancelled: true };
    planned.push(plannedFile);
  }
  return { batchError: null, files: planned, cancelled: false };
}
