import { randomUUID } from 'node:crypto';
import { atLeast, mergeSubjectGrants, type AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import {
  isValidRowPageTitle,
  validateAddMemberUserId,
  validateRenameWorkspaceName,
} from './database-rows.js';
import {
  executeBulkMove,
  normalizeBulkMoveIds,
  normalizeBulkMoveParent,
  planBulkMove,
} from './bulk-move.js';
import { createInMemoryComments } from './in-memory-comments.js';
import {
  createInMemoryPageFavorites,
  createInMemoryPageTrash,
  isLivePage,
  toPageDto,
  type MemoryPage,
} from './in-memory-page-features.js';
import { parsePageAppearance } from './page-features.js';
import { childrenByParentOf, planPageCopy } from './page-duplicate.js';
import {
  assertPageUpdateAccess,
  canWriteUnderParent,
  effectivePageAccess,
  isAccessLevel,
  isParentHidden,
  pageChainFromParents,
  requireManagerKept,
  visiblePageIds,
  type GrantsByPageId,
} from './page-grants.js';
import { assertValidSearchText, toSearchResultPage } from './page-search.js';
import {
  EMPTY_PAGE_PATCH_MESSAGE,
  INVALID_TITLE_MESSAGE,
  INVALID_WORKSPACE_MESSAGE,
  isStoredTitle,
  isUuid,
  isValidTitle,
  isValidWorkspaceField,
  isValidWorkspaceInput,
  sortByCreatedThenId,
  validateGroupName,
  type AddWorkspaceMemberResult,
  type BulkMovePagesInput,
  type BulkMovePagesResult,
  type CreatePageInput,
  type CreateWorkspaceInput,
  type DuplicatePageOptions,
  type InMemoryDatabaseGroupHooks,
  type InMemoryGroupDirectory,
  type PageCopyBatch,
  type PageDto,
  type PageGrantDto,
  type PageGroupGrantDto,
  type PageKind,
  type ProvisionOidcUserInput,
  type SearchPageDto,
  type UpdatePageInput,
  type UpdatePageOptions,
  type UserProfile,
  type WorkspaceDto,
  type WorkspaceGroupDto,
  type WorkspaceMemberDto,
  type WorkspacePageStore,
} from './repository.js';
import { wouldCreateCycle } from './tree.js';

export interface InMemoryWorkspaceSeed {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly memberIds: readonly string[];
}

export interface InMemoryPageGrantSeed {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly userId: string;
  readonly level: AccessLevel;
}
export interface InMemoryPageSeed {
  readonly id: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly parentId?: string | null;
  readonly kind: PageKind;
}
export interface InMemoryStoreOptions {
  readonly now?: () => Date;
  readonly createId?: () => string;
  readonly workspaces?: readonly InMemoryWorkspaceSeed[];
  readonly grants?: readonly InMemoryPageGrantSeed[];
  readonly pages?: readonly InMemoryPageSeed[];
  /** Users that exist without being a member anywhere, like a `users` row without memberships. */
  readonly knownUserIds?: readonly string[];
}

interface MemoryWorkspace {
  readonly id: string;
  name: string;
  readonly slug: string;
  readonly createdAt: string;
  /** User ID to the time the membership was created. */
  readonly members: Map<string, string>;
}

interface MemoryGroup {
  readonly id: string;
  name: string;
  readonly createdAt: string;
  updatedAt: string;
}

export interface InMemoryWorkspacePageStore extends WorkspacePageStore {
  readonly groupDirectory: InMemoryGroupDirectory;
}

function toWorkspaceDto(workspace: MemoryWorkspace): WorkspaceDto {
  return {
    id: workspace.id,
    name: workspace.name,
    slug: workspace.slug,
    createdAt: workspace.createdAt,
  };
}

function toMemberDto(userId: string, createdAt: string): WorkspaceMemberDto {
  // Postgres provisions stub users with their ID as display name, so this store shows the same.
  return { userId, displayName: userId, createdAt };
}

const EMPTY_GRANTS: GrantsByPageId = new Map();

function normalizePageParent(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (!isUuid(value)) {
    throw new NotNoteError('invalid_body', 'parentId must be a UUID or null');
  }
  return value.toLowerCase();
}

export function createInMemoryWorkspacePageStore(
  options: InMemoryStoreOptions = {},
): InMemoryWorkspacePageStore {
  const now = options.now ?? (() => new Date());
  const createId = options.createId ?? randomUUID;
  const workspaces = new Map<string, MemoryWorkspace>();
  const pages = new Map<string, MemoryPage>();
  const grantsByWorkspace = new Map<string, Map<string, Map<string, AccessLevel>>>();
  const pageGroupGrantsByWorkspace = new Map<string, Map<string, Map<string, AccessLevel>>>();
  const groupsByWorkspace = new Map<string, Map<string, MemoryGroup>>();
  const groupMembersByWorkspace = new Map<string, Map<string, Set<string>>>();
  let databaseGroupHooks: InMemoryDatabaseGroupHooks | undefined;

  const slugsInUse = new Set<string>();
  // Stands in for the `users` table: only these users can be added to a workspace.
  const knownUsers = new Set((options.knownUserIds ?? []).map((id) => id.toLowerCase()));
  const userProfiles = new Map<string, UserProfile>();
  const userIdByOidcSubject = new Map<string, string>();

  for (const seed of options.workspaces ?? []) {
    if (!isUuid(seed.id)) {
      throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
    }
    if (!isValidWorkspaceField(seed.name) || !isValidWorkspaceField(seed.slug)) {
      throw new NotNoteError('invalid_body', 'Workspace name and slug must be non-blank strings');
    }
    if (slugsInUse.has(seed.slug)) {
      throw new NotNoteError('workspace_slug_conflict', 'Workspace slug already exists');
    }
    const id = seed.id.toLowerCase();
    const createdAt = now().toISOString();
    const members = new Map<string, string>();
    for (const memberId of seed.memberIds) {
      members.set(memberId, createdAt);
      knownUsers.add(memberId.toLowerCase());
    }
    slugsInUse.add(seed.slug);
    workspaces.set(id, {
      id,
      name: seed.name,
      slug: seed.slug,
      createdAt,
      members,
    });
  }

  for (const seed of options.pages ?? []) {
    if (!isUuid(seed.workspaceId))
      throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
    const wsId = seed.workspaceId.toLowerCase();
    if (!workspaces.has(wsId))
      throw new NotNoteError('workspace_not_found', 'Seed page workspace does not exist');
    if (!isUuid(seed.id)) throw new NotNoteError('invalid_page_id', 'Page ID must be a UUID');
    const id = seed.id.toLowerCase();
    if (pages.has(id)) throw new NotNoteError('invalid_body', 'Page ID collision');
    if (!isStoredTitle(seed.title))
      throw new NotNoteError('invalid_body', 'title must be a string without NUL characters');
    if (seed.kind !== 'page' && seed.kind !== 'database_row')
      throw new NotNoteError('invalid_body', 'Invalid page kind');
    const parentId = normalizePageParent(seed.parentId);
    pages.set(id, {
      id,
      workspaceId: wsId,
      title: seed.title,
      parentId,
      kind: seed.kind,
      createdAt: now().toISOString(),
      icon: null,
      cover: null,
      trashRootId: null,
      trashed: null,
      searchText: '',
    });
  }
  for (const seed of pages.values()) {
    if (seed.parentId === null) continue;
    const parents = workspaceParentMap(seed.workspaceId);
    if (!parents.has(seed.parentId) || wouldCreateCycle(parents, seed.id))
      throw new NotNoteError('invalid_parent', 'Parent page does not belong to this workspace');
  }

  for (const seed of options.grants ?? []) {
    if (!isUuid(seed.workspaceId))
      throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
    if (!isUuid(seed.pageId)) throw new NotNoteError('invalid_page_id', 'Page ID must be a UUID');
    if (!isAccessLevel(seed.level)) throw new NotNoteError('invalid_body', 'Invalid grant level');
    const wsId = seed.workspaceId.toLowerCase();
    const pageId = seed.pageId.toLowerCase();
    if (!workspaces.has(wsId))
      throw new NotNoteError('workspace_not_found', 'Seed grant workspace does not exist');
    mutablePageGrants(wsId, pageId).set(seed.userId.toLowerCase(), seed.level);
  }
  function grantsForWorkspace(workspaceId: string): GrantsByPageId {
    return grantsByWorkspace.get(workspaceId) ?? EMPTY_GRANTS;
  }
  function mutablePageGrants(wsId: string, pageId: string): Map<string, AccessLevel> {
    let byPage = grantsByWorkspace.get(wsId);
    if (byPage === undefined) {
      byPage = new Map<string, Map<string, AccessLevel>>();
      grantsByWorkspace.set(wsId, byPage);
    }
    const m = byPage.get(pageId) ?? new Map<string, AccessLevel>();
    byPage.set(pageId, m);
    return m;
  }
  function groupIdsForUser(wsId: string, userId: string): readonly string[] {
    const uid = userId.toLowerCase();
    const byGroup = groupMembersByWorkspace.get(wsId.toLowerCase());
    if (byGroup === undefined) return [];
    const ids: string[] = [];
    for (const [groupId, members] of byGroup) if (members.has(uid)) ids.push(groupId);
    return ids.sort();
  }
  function mutableGroupMembers(wsId: string, groupId: string): Set<string> {
    let byGroup = groupMembersByWorkspace.get(wsId);
    if (byGroup === undefined) {
      byGroup = new Map<string, Set<string>>();
      groupMembersByWorkspace.set(wsId, byGroup);
    }
    let members = byGroup.get(groupId);
    if (members === undefined) {
      members = new Set<string>();
      byGroup.set(groupId, members);
    }
    return members;
  }
  function mutableGroups(wsId: string): Map<string, MemoryGroup> {
    let groups = groupsByWorkspace.get(wsId);
    if (groups === undefined) {
      groups = new Map<string, MemoryGroup>();
      groupsByWorkspace.set(wsId, groups);
    }
    return groups;
  }
  function mutablePageGroupGrants(wsId: string, pageId: string): Map<string, AccessLevel> {
    let byPage = pageGroupGrantsByWorkspace.get(wsId);
    if (byPage === undefined) {
      byPage = new Map<string, Map<string, AccessLevel>>();
      pageGroupGrantsByWorkspace.set(wsId, byPage);
    }
    let grants = byPage.get(pageId);
    if (grants === undefined) {
      grants = new Map<string, AccessLevel>();
      byPage.set(pageId, grants);
    }
    return grants;
  }
  /** The merged grant of one user at each page, as `effectivePageAccess` takes them. */
  function mergedGrantsFor(wsId: string, userId: string): GrantsByPageId {
    const uid = userId.toLowerCase();
    const userGrants = grantsForWorkspace(wsId);
    const groupGrants = pageGroupGrantsByWorkspace.get(wsId);
    const groupIds = new Set(groupIdsForUser(wsId, uid));
    const merged = new Map<string, Map<string, AccessLevel>>();
    const pageIds = new Set<string>([...userGrants.keys(), ...(groupGrants?.keys() ?? [])]);
    for (const pageId of pageIds) {
      const userLevel = userGrants.get(pageId)?.get(uid);
      const levels: AccessLevel[] = [];
      for (const [groupId, level] of groupGrants?.get(pageId) ?? []) {
        if (groupIds.has(groupId)) levels.push(level);
      }
      const level = mergeSubjectGrants(userLevel, levels);
      if (level !== undefined) merged.set(pageId, new Map([[uid, level]]));
    }
    return merged;
  }
  function groupExists(wsId: string, groupId: string): boolean {
    return groupsByWorkspace.get(wsId)?.has(groupId) === true;
  }
  function requireGroup(wsId: string, groupId: string): MemoryGroup {
    const group = groupsByWorkspace.get(wsId)?.get(groupId);
    if (group === undefined) throw new NotNoteError('group_not_found', 'Group not found');
    return group;
  }
  function toGroupDto(wsId: string, group: MemoryGroup): WorkspaceGroupDto {
    const members = groupMembersByWorkspace.get(wsId)?.get(group.id) ?? new Set<string>();
    return {
      id: group.id,
      name: group.name,
      members: [...members].sort().map((userId) => ({ userId, displayName: userId })),
    };
  }
  function isRestrictedInWorkspace(wsId: string, userId: string): boolean {
    const uid = userId.toLowerCase();
    for (const levels of mergedGrantsFor(wsId, uid).values()) {
      const level = levels.get(uid);
      if (level !== undefined && level !== 'manage') return true;
    }
    return databaseGroupHooks?.isRestricted(wsId, uid) === true;
  }
  const groupDirectory: InMemoryGroupDirectory = {
    groupIdsForUser: (workspaceId, userId) => groupIdsForUser(workspaceId, userId),
    hasGroup: (workspaceId, groupId) =>
      groupExists(workspaceId.toLowerCase(), groupId.toLowerCase()),
    setDatabaseGroupHooks(hooks) {
      databaseGroupHooks = hooks;
    },
  };
  function assertPageLevel(
    wsId: string,
    beforeMap: ReadonlyMap<string, string | null>,
    pageId: string,
    userId: string,
    minimum: AccessLevel,
  ): void {
    if (!atLeast(pageLevel(wsId, beforeMap, pageId, userId), minimum))
      throw new NotNoteError('forbidden', 'Forbidden');
  }
  function pageLevel(
    wsId: string,
    parents: ReadonlyMap<string, string | null>,
    pageId: string,
    userId: string,
  ): AccessLevel {
    const chain = pageChainFromParents(parents, pageId);
    const uid = userId.toLowerCase();
    return effectivePageAccess(mergedGrantsFor(wsId, uid), chain, uid);
  }
  function requireMembership(userId: string, workspaceId: string): MemoryWorkspace {
    const workspace = workspaces.get(workspaceId);
    if (workspace === undefined || !workspace.members.has(userId)) {
      throw new NotNoteError('workspace_not_found', 'Workspace not found');
    }
    return workspace;
  }

  /** A page by ID, unless it is in the trash. */
  function findPage(pageId: string): MemoryPage | undefined {
    const page = pages.get(pageId);
    return page !== undefined && isLivePage(page) ? page : undefined;
  }
  /** The parents of all pages outside the trash. */
  function workspaceParentMap(workspaceId: string): Map<string, string | null> {
    return parentMap(workspaceId, isLivePage);
  }
  function parentMap(
    workspaceId: string,
    include: (page: MemoryPage) => boolean,
  ): Map<string, string | null> {
    const map = new Map<string, string | null>();
    for (const page of pages.values()) {
      if (page.workspaceId === workspaceId && include(page)) {
        map.set(page.id, page.parentId);
      }
    }
    return map;
  }
  function removePage(pageId: string): void {
    const page = pages.get(pageId);
    if (page === undefined) return;
    pages.delete(pageId);
    grantsByWorkspace.get(page.workspaceId)?.delete(pageId);
    pageGroupGrantsByWorkspace.get(page.workspaceId)?.delete(pageId);
    forgetPage(pageId);
    comments.forgetPage(pageId);
  }

  async function listVisiblePages(
    userId: string,
    workspaceId: string,
  ): Promise<readonly PageDto[]> {
    if (!isUuid(workspaceId)) {
      throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
    }
    const normalizedWorkspaceId = workspaceId.toLowerCase();
    requireMembership(userId, normalizedWorkspaceId);
    const result: MemoryPage[] = [];
    for (const page of pages.values()) {
      if (page.workspaceId === normalizedWorkspaceId && isLivePage(page)) {
        result.push(page);
      }
    }
    const beforeMap = workspaceParentMap(normalizedWorkspaceId);
    const grants = mergedGrantsFor(normalizedWorkspaceId, userId);
    const visible = visiblePageIds(grants, beforeMap, userId.toLowerCase());
    return sortByCreatedThenId(result.filter((page) => visible.has(page.id))).map(toPageDto);
  }

  const isMember = (userId: string, workspaceId: string): boolean =>
    workspaces.get(workspaceId)?.members.has(userId) === true;
  const comments = createInMemoryComments({
    now,
    createId,
    isMember,
    findPage(workspaceId, pageId) {
      const page = findPage(pageId);
      return page?.workspaceId === workspaceId ? toPageDto(page) : undefined;
    },
    pageLevel: (workspaceId, pageId, userId) =>
      pageLevel(workspaceId, workspaceParentMap(workspaceId), pageId, userId),
  });
  const { forgetPage, ...favoriteMethods } = createInMemoryPageFavorites(listVisiblePages);
  const trashMethods = createInMemoryPageTrash({
    pages,
    now,
    isMember,
    listVisiblePages,
    grantsFor: (workspaceId, userId) => mergedGrantsFor(workspaceId, userId),
    parentsWithTrash: (workspaceId) => parentMap(workspaceId, () => true),
    pageLevel,
    removePage,
  });

  const store: InMemoryWorkspacePageStore = {
    groupDirectory,
    ...favoriteMethods,
    ...trashMethods,
    comments,

    async listWorkspaces(userId: string): Promise<readonly WorkspaceDto[]> {
      const list: WorkspaceDto[] = [];
      for (const workspace of workspaces.values()) {
        if (workspace.members.has(userId)) {
          list.push(toWorkspaceDto(workspace));
        }
      }
      return sortByCreatedThenId(list);
    },

    async createWorkspace(userId: string, input: CreateWorkspaceInput): Promise<WorkspaceDto> {
      if (typeof userId !== 'string' || userId.length === 0) {
        throw new NotNoteError('invalid_body', 'userId must be a non-empty string');
      }
      if (!isValidWorkspaceInput(input ?? {})) {
        throw new NotNoteError('invalid_body', INVALID_WORKSPACE_MESSAGE);
      }
      // Postgres commits the caller's user row before the workspace, so it survives a slug conflict.
      knownUsers.add(userId.toLowerCase());
      if (slugsInUse.has(input.slug)) {
        throw new NotNoteError('workspace_slug_conflict', 'Workspace slug already exists');
      }
      const id = createId().toLowerCase();
      if (!isUuid(id)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      const createdAt = now().toISOString();
      const workspace: MemoryWorkspace = {
        id,
        name: input.name,
        slug: input.slug,
        createdAt,
        members: new Map([[userId, createdAt]]),
      };
      workspaces.set(id, workspace);
      slugsInUse.add(input.slug);
      return toWorkspaceDto(workspace);
    },

    async provisionOidcUser(input: ProvisionOidcUserInput): Promise<UserProfile> {
      const requestedId = input.userId.toLowerCase();
      if (!isUuid(requestedId)) {
        throw new NotNoteError('invalid_body', 'userId must be a valid UUID');
      }
      const userId = userIdByOidcSubject.get(input.oidcSubject) ?? requestedId;
      const profile: UserProfile = {
        userId,
        displayName: input.displayName,
        email: input.email,
      };
      userIdByOidcSubject.set(input.oidcSubject, userId);
      userProfiles.set(userId, profile);
      knownUsers.add(userId);
      return profile;
    },

    async getUserProfile(userId: string): Promise<UserProfile | null> {
      const id = userId.toLowerCase();
      const profile = userProfiles.get(id);
      if (profile !== undefined) {
        return profile;
      }
      if (knownUsers.has(id)) {
        return { userId: id, displayName: id, email: null };
      }
      return null;
    },

    async getWorkspace(userId: string, workspaceId: string): Promise<WorkspaceDto> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      return toWorkspaceDto(requireMembership(userId, workspaceId.toLowerCase()));
    },

    async renameWorkspace(
      userId: string,
      workspaceId: string,
      body: unknown,
    ): Promise<WorkspaceDto> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      const workspace = requireMembership(userId, workspaceId.toLowerCase());
      workspace.name = validateRenameWorkspaceName(body);
      return toWorkspaceDto(workspace);
    },

    async listWorkspaceMembers(
      userId: string,
      workspaceId: string,
    ): Promise<readonly WorkspaceMemberDto[]> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      const workspace = requireMembership(userId, workspaceId.toLowerCase());
      const members = [...workspace.members].map(([id, createdAt]) => ({ id, createdAt }));
      return sortByCreatedThenId(members).map(({ id, createdAt }) => toMemberDto(id, createdAt));
    },

    async addWorkspaceMember(
      userId: string,
      workspaceId: string,
      body: unknown,
    ): Promise<AddWorkspaceMemberResult> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      const workspace = requireMembership(userId, workspaceId.toLowerCase());
      const targetId = validateAddMemberUserId(body);
      // The same rule as in Postgres. This store has no database grants.
      if (isRestrictedInWorkspace(workspace.id, userId))
        throw new NotNoteError('forbidden', 'Forbidden');
      const existing = workspace.members.get(targetId);
      if (existing !== undefined) {
        return { member: toMemberDto(targetId, existing), added: false };
      }
      if (!knownUsers.has(targetId)) {
        throw new NotNoteError('user_not_found', 'User not found');
      }
      const createdAt = now().toISOString();
      workspace.members.set(targetId, createdAt);
      return { member: toMemberDto(targetId, createdAt), added: true };
    },

    async listGroups(userId: string, workspaceId: string): Promise<readonly WorkspaceGroupDto[]> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      const wsId = workspaceId.toLowerCase();
      requireMembership(userId, wsId);
      return [...(groupsByWorkspace.get(wsId)?.values() ?? [])]
        .sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
        )
        .map((group) => toGroupDto(wsId, group));
    },
    async createGroup(userId, workspaceId, body): Promise<WorkspaceGroupDto> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      const wsId = workspaceId.toLowerCase();
      requireMembership(userId, wsId);
      const name = validateGroupName(body);
      if (isRestrictedInWorkspace(wsId, userId)) throw new NotNoteError('forbidden', 'Forbidden');
      const groups = mutableGroups(wsId);
      for (const group of groups.values()) {
        if (group.name === name)
          throw new NotNoteError('group_name_conflict', 'Group name already exists');
      }
      const id = createId().toLowerCase();
      if (!isUuid(id)) throw new NotNoteError('invalid_body', 'Group ID must be a valid UUID');
      if (groups.has(id)) throw new NotNoteError('invalid_body', 'Group ID collision');
      const createdAt = now().toISOString();
      const group: MemoryGroup = { id, name, createdAt, updatedAt: createdAt };
      groups.set(id, group);
      return toGroupDto(wsId, group);
    },
    async renameGroup(userId, workspaceId, groupId, body): Promise<WorkspaceGroupDto> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      if (!isUuid(groupId)) throw new NotNoteError('invalid_body', 'Group ID must be a valid UUID');
      const wsId = workspaceId.toLowerCase();
      const gid = groupId.toLowerCase();
      requireMembership(userId, wsId);
      const name = validateGroupName(body);
      if (isRestrictedInWorkspace(wsId, userId)) throw new NotNoteError('forbidden', 'Forbidden');
      const group = requireGroup(wsId, gid);
      for (const other of groupsByWorkspace.get(wsId)?.values() ?? []) {
        if (other.id !== gid && other.name === name)
          throw new NotNoteError('group_name_conflict', 'Group name already exists');
      }
      group.name = name;
      group.updatedAt = now().toISOString();
      return toGroupDto(wsId, group);
    },
    async deleteGroup(userId, workspaceId, groupId): Promise<void> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      if (!isUuid(groupId)) throw new NotNoteError('invalid_body', 'Group ID must be a valid UUID');
      const wsId = workspaceId.toLowerCase();
      const gid = groupId.toLowerCase();
      requireMembership(userId, wsId);
      if (isRestrictedInWorkspace(wsId, userId)) throw new NotNoteError('forbidden', 'Forbidden');
      requireGroup(wsId, gid);
      groupsByWorkspace.get(wsId)?.delete(gid);
      groupMembersByWorkspace.get(wsId)?.delete(gid);
      for (const byPage of pageGroupGrantsByWorkspace.get(wsId)?.values() ?? []) {
        byPage.delete(gid);
      }
      databaseGroupHooks?.forgetGroup(wsId, gid);
    },
    async addGroupMember(userId, workspaceId, groupId, targetUserId): Promise<void> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      if (!isUuid(groupId)) throw new NotNoteError('invalid_body', 'Group ID must be a valid UUID');
      if (!isUuid(targetUserId))
        throw new NotNoteError('invalid_body', 'userId must be a valid UUID');
      const wsId = workspaceId.toLowerCase();
      const gid = groupId.toLowerCase();
      const targetId = targetUserId.toLowerCase();
      const workspace = requireMembership(userId, wsId);
      if (isRestrictedInWorkspace(wsId, userId)) throw new NotNoteError('forbidden', 'Forbidden');
      requireGroup(wsId, gid);
      if (!workspace.members.has(targetId))
        throw new NotNoteError('user_not_found', 'User not found');
      const members = mutableGroupMembers(wsId, gid);
      const wasMember = members.has(targetId);
      members.add(targetId);
      if (targetId === userId.toLowerCase() && isRestrictedInWorkspace(wsId, targetId)) {
        if (!wasMember) members.delete(targetId);
        throw new NotNoteError('manager_required', 'You cannot give up your own manage access');
      }
    },
    async removeGroupMember(userId, workspaceId, groupId, targetUserId): Promise<void> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      if (!isUuid(groupId)) throw new NotNoteError('invalid_body', 'Group ID must be a valid UUID');
      if (!isUuid(targetUserId))
        throw new NotNoteError('invalid_body', 'userId must be a valid UUID');
      const wsId = workspaceId.toLowerCase();
      const gid = groupId.toLowerCase();
      const targetId = targetUserId.toLowerCase();
      requireMembership(userId, wsId);
      if (isRestrictedInWorkspace(wsId, userId)) throw new NotNoteError('forbidden', 'Forbidden');
      requireGroup(wsId, gid);
      groupMembersByWorkspace.get(wsId)?.get(gid)?.delete(targetId);
    },
    async listPages(userId: string, workspaceId: string): Promise<readonly PageDto[]> {
      return listVisiblePages(userId, workspaceId);
    },
    async listPageBreadcrumbs(
      userId: string,
      workspaceId: string,
      pageId: string,
    ): Promise<readonly PageDto[]> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      if (!isUuid(pageId)) {
        throw new NotNoteError('invalid_page_id', 'Page ID must be a valid UUID');
      }
      const normalizedWorkspaceId = workspaceId.toLowerCase();
      const normalizedPageId = pageId.toLowerCase();
      requireMembership(userId, normalizedWorkspaceId);
      const beforeMap = workspaceParentMap(normalizedWorkspaceId);
      const grants = mergedGrantsFor(normalizedWorkspaceId, userId);
      const visible = visiblePageIds(grants, beforeMap, userId.toLowerCase());
      const isVisible = (id: string): boolean => visible.has(id);
      const target = findPage(normalizedPageId);
      if (
        target === undefined ||
        target.workspaceId !== normalizedWorkspaceId ||
        !isVisible(normalizedPageId)
      ) {
        throw new NotNoteError('page_not_found', 'Page not found');
      }
      const nearestFirst: string[] = [];
      const visited = new Set<string>([normalizedPageId]);
      let current = target.parentId;
      let steps = 0;
      while (current !== null && !visited.has(current) && steps < 10_000) {
        if (!beforeMap.has(current)) {
          break;
        }
        visited.add(current);
        nearestFirst.push(current);
        current = beforeMap.get(current) ?? null;
        steps += 1;
      }
      const ancestors: PageDto[] = [];
      for (const ancestorId of nearestFirst.reverse()) {
        const ancestorPage = findPage(ancestorId);
        if (
          ancestorPage !== undefined &&
          ancestorPage.workspaceId === normalizedWorkspaceId &&
          isVisible(ancestorId)
        ) {
          ancestors.push(toPageDto(ancestorPage));
        }
      }
      return ancestors;
    },
    async searchPages(
      userId: string,
      workspaceId: string,
      query: string,
    ): Promise<readonly SearchPageDto[]> {
      const needle = query.trim().toLowerCase();
      const visible = await listVisiblePages(userId, workspaceId);
      const results: SearchPageDto[] = [];
      for (const page of visible) {
        if (page.kind !== 'page') continue;
        const result = toSearchResultPage(page, pages.get(page.id)?.searchText ?? '', needle);
        if (result === undefined) continue;
        results.push(result);
        if (results.length === 50) break;
      }
      return results;
    },
    async setPageSearchText(
      userId: string,
      workspaceId: string,
      pageId: string,
      text: string,
    ): Promise<void> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      if (!isUuid(pageId)) {
        throw new NotNoteError('invalid_page_id', 'Page ID must be a valid UUID');
      }
      assertValidSearchText(text);
      const wsId = workspaceId.toLowerCase();
      const pid = pageId.toLowerCase();
      requireMembership(userId, wsId);
      const page = findPage(pid);
      if (page?.workspaceId !== wsId) {
        throw new NotNoteError('page_not_found', 'Page not found');
      }
      const level = pageLevel(wsId, workspaceParentMap(wsId), pid, userId);
      assertPageUpdateAccess(level, 'append');
      page.searchText = text;
    },
    async pageAccessLevel(userId: string, wsId: string, pageId: string): Promise<AccessLevel> {
      const ws = wsId.toLowerCase();
      const pid = pageId.toLowerCase();
      requireMembership(userId, ws);
      const page = findPage(pid);
      if (page?.workspaceId !== ws) throw new NotNoteError('page_not_found', 'Page not found');
      const beforeMap = workspaceParentMap(ws);
      return effectivePageAccess(
        mergedGrantsFor(ws, userId),
        pageChainFromParents(beforeMap, pid),
        userId.toLowerCase(),
      );
    },

    async createPage(
      userId: string,
      workspaceId: string,
      input: CreatePageInput,
    ): Promise<PageDto> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      const normalizedWorkspaceId = workspaceId.toLowerCase();
      requireMembership(userId, normalizedWorkspaceId);
      if (!isValidTitle(input?.title)) {
        throw new NotNoteError('invalid_body', INVALID_TITLE_MESSAGE);
      }
      const parentId = normalizePageParent(input.parentId);
      const { icon = null, cover = null } = parsePageAppearance(input);
      const beforeMap = workspaceParentMap(normalizedWorkspaceId);
      if (parentId !== null && !beforeMap.has(parentId)) {
        throw new NotNoteError('invalid_parent', 'Parent page does not belong to this workspace');
      }
      if (parentId !== null) {
        const parentChain = pageChainFromParents(beforeMap, parentId);
        const grants = mergedGrantsFor(normalizedWorkspaceId, userId);
        if (!canWriteUnderParent(grants, parentChain, userId.toLowerCase(), 'manage'))
          throw new NotNoteError('forbidden', 'Forbidden');
      }
      const id = createId().toLowerCase();
      if (!isUuid(id)) {
        throw new NotNoteError('invalid_page_id', 'Page ID must be a valid UUID');
      }
      if (pages.has(id)) {
        throw new NotNoteError('invalid_body', 'Page ID collision');
      }
      const page: MemoryPage = {
        id,
        workspaceId: normalizedWorkspaceId,
        title: input.title,
        parentId,
        kind: 'page',
        createdAt: now().toISOString(),
        icon,
        cover,
        trashRootId: null,
        trashed: null,
        searchText: '',
      };
      pages.set(id, page);
      return toPageDto(page);
    },

    async createPageCopies(
      userId: string,
      workspaceId: string,
      pageId: string,
      input: DuplicatePageOptions,
    ): Promise<PageCopyBatch> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      if (!isUuid(pageId)) {
        throw new NotNoteError('invalid_page_id', 'Page ID must be a valid UUID');
      }
      const normalizedWorkspaceId = workspaceId.toLowerCase();
      const rootId = pageId.toLowerCase();
      requireMembership(userId, normalizedWorkspaceId);
      const beforeMap = workspaceParentMap(normalizedWorkspaceId);
      const source = findPage(rootId);
      if (source === undefined || source.workspaceId !== normalizedWorkspaceId) {
        throw new NotNoteError('page_not_found', 'Page not found');
      }
      const uid = userId.toLowerCase();
      const grants = mergedGrantsFor(normalizedWorkspaceId, uid);
      const visible = visiblePageIds(grants, beforeMap, uid);
      if (!visible.has(rootId)) {
        throw new NotNoteError('page_not_found', 'Page not found');
      }
      const parentId = source.parentId;
      if (parentId !== null) {
        if (!beforeMap.has(parentId)) {
          throw new NotNoteError('invalid_parent', 'Parent page does not belong to this workspace');
        }
        const parentChain = pageChainFromParents(beforeMap, parentId);
        if (!canWriteUnderParent(grants, parentChain, uid, 'manage')) {
          throw new NotNoteError('forbidden', 'Forbidden');
        }
      }

      const orderedLive = sortByCreatedThenId(
        [...pages.values()].filter(
          (page) => page.workspaceId === normalizedWorkspaceId && isLivePage(page),
        ),
      );
      const childrenByParent = childrenByParentOf(
        orderedLive.map((page) => [page.id, page.parentId] as const),
      );
      const { sourcePageIds, skippedUnreadable } = planPageCopy({
        rootId,
        includeChildren: input?.includeChildren === true,
        childrenByParent,
        visibleIds: visible,
      });

      // Stage every page first, so a bad or duplicate generated ID writes nothing at all.
      const baseMs = now().getTime();
      const newIdBySourceId = new Map<string, string>();
      const reservedIds = new Set<string>();
      const staged: { sourceId: string; page: MemoryPage }[] = [];
      for (const [index, sourceId] of sourcePageIds.entries()) {
        const from = pages.get(sourceId);
        if (from === undefined) throw new Error('Copy plan source page is missing');
        const id = createId().toLowerCase();
        if (!isUuid(id)) {
          throw new NotNoteError('invalid_page_id', 'Page ID must be a valid UUID');
        }
        if (pages.has(id) || reservedIds.has(id)) {
          throw new NotNoteError('invalid_body', 'Page ID collision');
        }
        reservedIds.add(id);
        let nextParentId: string | null = null;
        if (index === 0) {
          nextParentId = parentId;
        } else {
          const mappedParent =
            from.parentId === null ? undefined : newIdBySourceId.get(from.parentId);
          if (mappedParent === undefined) throw new Error('Copy plan parent copy is missing');
          nextParentId = mappedParent;
        }
        newIdBySourceId.set(sourceId, id);
        staged.push({
          sourceId,
          page: {
            id,
            workspaceId: normalizedWorkspaceId,
            title: from.title,
            parentId: nextParentId,
            kind: 'page',
            createdAt: new Date(baseMs + index).toISOString(),
            icon: from.icon,
            cover: from.cover,
            trashRootId: null,
            trashed: null,
            searchText: '',
          },
        });
      }
      for (const { page } of staged) pages.set(page.id, page);
      return {
        copies: staged.map(({ sourceId, page }) => ({ sourceId, page: toPageDto(page) })),
        skippedUnreadable,
      };
    },

    async updatePage(
      userId: string,
      pageId: string,
      patch: UpdatePageInput,
      updateOptions?: UpdatePageOptions,
    ): Promise<PageDto> {
      if (!isUuid(pageId)) {
        throw new NotNoteError('invalid_page_id', 'Page ID must be a valid UUID');
      }
      const normalizedPageId = pageId.toLowerCase();
      const page = findPage(normalizedPageId);
      if (page === undefined || !workspaces.get(page.workspaceId)?.members.has(userId)) {
        throw new NotNoteError('page_not_found', 'Page not found');
      }

      const hasTitle = Object.hasOwn(patch ?? {}, 'title') && patch.title !== undefined;
      const hasParent = Object.hasOwn(patch ?? {}, 'parentId') && patch.parentId !== undefined;
      const appearance = parsePageAppearance(patch ?? {});
      if (!hasTitle && !hasParent && Object.keys(appearance).length === 0) {
        throw new NotNoteError('invalid_body', EMPTY_PAGE_PATCH_MESSAGE);
      }

      if (hasTitle && !isValidTitle(patch.title)) {
        throw new NotNoteError('invalid_body', INVALID_TITLE_MESSAGE);
      }
      const nextParent = hasParent ? normalizePageParent(patch.parentId) : page.parentId;
      const beforeMap = workspaceParentMap(page.workspaceId);
      const parentChanged = nextParent !== page.parentId;
      // A move replaces the parent chain and with it the access of every member.
      const required = parentChanged ? 'manage' : 'edit';
      assertPageLevel(page.workspaceId, beforeMap, normalizedPageId, userId, required);
      if (nextParent !== null && !beforeMap.has(nextParent)) {
        throw new NotNoteError('invalid_parent', 'Parent page does not belong to this workspace');
      }
      if (nextParent !== null && nextParent !== page.parentId && nextParent !== normalizedPageId) {
        const destChain = pageChainFromParents(beforeMap, nextParent);
        const grants = mergedGrantsFor(page.workspaceId, userId);
        if (!canWriteUnderParent(grants, destChain, userId.toLowerCase(), 'manage'))
          throw new NotNoteError('forbidden', 'Forbidden');
      }
      const afterMap = new Map(beforeMap);
      afterMap.set(normalizedPageId, nextParent);
      if (wouldCreateCycle(afterMap, normalizedPageId)) {
        throw new NotNoteError('page_cycle', 'Move would create a page cycle');
      }
      if (hasTitle && page.kind === 'database_row' && !isValidRowPageTitle(patch.title ?? '')) {
        throw new NotNoteError('invalid_body', INVALID_TITLE_MESSAGE);
      }

      if (parentChanged)
        requireManagerKept(pageLevel(page.workspaceId, afterMap, normalizedPageId, userId));

      page.title = patch.title ?? page.title;
      page.parentId = nextParent;
      if (appearance.icon !== undefined) page.icon = appearance.icon;
      if (appearance.cover !== undefined) page.cover = appearance.cover;
      const chain = pageChainFromParents(afterMap, normalizedPageId);
      const grants = mergedGrantsFor(page.workspaceId, userId);
      const dto = toPageDto(page);
      updateOptions?.onParentChanged?.(parentChanged);
      return isParentHidden(grants, chain, userId.toLowerCase()) ? { ...dto, parentId: null } : dto;
    },

    async bulkMovePages(
      userId: string,
      workspaceId: string,
      input: BulkMovePagesInput,
    ): Promise<BulkMovePagesResult> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      const ws = workspaceId.toLowerCase();
      const pageIds = normalizeBulkMoveIds(input?.pageIds);
      const parentId = normalizeBulkMoveParent(input?.parentId);
      requireMembership(userId, ws);
      const allParents = parentMap(ws, () => true);
      const liveParents = workspaceParentMap(ws);
      const readableIds = visiblePageIds(
        mergedGrantsFor(ws, userId),
        liveParents,
        userId.toLowerCase(),
      );
      const plan = planBulkMove(pageIds, parentId, allParents, liveParents, readableIds);
      return executeBulkMove(plan, pageIds.length, async (id) => {
        let parentChanged = true;
        await store.updatePage(
          userId,
          id,
          { parentId },
          {
            onParentChanged: (changed) => {
              parentChanged = changed;
            },
          },
        );
        return parentChanged;
      });
    },

    async deletePage(userId: string, pageId: string): Promise<void> {
      if (!isUuid(pageId)) {
        throw new NotNoteError('invalid_page_id', 'Page ID must be a valid UUID');
      }
      const normalizedPageId = pageId.toLowerCase();
      const page = findPage(normalizedPageId);
      if (page === undefined || !workspaces.get(page.workspaceId)?.members.has(userId)) {
        throw new NotNoteError('page_not_found', 'Page not found');
      }
      assertPageLevel(
        page.workspaceId,
        workspaceParentMap(page.workspaceId),
        normalizedPageId,
        userId,
        'manage',
      );
      // Children in the trash count too, as they do for the foreign key in Postgres.
      for (const candidate of pages.values()) {
        if (candidate.workspaceId === page.workspaceId && candidate.parentId === normalizedPageId) {
          throw new NotNoteError('page_has_children', 'Page has child pages');
        }
      }
      removePage(normalizedPageId);
    },
    async putPageGrant(userId, workspaceId, pageId, targetUserId, level): Promise<PageGrantDto> {
      const wsId = workspaceId.toLowerCase();
      const pid = pageId.toLowerCase();
      const targetId = targetUserId.toLowerCase();
      if (!isUuid(workspaceId))
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      if (!isUuid(pageId)) throw new NotNoteError('invalid_page_id', 'Page ID must be a UUID');
      if (!isUuid(targetUserId)) throw new NotNoteError('invalid_body', 'userId must be a UUID');
      if (!isAccessLevel(level)) throw new NotNoteError('invalid_body', 'Invalid grant level');
      const workspace = workspaces.get(wsId);
      if (!workspace?.members.has(userId)) throw new NotNoteError('forbidden', 'Forbidden');
      const page = findPage(pid);
      if (page?.workspaceId !== wsId) throw new NotNoteError('page_not_found', 'Page not found');
      assertPageLevel(wsId, workspaceParentMap(wsId), pid, userId, 'manage');
      if (!workspace.members.has(targetId))
        throw new NotNoteError('invalid_body', 'Target user must be a member of this workspace');
      if (targetId === userId.toLowerCase()) requireManagerKept(level);
      mutablePageGrants(wsId, pid).set(targetId, level);
      return { pageId: pid, userId: targetId, level };
    },
    async listPageGrants(userId, workspaceId, pageId): Promise<readonly PageGrantDto[]> {
      const wsId = workspaceId.toLowerCase();
      const pid = pageId.toLowerCase();
      if (!isUuid(workspaceId))
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      if (!isUuid(pageId)) throw new NotNoteError('invalid_page_id', 'Page ID must be a UUID');
      const workspace = workspaces.get(wsId);
      if (!workspace?.members.has(userId)) throw new NotNoteError('forbidden', 'Forbidden');
      const page = findPage(pid);
      if (page?.workspaceId !== wsId) throw new NotNoteError('page_not_found', 'Page not found');
      assertPageLevel(wsId, workspaceParentMap(wsId), pid, userId, 'manage');
      const pageGrants = grantsForWorkspace(wsId).get(pid);
      const list: PageGrantDto[] = [];
      if (pageGrants !== undefined) {
        for (const [grantUserId, level] of pageGrants) {
          list.push({ pageId: pid, userId: grantUserId.toLowerCase(), level });
        }
      }
      return list.sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
    },
    async deletePageGrant(userId, workspaceId, pageId, targetUserId): Promise<void> {
      const wsId = workspaceId.toLowerCase();
      const pid = pageId.toLowerCase();
      const targetId = targetUserId.toLowerCase();
      if (!isUuid(workspaceId))
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      if (!isUuid(pageId)) throw new NotNoteError('invalid_page_id', 'Page ID must be a UUID');
      if (!isUuid(targetUserId)) throw new NotNoteError('invalid_body', 'userId must be a UUID');
      const workspace = workspaces.get(wsId);
      if (!workspace?.members.has(userId)) throw new NotNoteError('forbidden', 'Forbidden');
      const page = findPage(pid);
      if (page?.workspaceId !== wsId) throw new NotNoteError('page_not_found', 'Page not found');
      assertPageLevel(wsId, workspaceParentMap(wsId), pid, userId, 'manage');
      const pageGrants = grantsByWorkspace.get(wsId)?.get(pid);
      const removed = pageGrants?.get(targetId);
      if (pageGrants === undefined || removed === undefined) return;
      pageGrants.delete(targetId);
      if (targetId !== userId.toLowerCase()) return;
      try {
        requireManagerKept(pageLevel(wsId, workspaceParentMap(wsId), pid, userId));
      } catch (error) {
        pageGrants.set(targetId, removed);
        throw error;
      }
    },
    async putPageGroupGrant(
      userId,
      workspaceId,
      pageId,
      groupId,
      level,
    ): Promise<PageGroupGrantDto> {
      if (!isUuid(workspaceId))
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      if (!isUuid(pageId)) throw new NotNoteError('invalid_page_id', 'Page ID must be a UUID');
      if (!isUuid(groupId)) throw new NotNoteError('invalid_body', 'Group ID must be a valid UUID');
      if (!isAccessLevel(level))
        throw new NotNoteError('invalid_body', 'level must be none, read, comment, edit, manage');
      const wsId = workspaceId.toLowerCase();
      const pid = pageId.toLowerCase();
      const gid = groupId.toLowerCase();
      const workspace = workspaces.get(wsId);
      if (!workspace?.members.has(userId)) throw new NotNoteError('forbidden', 'Forbidden');
      const page = findPage(pid);
      if (page?.workspaceId !== wsId) throw new NotNoteError('page_not_found', 'Page not found');
      assertPageLevel(wsId, workspaceParentMap(wsId), pid, userId, 'manage');
      requireGroup(wsId, gid);
      if (groupIdsForUser(wsId, userId).includes(gid)) requireManagerKept(level);
      mutablePageGroupGrants(wsId, pid).set(gid, level);
      return { pageId: pid, groupId: gid, level };
    },
    async listPageGroupGrants(userId, workspaceId, pageId): Promise<readonly PageGroupGrantDto[]> {
      if (!isUuid(workspaceId))
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      if (!isUuid(pageId)) throw new NotNoteError('invalid_page_id', 'Page ID must be a UUID');
      const wsId = workspaceId.toLowerCase();
      const pid = pageId.toLowerCase();
      const workspace = workspaces.get(wsId);
      if (!workspace?.members.has(userId)) throw new NotNoteError('forbidden', 'Forbidden');
      const page = findPage(pid);
      if (page?.workspaceId !== wsId) throw new NotNoteError('page_not_found', 'Page not found');
      assertPageLevel(wsId, workspaceParentMap(wsId), pid, userId, 'manage');
      const grants = pageGroupGrantsByWorkspace.get(wsId)?.get(pid);
      if (grants === undefined) return [];
      return [...grants.entries()]
        .map(([groupId, level]): PageGroupGrantDto => ({ pageId: pid, groupId, level }))
        .sort((a, b) => (a.groupId < b.groupId ? -1 : a.groupId > b.groupId ? 1 : 0));
    },
    async deletePageGroupGrant(userId, workspaceId, pageId, groupId): Promise<void> {
      if (!isUuid(workspaceId))
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      if (!isUuid(pageId)) throw new NotNoteError('invalid_page_id', 'Page ID must be a UUID');
      if (!isUuid(groupId)) throw new NotNoteError('invalid_body', 'Group ID must be a valid UUID');
      const wsId = workspaceId.toLowerCase();
      const pid = pageId.toLowerCase();
      const gid = groupId.toLowerCase();
      const workspace = workspaces.get(wsId);
      if (!workspace?.members.has(userId)) throw new NotNoteError('forbidden', 'Forbidden');
      const page = findPage(pid);
      if (page?.workspaceId !== wsId) throw new NotNoteError('page_not_found', 'Page not found');
      assertPageLevel(wsId, workspaceParentMap(wsId), pid, userId, 'manage');
      requireGroup(wsId, gid);
      const inGroup = groupIdsForUser(wsId, userId).includes(gid);
      const grants = pageGroupGrantsByWorkspace.get(wsId)?.get(pid);
      const removed = grants?.get(gid);
      if (grants === undefined || removed === undefined) return;
      grants.delete(gid);
      if (!inGroup) return;
      try {
        requireManagerKept(pageLevel(wsId, workspaceParentMap(wsId), pid, userId));
      } catch (error) {
        grants.set(gid, removed);
        throw error;
      }
    },
  };
  return store;
}
