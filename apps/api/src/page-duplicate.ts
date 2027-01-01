import { NotNoteError } from '@notnote/shared';
import type { PageCopyEntry, DuplicatePageOptions } from './repository.js';
import { DEFAULT_PAGE_UPDATE_LIMIT, type PageUpdatesStore } from './page-updates.js';

/** Most pages one duplicate call may create, counting the root copy. */
export const MAX_DUPLICATE_PAGES = 500;
export const DUPLICATE_LIMIT_MESSAGE = `Cannot duplicate more than ${MAX_DUPLICATE_PAGES} pages in one call`;
export const DUPLICATE_STORE_UNSUPPORTED_MESSAGE =
  'Page duplicate requires an updates store with atomic appendAll';

function isBodyObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Optional body of the duplicate endpoint: `{}` or omitted means `includeChildren: true`. */
export function parseDuplicatePageBody(body: unknown): DuplicatePageOptions {
  if (!isBodyObject(body)) {
    throw new NotNoteError('invalid_body', 'Request body must be a JSON object');
  }
  if (!Object.hasOwn(body, 'includeChildren')) {
    return { includeChildren: true };
  }
  const value = body['includeChildren'];
  if (typeof value !== 'boolean') {
    throw new NotNoteError('invalid_body', 'includeChildren must be a boolean');
  }
  return { includeChildren: value };
}

/** Groups live page IDs by parent, keeping the list order of the input entries for each parent. */
export function childrenByParentOf(
  orderedPages: Iterable<readonly [id: string, parentId: string | null]>,
): Map<string, string[]> {
  const children = new Map<string, string[]>();
  for (const [id, parentId] of orderedPages) {
    if (parentId === null) continue;
    const list = children.get(parentId) ?? [];
    list.push(id);
    children.set(parentId, list);
  }
  return children;
}

export interface PageCopyPlanInput {
  readonly rootId: string;
  readonly includeChildren: boolean;
  /** Children of each live page in page-list order. */
  readonly childrenByParent: ReadonlyMap<string, readonly string[]>;
  /** Live pages the caller may read, using the page-list visibility rule. */
  readonly visibleIds: ReadonlySet<string>;
}

export interface PageCopyPlan {
  /** Source IDs to copy, root first and descendants in pre-order. */
  readonly sourcePageIds: string[];
  /** Unreadable child roots left out; their subtrees are not followed. */
  readonly skippedUnreadable: number;
}

/**
 * Pure copy plan: depth-first pre-order with a visited set so cycles and repeated links are never
 * followed, pruning children the caller cannot read, and refusing above MAX_DUPLICATE_PAGES before
 * any caller writes anything.
 */
export function planPageCopy(input: PageCopyPlanInput): PageCopyPlan {
  const { rootId, includeChildren, childrenByParent, visibleIds } = input;
  const sourcePageIds: string[] = [rootId];
  const visited = new Set<string>([rootId]);
  let skippedUnreadable = 0;
  if (!includeChildren) return { sourcePageIds, skippedUnreadable };

  const stack: { id: string; nextIndex: number }[] = [{ id: rootId, nextIndex: 0 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame === undefined) break;
    const children = childrenByParent.get(frame.id) ?? [];
    const childId = children[frame.nextIndex];
    frame.nextIndex += 1;
    if (childId === undefined) {
      stack.pop();
      continue;
    }
    if (visited.has(childId)) continue;
    visited.add(childId);
    if (!visibleIds.has(childId)) {
      skippedUnreadable += 1;
      continue;
    }
    sourcePageIds.push(childId);
    if (sourcePageIds.length > MAX_DUPLICATE_PAGES) {
      throw new NotNoteError('duplicate_limit_exceeded', DUPLICATE_LIMIT_MESSAGE);
    }
    stack.push({ id: childId, nextIndex: 0 });
  }
  return { sourcePageIds, skippedUnreadable };
}

