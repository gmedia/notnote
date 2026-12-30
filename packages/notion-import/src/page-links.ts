import type { RichTextSpan } from '@notnote/shared';
import type { MappedBlock, MappedBlockProps } from './block-mapping.js';
import { comparableId } from './block-tree.js';
import type { BlockTreeNode } from './block-tree.js';
import { isRecord } from './database-schema.js';

const NOTION_ORIGIN = 'https://www.notion.so';
const NOTION_DOMAINS = ['notion.so', 'notion.com', 'notion.site'];
const COMPACT_UUID = /^[0-9a-f]{32}$/;
const UUID_LENGTHS = [36, 32];

export interface NewPageLink {
  readonly url: string;
  readonly title: string;
  /** The ID of the new page. A database has none. */
  readonly pageId?: string;
}

export interface PageLinkReplacement {
  readonly blocks: readonly MappedBlock[];
  /** The `comparableId` of every Notion page and database that the blocks link to, each once. */
  readonly targets: readonly string[];
  /** Links that `mapNotionBlocks` does not count: bookmarks, embeds and blocks that are a link. */
  readonly uncounted: number;
  /** Links that still lead to Notion. */
  readonly unresolved: number;
  /** Blocks with a replaced link that led to one block of the page. */
  readonly lostAnchors: readonly string[];
}

function idAtEnd(text: string): string | null {
  for (const length of UUID_LENGTHS) {
    const id = comparableId(text.slice(-length));
    const isWhole = text.length === length || text.at(-length - 1) === '-';
    if (isWhole && COMPACT_UUID.test(id)) {
      return id;
    }
  }
  return null;
}

/** Returns the `comparableId` of the page or database that a Notion URL opens. */
export function notionPageKey(link: string): string | null {
  if (!URL.canParse(link)) {
    return null;
  }
  const { hostname, pathname, searchParams } = new URL(link);
  if (!NOTION_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))) {
    return null;
  }
  const lastSegment = pathname.split('/').findLast((segment) => segment !== '') ?? '';
  return idAtEnd(searchParams.get('p') ?? '') ?? idAtEnd(lastSegment);
}

function absoluteLinks(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(absoluteLinks);
  }
  if (!isRecord(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, content]) => {
      const isPath =
        key === 'href' &&
        typeof content === 'string' &&
        content.startsWith('/') &&
        !content.startsWith('//');
      return [key, isPath ? NOTION_ORIGIN + content : absoluteLinks(content)];
    }),
  );
}

/** Notion gives links inside a workspace as a path, which `mapNotionBlocks` would drop. */
export function withAbsoluteLinks(node: BlockTreeNode): BlockTreeNode {
  const type = node.block['type'];
  return typeof type === 'string'
    ? { ...node, block: { ...node.block, [type]: absoluteLinks(node.block[type]) } }
    : node;
}

/** Replaces the links to all pages in `newLinks` and counts the links to other Notion pages. */
export function replacePageLinks(
  blocks: readonly MappedBlock[],
  newLinks: ReadonlyMap<string, NewPageLink>,
): PageLinkReplacement {
  const targets = new Set<string>();
  const lostAnchors = new Set<string>();
  let uncounted = 0;
  let unresolved = 0;

  const find = (target: string): NewPageLink | undefined => {
    targets.add(target);
    const found = newLinks.get(target);
    if (found === undefined) {
      unresolved += 1;
    }
    return found;
  };
  const replaceUrl = (blockId: string, link: string): string => {
    const target = notionPageKey(link);
    const found = target === null ? undefined : find(target);
    if (found !== undefined && new URL(link).hash !== '') {
      lostAnchors.add(blockId);
    }
    return found?.url ?? link;
  };
  const replaceSpans = (blockId: string, spans: readonly RichTextSpan[]): RichTextSpan[] =>
    spans.map((span) =>
      span.link === null ? span : { ...span, link: replaceUrl(blockId, span.link) },
    );
  const replaceProps = ({ id, type, props }: MappedBlock): MappedBlockProps => {
    const { caption, cells, url, targetId } = props;
    const texts = {
      ...props,
      ...(caption === undefined ? {} : { caption: replaceSpans(id, caption) }),
      ...(cells === undefined ? {} : { cells: cells.map((cell) => replaceSpans(id, cell)) }),
    };
    if (type === 'bookmark' || type === 'embed' || type === 'link_preview') {
      if (url === undefined || notionPageKey(url) === null) {
        return texts;
      }
      uncounted += 1;
      return { ...texts, url: replaceUrl(id, url) };
    }
    if (type === 'child_page' || type === 'child_database' || type === 'link_to_page') {
      if (targetId === undefined) {
        return texts;
      }
      uncounted += 1;
      const found = find(comparableId(targetId));
      if (found === undefined) {
        return texts;
      }
      const { url: newUrl, title, pageId } = found;
      const newPage = type === 'child_page' && pageId !== undefined ? { pageId } : {};
      return { ...texts, ...newPage, url: newUrl, title: props.title || title };
    }
    return texts;
  };

  const replaced = blocks.map((block) => ({
    ...block,
    text: replaceSpans(block.id, block.text),
    props: replaceProps(block),
  }));
  return {
    blocks: replaced,
    targets: [...targets],
    uncounted,
    unresolved,
    lostAnchors: [...lostAnchors],
  };
}
