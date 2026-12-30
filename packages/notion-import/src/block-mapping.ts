import { NotNoteError, assertNever } from '@notnote/shared';
import type { BlockType, RichTextSpan } from '@notnote/shared';
import type { BlockTree } from './block-tree.js';
import type { NotionBlock } from './client.js';
import { isRecord } from './database-schema.js';
import { NOTION_BLOCK_MAP } from './index.js';
import type { NotionBlockType } from './index.js';
import { isSafeRichTextHref, mapNotionRichText } from './rich-text.js';
import type { NotionRichTextInput } from './rich-text.js';

/** A key is only present for the block types named in its comment. */
export interface MappedBlockProps {
  /** `task` */
  readonly checked?: boolean;
  /** `code` */
  readonly language?: string;
  /** `equation` */
  readonly expression?: string;
  /** `callout` with an emoji */
  readonly icon?: string;
  /**
   * `bookmark`, `embed`, `link_preview` and media. Absent when the URL is not safe.
   * `runImport` also sets it for `link_to_page`, `child_page` and `child_database`.
   */
  readonly url?: string;
  /** `bookmark`, `embed`, `link_preview` and media */
  readonly caption?: readonly RichTextSpan[];
  /** `table` */
  readonly hasColumnHeader?: boolean;
  /** `table` */
  readonly hasRowHeader?: boolean;
  /** `table_row` */
  readonly cells?: readonly (readonly RichTextSpan[])[];
  /** `link_to_page`, `child_page`, `child_database` and a copied `synced_block`: a Notion ID */
  readonly targetId?: string;
  /** `child_page`: the ID of the new page. Only `runImport` sets it. */
  readonly pageId?: string;
  /** `child_page` and `child_database` */
  readonly title?: string;
  /** Headings that are a toggle */
  readonly isToggleable?: true;
}

export interface MappedBlock {
  readonly id: string;
  readonly parentId: string | null;
  readonly position: number;
  readonly type: BlockType;
  readonly text: readonly RichTextSpan[];
  readonly props: MappedBlockProps;
}

export interface BlockPlaceholder {
  readonly id: string;
  /** The type name from Notion. */
  readonly type: string;
  readonly reason: string;
}

export type BlockLoss =
  | 'block_color'
  | 'icon'
  | 'unsafe_url'
  | 'code_caption'
  | 'file_name'
  | 'list_numbering'
  | 'column_width'
  | 'merged_cells'
  | 'meeting_details'
  | 'mention'
  | 'inline_equation';

export interface LossyBlock {
  readonly id: string;
  readonly loss: BlockLoss;
}

export interface BlockLinkTotals {
  readonly linksTotal: number;
  readonly linksResolved: number;
}

export interface NotionHostedFile {
  readonly blockId: string;
  /** As Notion sent it, also when it is not safe for `props`. Check it before a download. */
  readonly url: string;
  readonly expiresAt: string;
}

export interface BlockMapping {
  readonly blocks: readonly MappedBlock[];
  /** Exactly the blocks with the type `unsupported`. */
  readonly placeholders: readonly BlockPlaceholder[];
  readonly lossy: readonly LossyBlock[];
  readonly links: BlockLinkTotals;
  readonly files: readonly NotionHostedFile[];
}

type Mutable<T> = { -readonly [Key in keyof T]: T[Key] };

/** Collects one block, so a block that fails halfway leaves nothing in the result. */
interface BlockDraft {
  readonly type: BlockType;
  text: readonly RichTextSpan[];
  readonly props: Mutable<MappedBlockProps>;
  readonly losses: Set<BlockLoss>;
  file: Omit<NotionHostedFile, 'blockId'> | null;
  linksTotal: number;
  linksResolved: number;
}

const MEETING_DETAILS = ['status', 'children', 'calendar_event', 'recording'] as const;

/**
 * Maps the nodes of `fetchBlockTree` to NotNote blocks, in the same order.
 *
 * Every node gives exactly one block. A node that cannot be mapped becomes an `unsupported` block
 * without text or props and an entry in `placeholders`, so native blocks and placeholders always
 * add up to all blocks. Nothing else is reported for a placeholder.
 *
 * `lossy` has each loss at most once per block. IDs can repeat in all lists, as they do in the tree.
 */
