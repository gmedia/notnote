import { NotNoteError } from '@notnote/shared';
import { isPlainObject } from './database-rows.js';
import { isUuid, type BulkMovePagesInput, type BulkMovePagesResult } from './repository.js';
import { ancestorChain } from './tree.js';

export const MAX_BULK_MOVE_PAGES = 100;

const ITEM_SKIP_CODES = new Set([
  'forbidden',
  'page_not_found',
  'invalid_parent',
  'page_cycle',
  'manager_required',
]);

export type BulkMovePlan =
  | { readonly kind: 'invalidParent' }
  | { readonly kind: 'forbiddenParent' }
  | { readonly kind: 'skipAll' }
  | {
      readonly kind: 'move';
      readonly candidates: readonly string[];
      readonly skipped: number;
    };

function bad(message: string): never {
  throw new NotNoteError('invalid_body', message);
}

/** Checks the raw 1..100 ID list and returns lowercase unique IDs in request order. */
export function normalizeBulkMoveIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_BULK_MOVE_PAGES)
    return bad(`pageIds must be an array of 1 to ${MAX_BULK_MOVE_PAGES} UUID strings`);
  if (!value.every(isUuid)) return bad('Each pageId must be a UUID string');
  return [...new Set(value.map((id) => id.toLowerCase()))];
}

export function normalizeBulkMoveParent(value: unknown): string | null {
  if (value === null) return null;
  if (!isUuid(value)) return bad('parentId must be a UUID or null');
  return value.toLowerCase();
}

/** Body of `POST /v1/workspaces/:workspaceId/pages/bulk-move`: exactly `pageIds` and `parentId`. */
export function parseBulkMoveBody(body: unknown): BulkMovePagesInput {
  if (
    !isPlainObject(body) ||
    Object.keys(body).length !== 2 ||
    !Object.hasOwn(body, 'pageIds') ||
    !Object.hasOwn(body, 'parentId')
  )
    return bad('Body must be an object with only pageIds and parentId');
  return {
    pageIds: normalizeBulkMoveIds(body['pageIds']),
    parentId: normalizeBulkMoveParent(body['parentId']),
  };
}

/**
 * Target checks and static skips on one consistent reading of the tree. `allParents` includes
 * pages in the trash, `liveParents` and `readableIds` only live pages, `readableIds` only pages in
 * the caller's readable page list. Cycle safety follows because every moved page points directly at
 * `parentId` and no moved page equals or has `parentId` as a descendant.
 */
export function planBulkMove(
  uniqueIds: readonly string[],
  parentId: string | null,
  allParents: ReadonlyMap<string, string | null>,
  liveParents: ReadonlyMap<string, string | null>,
  readableIds: ReadonlySet<string>,
): BulkMovePlan {
  if (parentId !== null) {
    if (!allParents.has(parentId)) return { kind: 'invalidParent' };
    if (!liveParents.has(parentId)) return { kind: 'skipAll' };
    if (!readableIds.has(parentId)) return { kind: 'forbiddenParent' };
  }
  const targetAncestors = new Set(parentId === null ? [] : ancestorChain(allParents, parentId));
  const candidates = uniqueIds.filter(
    (id) =>
      readableIds.has(id) &&
      liveParents.has(id) &&
      id !== parentId &&
      !targetAncestors.has(id) &&
      (liveParents.get(id) ?? null) !== parentId,
  );
  return {
    kind: 'move',
    candidates,
    skipped: uniqueIds.length - candidates.length,
  };
}

/**
 * Runs planned moves one at a time through the store's existing single-page move so permissions,
 * timestamps and closure rows match single moves. `move` resolves to `false` for a same-parent no-op
 * (its parent was already `parentId` inside the update transaction), which counts in `skipped` rather
 * than `moved`. Only expected per-page domain refusals are counted in `skipped`; infrastructure and
 * other errors propagate.
 */
export async function executeBulkMove(
  plan: BulkMovePlan,
  uniqueCount: number,
  move: (pageId: string) => Promise<unknown>,
): Promise<BulkMovePagesResult> {
  if (plan.kind === 'invalidParent')
    throw new NotNoteError('invalid_parent', 'Parent page does not belong to this workspace');
  if (plan.kind === 'forbiddenParent') throw new NotNoteError('forbidden', 'Forbidden');
  if (plan.kind === 'skipAll') return { moved: [], skipped: uniqueCount };
  const { candidates, skipped: initialSkipped } = plan;
  const moved: string[] = [];
  let skipped = initialSkipped;
  for (const id of candidates) {
    try {
      const changed = await move(id);
      if (changed === false) skipped += 1;
      else moved.push(id);
    } catch (error) {
      if (!(error instanceof NotNoteError) || !ITEM_SKIP_CODES.has(error.code)) throw error;
      skipped += 1;
    }
  }
  return { moved, skipped };
}
