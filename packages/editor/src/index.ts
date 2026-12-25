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
