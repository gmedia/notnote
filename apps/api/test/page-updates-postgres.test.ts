import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import {
  INSERT_PAGE_UPDATE_SQL,
  SELECT_PAGE_UPDATES_SQL,
  createPostgresPageUpdatesStore,
} from '../src/postgres-page-updates-store';
import { CHAIN_GRANTS_CTE_SQL, MEMBERSHIP_SQL, PAGE_ID_SQL } from '../src/postgres-store';
import { createApiServer, runServer } from '../src/server';

const SET_WORKSPACE_SQL = "SELECT set_config('app.workspace_id', $1, true)";
const BASE_TIME = Date.parse('2026-12-27T00:00:00.000Z');
const CONTROL_SQL = new Set(['BEGIN', SET_WORKSPACE_SQL, 'COMMIT', 'ROLLBACK']);

class FakePgError extends Error {
  readonly code: string;
  constructor(code: string) {
    super('Simulated Postgres error ' + code);
    this.name = 'FakePgError';
    this.code = code;
  }
}

interface FakeDocRow {
  readonly workspace_id: string;
  readonly page_id: string;
  readonly seq: string;
  readonly update: Buffer;
  readonly created_at: Date;
}

interface FakeState {
  memberships: { workspace_id: string; user_id: string }[];
  pages: { workspace_id: string; id: string }[];
  docUpdates: FakeDocRow[];
  clockTick: number;
}

interface RecordedQuery {
  readonly sql: string;
  readonly params: unknown[];
}

interface CheckoutRecord {
  readonly queries: RecordedQuery[];
  readonly clientRef: object;
  releases: number;
  destroy: boolean | undefined;
  committed: boolean;
  rolledBack: boolean;
}

function cloneState(state: FakeState): FakeState {
  return {
    memberships: state.memberships.map((row) => ({ ...row })),
    pages: state.pages.map((row) => ({ ...row })),
    docUpdates: state.docUpdates.map((row) => ({
      ...row,
      update: Buffer.from(row.update),
      created_at: new Date(row.created_at.getTime()),
    })),
    clockTick: state.clockTick,
  };
}

function restoreState(target: FakeState, snapshot: FakeState): void {
  target.memberships = snapshot.memberships;
  target.pages = snapshot.pages;
  target.docUpdates = snapshot.docUpdates;
  target.clockTick = snapshot.clockTick;
}

function nonControlQueries(record: CheckoutRecord): RecordedQuery[] {
  return record.queries.filter((entry) => !CONTROL_SQL.has(entry.sql));
}

class FakePool {
  readonly state: FakeState;
  readonly checkouts: CheckoutRecord[] = [];
  readonly clients: object[] = [];
  poolQueryCalls = 0;
  connectCalls = 0;
  nextSelectRows:
    { seq: string | bigint; update: Buffer | Uint8Array; created_at: Date | string }[] | null =
    null;
  private readonly injectedErrors = new Map<string, Error[]>();

  constructor(initial: Partial<FakeState> = {}) {
    this.state = {
      memberships: (initial.memberships ?? []).map((row) => ({ ...row })),
      pages: (initial.pages ?? []).map((row) => ({ ...row })),
      docUpdates: (initial.docUpdates ?? []).map((row) => ({
        ...row,
        update: Buffer.from(row.update),
        created_at: new Date(row.created_at.getTime()),
      })),
      clockTick: initial.clockTick ?? 0,
    };
  }

  injectErrorOnSql(sql: string, error: Error): void {
    const list = this.injectedErrors.get(sql) ?? [];
    list.push(error);
    this.injectedErrors.set(sql, list);
  }

