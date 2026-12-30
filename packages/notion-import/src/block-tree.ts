import { NotNoteError } from '@notnote/shared';
import type { NotionBlock, NotionClient } from './client.js';

const DEFAULT_MAX_DEPTH = 50;
const DEFAULT_MAX_BLOCKS = 100_000;
const DEFAULT_CONCURRENCY = 3;
const COMPACT_UUID = /^[0-9a-f]{32}$/;

export interface FetchBlockTreeOptions {
  /** Deepest `depth` a node can have. A direct child of the page has depth 1. Default 50. */
  readonly maxDepth?: number;
  /** Highest number of nodes in the result. Default 100,000. */
  readonly maxBlocks?: number;
  /** Highest number of `listBlockChildren` calls that run at the same time. Default 3. */
  readonly concurrency?: number;
  /** Stops the work. The promise then rejects with the reason of this signal. */
  readonly signal?: AbortSignal;
}

export type BlockTreeSkipReason =
  'separate_page' | 'max_depth' | 'max_blocks' | 'cycle' | 'unsupported';

export interface BlockTreeNode {
  readonly id: string;
  /** `null` for a direct child of the page. */
  readonly parentId: string | null;
  /** Counts from 0 within one parent. */
  readonly position: number;
  /** Levels below the page: 1 for its direct children. */
  readonly depth: number;
  /** The object from the client. */
  readonly block: NotionBlock;
}

export interface SkippedBlockChildren {
  readonly id: string;
  readonly reason: BlockTreeSkipReason;
}

export interface BlockTree {
  /** Document order, parent before child. */
  readonly nodes: readonly BlockTreeNode[];
  /** Blocks whose children are not in `nodes`, in document order. */
  readonly skipped: readonly SkippedBlockChildren[];
}

interface ParsedBlock {
  readonly id: string;
  readonly type: string;
  readonly hasChildren: boolean;
  /** The block that owns the children: the original for a synced copy, else the block itself. */
  readonly contentId: string;
  readonly block: NotionBlock;
}

/** A place in the tree. An ID is not unique: a copied synced block repeats the IDs of its original. */
interface TreeEntry {
  readonly id: string;
  readonly idKey: string;
  readonly contentKey: string;
  readonly depth: number;
  readonly parent: TreeEntry | null;
  readonly node: BlockTreeNode | null;
  readonly children: TreeEntry[];
  skipReason: BlockTreeSkipReason | null;
}

/**
 * Reads the complete block tree of a page, level by level.
 *
 * Children lists are requested in groups of at most `concurrency` and added in a fixed order, so
 * neither the tree nor the set of requests depends on which answer arrives first. The first error
 * rejects the promise, and no further request starts, also not in the same group.
 *
 * `maxBlocks` never cuts a children list in half. The first list that does not fit ends the
 * reading: its block and every block still waiting get the reason `max_blocks`. Upper levels are
 * read first, so they are kept. If the direct children of the page do not fit, `nodes` is empty
 * and the entry has the ID of the page.
 *
 * Node IDs can repeat, because Notion returns the original blocks as children of a copied
 * `synced_block`. Use the document order with `depth` to tell such nodes apart. Their `parentId` is
 * the copy, because the original can be on another page and then is not in `nodes`.
 */
export async function fetchBlockTree(
  client: Pick<NotionClient, 'listBlockChildren'>,
  pageId: string,
  options: FetchBlockTreeOptions = {},
): Promise<BlockTree> {
  const maxDepth = positiveInteger('maxDepth', options.maxDepth, DEFAULT_MAX_DEPTH);
  const maxBlocks = positiveInteger('maxBlocks', options.maxBlocks, DEFAULT_MAX_BLOCKS);
  const concurrency = positiveInteger('concurrency', options.concurrency, DEFAULT_CONCURRENCY);
  const { signal } = options;

  let hasFailed = false;

  /** Checks every block of the answer, also when the list does not fit into `maxBlocks`. */
  const readChildren = async (parent: TreeEntry): Promise<readonly ParsedBlock[]> => {
    try {
      signal?.throwIfAborted();
      const blocks = await client.listBlockChildren(parent.id);
      return blocks.map(parseBlock);
    } catch (error) {
      hasFailed = true;
      throw error;
    }
  };

  const readGroup = async (
    group: readonly TreeEntry[],
  ): Promise<readonly (readonly ParsedBlock[])[]> => {
    const answers: Promise<readonly ParsedBlock[]>[] = [];
    for (const parent of group) {
      if (hasFailed) {
        break;
      }
      answers.push(readChildren(parent));
      // Lets a request that failed at once set `hasFailed` before the next one starts.
      await Promise.resolve();
    }
    return Promise.all(answers);
  };

  const page: TreeEntry = {
    id: pageId,
    idKey: comparableId(pageId),
    contentKey: comparableId(pageId),
    depth: 0,
    parent: null,
    node: null,
    children: [],
    skipReason: null,
  };
  const waiting: TreeEntry[] = [page];
  let next = 0;
  let blockCount = 0;
  let isFull = false;

  while (next < waiting.length && !isFull) {
    const group = waiting.slice(next, next + concurrency);
    const answers = await untilAborted(readGroup(group), signal);
    signal?.throwIfAborted();

    for (const [index, blocks] of answers.entries()) {
      const parent = group[index];
      if (parent === undefined || blockCount + blocks.length > maxBlocks) {
        isFull = true;
        break;
      }
      next += 1;
      blockCount += blocks.length;
      for (const [position, parsed] of blocks.entries()) {
        const child = createEntry(parsed, position, parent);
        parent.children.push(child);
        if (parsed.hasChildren) {
          child.skipReason = reasonNotToRead(child, parsed.type, maxDepth);
          if (child.skipReason === null) {
            waiting.push(child);
          }
        }
      }
      if (blockCount === maxBlocks) {
        isFull = true;
        break;
      }
    }
  }

  for (const entry of waiting.slice(next)) {
    entry.skipReason = 'max_blocks';
  }
  return flatten(page);
}

