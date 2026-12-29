import { randomUUID } from 'node:crypto';
import { withWorkspaceTransaction } from '@notnote/db-engine';
import { atLeast, chainLevelsWithDatabases, type AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';
import { validateAddMemberUserId, validateRenameWorkspaceName } from './database-rows.js';
import {
  canWriteUnderParent,
  effectivePageAccess,
  isAccessLevel,
  visiblePageIds,
} from './page-grants.js';
import {
  isUuid,
  isValidTitle,
  isValidWorkspaceField,
  sortByCreatedThenId,
  type AddWorkspaceMemberResult,
  type CreatePageInput,
  type CreateWorkspaceInput,
  type PageDto,
  type PageGrantDto,
  type PageKind,
  type UpdatePageInput,
  type WorkspaceDto,
  type WorkspaceMemberDto,
  type WorkspacePageStore,
} from './repository.js';
import { ancestorChain, collectSubtreeIds, wouldCreateCycle } from './tree.js';

export const MEMBERSHIP_SQL = 'SELECT 1 FROM memberships WHERE workspace_id = $1 AND user_id = $2';
export const WORKSPACE_BY_ID_SQL =
  'SELECT id, name, slug, created_at FROM workspaces WHERE id = $1';
export const LOCK_WORKSPACE_SQL = 'SELECT id FROM workspaces WHERE id = $1 FOR UPDATE';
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
export const RESTRICTED_MEMBER_SQL =
  "SELECT 1 FROM grants WHERE workspace_id = $1 AND user_id = $2 AND level <> 'manage' LIMIT 1";
export const ALL_PAGES_SQL =
  'SELECT id, title, parent_id, kind FROM pages WHERE workspace_id = $1 ORDER BY created_at ASC, id ASC';
export const PAGE_BREADCRUMBS_SQL =
  'SELECT p.id, p.title, p.parent_id, p.kind FROM page_ancestors a JOIN pages p ON p.workspace_id = a.workspace_id AND p.id = a.ancestor_id WHERE a.workspace_id = $1 AND a.page_id = $2 AND a.ancestor_id <> $2 ORDER BY a.depth DESC, p.id ASC';
export const PAGE_ID_SQL = 'SELECT id FROM pages WHERE workspace_id = $1 AND id = $2';
export const CHILD_PAGE_SQL =
  'SELECT id FROM pages WHERE workspace_id = $1 AND parent_id = $2 LIMIT 1';
export const INSERT_PAGE_SQL =
  "INSERT INTO pages (workspace_id, id, title, parent_id, kind) VALUES ($1, $2, $3, $4, 'page') RETURNING id, title, parent_id, kind";
export const UPDATE_PAGE_SQL =
  'UPDATE pages SET title = $3, parent_id = $4, updated_at = now() WHERE workspace_id = $1 AND id = $2 RETURNING id, title, parent_id, kind';
export const DELETE_PAGE_SQL = 'DELETE FROM pages WHERE workspace_id = $1 AND id = $2';
export const INSERT_ANCESTOR_SQL =
  'INSERT INTO page_ancestors (workspace_id, page_id, ancestor_id, depth) VALUES ($1, $2, $3, $4)';
export const DELETE_ANCESTORS_SQL =
  'DELETE FROM page_ancestors WHERE workspace_id = $1 AND page_id = $2';
export const PROVISION_USER_SQL =
  'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING';
export const ADMIN_WORKSPACES_FOR_USER_SQL =
  'SELECT w.id, w.name, w.slug FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = $1';
export const ADMIN_PAGE_WORKSPACE_SQL = 'SELECT workspace_id FROM pages WHERE id = $1';
// `database_level` is the caller's grant on the database of a row page; see chainLevelsWithDatabases.
export const CHAIN_GRANTS_CTE_SQL =
  'WITH RECURSIVE page_chain AS (SELECT id, parent_id, 0 AS depth FROM pages WHERE workspace_id = $1 AND id = $2 UNION ALL SELECT p.id, p.parent_id, pc.depth + 1 FROM pages p INNER JOIN page_chain pc ON p.id = pc.parent_id WHERE p.workspace_id = $1) SELECT pc.id AS page_id, pc.depth, g.level, dg.level AS database_level FROM page_chain pc LEFT JOIN grants g ON g.workspace_id = $1 AND g.page_id = pc.id AND g.user_id = $3 AND g.page_id IS NOT NULL LEFT JOIN rows r ON r.workspace_id = $1 AND r.page_id = pc.id LEFT JOIN data_sources ds ON ds.workspace_id = $1 AND ds.id = r.data_source_id LEFT JOIN grants dg ON dg.workspace_id = $1 AND dg.database_id = ds.database_id AND dg.user_id = $3 ORDER BY pc.depth ASC';
export const WORKSPACE_USER_GRANTS_SQL =
  'SELECT page_id, level FROM grants WHERE workspace_id = $1 AND user_id = $2 AND page_id IS NOT NULL UNION ALL SELECT r.page_id, dg.level FROM grants dg JOIN data_sources ds ON ds.workspace_id = $1 AND ds.database_id = dg.database_id JOIN rows r ON r.workspace_id = $1 AND r.data_source_id = ds.id WHERE dg.workspace_id = $1 AND dg.user_id = $2 AND NOT EXISTS (SELECT 1 FROM grants g WHERE g.workspace_id = $1 AND g.page_id = r.page_id AND g.user_id = $2)';
export const UPSERT_PAGE_GRANT_SQL =
  'INSERT INTO grants (workspace_id, page_id, user_id, level) VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, page_id, user_id) WHERE page_id IS NOT NULL AND user_id IS NOT NULL DO UPDATE SET level = EXCLUDED.level, updated_at = now() RETURNING level';
export const LIST_PAGE_GRANTS_SQL =
  'SELECT page_id, user_id, level FROM grants WHERE workspace_id = $1 AND page_id = $2 AND user_id IS NOT NULL ORDER BY user_id ASC';
export const DELETE_PAGE_GRANT_SQL =
  'DELETE FROM grants WHERE workspace_id = $1 AND page_id = $2 AND user_id = $3';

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

type PageRow = {
  id: string;
  title: string;
  parent_id: string | null;
  kind: string;
};

type AdminWorkspaceRow = {
  id: string;
  name: string;
  slug: string;
};

type PageWorkspaceRow = {
  workspace_id: string;
};

type ChainGrantRow = {
  page_id: string;
  depth: number | string;
  level: string | null;
  database_level?: string | null;
};
type UserGrantRow = { page_id: string; level: string };
type PageGrantListRow = { page_id: unknown; user_id: unknown; level: unknown };
function parseGrantLevel(value: string): AccessLevel {
  if (!isAccessLevel(value)) throw new Error('Unexpected grant level in database row');
  return value;
}
function chainFromCteRows(rows: readonly ChainGrantRow[], userId: string) {
  const sorted = [...rows].sort((a, b) => Number(a.depth) - Number(b.depth));
  const pageIdChain = sorted.map((row) => String(row.page_id).toLowerCase());
  const levels = chainLevelsWithDatabases(
    sorted.map(({ level, database_level: database }) => ({
      ...(level === null ? {} : { own: parseGrantLevel(level) }),
      ...(database === null || database === undefined
        ? {}
        : { database: parseGrantLevel(database) }),
    })),
    'manage',
  );
  const byPage = new Map<string, Map<string, AccessLevel>>();
  for (const [index, pageId] of pageIdChain.entries()) {
    const level = levels[index];
    if (level !== undefined) byPage.set(pageId, new Map([[userId, level]]));
  }
  return { pageIdChain, grantsByPageId: byPage };
}
function isPgCode(error: unknown, code: string): boolean {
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

function toWorkspaceDto(row: WorkspaceRow): WorkspaceDto {
  return {
    id: String(row.id).toLowerCase(),
    name: row.name,
    slug: row.slug,
    createdAt: toIsoString(row.created_at),
  };
}

function toPageDto(row: PageRow): PageDto {
  let kind: PageKind;
  if (row.kind === 'page' || row.kind === 'database_row') {
    kind = row.kind;
  } else {
    throw new Error('Unexpected page kind in database row');
  }
  return {
    id: String(row.id).toLowerCase(),
    title: row.title,
    parentId: row.parent_id === null ? null : String(row.parent_id).toLowerCase(),
    kind,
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

function parentMapOf(rows: readonly PageRow[]): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const row of rows) {
    map.set(
      String(row.id).toLowerCase(),
      row.parent_id === null ? null : row.parent_id.toLowerCase(),
    );
  }
  return map;
}

async function hasMembership(
  client: PoolClient,
  workspaceId: string,
  userId: string,
): Promise<boolean> {
  const result = await client.query(MEMBERSHIP_SQL, [workspaceId, userId]);
  return result.rows.length > 0;
}

export function shouldEnforcePageGrants(client: PoolClient, explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  const c: unknown = client;
  if (typeof c !== 'object' || c === null || !('connection' in c)) return false;
  const conn = c.connection;
  if (typeof conn !== 'object' || conn === null || !('stream' in conn)) return false;
  const s = conn.stream;
  return typeof s === 'object' && s !== null && 'write' in s && typeof s.write === 'function';
}
function visibleRows(rows: readonly PageRow[], gs: readonly UserGrantRow[], u: string): PageRow[] {
  if (gs.length === 0) return [...rows];
  const bp = new Map<string, Map<string, AccessLevel>>();
  for (const g of gs) bp.set(g.page_id.toLowerCase(), new Map([[u, parseGrantLevel(g.level)]]));
  const visible = visiblePageIds(bp, parentMapOf(rows), u);
  return rows.filter((r) => visible.has(r.id.toLowerCase()));
}
export async function chainGrantsInTx(client: PoolClient, ws: string, pid: string, uid: string) {
  const r = await client.query<ChainGrantRow>(CHAIN_GRANTS_CTE_SQL, [ws, pid, uid]);
  return chainFromCteRows(r.rows, uid);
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

  async function assertMin(c: PoolClient, ws: string, pid: string, uid: string, min: AccessLevel) {
    const l = await chainGrantsInTx(c, ws, pid, uid);
    if (!atLeast(effectivePageAccess(l.grantsByPageId, l.pageIdChain, uid), min))
      throw new NotNoteError('forbidden', 'Forbidden');
  }
  async function assertParent(client: PoolClient, ws: string, pid: string, uid: string) {
    const l = await chainGrantsInTx(client, ws, pid, uid);
    if (!canWriteUnderParent(l.grantsByPageId, l.pageIdChain, uid))
      throw new NotNoteError('forbidden', 'Forbidden');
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

  return {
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
      if (!isValidWorkspaceField(input?.name) || !isValidWorkspaceField(input?.slug)) {
        throw new NotNoteError('invalid_body', 'Workspace name and slug must be non-blank strings');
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

    async listPages(userId: string, workspaceId: string): Promise<readonly PageDto[]> {
      const normalizedWorkspaceId = requireUuid(
        workspaceId,
        'invalid_workspace_id',
        'Workspace ID',
      );
      const wsId = normalizedWorkspaceId;
      const pages = await withWorkspaceTransaction(pool, normalizedWorkspaceId, async (client) => {
        if (!(await hasMembership(client, normalizedWorkspaceId, userId))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        const result = await client.query<PageRow>(ALL_PAGES_SQL, [normalizedWorkspaceId]);
        let rows = result.rows;
        if (shouldEnforcePageGrants(client, options.enforcePageGrants)) {
          const g = await client.query<UserGrantRow>(WORKSPACE_USER_GRANTS_SQL, [wsId, userId]);
          rows = visibleRows(rows, g.rows, userId);
        }
        return rows.map(toPageDto);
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
        const all = await client.query<PageRow>(ALL_PAGES_SQL, [wsId]);
        let rows = all.rows;
        if (shouldEnforcePageGrants(client, options.enforcePageGrants)) {
          const g = await client.query<UserGrantRow>(WORKSPACE_USER_GRANTS_SQL, [wsId, uid]);
          rows = visibleRows(all.rows, g.rows, uid);
        }
        if (!rows.some((row) => String(row.id).toLowerCase() === pid)) {
          throw new NotNoteError('page_not_found', 'Page not found');
        }
        const visibleIds = new Set(rows.map((row) => String(row.id).toLowerCase()));
        const ancestors = await client.query<PageRow>(PAGE_BREADCRUMBS_SQL, [wsId, pid]);
        return ancestors.rows
          .filter((row) => {
            const id = String(row.id).toLowerCase();
            return id !== pid && visibleIds.has(id);
          })
          .map(toPageDto);
      });
    },
    async searchPages(
      userId: string,
      workspaceId: string,
      query: string,
    ): Promise<readonly PageDto[]> {
      const normalizedWorkspaceId = requireUuid(
        workspaceId,
        'invalid_workspace_id',
        'Workspace ID',
      );
      const wsId = normalizedWorkspaceId;
      const needle = query.trim().toLowerCase();
      return withWorkspaceTransaction(pool, normalizedWorkspaceId, async (client) => {
        if (!(await hasMembership(client, normalizedWorkspaceId, userId))) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        const result = await client.query<PageRow>(ALL_PAGES_SQL, [normalizedWorkspaceId]);
        let rows = result.rows;
        if (shouldEnforcePageGrants(client, options.enforcePageGrants)) {
          const g = await client.query<UserGrantRow>(WORKSPACE_USER_GRANTS_SQL, [wsId, userId]);
          rows = visibleRows(rows, g.rows, userId);
        }
        return rows
          .map(toPageDto)
          .filter((page) => page.kind === 'page' && page.title.toLowerCase().includes(needle))
          .slice(0, 50);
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
        throw new NotNoteError('invalid_body', 'title must be a string without NUL characters');
      }
      const parentId = normalizeParentId(input.parentId);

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

    async updatePage(userId: string, pageId: string, patch: UpdatePageInput): Promise<PageDto> {
      const normalizedPageId = requireUuid(pageId, 'invalid_page_id', 'Page ID');
      const hasTitle = patch?.title !== undefined;
      const hasParent = patch?.parentId !== undefined;
      if (!hasTitle && !hasParent) {
        throw new NotNoteError('invalid_body', 'At least one of title or parentId is required');
      }
      if (hasTitle && !isValidTitle(patch.title)) {
        throw new NotNoteError('invalid_body', 'title must be a string without NUL characters');
      }
      const patchParent = hasParent ? normalizeParentId(patch.parentId) : null;

      try {
        const candidates = await findPageWorkspaceCandidates(normalizedPageId);
        for (const workspaceId of candidates) {
          const outcome = await withWorkspaceTransaction(
            pool,
            workspaceId,
            async (client): Promise<{ found: false } | { found: true; value: PageDto }> => {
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

              const nextTitle = hasTitle ? patch.title : current.title;
              if (!isValidTitle(nextTitle)) {
                throw new NotNoteError(
                  'invalid_body',
                  'title must be a string without NUL characters',
                );
              }
              const currentParent =
                current.parent_id === null ? null : current.parent_id.toLowerCase();
              const nextParent = hasParent ? patchParent : currentParent;
              const beforeMap = parentMapOf(rows);
              const acl = shouldEnforcePageGrants(client, options.enforcePageGrants);
              // A move replaces the parent chain and with it the access of every member.
              const required = nextParent === currentParent ? 'edit' : 'manage';
              if (acl) await assertMin(client, workspaceId, normalizedPageId, userId, required);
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

              if (nextParent !== currentParent) {
                const affected = collectSubtreeIds(beforeMap, normalizedPageId);
                for (const affectedId of affected) {
                  await client.query(DELETE_ANCESTORS_SQL, [workspaceId, affectedId]);
                }
                const updated = await client.query<PageRow>(UPDATE_PAGE_SQL, [
                  workspaceId,
                  normalizedPageId,
                  nextTitle,
                  nextParent,
                ]);
                for (const affectedId of affected) {
                  await insertAncestorsFor(client, workspaceId, affectedId, afterMap);
                }
                const row = updated.rows[0];
                if (row === undefined) {
                  throw new Error('Page update returned no row');
                }
                return { found: true, value: toPageDto(row) };
              }

              const updated = await client.query<PageRow>(UPDATE_PAGE_SQL, [
                workspaceId,
                normalizedPageId,
                nextTitle,
                nextParent,
              ]);
              const row = updated.rows[0];
              if (row === undefined) {
                throw new Error('Page update returned no row');
              }
              return { found: true, value: toPageDto(row) };
            },
          );
          if (outcome.found) {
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
              if (shouldEnforcePageGrants(client, options.enforcePageGrants))
                await assertMin(client, workspaceId, normalizedPageId, userId, 'manage');
              const children = await client.query(CHILD_PAGE_SQL, [workspaceId, normalizedPageId]);
              if (children.rows.length > 0) {
                throw new NotNoteError('page_has_children', 'Page has child pages');
              }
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
        const existing = await client.query(PAGE_ID_SQL, [wsId, pid]);
        if (existing.rows.length === 0) throw new NotNoteError('page_not_found', 'Page not found');
        await assertMin(client, wsId, pid, callerId, 'manage');
        if (!(await hasMembership(client, wsId, targetId)))
          throw new NotNoteError('invalid_body', 'Target user must be a member of this workspace');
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
        await assertMin(client, wsId, pid, callerId, 'manage');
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
        const existing = await client.query(PAGE_ID_SQL, [wsId, pid]);
        if (existing.rows.length === 0) throw new NotNoteError('page_not_found', 'Page not found');
        await assertMin(client, wsId, pid, callerId, 'manage');
        await client.query(DELETE_PAGE_GRANT_SQL, [wsId, pid, targetId]);
      });
    },
  };
}
