import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';
import {
  getPageSnapshotPointer,
  normalizeBigintParam,
  readPageUpdatesSince,
  savePageSnapshotPointer,
} from '../src/index';
import type { PageSnapshotPointer, SaveSnapshotPointerInput } from '../src/index';

const WS_A = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const WS_B = '7b1f6c2a-9e4d-4a1b-8c3d-123456789abc';
const PAGE_1 = '9c4d2e10-1234-4abc-8def-0123456789ab';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

interface RecordedQuery {
  readonly text: string;
  readonly params: readonly unknown[] | undefined;
}

type Responder = (
  text: string,
  params: readonly unknown[] | undefined,
) => { readonly rows: readonly Record<string, unknown>[] };

class FakePool {
  readonly clientQueries: RecordedQuery[] = [];
  readonly poolQueries: RecordedQuery[] = [];
  readonly timeline: string[] = [];
  readonly releaseArgs: (boolean | undefined)[] = [];
  connectCalls = 0;
  inTransaction = false;
  responder: Responder;

  constructor(responder?: Responder) {
    this.responder = responder ?? (() => ({ rows: [] }));
  }

  totalQueryCount(): number {
    return this.clientQueries.length + this.poolQueries.length;
  }

  businessQueries(): readonly RecordedQuery[] {
    return this.clientQueries.filter(
      (call) =>
        call.text !== 'BEGIN' &&
        call.text !== 'COMMIT' &&
        call.text !== 'ROLLBACK' &&
        !call.text.startsWith('SELECT set_config('),
    );
  }

  asPool(): Pool {
    const self = this;
    const fake = {
      async connect(): Promise<PoolClient> {
        self.connectCalls += 1;
        const client = {
          async query(
            text: string,
            params?: readonly unknown[],
          ): Promise<{ rows: Record<string, unknown>[] }> {
            self.clientQueries.push({ text, params });
            if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
              self.inTransaction = text === 'BEGIN';
              self.timeline.push(text);
              return { rows: [] };
            }
            if (text.startsWith('SELECT set_config(')) {
              self.timeline.push('set_config');
              return { rows: [{ set_config: params?.[0] }] };
            }
            self.timeline.push(text);
            const result = self.responder(text, params);
            return { rows: result.rows.map((row) => ({ ...row })) };
          },
          release(destroy?: boolean): void {
            self.releaseArgs.push(destroy);
            self.timeline.push('release');
          },
        };
        return client as unknown as PoolClient;
      },
      async query(text: string, params?: readonly unknown[]): Promise<never> {
        self.poolQueries.push({ text, params });
        throw new Error('pool.query must never be used by snapshot-log');
      },
    };
    return fake as unknown as Pool;
  }
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject');
}

function captureSyncError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('Expected function to throw');
}

async function expectInvalidBodyRejection(promise: Promise<unknown>): Promise<void> {
  const error = await captureError(promise);
  expect(error).toBeInstanceOf(NotNoteError);
  expect((error as NotNoteError).code).toBe('invalid_body');
}

function expectInvalidBodyBeforeDb(fake: FakePool): void {
  expect(fake.totalQueryCount()).toBe(0);
  expect(fake.connectCalls).toBe(0);
  expect(fake.releaseArgs).toHaveLength(0);
}

function validPointerInput(
  overrides?: Partial<SaveSnapshotPointerInput>,
): SaveSnapshotPointerInput {
  return { objectKey: 'snapshots/page/10', version: '10', sha256: SHA_A, ...overrides };
}

