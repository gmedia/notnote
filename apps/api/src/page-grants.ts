import { ACCESS_LEVELS, atLeast, resolveChainAccess } from '@notnote/permissions';
import type { AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import { ancestorChain } from './tree.js';
export type GrantsByPageId = ReadonlyMap<string, ReadonlyMap<string, AccessLevel>>;
export function isAccessLevel(value: unknown): value is AccessLevel {
  return typeof value === 'string' && ACCESS_LEVELS.some((level) => level === value);
}
export function effectivePageAccess(
  grants: GrantsByPageId,
  chain: readonly string[],
  memberId: string,
  workspaceDefault: AccessLevel = 'manage',
): AccessLevel {
  return resolveChainAccess(
    chain.map((id) => grants.get(id)?.get(memberId)),
    workspaceDefault,
  );
}
export function hasDeniedAncestorOnChain(
  grants: GrantsByPageId,
  chain: readonly string[],
  memberId: string,
  workspaceDefault: AccessLevel = 'manage',
): boolean {
  // An ancestor is denied when the nearest grant above it is `none`. That is the case for some
  // ancestor exactly when any of them holds `none`, or when the root falls back to a `none` default.
  const levels = chain.slice(1).map((id) => grants.get(id)?.get(memberId));
  if (levels.includes('none')) return true;
  return workspaceDefault === 'none' && levels.length > 0 && levels.at(-1) === undefined;
}
/**
 * Pages of one workspace that a member may see in lists: no page on the way to the root is denied.
 * Every page is resolved once, so the cost does not depend on how deep the tree is.
 */
export function visiblePageIds(
  grants: GrantsByPageId,
  parents: ReadonlyMap<string, string | null>,
  memberId: string,
): ReadonlySet<string> {
  const hidden = new Map<string, boolean>();
  for (const id of parents.keys()) {
    const path: string[] = [];
    let current: string | null = id;
    while (current !== null && !hidden.has(current)) {
      hidden.set(current, false);
      path.push(current);
      current = parents.get(current) ?? null;
    }
    let denied = current !== null && hidden.get(current) === true;
    for (const pageId of path.reverse()) {
      denied ||= grants.get(pageId)?.get(memberId) === 'none';
      hidden.set(pageId, denied);
    }
  }
  return new Set([...parents.keys()].filter((id) => hidden.get(id) === false));
}
export function isPageListVisible(
  grants: GrantsByPageId,
  chain: readonly string[],
  memberId: string,
  workspaceDefault: AccessLevel = 'manage',
): boolean {
  const level = effectivePageAccess(grants, chain, memberId, workspaceDefault);
  return level !== 'none' && !hasDeniedAncestorOnChain(grants, chain, memberId, workspaceDefault);
}
export function canWriteUnderParent(
  grants: GrantsByPageId,
  chain: readonly string[],
  memberId: string,
  workspaceDefault: AccessLevel = 'manage',
): boolean {
  if (chain.length === 0) return true;
  const level = effectivePageAccess(grants, chain, memberId, workspaceDefault);
  return (
    atLeast(level, 'edit') && !hasDeniedAncestorOnChain(grants, chain, memberId, workspaceDefault)
  );
}
export function pageChainFromParents(
  parents: ReadonlyMap<string, string | null>,
  id: string,
): string[] {
  return [id, ...ancestorChain(parents, id)];
}
/** Whether a member may not know the parent of a page. `chain` starts with the page itself. */
export function isParentHidden(
  grants: GrantsByPageId,
  chain: readonly string[],
  memberId: string,
): boolean {
  const parentChain = chain.slice(1);
  return parentChain.length > 0 && !isPageListVisible(grants, parentChain, memberId);
}
/**
 * Checks the level a manager has left after changing their own grant or moving a page. The last
 * manager could never undo such a change, so only another manager may lower or remove them.
 */
export function requireManagerKept(level: AccessLevel): void {
  if (level !== 'manage')
    throw new NotNoteError('manager_required', 'You cannot give up your own manage access');
}
export function assertPageUpdateAccess(level: AccessLevel, act: 'append' | 'replay'): void {
  if (level === 'none') throw new NotNoteError('page_not_found', 'Page not found');
  if (act === 'append' && !atLeast(level, 'edit')) throw new NotNoteError('forbidden', 'Forbidden');
}
