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
  for (let i = 1; i < chain.length; i++) {
    if (effectivePageAccess(grants, chain.slice(i), memberId, workspaceDefault) === 'none')
      return true;
  }
  return false;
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
export function assertPageUpdateAccess(level: AccessLevel, act: 'append' | 'replay'): void {
  if (level === 'none') throw new NotNoteError('page_not_found', 'Page not found');
  if (act === 'append' && !atLeast(level, 'edit')) throw new NotNoteError('forbidden', 'Forbidden');
}