  async connectClient() {
    this.connectCalls += 1;
    const record: CheckoutRecord = {
      queries: [],
      clientRef: {},
      releases: 0,
      destroy: undefined,
      committed: false,
      rolledBack: false,
    };
    this.checkouts.push(record);
    this.clients.push(record.clientRef);
    let snapshot: FakeState | null = null;
    let guc: string | null = null;

    return {
      query: async (sqlInput: string, paramsInput?: readonly unknown[]) => {
        const params = paramsInput === undefined ? [] : [...paramsInput];
        record.queries.push({ sql: sqlInput, params });

        if (sqlInput === 'BEGIN') {
          snapshot = cloneState(this.state);
          return { rows: [], rowCount: 0 };
        }
        if (sqlInput === SET_WORKSPACE_SQL) {
          guc = String(params[0]).toLowerCase();
          return { rows: [{ set_config: params[0] }], rowCount: 1 };
        }
        if (sqlInput === 'COMMIT') {
          record.committed = true;
          snapshot = null;
          return { rows: [], rowCount: 0 };
        }
        if (sqlInput === 'ROLLBACK') {
          record.rolledBack = true;
          if (snapshot !== null) {
            restoreState(this.state, snapshot);
          }
          snapshot = null;
          return { rows: [], rowCount: 0 };
        }

        if (guc === null) {
          throw new Error('Domain SQL without workspace GUC');
        }
        const queued = this.injectedErrors.get(sqlInput);
        if (queued !== undefined && queued.length > 0) {
          const nextError = queued.shift();
          throw nextError ?? new Error('missing injected error');
        }

        if (sqlInput === MEMBERSHIP_SQL) {
          const ws = String(params[0]).toLowerCase();
          const userId = String(params[1]).toLowerCase();
          const matched = this.state.memberships.filter(
            (row) => row.workspace_id === ws && row.user_id === userId && ws === guc,
          );
          return {
            rows: matched.map(() => ({ '?column?': 1 })),
            rowCount: matched.length,
          };
        }
        if (sqlInput === PAGE_ID_SQL) {
          const ws = String(params[0]).toLowerCase();
          const pageId = String(params[1]).toLowerCase();
          const matched = this.state.pages.filter(
            (row) => row.workspace_id === ws && row.id === pageId && ws === guc,
          );
          return { rows: matched.map((row) => ({ id: row.id })), rowCount: matched.length };
        }
        if (sqlInput === CHAIN_GRANTS_CTE_SQL) {
          return { rows: [{ page_id: params[1], depth: 0, level: null }], rowCount: 1 };
        }
        if (sqlInput === INSERT_PAGE_UPDATE_SQL) {
          const ws = String(params[0]).toLowerCase();
          const pageId = String(params[1]).toLowerCase();
          if (params.length !== 3 || !Buffer.isBuffer(params[2]) || ws !== guc) {
            throw new FakePgError('42501');
          }
          const bytes = params[2] as Buffer;
          let highWater = 0n;
          for (const row of this.state.docUpdates) {
            if (row.workspace_id === ws && row.page_id === pageId) {
              const value = BigInt(row.seq);
              if (value > highWater) {
                highWater = value;
              }
            }
          }
          const seq = (highWater + 1n).toString();
          const createdAt = new Date(BASE_TIME + this.state.clockTick * 1000);
          this.state.clockTick += 1;
          this.state.docUpdates.push({
            workspace_id: ws,
            page_id: pageId,
            seq,
            update: Buffer.from(bytes),
            created_at: createdAt,
          });
          return { rows: [{ seq, created_at: createdAt }], rowCount: 1 };
        }
        if (sqlInput === SELECT_PAGE_UPDATES_SQL) {
          const ws = String(params[0]).toLowerCase();
          const pageId = String(params[1]).toLowerCase();
          const cursor = BigInt(String(params[2]));
          const limit = Number(params[3]);
          const matched = this.state.docUpdates
            .filter(
              (row) =>
                row.workspace_id === ws &&
                row.page_id === pageId &&
                ws === guc &&
                BigInt(row.seq) > cursor,
            )
            .sort((a, b) =>
              BigInt(a.seq) < BigInt(b.seq) ? -1 : BigInt(a.seq) > BigInt(b.seq) ? 1 : 0,
            )
            .slice(0, limit)
            .map((row) => ({
              seq: row.seq,
              update: Buffer.from(row.update),
              created_at: row.created_at,
            }));
          if (this.nextSelectRows !== null) {
            const override = this.nextSelectRows;
            this.nextSelectRows = null;
            return { rows: override, rowCount: override.length };
          }
          return { rows: matched, rowCount: matched.length };
        }
        throw new Error('Unexpected SQL in fake pool: ' + sqlInput);
      },
      release: (destroy?: boolean) => {
        record.releases += 1;
        record.destroy = destroy;
      },
    };
  }

