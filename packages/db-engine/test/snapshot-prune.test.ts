import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import { Client, Pool } from 'pg';
import type { PoolClient } from 'pg';
import { compareAndDeletePageSnapshotPointer, listPageSnapshotPointers } from '../src/index.js';
import type { DeleteSnapshotPointerResult, ListedSnapshotPointer } from '../src/index.js';

const WS_A = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const PAGE_1 = '9c4d2e10-1234-4abc-8def-0123456789ab';
const PAGE_2 = '1b2c3d4e-5f60-4789-8abc-def012345678';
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
        throw new Error('pool.query must never be used by snapshot-prune');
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

async function expectInvalidBodyBeforeDb(promise: Promise<unknown>, fake: FakePool): Promise<void> {
  const error = await captureError(promise);
  expect(error).toBeInstanceOf(NotNoteError);
  if (error instanceof NotNoteError) expect(error.code).toBe('invalid_body');
  expect(fake.connectCalls).toBe(0);
  expect(fake.clientQueries).toHaveLength(0);
  expect(fake.poolQueries).toHaveLength(0);
  expect(fake.releaseArgs).toHaveLength(0);
}

function list(
  fake: FakePool,
  ws: string,
  limit?: number,
): Promise<readonly ListedSnapshotPointer[]> {
  return listPageSnapshotPointers(fake.asPool(), ws, limit);
}

function del(
  fake: FakePool,
  ws: string,
  page: string,
  version: string | number,
): Promise<DeleteSnapshotPointerResult> {
  return compareAndDeletePageSnapshotPointer(fake.asPool(), ws, page, version);
}

describe('listPageSnapshotPointers', () => {
  it('rejects invalid limit and non-UUID workspaceId before any DB call', async () => {
    for (const limit of [0, 501, 1.5, NaN, -1, 1.2, Infinity]) {
      const fake = new FakePool();
      await expectInvalidBodyBeforeDb(list(fake, WS_A, limit), fake);
    }
    for (const badUuid of ['not-a-uuid', '', `${WS_A}; DROP TABLE page_snapshots`, '1234']) {
      const fake = new FakePool();
      await expectInvalidBodyBeforeDb(list(fake, badUuid), fake);
    }
  });

  it('runs bound bigint-ordered SELECT with default limit 100 in one committed tenant transaction', async () => {
    const bigVersion = '9007199254740993';
    const fake = new FakePool(() => ({
      rows: [
        {
          page_id: PAGE_2.toUpperCase(),
          object_key: 'snap/p2',
          version: bigVersion,
          sha256: SHA_A,
        },
        { page_id: PAGE_1, object_key: 'snap/p1', version: '9', sha256: SHA_B },
      ],
    }));
    const listed = await list(fake, WS_A.toUpperCase());

    expect(fake.connectCalls).toBe(1);
    expect(fake.poolQueries).toHaveLength(0);
    expect(fake.inTransaction).toBe(false);
    expect(fake.releaseArgs).toEqual([false]);
    const calls = fake.businessQueries();
    expect(calls).toHaveLength(1);
    const call = calls[0];
    if (!call) throw new Error('expected one list query');
    expect(call.params).toEqual([WS_A, 100]);
    expect(call.text).toContain('ORDER BY page_snapshots.version DESC');
    expect(call.text).not.toContain('ORDER BY version DESC');
    expect(call.text).not.toContain('version::text DESC');
    expect(call.text).toContain('version::text AS version');
    expect(call.text).toContain('LIMIT $2');
    expect(call.text).not.toContain(WS_A);
    expect(call.text).not.toContain(WS_A.toUpperCase());
    for (const q of fake.clientQueries) expect(q.text).not.toContain('doc_updates');
    expect(fake.timeline).toEqual(['BEGIN', 'set_config', call.text, 'COMMIT', 'release']);
    expect(listed).toEqual([
      { pageId: PAGE_2, objectKey: 'snap/p2', version: bigVersion, sha256: SHA_A },
      { pageId: PAGE_1, objectKey: 'snap/p1', version: '9', sha256: SHA_B },
    ]);
    for (const item of listed) {
      expect(Object.keys(item).sort()).toEqual(['objectKey', 'pageId', 'sha256', 'version']);
    }
  });

  it('binds custom limit 7 and returns [] (never null) when rows are empty', async () => {
    const fake = new FakePool();
    const empty = await list(fake, WS_A.toUpperCase(), 7);
    expect(empty).toEqual([]);
    expect(empty).not.toBeNull();
    expect(fake.businessQueries()[0]?.params).toEqual([WS_A, 7]);
    expect(fake.timeline).toEqual([
      'BEGIN',
      'set_config',
      expect.stringContaining('FROM page_snapshots'),
      'COMMIT',
      'release',
    ]);
  });

  it('rolls back and rethrows on simulated query failure or malformed row', async () => {
    const dbError = new Error('simulated select failure');
    const failing = new FakePool(() => {
      throw dbError;
    });
    expect(await captureError(list(failing, WS_A))).toBe(dbError);
    expect(failing.timeline).toContain('ROLLBACK');
    expect(failing.timeline).not.toContain('COMMIT');
    expect(failing.releaseArgs).toEqual([false]);

    const malformed = new FakePool(() => ({
      rows: [{ page_id: PAGE_1, object_key: 42, version: '1', sha256: SHA_A }],
    }));
    expect(await captureError(list(malformed, WS_A))).toBeInstanceOf(Error);
    expect(malformed.timeline).toContain('ROLLBACK');
    expect(malformed.timeline).not.toContain('COMMIT');
    expect(malformed.releaseArgs).toEqual([false]);
  });
});

