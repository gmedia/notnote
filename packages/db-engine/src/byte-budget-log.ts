import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import { normalizeBigintParam } from './snapshot-log.js';
import { withWorkspaceTransaction } from './tenant-transaction.js';

export interface SizedUpdate {
  readonly seq: string;
  readonly byteLength: number;
}

export interface ByteBudgetPackResult {
  readonly takeCount: number;
  readonly totalBytes: number;
}

export interface ByteBudgetChunk {
  readonly seq: string;
  readonly data: Uint8Array;
  readonly byteLength: number;
}

export interface ByteBudgetBatch {
  readonly updates: readonly ByteBudgetChunk[];
  readonly totalBytes: number;
  readonly nextAfterSeq: string | null;
  readonly scannedCount: number;
  readonly remainingInScanCount: number;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_SCAN_LIMIT = 200;
const MIN_SCAN_LIMIT = 1;
const MAX_SCAN_LIMIT = 1000;

const READ_PAGE_UPDATES_BY_BUDGET_SQL =
  'SELECT doc_updates.seq::text AS seq_text, doc_updates.update, octet_length(doc_updates.update) AS byte_len FROM doc_updates WHERE doc_updates.workspace_id = $1 AND doc_updates.page_id = $2 AND doc_updates.seq > $3::bigint ORDER BY doc_updates.seq ASC LIMIT $4';

function invalidBody(message: string): NotNoteError {
  return new NotNoteError('invalid_body', message);
}

function requireUuidLower(value: unknown, label: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw invalidBody(`${label} must be a valid UUID`);
  }
  return value.toLowerCase();
}

function requireStringField(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Expected string field ${field} from database`);
  }
  return value;
}

function requireByteLengthField(value: unknown): number {
  if (typeof value !== 'number' && typeof value !== 'string' && typeof value !== 'bigint') {
    throw new Error('Expected byte_len value from database');
  }
  const byteLength = Number(value);
  if (!Number.isInteger(byteLength) || byteLength < 0) {
    throw new Error('Expected non-negative integer byte_len from database');
  }
  return byteLength;
}

function copyBytea(raw: unknown): Uint8Array {
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    return Uint8Array.from(raw);
  }
  throw new Error('Expected bytea update bytes from database');
}

/**
 * Packs the longest contiguous prefix of `sized` whose byte lengths sum to at most
 * `maxBytes`. Input order is preserved and the input array is never mutated. Stops at the
 * first item that would exceed the budget so returned sequences stay contiguous.
 */
export function packByteBudget(
  sized: readonly SizedUpdate[],
  maxBytes: number,
): ByteBudgetPackResult {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error('maxBytes must be a positive safe integer');
  }
  for (const item of sized) {
    if (!Number.isSafeInteger(item.byteLength) || item.byteLength < 0) {
      throw new Error('byteLength must be a non-negative safe integer');
    }
  }

  let takeCount = 0;
  let totalBytes = 0;
  for (const item of sized) {
    if (totalBytes + item.byteLength > maxBytes) {
      break;
    }
    totalBytes += item.byteLength;
    takeCount += 1;
  }
  return { takeCount, totalBytes };
}

/**
 * Reads a tenant-safe ascending batch of `doc_updates` strictly after `afterSeq` and packs
 * a contiguous prefix whose exact Postgres byte sizes (`octet_length`) fit within `maxBytes`.
 *
 * At most `scanLimit` rows (default 200, range 1..1000) are scanned. The SQL query does not
 * silently filter rows by size; byte budgeting happens after reading the scanned rows so the
 * caller can inspect `scannedCount` and `remainingInScanCount`.
 *
 * `nextAfterSeq` is the last packed update's `seq` when at least one update fits, or `null`
 * when `takeCount === 0` (including when the first scanned row alone exceeds `maxBytes`).
 * The cursor never advances past an unpacked update, so callers can retry from
 * `nextAfterSeq` (or raise `maxBytes` when `updates` is empty and `scannedCount > 0`).
 *
 * Strictly read-only: runs one `SELECT` inside a tenant transaction and never writes to
 * `doc_updates`.
 */
export async function readPageUpdatesByByteBudget(
  pool: Pool,
  workspaceId: string,
  pageId: string,
  afterSeq: string | number,
  maxBytes: number,
  scanLimit?: number,
): Promise<ByteBudgetBatch> {
  const wsLower = requireUuidLower(workspaceId, 'workspaceId');
  const pageLower = requireUuidLower(pageId, 'pageId');
  const normalizedAfterSeq = normalizeBigintParam(afterSeq, 'afterSeq');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw invalidBody('maxBytes must be a positive safe integer');
  }
  const resolvedScanLimit = scanLimit === undefined ? DEFAULT_SCAN_LIMIT : scanLimit;
  if (
    !Number.isInteger(resolvedScanLimit) ||
    resolvedScanLimit < MIN_SCAN_LIMIT ||
    resolvedScanLimit > MAX_SCAN_LIMIT
  ) {
    throw invalidBody('scanLimit must be an integer between 1 and 1000');
  }

  return withWorkspaceTransaction(pool, wsLower, async (client) => {
    const result = await client.query<Record<string, unknown>>(READ_PAGE_UPDATES_BY_BUDGET_SQL, [
      wsLower,
      pageLower,
      normalizedAfterSeq,
      resolvedScanLimit,
    ]);

    const mapped: ByteBudgetChunk[] = [];
    for (const row of result.rows) {
      const seq = requireStringField(row.seq_text, 'seq_text');
      const data = copyBytea(row.update);
      const byteLength = requireByteLengthField(row.byte_len);
      if (data.byteLength !== byteLength) {
        throw new Error('byte_len does not match update byte length');
      }
      mapped.push({ seq, data, byteLength });
    }

    const sized: SizedUpdate[] = mapped.map((item) => ({
      seq: item.seq,
      byteLength: item.byteLength,
    }));
    const pack = packByteBudget(sized, maxBytes);
    const packed = mapped.slice(0, pack.takeCount);
    const last = packed.at(-1);
    return {
      updates: packed,
      totalBytes: pack.totalBytes,
      nextAfterSeq: last === undefined ? null : last.seq,
      scannedCount: mapped.length,
      remainingInScanCount: mapped.length - pack.takeCount,
    };
  });
}
