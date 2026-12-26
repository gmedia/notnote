import type { BlockType, RichTextSpan } from '@notnote/shared';

export interface BlockCapability {
  readonly text: boolean;
  readonly children: boolean;
  readonly media: boolean;
}

const textBlock = (children = false): BlockCapability => ({
  text: true,
  children,
  media: false,
});

const leafBlock = (media = false): BlockCapability => ({
  text: false,
  children: false,
  media,
});

/**
 * Every block type must have an explicit capability entry.
 * Record<BlockType, ...> makes a missing type a compile error.
 */
export const BLOCK_CAPABILITIES: Readonly<Record<BlockType, BlockCapability>> = {
  paragraph: textBlock(true),
  heading1: textBlock(true),
  heading2: textBlock(true),
  heading3: textBlock(true),
  heading4: textBlock(true),
  bulleted_list_item: textBlock(true),
  numbered_list_item: textBlock(true),
  task: textBlock(true),
  toggle: textBlock(true),
  quote: textBlock(true),
  callout: textBlock(true),
  code: textBlock(false),
  equation: leafBlock(false),
  divider: leafBlock(false),
  image: leafBlock(true),
  video: leafBlock(true),
  audio: leafBlock(true),
  file: leafBlock(true),
  pdf: leafBlock(true),
  bookmark: leafBlock(false),
  embed: leafBlock(false),
  link_preview: leafBlock(false),
  table: { text: false, children: true, media: false },
  table_row: { text: false, children: true, media: false },
  columns: { text: false, children: true, media: false },
  column: { text: false, children: true, media: false },
  child_page: leafBlock(false),
  child_database: leafBlock(false),
  synced_block: { text: false, children: true, media: false },
  template: { text: true, children: true, media: false },
  table_of_contents: leafBlock(false),
  breadcrumb: leafBlock(false),
  tabs: { text: false, children: true, media: false },
  tab: { text: false, children: true, media: false },
  link_to_page: leafBlock(false),
  meeting_notes: { text: false, children: true, media: false },
  unsupported: leafBlock(false),
};

export function supportsChildren(type: BlockType): boolean {
  return BLOCK_CAPABILITIES[type].children;
}

export function isTextBlock(type: BlockType): boolean {
  return BLOCK_CAPABILITIES[type].text;
}

const LINK_PROTOCOLS: ReadonlySet<string> = new Set([
  'http:',
  'https:',
  'ftp:',
  'ftps:',
  'mailto:',
  'tel:',
  'callto:',
  'sms:',
  'cid:',
  'xmpp:',
]);

const COLORS_WITHOUT_ELEMENT: ReadonlySet<string> = new Set(['default', 'default_background', '']);

interface HtmlElement {
  readonly open: string;
  readonly close: string;
}

function escapeText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\u00a0', '&nbsp;');
}

function escapeAttribute(value: string): string {
  return escapeText(value).replaceAll('"', '&quot;');
}

/** The URL parser drops the same hidden characters as a browser, so they cannot disguise a scheme. */
function isSafeLink(link: string): boolean {
  const trimmed = link.trim();
  if (trimmed === '') return false;
  try {
    return LINK_PROTOCOLS.has(new URL(trimmed, 'https://relative.invalid').protocol);
  } catch {
    return false;
  }
}

function elementsOf({ annotations, link }: RichTextSpan): readonly HtmlElement[] {
  const elements: HtmlElement[] = [];
  if (link !== null && isSafeLink(link)) {
    elements.push({ open: `<a href="${escapeAttribute(link)}">`, close: '</a>' });
  }
  if (!COLORS_WITHOUT_ELEMENT.has(annotations.color)) {
    elements.push({
      open: `<span data-color="${escapeAttribute(annotations.color)}">`,
      close: '</span>',
    });
  }
  if (annotations.bold) elements.push({ open: '<strong>', close: '</strong>' });
  if (annotations.italic) elements.push({ open: '<em>', close: '</em>' });
  if (annotations.strikethrough) elements.push({ open: '<s>', close: '</s>' });
  if (annotations.underline) elements.push({ open: '<u>', close: '</u>' });
  if (annotations.code) elements.push({ open: '<code>', close: '</code>' });
  return elements;
}

function closeTags(elements: readonly HtmlElement[]): string {
  return elements
    .map((element) => element.close)
    .reverse()
    .join('');
}

/**
 * Turns rich text into HTML that is safe to embed: everything is escaped, and a link whose scheme
 * is not allowed leaves only its text. Outer elements that neighboring spans share stay open.
 */
