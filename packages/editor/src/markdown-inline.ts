import type { RichTextSpan } from '@notnote/shared';
import { isSafeLink, sameAnnotations } from './rich-text.js';

export interface InlineImage {
  readonly caption: readonly RichTextSpan[];
  readonly url: string;
}

type Mark = 'bold' | 'italic' | 'strikethrough';

/** A part of the text. The numbers say how many marks open (or close, below zero) before it. */
interface Piece {
  text: string;
  readonly code: boolean;
  /** The marks of a delimiter run that did not become formatting are its text. */
  readonly delimiter: Delimiter | null;
  bold: number;
  italic: number;
  strikethrough: number;
  link: LinkRange | null;
}

interface LinkRange {
  readonly url: string;
  /** The index of the first piece after the link. */
  readonly end: number;
}

interface Delimiter {
  readonly char: string;
  readonly piece: number;
  readonly length: number;
  readonly canOpen: boolean;
  readonly canClose: boolean;
  count: number;
  previous: Delimiter | null;
  next: Delimiter | null;
}

interface Bracket {
  readonly piece: number;
  readonly image: boolean;
}

interface Runs {
  readonly starts: number[];
  next: number;
}

/** The same limit as other parsers. It keeps a long row of `[a](b` from being read many times. */
const MAX_PARENTHESES = 32;

