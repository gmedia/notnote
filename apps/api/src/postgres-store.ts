import { randomUUID } from 'node:crypto';
import { withWorkspaceTransaction } from '@notnote/db-engine';
import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';
import {
  isUuid,
  isValidTitle,
  isValidWorkspaceField,
  sortByCreatedThenId,
  type CreatePageInput,
  type CreateWorkspaceInput,
  type PageDto,
  type PageKind,
  type UpdatePageInput,
  type WorkspaceDto,
  type WorkspacePageStore,
} from './repository.js';
import { ancestorChain, collectSubtreeIds, wouldCreateCycle } from './tree.js';

export const MEMBERSHIP_SQL = 'SELECT 1 FROM memberships WHERE workspace_id = $1 AND user_id = $2';
export const WORKSPACE_BY_ID_SQL =
  'SELECT id, name, slug, created_at FROM workspaces WHERE id = $1';
export const LOCK_WORKSPACE_SQL = 'SELECT id FROM workspaces WHERE id = $1 FOR UPDATE';
export const INSERT_WORKSPACE_SQL =
  'INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3) RETURNING id, name, slug, created_at';
export const INSERT_MEMBERSHIP_SQL =
  'INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)';
export const ALL_PAGES_SQL =
  'SELECT id, title, parent_id, kind FROM pages WHERE workspace_id = $1 ORDER BY created_at ASC, id ASC';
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
export const DIRECTORY_WORKSPACES_FOR_USER_SQL =
  'SELECT workspace_id FROM api_membership_directory WHERE user_id = $1 ORDER BY workspace_id ASC';
export const DIRECTORY_WORKSPACES_FOR_PAGE_SQL =
  'SELECT workspace_id FROM api_page_directory WHERE page_id = $1 ORDER BY workspace_id ASC';
export const DIRECTORY_LOOKUP_CONTEXT_ID = '00000000-0000-0000-0000-000000000000';

export interface PostgresStoreOptions {
  readonly pool: Pool;
  readonly workspaceIds?: readonly string[];
  readonly createId?: () => string;
}

type WorkspaceRow = {
  id: string;
  name: string;
  slug: string;
  created_at: Date | string;
};

type PageRow = {
  id: string;
  title: string;
  parent_id: string | null;
  kind: string;
};

type WorkspaceDirectoryRow = {
  workspace_id: string;
};

function isPgCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function toWorkspaceDto(row: WorkspaceRow): WorkspaceDto {
  const createdAt =
    row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at));
  return {
    id: String(row.id).toLowerCase(),
    name: row.name,
    slug: row.slug,
    createdAt: createdAt.toISOString(),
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

export function createPostgresWorkspacePageStore(
  options: PostgresStoreOptions,
): WorkspacePageStore {
  const pool = options.pool;
  const createId = options.createId ?? randomUUID;
  const candidateWorkspaceIds = new Set<string>();
  const pageWorkspaceHints = new Map<string, string>();

  for (const id of options.workspaceIds ?? []) {
    candidateWorkspaceIds.add(requireUuid(id, 'invalid_workspace_id', 'Workspace ID'));
  }

  function orderedCandidates(pageId?: string): string[] {
    const sorted = [...candidateWorkspaceIds].sort();
    if (pageId === undefined) {
      return sorted;
    }
    const hint = pageWorkspaceHints.get(pageId);
    if (hint === undefined) {
      return sorted;
    }
    return [hint, ...sorted.filter((id) => id !== hint)];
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

  async function lookupDirectory(sql: string, parameter: string): Promise<readonly string[]> {
    return withWorkspaceTransaction(pool, DIRECTORY_LOOKUP_CONTEXT_ID, async (client) => {
      const result = await client.query<WorkspaceDirectoryRow>(sql, [parameter]);
      return result.rows.map((row) => String(row.workspace_id).toLowerCase());
    });
  }

  return {
    async listWorkspaces(userId: string): Promise<readonly WorkspaceDto[]> {
      const fromDirectory = await lookupDirectory(
        DIRECTORY_WORKSPACES_FOR_USER_SQL,
        userId.toLowerCase(),
      );
      const candidates = [...new Set([...fromDirectory, ...orderedCandidates()])].sort();
      const workspaces: WorkspaceDto[] = [];
      for (const workspaceId of candidates) {
        const found = await withWorkspaceTransaction(pool, workspaceId, async (client) => {
          if (!(await hasMembership(client, workspaceId, userId))) {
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

      candidateWorkspaceIds.add(newId);
      return created;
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
        const result = await client.query<PageRow>(ALL_PAGES_SQL, [normalizedWorkspaceId]);
        return result.rows.map(toPageDto);
      });

      candidateWorkspaceIds.add(normalizedWorkspaceId);
      for (const page of pages) {
        pageWorkspaceHints.set(page.id, normalizedWorkspaceId);
      }
      return pages;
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

      candidateWorkspaceIds.add(normalizedWorkspaceId);
      pageWorkspaceHints.set(created.id, normalizedWorkspaceId);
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
        const fromDirectory = await lookupDirectory(
          DIRECTORY_WORKSPACES_FOR_PAGE_SQL,
          normalizedPageId,
        );
        const hint = pageWorkspaceHints.get(normalizedPageId);
        const candidates = [
          ...new Set([
            ...(hint === undefined ? [] : [hint]),
            ...fromDirectory,
            ...orderedCandidates(),
          ]),
        ];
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
              if (nextParent !== null && !beforeMap.has(nextParent)) {
                throw new NotNoteError(
                  'invalid_parent',
                  'Parent page does not belong to this workspace',
                );
              }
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
            pageWorkspaceHints.set(normalizedPageId, workspaceId);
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
      const fromDirectory = await lookupDirectory(
        DIRECTORY_WORKSPACES_FOR_PAGE_SQL,
        normalizedPageId,
      );
      const hint = pageWorkspaceHints.get(normalizedPageId);
      const candidates = [
        ...new Set([
          ...(hint === undefined ? [] : [hint]),
          ...fromDirectory,
          ...orderedCandidates(),
        ]),
      ];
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
              const children = await client.query(CHILD_PAGE_SQL, [workspaceId, normalizedPageId]);
              if (children.rows.length > 0) {
                throw new NotNoteError('page_has_children', 'Page has child pages');
              }
              await client.query(DELETE_PAGE_SQL, [workspaceId, normalizedPageId]);
              return { found: true, value: undefined };
            },
          );
          if (outcome.found) {
            pageWorkspaceHints.delete(normalizedPageId);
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
  };
}