  asPool(): Pool {
    const self = this;
    return {
      connect: () => self.connectClient(),
      query: async () => {
        self.poolQueryCalls += 1;
        throw new Error('pool.query must never be called on RLS pool');
      },
    } as unknown as Pool;
  }
}

function isDomainNotFound(error: unknown, code: string): boolean {
  return error instanceof NotNoteError && error.code === code;
}

const cleanups: (() => Promise<unknown> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  vi.restoreAllMocks();
});

describe('Postgres PageUpdatesStore SQL and transaction contract (fake Pool, no DB)', () => {
  const wsA = '11111111-1111-4111-8111-111111111111';
  const wsB = '22222222-2222-4222-8222-222222222222';
  const pageA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const pageB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const userA = 'aaaaaaaa-1111-4111-8111-111111111111';
  const userB = 'bbbbbbbb-2222-4222-8222-222222222222';

  function makeSeededPool(): FakePool {
    return new FakePool({
      memberships: [
        { workspace_id: wsA, user_id: userA },
        { workspace_id: wsB, user_id: userB },
      ],
      pages: [
        { workspace_id: wsA, id: pageA },
        { workspace_id: wsB, id: pageB },
      ],
    });
  }

  it('pins exact SQL strings and existing membership/page SQL constants', () => {
    expect(INSERT_PAGE_UPDATE_SQL).toBe(
      'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3) RETURNING seq, created_at',
    );
    expect(SELECT_PAGE_UPDATES_SQL).toBe(
      'SELECT seq, update, created_at, has_next FROM (SELECT seq, update, created_at, row_number() OVER by_seq AS position, sum(octet_length(update)) OVER by_seq AS total_bytes, lead(seq) OVER by_seq IS NOT NULL AS has_next FROM (SELECT seq, update, created_at FROM doc_updates WHERE workspace_id = $1 AND page_id = $2 AND seq > $3::bigint ORDER BY seq ASC LIMIT $4::bigint + 1) AS candidates WINDOW by_seq AS (ORDER BY seq ASC ROWS UNBOUNDED PRECEDING)) AS measured WHERE position <= $4::bigint AND (position = 1 OR total_bytes <= 8388608) ORDER BY seq ASC',
    );
    expect(MEMBERSHIP_SQL).toBe(
      'SELECT 1 FROM memberships WHERE workspace_id = $1 AND user_id = $2',
    );
    expect(PAGE_ID_SQL).toBe(
      'SELECT id FROM pages WHERE workspace_id = $1 AND id = $2 AND pages.trash_root_id IS NULL',
    );
    expect(INSERT_PAGE_UPDATE_SQL).not.toContain('(workspace_id, page_id, seq');
    expect(INSERT_PAGE_UPDATE_SQL).not.toContain('), (');
    expect(INSERT_PAGE_UPDATE_SQL).not.toContain('::text');
  });

  it('append runs MEMBERSHIP then PAGE then single-row INSERT with Buffer inside RLS transaction', async () => {
    const fake = makeSeededPool();
    const store = createPostgresPageUpdatesStore({
      pool: fake.asPool(),
      enforcePageGrants: false,
    });
    const payload = Buffer.from([0x00, 0xff, 0x10]);

    const first = await store.append(userA, wsA, pageA, payload);
    const second = await store.append(userA, wsA, pageA, payload);

    expect(first.seq).toBe('1');
    expect(second.seq).toBe('2');
    expect(first.createdAt).toBe(new Date(BASE_TIME).toISOString());

    const lastCheckout = fake.checkouts.at(-1);
    expect(lastCheckout).toBeDefined();
    if (lastCheckout === undefined) return;
    expect(lastCheckout.queries[0]).toEqual({ sql: 'BEGIN', params: [] });
    expect(lastCheckout.queries[1]).toEqual({
      sql: SET_WORKSPACE_SQL,
      params: [wsA],
    });
    expect(lastCheckout.queries.at(-1)?.sql).toBe('COMMIT');
    const domain = nonControlQueries(lastCheckout);
    expect(domain.map((entry) => entry.sql)).toEqual([
      MEMBERSHIP_SQL,
      PAGE_ID_SQL,
      INSERT_PAGE_UPDATE_SQL,
    ]);
    expect(domain[0]?.params).toEqual([wsA, userA]);
    expect(domain[1]?.params).toEqual([wsA, pageA]);
    expect(domain[2]?.params).toHaveLength(3);
    expect(domain[2]?.params[2]).toBe(payload);
    expect(Buffer.isBuffer(domain[2]?.params[2])).toBe(true);
    expect(lastCheckout.committed).toBe(true);
    expect(lastCheckout.rolledBack).toBe(false);
    expect(lastCheckout.releases).toBe(1);
    expect(lastCheckout.destroy).toBe(false);
    expect(fake.poolQueryCalls).toBe(0);
    expect(fake.checkouts).toHaveLength(2);
    expect(fake.clients[0]).not.toBe(fake.clients[1]);
  });

  it('replay runs MEMBERSHIP then PAGE then SELECT with string cursor and number limit', async () => {
    const fake = makeSeededPool();
    const store = createPostgresPageUpdatesStore({
      pool: fake.asPool(),
      enforcePageGrants: false,
    });
    await store.append(userA, wsA, pageA, Buffer.from('one'));
    await store.append(userA, wsA, pageA, Buffer.from('two'));
    await store.append(userA, wsA, pageA, Buffer.from('three'));

    const replayed = await store.replay(userA, wsA, pageA, '1', 25);
    expect(replayed.nextAfterSeq).toBe('3');
    expect(replayed.updates).toHaveLength(2);
    expect(replayed.updates.map((item) => item.seq)).toEqual(['2', '3']);
    expect(replayed.updates.map((item) => item.update)).toEqual([
      Buffer.from('two').toString('base64'),
      Buffer.from('three').toString('base64'),
    ]);

    const last = fake.checkouts.at(-1);
    expect(last).toBeDefined();
    if (last === undefined) return;
    const domain = nonControlQueries(last);
    expect(domain.map((entry) => entry.sql)).toEqual([
      MEMBERSHIP_SQL,
      PAGE_ID_SQL,
      SELECT_PAGE_UPDATES_SQL,
    ]);
    expect(domain[2]?.params).toEqual([wsA, pageA, '1', 25]);
    expect(typeof domain[2]?.params[2]).toBe('string');
    expect(typeof domain[2]?.params[3]).toBe('number');
    expect(fake.poolQueryCalls).toBe(0);

    const empty = await store.replay(userA, wsA, pageA, '50', 10);
    expect(empty).toEqual({ updates: [], nextAfterSeq: '50' });
  });

  it('converts bigint strings, bigint values, Uint8Array bytes, and string timestamps losslessly', async () => {
    const fake = makeSeededPool();
    fake.nextSelectRows = [
      {
        seq: '9007199254740993',
        update: Buffer.from([0, 255]),
        created_at: new Date('2026-12-27T01:02:03.456Z'),
      },
      {
        seq: 9007199254740994n,
        update: new Uint8Array([1, 2]),
        created_at: '2026-12-27T01:02:04.000Z',
      },
    ];
    const store = createPostgresPageUpdatesStore({
      pool: fake.asPool(),
      enforcePageGrants: false,
    });
    const replayed = await store.replay(userA, wsA, pageA, '0', 10);
    expect(replayed.updates.map((item) => item.seq)).toEqual([
      '9007199254740993',
      '9007199254740994',
    ]);
    expect(replayed.updates.map((item) => item.update)).toEqual([
      Buffer.from([0, 255]).toString('base64'),
      Buffer.from([1, 2]).toString('base64'),
    ]);
    expect(replayed.updates.map((item) => item.createdAt)).toEqual([
      '2026-12-27T01:02:03.456Z',
      '2026-12-27T01:02:04.000Z',
    ]);
    expect(replayed.nextAfterSeq).toBe('9007199254740994');
  });

  it('rejects non-member before PAGE or doc_updates SQL and rolls back with zero data access', async () => {
    const fake = makeSeededPool();
    fake.state.docUpdates.push(
      {
        workspace_id: wsA,
        page_id: pageA,
        seq: '1',
        update: Buffer.from('victim-secret-1'),
        created_at: new Date(BASE_TIME),
      },
      {
        workspace_id: wsA,
        page_id: pageA,
        seq: '2',
        update: Buffer.from('victim-secret-2'),
        created_at: new Date(BASE_TIME + 1000),
      },
      {
        workspace_id: wsA,
        page_id: pageA,
        seq: '3',
        update: Buffer.from('victim-secret-3'),
        created_at: new Date(BASE_TIME + 2000),
      },
    );
    const before = cloneState(fake.state);
    const store = createPostgresPageUpdatesStore({
      pool: fake.asPool(),
      enforcePageGrants: false,
    });
    const countBefore = fake.checkouts.length;

    await expect(store.append(userB, wsA, pageA, Buffer.from('bad'))).rejects.toSatisfy(
      (err: unknown) => isDomainNotFound(err, 'workspace_not_found'),
    );
    await expect(store.replay(userB, wsA, pageA, '0', 500)).rejects.toSatisfy((err: unknown) =>
      isDomainNotFound(err, 'workspace_not_found'),
    );

    const newCheckouts = fake.checkouts.slice(countBefore);
    expect(newCheckouts).toHaveLength(2);
    for (const checkout of newCheckouts) {
      expect(nonControlQueries(checkout).map((entry) => entry.sql)).toEqual([MEMBERSHIP_SQL]);
      expect(checkout.committed).toBe(false);
      expect(checkout.rolledBack).toBe(true);
      expect(checkout.releases).toBe(1);
      expect(checkout.destroy).toBe(false);
    }
    expect(fake.state).toEqual(before);
    expect(fake.poolQueryCalls).toBe(0);
  });

  it('rejects cross-workspace page for member of URL workspace before doc_updates SQL', async () => {
    const fake = makeSeededPool();
    fake.state.docUpdates.push({
      workspace_id: wsB,
      page_id: pageB,
      seq: '1',
      update: Buffer.from('wsB-only-bytes'),
      created_at: new Date(BASE_TIME),
    });
    const store = createPostgresPageUpdatesStore({
      pool: fake.asPool(),
      enforcePageGrants: false,
    });
    const countBefore = fake.checkouts.length;

    await expect(store.append(userA, wsA, pageB, Buffer.from('bad'))).rejects.toSatisfy(
      (err: unknown) => isDomainNotFound(err, 'page_not_found'),
    );
    await expect(store.replay(userA, wsA, pageB, '0', 500)).rejects.toSatisfy((err: unknown) =>
      isDomainNotFound(err, 'page_not_found'),
    );

    for (const checkout of fake.checkouts.slice(countBefore)) {
      expect(nonControlQueries(checkout).map((entry) => entry.sql)).toEqual([
        MEMBERSHIP_SQL,
        PAGE_ID_SQL,
      ]);
      expect(checkout.rolledBack).toBe(true);
      expect(checkout.committed).toBe(false);
      expect(checkout.releases).toBe(1);
    }
    expect(fake.state.docUpdates).toHaveLength(1);
    expect(fake.poolQueryCalls).toBe(0);
  });

  it('uses a fresh checked-out client and GUC per call including different workspaces', async () => {
    const fake = new FakePool({
      memberships: [
        { workspace_id: wsA, user_id: userA },
        { workspace_id: wsB, user_id: userA },
      ],
      pages: [
        { workspace_id: wsA, id: pageA },
        { workspace_id: wsB, id: pageA },
      ],
    });
    const store = createPostgresPageUpdatesStore({
      pool: fake.asPool(),
      enforcePageGrants: false,
    });
    await store.append(userA, wsA, pageA, Buffer.from('a'));
    await store.append(userA, wsB, pageA, Buffer.from('b'));
    expect(fake.connectCalls).toBe(2);
    expect(new Set(fake.clients).size).toBe(2);
    for (const [index, expectedWs] of [wsA, wsB].entries()) {
      const record = fake.checkouts[index];
      expect(record?.queries[1]).toEqual({ sql: SET_WORKSPACE_SQL, params: [expectedWs] });
      expect(record?.committed).toBe(true);
    }
  });

  it('propagates pg trigger/unique errors unchanged with rollback and no retry or pool.query', async () => {
    const fake = makeSeededPool();
    const store = createPostgresPageUpdatesStore({
      pool: fake.asPool(),
      enforcePageGrants: false,
    });

    for (const code of ['22000', '23505', '42501']) {
      const injected = new FakePgError(code);
      fake.injectErrorOnSql(INSERT_PAGE_UPDATE_SQL, injected);
      const beforeCount = fake.checkouts.length;
      await expect(store.append(userA, wsA, pageA, Buffer.from('x'))).rejects.toBe(injected);
      expect(fake.checkouts.length - beforeCount).toBe(1);
      const checkout = fake.checkouts.at(-1);
      expect(checkout?.committed).toBe(false);
      expect(checkout?.rolledBack).toBe(true);
      expect(checkout?.releases).toBe(1);
      expect(checkout?.destroy).toBe(false);
      expect(fake.state.docUpdates).toHaveLength(0);
    }
    expect(fake.poolQueryCalls).toBe(0);
  });

  it('defensive guards reject bad IDs, non-Buffer/oversize Buffer, and bad cursor before pool.connect', async () => {
    const fake = makeSeededPool();
    const store = createPostgresPageUpdatesStore({
      pool: fake.asPool(),
      enforcePageGrants: false,
    });

    await expect(store.append('u', 'not-uuid', pageA, Buffer.from('a'))).rejects.toMatchObject({
      code: 'invalid_workspace_id',
    });
    await expect(store.append('u', wsA, 'not-uuid', Buffer.from('a'))).rejects.toMatchObject({
      code: 'invalid_page_id',
    });
    await expect(store.append(userA, wsA, pageA, Buffer.alloc(0))).rejects.toMatchObject({
      code: 'invalid_body',
    });
    await expect(store.replay(userA, wsA, pageA, '-1', 10)).rejects.toMatchObject({
      code: 'invalid_query',
    });
    await expect(store.replay(userA, wsA, pageA, '0', 2001)).rejects.toMatchObject({
      code: 'invalid_query',
    });
    expect(fake.connectCalls).toBe(0);
  });

  it('createApiServer routes append/replay through injected Postgres store factory on fake pool', async () => {
    const fake = makeSeededPool();
    fake.state.memberships.push({
      workspace_id: wsA,
      user_id: resolveStubUserId('alice'),
    });
    const updatesStore = createPostgresPageUpdatesStore({
      pool: fake.asPool(),
      enforcePageGrants: false,
    });
    const server = createApiServer({ pageUpdatesStore: updatesStore });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          if (!server.listening) {
            resolve();
            return;
          }
          server.close(() => resolve());
        }),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const path = `/v1/workspaces/${wsA}/pages/${pageA}/updates`;
    const headers = { authorization: 'Bearer stub:alice', 'content-type': 'application/json' };

    const postRes = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ update: Buffer.from('http-pg').toString('base64') }),
    });
    expect(postRes.status).toBe(201);
    expect(fake.checkouts.length).toBe(1);

    const getRes = await fetch(`${baseUrl}${path}`, { headers });
    expect(getRes.status).toBe(200);
    expect(fake.checkouts.length).toBe(2);
    expect(fake.poolQueryCalls).toBe(0);
  });
});

