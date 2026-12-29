import type { BlockType, RichTextSpan } from '@notnote/shared';
import { plainText, splitTable } from './blocks-markdown.js';
import type { MarkdownBlock } from './blocks-markdown.js';
import { richTextToHtml } from './index.js';
import { escapeAttribute, escapeText, isSafeLink } from './rich-text.js';

export interface BlocksHtmlOptions {
  /** Makes the result a complete document with this title. */
  readonly title?: string;
}

export interface BlocksHtml {
  readonly html: string;
  /** How many blocks of each type are only a name, or a caption without their URL, in `html`. */
  readonly unsupported: ReadonlyMap<string, number>;
}

/** Blocks that are being written. A stack of these replaces recursion. */
interface Frame {
  readonly blocks: readonly MarkdownBlock[];
  /** Closes the element around these blocks. */
  readonly end: string;
  next: number;
  /** The type of the list that is open. */
  list: BlockType | null;
}

interface BlockHtml {
  readonly start: string;
  /** Follows the children. Without it they come after the block instead of inside. */
  readonly end?: string;
  /** The blocks to write next, when these are not the children of the block. */
  readonly children?: readonly MarkdownBlock[];
  readonly unsupported?: boolean;
}

const LIST_TAGS: ReadonlyMap<BlockType, string> = new Map<BlockType, string>([
  ['bulleted_list_item', 'ul'],
  ['numbered_list_item', 'ol'],
  ['task', 'ul'],
]);

const HEADING_TAGS = { heading1: 'h1', heading2: 'h2', heading3: 'h3', heading4: 'h4' };

const URL_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'mailto:']);

/**
 * Writes blocks as HTML that is safe to embed, or as a complete document when there is a title.
 *
 * Everything is escaped, and a link in text that is not `http:`, `https:` or `mailto:` leaves only
 * its text. Children of a block that cannot contain others follow it. NUL and unpaired surrogates
 * become U+FFFD, because HTML and UTF-8 cannot hold them.
 */
export function blocksToHtml(
  blocks: readonly MarkdownBlock[],
  { title }: BlocksHtmlOptions = {},
): BlocksHtml {
  const unsupported = new Map<string, number>();
  const out: string[] = [];
  const stack: Frame[] = [{ blocks, end: '', next: 0, list: null }];

  for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
    const block = frame.blocks[frame.next];
    switchList(out, frame, block);
    if (block === undefined) {
      out.push(frame.end);
      stack.pop();
      continue;
    }
    frame.next += 1;

    const written = writeBlock(block);
    out.push(written.start);
    if (written.unsupported === true) {
      unsupported.set(block.type, (unsupported.get(block.type) ?? 0) + 1);
    }
    const children = written.children ?? block.children ?? [];
    stack.push({ blocks: children, end: written.end ?? '', next: 0, list: null });
  }

  const body = out.join('');
  return { html: replaceInvalid(title === undefined ? body : page(title, body)), unsupported };
}

function page(title: string, body: string): string {
  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${escapeText(title)}</title>`,
    '</head>',
    `<body>${body}</body>`,
    '</html>',
    '',
  ].join('\n');
}

/** With the `u` flag a surrogate only matches when it has no partner. */
function replaceInvalid(html: string): string {
  return html.replace(/\r\n?/g, '\n').replace(/[\0\p{Surrogate}]/gu, '\ufffd');
}

/** Closes and opens lists, so that neighboring items of one type share a list. */
function switchList(out: string[], frame: Frame, block: MarkdownBlock | undefined): void {
  const list = block !== undefined && LIST_TAGS.has(block.type) ? block.type : null;
  if (list === frame.list) return;
  if (frame.list !== null) out.push(`</${LIST_TAGS.get(frame.list)}>`);
  if (list !== null) out.push(`<${LIST_TAGS.get(list)}>`);
  frame.list = list;
}

function writeBlock(block: MarkdownBlock): BlockHtml {
  switch (block.type) {
    case 'paragraph':
      return { start: `<p>${textHtml(block.text)}</p>` };
    case 'heading1':
    case 'heading2':
    case 'heading3':
    case 'heading4': {
      const tag = HEADING_TAGS[block.type];
      return { start: `<${tag}>${textHtml(block.text)}</${tag}>` };
    }
    case 'bulleted_list_item':
    case 'numbered_list_item':
      return { start: `<li>${textHtml(block.text)}`, end: '</li>' };
    case 'task': {
      const checked = block.checked === true ? ' checked' : '';
      const checkbox = `<input type="checkbox" disabled${checked}>`;
      return { start: `<li>${checkbox} ${textHtml(block.text)}`, end: '</li>' };
    }
    case 'toggle':
      return { start: `<details><summary>${textHtml(block.text)}</summary>`, end: '</details>' };
    case 'quote':
    case 'callout': {
      const text = textHtml(block.text);
      const start = text === '' ? '<blockquote>' : `<blockquote><p>${text}</p>`;
      return { start, end: '</blockquote>' };
    }
    case 'code':
      return { start: codeHtml(plainText(block.text), block.language ?? '') };
    case 'equation': {
      const expression = block.expression ?? plainText(block.text);
      return { start: `<p><code>${escapeText(expression)}</code></p>` };
    }
    case 'divider':
      return { start: '<hr>' };
    case 'image':
    case 'video':
    case 'audio':
    case 'file':
    case 'pdf':
    case 'bookmark':
    case 'embed':
    case 'link_preview':
      return urlHtml(block);
    case 'table':
    case 'table_row': {
      const { rows, rest } = splitTable(block);
      return { start: `<table>${rows.map(rowHtml).join('')}</table>`, children: rest };
    }
    default:
      return { start: nameHtml(block.type), unsupported: true };
  }
}

function nameHtml(type: string): string {
  return `<p>[${escapeText(type)}]</p>`;
}

/** Returns the URL as the parser reads it, so that a browser cannot read it in another way. */
function allowedUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!isSafeLink(trimmed) || !URL.canParse(trimmed)) return null;
  const { protocol, href } = new URL(trimmed);
  return URL_PROTOCOLS.has(protocol) ? href : null;
}

function textHtml(spans: readonly RichTextSpan[] = []): string {
  return richTextToHtml(
    spans.map((span) => (span.link === null ? span : { ...span, link: allowedUrl(span.link) })),
  );
}

function codeHtml(code: string, language: string): string {
  const attribute = /^[A-Za-z0-9+#_-]+$/.test(language) ? ` class="language-${language}"` : '';
  return `<pre><code${attribute}>${escapeText(code)}</code></pre>`;
}

function urlHtml({ type, text = [], url = '' }: MarkdownBlock): BlockHtml {
  const address = allowedUrl(url);
  const unsupported = address === null;
  const plainCaption = plainText(text);
  if (type === 'image') {
    // Without a `src` a browser shows the `alt` and loads nothing.
    const source = address === null ? '' : ` src="${escapeAttribute(address)}"`;
    return { start: `<p><img${source} alt="${escapeAttribute(plainCaption)}"></p>`, unsupported };
  }

  // A link cannot contain another link.
  const caption = richTextToHtml(text.map((span) => ({ ...span, link: null })));
  if (address === null) return { start: `<p>${caption}</p>`, unsupported };
  const label = plainCaption.trim() === '' ? escapeText(url.trim()) : caption;
  return { start: `<p><a href="${escapeAttribute(address)}">${label}</a></p>` };
}

function rowHtml({ cells = [] }: MarkdownBlock): string {
  return `<tr>${cells.map((cell) => `<td>${textHtml(cell)}</td>`).join('')}</tr>`;
}