describe('compareAndDeletePageSnapshotPointer', () => {
  it('rejects invalid expectedVersion, workspaceId, and pageId before any DB call', async () => {
    const badVersions: ReadonlyArray<string | number> = [
      -1,
      '01',
      ' 3',
      '1e4',
      1.2,
      NaN,
      'x'.repeat(41),
      '-1',
      '',
    ];
    for (const bad of badVersions) {
      const fake = new FakePool();
      await expectInvalidBodyBeforeDb(del(fake, WS_A, PAGE_1, bad), fake);
    }
    for (const badUuid of ['bad-ws', 'not-a-page', '']) {
      const fakeWs = new FakePool();
      await expectInvalidBodyBeforeDb(del(fakeWs, badUuid, PAGE_1, '5'), fakeWs);
      const fakePage = new FakePool();
      await expectInvalidBodyBeforeDb(del(fakePage, WS_A, badUuid, '5'), fakePage);
    }
  });

  it('executes one atomic guarded DELETE per call and returns deleted true/false', async () => {
    const bigVersion = '9007199254740993';
    let matched = true;
    const fake = new FakePool(() => ({ rows: matched ? [{ page_id: PAGE_1 }] : [] }));
    const pool = fake.asPool();

    const deletedYes = await compareAndDeletePageSnapshotPointer(
      pool,
      WS_A.toUpperCase(),
      PAGE_1.toUpperCase(),
      bigVersion,
    );
    expect(deletedYes).toEqual({ deleted: true });
    expect(fake.businessQueries()).toHaveLength(1);

    matched = false;
    expect(await compareAndDeletePageSnapshotPointer(pool, WS_A, PAGE_1, 42)).toEqual({
      deleted: false,
    });

    expect(fake.connectCalls).toBe(2);
    expect(fake.poolQueries).toHaveLength(0);
    expect(fake.inTransaction).toBe(false);
    expect(fake.releaseArgs).toEqual([false, false]);
    for (const q of fake.clientQueries) expect(q.text).not.toContain('doc_updates');

    const calls = fake.businessQueries();
    expect(calls).toHaveLength(2);
    expect(calls.filter((c) => c.text.startsWith('DELETE FROM page_snapshots'))).toHaveLength(2);
    expect(calls.filter((c) => c.text.trimStart().startsWith('SELECT'))).toHaveLength(0);
    const first = calls[0];
    if (!first) throw new Error('expected delete query');
    expect(first.text).toBe(
      'DELETE FROM page_snapshots WHERE workspace_id = $1 AND page_id = $2 AND version = $3::bigint RETURNING page_id',
    );
    expect(first.text).not.toContain(WS_A);
    expect(first.text).not.toContain(PAGE_1);
    expect(first.text).not.toContain(bigVersion);
    expect(first.params).toEqual([WS_A, PAGE_1, bigVersion]);
    expect(typeof first.params?.[2]).toBe('string');
    expect(calls[1]?.params).toEqual([WS_A, PAGE_1, '42']);
    expect(fake.timeline).toEqual([
      'BEGIN',
      'set_config',
      first.text,
      'COMMIT',
      'release',
      'BEGIN',
      'set_config',
      first.text,
      'COMMIT',
      'release',
    ]);
  });

  it('rolls back and propagates original error when DELETE query throws', async () => {
    const dbError = new Error('simulated delete failure');
    const fake = new FakePool((text) => {
      if (text.startsWith('DELETE')) throw dbError;
      return { rows: [] };
    });
    expect(await captureError(del(fake, WS_A, PAGE_1, '9'))).toBe(dbError);
    expect(fake.connectCalls).toBe(1);
    expect(fake.timeline).toContain('ROLLBACK');
    expect(fake.timeline).not.toContain('COMMIT');
    expect(fake.releaseArgs).toEqual([false]);
    expect(fake.inTransaction).toBe(false);
    expect(fake.poolQueries).toHaveLength(0);
    expect(fake.businessQueries()).toHaveLength(1);
  });
});
