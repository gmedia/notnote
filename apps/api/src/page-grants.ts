import { ACCESS_LEVELS, atLeast, resolveChainAccess } from '@notnote/permissions';
import type { AccessLevel } from '@notnote/permissions';
import { ancestorChain } from './tree.js';

export type GrantsByPageId = ReadonlyMap<string, ReadonlyMap<string, AccessLevel>>;

export function isAccessLevel(value: unknown): value is AccessLevel {
  return typeof value === 'string' && ACCESS_LEVELS.some((level) => level === value);
}

export function effectivePageAccess(
  grantsByPageId: GrantsByPageId,
  pageIdChain: readonly string[],
  memberId: string,
  workspaceDefault: AccessLevel = 'manage',
): AccessLevel {
  const levels: (AccessLevel | undefined)[] = [];
  for (const pageId of pageIdChain) {
    levels.push(grantsByPageId.get(pageId)?.get(memberId));
  }
  return resolveChainAccess(levels, workspaceDefault);
}

export function hasDeniedAncestorOnChain(
  grantsByPageId: GrantsByPageId,
  pageIdChain: readonly string[],
  memberId: string,
  workspaceDefault: AccessLevel = 'manage',
): boolean {
  for (let i = 1; i < pageIdChain.length; i++) {
    const ancestorLevel = effectivePageAccess(
      grantsByPageId,
      pageIdChain.slice(i),
      memberId,
      workspaceDefault,
    );
    if (ancestorLevel === 'none') {
      return true;
    }
  }
  return false;
}

export function isPageListVisible(
  grantsByPageId: GrantsByPageId,
  pageIdChain: readonly string[],
  memberId: string,
  workspaceDefault: AccessLevel = 'manage',
): boolean {
  const level = effectivePageAccess(grantsByPageId, pageIdChain, memberId, workspaceDefault);
  return (
    level !== 'none' &&
    !hasDeniedAncestorOnChain(grantsByPageId, pageIdChain, memberId, workspaceDefault)
  );
}

export function canWriteUnderParent(
  grantsByPageId: GrantsByPageId,
  parentChain: readonly string[],
  memberId: string,
  workspaceDefault: AccessLevel = 'manage',
): boolean {
  if (parentChain.length === 0) {
    return true;
  }
  const parentLevel = effectivePageAccess(grantsByPageId, parentChain, memberId, workspaceDefault);
  return (
    atLeast(parentLevel, 'edit') &&
    !hasDeniedAncestorOnChain(grantsByPageId, parentChain, memberId, workspaceDefault)
  );
}

export function pageChainFromParents(
  parentById: ReadonlyMap<string, string | null>,
  pageId: string,
): string[] {
  return [pageId, ...ancestorChain(parentById, pageId)];
}