export function mapNotionBlocks(tree: Pick<BlockTree, 'nodes'>): BlockMapping {
  const blocks: MappedBlock[] = [];
  const placeholders: BlockPlaceholder[] = [];
  const lossy: LossyBlock[] = [];
  const files: NotionHostedFile[] = [];
  let linksTotal = 0;
  let linksResolved = 0;

  for (const { id, parentId, position, block } of tree.nodes) {
    const notionType = typeof block['type'] === 'string' ? block['type'] : 'unknown';
    const draft = readNode(id, notionType, block);
    if (typeof draft === 'string') {
      blocks.push({ id, parentId, position, type: 'unsupported', text: [], props: {} });
      placeholders.push({ id, type: notionType, reason: draft });
      continue;
    }
    const { type, text, props } = draft;
    blocks.push({ id, parentId, position, type, text, props });
    for (const loss of draft.losses) {
      lossy.push({ id, loss });
    }
    if (draft.file !== null) {
      files.push({ blockId: id, ...draft.file });
    }
    linksTotal += draft.linksTotal;
    linksResolved += draft.linksResolved;
  }

  return { blocks, placeholders, lossy, links: { linksTotal, linksResolved }, files };
}

/** Ends the reading of one block. `readNode` turns it into a placeholder. */
function invalid(reason: string): never {
  throw new NotNoteError('invalid_block', reason);
}

/** Returns the reason when the block has to become a placeholder. */
function readNode(id: string, type: string, block: NotionBlock): BlockDraft | string {
  if (!isKnownType(type)) {
    return 'the block type is unknown';
  }
  if (type === 'unsupported') {
    const content = block[type];
    const original = isRecord(content) ? content['block_type'] : undefined;
    const suffix = typeof original === 'string' ? `: ${original}` : '';
    return `the Notion API does not support this block${suffix}`;
  }
  try {
    return readBlock(id, type, block);
  } catch (error) {
    if (error instanceof NotNoteError) {
      return error.message;
    }
    throw error;
  }
}

function isKnownType(type: string): type is NotionBlockType {
  return Object.hasOwn(NOTION_BLOCK_MAP, type);
}

function readBlock(
  id: string,
  type: Exclude<NotionBlockType, 'unsupported'>,
  block: NotionBlock,
): BlockDraft {
  const content = block[type];
  if (!isRecord(content)) {
    return invalid(`${type} must be an object`);
  }
  const draft: BlockDraft = {
    type: NOTION_BLOCK_MAP[type],
    text: [],
    props: {},
    losses: new Set(),
    file: null,
    linksTotal: 0,
    linksResolved: 0,
  };
  const { props, losses } = draft;
  const path = (key: string): string => `${type}.${key}`;
  const readText = (key: string): RichTextSpan[] => readRichText(content[key], path(key), draft);
  const readCaption = (): RichTextSpan[] =>
    isAbsent(content['caption']) ? [] : readText('caption');

  if (!isAbsent(content['color']) && readString(content['color'], path('color')) !== 'default') {
    losses.add('block_color');
  }

  switch (type) {
    case 'paragraph':
      draft.text = readText('rich_text');
      // Notion shows it on the label of a tab.
      if (!isAbsent(content['icon'])) {
        losses.add('icon');
      }
      break;
    case 'bulleted_list_item':
    case 'toggle':
    case 'quote':
    case 'template':
      draft.text = readText('rich_text');
      break;
    case 'heading_1':
    case 'heading_2':
    case 'heading_3':
    case 'heading_4':
      draft.text = readText('rich_text');
      if (readOptionalFlag(content['is_toggleable'], path('is_toggleable'))) {
        props.isToggleable = true;
      }
      break;
    case 'numbered_list_item':
      draft.text = readText('rich_text');
      if (
        (content['list_start_index'] ?? 1) !== 1 ||
        (content['list_format'] ?? 'numbers') !== 'numbers'
      ) {
        losses.add('list_numbering');
      }
      break;
    case 'to_do':
      draft.text = readText('rich_text');
      props.checked = readOptionalFlag(content['checked'], path('checked'));
      break;
    case 'callout':
      draft.text = readText('rich_text');
      readIcon(content['icon'], path('icon'), draft);
      break;
    case 'code': {
      draft.text = readText('rich_text');
      props.language = readString(content['language'], path('language'));
      const { linksResolved } = draft;
      if (readCaption().length > 0) {
        losses.add('code_caption');
      }
      // The caption is not in the result, so its links count but are not resolved.
      draft.linksResolved = linksResolved;
      break;
    }
    case 'equation':
      props.expression = readString(content['expression'], path('expression'));
      break;
    case 'bookmark':
    case 'embed':
    case 'link_preview':
      readUrl(readString(content['url'], path('url')), draft);
      props.caption = readCaption();
      break;
    case 'image':
    case 'video':
    case 'audio':
    case 'file':
    case 'pdf':
      readFile(content, type, draft);
      props.caption = readCaption();
      break;
    case 'table':
      props.hasColumnHeader = readFlag(content['has_column_header'], path('has_column_header'));
      props.hasRowHeader = readFlag(content['has_row_header'], path('has_row_header'));
      if (Array.isArray(content['merged_cells']) && content['merged_cells'].length > 0) {
        losses.add('merged_cells');
      }
      break;
    case 'table_row':
      props.cells = readList(content['cells'], path('cells')).map((cell) =>
        readRichText(cell, path('cells'), draft),
      );
      break;
    case 'column':
      if (!isAbsent(content['width_ratio'])) {
        losses.add('column_width');
      }
      break;
    case 'child_page':
    case 'child_database':
      // Notion gives the block the ID of the page or the database.
      props.targetId = id;
      props.title = readString(content['title'], path('title'));
      break;
    case 'synced_block': {
      const source = content['synced_from'];
      if (source === null) {
        break;
      }
      if (!isRecord(source)) {
        return invalid(`${path('synced_from')} must be null or an object`);
      }
      props.targetId = readString(source['block_id'], path('synced_from.block_id'));
      break;
    }
    case 'link_to_page': {
      const target = content['type'];
      if (target !== 'page_id' && target !== 'database_id') {
        return invalid(`${path('type')} must be page_id or database_id`);
      }
      props.targetId = readString(content[target], path(target));
      break;
    }
    case 'meeting_notes':
    case 'transcription':
      draft.text = isAbsent(content['title']) ? [] : readText('title');
      if (MEETING_DETAILS.some((key) => !isAbsent(content[key]))) {
        losses.add('meeting_details');
      }
      break;
    case 'divider':
    case 'breadcrumb':
    case 'table_of_contents':
    case 'column_list':
    case 'tab':
      break;
    default:
      return assertNever(type, 'readBlock');
  }
  return draft;
}

