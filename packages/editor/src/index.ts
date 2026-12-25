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