describe('normalizeBigintParam', () => {
  it('accepts non-negative safe integers and canonical integer strings without rounding', () => {
    expect(normalizeBigintParam(0, 'afterSeq')).toBe('0');
    expect(normalizeBigintParam('0', 'afterSeq')).toBe('0');
    expect(normalizeBigintParam('42', 'afterSeq')).toBe('42');
    expect(normalizeBigintParam(42, 'afterSeq')).toBe('42');
    expect(normalizeBigintParam(Number.MAX_SAFE_INTEGER, 'afterSeq')).toBe('9007199254740991');
    const big = '9007199254740993';
    expect(BigInt(big) > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(normalizeBigintParam(big, 'afterSeq')).toBe('9007199254740993');
    const maxLen = '1' + '0'.repeat(39);
    expect(normalizeBigintParam(maxLen, 'afterSeq')).toBe(maxLen);
  });

  it('rejects non-canonical, negative, non-integer, and oversized inputs', () => {
    const invalid: ReadonlyArray<string | number> = [
      -1,
      '-1',
      '01',
      ' 1',
      '1 ',
      '+1',
      '1e5',
      1.5,
      NaN,
      Infinity,
      -Infinity,
      'abc',
      '',
      'a'.repeat(41),
      Number.MAX_SAFE_INTEGER + 1,
    ];
    for (const value of invalid) {
      const error = captureSyncError(() => normalizeBigintParam(value, 'afterSeq'));
      expect(error).toBeInstanceOf(NotNoteError);
      expect((error as NotNoteError).code).toBe('invalid_body');
      expect((error as NotNoteError).message).toBe(
        'afterSeq must be a non-negative integer string',
      );
    }
  });
});

describe('readPageUpdatesSince', () => {
  it('runs parameterized ascending read inside one tenant transaction with default limit 500', async () => {
    const fake = new FakePool(() => ({
      rows: [
        { seq: '11', update: Buffer.from([0xaa]) },
        { seq: '12', update: Buffer.from([0xbb, 0xcc]) },
      ],
    }));
    const upperWs = WS_A.toUpperCase();
    const afterSeq = 10;
    const batch = await readPageUpdatesSince(fake.asPool(), upperWs, PAGE_1, afterSeq);

    expect(fake.connectCalls).toBe(1);
    expect(fake.releaseArgs).toEqual([false]);
    expect(fake.inTransaction).toBe(false);
    expect(fake.poolQueries).toHaveLength(0);
    expect(fake.timeline).toEqual([
      'BEGIN',
      'set_config',
      expect.stringContaining('FROM doc_updates'),
      'COMMIT',
      'release',
    ]);

    const calls = fake.businessQueries();
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call).toBeDefined();
    if (!call) return;
    expect(call.text).toContain('ORDER BY seq ASC');
    expect(call.text).toContain('seq > $3::bigint');
    for (const placeholder of ['$1', '$2', '$3', '$4']) {
      expect(call.text).toContain(placeholder);
    }
    expect(call.text).not.toContain(WS_A);
    expect(call.text).not.toContain(PAGE_1);
    expect(call.text).not.toContain(String(afterSeq));
    expect(call.params).toEqual([WS_A, PAGE_1, '10', 500]);
    expect(typeof call.params?.[2]).toBe('string');

    expect(batch.updates.map((u) => u.seq)).toEqual(['11', '12']);
    expect(batch.lastSeq).toBe('12');
    expect(Array.from(batch.updates[0]?.data ?? [])).toEqual([0xaa]);
    expect(Array.from(batch.updates[1]?.data ?? [])).toEqual([0xbb, 0xcc]);
  });

  it('preserves large seq strings, uses explicit limit, and returns null lastSeq when empty', async () => {
    const fake = new FakePool((text) => {
      if (text.includes('LIMIT $4')) {
        return { rows: [{ seq: '9007199254740993', update: Buffer.from([7]) }] };
      }
      return { rows: [] };
    });
    const pool = fake.asPool();
    const bigBatch = await readPageUpdatesSince(pool, WS_A, PAGE_1, '9007199254740992', 1);
    expect(bigBatch.updates).toHaveLength(1);
    expect(bigBatch.updates[0]?.seq).toBe('9007199254740993');
    expect(bigBatch.lastSeq).toBe('9007199254740993');
    expect(fake.businessQueries()[0]?.params).toEqual([WS_A, PAGE_1, '9007199254740992', 1]);

    fake.responder = () => ({ rows: [] });
    const empty = await readPageUpdatesSince(pool, WS_A, PAGE_1, '9007199254740993', 500);
    expect(empty).toEqual({ updates: [], lastSeq: null });
    expect(fake.connectCalls).toBe(2);
    expect(fake.releaseArgs).toEqual([false, false]);
  });

  it('copies bytea into standalone Uint8Array buffers that never alias source buffers', async () => {
    const backing = new ArrayBuffer(64);
    const pooledView = new Uint8Array(backing, 16, 4);
    pooledView.set([1, 2, 3, 4]);
    const sourceBuffer = Buffer.from([9, 8, 7]);
    const fake = new FakePool(() => ({
      rows: [
        { seq: '1', update: sourceBuffer },
        { seq: '2', update: pooledView },
      ],
    }));

    const batch = await readPageUpdatesSince(fake.asPool(), WS_A, PAGE_1, 0);
    const first = batch.updates[0];
    const second = batch.updates[1];
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (!first || !second) return;

    expect(first.data).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(first.data)).toBe(false);
    expect(second.data.byteOffset).toBe(0);
    expect(second.data.buffer.byteLength).toBe(second.data.byteLength);

    sourceBuffer.fill(0);
    pooledView.fill(0);
    expect(Array.from(first.data)).toEqual([9, 8, 7]);
    expect(Array.from(second.data)).toEqual([1, 2, 3, 4]);

    first.data[0] = 0xff;
    expect(sourceBuffer[0]).toBe(0);
  });

  it('rejects invalid UUIDs, afterSeq, and limit values before any DB call', async () => {
    for (const limit of [0, 2001, 1.5, -1, NaN, Infinity]) {
      const fake = new FakePool();
      const error = await captureError(readPageUpdatesSince(fake.asPool(), WS_A, PAGE_1, 0, limit));
      expect(error).toBeInstanceOf(NotNoteError);
      expect((error as NotNoteError).code).toBe('invalid_body');
      expectInvalidBodyBeforeDb(fake);
    }

    for (const badUuid of ['not-a-uuid', '', `${WS_A}; DROP TABLE doc_updates`]) {
      const fakeWs = new FakePool();
      await expectInvalidBodyRejection(readPageUpdatesSince(fakeWs.asPool(), badUuid, PAGE_1, 0));
      expectInvalidBodyBeforeDb(fakeWs);

      const fakePage = new FakePool();
      await expectInvalidBodyRejection(readPageUpdatesSince(fakePage.asPool(), WS_A, badUuid, 0));
      expectInvalidBodyBeforeDb(fakePage);
    }

    for (const badAfterSeq of ['-1', '01', ' 1', '1e5', 1.5, NaN, 'a'.repeat(41)]) {
      const fake = new FakePool();
      await expectInvalidBodyRejection(
        readPageUpdatesSince(fake.asPool(), WS_A, PAGE_1, badAfterSeq),
      );
      expectInvalidBodyBeforeDb(fake);
    }
  });
});

