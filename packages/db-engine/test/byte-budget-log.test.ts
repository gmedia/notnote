import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import { Client, Pool } from 'pg';
import type { PoolClient } from 'pg';
import { packByteBudget, readPageUpdatesByByteBudget } from '../src/index.js';
import type { SizedUpdate } from '../src/index.js';

const WS_A = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const PAGE_1 = '9c4d2e10-1234-4abc-8def-0123456789ab';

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
    const client: PoolClient = Object.assign(new Client(), {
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
      release(err?: Error | boolean): void {
        self.releaseArgs.push(typeof err === 'boolean' ? err : undefined);
        self.timeline.push('release');
      },
    });
    return Object.assign(new Pool(), {
      async connect(): Promise<PoolClient> {
        self.connectCalls += 1;
        return client;
      },
      async query(text: string, params?: readonly unknown[]): Promise<never> {
        self.poolQueries.push({ text, params });
        throw new Error('pool.query must never be used by byte-budget-log');
      },
    });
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

async function expectInvalidBodyBeforeDb(promise: Promise<unknown>, fake: FakePool): Promise<void> {
  const error = await captureError(promise);
  expect(error).toBeInstanceOf(NotNoteError);
  if (error instanceof NotNoteError) expect(error.code).toBe('invalid_body');
  expect(fake.connectCalls).toBe(0);
  expect(fake.clientQueries).toHaveLength(0);
  expect(fake.poolQueries).toHaveLength(0);
  expect(fake.releaseArgs).toHaveLength(0);
}

function sized(seq: string, byteLength: number): SizedUpdate {
  return { seq, byteLength };
}

