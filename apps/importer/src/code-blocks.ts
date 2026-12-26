import { findPages, openHtmlExport, reading } from './inspect.js';
import { folderOf, pageTitle } from './pages.js';

export interface CodeBlock {
  readonly id: string | null;
  readonly language: string | null;
  readonly text: string | null;
}

export interface ExportedCodePage {
  readonly title: string;
  readonly id: string;
  readonly folder: string;
  readonly blocks: readonly CodeBlock[];
}

export interface ExportCodeBlocks {
  readonly pages: readonly ExportedCodePage[];
  readonly pagesRead: number;
}

interface ParsedTag {
  readonly name: string;
  readonly isStartTag: boolean;
  readonly selfClosing: boolean;
  readonly classValue: string | undefined;
  readonly idValue: string | undefined;
  readonly end: number;
}

type ScanEvent =
  | { readonly kind: 'tag'; readonly start: number; readonly end: number; readonly tag: ParsedTag }
  | { readonly kind: 'skip'; readonly start: number; readonly end: number }
  | { readonly kind: 'end'; readonly start: number; readonly end: number };

type CodeScanState = 'none' | 'active' | 'skipped' | 'ended';

const TAG_START = /<\/?[a-z]/iy;
const TAG_NAME = /[^\t\n\f\r />]*/y;
const SPACES = /[\t\n\f\r ]*/y;
const ATTRIBUTE_GAP = /[\t\n\f\r /]*/y;
const ATTRIBUTE_NAME = /[^\t\n\f\r />][^\t\n\f\r />=]*/y;
const UNQUOTED_VALUE = /[^\t\n\f\r >]*/y;
const EMPTY_COMMENT = /<!---?>/y;
const COMMENT_END = /--!?>/g;
const DECLARATION_START = /<[!?/]/y;

const RAW_ENDS: ReadonlyMap<string, RegExp> = new Map(
  ['script', 'style', 'title', 'textarea'].map((name): [string, RegExp] => [
    name,
    new RegExp('</' + name + '(?=[\\t\\n\\f\\r />])', 'gi'),
  ]),
);

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', '\u00a0'],
]);
const ENTITY = /&(?:#(\d+)|#[xX]([\da-fA-F]+)|(amp|lt|gt|quot|apos|nbsp));/g;
const REPLACEMENT = '\uFFFD';
const MAX_CODE_POINT = 0x10ffff;

const LANGUAGES = [
  'abap',
  'arduino',
  'bash',
  'basic',
  'c',
  'clojure',
  'coffeescript',
  'c++',
  'c#',
  'css',
  'dart',
  'diff',
  'docker',
  'elixir',
  'elm',
  'erlang',
  'flow',
  'fortran',
  'f#',
  'gherkin',
  'glsl',
  'go',
  'graphql',
  'groovy',
  'haskell',
  'html',
  'java',
  'javascript',
  'json',
  'julia',
  'kotlin',
  'latex',
  'less',
  'lisp',
  'livescript',
  'lua',
  'makefile',
  'markdown',
  'markup',
  'matlab',
  'mermaid',
  'nix',
  'objective-c',
  'ocaml',
  'pascal',
  'perl',
  'php',
  'plain text',
  'powershell',
  'prolog',
  'protobuf',
  'python',
  'r',
  'reason',
  'ruby',
  'rust',
  'sass',
  'scala',
  'scheme',
  'scss',
  'shell',
  'sql',
  'swift',
  'typescript',
  'vb.net',
  'verilog',
  'vhdl',
  'visual basic',
  'webassembly',
  'xml',
  'yaml',
  'java/c/c++/c#',
] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const ENUM_PATTERNS = LANGUAGES.map((language) => ({
  language,
  regex: new RegExp(
    '(?:^|[\\t\\n\\f\\r ])language-' + escapeRegExp(language) + '(?=$|[\\t\\n\\f\\r ])',
    'i',
  ),
}));
const FALLBACK_RE = /(?:^|[\t\n\f\r ])language-([^\t\n\f\r ]+)/i;

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function matchAt(pattern: RegExp, text: string, index: number): string {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0] ?? '';
}

