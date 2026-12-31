import { withWorkspaceTransaction } from '@notnote/db-engine';
import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';
import { assertPageUpdateAccess, effectivePageAccess } from './page-grants.js';
import { MEMBERSHIP_SQL, PAGE_ID_SQL } from './postgres-store.js';
import { chainGrantsInTx, shouldEnforcePageGrants } from './postgres-store.js';
import {
  INSERT_UPDATE_BASE64_MESSAGE,
  MAX_PAGE_UPDATE_BYTES,
  MAX_PAGE_UPDATE_LIMIT,
  MAX_REPLAY_UPDATE_BYTES,
  assertPageUpdateIds,
  type AppendUpdateResult,
  type PageUpdateItem,
  type PageUpdatesStore,
  type ReplayUpdatesResult,
} from './page-updates.js';

export const INSERT_PAGE_UPDATE_SQL =
  'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3) RETURNING seq, created_at';
/**
 * Reads one row more than the limit only to learn whether it exists. The sizes come from the row
 * headers, so the database neither loads nor sends the content of rows outside the budget.
 */
export const SELECT_PAGE_UPDATES_SQL = `SELECT seq, update, created_at, has_next FROM (SELECT seq, update, created_at, row_number() OVER by_seq AS position, sum(octet_length(update)) OVER by_seq AS total_bytes, lead(seq) OVER by_seq IS NOT NULL AS has_next FROM (SELECT seq, update, created_at FROM doc_updates WHERE workspace_id = $1 AND page_id = $2 AND seq > $3::bigint ORDER BY seq ASC LIMIT $4::bigint + 1) AS candidates WINDOW by_seq AS (ORDER BY seq ASC ROWS UNBOUNDED PRECEDING)) AS measured WHERE position <= $4::bigint AND (position = 1 OR total_bytes <= ${MAX_REPLAY_UPDATE_BYTES}) ORDER BY seq ASC`;

export interface PostgresPageUpdatesStoreOptions {
  readonly pool: Pool;
  readonly enforcePageGrants?: boolean;
}

type InsertedRow = {
  seq: string | bigint;
  created_at: Date | string;
};

type ReplayRow = {
  seq: string | bigint;
  update: Buffer | Uint8Array;
  created_at: Date | string;
  has_next: boolean;
};

const AFTER_SEQ_PATTERN = /^[0-9]+$/;

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function toBuffer(value: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.from(value);
}

async function assertMemberAndPage(
  client: PoolClient,
  workspaceId: string,
  userId: string,
  pageId: string,
): Promise<void> {
  const membership = await client.query(MEMBERSHIP_SQL, [workspaceId, userId]);
  if (membership.rows.length === 0) {
    throw new NotNoteError('workspace_not_found', 'Workspace not found');
  }
  const page = await client.query(PAGE_ID_SQL, [workspaceId, pageId]);
  if (page.rows.length === 0) {
    throw new NotNoteError('page_not_found', 'Page not found');
  }
}

export function createPostgresPageUpdatesStore(
  options: PostgresPageUpdatesStoreOptions,
): PageUpdatesStore {
  const pool = options.pool;
  async function assertUpdatesAcl(
    c: PoolClient,
    ids: { workspaceId: string; pageId: string },
    uid: string,
    act: 'append' | 'replay',
  ) {
    const l = await chainGrantsInTx(c, ids.workspaceId, ids.pageId, uid);
    if (l.pageIdChain.length === 0) throw new NotNoteError('page_not_found', 'Page not found');
    assertPageUpdateAccess(effectivePageAccess(l.grantsByPageId, l.pageIdChain, uid), act);
  }

  return {
    async append(userId, workspaceId, pageId, update): Promise<AppendUpdateResult> {
      const ids = assertPageUpdateIds(workspaceId, pageId);
      if (!Buffer.isBuffer(update) || update.length < 1 || update.length > MAX_PAGE_UPDATE_BYTES) {
        throw new NotNoteError('invalid_body', INSERT_UPDATE_BASE64_MESSAGE);
      }
      return withWorkspaceTransaction(
        pool,
        ids.workspaceId,
        async (client): Promise<AppendUpdateResult> => {
          await assertMemberAndPage(client, ids.workspaceId, userId, ids.pageId);
          if (shouldEnforcePageGrants(client, options.enforcePageGrants))
            await assertUpdatesAcl(client, ids, userId, 'append');
          const inserted = await client.query<InsertedRow>(INSERT_PAGE_UPDATE_SQL, [
            ids.workspaceId,
            ids.pageId,
            update,
          ]);
          const row = inserted.rows[0];
          if (row === undefined) {
            throw new Error('Page update insert returned no row');
          }
          return { seq: String(row.seq), createdAt: toIso(row.created_at) };
        },
      );
    },

    async replay(userId, workspaceId, pageId, afterSeq, limit): Promise<ReplayUpdatesResult> {
      const ids = assertPageUpdateIds(workspaceId, pageId);
      if (!AFTER_SEQ_PATTERN.test(afterSeq)) {
        throw new NotNoteError('invalid_query', 'afterSeq must be a non-negative decimal integer');
      }
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_UPDATE_LIMIT) {
        throw new NotNoteError('invalid_query', 'limit must be an integer from 1 to 2000');
      }
      return withWorkspaceTransaction(
        pool,
        ids.workspaceId,
        async (client): Promise<ReplayUpdatesResult> => {
          await assertMemberAndPage(client, ids.workspaceId, userId, ids.pageId);
          if (shouldEnforcePageGrants(client, options.enforcePageGrants))
            await assertUpdatesAcl(client, ids, userId, 'replay');
          const selected = await client.query<ReplayRow>(SELECT_PAGE_UPDATES_SQL, [
            ids.workspaceId,
            ids.pageId,
            afterSeq,
            limit,
          ]);
          const items: PageUpdateItem[] = selected.rows.map((row) => ({
            seq: String(row.seq),
            update: toBuffer(row.update).toString('base64'),
            createdAt: toIso(row.created_at),
          }));
          const lastItem = items[items.length - 1];
          const nextAfterSeq = lastItem === undefined ? afterSeq : lastItem.seq;
          const lastRow = selected.rows[selected.rows.length - 1];
          if (lastRow === undefined) return { updates: items, nextAfterSeq };
          return { updates: items, nextAfterSeq, hasMore: lastRow.has_next };
        },
      );
    },

    async appendAll(userId, workspaceId, pageId, updates): Promise<void> {
      const ids = assertPageUpdateIds(workspaceId, pageId);
      for (const update of updates) {
        if (
          !Buffer.isBuffer(update) ||
          update.length < 1 ||
          update.length > MAX_PAGE_UPDATE_BYTES
        ) {
          throw new NotNoteError('invalid_body', INSERT_UPDATE_BASE64_MESSAGE);
        }
      }
      if (updates.length === 0) return;
      await withWorkspaceTransaction(pool, ids.workspaceId, async (client) => {
        await assertMemberAndPage(client, ids.workspaceId, userId, ids.pageId);
        if (shouldEnforcePageGrants(client, options.enforcePageGrants))
          await assertUpdatesAcl(client, ids, userId, 'append');
        // One row per INSERT for the statement trigger; one transaction per page for atomicity.
        for (const update of updates) {
          await client.query(INSERT_PAGE_UPDATE_SQL, [ids.workspaceId, ids.pageId, update]);
        }
      });
    },
  };
}
