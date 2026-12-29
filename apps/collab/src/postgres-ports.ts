import { livePageSql, withWorkspaceTransaction } from '@notnote/db-engine';
import {
  ACCESS_LEVELS,
  atLeast,
  chainLevelsWithDatabases,
  resolveChainAccess,
} from '@notnote/permissions';
import type { AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import type { JoinInfo } from './subject.js';

export type AuthorizePort = (info: JoinInfo) => Promise<void>;
export type PersistUpdatePort = (
  workspaceId: string,
  pageId: string,
  update: Uint8Array,
) => Promise<void>;
export type LoadPageUpdatesPort = (
  workspaceId: string,
  pageId: string,
) => Promise<readonly Uint8Array[]>;

export const MEMBERSHIP_SQL = 'SELECT 1 FROM memberships WHERE workspace_id = $1 AND user_id = $2';
export const PAGE_SQL = `SELECT id FROM pages WHERE workspace_id = $1 AND id = $2 AND ${livePageSql('pages')}`;
// A page in the trash has the level `none`, whatever grants it has.
// `database_level` is the caller's grant on the database of a row page; see chainLevelsWithDatabases.
export const CHAIN_GRANTS_CTE_SQL = `WITH RECURSIVE page_chain AS (SELECT id, parent_id, trash_root_id, 0 AS depth FROM pages WHERE workspace_id = $1 AND id = $2 UNION ALL SELECT p.id, p.parent_id, p.trash_root_id, pc.depth + 1 FROM pages p INNER JOIN page_chain pc ON p.id = pc.parent_id WHERE p.workspace_id = $1) SELECT pc.id AS page_id, pc.depth, CASE WHEN ${livePageSql('pc')} THEN g.level ELSE 'none' END AS level, dg.level AS database_level FROM page_chain pc LEFT JOIN grants g ON g.workspace_id = $1 AND g.page_id = pc.id AND g.user_id = $3 AND g.page_id IS NOT NULL LEFT JOIN rows r ON r.workspace_id = $1 AND r.page_id = pc.id LEFT JOIN data_sources ds ON ds.workspace_id = $1 AND ds.id = r.data_source_id LEFT JOIN grants dg ON dg.workspace_id = $1 AND dg.database_id = ds.database_id AND dg.user_id = $3 ORDER BY pc.depth ASC`;
export const INSERT_DOC_UPDATE_SQL =
  'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3)';
export const SELECT_DOC_UPDATES_SQL =
  'SELECT seq, update FROM doc_updates WHERE workspace_id = $1 AND page_id = $2 AND seq > $3::bigint ORDER BY seq ASC LIMIT 1000';

const PAGE_BATCH_SIZE = 1000;

interface ChainGrantRow {
  readonly page_id: string;
  readonly depth: number | string;
  readonly level: string | null;
  readonly database_level?: string | null;
}

interface DocUpdateRow {
  readonly seq: string | number | bigint;
  readonly update: Uint8Array;
}

function parseGrantLevel(value: string): AccessLevel {
  const level = ACCESS_LEVELS.find((known) => known === value);
  if (level === undefined) throw new Error('Unexpected grant level in database row');
  return level;
}

export function createPostgresAuthorize(pool: Pool): AuthorizePort {
  return async (info) => {
    await withWorkspaceTransaction(pool, info.workspaceId, async (client) => {
      const membership = await client.query(MEMBERSHIP_SQL, [info.workspaceId, info.userId]);
      if (membership.rows.length === 0) {
        throw new NotNoteError('forbidden', 'Workspace membership required');
      }
      const page = await client.query(PAGE_SQL, [info.workspaceId, info.pageId]);
      if (page.rows.length === 0) {
        throw new NotNoteError('forbidden', 'Page not found');
      }
      const chainResult = await client.query<ChainGrantRow>(CHAIN_GRANTS_CTE_SQL, [
        info.workspaceId,
        info.pageId,
        info.userId,
      ]);
      const rows = [...chainResult.rows].sort((a, b) => Number(a.depth) - Number(b.depth));
      const levels = chainLevelsWithDatabases(
        rows.map(({ level: own, database_level: database }) => ({
          ...(own === null ? {} : { own: parseGrantLevel(own) }),
          ...(database === null || database === undefined
            ? {}
            : { database: parseGrantLevel(database) }),
        })),
        'manage',
      );
      const level = resolveChainAccess(levels, 'manage');
      if (rows.length === 0 || !atLeast(level, 'edit')) {
        throw new NotNoteError('forbidden', 'Edit access required');
      }
    });
  };
}

export function createPostgresPersistUpdate(pool: Pool): PersistUpdatePort {
  return async (workspaceId, pageId, update) => {
    await withWorkspaceTransaction(pool, workspaceId, async (client) => {
      await client.query(INSERT_DOC_UPDATE_SQL, [workspaceId, pageId, Buffer.from(update)]);
    });
  };
}

export function createPostgresLoadPageUpdates(pool: Pool): LoadPageUpdatesPort {
  return async (workspaceId, pageId) => {
    return withWorkspaceTransaction(pool, workspaceId, async (client) => {
      const updates: Uint8Array[] = [];
      let afterSeq = '0';
      for (;;) {
        const result = await client.query<DocUpdateRow>(SELECT_DOC_UPDATES_SQL, [
          workspaceId,
          pageId,
          afterSeq,
        ]);
        for (const row of result.rows) {
          updates.push(Uint8Array.from(row.update));
        }
        if (result.rows.length < PAGE_BATCH_SIZE) {
          break;
        }
        const last = result.rows[result.rows.length - 1];
        if (last === undefined) {
          break;
        }
        afterSeq = String(last.seq);
      }
      return updates;
    });
  };
}