describe('getPageSnapshotPointer', () => {
  it('returns null when no pointer row exists, inside a committed tenant transaction', async () => {
    const fake = new FakePool(() => ({ rows: [] }));
    const pointer = await getPageSnapshotPointer(fake.asPool(), WS_A.toUpperCase(), PAGE_1);
    expect(pointer).toBeNull();
    expect(fake.connectCalls).toBe(1);
    expect(fake.releaseArgs).toEqual([false]);
    expect(fake.poolQueries).toHaveLength(0);
    expect(fake.timeline).toEqual([
      'BEGIN',
      'set_config',
      expect.stringContaining('FROM page_snapshots'),
      'COMMIT',
      'release',
    ]);
    const call = fake.businessQueries()[0];
    expect(call?.params).toEqual([WS_A, PAGE_1]);
    expect(call?.text).toContain('version::text AS version');
  });

  it('returns exact string fields when a pointer row exists', async () => {
    const fake = new FakePool(() => ({
      rows: [
        { object_key: 'snapshots/p/9007199254740993', version: '9007199254740993', sha256: SHA_B },
      ],
    }));
    const pointer: PageSnapshotPointer | null = await getPageSnapshotPointer(
      fake.asPool(),
      WS_A,
      PAGE_1,
    );
    expect(pointer).toEqual({
      objectKey: 'snapshots/p/9007199254740993',
      version: '9007199254740993',
      sha256: SHA_B,
    });
    expect(typeof pointer?.objectKey).toBe('string');
    expect(typeof pointer?.version).toBe('string');
    expect(typeof pointer?.sha256).toBe('string');
  });

  it('rejects invalid UUIDs before opening a transaction', async () => {
    const fake = new FakePool();
    await expectInvalidBodyRejection(getPageSnapshotPointer(fake.asPool(), 'bad-ws', PAGE_1));
    expectInvalidBodyBeforeDb(fake);
  });
});