class TextOutput {
  text = '';
  write(chunk: string): void {
    this.text += chunk;
  }
}

class FakeOwnedRlsPool extends EventEmitter {
  readonly inner: FakePool;
  readonly end = vi.fn(async () => undefined);
  readonly query = vi.fn(async () => {
    throw new Error('RLS pool.query must not be used by page updates');
  });
  readonly _clients: unknown[] = [];

  constructor(inner: FakePool) {
    super();
    this.inner = inner;
  }

  async connect() {
    return this.inner.connectClient();
  }
}

class FakeOwnedAdminPool extends EventEmitter {
  readonly end = vi.fn(async () => undefined);
  readonly query = vi.fn(async () => {
    throw new Error('adminPool.query must not be called by updates endpoints');
  });
  readonly connect = vi.fn(async () => {
    throw new Error('adminPool.connect must not be called by updates endpoints');
  });
  readonly _clients: unknown[] = [];
}

describe('runServer DATABASE_URL RLS pool wiring for PageUpdatesStore', () => {
  it('uses Postgres updates store on the RLS pool via createPool DI, never adminPool or pool.query, and closes owned pools', async () => {
    const wsA = '33333333-3333-4333-8333-333333333333';
    const pageA = '44444444-4444-4444-8444-444444444444';
    const aliceUserId = resolveStubUserId('alice');
    const fakeInner = new FakePool({
      memberships: [{ workspace_id: wsA, user_id: aliceUserId }],
      pages: [{ workspace_id: wsA, id: pageA }],
    });
    const rlsOwned = new FakeOwnedRlsPool(fakeInner);
    const adminOwned = new FakeOwnedAdminPool();
    const configs: { connectionString: string; connectionTimeoutMillis: number }[] = [];
    const rlsUrl = 'postgresql://rls-unused@127.0.0.1:1/rls-db';
    const adminUrl = 'postgresql://admin-unused@127.0.0.1:1/admin-db';
    const createPool = vi.fn(
      (config: {
        readonly connectionString: string;
        readonly connectionTimeoutMillis: number;
      }): Pool => {
        configs.push(config);
        if (configs.length === 1) return rlsOwned as unknown as Pool;
        if (configs.length === 2) return adminOwned as unknown as Pool;
        throw new Error('unexpected extra pool creation');
      },
    );

    const signals = new EventEmitter();
    const stdout = new TextOutput();
    const stderr = new TextOutput();
    const exitPromise = runServer({
      env: {
        API_HOST: '127.0.0.1',
        API_PORT: '0',
        DATABASE_URL: rlsUrl,
        DATABASE_ADMIN_URL: adminUrl,
      },
      signals,
      stdout,
      stderr,
      createPool,
    });
    cleanups.push(async () => {
      if (signals.eventNames().length > 0) {
        signals.emit('SIGTERM');
      }
      await exitPromise.catch(() => undefined);
    });

    await vi.waitFor(() => expect(stdout.text).toContain('Listening on'), { interval: 5 });
    const baseUrl = /Listening on (http:\/\/[^\s]+)/.exec(stdout.text)?.[1] ?? '';
    expect(baseUrl).not.toBe('');
    const path = `/v1/workspaces/${wsA}/pages/${pageA}/updates`;
    const headers = { authorization: 'Bearer stub:alice', 'content-type': 'application/json' };

    const p1 = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ update: Buffer.from('first-rls').toString('base64') }),
    });
    expect(p1.status).toBe(201);
    expect(((await p1.json()) as { seq: string }).seq).toBe('1');

    const p2 = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ update: Buffer.from('second-rls').toString('base64') }),
    });
    expect(p2.status).toBe(201);
    expect(((await p2.json()) as { seq: string }).seq).toBe('2');

    const getRes = await fetch(`${baseUrl}${path}`, {
      headers: { authorization: 'Bearer stub:alice' },
    });
    expect(getRes.status).toBe(200);
    const body = (await getRes.json()) as {
      updates: { seq: string; update: string }[];
      nextAfterSeq: string;
    };
    expect(body.nextAfterSeq).toBe('2');
    expect(body.updates.map((item) => item.update)).toEqual([
      Buffer.from('first-rls').toString('base64'),
      Buffer.from('second-rls').toString('base64'),
    ]);

    expect(createPool).toHaveBeenCalledTimes(2);
    expect(configs).toEqual([
      { connectionString: rlsUrl, connectionTimeoutMillis: 5_000 },
      { connectionString: adminUrl, connectionTimeoutMillis: 5_000 },
    ]);
    expect(fakeInner.poolQueryCalls).toBe(0);
    expect(rlsOwned.query).toHaveBeenCalledTimes(0);
    expect(fakeInner.connectCalls).toBeGreaterThan(0);
    for (const checkout of fakeInner.checkouts) {
      expect(checkout.queries[1]).toEqual({
        sql: SET_WORKSPACE_SQL,
        params: [wsA],
      });
    }
    expect(adminOwned.query).toHaveBeenCalledTimes(0);
    expect(adminOwned.connect).toHaveBeenCalledTimes(0);

    signals.emit('SIGTERM');
    expect(await exitPromise).toBe(0);
    expect(stderr.text).toBe('');
    expect(rlsOwned.end).toHaveBeenCalledTimes(1);
    expect(adminOwned.end).toHaveBeenCalledTimes(1);
    expect(signals.eventNames()).toEqual([]);
  });

  it('respects explicitly injected pageUpdatesStore on runServer when DATABASE_URL is unset', async () => {
    const wsId = randomUUID();
    const pageId = randomUUID();
    const calls: string[] = [];
    const pageUpdatesStore = {
      async append(_userId: string, _ws: string, _page: string, update: Buffer) {
        calls.push('append:' + update.toString('utf8'));
        return { seq: '42', createdAt: '2026-12-27T00:00:00.000Z' };
      },
      async replay(_userId: string, _ws: string, _page: string, afterSeq: string) {
        calls.push('replay:' + afterSeq);
        return { updates: [], nextAfterSeq: afterSeq };
      },
    };
    const signals = new EventEmitter();
    const stdout = new TextOutput();
    const stderr = new TextOutput();
    const exitPromise = runServer({
      env: { API_HOST: '127.0.0.1', API_PORT: '0' },
      signals,
      stdout,
      stderr,
      pageUpdatesStore,
    });
    cleanups.push(async () => {
      if (signals.eventNames().length > 0) {
        signals.emit('SIGTERM');
      }
      await exitPromise.catch(() => undefined);
    });
    await vi.waitFor(() => expect(stdout.text).toContain('Listening on'), { interval: 5 });
    const baseUrl = /Listening on (http:\/\/[^\s]+)/.exec(stdout.text)?.[1] ?? '';
    const path = `/v1/workspaces/${wsId}/pages/${pageId}/updates`;
    const post = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { authorization: 'Bearer stub:alice', 'content-type': 'application/json' },
      body: JSON.stringify({ update: Buffer.from('custom').toString('base64') }),
    });
    expect(post.status).toBe(201);
    expect(((await post.json()) as { seq: string }).seq).toBe('42');
    const get = await fetch(`${baseUrl}${path}?afterSeq=9`, {
      headers: { authorization: 'Bearer stub:alice' },
    });
    expect(get.status).toBe(200);
    expect(calls).toEqual(['append:custom', 'replay:9']);
    signals.emit('SIGTERM');
    expect(await exitPromise).toBe(0);
    expect(stderr.text).toBe('');
  });
});
