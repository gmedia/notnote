import { createHash, randomUUID } from 'node:crypto';
import { withWorkspaceTransaction } from '@notnote/db-engine';
import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';
import { assertPageUpdateAccess, effectivePageAccess } from './page-grants.js';
import {
  LOCK_WORKSPACE_SQL,
  MEMBERSHIP_SQL,
  PAGE_ID_SQL,
  chainGrantsInTx,
  shouldEnforcePageGrants,
} from './postgres-store.js';
import {
  assertPageVersionId,
  assertPageVersionIds,
  assertPageVersionLimit,
  assertPageVersionSnapshotBuffer,
  type PageVersionDto,
  type PageVersionList,
  type PageVersionSnapshotDto,
  type PageVersionsStore,
} from './page-versions.js';

export const SELECT_PAGE_VERSIONS_SQL =
  'SELECT id, version, created_by, created_at, octet_length(snapshot) AS byte_size FROM page_versions WHERE workspace_id = $1 AND page_id = $2 ORDER BY version DESC, id ASC LIMIT $3::bigint + 1';
export const SELECT_PAGE_VERSION_SQL =
  'SELECT id, version, created_by, created_at, octet_length(snapshot) AS byte_size, snapshot FROM page_versions WHERE workspace_id = $1 AND page_id = $2 AND id = $3';
export const SELECT_LATEST_PAGE_VERSION_SQL =
  'SELECT id, version, created_by, created_at, octet_length(snapshot) AS byte_size, sha256 FROM page_versions WHERE workspace_id = $1 AND page_id = $2 ORDER BY version DESC LIMIT 1';
export const INSERT_PAGE_VERSION_SQL =
  'INSERT INTO page_versions (workspace_id, page_id, id, version, snapshot, sha256, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, version, created_by, created_at, octet_length(snapshot) AS byte_size';

export interface PostgresPageVersionsStoreOptions {
  readonly pool: Pool;
  readonly enforcePageGrants?: boolean;
}

type VersionRow = {
  id: string;
  version: string | bigint;
  created_by: string | null;
  created_at: Date | string;
  byte_size: number | string;
};

type SnapshotRow = VersionRow & {
  snapshot: Buffer | Uint8Array;
};

type LatestRow = VersionRow & {
  sha256: string;
};

const VERSION_PATTERN = /^[0-9]+$/;

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function toBuffer(value: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(value) ? value : Buffer.from(value);
}

function toVersion(value: string | bigint): string {
  const text = String(value);
  if (!VERSION_PATTERN.test(text)) {
    throw new Error('Unexpected page version number in database row');
  }
  return text;
}

function toVersionDto(row: VersionRow): PageVersionDto {
  if (typeof row.id !== 'string') {
    throw new Error('Unexpected page version id in database row');
  }
  if (row.created_by !== null && typeof row.created_by !== 'string') {
    throw new Error('Unexpected page version creator in database row');
  }
  if (typeof row.byte_size !== 'number' && typeof row.byte_size !== 'string') {
    throw new Error('Unexpected page version byte size in database row');
  }
  const byteSize = Number(row.byte_size);
  if (!Number.isInteger(byteSize) || byteSize < 0) {
    throw new Error('Unexpected page version byte size in database row');
  }
  return {
    id: row.id.toLowerCase(),
    version: toVersion(row.version),
    createdAt: toIso(row.created_at),
    createdBy: row.created_by === null ? null : row.created_by.toLowerCase(),
    byteSize,
  };
}

