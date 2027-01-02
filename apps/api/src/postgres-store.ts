import { randomUUID } from 'node:crypto';
import { withWorkspaceTransaction } from '@notnote/db-engine';
import type { AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import {
  executeBulkMove,
  normalizeBulkMoveIds,
  normalizeBulkMoveParent,
  planBulkMove,
} from './bulk-move.js';
import { databaseAccessLevel, requireDatabaseLevel } from './database-access.js';
import type { Pool, PoolClient } from 'pg';
import {
  isValidRowPageTitle,
  validateAddMemberUserId,
  validateRenameWorkspaceName,
} from './database-rows.js';
import {
  assertPageUpdateAccess,
  canWriteUnderParent,
  effectivePageAccess,
  isAccessLevel,
  isParentHidden,
  requireManagerKept,
} from './page-grants.js';
import { parsePageAppearance } from './page-features.js';
import { assertValidSearchText, toSearchResultPage } from './page-search.js';
import { childrenByParentOf, planPageCopy } from './page-duplicate.js';
import {
  ALL_PAGES_SQL,
  LOCK_WORKSPACE_SQL,
  PAGE_COLUMNS_SQL,
  PAGE_ID_SQL,
  chainGrantsInTx,
  hasMembership,
  loadPageTree,
  loadVisiblePages,
  loadVisibleSearchPages,
  parentMapOf,
  parseGrantLevel,
  requirePageLevel,
  shouldEnforcePageGrants,
  toPageDto,
  type PageRow,
} from './postgres-page-access.js';
import { createPostgresComments } from './postgres-comments.js';
import { createPostgresInbox } from './postgres-inbox.js';
import { createPostgresPageFavorites } from './postgres-page-favorites.js';
import { createPostgresPageTrash } from './postgres-page-trash.js';
import {
  EMPTY_PAGE_PATCH_MESSAGE,
  INVALID_TITLE_MESSAGE,
  INVALID_WORKSPACE_MESSAGE,
  isUuid,
  isValidTitle,
  isValidWorkspaceInput,
  sortByCreatedThenId,
  validateGroupName,
  type AddWorkspaceMemberResult,
  type BulkMovePagesInput,
  type BulkMovePagesResult,
  type CreatePageInput,
  type CreateWorkspaceInput,
  type DuplicatePageOptions,
  type GroupMemberDto,
  type PageCopyBatch,
  type PageDto,
  type PageGrantDto,
  type PageGroupGrantDto,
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
import { ancestorChain, collectSubtreeIds, wouldCreateCycle } from './tree.js';

export {
  ALL_PAGES_SQL,
  CHAIN_GRANTS_CTE_SQL,
  LOCK_WORKSPACE_SQL,
  MEMBERSHIP_SQL,
  PAGES_WITH_LEVELS_SQL,
  SEARCH_ALL_PAGES_SQL,
  SEARCH_PAGES_WITH_LEVELS_SQL,
  PAGE_ID_SQL,
  PAGE_TREE_SQL,
  WORKSPACE_USER_GRANTS_SQL,
  chainGrantsInTx,
  chainGrantsSql,
  pageLevelOf,
  shouldEnforcePageGrants,
} from './postgres-page-access.js';
export type { ChainGrantRow } from './postgres-page-access.js';

export const WORKSPACE_BY_ID_SQL =
  'SELECT id, name, slug, created_at FROM workspaces WHERE id = $1';
export const RENAME_WORKSPACE_SQL =
  'UPDATE workspaces SET name = $2, updated_at = now() WHERE id = $1 RETURNING id, name, slug, created_at';
export const INSERT_WORKSPACE_SQL =
  'INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3) RETURNING id, name, slug, created_at';
export const INSERT_MEMBERSHIP_SQL =
  'INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)';
export const LIST_MEMBERS_SQL =
  'SELECT m.user_id, u.display_name, m.created_at FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1 ORDER BY m.created_at ASC, m.user_id ASC';
export const MEMBER_BY_ID_SQL =
  'SELECT m.user_id, u.display_name, m.created_at FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1 AND m.user_id = $2';
export const ADD_MEMBER_SQL =
  'INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2) ON CONFLICT (workspace_id, user_id) DO NOTHING RETURNING user_id';
export const RESTRICTED_MEMBER_SQL = `SELECT 1 FROM grants g WHERE g.workspace_id = $1 AND (g.user_id = $2 OR g.group_id IN (SELECT gm.group_id FROM group_members gm WHERE gm.workspace_id = $1 AND gm.user_id = $2)) GROUP BY g.page_id, g.database_id HAVING COALESCE(max(g.level) FILTER (WHERE g.user_id = $2), (array_agg(g.level ORDER BY CASE g.level WHEN 'manage' THEN 4 WHEN 'edit' THEN 3 WHEN 'comment' THEN 2 WHEN 'read' THEN 1 ELSE 0 END DESC) FILTER (WHERE g.group_id IS NOT NULL))[1]) <> 'manage' LIMIT 1`;
// Counts children in the trash too: the foreign key keeps their parent, and they can be restored.
export const CHILD_PAGE_SQL =
  'SELECT id FROM pages WHERE workspace_id = $1 AND parent_id = $2 LIMIT 1';
export const INSERT_PAGE_SQL = `INSERT INTO pages (workspace_id, id, title, parent_id, kind, icon, cover) VALUES ($1, $2, $3, $4, 'page', $5, $6) RETURNING ${PAGE_COLUMNS_SQL}`;
// Explicit, strictly increasing created_at values keep source sibling order in list order.
export const INSERT_DUPLICATED_PAGE_SQL = `INSERT INTO pages (workspace_id, id, title, parent_id, kind, icon, cover, created_at, updated_at) VALUES ($1, $2, $3, $4, 'page', $5, $6, $7, $7) RETURNING ${PAGE_COLUMNS_SQL}`;
// Without a new title the stored one stays, also when an edit of the row changed it meanwhile.
export const UPDATE_PAGE_SQL = `UPDATE pages SET title = COALESCE($3::text, title), parent_id = $4, updated_at = now() WHERE workspace_id = $1 AND id = $2 RETURNING ${PAGE_COLUMNS_SQL}`;
export const UPDATE_PAGE_APPEARANCE_SQL =
  'UPDATE pages SET icon = $3, cover = $4 WHERE workspace_id = $1 AND id = $2';
// The title of a row is stored in its page and in the `title` column of its database. An empty title
// is a missing value there. Edits of a row lock the row before its page, so this must run first too.
export const SYNC_ROW_TITLE_VALUE_SQL =
  "UPDATE rows SET values = CASE WHEN $3::text = '' THEN rows.values - t.name ELSE rows.values || jsonb_build_object(t.name, $3::text) END, updated_at = now() FROM properties t WHERE rows.workspace_id = $1 AND rows.page_id = $2 AND t.workspace_id = $1 AND t.data_source_id = rows.data_source_id AND t.type = 'title'";
export const DELETE_PAGE_SQL = 'DELETE FROM pages WHERE workspace_id = $1 AND id = $2';
// The deletion of a row page reaches its row last. An edit of the row locks the two the other way
// round, so without this lock they could wait for each other.
export const LOCK_ROW_OF_PAGE_SQL =
  'SELECT id FROM rows WHERE workspace_id = $1 AND page_id = $2 FOR UPDATE';
export const INSERT_ANCESTOR_SQL =
  'INSERT INTO page_ancestors (workspace_id, page_id, ancestor_id, depth) VALUES ($1, $2, $3, $4)';
export const DELETE_ANCESTORS_SQL =
  'DELETE FROM page_ancestors WHERE workspace_id = $1 AND page_id = $2';
export const PROVISION_USER_SQL =
  'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING';
export const PROVISION_OIDC_USER_SQL =
  'INSERT INTO users (id, oidc_subject, display_name, email) VALUES ($1, $2, $3, $4) ON CONFLICT (oidc_subject) DO UPDATE SET display_name = EXCLUDED.display_name, email = EXCLUDED.email, updated_at = now() RETURNING id, display_name, email';
export const GET_USER_PROFILE_SQL = 'SELECT id, display_name, email FROM users WHERE id = $1';
export const ADMIN_WORKSPACES_FOR_USER_SQL =
  'SELECT w.id, w.name, w.slug FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = $1';
// Only names the workspace to look in; every caller then reads the page there with its own checks.
export const ADMIN_PAGE_WORKSPACE_SQL = 'SELECT workspace_id FROM pages WHERE id = $1';
export const UPSERT_PAGE_GRANT_SQL =
  'INSERT INTO grants (workspace_id, page_id, user_id, level) VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, page_id, user_id) WHERE page_id IS NOT NULL AND user_id IS NOT NULL DO UPDATE SET level = EXCLUDED.level, updated_at = now() RETURNING level';
export const LIST_PAGE_GRANTS_SQL =
  'SELECT page_id, user_id, level FROM grants WHERE workspace_id = $1 AND page_id = $2 AND user_id IS NOT NULL ORDER BY user_id ASC';
export const DELETE_PAGE_GRANT_SQL =
  'DELETE FROM grants WHERE workspace_id = $1 AND page_id = $2 AND user_id = $3';
export const UPSERT_PAGE_GROUP_GRANT_SQL =
  'INSERT INTO grants (workspace_id, page_id, group_id, level) VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, page_id, group_id) WHERE page_id IS NOT NULL AND group_id IS NOT NULL DO UPDATE SET level = EXCLUDED.level, updated_at = now() RETURNING page_id, group_id, level';
export const LIST_PAGE_GROUP_GRANTS_SQL =
  'SELECT page_id, group_id, level FROM grants WHERE workspace_id = $1 AND page_id = $2 AND group_id IS NOT NULL ORDER BY group_id ASC';
export const DELETE_PAGE_GROUP_GRANT_SQL =
  'DELETE FROM grants WHERE workspace_id = $1 AND page_id = $2 AND group_id = $3';
export const LIST_GROUPS_SQL =
  'SELECT g.id, g.name, gm.user_id, u.display_name FROM groups g LEFT JOIN group_members gm ON gm.workspace_id = g.workspace_id AND gm.group_id = g.id LEFT JOIN users u ON u.id = gm.user_id WHERE g.workspace_id = $1 ORDER BY g.name ASC, g.id ASC, gm.user_id ASC';
export const GROUP_WITH_MEMBERS_SQL =
  'SELECT g.id, g.name, gm.user_id, u.display_name FROM groups g LEFT JOIN group_members gm ON gm.workspace_id = g.workspace_id AND gm.group_id = g.id LEFT JOIN users u ON u.id = gm.user_id WHERE g.workspace_id = $1 AND g.id = $2 ORDER BY gm.user_id ASC';
export const INSERT_GROUP_SQL =
  'INSERT INTO groups (workspace_id, name) VALUES ($1, $2) RETURNING id, name';
export const RENAME_GROUP_SQL =
  'UPDATE groups SET name = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2 RETURNING id, name';
export const DELETE_GROUP_SQL =
  'DELETE FROM groups WHERE workspace_id = $1 AND id = $2 RETURNING id';
export const GROUP_NAME_CONFLICT_SQL = 'SELECT 1 FROM groups WHERE workspace_id = $1 AND name = $2';
export const GROUP_NAME_CONFLICT_EXCEPT_SQL =
  'SELECT 1 FROM groups WHERE workspace_id = $1 AND name = $2 AND id <> $3';
export const GROUP_EXISTS_SQL = 'SELECT 1 FROM groups WHERE workspace_id = $1 AND id = $2';
export const GROUP_MEMBER_SQL =
  'SELECT 1 FROM group_members WHERE workspace_id = $1 AND group_id = $2 AND user_id = $3';
export const INSERT_GROUP_MEMBER_SQL =
  'INSERT INTO group_members (workspace_id, group_id, user_id) VALUES ($1, $2, $3) ON CONFLICT (workspace_id, group_id, user_id) DO NOTHING RETURNING user_id';
export const DELETE_GROUP_MEMBER_SQL =
  'DELETE FROM group_members WHERE workspace_id = $1 AND group_id = $2 AND user_id = $3';
export const GROUP_TARGET_MEMBERSHIP_SQL =
  'SELECT 1 FROM memberships WHERE workspace_id = $1 AND user_id = $2';
export const UPDATE_PAGE_SEARCH_TEXT_SQL =
  'UPDATE pages SET search_text = $3 WHERE workspace_id = $1 AND id = $2';

export interface PostgresStoreOptions {
  readonly pool: Pool;
  readonly adminPool: Pool;
  readonly workspaceIds?: readonly string[];
  readonly createId?: () => string;
  readonly enforcePageGrants?: boolean;
}

type WorkspaceRow = {
  id: string;
  name: string;
  slug: string;
  created_at: Date | string;
};

type MemberRow = {
  user_id: string;
  display_name: string;
  created_at: Date | string;
};

type AdminWorkspaceRow = {
  id: string;
  name: string;
  slug: string;
};

type PageWorkspaceRow = {
  workspace_id: string;
};

type PageGrantListRow = { page_id: unknown; user_id: unknown; level: unknown };
type PageGroupGrantListRow = { page_id: unknown; group_id: unknown; level: unknown };
type GroupRow = { id: unknown; name: unknown; user_id?: unknown; display_name?: unknown };
type UserProfileRow = { id: unknown; display_name: unknown; email: unknown };
export function isPgCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function isUnknownUserError(error: unknown): boolean {
  return (
    isPgCode(error, '23503') &&
    typeof error === 'object' &&
    error !== null &&
    'constraint' in error &&
    error.constraint === 'memberships_user_fk'
  );
}

function toIsoString(value: Date | string): string {
  return (value instanceof Date ? value : new Date(String(value))).toISOString();
}

function toMemberDto(row: MemberRow): WorkspaceMemberDto {
  return {
    userId: String(row.user_id).toLowerCase(),
    displayName: row.display_name,
    createdAt: toIsoString(row.created_at),
  };
}

function toUserProfile(row: UserProfileRow | undefined): UserProfile | null {
  if (row === undefined) {
    return null;
  }
  if (
    typeof row.id !== 'string' ||
    typeof row.display_name !== 'string' ||
    (row.email !== null && typeof row.email !== 'string')
  ) {
    throw new Error('Unexpected user row in database result');
  }
  return {
    userId: row.id.toLowerCase(),
    displayName: row.display_name,
    email: row.email,
  };
}

function groupsFromRows(rows: readonly GroupRow[]): WorkspaceGroupDto[] {
  const groups = new Map<string, { id: string; name: string; members: GroupMemberDto[] }>();
  for (const row of rows) {
    if (typeof row.id !== 'string' || typeof row.name !== 'string') {
      throw new Error('Unexpected group row in database result');
    }
    const id = row.id.toLowerCase();
    let group = groups.get(id);
    if (group === undefined) {
      group = { id, name: row.name, members: [] };
      groups.set(id, group);
    }
    if (row.user_id === null || row.user_id === undefined) continue;
    if (typeof row.user_id !== 'string' || typeof row.display_name !== 'string') {
      throw new Error('Unexpected group member row in database result');
    }
    group.members.push({ userId: row.user_id.toLowerCase(), displayName: row.display_name });
  }
  return [...groups.values()];
}

function toWorkspaceDto(row: WorkspaceRow): WorkspaceDto {
  return {
    id: String(row.id).toLowerCase(),
    name: row.name,
    slug: row.slug,
    createdAt: toIsoString(row.created_at),
  };
}

function requireUuid(value: unknown, code: string, label: string): string {
  if (!isUuid(value)) {
    throw new NotNoteError(code, `${label} must be a valid UUID`);
  }
  return value.toLowerCase();
}

function normalizeParentId(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (!isUuid(value)) {
    throw new NotNoteError('invalid_body', 'parentId must be a UUID or null');
  }
  return value.toLowerCase();
}

export function createPostgresWorkspacePageStore(
  options: PostgresStoreOptions,
): WorkspacePageStore {
  const pool = options.pool;
  const adminPool = options.adminPool;
  const createId = options.createId ?? randomUUID;
  const configuredWorkspaceIds = new Set<string>();

  for (const id of options.workspaceIds ?? []) {
    configuredWorkspaceIds.add(requireUuid(id, 'invalid_workspace_id', 'Workspace ID'));
  }

  const listVisible = (client: PoolClient, ws: string, uid: string) =>
    loadVisiblePages(client, [ws, uid], options.enforcePageGrants);
  async function assertParent(client: PoolClient, ws: string, pid: string, uid: string) {
    const l = await chainGrantsInTx(client, ws, pid, uid);
    if (!canWriteUnderParent(l.grantsByPageId, l.pageIdChain, uid))
      throw new NotNoteError('forbidden', 'Forbidden');
  }
  async function requireUnrestricted(client: PoolClient, wsId: string, uid: string): Promise<void> {
    const restricted = await client.query(RESTRICTED_MEMBER_SQL, [wsId, uid]);
    if (restricted.rows.length > 0) throw new NotNoteError('forbidden', 'Forbidden');
  }
  async function requireGroupExists(
    client: PoolClient,
    wsId: string,
    groupId: string,
  ): Promise<void> {
    const found = await client.query(GROUP_EXISTS_SQL, [wsId, groupId]);
    if (found.rows.length === 0) throw new NotNoteError('group_not_found', 'Group not found');
  }
  async function callerInGroup(
    client: PoolClient,
    wsId: string,
    groupId: string,
    uid: string,
  ): Promise<boolean> {
    const found = await client.query(GROUP_MEMBER_SQL, [wsId, groupId, uid]);
    return found.rows.length > 0;
  }
  async function lockAndLoadPages(client: PoolClient, workspaceId: string): Promise<PageRow[]> {
    await client.query(LOCK_WORKSPACE_SQL, [workspaceId]);
    const all = await client.query<PageRow>(ALL_PAGES_SQL, [workspaceId]);
    return all.rows;
  }

  async function insertAncestorsFor(
    client: PoolClient,
    workspaceId: string,
    pageId: string,
    parentById: ReadonlyMap<string, string | null>,
  ): Promise<void> {
    const ancestors = ancestorChain(parentById, pageId);
    for (const [index, ancestorId] of ancestors.entries()) {
      await client.query(INSERT_ANCESTOR_SQL, [workspaceId, pageId, ancestorId, index + 1]);
    }
  }

  async function findPageWorkspaceCandidates(pageId: string): Promise<readonly string[]> {
    const result = await adminPool.query<PageWorkspaceRow>(ADMIN_PAGE_WORKSPACE_SQL, [pageId]);
    const candidates = new Set<string>();
    for (const row of result.rows) {
      if (isUuid(row.workspace_id)) {
        candidates.add(String(row.workspace_id).toLowerCase());
      }
    }
    return [...candidates].sort();
  }

  const store: WorkspacePageStore = {
    ...createPostgresPageFavorites(pool, options.enforcePageGrants),
    ...createPostgresPageTrash(pool, findPageWorkspaceCandidates),
    comments: { ...createPostgresComments(pool), ...createPostgresInbox(pool) },

    async listWorkspaces(userId: string): Promise<readonly WorkspaceDto[]> {
      const normalizedUserId = requireUuid(userId, 'invalid_body', 'userId');
      const discovered = await adminPool.query<AdminWorkspaceRow>(ADMIN_WORKSPACES_FOR_USER_SQL, [
        normalizedUserId,
      ]);
      const candidates = new Set<string>(configuredWorkspaceIds);
      for (const row of discovered.rows) {
        if (isUuid(row.id)) {
          candidates.add(String(row.id).toLowerCase());
        }
      }
      const workspaces: WorkspaceDto[] = [];
      for (const workspaceId of [...candidates].sort()) {
        const found = await withWorkspaceTransaction(pool, workspaceId, async (client) => {
          if (!(await hasMembership(client, workspaceId, normalizedUserId))) {
            return null;
          }
          const result = await client.query<WorkspaceRow>(WORKSPACE_BY_ID_SQL, [workspaceId]);
          const row = result.rows[0];
          return row === undefined ? null : toWorkspaceDto(row);
        });
        if (found !== null) {
          workspaces.push(found);
        }
      }
      return sortByCreatedThenId(workspaces);
    },

    async createWorkspace(userId: string, input: CreateWorkspaceInput): Promise<WorkspaceDto> {
      const normalizedUserId = requireUuid(userId, 'invalid_body', 'userId');
      if (!isValidWorkspaceInput(input ?? {})) {
        throw new NotNoteError('invalid_body', INVALID_WORKSPACE_MESSAGE);
      }
      const newId = requireUuid(createId(), 'invalid_workspace_id', 'Workspace ID');

      await adminPool.query(PROVISION_USER_SQL, [
        normalizedUserId,
        `stub:${normalizedUserId}`,
        normalizedUserId,
      ]);

      let created: WorkspaceDto;
      try {
        created = await withWorkspaceTransaction(pool, newId, async (client) => {
          const workspaceResult = await client.query<WorkspaceRow>(INSERT_WORKSPACE_SQL, [
            newId,
            input.name,
            input.slug,
          ]);
          try {
            await client.query(INSERT_MEMBERSHIP_SQL, [newId, normalizedUserId]);
          } catch (error) {
            if (isPgCode(error, '23503')) {
              throw new NotNoteError(
                'user_not_provisioned',
                'Stub user is not provisioned in Postgres',
              );
            }
            throw error;
          }
          const row = workspaceResult.rows[0];
          if (row === undefined) {
            throw new Error('Workspace insert returned no row');
          }
          return toWorkspaceDto(row);
        });
      } catch (error) {
        if (isPgCode(error, '23505')) {
          throw new NotNoteError('workspace_slug_conflict', 'Workspace slug already exists');
        }
        throw error;
      }

      return created;
    },

    async provisionOidcUser(input: ProvisionOidcUserInput): Promise<UserProfile> {
      const id = requireUuid(input.userId, 'invalid_body', 'userId');
      let rows: UserProfileRow[];
      try {
        const result = await adminPool.query<UserProfileRow>(PROVISION_OIDC_USER_SQL, [
          id,
          input.oidcSubject,
          input.displayName,
          input.email,
        ]);
        rows = result.rows;
      } catch (error) {
        if (isPgCode(error, '23505')) {
          throw new NotNoteError('oidc_login_failed', 'OIDC login failed');
        }
        throw error;
      }
      const profile = toUserProfile(rows[0]);
      if (profile === null) {
        throw new NotNoteError('oidc_login_failed', 'OIDC login failed');
      }
      return profile;
    },

    async getUserProfile(userId: string): Promise<UserProfile | null> {
      const id = requireUuid(userId, 'invalid_body', 'userId');
      const result = await adminPool.query<UserProfileRow>(GET_USER_PROFILE_SQL, [id]);
      return toUserProfile(result.rows[0]);
    },

    async getWorkspace(userId: string, workspaceId: string): Promise<WorkspaceDto> {
      const uid = requireUuid(userId, 'invalid_body', 'userId');
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      return withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, uid))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        const result = await client.query<WorkspaceRow>(WORKSPACE_BY_ID_SQL, [wsId]);
        const row = result.rows[0];
        if (row === undefined) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        return toWorkspaceDto(row);
      });
    },

    async renameWorkspace(
      userId: string,
      workspaceId: string,
      body: unknown,
    ): Promise<WorkspaceDto> {
      const uid = requireUuid(userId, 'invalid_body', 'userId');
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      return withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, uid))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        const locked = await client.query(LOCK_WORKSPACE_SQL, [wsId]);
        if (locked.rows.length === 0) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        const name = validateRenameWorkspaceName(body);
        const result = await client.query<WorkspaceRow>(RENAME_WORKSPACE_SQL, [wsId, name]);
        const row = result.rows[0];
        if (row === undefined) {
          throw new Error('Workspace update returned no row');
        }
        return toWorkspaceDto(row);
      });
    },

    async listWorkspaceMembers(
      userId: string,
      workspaceId: string,
    ): Promise<readonly WorkspaceMemberDto[]> {
      const uid = requireUuid(userId, 'invalid_body', 'userId');
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      return withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, uid))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        const result = await client.query<MemberRow>(LIST_MEMBERS_SQL, [wsId]);
        return result.rows.map(toMemberDto);
      });
    },

    async addWorkspaceMember(
      userId: string,
      workspaceId: string,
      body: unknown,
    ): Promise<AddWorkspaceMemberResult> {
      const uid = requireUuid(userId, 'invalid_body', 'userId');
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      return withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, uid))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        const targetId = validateAddMemberUserId(body);
        // A new member starts with `manage` everywhere. A member who is restricted somewhere could
        // otherwise add a second account of their own and use it to get around the restriction.
        await client.query(LOCK_WORKSPACE_SQL, [wsId]);
        const restricted = await client.query(RESTRICTED_MEMBER_SQL, [wsId, uid]);
        if (restricted.rows.length > 0) throw new NotNoteError('forbidden', 'Forbidden');
        let added: boolean;
        try {
          // RLS on `users` hides everyone who is not yet a member here, so a SELECT cannot tell
          // whether the target exists. The foreign key check is not subject to RLS and can.
          const inserted = await client.query(ADD_MEMBER_SQL, [wsId, targetId]);
          added = inserted.rows.length > 0;
        } catch (error) {
          if (isUnknownUserError(error)) {
            throw new NotNoteError('user_not_found', 'User not found');
          }
          throw error;
        }
        const result = await client.query<MemberRow>(MEMBER_BY_ID_SQL, [wsId, targetId]);
        const row = result.rows[0];
        if (row === undefined) {
          throw new Error('Member lookup returned no row');
        }
        return { member: toMemberDto(row), added };
      });
    },

    async listGroups(userId: string, workspaceId: string): Promise<readonly WorkspaceGroupDto[]> {
      const uid = requireUuid(userId, 'invalid_body', 'userId');
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      return withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, uid))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        const result = await client.query<GroupRow>(LIST_GROUPS_SQL, [wsId]);
        return groupsFromRows(result.rows);
      });
    },
    async createGroup(
      userId: string,
      workspaceId: string,
      body: unknown,
    ): Promise<WorkspaceGroupDto> {
      const uid = requireUuid(userId, 'invalid_body', 'userId');
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      return withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, uid))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        const name = validateGroupName(body);
        await client.query(LOCK_WORKSPACE_SQL, [wsId]);
        await requireUnrestricted(client, wsId, uid);
        const conflict = await client.query(GROUP_NAME_CONFLICT_SQL, [wsId, name]);
        if (conflict.rows.length > 0) {
          throw new NotNoteError('group_name_conflict', 'Group name already exists');
        }
        const inserted = await client.query<GroupRow>(INSERT_GROUP_SQL, [wsId, name]);
        const row = inserted.rows[0];
        if (row === undefined || typeof row.id !== 'string' || typeof row.name !== 'string') {
          throw new Error('Group insert returned no row');
        }
        return { id: row.id.toLowerCase(), name: row.name, members: [] };
      });
    },
    async renameGroup(
      userId: string,
      workspaceId: string,
      groupId: string,
      body: unknown,
    ): Promise<WorkspaceGroupDto> {
      const uid = requireUuid(userId, 'invalid_body', 'userId');
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const gid = requireUuid(groupId, 'invalid_body', 'Group ID');
      return withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, uid))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        const name = validateGroupName(body);
        await client.query(LOCK_WORKSPACE_SQL, [wsId]);
        await requireUnrestricted(client, wsId, uid);
        await requireGroupExists(client, wsId, gid);
        const conflict = await client.query(GROUP_NAME_CONFLICT_EXCEPT_SQL, [wsId, name, gid]);
        if (conflict.rows.length > 0) {
          throw new NotNoteError('group_name_conflict', 'Group name already exists');
        }
        const renamed = await client.query<GroupRow>(RENAME_GROUP_SQL, [wsId, gid, name]);
        if (renamed.rows.length === 0) throw new NotNoteError('group_not_found', 'Group not found');
        const listed = await client.query<GroupRow>(GROUP_WITH_MEMBERS_SQL, [wsId, gid]);
        const [group] = groupsFromRows(listed.rows);
        if (group === undefined) throw new Error('Renamed group lookup returned no row');
        return group;
      });
    },
    async deleteGroup(userId: string, workspaceId: string, groupId: string): Promise<void> {
      const uid = requireUuid(userId, 'invalid_body', 'userId');
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const gid = requireUuid(groupId, 'invalid_body', 'Group ID');
      await withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, uid))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        await client.query(LOCK_WORKSPACE_SQL, [wsId]);
        await requireUnrestricted(client, wsId, uid);
        await requireGroupExists(client, wsId, gid);
        await client.query(DELETE_GROUP_SQL, [wsId, gid]);
      });
    },
    async addGroupMember(
      userId: string,
      workspaceId: string,
      groupId: string,
      targetUserId: string,
    ): Promise<void> {
      const uid = requireUuid(userId, 'invalid_body', 'userId');
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const gid = requireUuid(groupId, 'invalid_body', 'Group ID');
      const targetId = requireUuid(targetUserId, 'invalid_body', 'userId');
      await withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, uid))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        await client.query(LOCK_WORKSPACE_SQL, [wsId]);
        await requireUnrestricted(client, wsId, uid);
        await requireGroupExists(client, wsId, gid);
        const member = await client.query(GROUP_TARGET_MEMBERSHIP_SQL, [wsId, targetId]);
        if (member.rows.length === 0) throw new NotNoteError('user_not_found', 'User not found');
        try {
          await client.query(INSERT_GROUP_MEMBER_SQL, [wsId, gid, targetId]);
        } catch (error) {
          if (isPgCode(error, '23503')) {
            throw new NotNoteError('user_not_found', 'User not found');
          }
          throw error;
        }
        if (targetId === uid) {
          const restricted = await client.query(RESTRICTED_MEMBER_SQL, [wsId, uid]);
          if (restricted.rows.length > 0) {
            throw new NotNoteError('manager_required', 'You cannot give up your own manage access');
          }
        }
      });
    },
    async removeGroupMember(
      userId: string,
      workspaceId: string,
      groupId: string,
      targetUserId: string,
    ): Promise<void> {
      const uid = requireUuid(userId, 'invalid_body', 'userId');
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const gid = requireUuid(groupId, 'invalid_body', 'Group ID');
      const targetId = requireUuid(targetUserId, 'invalid_body', 'userId');
      await withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, uid))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        await client.query(LOCK_WORKSPACE_SQL, [wsId]);
        await requireUnrestricted(client, wsId, uid);
        await requireGroupExists(client, wsId, gid);
        await client.query(DELETE_GROUP_MEMBER_SQL, [wsId, gid, targetId]);
      });
    },
    async listPages(userId: string, workspaceId: string): Promise<readonly PageDto[]> {
      const normalizedWorkspaceId = requireUuid(
        workspaceId,
        'invalid_workspace_id',
        'Workspace ID',
      );
      const pages = await withWorkspaceTransaction(pool, normalizedWorkspaceId, async (client) => {
        if (!(await hasMembership(client, normalizedWorkspaceId, userId))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        return (await listVisible(client, normalizedWorkspaceId, userId)).map(toPageDto);
      });

      return pages;
    },
    async listPageBreadcrumbs(
      userId: string,
      workspaceId: string,
      pageId: string,
    ): Promise<readonly PageDto[]> {
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const pid = requireUuid(pageId, 'invalid_page_id', 'Page ID');
      const uid = userId.toLowerCase();
      return withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, uid))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        const rows = await listVisible(client, wsId, uid);
        const byId = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
        if (!byId.has(pid)) throw new NotNoteError('page_not_found', 'Page not found');
        // All ancestors of a visible page are visible, so the chain is complete.
        return ancestorChain(parentMapOf(rows), pid)
          .reverse()
          .flatMap((id) => byId.get(id) ?? [])
          .map(toPageDto);
      });
    },
    async searchPages(
      userId: string,
      workspaceId: string,
      query: string,
    ): Promise<readonly SearchPageDto[]> {
      const normalizedWorkspaceId = requireUuid(
        workspaceId,
        'invalid_workspace_id',
        'Workspace ID',
      );
      const needle = query.trim().toLowerCase();
      return withWorkspaceTransaction(pool, normalizedWorkspaceId, async (client) => {
        if (!(await hasMembership(client, normalizedWorkspaceId, userId))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        const pages: SearchPageDto[] = [];
        for (const row of await loadVisibleSearchPages(
          client,
          [normalizedWorkspaceId, userId],
          options.enforcePageGrants,
        )) {
          if (row.kind !== 'page') continue;
          const page = toSearchResultPage(toPageDto(row), row.search_text, needle);
          if (page === undefined) continue;
          pages.push(page);
          if (pages.length === 50) break;
        }
        return pages;
      });
    },
    async setPageSearchText(
      userId: string,
      workspaceId: string,
      pageId: string,
      text: string,
    ): Promise<void> {
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const pid = requireUuid(pageId, 'invalid_page_id', 'Page ID');
      assertValidSearchText(text);
      await withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, userId))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        await client.query(LOCK_WORKSPACE_SQL, [wsId]);
        const existing = await client.query(PAGE_ID_SQL, [wsId, pid]);
        if (existing.rows.length === 0) {
          throw new NotNoteError('page_not_found', 'Page not found');
        }
        if (shouldEnforcePageGrants(client, options.enforcePageGrants)) {
          const access = await chainGrantsInTx(client, wsId, pid, userId);
          if (access.pageIdChain.length === 0) {
            throw new NotNoteError('page_not_found', 'Page not found');
          }
          assertPageUpdateAccess(
            effectivePageAccess(access.grantsByPageId, access.pageIdChain, userId),
            'append',
          );
        }
        await client.query(UPDATE_PAGE_SEARCH_TEXT_SQL, [wsId, pid, text]);
      });
    },
    async pageAccessLevel(
      userId: string,
      workspaceId: string,
      pageId: string,
    ): Promise<AccessLevel> {
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const pid = requireUuid(pageId, 'invalid_page_id', 'Page ID');
      return withWorkspaceTransaction(pool, wsId, async (client): Promise<AccessLevel> => {
        if (!(await hasMembership(client, wsId, userId))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        if (!shouldEnforcePageGrants(client, options.enforcePageGrants)) {
          const p = await client.query(PAGE_ID_SQL, [wsId, pid]);
          if (p.rows.length === 0) throw new NotNoteError('page_not_found', 'Page not found');
          return 'manage';
        }
        const l = await chainGrantsInTx(client, wsId, pid, userId);
        if (l.pageIdChain.length === 0) throw new NotNoteError('page_not_found', 'Page not found');
        return effectivePageAccess(l.grantsByPageId, l.pageIdChain, userId);
      });
    },

    async createPage(
      userId: string,
      workspaceId: string,
      input: CreatePageInput,
    ): Promise<PageDto> {
      const normalizedWorkspaceId = requireUuid(
        workspaceId,
        'invalid_workspace_id',
        'Workspace ID',
      );
      if (!isValidTitle(input?.title)) {
        throw new NotNoteError('invalid_body', INVALID_TITLE_MESSAGE);
      }
      const parentId = normalizeParentId(input.parentId);
      const { icon = null, cover = null } = parsePageAppearance(input);

      let created: PageDto;
      try {
        created = await withWorkspaceTransaction(pool, normalizedWorkspaceId, async (client) => {
          if (!(await hasMembership(client, normalizedWorkspaceId, userId))) {
            throw new NotNoteError('workspace_not_found', 'Workspace not found');
          }
          const rows = await lockAndLoadPages(client, normalizedWorkspaceId);
          const beforeMap = parentMapOf(rows);
          if (parentId !== null && !beforeMap.has(parentId)) {
            throw new NotNoteError(
              'invalid_parent',
              'Parent page does not belong to this workspace',
            );
          }
          if (shouldEnforcePageGrants(client, options.enforcePageGrants) && parentId !== null)
            await assertParent(client, normalizedWorkspaceId, parentId, userId);
          const newPageId = requireUuid(createId(), 'invalid_page_id', 'Page ID');
          const afterMap = new Map(beforeMap);
          afterMap.set(newPageId, parentId);

          const inserted = await client.query<PageRow>(INSERT_PAGE_SQL, [
            normalizedWorkspaceId,
            newPageId,
            input.title,
            parentId,
            icon,
            cover,
          ]);
          await insertAncestorsFor(client, normalizedWorkspaceId, newPageId, afterMap);
          const row = inserted.rows[0];
          if (row === undefined) {
            throw new Error('Page insert returned no row');
          }
          return toPageDto(row);
        });
      } catch (error) {
        if (isPgCode(error, '23503')) {
          throw new NotNoteError('invalid_parent', 'Parent page does not belong to this workspace');
        }
        if (isPgCode(error, '23514')) {
          throw new NotNoteError('page_cycle', 'Move would create a page cycle');
        }
        throw error;
      }

      return created;
    },

    async createPageCopies(
      userId: string,
      workspaceId: string,
      pageId: string,
      input: DuplicatePageOptions,
    ): Promise<PageCopyBatch> {
      const normalizedWorkspaceId = requireUuid(
        workspaceId,
        'invalid_workspace_id',
        'Workspace ID',
      );
      const rootId = requireUuid(pageId, 'invalid_page_id', 'Page ID');
      try {
        return await withWorkspaceTransaction(pool, normalizedWorkspaceId, async (client) => {
          if (!(await hasMembership(client, normalizedWorkspaceId, userId))) {
            throw new NotNoteError('workspace_not_found', 'Workspace not found');
          }
          const liveRows = await lockAndLoadPages(client, normalizedWorkspaceId);
          const parentById = parentMapOf(liveRows);
          const bySourceId = new Map<string, PageRow>();
          for (const row of liveRows) bySourceId.set(row.id.toLowerCase(), row);
          const source = bySourceId.get(rootId);
          if (source === undefined) {
            throw new NotNoteError('page_not_found', 'Page not found');
          }
          const visibleRows = await listVisible(client, normalizedWorkspaceId, userId);
          const visibleIds = new Set(visibleRows.map((row) => row.id.toLowerCase()));
          if (!visibleIds.has(rootId)) {
            throw new NotNoteError('page_not_found', 'Page not found');
          }
          const parentId = source.parent_id === null ? null : source.parent_id.toLowerCase();
          if (parentId !== null) {
            if (!parentById.has(parentId)) {
              throw new NotNoteError(
                'invalid_parent',
                'Parent page does not belong to this workspace',
              );
            }
            if (shouldEnforcePageGrants(client, options.enforcePageGrants))
              await assertParent(client, normalizedWorkspaceId, parentId, userId);
          }

          const childrenByParent = childrenByParentOf(
            liveRows.map(
              (row) =>
                [
                  row.id.toLowerCase(),
                  row.parent_id === null ? null : row.parent_id.toLowerCase(),
                ] as const,
            ),
          );
          const { sourcePageIds, skippedUnreadable } = planPageCopy({
            rootId,
            includeChildren: input?.includeChildren === true,
            childrenByParent,
            visibleIds,
          });

          const afterMap = new Map(parentById);
          const newIdBySourceId = new Map<string, string>();
          const baseMs = Date.now();
          const copies: { sourceId: string; page: PageDto }[] = [];
          for (const [index, sourceId] of sourcePageIds.entries()) {
            const from = bySourceId.get(sourceId);
            if (from === undefined) throw new Error('Copy plan source page is missing');
            const newId = requireUuid(createId(), 'invalid_page_id', 'Page ID');
            let nextParentId: string | null = null;
            if (index === 0) {
              nextParentId = parentId;
            } else {
              const mappedParent =
                from.parent_id === null
                  ? undefined
                  : newIdBySourceId.get(from.parent_id.toLowerCase());
              if (mappedParent === undefined) throw new Error('Copy plan parent copy is missing');
              nextParentId = mappedParent;
            }
            afterMap.set(newId, nextParentId);
            newIdBySourceId.set(sourceId, newId);
            const createdAt = new Date(baseMs + index).toISOString();
            const inserted = await client.query<PageRow>(INSERT_DUPLICATED_PAGE_SQL, [
              normalizedWorkspaceId,
              newId,
              from.title,
              nextParentId,
              from.icon,
              from.cover,
              createdAt,
            ]);
            await insertAncestorsFor(client, normalizedWorkspaceId, newId, afterMap);
            const row = inserted.rows[0];
            if (row === undefined) throw new Error('Duplicated page insert returned no row');
            copies.push({ sourceId, page: toPageDto(row) });
          }
          return { copies, skippedUnreadable };
        });
      } catch (error) {
        if (isPgCode(error, '23503')) {
          throw new NotNoteError('invalid_parent', 'Parent page does not belong to this workspace');
        }
        if (isPgCode(error, '23514')) {
          throw new NotNoteError('page_cycle', 'Move would create a page cycle');
        }
        throw error;
      }
    },

    async updatePage(
      userId: string,
      pageId: string,
      patch: UpdatePageInput,
      updateOptions?: UpdatePageOptions,
    ): Promise<PageDto> {
      const normalizedPageId = requireUuid(pageId, 'invalid_page_id', 'Page ID');
      const hasTitle = patch?.title !== undefined;
      const hasParent = patch?.parentId !== undefined;
      const appearance = parsePageAppearance(patch ?? {});
      if (!hasTitle && !hasParent && Object.keys(appearance).length === 0) {
        throw new NotNoteError('invalid_body', EMPTY_PAGE_PATCH_MESSAGE);
      }
      if (hasTitle && !isValidTitle(patch.title)) {
        throw new NotNoteError('invalid_body', INVALID_TITLE_MESSAGE);
      }
      const patchParent = hasParent ? normalizeParentId(patch.parentId) : null;

      try {
        const candidates = await findPageWorkspaceCandidates(normalizedPageId);
        for (const workspaceId of candidates) {
          const outcome = await withWorkspaceTransaction(
            pool,
            workspaceId,
            async (
              client,
            ): Promise<
              { found: false } | { found: true; value: PageDto; parentChanged: boolean }
            > => {
              if (!(await hasMembership(client, workspaceId, userId))) {
                return { found: false };
              }
              const existing = await client.query(PAGE_ID_SQL, [workspaceId, normalizedPageId]);
              if (existing.rows.length === 0) {
                return { found: false };
              }

              const rows = await lockAndLoadPages(client, workspaceId);
              const current = rows.find((row) => row.id.toLowerCase() === normalizedPageId);
              if (current === undefined) {
                throw new NotNoteError('page_not_found', 'Page not found');
              }

              const currentParent =
                current.parent_id === null ? null : current.parent_id.toLowerCase();
              const nextParent = hasParent ? patchParent : currentParent;
              const beforeMap = parentMapOf(rows);
              const acl = shouldEnforcePageGrants(client, options.enforcePageGrants);
              // A move replaces the parent chain and with it the access of every member.
              const required = nextParent === currentParent ? 'edit' : 'manage';
              const access = acl
                ? await requirePageLevel(client, [workspaceId, normalizedPageId, userId], required)
                : undefined;
              if (nextParent !== null && !beforeMap.has(nextParent)) {
                throw new NotNoteError(
                  'invalid_parent',
                  'Parent page does not belong to this workspace',
                );
              }
              if (
                acl &&
                nextParent !== null &&
                nextParent !== currentParent &&
                nextParent !== normalizedPageId
              )
                await assertParent(client, workspaceId, nextParent, userId);
              const afterMap = new Map(beforeMap);
              afterMap.set(normalizedPageId, nextParent);
              if (wouldCreateCycle(afterMap, normalizedPageId)) {
                throw new NotNoteError('page_cycle', 'Move would create a page cycle');
              }

              if (patch.title !== undefined && current.kind === 'database_row') {
                // This writes a value of the row, so the grant on its database counts as well.
                if (access !== undefined)
                  requireDatabaseLevel(databaseAccessLevel(access.databaseLevel), 'edit');
                if (!isValidRowPageTitle(patch.title))
                  throw new NotNoteError('invalid_body', INVALID_TITLE_MESSAGE);
                const params = [workspaceId, normalizedPageId, patch.title];
                await client.query(SYNC_ROW_TITLE_VALUE_SQL, params);
              }

              // Pages in the trash below this one move along, or their ancestors would be wrong
              // after a restore.
              const tree =
                nextParent === currentParent ? beforeMap : await loadPageTree(client, workspaceId);
              const affected =
                nextParent === currentParent ? [] : collectSubtreeIds(tree, normalizedPageId);
              const movedTree = new Map(tree).set(normalizedPageId, nextParent);
              for (const affectedId of affected) {
                await client.query(DELETE_ANCESTORS_SQL, [workspaceId, affectedId]);
              }
              if (Object.keys(appearance).length > 0) {
                const { icon, cover } = { ...current, ...appearance };
                const params = [workspaceId, normalizedPageId, icon, cover];
                await client.query(UPDATE_PAGE_APPEARANCE_SQL, params);
              }
              const updated = await client.query<PageRow>(UPDATE_PAGE_SQL, [
                workspaceId,
                normalizedPageId,
                patch.title ?? null,
                nextParent,
              ]);
              for (const affectedId of affected) {
                await insertAncestorsFor(client, workspaceId, affectedId, movedTree);
              }
              const row = updated.rows[0];
              if (row === undefined) {
                throw new Error('Page update returned no row');
              }
              if (acl && nextParent !== currentParent) {
                const moved = await chainGrantsInTx(client, workspaceId, normalizedPageId, userId);
                requireManagerKept(
                  effectivePageAccess(moved.grantsByPageId, moved.pageIdChain, userId),
                );
              }
              const value = toPageDto(row);
              // A new parent was checked above; an unchanged one may be hidden from the caller.
              const parentHidden =
                access !== undefined &&
                nextParent === currentParent &&
                isParentHidden(access.grantsByPageId, access.pageIdChain, userId);
              return {
                found: true,
                parentChanged: nextParent !== currentParent,
                value: parentHidden ? { ...value, parentId: null } : value,
              };
            },
          );
          if (outcome.found) {
            updateOptions?.onParentChanged?.(outcome.parentChanged);
            return outcome.value;
          }
        }
      } catch (error) {
        if (isPgCode(error, '23503')) {
          throw new NotNoteError('invalid_parent', 'Parent page does not belong to this workspace');
        }
        if (isPgCode(error, '23514')) {
          throw new NotNoteError('page_cycle', 'Move would create a page cycle');
        }
        throw error;
      }

      throw new NotNoteError('page_not_found', 'Page not found');
    },

    async bulkMovePages(
      userId: string,
      workspaceId: string,
      input: BulkMovePagesInput,
    ): Promise<BulkMovePagesResult> {
      const ws = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const pageIds = normalizeBulkMoveIds(input?.pageIds);
      const parentId = normalizeBulkMoveParent(input?.parentId);
      const snapshot = await withWorkspaceTransaction(pool, ws, async (client) => {
        if (!(await hasMembership(client, ws, userId))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        // Same workspace lock order as single moves; the plain SELECTs below hold no page row locks.
        await client.query(LOCK_WORKSPACE_SQL, [ws]);
        const readable = await listVisible(client, ws, userId);
        const live = await client.query<PageRow>(ALL_PAGES_SQL, [ws]);
        const allParents = await loadPageTree(client, ws);
        return {
          liveParents: parentMapOf(live.rows),
          allParents,
          readableIds: new Set(readable.map((row) => row.id.toLowerCase())),
        };
      });
      const plan = planBulkMove(
        pageIds,
        parentId,
        snapshot.allParents,
        snapshot.liveParents,
        snapshot.readableIds,
      );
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
      const normalizedPageId = requireUuid(pageId, 'invalid_page_id', 'Page ID');
      const candidates = await findPageWorkspaceCandidates(normalizedPageId);
      try {
        for (const workspaceId of candidates) {
          const outcome = await withWorkspaceTransaction(
            pool,
            workspaceId,
            async (client): Promise<{ found: false } | { found: true; value: undefined }> => {
              if (!(await hasMembership(client, workspaceId, userId))) {
                return { found: false };
              }
              const existing = await client.query(PAGE_ID_SQL, [workspaceId, normalizedPageId]);
              if (existing.rows.length === 0) {
                return { found: false };
              }

              await client.query(LOCK_WORKSPACE_SQL, [workspaceId]);
              const locked = await client.query(PAGE_ID_SQL, [workspaceId, normalizedPageId]);
              if (locked.rows.length === 0) {
                throw new NotNoteError('page_not_found', 'Page not found');
              }
              if (shouldEnforcePageGrants(client, options.enforcePageGrants)) {
                const target = [workspaceId, normalizedPageId, userId] as const;
                const access = await requirePageLevel(client, target, 'manage');
                // The row of a row page goes with it, so the grant on its database counts as well.
                requireDatabaseLevel(databaseAccessLevel(access.databaseLevel), 'edit');
              }
              const children = await client.query(CHILD_PAGE_SQL, [workspaceId, normalizedPageId]);
              if (children.rows.length > 0) {
                throw new NotNoteError('page_has_children', 'Page has child pages');
              }
              await client.query(LOCK_ROW_OF_PAGE_SQL, [workspaceId, normalizedPageId]);
              await client.query(DELETE_PAGE_SQL, [workspaceId, normalizedPageId]);
              return { found: true, value: undefined };
            },
          );
          if (outcome.found) {
            return;
          }
        }
      } catch (error) {
        if (isPgCode(error, '23001')) {
          throw new NotNoteError('page_has_children', 'Page has child pages');
        }
        throw error;
      }

      throw new NotNoteError('page_not_found', 'Page not found');
    },
    async putPageGrant(userId, workspaceId, pageId, targetUserId, level): Promise<PageGrantDto> {
      const callerId = requireUuid(userId, 'invalid_body', 'userId');
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const pid = requireUuid(pageId, 'invalid_page_id', 'Page ID');
      const targetId = requireUuid(targetUserId, 'invalid_body', 'userId');
      if (!isAccessLevel(level))
        throw new NotNoteError('invalid_body', 'level must be none, read, comment, edit, manage');
      return withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, callerId)))
          throw new NotNoteError('forbidden', 'Forbidden');
        // Grant changes run one at a time, so a revoked caller cannot write their grant back.
        await client.query(LOCK_WORKSPACE_SQL, [wsId]);
        const existing = await client.query(PAGE_ID_SQL, [wsId, pid]);
        if (existing.rows.length === 0) throw new NotNoteError('page_not_found', 'Page not found');
        await requirePageLevel(client, [wsId, pid, callerId], 'manage');
        if (!(await hasMembership(client, wsId, targetId)))
          throw new NotNoteError('invalid_body', 'Target user must be a member of this workspace');
        if (targetId === callerId) requireManagerKept(level);
        const params = [wsId, pid, targetId, level];
        const upserted = await client.query<{ level: string }>(UPSERT_PAGE_GRANT_SQL, params);
        const row = upserted.rows[0];
        if (row === undefined) throw new Error('Grant upsert returned no row');
        return { pageId: pid, userId: targetId, level: parseGrantLevel(row.level) };
      });
    },
    async listPageGrants(userId, workspaceId, pageId): Promise<readonly PageGrantDto[]> {
      const callerId = requireUuid(userId, 'invalid_body', 'userId');
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const pid = requireUuid(pageId, 'invalid_page_id', 'Page ID');
      return withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, callerId)))
          throw new NotNoteError('forbidden', 'Forbidden');
        const existing = await client.query(PAGE_ID_SQL, [wsId, pid]);
        if (existing.rows.length === 0) throw new NotNoteError('page_not_found', 'Page not found');
        await requirePageLevel(client, [wsId, pid, callerId], 'manage');
        const listed = await client.query<PageGrantListRow>(LIST_PAGE_GRANTS_SQL, [wsId, pid]);
        const grants: PageGrantDto[] = [];
        for (const row of listed.rows) {
          if (
            typeof row.page_id !== 'string' ||
            typeof row.user_id !== 'string' ||
            typeof row.level !== 'string'
          ) {
            throw new Error('Unexpected grant row in database result');
          }
          grants.push({
            pageId: row.page_id.toLowerCase(),
            userId: row.user_id.toLowerCase(),
            level: parseGrantLevel(row.level),
          });
        }
        return grants;
      });
    },
    async deletePageGrant(userId, workspaceId, pageId, targetUserId): Promise<void> {
      const callerId = requireUuid(userId, 'invalid_body', 'userId');
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const pid = requireUuid(pageId, 'invalid_page_id', 'Page ID');
      const targetId = requireUuid(targetUserId, 'invalid_body', 'userId');
      await withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, callerId)))
          throw new NotNoteError('forbidden', 'Forbidden');
        // Grant changes run one at a time, so a revoked caller cannot write their grant back.
        await client.query(LOCK_WORKSPACE_SQL, [wsId]);
        const existing = await client.query(PAGE_ID_SQL, [wsId, pid]);
        if (existing.rows.length === 0) throw new NotNoteError('page_not_found', 'Page not found');
        await requirePageLevel(client, [wsId, pid, callerId], 'manage');
        await client.query(DELETE_PAGE_GRANT_SQL, [wsId, pid, targetId]);
        if (targetId !== callerId) return;
        // Without their own grant the caller has the level of the parent pages or of the database.
        const left = await chainGrantsInTx(client, wsId, pid, callerId);
        requireManagerKept(effectivePageAccess(left.grantsByPageId, left.pageIdChain, callerId));
      });
    },
    async putPageGroupGrant(
      userId,
      workspaceId,
      pageId,
      groupId,
      level,
    ): Promise<PageGroupGrantDto> {
      const callerId = requireUuid(userId, 'invalid_body', 'userId');
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const pid = requireUuid(pageId, 'invalid_page_id', 'Page ID');
      const gid = requireUuid(groupId, 'invalid_body', 'Group ID');
      if (!isAccessLevel(level))
        throw new NotNoteError('invalid_body', 'level must be none, read, comment, edit, manage');
      return withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, callerId)))
          throw new NotNoteError('forbidden', 'Forbidden');
        // Grant changes run one at a time, so a revoked caller cannot write their grant back.
        await client.query(LOCK_WORKSPACE_SQL, [wsId]);
        const existing = await client.query(PAGE_ID_SQL, [wsId, pid]);
        if (existing.rows.length === 0) throw new NotNoteError('page_not_found', 'Page not found');
        await requirePageLevel(client, [wsId, pid, callerId], 'manage');
        await requireGroupExists(client, wsId, gid);
        if (await callerInGroup(client, wsId, gid, callerId)) requireManagerKept(level);
        const upserted = await client.query<PageGroupGrantListRow>(UPSERT_PAGE_GROUP_GRANT_SQL, [
          wsId,
          pid,
          gid,
          level,
        ]);
        const row = upserted.rows[0];
        if (row === undefined) throw new Error('Grant upsert returned no row');
        if (typeof row.page_id !== 'string' || typeof row.group_id !== 'string') {
          throw new Error('Unexpected group grant row in database result');
        }
        return {
          pageId: row.page_id.toLowerCase(),
          groupId: row.group_id.toLowerCase(),
          level: parseGrantLevel(String(row.level)),
        };
      });
    },
    async listPageGroupGrants(userId, workspaceId, pageId): Promise<readonly PageGroupGrantDto[]> {
      const callerId = requireUuid(userId, 'invalid_body', 'userId');
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const pid = requireUuid(pageId, 'invalid_page_id', 'Page ID');
      return withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, callerId)))
          throw new NotNoteError('forbidden', 'Forbidden');
        const existing = await client.query(PAGE_ID_SQL, [wsId, pid]);
        if (existing.rows.length === 0) throw new NotNoteError('page_not_found', 'Page not found');
        await requirePageLevel(client, [wsId, pid, callerId], 'manage');
        const listed = await client.query<PageGroupGrantListRow>(LIST_PAGE_GROUP_GRANTS_SQL, [
          wsId,
          pid,
        ]);
        const grants: PageGroupGrantDto[] = [];
        for (const row of listed.rows) {
          if (
            typeof row.page_id !== 'string' ||
            typeof row.group_id !== 'string' ||
            typeof row.level !== 'string'
          ) {
            throw new Error('Unexpected group grant row in database result');
          }
          grants.push({
            pageId: row.page_id.toLowerCase(),
            groupId: row.group_id.toLowerCase(),
            level: parseGrantLevel(row.level),
          });
        }
        return grants;
      });
    },
    async deletePageGroupGrant(userId, workspaceId, pageId, groupId): Promise<void> {
      const callerId = requireUuid(userId, 'invalid_body', 'userId');
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const pid = requireUuid(pageId, 'invalid_page_id', 'Page ID');
      const gid = requireUuid(groupId, 'invalid_body', 'Group ID');
      await withWorkspaceTransaction(pool, wsId, async (client) => {
        if (!(await hasMembership(client, wsId, callerId)))
          throw new NotNoteError('forbidden', 'Forbidden');
        // Grant changes run one at a time, so a revoked caller cannot write their grant back.
        await client.query(LOCK_WORKSPACE_SQL, [wsId]);
        const existing = await client.query(PAGE_ID_SQL, [wsId, pid]);
        if (existing.rows.length === 0) throw new NotNoteError('page_not_found', 'Page not found');
        await requirePageLevel(client, [wsId, pid, callerId], 'manage');
        await requireGroupExists(client, wsId, gid);
        const member = await callerInGroup(client, wsId, gid, callerId);
        await client.query(DELETE_PAGE_GROUP_GRANT_SQL, [wsId, pid, gid]);
        if (!member) return;
        const left = await chainGrantsInTx(client, wsId, pid, callerId);
        requireManagerKept(effectivePageAccess(left.grantsByPageId, left.pageIdChain, callerId));
      });
    },
  };
  return store;
}