function decodeEntities(text: string): string {
  return text.replace(
    ENTITY,
    (entity: string, decimal?: string, hex?: string, name?: string): string => {
      if (name !== undefined) {
        return NAMED_ENTITIES.get(name) ?? entity;
      }
      const codePoint =
        decimal !== undefined ? Number.parseInt(decimal, 10) : Number.parseInt(hex ?? '', 16);
      if (
        codePoint === 0 ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
        codePoint > MAX_CODE_POINT
      ) {
        return REPLACEMENT;
      }
      return String.fromCodePoint(codePoint);
    },
  );
}

function readTag(html: string, start: number): ParsedTag | undefined {
  const isStartTag = html.charAt(start + 1) !== '/';
  const nameStart = start + (isStartTag ? 1 : 2);
  const name = matchAt(TAG_NAME, html, nameStart);
  let classValue: string | undefined;
  let idValue: string | undefined;
  let position = nameStart + name.length;

  for (;;) {
    position += matchAt(ATTRIBUTE_GAP, html, position).length;
    if (position >= html.length) {
      return undefined;
    }
    if (html.charAt(position) === '>') {
      return {
        name: asciiLower(name),
        isStartTag,
        selfClosing: html.charAt(position - 1) === '/',
        classValue,
        idValue,
        end: position + 1,
      };
    }

    const attribute = matchAt(ATTRIBUTE_NAME, html, position);
    if (attribute === '') {
      position += 1;
      continue;
    }
    position += attribute.length;
    position += matchAt(SPACES, html, position).length;

    let value = '';
    if (html.charAt(position) === '=') {
      position += 1;
      position += matchAt(SPACES, html, position).length;
      const quote = html.charAt(position);
      if (quote === '"' || quote === "'") {
        const valueEnd = html.indexOf(quote, position + 1);
        if (valueEnd === -1) {
          return undefined;
        }
        value = html.slice(position + 1, valueEnd);
        position = valueEnd + 1;
      } else {
        value = matchAt(UNQUOTED_VALUE, html, position);
        position += value.length;
      }
    }

    const key = asciiLower(attribute);
    if (key === 'class' && classValue === undefined) {
      classValue = value;
    } else if (key === 'id' && idValue === undefined) {
      idValue = value;
    }
  }
}

function nextEvent(html: string, from: number): ScanEvent {
  let start = html.indexOf('<', from);
  while (start !== -1) {
    if (html.startsWith('<!--', start)) {
      const empty = matchAt(EMPTY_COMMENT, html, start);
      let end: number;
      if (empty === '') {
        COMMENT_END.lastIndex = start + 4;
        const match = COMMENT_END.exec(html);
        end = match === null ? html.length : match.index + match[0].length;
      } else {
        end = start + empty.length;
      }
      return { kind: 'skip', start, end };
    }

    if (matchAt(TAG_START, html, start) !== '') {
      const tag = readTag(html, start);
      if (tag === undefined) {
        return { kind: 'end', start: html.length, end: html.length };
      }
      if (tag.isStartTag && !tag.selfClosing) {
        const raw = RAW_ENDS.get(tag.name);
        if (raw !== undefined) {
          raw.lastIndex = tag.end;
          const match = raw.exec(html);
          let end = html.length;
          if (match !== null) {
            const gt = html.indexOf('>', match.index);
            end = gt === -1 ? html.length : gt + 1;
          }
          return { kind: 'skip', start, end };
        }
      }
      return { kind: 'tag', start, end: tag.end, tag };
    }

    if (matchAt(DECLARATION_START, html, start) !== '') {
      const gt = html.indexOf('>', start + 2);
      return {
        kind: 'skip',
        start,
        end: gt === -1 ? html.length : gt + 1,
      };
    }

    start = html.indexOf('<', start + 1);
  }
  return { kind: 'end', start: html.length, end: html.length };
}

