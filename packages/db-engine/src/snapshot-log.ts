import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import { withWorkspaceTransaction } from './tenant-transaction.js';

export interface DocUpdateChunk {
  readonly seq: string;
  readonly data: Uint8Array;
}

export interface PageUpdatesBatch {
  readonly updates: readonly DocUpdateChunk[];
  readonly lastSeq: string | null;
}

export interface SaveSnapshotPointerInput {
  readonly objectKey: string;
  readonly version: string | number;
  readonly sha256: string;
}

export interface PageSnapshotPointer {
  readonly objectKey: string;
  readonly version: string;
  readonly sha256: string;
}

export interface SaveSnapshotPointerResult {
  readonly applied: boolean;
  readonly version: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BIGINT_STRING_PATTERN = /^(0|[1-9][0-9]*)$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const MAX_BIGINT_DIGITS = 40;
const DEFAULT_UPDATE_LIMIT = 500;
const MAX_UPDATE_LIMIT = 2000;
const NUL_CHAR = String.fromCharCode(0);

const READ_PAGE_UPDATES_SQL =
  'SELECT seq::text AS seq, update FROM doc_updates WHERE workspace_id = $1 AND page_id = $2 AND seq > $3::bigint ORDER BY seq ASC LIMIT $4';
const GET_SNAPSHOT_POINTER_SQL =
  'SELECT object_key, version::text AS version, sha256 FROM page_snapshots WHERE workspace_id = $1 AND page_id = $2';
const SAVE_SNAPSHOT_POINTER_SQL =
  'INSERT INTO page_snapshots (workspace_id, page_id, object_key, version, sha256) VALUES ($1, $2, $3, $4::bigint, $5) ON CONFLICT (workspace_id, page_id) DO UPDATE SET object_key = EXCLUDED.object_key, version = EXCLUDED.version, sha256 = EXCLUDED.sha256, updated_at = now() WHERE page_snapshots.version <= EXCLUDED.version RETURNING version::text AS version';
const SELECT_SNAPSHOT_VERSION_SQL =
  'SELECT version::text AS version FROM page_snapshots WHERE workspace_id = $1 AND page_id = $2';

function invalidBody(message: string): NotNoteError {
  return new NotNoteError('invalid_body', message);
}

export function normalizeBigintParam(value: string | number, label: string): string {
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value >= 0) {
      return String(value);
    }
    throw invalidBody(`${label} must be a non-negative integer string`);
  }
  if (
    typeof value === 'string' &&
    value.length <= MAX_BIGINT_DIGITS &&
    BIGINT_STRING_PATTERN.test(value)
  ) {
    return value;
  }
  throw invalidBody(`${label} must be a non-negative integer string`);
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

function readSeqValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  throw new Error('Expected bigint seq value from database');
}

function copyBytea(raw: unknown): Uint8Array {
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    return Uint8Array.from(raw);
  }
  throw new Error('Expected bytea update bytes from database');
}

function rowVersion(rows: readonly Record<string, unknown>[]): string {
  const row = rows[0];
  if (row === undefined) {
    throw new Error('Expected snapshot pointer version row');
  }
  return requireTextField(row.version, 'version');
}

/**
 * Reads a tenant-safe ascending page of `doc_updates` strictly after `afterSeq`.
 * Read-only: never inserts, updates, or deletes `doc_updates` rows.
 */
export async function readPageUpdatesSince(
  pool: Pool,
  workspaceId: string,
  pageId: string,
  afterSeq: string | number,
  limit?: number,
): Promise<PageUpdatesBatch> {
  const wsLower = requireUuidLower(workspaceId, 'workspaceId');
  const pageLower = requireUuidLower(pageId, 'pageId');
  const normalizedAfterSeq = normalizeBigintParam(afterSeq, 'afterSeq');
  const resolvedLimit = limit ?? DEFAULT_UPDATE_LIMIT;
  if (!Number.isInteger(resolvedLimit) || resolvedLimit < 1 || resolvedLimit > MAX_UPDATE_LIMIT) {
    throw invalidBody('limit must be an integer between 1 and 2000');
  }

  return withWorkspaceTransaction(pool, workspaceId, async (client) => {
    const result = await client.query<Record<string, unknown>>(READ_PAGE_UPDATES_SQL, [
      wsLower,
      pageLower,
      normalizedAfterSeq,
      resolvedLimit,
    ]);
    const updates: DocUpdateChunk[] = result.rows.map((row) => ({
      seq: readSeqValue(row.seq),
      data: copyBytea(row.update),
    }));
    const last = updates.at(-1);
    return { updates, lastSeq: last === undefined ? null : last.seq };
  });
}