function positiveInteger(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new NotNoteError('invalid_options', name + ' must be a positive integer');
  }
  return value;
}

function parseBlock(block: NotionBlock): ParsedBlock {
  const { id, type, has_children: hasChildren } = block;
  if (typeof id !== 'string' || typeof type !== 'string' || typeof hasChildren !== 'boolean') {
    throw new NotNoteError(
      'invalid_response',
      'Notion block must have a string id, a string type and a boolean has_children',
    );
  }
  return { id, type, hasChildren, contentId: originalId(block) ?? id, block };
}

function originalId(block: NotionBlock): string | null {
  if (block['type'] !== 'synced_block') {
    return null;
  }
  const source = property(property(block['synced_block'], 'synced_from'), 'block_id');
  return typeof source === 'string' ? source : null;
}

function property(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

function createEntry(parsed: ParsedBlock, position: number, parent: TreeEntry): TreeEntry {
  const { id, block } = parsed;
  const depth = parent.depth + 1;
  const parentId = parent.node === null ? null : parent.id;
  return {
    id,
    idKey: comparableId(id),
    contentKey: comparableId(parsed.contentId),
    depth,
    parent,
    node: { id, parentId, position, depth, block },
    children: [],
    skipReason: null,
  };
}

/**
 * The type decides first: children that belong elsewhere or cannot be read are never requested, so
 * `separate_page` and `unsupported` win over `cycle`, and `cycle` wins over `max_depth`.
 *
 * A synced copy has its own ID but the children of its original. Below that original it would
 * repeat the content that is being read, so the owner of the children is compared too.
 */
function reasonNotToRead(
  entry: TreeEntry,
  type: string,
  maxDepth: number,
): BlockTreeSkipReason | null {
  if (type === 'child_page' || type === 'child_database') {
    return 'separate_page';
  }
  if (type === 'unsupported') {
    return 'unsupported';
  }
  for (let ancestor = entry.parent; ancestor !== null; ancestor = ancestor.parent) {
    if (ancestor.idKey === entry.idKey || ancestor.contentKey === entry.contentKey) {
      return 'cycle';
    }
  }
  return entry.depth >= maxDepth ? 'max_depth' : null;
}

/**
 * Notion accepts a UUID with or without dashes, so a page ID can differ in form from block IDs.
 * Any other ID is compared exactly as it is, because its dashes and case could matter.
 */
export function comparableId(id: string): string {
  const compact = id.replaceAll('-', '').toLowerCase();
  return COMPACT_UUID.test(compact) ? compact : id;
}

/** Walks the tree with its own stack, because a deep tree would overflow the call stack. */
function flatten(page: TreeEntry): BlockTree {
  const nodes: BlockTreeNode[] = [];
  const skipped: SkippedBlockChildren[] = [];
  const stack: TreeEntry[] = [page];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    if (entry.node !== null) {
      nodes.push(entry.node);
    }
    if (entry.skipReason !== null) {
      skipped.push({ id: entry.id, reason: entry.skipReason });
    }
    for (const child of entry.children.toReversed()) {
      stack.push(child);
    }
  }
  return { nodes, skipped };
}

/**
 * Rejects as soon as the signal aborts, without waiting for requests that are still running.
 * `work` keeps its handlers after that, so a request that fails late is not an unhandled rejection.
 */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) {
    return work;
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason);
    };
    const stopListening = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        stopListening();
        resolve(value);
      },
      (error: unknown) => {
        stopListening();
        reject(error);
      },
    );
    if (signal.aborted) {
      stopListening();
      onAbort();
    }
  });
}