describe('savePageSnapshotPointer', () => {
  it('rejects invalid sha256, objectKey, version, and UUIDs before any DB call', async () => {
    const invalidInputs: ReadonlyArray<SaveSnapshotPointerInput> = [
      validPointerInput({ sha256: 'A'.repeat(64) }),
      validPointerInput({ sha256: 'a'.repeat(63) }),
      validPointerInput({ sha256: 'a'.repeat(65) }),
      validPointerInput({ sha256: 'g'.repeat(64) }),
      validPointerInput({ objectKey: '' }),
      validPointerInput({ objectKey: '   ' }),
      validPointerInput({ objectKey: 'k'.repeat(513) }),
      validPointerInput({ objectKey: 'bad\0key' }),
      validPointerInput({ version: '0' }),
      validPointerInput({ version: 0 }),
      validPointerInput({ version: -1 }),
      validPointerInput({ version: '-1' }),
      validPointerInput({ version: '01' }),
      validPointerInput({ version: 'a'.repeat(41) }),
    ];
    for (const input of invalidInputs) {
      const fake = new FakePool();
      await expectInvalidBodyRejection(savePageSnapshotPointer(fake.asPool(), WS_A, PAGE_1, input));
      expectInvalidBodyBeforeDb(fake);
    }

    const fakeUuid = new FakePool();
    await expectInvalidBodyRejection(
      savePageSnapshotPointer(fakeUuid.asPool(), WS_A, 'not-a-page', validPointerInput()),
    );
    expectInvalidBodyBeforeDb(fakeUuid);
  });

  it('applies on 1 returned row in a single INSERT, binds trimmed key and normalized bigint version', async () => {
    const fake = new FakePool((text) => {
      if (text.startsWith('INSERT INTO page_snapshots')) {
        return { rows: [{ version: '42' }] };
      }
      throw new Error(`Unexpected extra query: ${text}`);
    });
    const result = await savePageSnapshotPointer(
      fake.asPool(),
      WS_A.toUpperCase(),
      PAGE_1.toUpperCase(),
      validPointerInput({ objectKey: '  snapshots/page/42  ', version: 42, sha256: SHA_B }),
    );

    expect(result).toEqual({ applied: true, version: '42' });
    expect(fake.connectCalls).toBe(1);
    expect(fake.releaseArgs).toEqual([false]);
    expect(fake.poolQueries).toHaveLength(0);
    const calls = fake.businessQueries();
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call).toBeDefined();
    if (!call) return;
    expect(call.text).toContain('WHERE page_snapshots.version <= EXCLUDED.version');
    expect(call.text).toContain('$4::bigint');
    expect(call.text).not.toContain('snapshots/page/42');
    expect(call.text).not.toContain(SHA_B);
    expect(call.params).toEqual([WS_A, PAGE_1, 'snapshots/page/42', '42', SHA_B]);
    expect(fake.timeline).toEqual(['BEGIN', 'set_config', call.text, 'COMMIT', 'release']);
  });

  it('refuses stale version with applied:false and stored version from SELECT on the SAME transaction client', async () => {
    const storedNewer = '9007199254740993';
    const fake = new FakePool((text) => {
      if (text.startsWith('INSERT INTO page_snapshots')) return { rows: [] };
      if (text.startsWith('SELECT version::text AS version FROM page_snapshots')) {
        return { rows: [{ version: storedNewer }] };
      }
      throw new Error(`Unexpected query: ${text}`);
    });

    const result = await savePageSnapshotPointer(
      fake.asPool(),
      WS_A,
      PAGE_1,
      validPointerInput({ version: '5', sha256: SHA_B }),
    );

    expect(result).toEqual({ applied: false, version: storedNewer });
    expect(result.version).not.toBe('5');
    expect(fake.connectCalls).toBe(1);
    expect(fake.releaseArgs).toEqual([false]);
    expect(fake.poolQueries).toHaveLength(0);
    expect(fake.inTransaction).toBe(false);

    const business = fake.businessQueries();
    expect(business).toHaveLength(2);
    expect(business[0]?.text).toContain('INSERT INTO page_snapshots');
    expect(business[1]?.text).toBe(
      'SELECT version::text AS version FROM page_snapshots WHERE workspace_id = $1 AND page_id = $2',
    );
    expect(business[1]?.params).toEqual([WS_A, PAGE_1]);
    const insertText = business[0]?.text ?? '';
    expect(fake.timeline).toEqual([
      'BEGIN',
      'set_config',
      insertText,
      business[1]?.text,
      'COMMIT',
      'release',
    ]);
  });

  it('throws and rolls back cleanly when conflicting row disappears mid-transaction', async () => {
    const fake = new FakePool(() => ({ rows: [] }));
    const error = await captureError(
      savePageSnapshotPointer(fake.asPool(), WS_A, PAGE_1, validPointerInput()),
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('snapshot pointer disappeared during update');
    expect(fake.connectCalls).toBe(1);
    expect(fake.releaseArgs).toEqual([false]);
    expect(fake.inTransaction).toBe(false);
    expect(fake.timeline).toContain('ROLLBACK');
    expect(fake.timeline).not.toContain('COMMIT');
    expect(fake.businessQueries()).toHaveLength(2);
  });

  it('rolls back and rethrows original DB error without touching pool.query', async () => {
    const dbError = new Error('simulated insert failure');
    const fake = new FakePool((text) => {
      if (text.startsWith('INSERT INTO page_snapshots')) throw dbError;
      return { rows: [] };
    });
    const error = await captureError(
      savePageSnapshotPointer(fake.asPool(), WS_B, PAGE_1, validPointerInput()),
    );
    expect(error).toBe(dbError);
    expect(fake.timeline).toContain('ROLLBACK');
    expect(fake.timeline).not.toContain('COMMIT');
    expect(fake.releaseArgs).toEqual([false]);
    expect(fake.poolQueries).toHaveLength(0);
  });
});