function toSnapshotDto(row: SnapshotRow): PageVersionSnapshotDto {
  return { ...toVersionDto(row), snapshot: toBuffer(row.snapshot).toString('base64') };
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

export function createPostgresPageVersionsStore(
  options: PostgresPageVersionsStoreOptions,
): PageVersionsStore {
  const pool = options.pool;
  async function assertVersionsAcl(
    client: PoolClient,
    ids: { workspaceId: string; pageId: string },
    userId: string,
    action: 'append' | 'replay',
  ): Promise<void> {
    const access = await chainGrantsInTx(client, ids.workspaceId, ids.pageId, userId);
    if (access.pageIdChain.length === 0) {
      throw new NotNoteError('page_not_found', 'Page not found');
    }
    assertPageUpdateAccess(
      effectivePageAccess(access.grantsByPageId, access.pageIdChain, userId),
      action,
    );
  }

  return {
    async list(userId, workspaceId, pageId, limit): Promise<PageVersionList> {
      const ids = assertPageVersionIds(workspaceId, pageId);
      assertPageVersionLimit(limit);
      return withWorkspaceTransaction(
        pool,
        ids.workspaceId,
        async (client): Promise<PageVersionList> => {
          await assertMemberAndPage(client, ids.workspaceId, userId, ids.pageId);
          if (shouldEnforcePageGrants(client, options.enforcePageGrants)) {
            await assertVersionsAcl(client, ids, userId, 'replay');
          }
          const selected = await client.query<VersionRow>(SELECT_PAGE_VERSIONS_SQL, [
            ids.workspaceId,
            ids.pageId,
            limit,
          ]);
          return {
            versions: selected.rows.slice(0, limit).map(toVersionDto),
            hasMore: selected.rows.length > limit,
          };
        },
      );
    },

    async get(userId, workspaceId, pageId, versionId): Promise<PageVersionSnapshotDto> {
      const ids = assertPageVersionIds(workspaceId, pageId);
      const normalizedVersionId = assertPageVersionId(versionId);
      return withWorkspaceTransaction(
        pool,
        ids.workspaceId,
        async (client): Promise<PageVersionSnapshotDto> => {
          await assertMemberAndPage(client, ids.workspaceId, userId, ids.pageId);
          if (shouldEnforcePageGrants(client, options.enforcePageGrants)) {
            await assertVersionsAcl(client, ids, userId, 'replay');
          }
          const selected = await client.query<SnapshotRow>(SELECT_PAGE_VERSION_SQL, [
            ids.workspaceId,
            ids.pageId,
            normalizedVersionId,
          ]);
          const row = selected.rows[0];
          if (row === undefined) {
            throw new NotNoteError('page_version_not_found', 'Page version not found');
          }
          return toSnapshotDto(row);
        },
      );
    },

    async create(userId, workspaceId, pageId, snapshot) {
      const ids = assertPageVersionIds(workspaceId, pageId);
      assertPageVersionSnapshotBuffer(snapshot);
      const sha256 = createHash('sha256').update(snapshot).digest('hex');
      return withWorkspaceTransaction(pool, ids.workspaceId, async (client) => {
        await assertMemberAndPage(client, ids.workspaceId, userId, ids.pageId);
        if (shouldEnforcePageGrants(client, options.enforcePageGrants)) {
          await assertVersionsAcl(client, ids, userId, 'append');
        }
        await client.query(LOCK_WORKSPACE_SQL, [ids.workspaceId]);
        const latest = await client.query<LatestRow>(SELECT_LATEST_PAGE_VERSION_SQL, [
          ids.workspaceId,
          ids.pageId,
        ]);
        const latestRow = latest.rows[0];
        if (latestRow !== undefined) {
          if (typeof latestRow.sha256 !== 'string') {
            throw new Error('Unexpected page version sha256 in database row');
          }
          if (latestRow.sha256 === sha256) {
            return { version: toVersionDto(latestRow), created: false };
          }
        }
        const nextVersion =
          latestRow === undefined ? 1n : BigInt(toVersion(latestRow.version)) + 1n;
        const inserted = await client.query<VersionRow>(INSERT_PAGE_VERSION_SQL, [
          ids.workspaceId,
          ids.pageId,
          randomUUID(),
          nextVersion.toString(),
          snapshot,
          sha256,
          userId,
        ]);
        const row = inserted.rows[0];
        if (row === undefined) {
          throw new Error('Page version insert returned no row');
        }
        return { version: toVersionDto(row), created: true };
      });
    },
  };
}