export function richTextToHtml(spans: readonly RichTextSpan[]): string {
  let html = '';
  let current: readonly HtmlElement[] = [];

  for (const span of spans) {
    if (span.text === '') continue;

    const next = elementsOf(span);
    let shared = 0;
    while (shared < next.length && next[shared]?.open === current[shared]?.open) shared += 1;

    html += closeTags(current.slice(shared));
    html += next
      .slice(shared)
      .map((element) => element.open)
      .join('');
    html += escapeText(span.text).replace(/\r\n|\r|\n/g, '<br>');
    current = next;
  }

  return html + closeTags(current);
}

type MarkKey = 'bold' | 'italic' | 'strikethrough' | 'underline' | 'code';

const MARK_TAGS: ReadonlyMap<string, MarkKey> = new Map<string, MarkKey>([
  ['strong', 'bold'],
  ['em', 'italic'],
  ['s', 'strikethrough'],
  ['del', 'strikethrough'],
  ['u', 'underline'],
  ['code', 'code'],
]);

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map<string, string>([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', '\u00a0'],
]);

function isAsciiLetter(char: string): boolean {
  return (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z');
}

function isAsciiWhitespace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\f' || char === '\r';
}

function asciiLower(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const char = value.charAt(index);
    const code = char.charCodeAt(0);
    result += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : char;
  }
  return result;
}