describe('packByteBudget', () => {
  it('packs exact boundary prefixes greedily and returns zeros for empty or too-small budgets', () => {
    const input: readonly SizedUpdate[] = [sized('1', 40), sized('2', 60), sized('3', 1)];
    expect(packByteBudget(input, 100)).toEqual({ takeCount: 2, totalBytes: 100 });
    expect(packByteBudget(input, 99)).toEqual({ takeCount: 1, totalBytes: 40 });
    expect(packByteBudget(input, 40)).toEqual({ takeCount: 1, totalBytes: 40 });
    expect(packByteBudget(input, 30)).toEqual({ takeCount: 0, totalBytes: 0 });
    expect(packByteBudget([], 100)).toEqual({ takeCount: 0, totalBytes: 0 });
    expect(packByteBudget([sized('1', 0), sized('2', 0)], 1)).toEqual({
      takeCount: 2,
      totalBytes: 0,
    });
  });

  it('stops at the first item that does not fit to keep sequences contiguous', () => {
    const input: readonly SizedUpdate[] = [sized('1', 30), sized('2', 90), sized('3', 10)];
    expect(packByteBudget(input, 50)).toEqual({ takeCount: 1, totalBytes: 30 });
  });

  it('throws on invalid maxBytes and invalid byteLength values', () => {
    const input = [sized('1', 10)];
    for (const badMax of [0, -1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const error = captureSyncError(() => packByteBudget(input, badMax));
      expect(error).toBeInstanceOf(Error);
    }
    for (const badLength of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const error = captureSyncError(() => packByteBudget([sized('1', badLength)], 100));
      expect(error).toBeInstanceOf(Error);
    }
    const laterInvalid = [sized('1', 200), sized('2', -5)];
    expect(captureSyncError(() => packByteBudget(laterInvalid, 100))).toBeInstanceOf(Error);
  });

  it('never mutates frozen input arrays or items', () => {
    const input = Object.freeze([Object.freeze(sized('1', 40)), Object.freeze(sized('2', 60))]);
    const snapshot = input.map((item) => ({ ...item }));
    expect(packByteBudget(input, 100)).toEqual({ takeCount: 2, totalBytes: 100 });
    expect(input).toEqual(snapshot);
    expect(input.map((item) => item.seq)).toEqual(['1', '2']);
  });
});

describe('readPageUpdatesByByteBudget', () => {
  it('rejects invalid UUIDs, afterSeq, maxBytes, and scanLimit before any DB call', async () => {
    for (const badMax of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const fake = new FakePool();
      await expectInvalidBodyBeforeDb(
        readPageUpdatesByByteBudget(fake.asPool(), WS_A, PAGE_1, 0, badMax),
        fake,
      );
    }
    for (const badLimit of [0, 1001, -1, 1.5, NaN, Infinity]) {
      const fake = new FakePool();
      await expectInvalidBodyBeforeDb(
        readPageUpdatesByByteBudget(fake.asPool(), WS_A, PAGE_1, 0, 100, badLimit),
        fake,
      );
    }
    for (const badUuid of ['not-a-uuid', '', `${WS_A}; DROP TABLE doc_updates`]) {
      const fakeWs = new FakePool();
      await expectInvalidBodyBeforeDb(
        readPageUpdatesByByteBudget(fakeWs.asPool(), badUuid, PAGE_1, 0, 100),
        fakeWs,
      );
      const fakePage = new FakePool();
      await expectInvalidBodyBeforeDb(
        readPageUpdatesByByteBudget(fakePage.asPool(), WS_A, badUuid, 0, 100),
        fakePage,
      );
    }
    for (const badAfterSeq of ['-1', '01', ' 1', '1e5', 1.5, NaN, 'a'.repeat(41)]) {
      const fake = new FakePool();
      await expectInvalidBodyBeforeDb(
        readPageUpdatesByByteBudget(fake.asPool(), WS_A, PAGE_1, badAfterSeq, 100),
        fake,
      );
    }
  });

  it('runs one qualified numeric-ordered SELECT with bound params inside a tenant transaction', async () => {
    const fake = new FakePool(() => ({ rows: [] }));
    const batch = await readPageUpdatesByByteBudget(
      fake.asPool(),
      WS_A.toUpperCase(),
      PAGE_1.toUpperCase(),
      5,
      1000,
    );

    expect(batch).toEqual({
      updates: [],
      totalBytes: 0,
      nextAfterSeq: null,
      scannedCount: 0,
      remainingInScanCount: 0,
    });
    expect(fake.connectCalls).toBe(1);
    expect(fake.releaseArgs).toEqual([false]);
    expect(fake.inTransaction).toBe(false);
    expect(fake.poolQueries).toHaveLength(0);

    const calls = fake.businessQueries();
    expect(calls).toHaveLength(1);
    const call = calls[0];
    if (!call) throw new Error('expected one SELECT query');
    const sql = call.text;
    expect(sql.trim().startsWith('SELECT')).toBe(true);
    expect(sql).toContain('ORDER BY doc_updates.seq ASC');
    expect(sql.includes('ORDER BY seq ASC')).toBe(false);
    expect(sql).toContain('octet_length(doc_updates.update) AS byte_len');
    expect(sql).toContain('doc_updates.seq > $3::bigint');
    expect(sql.includes('INSERT')).toBe(false);
    expect(sql.includes('UPDATE')).toBe(false);
    expect(sql.includes('DELETE')).toBe(false);
    for (const placeholder of ['$1', '$2', '$3', '$4']) {
      expect(sql).toContain(placeholder);
    }
    expect(sql.includes(WS_A)).toBe(false);
    expect(sql.includes(PAGE_1)).toBe(false);
    expect(call.params).toEqual([WS_A, PAGE_1, '5', 200]);
    expect(typeof call.params?.[2]).toBe('string');
    expect(fake.timeline).toEqual(['BEGIN', 'set_config', sql, 'COMMIT', 'release']);
  });

  it('packs scanned rows by byte budget and reports continuation metadata', async () => {
    const rows = [
      { seq_text: '1', update: Buffer.alloc(60, 1), byte_len: 60 },
      { seq_text: '2', update: Buffer.alloc(60, 2), byte_len: 60 },
      { seq_text: '3', update: Buffer.alloc(60, 3), byte_len: 60 },
    ];
    const fake = new FakePool(() => ({ rows }));
    const first = await readPageUpdatesByByteBudget(fake.asPool(), WS_A, PAGE_1, 0, 100, 3);

    expect(first.updates).toHaveLength(1);
    expect(first.updates[0]?.seq).toBe('1');
    expect(first.updates[0]?.byteLength).toBe(60);
    expect(first.updates[0]?.data).toHaveLength(60);
    expect(first.updates[0]?.data[0]).toBe(1);
    expect(first.totalBytes).toBe(60);
    expect(first.nextAfterSeq).toBe('1');
    expect(first.scannedCount).toBe(3);
    expect(first.remainingInScanCount).toBe(2);
    expect(fake.businessQueries()[0]?.params).toEqual([WS_A, PAGE_1, '0', 3]);

    const exact = await readPageUpdatesByByteBudget(fake.asPool(), WS_A, PAGE_1, '1', 120);
    expect(exact.updates.map((item) => item.seq)).toEqual(['1', '2']);
    expect(exact.totalBytes).toBe(120);
    expect(exact.nextAfterSeq).toBe('2');
    expect(exact.scannedCount).toBe(3);
    expect(exact.remainingInScanCount).toBe(1);
    expect(fake.businessQueries()[1]?.params).toEqual([WS_A, PAGE_1, '1', 200]);
  });

  it('preserves large seq strings from seq_text without numeric coercion', async () => {
    const fake = new FakePool(() => ({
      rows: [{ seq_text: '9007199254740993', update: Buffer.from([7]), byte_len: 1 }],
    }));
    const batch = await readPageUpdatesByByteBudget(
      fake.asPool(),
      WS_A,
      PAGE_1,
      '9007199254740992',
      10,
    );
    expect(batch.updates).toHaveLength(1);
    expect(batch.updates[0]?.seq).toBe('9007199254740993');
    expect(batch.nextAfterSeq).toBe('9007199254740993');
    expect(batch.totalBytes).toBe(1);
  });

  it('returns empty updates and null cursor when the first scanned row exceeds maxBytes', async () => {
    const rows = [
      { seq_text: '1', update: Buffer.alloc(200, 9), byte_len: 200 },
      { seq_text: '2', update: Buffer.alloc(10, 8), byte_len: 10 },
    ];
    const fake = new FakePool(() => ({ rows }));
    const batch = await readPageUpdatesByByteBudget(fake.asPool(), WS_A, PAGE_1, 0, 100);
    expect(batch).toEqual({
      updates: [],
      totalBytes: 0,
      nextAfterSeq: null,
      scannedCount: 2,
      remainingInScanCount: 2,
    });
    expect(fake.timeline.at(-2)).toBe('COMMIT');
    expect(fake.timeline.at(-1)).toBe('release');
  });

  it('returns fresh Uint8Array copies independent from driver buffers', async () => {
    const source = Buffer.alloc(5, 0x2a);
    const fake = new FakePool(() => ({
      rows: [{ seq_text: '1', update: source, byte_len: 5 }],
    }));
    const batch = await readPageUpdatesByByteBudget(fake.asPool(), WS_A, PAGE_1, 0, 10);
    const chunk = batch.updates[0];
    expect(chunk).toBeDefined();
    if (!chunk) throw new Error('expected one packed chunk');
    expect(chunk.data).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(chunk.data)).toBe(false);
    expect(chunk.byteLength).toBe(5);

    source.fill(0);
    expect(Array.from(chunk.data)).toEqual([0x2a, 0x2a, 0x2a, 0x2a, 0x2a]);

    chunk.data[0] = 0xff;
    expect(source[0]).toBe(0);
  });

  it('rolls back when byte_len does not match the actual update bytes', async () => {
    const fake = new FakePool(() => ({
      rows: [{ seq_text: '1', update: Buffer.alloc(5, 1), byte_len: 4 }],
    }));
    const error = await captureError(
      readPageUpdatesByByteBudget(fake.asPool(), WS_A, PAGE_1, 0, 10),
    );
    expect(error).toBeInstanceOf(Error);
    expect(fake.timeline).toContain('ROLLBACK');
    expect(fake.timeline).not.toContain('COMMIT');
    expect(fake.releaseArgs).toEqual([false]);
  });
});
