import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import { withWorkspaceTransaction } from './tenant-transaction.js';
import { normalizeBigintParam } from './snapshot-log.js';

export interface ListedSnapshotPointer {
  readonly pageId: string;
  readonly objectKey: string;
  readonly version: string;
  readonly sha256: string;
}

export interface DeleteSnapshotPointerResult {
  readonly deleted: boolean;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_LIST_LIMIT = 100;
const MIN_LIST_LIMIT = 1;
const MAX_LIST_LIMIT = 500;

const LIST_SNAPSHOT_POINTERS_SQL =
  'SELECT page_id::text AS page_id, object_key, version::text AS version, sha256 FROM page_snapshots WHERE workspace_id = $1 ORDER BY page_snapshots.version DESC, page_snapshots.page_id ASC LIMIT $2';
const DELETE_SNAPSHOT_POINTER_SQL =
  'DELETE FROM page_snapshots WHERE workspace_id = $1 AND page_id = $2 AND version = $3::bigint RETURNING page_id';

function invalidBody(message: string): NotNoteError {
  return new NotNoteError('invalid_body', message);
}

function requireUuidLower(value: unknown, label: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw invalidBody(`${label} must be a valid UUID`);
  }
  return value.toLowerCase();
}

function requireTextField(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Expected string field ${field} from database`);
  }
  return value;
}

/**
 * Lists current snapshot pointers for a workspace ordered by numeric `version DESC`
 * (`page_id ASC` tie-break), projected with exact `version::text` strings under tenant RLS.
 * `ORDER BY` qualifies `page_snapshots.version` so the `version::text` output alias never
 * shadows the bigint column (which would sort lexicographically).
 */
export async function listPageSnapshotPointers(
  pool: Pool,
  workspaceId: string,
  limit?: number,
): Promise<readonly ListedSnapshotPointer[]> {
  const wsLower = requireUuidLower(workspaceId, 'workspaceId');
  const resolvedLimit = limit === undefined ? DEFAULT_LIST_LIMIT : limit;
  if (
    !Number.isInteger(resolvedLimit) ||
    resolvedLimit < MIN_LIST_LIMIT ||
    resolvedLimit > MAX_LIST_LIMIT
  ) {
    throw invalidBody('limit must be an integer between 1 and 500');
  }

  return withWorkspaceTransaction(pool, wsLower, async (client) => {
    const result = await client.query<Record<string, unknown>>(LIST_SNAPSHOT_POINTERS_SQL, [
      wsLower,
      resolvedLimit,
    ]);
    return result.rows.map((row): ListedSnapshotPointer => {
      const pageId = requireTextField(row.page_id, 'page_id').toLowerCase();
      const objectKey = requireTextField(row.object_key, 'object_key');
      const version = requireTextField(row.version, 'version');
      const sha256 = requireTextField(row.sha256, 'sha256');
      return { pageId, objectKey, version, sha256 };
    });
  });
}

/**
 * Atomically deletes a snapshot pointer only when its stored `version` equals
 * `expectedVersion`, inside one tenant transaction. Never deletes a newer pointer.
 */
export async function compareAndDeletePageSnapshotPointer(
  pool: Pool,
  workspaceId: string,
  pageId: string,
  expectedVersion: string | number,
): Promise<DeleteSnapshotPointerResult> {
  const wsLower = requireUuidLower(workspaceId, 'workspaceId');
  const pageLower = requireUuidLower(pageId, 'pageId');
  const normalizedVersion = normalizeBigintParam(expectedVersion, 'expectedVersion');

  return withWorkspaceTransaction(pool, wsLower, async (client) => {
    const result = await client.query<Record<string, unknown>>(DELETE_SNAPSHOT_POINTER_SQL, [
      wsLower,
      pageLower,
      normalizedVersion,
    ]);
    return { deleted: result.rows.length > 0 };
  });
}
