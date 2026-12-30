import { randomUUID } from 'node:crypto';
import { withWorkspaceTransaction } from '@notnote/db-engine';
import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';
import { assertPageUpdateAccess, effectivePageAccess } from './page-grants.js';
import {
  fileNotFound,
  type FileTarget,
  type PageFileDto,
  type PageFilesStore,
} from './page-files.js';
import { chainGrantsInTx, hasMembership } from './postgres-page-access.js';

const FILE_COLUMNS_SQL = 'id, page_id, name, media_type, size, sha256, created_at';
export const INSERT_FILE_SQL =
  'INSERT INTO files (workspace_id, id, page_id, uploaded_by, name) VALUES ($1, $2, $3, $4, $5)';
export const FINISH_FILE_SQL = `UPDATE files SET state = 'ready', media_type = $4, size = $5, sha256 = $6, completed_at = now() WHERE workspace_id = $1 AND page_id = $2 AND id = $3 AND state = 'uploading' RETURNING ${FILE_COLUMNS_SQL}`;
export const FIND_FILE_SQL = `SELECT ${FILE_COLUMNS_SQL} FROM files WHERE workspace_id = $1 AND page_id = $2 AND id = $3 AND state = 'ready'`;
export const REMOVE_FILE_SQL =
  "DELETE FROM files WHERE workspace_id = $1 AND page_id = $2 AND id = $3 AND state = 'ready' RETURNING id";
export const DISCARD_FILE_SQL = 'DELETE FROM files WHERE workspace_id = $1 AND id = $2';

type FileRow = {
  id: string;
  page_id: string;
  name: string;
  media_type: string;
  /** `pg` returns a bigint as text. */
  size: string;
  sha256: string;
  created_at: Date | string;
};

function toDto(row: FileRow | undefined): PageFileDto {
  if (row === undefined) throw fileNotFound();
  return {
    id: row.id.toLowerCase(),
    pageId: row.page_id.toLowerCase(),
    name: row.name,
    type: row.media_type,
    size: Number(row.size),
    sha256: row.sha256,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function isMissingPage(error: unknown): boolean {
  return (
    error instanceof Error &&
    'constraint' in error &&
    (error.constraint === 'files_page_fk' || error.constraint === 'files_workspace_fk')
  );
}

export function createPostgresPageFilesStore({ pool }: { readonly pool: Pool }): PageFilesStore {
  /** Runs `run` if the caller may read or change the page. The rules are those of its content. */
  function onPage<T>(
    { workspaceId, pageId, userId }: FileTarget,
    action: 'append' | 'replay',
    run: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    return withWorkspaceTransaction(pool, workspaceId, async (client) => {
      if (!(await hasMembership(client, workspaceId, userId)))
        throw new NotNoteError('workspace_not_found', 'Workspace not found');
      const access = await chainGrantsInTx(client, workspaceId, pageId, userId);
      if (access.pageIdChain.length === 0)
        throw new NotNoteError('page_not_found', 'Page not found');
      const level = effectivePageAccess(access.grantsByPageId, access.pageIdChain, userId);
      assertPageUpdateAccess(level, action);
      return run(client);
    });
  }

  return {
    async begin(target, name) {
      const { workspaceId, pageId, userId } = target;
      const fileId = randomUUID();
      try {
        await onPage(target, 'append', (client) =>
          client.query(INSERT_FILE_SQL, [workspaceId, fileId, pageId, userId, name]),
        );
      } catch (error) {
        // The page was deleted for good after the check.
        if (isMissingPage(error)) throw new NotNoteError('page_not_found', 'Page not found');
        throw error;
      }
      return fileId;
    },

    finish(target, fileId, { type, size, sha256 }) {
      return onPage(target, 'append', async (client) => {
        const params = [target.workspaceId, target.pageId, fileId, type, size, sha256];
        const { rows } = await client.query<FileRow>(FINISH_FILE_SQL, params);
        return toDto(rows[0]);
      });
    },

    async discard({ workspaceId }, fileId) {
      await withWorkspaceTransaction(pool, workspaceId, (client) =>
        client.query(DISCARD_FILE_SQL, [workspaceId, fileId]),
      );
    },

    find(target, fileId) {
      return onPage(target, 'replay', async (client) => {
        const params = [target.workspaceId, target.pageId, fileId];
        return toDto((await client.query<FileRow>(FIND_FILE_SQL, params)).rows[0]);
      });
    },

    async remove(target, fileId) {
      await onPage(target, 'append', async (client) => {
        const params = [target.workspaceId, target.pageId, fileId];
        const { rows } = await client.query(REMOVE_FILE_SQL, params);
        if (rows.length === 0) throw fileNotFound();
      });
    },
  };
}