const TEXT = /[^\\`*_~[\]!<&\n]+/y;
const ENTITY = /&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|amp|lt|gt|quot);/y;
const URL_IN_BRACKETS = /<[a-z][a-z0-9+.-]{1,31}:[^\s<>]*>/iy;
const EMAIL_IN_BRACKETS = /<[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+>/iy;
const TAG = /<[a-z][^<>]*>/iy;
const ESCAPED = /\\([!-/:-@[-`{-~])|&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|amp|lt|gt|quot);/g;
const PUNCTUATION = /^[\p{P}\p{S}]/u;
const ASCII_PUNCTUATION = /^[!-/:-@[-`{-~]/;

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ['&amp;', '&'],
  ['&lt;', '<'],
  ['&gt;', '>'],
  ['&quot;', '"'],
]);

/** Reads the formatting of a text whose lines have no indentation. */
export function readInline(source: string): readonly RichTextSpan[] {
  const reader = new InlineReader(source, false);
  reader.read();
  return reader.spans(0);
}

/** Returns the image when there is nothing else in the text. */
export function readParagraph(source: string): readonly RichTextSpan[] | InlineImage {
  const reader = new InlineReader(source, true);
  reader.read();
  if (reader.imageUrl === null) return reader.spans(0);
  const caption = reader.spans(1, false);
  return { caption, url: reader.imageUrl };
}

/** Resolves backslash escapes and entities where there is no formatting. */
export function unescapeMarkdown(text: string): string {
  return text.replace(ESCAPED, (match, char: string | undefined) => char ?? decodeEntity(match));
}

function decodeEntity(entity: string): string {
  const named = NAMED_ENTITIES.get(entity);
  if (named !== undefined) return named;
  const digits = entity.slice(2, -1);
  const isHex = digits.startsWith('x') || digits.startsWith('X');
  const code = isHex ? Number.parseInt(digits.slice(1), 16) : Number.parseInt(digits, 10);
  const isSurrogate = code >= 0xd800 && code <= 0xdfff;
  return code === 0 || code > 0x10ffff || isSurrogate ? '\ufffd' : String.fromCodePoint(code);
}

export function isBlankChar(char: string): boolean {
  return char === ' ' || char === '\t';
}

export function trimBlankEnd(text: string): string {
  let end = text.length;
  while (end > 0 && isBlankChar(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

export function runLength(text: string, start: number): number {
  const char = text.charAt(start);
  let end = start;
  while (end < text.length && text.charAt(end) === char) end += 1;
  return end - start;
}

function skipSpace(source: string, start: number): number {
  let pos = start;
  while (isBlankChar(source.charAt(pos)) || source.charAt(pos) === '\n') pos += 1;
  return pos;
}

/** Reads `url "title")` after the opening parenthesis of a link. */
function readTarget(source: string, start: number): { url: string; end: number } | null {
  const urlStart = skipSpace(source, start);
  const urlEnd = findUrlEnd(source, urlStart);
  if (urlEnd < 0) return null;
  let pos = skipSpace(source, urlEnd);
  if (pos > urlEnd && source.charAt(pos) !== ')') {
    pos = findTitleEnd(source, pos);
    if (pos < 0) return null;
    pos = skipSpace(source, pos);
  }
  if (source.charAt(pos) !== ')') return null;
  const raw = source.slice(urlStart, urlEnd);
  return { url: unescapeMarkdown(raw.startsWith('<') ? raw.slice(1, -1) : raw), end: pos + 1 };
}

function findUrlEnd(source: string, start: number): number {
  const inBrackets = source.charAt(start) === '<';
  let depth = 0;
  for (let pos = inBrackets ? start + 1 : start; pos < source.length; pos += 1) {
    const char = source.charAt(pos);
    if (char === '\\' && ASCII_PUNCTUATION.test(source.charAt(pos + 1))) {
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

function findTitleEnd(source: string, start: number): number {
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

function canMatch(opener: Delimiter, closer: Delimiter): boolean {
  if (opener.char !== closer.char || !opener.canOpen) return false;
  if (closer.char === '~' || (!opener.canClose && !closer.canOpen)) return true;
  // The rule of CommonMark for runs that can open and close.
  const sum = opener.length + closer.length;
  return sum % 3 !== 0 || (opener.length % 3 === 0 && closer.length % 3 === 0);
}

class InlineReader {
  /** The address of the image that is the whole text. */
  imageUrl: string | null = null;
  private pos = 0;
  private readonly pieces: Piece[] = [];
  private readonly brackets: Bracket[] = [];
  /** A link cannot contain another one, so `[` below this place in `brackets` is text. */
  private inactiveBrackets = 0;
  private lastDelimiter: Delimiter | null = null;
  private backticks: Map<number, Runs> | null = null;

  constructor(
    private readonly source: string,
    private readonly allowsImage: boolean,
  ) {}

  read(): void {
    while (this.pos < this.source.length) this.readNext();
    this.matchDelimiters(-1);
  }

  spans(start: number, withLinks = true): readonly RichTextSpan[] {
    const spans: { text: string; annotations: RichTextSpan['annotations']; link: string | null }[] =
      [];
    const open = { bold: 0, italic: 0, strikethrough: 0 };
    let link: LinkRange | null = null;
    for (let index = start; index < this.pieces.length; index += 1) {
      const piece = this.pieces[index];
      if (piece === undefined) break;
      open.bold += piece.bold;
      open.italic += piece.italic;
      open.strikethrough += piece.strikethrough;
      if (link !== null && index >= link.end) link = null;
      if (withLinks) link ??= piece.link;

      const { delimiter, code } = piece;
      const text = delimiter === null ? piece.text : delimiter.char.repeat(delimiter.count);
      if (text === '') continue;
      const annotations = {
        bold: open.bold > 0,
        italic: open.italic > 0,
        strikethrough: open.strikethrough > 0,
        underline: false,
        code,
        color: 'default',
      };
      const url = link?.url ?? null;
      const last = spans.at(-1);
      if (last?.link === url && sameAnnotations(last.annotations, annotations)) last.text += text;
      else spans.push({ text, annotations, link: url });
    }
    return spans;
  }

  private push(text: string, code = false, delimiter: Delimiter | null = null): void {
    const marks = { bold: 0, italic: 0, strikethrough: 0 };
    this.pieces.push({ text, code, delimiter, ...marks, link: null });
  }

  private match(pattern: RegExp): string | null {
    pattern.lastIndex = this.pos;
    return pattern.exec(this.source)?.[0] ?? null;
  }

  private readNext(): void {
    const { source, pos } = this;
    const text = this.match(TEXT);
    if (text !== null) {
      this.pos += text.length;
      const beforeBreak = source.charAt(this.pos) === '\n';
      this.push(beforeBreak ? trimBlankEnd(text) : text);
      return;
    }
    const char = source.charAt(pos);
    const next = source.charAt(pos + 1);
    switch (char) {
      case '\n':
        this.pos += 1;
        this.push(source.endsWith('  ', pos) ? '\n' : ' ');
        return;
      case '\\':
        if (next === '\n' || ASCII_PUNCTUATION.test(next)) {
          this.pos += 2;
          this.push(next);
          return;
        }
        break;
      case '`':
        this.readCode();
        return;
      case '*':
      case '_':
      case '~':
        this.readDelimiter(char);
        return;
      case '!':
        if (next === '[') {
          this.openBracket('![');
          return;
        }
        break;
      case '[':
        this.openBracket(char);
        return;
      case ']':
        this.closeBracket();
        return;
      case '&': {
        const entity = this.match(ENTITY);
        if (entity !== null) {
          this.pos += entity.length;
          this.push(decodeEntity(entity));
          return;
        }
        break;
      }
      case '<':
        if (this.readAngleBrackets()) return;
    }
    this.pos += 1;
    this.push(char);
  }

  private readCode(): void {
    const { source, pos } = this;
    const length = runLength(source, pos);
    const start = pos + length;
    const end = this.findBackticks(length, start);
    if (end < 0) {
      this.pos = start;
      this.push(source.slice(pos, start));
      return;
    }
    this.pos = end + length;
    const code = source.slice(start, end).replaceAll('\n', ' ');
    const isPadded = code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '';
    this.push(isPadded ? code.slice(1, -1) : code, true);
  }

  /** Every run is passed once, because the text is read from the start to the end. */
  private findBackticks(length: number, from: number): number {
    if (this.backticks === null) {
      this.backticks = new Map();
      let start = this.source.indexOf('`', from);
      while (start >= 0) {
        const size = runLength(this.source, start);
        const runs = this.backticks.get(size);
        if (runs === undefined) this.backticks.set(size, { starts: [start], next: 0 });
        else runs.starts.push(start);
        start = this.source.indexOf('`', start + size);
      }
    }
    const runs = this.backticks.get(length);
    if (runs === undefined) return -1;
    while ((runs.starts[runs.next] ?? from) < from) runs.next += 1;
    return runs.starts[runs.next] ?? -1;
  }

  private readAngleBrackets(): boolean {
    const url = this.match(URL_IN_BRACKETS);
    const link = url ?? this.match(EMAIL_IN_BRACKETS);
    if (link !== null) {
      const address = link.slice(1, -1);
      this.pos += link.length;
      this.push(address);
      this.linkFrom(this.pieces.length - 1, url === null ? `mailto:${address}` : address);
      return true;
    }
    // The values in a tag are not Markdown, so they stay as they are.
    const tag = this.match(TAG);
    if (tag === null || !tag.includes('=')) return false;
    this.pos += tag.length;
    for (const [index, line] of tag.split('\n').entries()) {
      this.push(index === 0 ? line : ` ${line}`);
    }
    return true;
  }

  private linkFrom(start: number, url: string): void {
    const first = this.pieces[start];
    if (first !== undefined && isSafeLink(url)) first.link = { url, end: this.pieces.length };
  }

  private openBracket(text: '[' | '!['): void {
    this.brackets.push({ piece: this.pieces.length, image: text === '![' });
    this.pos += text.length;
    this.push(text);
  }

  private closeBracket(): void {
    const { source, pos, pieces } = this;
    const bracket = this.brackets.pop();
    const depth = this.brackets.length;
    const isActive = bracket !== undefined && (bracket.image || depth >= this.inactiveBrackets);
    this.inactiveBrackets = Math.min(this.inactiveBrackets, depth);
    const target = isActive && source.charAt(pos + 1) === '(' ? readTarget(source, pos + 2) : null;
    if (bracket === undefined || target === null) {
      this.pos += 1;
      this.push(']');
      return;
    }

    this.pos = target.end;
    this.matchDelimiters(bracket.piece);
    if (!bracket.image) this.inactiveBrackets = depth;
    const opening = pieces[bracket.piece];
    if (opening !== undefined) opening.text = '';
    const isWholeText = bracket.piece === 0 && target.end === source.length;
    if (this.allowsImage && bracket.image && isWholeText && isSafeLink(target.url)) {
      this.imageUrl = target.url;
      return;
    }
    if (pieces.length === bracket.piece + 1) this.push(target.url);
    this.linkFrom(bracket.piece + 1, target.url);
  }

  private readDelimiter(char: string): void {
    const { source, pos } = this;
    const length = runLength(source, pos);
    const end = pos + length;
    this.pos = end;
    if (char === '~' && length !== 2) {
      this.push(source.slice(pos, end));
      return;
    }

    const isLowSurrogate = /^[\udc00-\udfff]/.test(source.charAt(pos - 1));
    const before = source.slice(Math.max(0, pos - (isLowSurrogate ? 2 : 1)), pos);
    const after = source.slice(end, end + 2);
    const spaceBefore = before.trim() === '';
    const spaceAfter = after === '' || after.charAt(0).trim() === '';
    const markBefore = PUNCTUATION.test(before);
    const markAfter = PUNCTUATION.test(after);
    const opens = !spaceAfter && (!markAfter || spaceBefore || markBefore);
    const closes = !spaceBefore && (!markBefore || spaceAfter || markAfter);
    const delimiter: Delimiter = {
      char,
      piece: this.pieces.length,
      length,
      canOpen: opens && (char !== '_' || !closes || markBefore),
      canClose: closes && (char !== '_' || !opens || markAfter),
      count: length,
      previous: this.lastDelimiter,
      next: null,
    };
    if (this.lastDelimiter !== null) this.lastDelimiter.next = delimiter;
    this.lastDelimiter = delimiter;
    this.push('', false, delimiter);
  }

  private remove({ previous, next }: Delimiter): void {
    if (previous !== null) previous.next = next;
    if (next === null) this.lastDelimiter = previous;
    else next.previous = previous;
  }

  /** Turns the delimiter runs after the piece `bottom` into formatting and forgets them. */
  private matchDelimiters(bottom: number): void {
    let closer: Delimiter | null = null;
    let last = this.lastDelimiter;
    while (last !== null && last.piece > bottom) {
      closer = last;
      last = last.previous;
    }

    /** Where the search for an opener failed before. This keeps the time linear. */
    const searched = new Map<string, number>();
    while (closer !== null) {
      const { next }: Delimiter = closer;
      if (!closer.canClose) {
        closer = next;
        continue;
      }
      const kind = `${closer.char}${closer.canOpen}${closer.length % 3}`;
      const lowest = searched.get(kind) ?? bottom;
      let opener = closer.previous;
      while (opener !== null && opener.piece > lowest && !canMatch(opener, closer)) {
        opener = opener.previous;
      }
      if (opener === null || opener.piece <= lowest) {
        searched.set(kind, closer.previous?.piece ?? bottom);
        if (!closer.canOpen) this.remove(closer);
        closer = next;
        continue;
      }

      const isDouble = opener.count >= 2 && closer.count >= 2;
      const mark: Mark = closer.char === '~' ? 'strikethrough' : isDouble ? 'bold' : 'italic';
      const first = this.pieces[opener.piece + 1];
      const end = this.pieces[closer.piece];
      if (first !== undefined) first[mark] += 1;
      if (end !== undefined) end[mark] -= 1;
      opener.count -= isDouble ? 2 : 1;
      closer.count -= isDouble ? 2 : 1;
      opener.next = closer;
      closer.previous = opener;
      if (opener.count === 0) this.remove(opener);
      if (closer.count === 0) {
        this.remove(closer);
        closer = next;
      }
    }

    while (this.lastDelimiter !== null && this.lastDelimiter.piece > bottom) {
      this.remove(this.lastDelimiter);
    }
  }
}