function hexDigitValue(char: string): number {
  const code = char.charCodeAt(0);
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

interface DecodedReference {
  readonly text: string;
  readonly next: number;
}

function decodeReferenceAt(value: string, index: number): DecodedReference | null {
  for (const [name, replacement] of NAMED_ENTITIES) {
    if (value.startsWith(`&${name};`, index)) {
      return { text: replacement, next: index + name.length + 2 };
    }
  }
  if (value.charAt(index + 1) !== '#') return null;

  let pos = index + 2;
  let base = 10;
  if (value.charAt(pos) === 'x' || value.charAt(pos) === 'X') {
    base = 16;
    pos += 1;
  }

  const digitsStart = pos;
  let codePoint = 0;
  while (pos < value.length) {
    const char = value.charAt(pos);
    const digit =
      base === 16 ? hexDigitValue(char) : char >= '0' && char <= '9' ? char.charCodeAt(0) - 48 : -1;
    if (digit < 0) break;
    if (codePoint <= 0x10ffff) codePoint = codePoint * base + digit;
    pos += 1;
  }

  if (pos === digitsStart || value.charAt(pos) !== ';') return null;

  const text =
    codePoint === 0 || (codePoint >= 0xd800 && codePoint <= 0xdfff) || codePoint > 0x10ffff
      ? '\ufffd'
      : String.fromCodePoint(codePoint);
  return { text, next: pos + 1 };
}

function decodeEntities(value: string): string {
  let amp = value.indexOf('&');
  if (amp === -1) return value;

  const parts: string[] = [];
  let index = 0;
  while (amp !== -1) {
    parts.push(value.slice(index, amp));
    const decoded = decodeReferenceAt(value, amp);
    if (decoded === null) {
      parts.push('&');
      index = amp + 1;
    } else {
      parts.push(decoded.text);
      index = decoded.next;
    }
    amp = value.indexOf('&', index);
  }
  parts.push(value.slice(index));
  return parts.join('');
}

function normalizeColor(value: string): string {
  return COLORS_WITHOUT_ELEMENT.has(value) ? 'default' : value;
}

function highlightColor(className: string): string | undefined {
  const decoded = decodeEntities(className);
  let start = 0;
  while (start < decoded.length) {
    while (start < decoded.length && isAsciiWhitespace(decoded.charAt(start))) start += 1;
    if (start >= decoded.length) return undefined;
    let end = start;
    while (end < decoded.length && !isAsciiWhitespace(decoded.charAt(end))) end += 1;
    const token = decoded.slice(start, end);
    if (token.startsWith('highlight-')) {
      return normalizeColor(token.slice('highlight-'.length));
    }
    start = end;
  }
  return undefined;
}

interface ScannedTag {
  readonly closing: boolean;
  readonly selfClosing: boolean;
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly end: number;
}

function scanTag(html: string, start: number): ScannedTag | null {
  const closing = html.charAt(start + 1) === '/';
  let pos = closing ? start + 2 : start + 1;
  if (!isAsciiLetter(html.charAt(pos))) return null;

  const nameStart = pos;
  while (pos < html.length) {
    const char = html.charAt(pos);
    if (isAsciiWhitespace(char) || char === '/' || char === '>') break;
    pos += 1;
  }
  const name = asciiLower(html.slice(nameStart, pos));
  const attributes = new Map<string, string>();

  while (pos < html.length) {
    while (pos < html.length && isAsciiWhitespace(html.charAt(pos))) pos += 1;
    if (pos >= html.length) return null;

    const char = html.charAt(pos);
    if (char === '>') {
      return { closing, selfClosing: false, name, attributes, end: pos + 1 };
    }
    if (char === '/') {
      if (html.charAt(pos + 1) === '>') {
        return { closing, selfClosing: true, name, attributes, end: pos + 2 };
      }
      pos += 1;
      continue;
    }

    const attributeNameStart = pos;
    if (char === '=') pos += 1;
    while (pos < html.length) {
      const current = html.charAt(pos);
      if (isAsciiWhitespace(current) || current === '/' || current === '>' || current === '=') {
        break;
      }
      pos += 1;
    }
    const attributeName = asciiLower(html.slice(attributeNameStart, pos));

    while (pos < html.length && isAsciiWhitespace(html.charAt(pos))) pos += 1;
    let attributeValue = '';
    if (html.charAt(pos) === '=') {
      pos += 1;
      while (pos < html.length && isAsciiWhitespace(html.charAt(pos))) pos += 1;
      if (pos >= html.length) return null;

      const quote = html.charAt(pos);
      if (quote === '"' || quote === "'") {
        const endQuote = html.indexOf(quote, pos + 1);
        if (endQuote === -1) return null;
        attributeValue = html.slice(pos + 1, endQuote);
        pos = endQuote + 1;
      } else {
        const valueStart = pos;
        while (pos < html.length) {
          const current = html.charAt(pos);
          if (isAsciiWhitespace(current) || current === '>') break;
          pos += 1;
        }
        attributeValue = html.slice(valueStart, pos);
        if (pos >= html.length) return null;
      }
    }

    if (!attributes.has(attributeName)) attributes.set(attributeName, attributeValue);
  }

  return null;
}

function skipComment(html: string, start: number): number {
  if (html.startsWith('<!-->', start)) return start + 5;
  if (html.startsWith('<!--->', start)) return start + 6;
  let pos = start + 4;
  while (pos < html.length) {
    if (html.startsWith('-->', pos)) return pos + 3;
    if (html.startsWith('--!>', pos)) return pos + 4;
    pos += 1;
  }
  return html.length;
}

function sameAnnotations(
  left: RichTextSpan['annotations'],
  right: RichTextSpan['annotations'],
): boolean {
  return (
    left.bold === right.bold &&
    left.italic === right.italic &&
    left.strikethrough === right.strikethrough &&
    left.underline === right.underline &&
    left.code === right.code &&
    left.color === right.color
  );
}

export function htmlToRichText(html: string): RichTextSpan[] {
  const spans: RichTextSpan[] = [];
  const counts: Record<MarkKey, number> = {
    bold: 0,
    italic: 0,
    strikethrough: 0,
    underline: 0,
    code: 0,
  };
  let color = 'default';
  const colorStack: string[] = [];
  let link: string | null = null;
  const linkStack: (string | null)[] = [];

  const appendText = (text: string): void => {
    if (text === '') return;
    const annotations: RichTextSpan['annotations'] = {
      bold: counts.bold > 0,
      italic: counts.italic > 0,
      strikethrough: counts.strikethrough > 0,
      underline: counts.underline > 0,
      code: counts.code > 0,
      color,
    };
    const last = spans[spans.length - 1];
    if (
      last !== undefined &&
      last.link === link &&
      sameAnnotations(last.annotations, annotations)
    ) {
      spans[spans.length - 1] = { text: last.text + text, annotations: last.annotations, link };
    } else {
      spans.push({ text, annotations, link });
    }
  };

  let pos = 0;
  while (pos < html.length) {
    if (html.charAt(pos) !== '<') {
      const next = html.indexOf('<', pos);
      const end = next === -1 ? html.length : next;
      appendText(decodeEntities(html.slice(pos, end)));
      pos = end;
      continue;
    }

    if (html.startsWith('<!--', pos)) {
      pos = skipComment(html, pos);
      continue;
    }
    if (html.startsWith('<!', pos) || html.startsWith('<?', pos)) {
      const close = html.indexOf('>', pos + 2);
      pos = close === -1 ? html.length : close + 1;
      continue;
    }

    const isEnd = html.charAt(pos + 1) === '/' && isAsciiLetter(html.charAt(pos + 2));
    const isStart = isAsciiLetter(html.charAt(pos + 1));
    if (!isEnd && !isStart) {
      appendText('<');
      pos += 1;
      continue;
    }

    const tag = scanTag(html, pos);
    if (tag === null) {
      appendText('<');
      pos += 1;
      continue;
    }
    pos = tag.end;

    if (tag.closing) {
      const mark = MARK_TAGS.get(tag.name);
      if (mark !== undefined) {
        if (counts[mark] > 0) counts[mark] -= 1;
      } else if (tag.name === 'span' || tag.name === 'mark') {
        const previous = colorStack.pop();
        if (previous !== undefined) color = previous;
      } else if (tag.name === 'a') {
        const previous = linkStack.pop();
        if (previous !== undefined) link = previous;
      }
      continue;
    }

    if (tag.name === 'br') {
      appendText('\n');
      continue;
    }
    if (tag.selfClosing) continue;

    const mark = MARK_TAGS.get(tag.name);
    if (mark !== undefined) {
      counts[mark] += 1;
    } else if (tag.name === 'span') {
      colorStack.push(color);
      const rawColor = tag.attributes.get('data-color');
      if (rawColor !== undefined) {
        color = normalizeColor(decodeEntities(rawColor));
      }
    } else if (tag.name === 'mark') {
      colorStack.push(color);
      const rawClass = tag.attributes.get('class');
      if (rawClass !== undefined) {
        const parsed = highlightColor(rawClass);
        if (parsed !== undefined) color = parsed;
      }
    } else if (tag.name === 'a') {
      linkStack.push(link);
      const rawHref = tag.attributes.get('href');
      if (rawHref !== undefined) {
        const decoded = decodeEntities(rawHref);
        if (isSafeLink(decoded)) link = decoded;
      }
    }
  }

  return spans;
}

const RAW_NAMES: ReadonlySet<string> = new Set(['style', 'script', 'title', 'textarea']);

const RAW_CLOSE_RES: ReadonlyMap<string, RegExp> = new Map<string, RegExp>([
  ['style', /<\/style(?=[ \t\n\f\r/>])/gi],
  ['script', /<\/script(?=[ \t\n\f\r/>])/gi],
  ['title', /<\/title(?=[ \t\n\f\r/>])/gi],
  ['textarea', /<\/textarea(?=[ \t\n\f\r/>])/gi],
]);

const EQUATION_CLASS = 'notion-text-equation-token';
const ANNOTATION_CLOSE_RE = /<\/annotation(?=[ \t\n\f\r/>])/gi;
const TEX_TRIM_RE = /^(?:\s|\\|\\\s)*(.*?)[\s\\]*$/s;

function rawCloseEnd(html: string, name: string, from: number): number {
  const re = RAW_CLOSE_RES.get(name);
  if (re === undefined) return html.length;
  re.lastIndex = from;
  const match = re.exec(html);
  if (match === null) {
    re.lastIndex = 0;
    return html.length;
  }
  const closeBracket = html.indexOf('>', re.lastIndex);
  re.lastIndex = 0;
  return closeBracket === -1 ? html.length : closeBracket + 1;
}

function isEquationTokenTag(tag: ScannedTag): boolean {
  if (tag.name !== 'span' || tag.closing || tag.selfClosing) return false;
  const rawClass = tag.attributes.get('class');
  if (rawClass === undefined) return false;
  const decoded = decodeEntities(rawClass);
  let start = 0;
  while (start < decoded.length) {
    while (start < decoded.length && isAsciiWhitespace(decoded.charAt(start))) start += 1;
    if (start >= decoded.length) return false;
    let end = start;
    while (end < decoded.length && !isAsciiWhitespace(decoded.charAt(end))) end += 1;
    if (decoded.slice(start, end) === EQUATION_CLASS) return true;
    start = end;
  }
  return false;
}

interface TokenBounds {
  readonly innerEnd: number;
  readonly nextPos: number;
}

function findTokenBounds(html: string, innerStart: number): TokenBounds | null {
  let pos = innerStart;
  let depth = 1;
  while (pos < html.length) {
    if (html.charAt(pos) !== '<') {
      const next = html.indexOf('<', pos);
      pos = next === -1 ? html.length : next;
      continue;
    }
    if (html.startsWith('<!--', pos)) {
      pos = skipComment(html, pos);
      continue;
    }
    if (html.startsWith('<!', pos) || html.startsWith('<?', pos)) {
      const close = html.indexOf('>', pos + 2);
      pos = close === -1 ? html.length : close + 1;
      continue;
    }
    const isEnd = html.charAt(pos + 1) === '/' && isAsciiLetter(html.charAt(pos + 2));
    const isStart = isAsciiLetter(html.charAt(pos + 1));
    if (isEnd || isStart) {
      const tag = scanTag(html, pos);
      if (tag !== null) {
        if (!tag.closing && !tag.selfClosing && RAW_NAMES.has(tag.name)) {
          pos = rawCloseEnd(html, tag.name, tag.end);
          continue;
        }
        if (tag.name === 'span') {
          if (tag.closing) {
            depth -= 1;
            if (depth === 0) return { innerEnd: pos, nextPos: tag.end };
            pos = tag.end;
            continue;
          }
          if (!tag.selfClosing) depth += 1;
          pos = tag.end;
          continue;
        }
      }
    }
    pos += 1;
  }
  return null;
}

interface TokenTex {
  readonly latex: string;
  readonly innerBrBefore: boolean;
}

function extractTokenLatex(inner: string): TokenTex {
  let pos = 0;
  let innerBrBefore = false;
  while (pos < inner.length) {
    const lt = inner.indexOf('<', pos);
    if (lt === -1) return { latex: '', innerBrBefore };
    pos = lt;
    if (inner.startsWith('<!--', pos)) {
      pos = skipComment(inner, pos);
      continue;
    }
    if (inner.startsWith('<!', pos) || inner.startsWith('<?', pos)) {
      const close = inner.indexOf('>', pos + 2);
      pos = close === -1 ? inner.length : close + 1;
      continue;
    }
    const isEnd = inner.charAt(pos + 1) === '/' && isAsciiLetter(inner.charAt(pos + 2));
    const isStart = isAsciiLetter(inner.charAt(pos + 1));
    if (isEnd || isStart) {
      const tag = scanTag(inner, pos);
      if (tag !== null) {
        if (!tag.closing && !tag.selfClosing && RAW_NAMES.has(tag.name)) {
          pos = rawCloseEnd(inner, tag.name, tag.end);
          continue;
        }
        if (!tag.closing && tag.name === 'annotation') {
          if (tag.selfClosing) return { latex: '', innerBrBefore };
          ANNOTATION_CLOSE_RE.lastIndex = tag.end;
          const match = ANNOTATION_CLOSE_RE.exec(inner);
          ANNOTATION_CLOSE_RE.lastIndex = 0;
          const closeStart = match === null ? inner.length : match.index;
          const raw = decodeEntities(inner.slice(tag.end, closeStart));
          const latex = raw.replace(TEX_TRIM_RE, '$1').replace(/[\r\n]+/g, ' ');
          return { latex, innerBrBefore };
        }
        if (!tag.closing && tag.name === 'br') innerBrBefore = true;
        pos = tag.end;
        continue;
      }
    }
    pos += 1;
  }
  return { latex: '', innerBrBefore };
}

/**
 * Converts Notion inline HTML into rich text, replacing inline KaTeX equation tokens with
 * `$...$` text spans and omitting raw-text elements (`style`, `script`, `title`, `textarea`).
 * For the two literal State `<br>` examples (`E('a\n$x')` and `E('$x')`), the closing `$` is
 * omitted only when an outer `<br>` is immediately adjacent to the token tag or an inner
 * `<br>` precedes `<annotation>` inside the token.
 */
export function notionInlineHtmlToRichText(html: string): RichTextSpan[] {
  const spans: RichTextSpan[] = [];
  const counts: Record<MarkKey, number> = {
    bold: 0,
    italic: 0,
    strikethrough: 0,
    underline: 0,
    code: 0,
  };
  let color = 'default';
  const colorStack: string[] = [];
  let link: string | null = null;
  const linkStack: (string | null)[] = [];

  const appendText = (text: string): void => {
    if (text === '') return;
    const annotations: RichTextSpan['annotations'] = {
      bold: counts.bold > 0,
      italic: counts.italic > 0,
      strikethrough: counts.strikethrough > 0,
      underline: counts.underline > 0,
      code: counts.code > 0,
      color,
    };
    const last = spans[spans.length - 1];
    if (
      last !== undefined &&
      last.link === link &&
      sameAnnotations(last.annotations, annotations)
    ) {
      spans[spans.length - 1] = { text: last.text + text, annotations: last.annotations, link };
    } else {
      spans.push({ text, annotations, link });
    }
  };

  let pos = 0;
  let lastTagWasBr = false;
  while (pos < html.length) {
    const brBeforeToken = lastTagWasBr;
    lastTagWasBr = false;

    if (html.charAt(pos) !== '<') {
      const next = html.indexOf('<', pos);
      const end = next === -1 ? html.length : next;
      appendText(decodeEntities(html.slice(pos, end)));
      pos = end;
      continue;
    }

    if (html.startsWith('<!--', pos)) {
      pos = skipComment(html, pos);
      continue;
    }
    if (html.startsWith('<!', pos) || html.startsWith('<?', pos)) {
      const close = html.indexOf('>', pos + 2);
      pos = close === -1 ? html.length : close + 1;
      continue;
    }

    const isEnd = html.charAt(pos + 1) === '/' && isAsciiLetter(html.charAt(pos + 2));
    const isStart = isAsciiLetter(html.charAt(pos + 1));
    if (!isEnd && !isStart) {
      appendText('<');
      pos += 1;
      continue;
    }

    const tag = scanTag(html, pos);
    if (tag === null) {
      appendText('<');
      pos += 1;
      continue;
    }
    pos = tag.end;

    if (tag.closing) {
      const mark = MARK_TAGS.get(tag.name);
      if (mark !== undefined) {
        if (counts[mark] > 0) counts[mark] -= 1;
      } else if (tag.name === 'span' || tag.name === 'mark') {
        const previous = colorStack.pop();
        if (previous !== undefined) color = previous;
      } else if (tag.name === 'a') {
        const previous = linkStack.pop();
        if (previous !== undefined) link = previous;
      }
      continue;
    }

    if (!tag.selfClosing && RAW_NAMES.has(tag.name)) {
      pos = rawCloseEnd(html, tag.name, tag.end);
      continue;
    }

    if (isEquationTokenTag(tag)) {
      const bounds = findTokenBounds(html, tag.end);
      if (bounds === null) break;
      const { latex, innerBrBefore } = extractTokenLatex(html.slice(tag.end, bounds.innerEnd));
      if (latex !== '') {
        const closeDelimiter = brBeforeToken || innerBrBefore ? '' : '$';
        appendText('$' + latex + closeDelimiter);
      }
      pos = bounds.nextPos;
      continue;
    }

    if (tag.name === 'br') {
      appendText('\n');
      lastTagWasBr = true;
      continue;
    }
    if (tag.selfClosing) continue;

    const mark = MARK_TAGS.get(tag.name);
    if (mark !== undefined) {
      counts[mark] += 1;
    } else if (tag.name === 'span') {
      colorStack.push(color);
      const rawColor = tag.attributes.get('data-color');
      if (rawColor !== undefined) {
        color = normalizeColor(decodeEntities(rawColor));
      }
    } else if (tag.name === 'mark') {
      colorStack.push(color);
      const rawClass = tag.attributes.get('class');
      if (rawClass !== undefined) {
        const parsed = highlightColor(rawClass);
        if (parsed !== undefined) color = parsed;
      }
    } else if (tag.name === 'a') {
      linkStack.push(link);
      const rawHref = tag.attributes.get('href');
      if (rawHref !== undefined) {
        const decoded = decodeEntities(rawHref);
        if (isSafeLink(decoded)) link = decoded;
      }
    }
  }

  return spans;
}

interface MarkdownFormat {
  readonly link: string | null;
  readonly color: string | null;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly strikethrough: boolean;
  readonly underline: boolean;
  readonly code: boolean;
}

const PLAIN_MARKDOWN_FORMAT: MarkdownFormat = {
  link: null,
  color: null,
  bold: false,
  italic: false,
  strikethrough: false,
  underline: false,
  code: false,
};

function isMarkdownWhitespace(char: string): boolean {
  const code = char.charCodeAt(0);
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

function isMarkdownWhitespaceOnly(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (!isMarkdownWhitespace(text.charAt(index))) return false;
  }
  return true;
}

function effectiveMarkdownLink(link: string | null): string | null {
  if (link === null || link.includes('\r') || link.includes('\n')) return null;
  return isSafeLink(link) ? link : null;
}

function markdownFormatOf(span: RichTextSpan, text: string): MarkdownFormat {
  if (isMarkdownWhitespaceOnly(text)) return PLAIN_MARKDOWN_FORMAT;
  return {
    link: effectiveMarkdownLink(span.link),
    color: COLORS_WITHOUT_ELEMENT.has(span.annotations.color) ? null : span.annotations.color,
    bold: span.annotations.bold,
    italic: span.annotations.italic,
    strikethrough: span.annotations.strikethrough,
    underline: span.annotations.underline,
    code: span.annotations.code,
  };
}

function sameMarkdownFormat(left: MarkdownFormat, right: MarkdownFormat): boolean {
  return (
    left.link === right.link &&
    left.color === right.color &&
    left.bold === right.bold &&
    left.italic === right.italic &&
    left.strikethrough === right.strikethrough &&
    left.underline === right.underline &&
    left.code === right.code
  );
}

function escapeMarkdownColor(value: string): string {
  return escapeAttribute(value).replaceAll('\r', '&#13;').replaceAll('\n', '&#10;');
}

function hasAsciiControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function encodeMarkdownDestination(link: string): string {
  const angle =
    link.includes(' ') ||
    link.includes('(') ||
    link.includes(')') ||
    link.includes('<') ||
    link.includes('>') ||
    hasAsciiControl(link);
  let escaped = link.replaceAll('\\', '\\\\').replaceAll('&', '\\&');
  if (angle) {
    escaped = escaped.replaceAll('<', '\\<').replaceAll('>', '\\>');
    return `<${escaped}>`;
  }
  return escaped;
}

interface MarkdownLineState {
  spaces: number;
  digits: number;
}

const MARKDOWN_ESCAPES: ReadonlyMap<string, string> = new Map<string, string>([
  ['\\', '\\\\'],
  ['`', '\\`'],
  ['*', '\\*'],
  ['_', '\\_'],
  ['[', '\\['],
  [']', '\\]'],
  ['<', '\\<'],
  ['>', '\\>'],
  ['~', '\\~'],
  ['|', '\\|'],
  ['&', '\\&'],
]);

function isAsciiDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

function isOrderedListFollower(char: string): boolean {
  return char === '' || char === ' ' || char === '\t' || char === '\r' || char === '\n';
}

function renderMarkdownPlainText(
  text: string,
  state: MarkdownLineState,
  out: string[],
  globalText: string,
  start: number,
): void {
  let index = 0;
  while (index < text.length) {
    const char = text.charAt(index);

    if (char === '\r' || char === '\n') {
      index += char === '\r' && text.charAt(index + 1) === '\n' ? 2 : 1;
      out.push('<br>');
      state.spaces = 0;
      state.digits = 0;
      continue;
    }

    if (state.digits > 0) {
      if (isAsciiDigit(char)) {
        out.push(char);
        index += 1;
        state.digits = state.digits < 9 ? state.digits + 1 : 0;
        continue;
      }
      if (char === '.' || char === ')') {
        const follower = globalText.charAt(start + index + 1);
        out.push(isOrderedListFollower(follower) ? `\\${char}` : char);
        index += 1;
        state.digits = 0;
        state.spaces = -1;
        continue;
      }
      state.digits = 0;
      state.spaces = -1;
    } else if (state.spaces >= 0) {
      if (char === ' ') {
        out.push(' ');
        index += 1;
        state.spaces += 1;
        if (state.spaces > 3) state.spaces = -1;
        continue;
      }
      if (isAsciiDigit(char)) {
        out.push(char);
        index += 1;
        state.spaces = -1;
        state.digits = 1;
        continue;
      }
      if (char === '#' || char === '+' || char === '=' || char === '-') {
        out.push(`\\${char}`);
        index += 1;
        state.spaces = -1;
        continue;
      }
      state.spaces = -1;
    }

    const escaped = MARKDOWN_ESCAPES.get(char);
    if (escaped !== undefined) {
      out.push(escaped);
    } else {
      out.push(char);
    }
    index += 1;
    state.spaces = -1;
    state.digits = 0;
  }
}

interface CodeSpanParts {
  readonly open: string;
  readonly close: string;
  readonly content: string;
}

function codeSpanParts(text: string): CodeSpanParts {
  const content = text.replace(/\r\n|\r|\n/g, ' ');
  let longestRun = 0;
  let run = 0;
  for (let index = 0; index < content.length; index += 1) {
    if (content.charAt(index) === '`') {
      run += 1;
      if (run > longestRun) longestRun = run;
    } else {
      run = 0;
    }
  }
  const fence = '`'.repeat(longestRun + 1);
  const startsWithBacktick = content.startsWith('`');
  const endsWithBacktick = content.endsWith('`');
  const startsAndEndsWithSpace =
    content.length > 0 && content.startsWith(' ') && content.endsWith(' ');
  const allSpaces = startsAndEndsWithSpace && /^ +$/.test(content);
  const pad = startsWithBacktick || endsWithBacktick || (startsAndEndsWithSpace && !allSpaces);
  const padding = pad ? ' ' : '';
  return { open: fence + padding, close: padding + fence, content };
}

interface MarkdownWrapper {
  readonly open: string;
  readonly close: string;
}

function markdownOuterWrappersOf(format: MarkdownFormat): readonly MarkdownWrapper[] {
  const wrappers: MarkdownWrapper[] = [];
  if (format.link !== null) {
    wrappers.push({ open: '[', close: `](${encodeMarkdownDestination(format.link)})` });
  }
  if (format.color !== null) {
    wrappers.push({
      open: `<span data-color="${escapeMarkdownColor(format.color)}">`,
      close: '</span>',
    });
  }
  return wrappers;
}

function markdownWrappersOf(
  format: MarkdownFormat,
  codeParts: CodeSpanParts | null,
): readonly MarkdownWrapper[] {
  const wrappers: MarkdownWrapper[] = [...markdownOuterWrappersOf(format)];
  if (format.bold) wrappers.push({ open: '**', close: '**' });
  if (format.italic) wrappers.push({ open: '*', close: '*' });
  if (format.strikethrough) wrappers.push({ open: '~~', close: '~~' });
  if (format.underline) wrappers.push({ open: '<u>', close: '</u>' });
  if (codeParts !== null) wrappers.push({ open: codeParts.open, close: codeParts.close });
  return wrappers;
}

function appendCloseWrappers(wrappers: readonly MarkdownWrapper[], out: string[]): void {
  for (let index = wrappers.length - 1; index >= 0; index -= 1) {
    const wrapper = wrappers[index];
    if (wrapper !== undefined) out.push(wrapper.close);
  }
}

function transitionWrappers(
  openWrappers: readonly MarkdownWrapper[],
  nextWrappers: readonly MarkdownWrapper[],
  out: string[],
): readonly MarkdownWrapper[] {
  let shared = 0;
  while (
    shared < nextWrappers.length &&
    shared < openWrappers.length &&
    nextWrappers[shared]?.open === openWrappers[shared]?.open &&
    nextWrappers[shared]?.close === openWrappers[shared]?.close
  ) {
    shared += 1;
  }

  appendCloseWrappers(openWrappers.slice(shared), out);
  for (let index = shared; index < nextWrappers.length; index += 1) {
    const wrapper = nextWrappers[index];
    if (wrapper !== undefined) out.push(wrapper.open);
  }
  return nextWrappers;
}

interface MarkdownGroup {
  readonly format: MarkdownFormat;
  readonly parts: string[];
}

export function richTextToMarkdown(spans: readonly RichTextSpan[]): string {
  const groups: MarkdownGroup[] = [];
  let pendingCarriageReturn = false;
  for (const span of spans) {
    if (span.text === '') continue;
    let text = span.text;
    if (pendingCarriageReturn) {
      pendingCarriageReturn = false;
      if (text.charAt(0) === '\n') {
        text = text.slice(1);
        if (text === '') continue;
      }
    }
    pendingCarriageReturn = text.endsWith('\r');
    text = text.replace(/\r\n|\r|\n/g, '\n');
    const format = markdownFormatOf(span, text);
    const last = groups[groups.length - 1];
    if (last !== undefined && sameMarkdownFormat(last.format, format)) {
      last.parts.push(text);
    } else {
      groups.push({ format, parts: [text] });
    }
  }

  const merged = groups.map((group) => ({
    format: group.format,
    text: group.parts.join(''),
  }));
  const globalText = merged.map((group) => group.text).join('');
  const out: string[] = [];
  const lineState: MarkdownLineState = { spaces: 0, digits: 0 };
  let openWrappers: readonly MarkdownWrapper[] = [];
  let groupStart = 0;

  for (const group of merged) {
    const { format } = group;
    const groupEnd = groupStart + group.text.length;
    let text = group.text;
    let leading = '';
    let trailing = '';

    const hasEmphasis = format.bold || format.italic || format.strikethrough;
    if (!format.code && hasEmphasis) {
      let start = 0;
      while (start < text.length && isMarkdownWhitespace(text.charAt(start))) start += 1;
      let end = text.length;
      while (end > start && isMarkdownWhitespace(text.charAt(end - 1))) end -= 1;
      if (start === end) {
        leading = text;
        text = '';
      } else {
        leading = text.slice(0, start);
        trailing = text.slice(end);
        text = text.slice(start, end);
      }
    }

    const coreStart = groupStart + leading.length;
    if (leading !== '') {
      openWrappers = transitionWrappers(openWrappers, markdownOuterWrappersOf(format), out);
      renderMarkdownPlainText(leading, lineState, out, globalText, groupStart);
    }

    if (text === '') {
      groupStart = groupEnd;
      continue;
    }

    let codeParts: CodeSpanParts | null = null;
    if (format.code) codeParts = codeSpanParts(text);
    const wrappers = markdownWrappersOf(format, codeParts);
    openWrappers = transitionWrappers(openWrappers, wrappers, out);

    if (codeParts !== null) {
      out.push(codeParts.content);
      lineState.spaces = -1;
      lineState.digits = 0;
    } else {
      renderMarkdownPlainText(text, lineState, out, globalText, coreStart);
    }

    if (trailing !== '') {
      openWrappers = transitionWrappers(openWrappers, markdownOuterWrappersOf(format), out);
      renderMarkdownPlainText(trailing, lineState, out, globalText, coreStart + text.length);
    }

    groupStart = groupEnd;
  }

  appendCloseWrappers(openWrappers, out);
  return out.join('');
}