async function readAllUpdates(
  userId: string,
  workspaceId: string,
  pageId: string,
  updates: PageUpdatesStore,
): Promise<Buffer[]> {
  const buffers: Buffer[] = [];
  let afterSeq = '0';
  const limit = DEFAULT_PAGE_UPDATE_LIMIT;
  for (;;) {
    const replayed = await updates.replay(userId, workspaceId, pageId, afterSeq, limit);
    for (const item of replayed.updates) {
      buffers.push(Buffer.from(item.update, 'base64'));
    }
    const hasMore = replayed.hasMore ?? replayed.updates.length === limit;
    if (!hasMore || replayed.updates.length === 0 || replayed.nextAfterSeq === afterSeq) break;
    afterSeq = replayed.nextAfterSeq;
  }
  return buffers;
}

/**
 * Duplicate never falls back to sequential `append`, which could leave partial Yjs content on a
 * child when a later update fails. Callers must check this before creating any page rows.
 */
export function assertDuplicateUpdatesStore(
  updates: PageUpdatesStore,
): asserts updates is PageUpdatesStore & {
  appendAll: NonNullable<PageUpdatesStore['appendAll']>;
} {
  if (updates.appendAll === undefined) {
    throw new NotNoteError('duplicate_store_unsupported', DUPLICATE_STORE_UNSUPPORTED_MESSAGE);
  }
}

export interface PageContentCopy {
  readonly sourceId: string;
  readonly targetId: string;
}

/**
 * Copies content between already-created pages through atomic `PageUpdatesStore.appendAll` batches,
 * one per page. Any read or write failure is propagated to the caller instead of being counted as
 * skipped, so a duplicate never reports success with missing content.
 */
export async function copyPageUpdates(
  userId: string,
  workspaceId: string,
  copies: readonly PageContentCopy[],
  updates: PageUpdatesStore,
): Promise<void> {
  assertDuplicateUpdatesStore(updates);
  for (const { sourceId, targetId } of copies) {
    const buffers = await readAllUpdates(userId, workspaceId, sourceId, updates);
    if (buffers.length === 0) continue;
    await updates.appendAll(userId, workspaceId, targetId, buffers);
  }
}

export interface DuplicateRowContentCopy {
  readonly rowId: string;
  readonly sourcePageId: string;
  readonly pageId: string;
}

export interface DuplicateRowContentFailure {
  readonly rowId: string;
  readonly reason: string;
}

/**
 * Copies content of duplicated row pages through atomic `appendAll` batches, one per page. A row
 * whose content read or write fails keeps its new row without content and is reported with a reason,
 * without aborting the copies of the other rows.
 */
export async function copyDuplicatedRowContents(
  userId: string,
  workspaceId: string,
  copies: readonly DuplicateRowContentCopy[],
  updates: PageUpdatesStore,
): Promise<DuplicateRowContentFailure[]> {
  if (copies.length === 0) return [];
  assertDuplicateUpdatesStore(updates);
  const failures: DuplicateRowContentFailure[] = [];
  for (const { rowId, sourcePageId, pageId } of copies) {
    try {
      const buffers = await readAllUpdates(userId, workspaceId, sourcePageId, updates);
      if (buffers.length === 0) continue;
      await updates.appendAll(userId, workspaceId, pageId, buffers);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      failures.push({ rowId, reason: reason.slice(0, 200) });
    }
  }
  return failures;
}

/**
 * Copies content of already-created page copies through atomic `PageUpdatesStore.appendAll` batches,
 * one per page. A page whose content read or write fails keeps no partial content there and is
 * counted in the returned failure count, without aborting the copies of the other pages.
 */
export async function copyDuplicatedPageContents(
  userId: string,
  workspaceId: string,
  copies: readonly PageCopyEntry[],
  updates: PageUpdatesStore,
): Promise<number> {
  assertDuplicateUpdatesStore(updates);
  let failed = 0;
  for (const entry of copies) {
    try {
      const buffers = await readAllUpdates(userId, workspaceId, entry.sourceId, updates);
      if (buffers.length === 0) continue;
      await updates.appendAll(userId, workspaceId, entry.page.id, buffers);
    } catch {
      failed += 1;
    }
  }
  return failed;
}