function findLanguage(classValue: string | undefined): string | null {
  if (classValue === undefined) {
    return null;
  }
  const cls = decodeEntities(classValue);
  let bestIndex = Number.POSITIVE_INFINITY;
  let bestLanguage: string | null = null;

  for (const { language, regex } of ENUM_PATTERNS) {
    const match = regex.exec(cls);
    if (match !== null && match.index < bestIndex) {
      bestIndex = match.index;
      bestLanguage = language;
      if (bestIndex === 0) {
        break;
      }
    }
  }

  const fallback = FALLBACK_RE.exec(cls);
  if (fallback === null) {
    return bestLanguage;
  }
  if (bestLanguage !== null && bestIndex <= fallback.index) {
    return bestLanguage;
  }
  const capture = fallback[1];
  return capture === undefined ? bestLanguage : capture.toLowerCase();
}

function textRun(raw: string): string {
  return decodeEntities(raw.replace(/\r\n|\r/g, '\n'));
}

export function findCodeBlocks(html: string): CodeBlock[] {
  const blocks: CodeBlock[] = [];
  let cursor = 0;

  while (cursor < html.length) {
    const ev = nextEvent(html, cursor);
    if (ev.kind === 'end') {
      break;
    }
    cursor = ev.end;
    if (ev.kind !== 'tag') {
      continue;
    }
    const open = ev.tag;
    if (!open.isStartTag || open.name !== 'pre') {
      continue;
    }
    const preClass = open.classValue === undefined ? '' : decodeEntities(open.classValue);
    if (open.selfClosing || !preClass.split(/[\t\n\f\r ]+/).includes('code')) {
      continue;
    }

    const rawId = open.idValue;
    const id = rawId === undefined || rawId === '' ? null : decodeEntities(rawId);
    let preDepth = 1;
    let codeState: CodeScanState = 'none';
    let codeDepth = 0;
    let codeClassValue: string | undefined;
    const parts: string[] = [];
    let textStart = ev.end;
    let pos = ev.end;
    let closeEnd = html.length;
    let innerEnd = html.length;

    const flush = (upto: number): void => {
      if (codeState === 'active' && upto > textStart) {
        parts.push(textRun(html.slice(textStart, upto)));
      }
      if (upto > textStart) {
        textStart = upto;
      }
    };

    while (pos < html.length && preDepth > 0) {
      const e = nextEvent(html, pos);
      flush(e.start);
      pos = e.end;

      if (e.kind === 'end') {
        closeEnd = html.length;
        innerEnd = html.length;
        break;
      }
      if (e.kind === 'skip') {
        textStart = e.end;
        continue;
      }

      const t = e.tag;
      if (t.name === 'pre') {
        if (t.isStartTag && !t.selfClosing) {
          preDepth += 1;
        } else if (!t.isStartTag) {
          preDepth -= 1;
          if (preDepth === 0) {
            closeEnd = t.end;
            innerEnd = e.start;
            textStart = e.end;
            break;
          }
        }
      }

      if (codeState === 'none' && t.isStartTag && t.name === 'code') {
        codeClassValue = t.classValue;
        if (t.selfClosing) {
          codeState = 'skipped';
        } else {
          codeState = 'active';
          codeDepth = 1;
        }
      } else if (codeState === 'active') {
        if (t.isStartTag && t.name === 'code' && !t.selfClosing) {
          codeDepth += 1;
        } else if (!t.isStartTag && t.name === 'code') {
          codeDepth -= 1;
          if (codeDepth === 0) {
            codeState = 'ended';
          }
        }
      }

      if (codeState === 'active' && t.isStartTag && t.name === 'br') {
        parts.push('\n');
      }
      textStart = t.end;
    }

    flush(innerEnd);
    if (codeState === 'active' || codeState === 'ended') {
      blocks.push({
        id,
        language: findLanguage(codeClassValue),
        text: parts.join(''),
      });
    }
    cursor = closeEnd;
  }

  return blocks;
}

export function listCodeBlocks(path: string): ExportCodeBlocks {
  const files = findPages(openHtmlExport(path).counted);
  const pages: ExportedCodePage[] = [];
  for (const { file, name, id } of files) {
    const html = reading(file.name, file.readText);
    const blocks = findCodeBlocks(html);
    if (blocks.length === 0) {
      continue;
    }
    pages.push({
      title: pageTitle(html, name),
      id,
      folder: folderOf(file),
      blocks,
    });
  }
  return { pages, pagesRead: files.length };
}