/** Reads the current snapshot pointer for a page under workspace RLS, or `null`. */
export async function getPageSnapshotPointer(
  pool: Pool,
  workspaceId: string,
  pageId: string,
): Promise<PageSnapshotPointer | null> {
  const wsLower = requireUuidLower(workspaceId, 'workspaceId');
  const pageLower = requireUuidLower(pageId, 'pageId');

  return withWorkspaceTransaction(pool, workspaceId, async (client) => {
    const result = await client.query<Record<string, unknown>>(GET_SNAPSHOT_POINTER_SQL, [
      wsLower,
      pageLower,
    ]);
    if (result.rows.length === 0) {
      return null;
    }
    const row = result.rows[0];
    if (row === undefined) {
      return null;
    }
    return {
      objectKey: requireTextField(row.object_key, 'object_key'),
      version: requireTextField(row.version, 'version'),
      sha256: requireTextField(row.sha256, 'sha256'),
    };
  });
}

/**
 * Monotonic compare-and-swap over `page_snapshots.version` (`bigint`) inside one
 * tenant transaction. `version` must be `>= 1`. Equal `version` is allowed (`<=` in
 * SQL) so re-saving an identical or equal version applies idempotently. A strictly
 * lower `version` is refused with `applied: false` and leaves the stored pointer
 * untouched; the returned `version` is then the actual stored version read back in
 * the same transaction, never the rejected input version.
 */
export async function savePageSnapshotPointer(
  pool: Pool,
  workspaceId: string,
  pageId: string,
  input: SaveSnapshotPointerInput,
): Promise<SaveSnapshotPointerResult> {
  const wsLower = requireUuidLower(workspaceId, 'workspaceId');
  const pageLower = requireUuidLower(pageId, 'pageId');
  if (typeof input !== 'object' || input === null) {
    throw invalidBody('snapshot pointer input must be an object');
  }
  if (typeof input.objectKey !== 'string') {
    throw invalidBody('objectKey must be a string');
  }
  const trimmedKey = input.objectKey.trim();
  if (trimmedKey.length < 1 || trimmedKey.length > 512 || trimmedKey.includes(NUL_CHAR)) {
    throw invalidBody('objectKey must be 1 to 512 non-NUL characters after trimming');
  }
  const normalizedVersion = normalizeBigintParam(input.version, 'version');
  if (normalizedVersion === '0') {
    throw invalidBody('version must be >= 1');
  }
  if (typeof input.sha256 !== 'string' || !SHA256_PATTERN.test(input.sha256)) {
    throw invalidBody('sha256 must be 64 lowercase hex characters');
  }
  const sha256 = input.sha256;

  return withWorkspaceTransaction(pool, workspaceId, async (client) => {
    const inserted = await client.query<Record<string, unknown>>(SAVE_SNAPSHOT_POINTER_SQL, [
      wsLower,
      pageLower,
      trimmedKey,
      normalizedVersion,
      sha256,
    ]);
    if (inserted.rows.length === 1) {
      return { applied: true, version: rowVersion(inserted.rows) };
    }

    const existing = await client.query<Record<string, unknown>>(SELECT_SNAPSHOT_VERSION_SQL, [
      wsLower,
      pageLower,
    ]);
    if (existing.rows.length === 0) {
      throw new Error('snapshot pointer disappeared during update');
    }
    return { applied: false, version: rowVersion(existing.rows) };
  });
}
