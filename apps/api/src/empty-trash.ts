import { NotNoteError } from '@notnote/shared';
import type { EmptyTrashResult } from './repository.js';
import { ancestorChain } from './tree.js';

export type TrashEmptyStepResult = 'deleted' | 'skipped' | 'gone';

export interface TrashEmptyStepOutcome {
  readonly status: TrashEmptyStepResult;
  /** Trash entries this step actually removed (0 unless `status` is `'deleted'`). */
  readonly deletedEntries: number;
}

/** One consistent reading of the trash of a workspace. */
export interface TrashSnapshot {
  /** All entries, newest first, also those that the caller may not delete. */
  readonly entryIds: readonly string[];
  /** The entries on which the caller has `manage`, in the same order. */
  readonly deletableIds: readonly string[];
  /** The real parents of all pages of the workspace, also of those in the trash. */
  readonly parentsById: ReadonlyMap<string, string | null>;
}

export interface TrashEmptyPlan {
  readonly tops: readonly string[];
  /** Disjoint groups of trash entries assigned to each top (includes the top itself). */
  readonly groups: ReadonlyMap<string, readonly string[]>;
  /** Trash entries in no top's subtree: never deleted directly, left in the trash. */
  readonly unattached: readonly string[];
}

/**
 * Keeps the entries of the given ordered trash-entry ID list that have no strict ancestor in that
 * same list, preserving order. Ancestry comes from the real parent map of all pages, never from a
 * DTO parent field that is nulled for a hidden parent.
 */
export function topTrashEntryIds(
  entryIdsInOrder: readonly string[],
  parentsById: ReadonlyMap<string, string | null>,
): string[] {
  const candidates = new Set(entryIdsInOrder);
  return entryIdsInOrder.filter(
    (id) => !ancestorChain(parentsById, id).some((ancestor) => candidates.has(ancestor)),
  );
}

/**
 * Separates top-only deletion from entry accounting. Only `tops` (deletable entries with no
 * deletable strict ancestor) are passed to `removeTop`, while every trash entry is placed
 * in exactly one group or in `unattached` so each is accounted once.
 */
export function planTrashEmpty(
  entryIdsInOrder: readonly string[],
  deletableEntryIds: readonly string[],
  parentsById: ReadonlyMap<string, string | null>,
): TrashEmptyPlan {
  const tops = topTrashEntryIds(deletableEntryIds, parentsById);
  const topSet = new Set(tops);
  const groups = new Map<string, string[]>(tops.map((id) => [id, []]));
  const unattached: string[] = [];
  for (const id of new Set(entryIdsInOrder)) {
    const owner = [id, ...ancestorChain(parentsById, id)].find((ancestor) => topSet.has(ancestor));
    if (owner === undefined) unattached.push(id);
    else groups.get(owner)?.push(id);
  }
  return { tops, groups, unattached };
}

/**
 * Calls `removeTop` for one top entry after another and stops at the first thrown error, so the
 * subtrees already removed stay removed. Each `removeTop` must remove its own subtree atomically.
 *
 * Others can restore, delete or trash pages between two steps, so a plan can be out of date: a nested
 * entry stays behind when its top is restored. After each pass the trash is therefore read again,
 * until a reading has no top that was not tried yet. `skipped` is the number of entries in that last
 * reading, so it never misses an entry that stayed and never counts one that has left the trash. Only
 * entries of the first reading take part, each is tried at most once, and so the loop always ends.
 */
export async function emptyTrashSequence(
  readTrash: () => Promise<TrashSnapshot> | TrashSnapshot,
  removeTop: (id: string) => Promise<TrashEmptyStepOutcome> | TrashEmptyStepOutcome,
): Promise<EmptyTrashResult> {
  let trash = await readTrash();
  const initial = new Set(trash.entryIds);
  const tried = new Set<string>();
  let deleted = 0;
  let skipped = 0;
  try {
    for (;;) {
      const plan = planTrashEmpty(
        trash.entryIds.filter((id) => initial.has(id)),
        trash.deletableIds.filter((id) => initial.has(id)),
        trash.parentsById,
      );
      const triedBefore = tried.size;
      skipped = plan.unattached.length;
      for (const id of plan.tops) {
        let status: TrashEmptyStepResult = 'skipped';
        if (!tried.has(id)) {
          tried.add(id);
          const outcome = await removeTop(id);
          status = outcome.status;
          deleted += outcome.deletedEntries;
        }
        if (status === 'skipped') skipped += plan.groups.get(id)?.length ?? 0;
      }
      if (tried.size === triedBefore) return { deleted, skipped };
      trash = await readTrash();
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const message = `Emptying the trash failed after ${deleted} deleted and ${skipped} skipped: ${detail}`;
    if (error instanceof NotNoteError && error.code === 'workspace_not_found') {
      throw new NotNoteError('workspace_not_found', message, { cause: error });
    }
    throw new NotNoteError('trash_empty_failed', message, { cause: error });
  }
}