function isAbsent(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}

function readString(value: unknown, path: string): string {
  return typeof value === 'string' ? value : invalid(`${path} must be a string`);
}

function readFlag(value: unknown, path: string): boolean {
  return typeof value === 'boolean' ? value : invalid(`${path} must be a boolean`);
}

/** Notion documents some flags as optional. A flag that is not there is off. */
function readOptionalFlag(value: unknown, path: string): boolean {
  return value === undefined ? false : readFlag(value, path);
}

function readList(value: unknown, path: string): readonly unknown[] {
  return Array.isArray(value) ? value : invalid(`${path} must be an array`);
}

function readRichText(value: unknown, path: string, draft: BlockDraft): RichTextSpan[] {
  const parts = readList(value, path).map((part): NotionRichTextInput => {
    if (!isRecord(part)) {
      return invalid(`${path} must contain only rich text objects`);
    }
    if (part['type'] === 'mention') {
      draft.losses.add('mention');
    } else if (part['type'] === 'equation') {
      draft.losses.add('inline_equation');
    }
    return toRichTextInput(part, path);
  });
  const { spans, linksTotal, linksResolved } = mapNotionRichText(parts);
  draft.linksTotal += linksTotal;
  draft.linksResolved += linksResolved;
  return spans;
}

function toRichTextInput(part: Record<string, unknown>, path: string): NotionRichTextInput {
  const { href, annotations } = part;
  if (href !== null && typeof href !== 'string') {
    return invalid(`${path} must have a string or null href in every part`);
  }
  if (!isRecord(annotations)) {
    return invalid(`${path} must have annotations in every part`);
  }
  const annotation = (key: string): boolean =>
    readFlag(annotations[key], `${path} annotation ${key}`);
  return {
    plainText: readString(part['plain_text'], `${path} plain_text`),
    href,
    annotations: {
      bold: annotation('bold'),
      italic: annotation('italic'),
      strikethrough: annotation('strikethrough'),
      underline: annotation('underline'),
      code: annotation('code'),
      color: readString(annotations['color'], `${path} annotation color`),
    },
  };
}

function readIcon(icon: unknown, path: string, draft: BlockDraft): void {
  if (isAbsent(icon)) {
    return;
  }
  if (!isRecord(icon)) {
    return invalid(`${path} must be null or an object`);
  }
  if (icon['type'] === 'emoji' || icon['emoji'] !== undefined) {
    draft.props.icon = readString(icon['emoji'], `${path}.emoji`);
  } else {
    draft.losses.add('icon');
  }
}

function readUrl(url: string, draft: BlockDraft): void {
  if (isSafeRichTextHref(url)) {
    draft.props.url = url;
  } else {
    draft.losses.add('unsafe_url');
  }
}

function readFile(content: Record<string, unknown>, type: string, draft: BlockDraft): void {
  const source = content['type'];
  if (source !== 'file' && source !== 'external') {
    return invalid(`${type}.type must be file or external`);
  }
  const file = content[source];
  const path = `${type}.${source}`;
  if (!isRecord(file)) {
    return invalid(`${path} must be an object`);
  }
  const url = readString(file['url'], `${path}.url`);
  readUrl(url, draft);
  if (source === 'file') {
    draft.file = { url, expiresAt: readString(file['expiry_time'], `${path}.expiry_time`) };
  }
  if (!isAbsent(content['name']) && content['name'] !== '') {
    draft.losses.add('file_name');
  }
}
