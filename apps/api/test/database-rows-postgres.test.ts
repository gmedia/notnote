import { EventEmitter, once } from 'node:events';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import { buildListRowsSql, type DatabaseRowsStore } from '../src/database-rows';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import {
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  INSERT_DATABASE_ROW_SQL,
  INSERT_DATABASE_SQL,
  INSERT_DATA_SOURCE_SQL,
  INSERT_PROPERTY_SQL,
  INSERT_ROW_PAGE_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import { MEMBERSHIP_SQL } from '../src/postgres-store';
import { createApiServer, runServer } from '../src/server';

const SET_WORKSPACE_SQL = "SELECT set_config('app.workspace_id', $1, true)";
const BASE_LIST_SQL =
  'SELECT r.id, r.page_id, r.values FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2';
const CONTROL_SQL = new Set(['BEGIN', SET_WORKSPACE_SQL, 'COMMIT', 'ROLLBACK']);

const WS_A = '33333333-3333-4333-8333-333333333333';
const WS_B = '44444444-4444-4444-8444-444444444444';
const DS_B = '55555555-5555-4555-8555-555555555555';
const ALICE_ID = resolveStubUserId('alice');
const BOB_ID = resolveStubUserId('bob');

class FakePgError extends Error {
  readonly code: string;
  constructor(code: string) {
    super('Simulated Postgres error ' + code);
    this.name = 'FakePgError';
    this.code = code;
  }
}

interface FakeDbRow {
  workspace_id: string;
  id: string;
  title: string;
}

interface FakeDsRow {
  workspace_id: string;
  id: string;
  database_id: string;
  title: string;
}

interface FakePropRow {
  workspace_id: string;
  data_source_id: string;
  name: string;
  type: string;
  position: number;
  config: Record<string, unknown>;
}

interface FakePageRow {
  workspace_id: string;
  id: string;
  title: string;
  kind: string;
  parent_id: string | null;
}

interface FakeDataRow {
  workspace_id: string;
  id: string;
  data_source_id: string;
  page_id: string;
  values: Record<string, unknown>;
}

interface FakeState {
  memberships: { workspace_id: string; user_id: string }[];
  databases: FakeDbRow[];
  dataSources: FakeDsRow[];
  properties: FakePropRow[];
  pages: FakePageRow[];
  rows: FakeDataRow[];
  nextId: number;
}

interface RecordedQuery {
  readonly sql: string;
  readonly params: unknown[];
}

interface CheckoutRecord {
  readonly queries: RecordedQuery[];
  releases: number;
  destroy: boolean | undefined;
  committed: boolean;
  rolledBack: boolean;
}

function cloneState(state: FakeState): FakeState {
  return JSON.parse(JSON.stringify(state)) as FakeState;
}

function restoreState(target: FakeState, snapshot: FakeState): void {
  target.memberships = snapshot.memberships;
  target.databases = snapshot.databases;
  target.dataSources = snapshot.dataSources;
  target.properties = snapshot.properties;
  target.pages = snapshot.pages;
  target.rows = snapshot.rows;
  target.nextId = snapshot.nextId;
}

function domainQueries(record: CheckoutRecord): RecordedQuery[] {
  return record.queries.filter((q) => !CONTROL_SQL.has(q.sql));
}

function allNonControlSql(checkouts: readonly CheckoutRecord[]): string[] {
  return checkouts.flatMap((c) => domainQueries(c).map((q) => q.sql));
}

class FakePool {
  readonly state: FakeState;
  readonly checkouts: CheckoutRecord[] = [];
  poolQueryCalls = 0;
  connectCalls = 0;
  failNextListValuesNonObject = false;
  private readonly injectedErrors = new Map<
    string,
    { error: Error; remaining: number; at: number; seen: number }[]
  >();

  constructor(initial?: Partial<FakeState>) {
    this.state = {
      memberships: (initial?.memberships ?? []).map((m) => ({ ...m })),
      databases: (initial?.databases ?? []).map((d) => ({ ...d })),
      dataSources: (initial?.dataSources ?? []).map((d) => ({ ...d })),
      properties: (initial?.properties ?? []).map((p) => ({ ...p, config: { ...p.config } })),
      pages: (initial?.pages ?? []).map((p) => ({ ...p })),
      rows: (initial?.rows ?? []).map((r) => ({ ...r, values: structuredClone(r.values) })),
      nextId: initial?.nextId ?? 100,
    };
  }

  injectErrorOnOccurrence(sql: string, error: Error, atOccurrence: number): void {
    const list = this.injectedErrors.get(sql) ?? [];
    list.push({ error, remaining: 1, at: atOccurrence, seen: 0 });
    this.injectedErrors.set(sql, list);
  }

  private nextUuid(state: FakeState): string {
    const id = `10000000-0000-4000-8000-${String(state.nextId++).padStart(12, '0')}`;
    return id;
  }

  private maybeThrow(sql: string): void {
    const list = this.injectedErrors.get(sql);
    if (list === undefined || list.length === 0) {
      return;
    }
    for (const entry of list) {
      entry.seen += 1;
      if (entry.remaining > 0 && entry.seen === entry.at) {
        entry.remaining -= 1;
        throw entry.error;
      }
    }
  }

  connectClient() {
    this.connectCalls += 1;
    const record: CheckoutRecord = {
      queries: [],
      releases: 0,
      destroy: undefined,
      committed: false,
      rolledBack: false,
    };
    this.checkouts.push(record);
    let snapshot: FakeState | null = null;
    let guc: string | null = null;

    return {
      query: async (sql: string, paramsInput?: readonly unknown[]) => {
        const params = paramsInput === undefined ? [] : [...paramsInput];
        record.queries.push({ sql, params });

        if (sql === 'BEGIN') {
          snapshot = cloneState(this.state);
          return { rows: [], rowCount: 0 };
        }
        if (sql === SET_WORKSPACE_SQL) {
          guc = String(params[0]).toLowerCase();
          return { rows: [{ set_config: params[0] }], rowCount: 1 };
        }
        if (sql === 'COMMIT') {
          record.committed = true;
          snapshot = null;
          return { rows: [], rowCount: 0 };
        }
        if (sql === 'ROLLBACK') {
          record.rolledBack = true;
          if (snapshot !== null) {
            restoreState(this.state, snapshot);
          }
          snapshot = null;
          return { rows: [], rowCount: 0 };
        }

        if (guc === null) {
          throw new Error('Domain SQL executed without app.workspace_id GUC');
        }
        this.maybeThrow(sql);

        if (sql === MEMBERSHIP_SQL) {
          const ws = String(params[0]).toLowerCase();
          const uid = String(params[1]);
          if (ws !== guc) {
            throw new Error('MEMBERSHIP_SQL workspace_id mismatch with GUC');
          }
          const matched = this.state.memberships.filter(
            (m) => m.workspace_id === ws && m.user_id === uid,
          );
          return { rows: matched.map(() => ({ '?column?': 1 })), rowCount: matched.length };
        }

        if (sql === DATA_SOURCE_ID_SQL) {
          const ws = String(params[0]).toLowerCase();
          const dsId = String(params[1]).toLowerCase();
          const matched = this.state.dataSources.filter(
            (d) => d.workspace_id === ws && d.id === dsId && d.workspace_id === guc,
          );
          return { rows: matched.map((d) => ({ id: d.id })), rowCount: matched.length };
        }

        if (sql === DATA_SOURCE_PROPERTIES_SQL) {
          const ws = String(params[0]).toLowerCase();
          const dsId = String(params[1]).toLowerCase();
          const matched = this.state.properties
            .filter(
              (p) => p.workspace_id === ws && p.data_source_id === dsId && p.workspace_id === guc,
            )
            .sort((a, b) => a.position - b.position);
          return {
            rows: matched.map((p) => ({ name: p.name, type: p.type })),
            rowCount: matched.length,
          };
        }

        if (sql === INSERT_DATABASE_SQL) {
          const ws = String(params[0]).toLowerCase();
          if (params.length !== 2 || ws !== guc) {
            throw new FakePgError('42501');
          }
          const id = this.nextUuid(this.state);
          this.state.databases.push({ workspace_id: ws, id, title: String(params[1]) });
          return { rows: [{ id }], rowCount: 1 };
        }

        if (sql === INSERT_DATA_SOURCE_SQL) {
          const ws = String(params[0]).toLowerCase();
          const dbId = String(params[1]).toLowerCase();
          if (params.length !== 3 || ws !== guc) {
            throw new FakePgError('42501');
          }
          if (!this.state.databases.some((d) => d.workspace_id === ws && d.id === dbId)) {
            throw new FakePgError('23503');
          }
          const id = this.nextUuid(this.state);
          this.state.dataSources.push({
            workspace_id: ws,
            id,
            database_id: dbId,
            title: String(params[2]),
          });
          return { rows: [{ id }], rowCount: 1 };
        }

        if (sql === INSERT_PROPERTY_SQL) {
          const ws = String(params[0]).toLowerCase();
          const dsId = String(params[1]).toLowerCase();
          if (params.length !== 5 || ws !== guc) {
            throw new FakePgError('42501');
          }
          if (!this.state.dataSources.some((d) => d.workspace_id === ws && d.id === dsId)) {
            throw new FakePgError('23503');
          }
          if (
            this.state.properties.some(
              (p) => p.workspace_id === ws && p.data_source_id === dsId && p.name === params[2],
            )
          ) {
            throw new FakePgError('23505');
          }
          const position = Number(params[4]);
          if (!Number.isInteger(position) || position < 0) {
            throw new FakePgError('23514');
          }
          const id = this.nextUuid(this.state);
          this.state.properties.push({
            workspace_id: ws,
            data_source_id: dsId,
            name: String(params[2]),
            type: String(params[3]),
            position,
            config: {},
          });
          return { rows: [{ id }], rowCount: 1 };
        }

        if (sql === INSERT_ROW_PAGE_SQL) {
          const ws = String(params[0]).toLowerCase();
          if (params.length !== 2 || ws !== guc) {
            throw new FakePgError('42501');
          }
          const id = this.nextUuid(this.state);
          this.state.pages.push({
            workspace_id: ws,
            id,
            title: String(params[1]),
            kind: 'database_row',
            parent_id: null,
          });
          return { rows: [{ id }], rowCount: 1 };
        }

        if (sql === INSERT_DATABASE_ROW_SQL) {
          const ws = String(params[0]).toLowerCase();
          const dsId = String(params[1]).toLowerCase();
          const pageId = String(params[2]).toLowerCase();
          if (params.length !== 4 || ws !== guc) {
            throw new FakePgError('42501');
          }
          if (!this.state.dataSources.some((d) => d.workspace_id === ws && d.id === dsId)) {
            throw new FakePgError('23503');
          }
          if (!this.state.pages.some((p) => p.workspace_id === ws && p.id === pageId)) {
            throw new FakePgError('23503');
          }
          const values = JSON.parse(String(params[3])) as Record<string, unknown>;
          const id = this.nextUuid(this.state);
          this.state.rows.push({
            workspace_id: ws,
            id,
            data_source_id: dsId,
            page_id: pageId,
            values,
          });
          return { rows: [{ id, page_id: pageId, values }], rowCount: 1 };
        }

        if (sql.startsWith(BASE_LIST_SQL) && sql.endsWith(' LIMIT 200')) {
          const ws = String(params[0]).toLowerCase();
          const dsId = String(params[1]).toLowerCase();
          if (ws !== guc) {
            throw new Error('Row SELECT workspace_id does not match GUC');
          }
          if (this.failNextListValuesNonObject) {
            this.failNextListValuesNonObject = false;
            return {
              rows: [
                {
                  id: '10000000-0000-4000-8000-000000000099',
                  page_id: '10000000-0000-4000-8000-000000000098',
                  values: 'bad',
                },
              ],
              rowCount: 1,
            };
          }

          const key = params[2] === undefined ? '' : String(params[2]);
          const opVal = params[3];
          let matched = this.state.rows.filter(
            (r) => r.workspace_id === ws && r.data_source_id === dsId,
          );
          const matchesFilter = (values: Record<string, unknown>): boolean => {
            if (!Object.hasOwn(values, key)) return false;
            const v: unknown = values[key];
            if (sql.includes('position(lower($4) in lower(r.values ->> $3)) > 0')) {
              return typeof v === 'string' && v.toLowerCase().includes(String(opVal).toLowerCase());
            }
            if (sql.includes('(r.values ->> $3) = $4')) {
              return v === opVal;
            }
            if (sql.includes("jsonb_typeof(r.values -> $3) = 'number'")) {
              if (typeof v !== 'number' || !Number.isFinite(v)) return false;
              if (sql.includes('::numeric = $4')) return v === Number(opVal);
              if (sql.includes('::numeric > $4')) return v > Number(opVal);
              if (sql.includes('::numeric < $4')) return v < Number(opVal);
            }
            if (sql.includes("jsonb_typeof(r.values -> $3) = 'boolean'")) {
              return typeof v === 'boolean' && (v ? 'true' : 'false') === opVal;
            }
            return true;
          };
          const hasFilter =
            sql.includes('(r.values ->> $3) = $4') ||
            sql.includes('position(lower($4)') ||
            sql.includes('jsonb_typeof(r.values -> $3)');
          if (hasFilter) {
            matched = matched.filter((r) => matchesFilter(r.values));
          }

          let sortKey: string | null = null;
          let sortDesc = false;
          if (sql.includes('(r.values ->> $5)')) {
            sortKey = String(params[4]);
            sortDesc = sql.includes('ORDER BY (r.values ->> $5) DESC');
          } else if (sql.includes('ORDER BY (r.values ->> $3)')) {
            sortKey = String(params[2]);
            sortDesc = sql.includes('ORDER BY (r.values ->> $3) DESC');
          }
          matched.sort((a, b) => {
            if (sortKey !== null) {
              const av = Object.hasOwn(a.values, sortKey) ? a.values[sortKey] : undefined;
              const bv = Object.hasOwn(b.values, sortKey) ? b.values[sortKey] : undefined;
              const as = typeof av === 'string' ? av : null;
              const bs = typeof bv === 'string' ? bv : null;
              if (as === null && bs !== null) return sortDesc ? -1 : 1;
              if (as !== null && bs === null) return sortDesc ? 1 : -1;
              if (as !== null && bs !== null && as !== bs) {
                const cmp = as < bs ? -1 : 1;
                return sortDesc ? -cmp : cmp;
              }
            }
            return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
          });

          const limited = matched.slice(0, 200);
          return {
            rows: limited.map((r) => ({
              id: r.id,
              page_id: r.page_id,
              values: structuredClone(r.values),
            })),
            rowCount: limited.length,
          };
        }

        throw new Error('Unexpected SQL in fake pool: ' + sql);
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

class FakeOwnedRlsPool extends EventEmitter {
  readonly end = vi.fn(async () => undefined);
  readonly query = vi.fn(async () => {
    throw new Error('pool.query must not be called on RLS pool');
  });
  readonly connect: () => ReturnType<FakePool['connectClient']>;
  readonly _clients: unknown[] = [];

  constructor(inner: FakePool) {
    super();
    this.connect = () => inner.connectClient();
  }
}

class FakeOwnedAdminPool extends EventEmitter {
  readonly end = vi.fn(async () => undefined);
  readonly query = vi.fn(async () => {
    throw new Error('adminPool.query must not be called by database/row endpoints');
  });
  readonly connect = vi.fn(async () => {
    throw new Error('adminPool.connect must not be called by database/row endpoints');
  });
  readonly _clients: unknown[] = [];
}

class TextOutput {
  text = '';
  write(chunk: string): void {
    this.text += chunk;
  }
}

const cleanups: (() => Promise<unknown> | void)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function startHttpServer(store: DatabaseRowsStore): Promise<{ url: string }> {
  const server = createApiServer({ databaseRowsStore: store });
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
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected TCP address');
  }
  return { url: `http://127.0.0.1:${address.port}` };
}

function headers(token?: string): Record<string, string> {
  return {
    ...(token === undefined ? {} : { authorization: token }),
    'content-type': 'application/json',
  };
}

describe('buildListRowsSql exact literal and params audit', () => {
  it('produces exact full SQL strings and compact parameter arrays for all combinations', () => {
    const base = `SELECT r.id, r.page_id, r.values FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2`;
    expect(buildListRowsSql(WS_A, DS_B, {})).toEqual({
      sql: `${base} ORDER BY r.id ASC LIMIT 200`,
      params: [WS_A, DS_B],
    });
    expect(buildListRowsSql(WS_A, DS_B, { sort: { prop: 'Body', order: 'asc' } })).toEqual({
      sql: `${base} ORDER BY (r.values ->> $3) ASC, r.id ASC LIMIT 200`,
      params: [WS_A, DS_B, 'Body'],
    });
    expect(buildListRowsSql(WS_A, DS_B, { sort: { prop: 'Body', order: 'desc' } })).toEqual({
      sql: `${base} ORDER BY (r.values ->> $3) DESC, r.id ASC LIMIT 200`,
      params: [WS_A, DS_B, 'Body'],
    });

    const filterVariants = [
      {
        filter: { prop: 'Body', kind: 'text_eq', value: 'abc' } as const,
        fragment: '(r.values ->> $3) = $4',
        val: 'abc',
      },
      {
        filter: { prop: 'Body', kind: 'text_contains', value: '%_' } as const,
        fragment: 'position(lower($4) in lower(r.values ->> $3)) > 0',
        val: '%_',
      },
      {
        filter: { prop: 'Count', kind: 'number_eq', value: 3 } as const,
        fragment: "jsonb_typeof(r.values -> $3) = 'number' AND (r.values ->> $3)::numeric = $4",
        val: '3',
      },
      {
        filter: { prop: 'Count', kind: 'number_gt', value: 10 } as const,
        fragment: "jsonb_typeof(r.values -> $3) = 'number' AND (r.values ->> $3)::numeric > $4",
        val: '10',
      },
      {
        filter: { prop: 'Count', kind: 'number_lt', value: 2 } as const,
        fragment: "jsonb_typeof(r.values -> $3) = 'number' AND (r.values ->> $3)::numeric < $4",
        val: '2',
      },
      {
        filter: { prop: 'Done', kind: 'boolean_eq', value: 'false' } as const,
        fragment: "jsonb_typeof(r.values -> $3) = 'boolean' AND (r.values ->> $3) = $4",
        val: 'false',
      },
    ];

    for (const v of filterVariants) {
      const fOnly = buildListRowsSql(WS_A, DS_B, { filter: v.filter });
      expect(fOnly.sql).toBe(`${base} AND ${v.fragment} ORDER BY r.id ASC LIMIT 200`);
      expect(fOnly.params).toEqual([WS_A, DS_B, v.filter.prop, v.val]);
      expect(fOnly.sql).not.toContain('ILIKE');
      expect(fOnly.sql).not.toContain('LIKE');

      const both = buildListRowsSql(WS_A, DS_B, {
        filter: v.filter,
        sort: { prop: 'Title', order: 'desc' },
      });
      expect(both.sql).toBe(
        `${base} AND ${v.fragment} ORDER BY (r.values ->> $5) DESC, r.id ASC LIMIT 200`,
      );
      expect(both.params).toEqual([WS_A, DS_B, v.filter.prop, v.val, 'Title']);
    }
  });
});

describe('PostgresDatabaseRowsStore transactions, membership-first order, and atomicity', () => {
  function seededPool(): FakePool {
    return new FakePool({
      memberships: [
        { workspace_id: WS_A, user_id: ALICE_ID },
        { workspace_id: WS_B, user_id: BOB_ID },
      ],
    });
  }

  it('createDatabase runs exact 3-stage inserts in ONE withWorkspaceTransaction on RLS pool', async () => {
    const fake = seededPool();
    const store = createPostgresDatabaseRowsStore({ pool: fake.asPool() });

    const created = await store.createDatabase(ALICE_ID, WS_A, {
      title: 'Relational DB',
      properties: [
        { name: 'Body', type: 'text' },
        { name: 'Name', type: 'title' },
        { name: 'N', type: 'number' },
      ],
    });

    expect(created.title).toBe('Relational DB');
    expect(created.id).not.toBe(created.dataSourceId);
    expect(created.properties).toEqual([
      { name: 'Body', type: 'text', position: 0 },
      { name: 'Name', type: 'title', position: 1 },
      { name: 'N', type: 'number', position: 2 },
    ]);

    expect(fake.checkouts).toHaveLength(1);
    const co = fake.checkouts[0]!;
    expect(co.queries.map((q) => q.sql)).toEqual([
      'BEGIN',
      SET_WORKSPACE_SQL,
      MEMBERSHIP_SQL,
      INSERT_DATABASE_SQL,
      INSERT_DATA_SOURCE_SQL,
      INSERT_PROPERTY_SQL,
      INSERT_PROPERTY_SQL,
      INSERT_PROPERTY_SQL,
      'COMMIT',
    ]);
    expect(co.queries[1]).toEqual({ sql: SET_WORKSPACE_SQL, params: [WS_A] });
    expect(co.queries[2]).toEqual({ sql: MEMBERSHIP_SQL, params: [WS_A, ALICE_ID] });
    expect(co.queries[3]).toEqual({
      sql: INSERT_DATABASE_SQL,
      params: [WS_A, 'Relational DB'],
    });
    expect(co.queries[4]).toEqual({
      sql: INSERT_DATA_SOURCE_SQL,
      params: [WS_A, created.id, 'Relational DB'],
    });
    expect(co.queries[5]).toEqual({
      sql: INSERT_PROPERTY_SQL,
      params: [WS_A, created.dataSourceId, 'Body', 'text', 0],
    });
    expect(co.queries[7]).toEqual({
      sql: INSERT_PROPERTY_SQL,
      params: [WS_A, created.dataSourceId, 'N', 'number', 2],
    });
    expect(co.committed).toBe(true);
    expect(co.rolledBack).toBe(false);
    expect(co.releases).toBe(1);
    expect(co.destroy).toBe(false);
    expect(fake.poolQueryCalls).toBe(0);
  });

  it('createDatabase non-member checks MEMBERSHIP_SQL FIRST and runs ZERO inserts, rolling back', async () => {
    const fake = seededPool();
    const store = createPostgresDatabaseRowsStore({ pool: fake.asPool() });
    const before = JSON.parse(JSON.stringify(fake.state)) as FakeState;

    await expect(
      store.createDatabase(BOB_ID, WS_A, {
        title: 'Denied',
        properties: [{ name: 'T', type: 'title' }],
      }),
    ).rejects.toMatchObject({ code: 'workspace_not_found' });

    expect(fake.checkouts).toHaveLength(1);
    const co = fake.checkouts[0]!;
    expect(domainQueries(co).map((q) => q.sql)).toEqual([MEMBERSHIP_SQL]);
    expect(co.committed).toBe(false);
    expect(co.rolledBack).toBe(true);
    expect(co.releases).toBe(1);
    expect(fake.state).toEqual(before);
    expect(fake.poolQueryCalls).toBe(0);
  });

  it('createDatabase invalid input fails before transaction checkout (connectCalls 0)', async () => {
    const fake = seededPool();
    const store = createPostgresDatabaseRowsStore({ pool: fake.asPool() });
    await expect(
      store.createDatabase(ALICE_ID, WS_A, { title: '', properties: [] }),
    ).rejects.toMatchObject({ code: 'invalid_body' });
    expect(fake.connectCalls).toBe(0);
  });

  it('addRow inserts companion page then row in one tx with exact SQL and params, maps RETURNING values', async () => {
    const fake = seededPool();
    const store = createPostgresDatabaseRowsStore({ pool: fake.asPool() });
    const db = await store.createDatabase(ALICE_ID, WS_A, {
      title: 'Rows',
      properties: [
        { name: 'Name', type: 'title' },
        { name: 'N', type: 'number' },
      ],
    });
    fake.checkouts.length = 0;

    const added = await store.addRow(ALICE_ID, WS_A, db.dataSourceId, {
      Name: 'Ten',
      N: 10,
    });
    expect(added.id).not.toBe(added.pageId);
    expect(added.values).toEqual({ Name: 'Ten', N: 10 });

    const co = fake.checkouts[0]!;
    expect(co.queries.map((q) => q.sql)).toEqual([
      'BEGIN',
      SET_WORKSPACE_SQL,
      MEMBERSHIP_SQL,
      DATA_SOURCE_ID_SQL,
      DATA_SOURCE_PROPERTIES_SQL,
      INSERT_ROW_PAGE_SQL,
      INSERT_DATABASE_ROW_SQL,
      'COMMIT',
    ]);
    expect(co.queries[3]).toEqual({
      sql: DATA_SOURCE_ID_SQL,
      params: [WS_A, db.dataSourceId],
    });
    expect(co.queries[4]).toEqual({
      sql: DATA_SOURCE_PROPERTIES_SQL,
      params: [WS_A, db.dataSourceId],
    });
    expect(co.queries[5]).toEqual({
      sql: INSERT_ROW_PAGE_SQL,
      params: [WS_A, 'Ten'],
    });
    expect(co.queries[6]).toEqual({
      sql: INSERT_DATABASE_ROW_SQL,
      params: [WS_A, db.dataSourceId, added.pageId, JSON.stringify({ Name: 'Ten', N: 10 })],
    });
    expect(co.committed).toBe(true);
    expect(co.releases).toBe(1);
    expect(fake.poolQueryCalls).toBe(0);

    const noTitle = await store.addRow(ALICE_ID, WS_A, db.dataSourceId, { N: 2 });
    expect(noTitle.values).toEqual({ N: 2 });
    expect(fake.state.pages.find((p) => p.id === noTitle.pageId)?.title).toBe('');
  });

  it('addRow rejects invalid property values after properties load and BEFORE any INSERT SQL', async () => {
    const fake = seededPool();
    const store = createPostgresDatabaseRowsStore({ pool: fake.asPool() });
    const db = await store.createDatabase(ALICE_ID, WS_A, {
      title: 'Rows',
      properties: [
        { name: 'Name', type: 'title' },
        { name: 'N', type: 'number' },
        { name: 'Done', type: 'checkbox' },
      ],
    });
    fake.checkouts.length = 0;
    const before = JSON.parse(JSON.stringify(fake.state)) as FakeState;

    await expect(
      store.addRow(ALICE_ID, WS_A, db.dataSourceId, { Name: 'Bad', N: '5' }),
    ).rejects.toMatchObject({ code: 'invalid_body' });
    await expect(
      store.addRow(ALICE_ID, WS_A, db.dataSourceId, { Done: 'true' }),
    ).rejects.toMatchObject({ code: 'invalid_body' });

    expect(fake.checkouts).toHaveLength(2);
    for (const co of fake.checkouts) {
      expect(domainQueries(co).map((q) => q.sql)).toEqual([
        MEMBERSHIP_SQL,
        DATA_SOURCE_ID_SQL,
        DATA_SOURCE_PROPERTIES_SQL,
      ]);
      expect(allNonControlSql([co]).some((s) => s.startsWith('INSERT'))).toBe(false);
      expect(co.committed).toBe(false);
      expect(co.rolledBack).toBe(true);
      expect(co.releases).toBe(1);
    }
    expect(fake.state).toEqual(before);
  });

  it('addRow non-plain values container and bad UUIDs fail before checkout (connectCalls 0)', async () => {
    const fake = seededPool();
    const store = createPostgresDatabaseRowsStore({ pool: fake.asPool() });
    const badNull = null as unknown as Record<string, unknown>;
    await expect(store.addRow(ALICE_ID, WS_A, DS_B, badNull)).rejects.toMatchObject({
      code: 'invalid_body',
    });
    await expect(store.addRow(ALICE_ID, WS_A, 'bad-ds', {})).rejects.toMatchObject({
      code: 'invalid_data_source_id',
    });
    await expect(store.addRow(ALICE_ID, 'bad-ws', DS_B, {})).rejects.toMatchObject({
      code: 'invalid_workspace_id',
    });
    expect(fake.connectCalls).toBe(0);
  });

  it('row ops distinguish missing DS (404 data_source_not_found after membership) from cross-workspace and non-member', async () => {
    const fake = new FakePool({
      memberships: [
        { workspace_id: WS_A, user_id: ALICE_ID },
        { workspace_id: WS_B, user_id: BOB_ID },
        { workspace_id: WS_B, user_id: ALICE_ID },
      ],
      databases: [{ workspace_id: WS_B, id: '99999999-9999-4999-8999-999999999999', title: 'B' }],
      dataSources: [
        {
          workspace_id: WS_B,
          id: DS_B,
          database_id: '99999999-9999-4999-8999-999999999999',
          title: 'B',
        },
      ],
      properties: [
        {
          workspace_id: WS_B,
          data_source_id: DS_B,
          name: 'N',
          type: 'number',
          position: 0,
          config: {},
        },
      ],
    });
    const store = createPostgresDatabaseRowsStore({ pool: fake.asPool() });

    await expect(store.listRows(ALICE_ID, WS_A, DS_B, {})).rejects.toMatchObject({
      code: 'data_source_not_found',
    });
    expect(domainQueries(fake.checkouts[0]!).map((q) => q.sql)).toEqual([
      MEMBERSHIP_SQL,
      DATA_SOURCE_ID_SQL,
    ]);
    expect(fake.checkouts[0]!.rolledBack).toBe(true);

    fake.checkouts.length = 0;
    await expect(store.listRows(BOB_ID, WS_A, DS_B, {})).rejects.toMatchObject({
      code: 'workspace_not_found',
    });
    expect(domainQueries(fake.checkouts[0]!).map((q) => q.sql)).toEqual([MEMBERSHIP_SQL]);

    fake.checkouts.length = 0;
    await expect(store.addRow(BOB_ID, WS_A, DS_B, { N: 1 })).rejects.toMatchObject({
      code: 'workspace_not_found',
    });
    expect(domainQueries(fake.checkouts[0]!).map((q) => q.sql)).toEqual([MEMBERSHIP_SQL]);
    expect(fake.state.rows).toHaveLength(0);
    expect(fake.poolQueryCalls).toBe(0);
  });

  it('listRows verifies membership and DS inside same tx before SELECT with exact SQL and params', async () => {
    const fake = seededPool();
    const store = createPostgresDatabaseRowsStore({ pool: fake.asPool() });
    const db = await store.createDatabase(ALICE_ID, WS_A, {
      title: 'List',
      properties: [
        { name: 'Title', type: 'title' },
        { name: 'Count', type: 'number' },
      ],
    });
    await store.addRow(ALICE_ID, WS_A, db.dataSourceId, { Title: 'A', Count: 2 });
    await store.addRow(ALICE_ID, WS_A, db.dataSourceId, { Title: 'B', Count: 10 });
    fake.checkouts.length = 0;

    const res = await store.listRows(ALICE_ID, WS_A, db.dataSourceId, {
      filter: { prop: 'Count', op: 'gt', value: '2' },
      sort: { prop: 'Title', order: 'desc' },
    });
    expect(res.rows.map((r) => r.values['Count'])).toEqual([10]);

    const co = fake.checkouts[0]!;
    const domain = domainQueries(co);
    expect(domain.map((q) => q.sql).slice(0, 3)).toEqual([
      MEMBERSHIP_SQL,
      DATA_SOURCE_ID_SQL,
      DATA_SOURCE_PROPERTIES_SQL,
    ]);
    expect(domain[3]?.sql).toBe(
      `${BASE_LIST_SQL} AND jsonb_typeof(r.values -> $3) = 'number' AND (r.values ->> $3)::numeric > $4 ORDER BY (r.values ->> $5) DESC, r.id ASC LIMIT 200`,
    );
    expect(domain[3]?.params).toEqual([WS_A, db.dataSourceId, 'Count', '2', 'Title']);

    fake.failNextListValuesNonObject = true;
    await expect(store.listRows(ALICE_ID, WS_A, db.dataSourceId, {})).rejects.toThrow();
    expect(fake.poolQueryCalls).toBe(0);
  });

  it('property-dependent list query errors run ZERO row SELECT queries', async () => {
    const fake = seededPool();
    const store = createPostgresDatabaseRowsStore({ pool: fake.asPool() });
    const db = await store.createDatabase(ALICE_ID, WS_A, {
      title: 'List',
      properties: [
        { name: 'Title', type: 'title' },
        { name: 'Count', type: 'number' },
      ],
    });
    fake.checkouts.length = 0;

    await expect(
      store.listRows(ALICE_ID, WS_A, db.dataSourceId, {
        filter: { prop: 'Count', op: 'gt', value: 'abc' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_query' });
    await expect(
      store.listRows(ALICE_ID, WS_A, db.dataSourceId, { sort: { prop: 'Count', order: 'asc' } }),
    ).rejects.toMatchObject({ code: 'invalid_query' });

    for (const co of fake.checkouts) {
      const sqls = domainQueries(co).map((q) => q.sql);
      expect(sqls).toEqual([MEMBERSHIP_SQL, DATA_SOURCE_ID_SQL, DATA_SOURCE_PROPERTIES_SQL]);
      expect(sqls.some((s) => s.startsWith('SELECT r.id'))).toBe(false);
      expect(co.rolledBack).toBe(true);
    }
  });

  it('rolls back ALL partial rows when property #2 or row insert fails mid-transaction', async () => {
    const fake = seededPool();
    const store = createPostgresDatabaseRowsStore({ pool: fake.asPool() });
    const before = JSON.parse(JSON.stringify(fake.state)) as FakeState;

    fake.injectErrorOnOccurrence(INSERT_PROPERTY_SQL, new FakePgError('23505'), 2);
    await expect(
      store.createDatabase(ALICE_ID, WS_A, {
        title: 'Will Fail',
        properties: [
          { name: 'T', type: 'title' },
          { name: 'B', type: 'text' },
          { name: 'C', type: 'text' },
        ],
      }),
    ).rejects.toBeInstanceOf(FakePgError);

    expect(fake.state).toEqual(before);
    expect(fake.checkouts[0]!.rolledBack).toBe(true);
    expect(fake.checkouts[0]!.committed).toBe(false);
    expect(fake.checkouts[0]!.releases).toBe(1);
    expect(fake.checkouts[0]!.destroy).toBe(false);

    const okDb = await store.createDatabase(ALICE_ID, WS_A, {
      title: 'OK DB',
      properties: [{ name: 'T', type: 'title' }],
    });
    fake.checkouts.length = 0;
    const beforeRowFail = JSON.parse(JSON.stringify(fake.state)) as FakeState;

    fake.injectErrorOnOccurrence(INSERT_DATABASE_ROW_SQL, new FakePgError('23505'), 1);
    await expect(
      store.addRow(ALICE_ID, WS_A, okDb.dataSourceId, { T: 'will fail' }),
    ).rejects.toBeInstanceOf(FakePgError);

    expect(fake.state).toEqual(beforeRowFail);
    expect(fake.state.pages).toHaveLength(beforeRowFail.pages.length);
    expect(fake.checkouts[0]!.rolledBack).toBe(true);
    expect(fake.checkouts[0]!.committed).toBe(false);
    expect(fake.checkouts[0]!.releases).toBe(1);
    expect(fake.poolQueryCalls).toBe(0);
  });

  it('addRow non-member inside tx touches ONLY MEMBERSHIP_SQL and never properties or inserts', async () => {
    const fake = seededPool();
    const store = createPostgresDatabaseRowsStore({ pool: fake.asPool() });
    await expect(store.addRow(BOB_ID, WS_A, DS_B, { Name: 'x' })).rejects.toMatchObject({
      code: 'workspace_not_found',
    });
    expect(domainQueries(fake.checkouts[0]!).map((q) => q.sql)).toEqual([MEMBERSHIP_SQL]);
    expect(fake.checkouts[0]!.rolledBack).toBe(true);
    expect(fake.state.rows).toHaveLength(0);
  });
});

describe('HTTP wiring with PostgresDatabaseRowsStore and runServer RLS pool ownership', () => {
  it('HTTP pre-store 400 and 401 errors cause ZERO pool checkouts (connectCalls 0)', async () => {
    const fake = new FakePool({
      memberships: [{ workspace_id: WS_A, user_id: ALICE_ID }],
    });
    const store = createPostgresDatabaseRowsStore({ pool: fake.asPool() });
    const { url } = await startHttpServer(store);
    const rowsUrl = `${url}/v1/workspaces/${WS_A}/data-sources/${DS_B}/rows`;
    const dbUrl = `${url}/v1/workspaces/${WS_A}/databases`;

    const requests = [
      fetch(dbUrl, {
        method: 'POST',
        headers: headers('Bearer stub:alice'),
        body: JSON.stringify({ title: '', properties: [] }),
      }),
      fetch(dbUrl, { method: 'POST', headers: headers('Bearer stub:alice'), body: 'bad-json' }),
      fetch(dbUrl, { method: 'POST', headers: headers(), body: '{}' }),
      fetch(rowsUrl, {
        method: 'POST',
        headers: headers('Bearer stub:alice'),
        body: JSON.stringify({ values: null }),
      }),
      fetch(rowsUrl, {
        method: 'POST',
        headers: headers('Bearer stub:alice'),
        body: JSON.stringify({ values: [] }),
      }),
      fetch(`${url}/v1/workspaces/${WS_A}/data-sources/not-uuid/rows`, {
        method: 'GET',
        headers: headers('Bearer stub:alice'),
      }),
      fetch(`${url}/v1/workspaces/not-uuid/databases`, {
        method: 'POST',
        headers: headers('Bearer stub:alice'),
        body: '{}',
      }),
      fetch(`${rowsUrl}?order=invalid`, { method: 'GET', headers: headers('Bearer stub:alice') }),
      fetch(`${rowsUrl}?filterProp=N&value=1`, {
        method: 'GET',
        headers: headers('Bearer stub:alice'),
      }),
      fetch(`${rowsUrl}?op=neq`, { method: 'GET', headers: headers('Bearer stub:alice') }),
      fetch(rowsUrl, { method: 'DELETE', headers: headers('Bearer stub:alice') }),
    ];
    const responses = await Promise.all(requests);
    for (const res of responses) {
      await res.text();
      expect([400, 401, 405]).toContain(res.status);
    }
    expect(fake.connectCalls).toBe(0);
    expect(fake.poolQueryCalls).toBe(0);
  });

  it('runServer with DATABASE_URL uses RLS pool via createPool DI for all 3 endpoints, never adminPool or pool.query, closes pools once', async () => {
    const fakeInner = new FakePool({
      memberships: [{ workspace_id: WS_A, user_id: ALICE_ID }],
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
      if (signals.eventNames().length > 0) signals.emit('SIGTERM');
      await exitPromise.catch(() => undefined);
    });

    await vi.waitFor(() => expect(stdout.text).toContain('Listening on'), { interval: 5 });
    const baseUrl = /Listening on (http:\/\/[^\s]+)/.exec(stdout.text)?.[1] ?? '';
    expect(baseUrl).not.toBe('');

    const createRes = await fetch(`${baseUrl}/v1/workspaces/${WS_A}/databases`, {
      method: 'POST',
      headers: headers('Bearer stub:alice'),
      body: JSON.stringify({
        title: 'Wired DB',
        properties: [
          { name: 'Name', type: 'title' },
          { name: 'Count', type: 'number' },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; dataSourceId: string };

    const rowPath = `${baseUrl}/v1/workspaces/${WS_A}/data-sources/${created.dataSourceId}/rows`;
    const r1 = await fetch(rowPath, {
      method: 'POST',
      headers: headers('Bearer stub:alice'),
      body: JSON.stringify({ values: { Name: 'Two', Count: 2 } }),
    });
    expect(r1.status).toBe(201);
    const r2 = await fetch(rowPath, {
      method: 'POST',
      headers: headers('Bearer stub:alice'),
      body: JSON.stringify({ values: { Name: 'Ten', Count: 10 } }),
    });
    expect(r2.status).toBe(201);

    const list = await fetch(`${rowPath}?filterProp=Count&op=gt&value=2&sortProp=Name&order=asc`, {
      method: 'GET',
      headers: headers('Bearer stub:alice'),
    });
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { rows: { values: { Count: number } }[] };
    expect(listBody.rows.map((r) => r.values.Count)).toEqual([10]);

    const nonMemberList = await fetch(rowPath, {
      method: 'GET',
      headers: headers('Bearer stub:bob'),
    });
    expect(nonMemberList.status).toBe(404);
    expect(await nonMemberList.json()).toMatchObject({
      error: { code: 'workspace_not_found' },
    });

    expect(createPool).toHaveBeenCalledTimes(2);
    expect(configs).toEqual([
      { connectionString: rlsUrl, connectionTimeoutMillis: 5_000 },
      { connectionString: adminUrl, connectionTimeoutMillis: 5_000 },
    ]);
    expect(rlsOwned.query).toHaveBeenCalledTimes(0);
    expect(fakeInner.poolQueryCalls).toBe(0);
    expect(fakeInner.connectCalls).toBeGreaterThan(0);
    expect(adminOwned.query).toHaveBeenCalledTimes(0);
    expect(adminOwned.connect).toHaveBeenCalledTimes(0);
    expect(rlsOwned.end).toHaveBeenCalledTimes(0);

    for (const checkout of fakeInner.checkouts) {
      expect(checkout.queries[0]).toEqual({ sql: 'BEGIN', params: [] });
      expect(checkout.queries[1]).toEqual({ sql: SET_WORKSPACE_SQL, params: [WS_A] });
      expect(domainQueries(checkout)[0]?.sql).toBe(MEMBERSHIP_SQL);
      expect(checkout.releases).toBe(1);
    }

    signals.emit('SIGTERM');
    expect(await exitPromise).toBe(0);
    expect(stderr.text).toBe('');
    expect(rlsOwned.end).toHaveBeenCalledTimes(1);
    expect(adminOwned.end).toHaveBeenCalledTimes(1);
    expect(signals.eventNames()).toEqual([]);
  });

  it('runServer with injected store uses in-memory rows store default even when DATABASE_URL is set', async () => {
    const workspaceStore = createInMemoryWorkspacePageStore({
      workspaces: [{ id: WS_A, name: 'WS A', slug: 'ws-a-run', memberIds: [ALICE_ID] }],
    });
    const createPool = vi.fn(() => {
      throw new Error('createPool must not be called when store is injected');
    });
    const signals = new EventEmitter();
    const stdout = new TextOutput();
    const stderr = new TextOutput();
    const exitPromise = runServer({
      env: {
        API_HOST: '127.0.0.1',
        API_PORT: '0',
        DATABASE_URL: 'postgresql://should-not-be-used@127.0.0.1:1/nope',
      },
      signals,
      stdout,
      stderr,
      store: workspaceStore,
      createPool,
    });
    cleanups.push(async () => {
      if (signals.eventNames().length > 0) signals.emit('SIGTERM');
      await exitPromise.catch(() => undefined);
    });
    await vi.waitFor(() => expect(stdout.text).toContain('Listening on'), { interval: 5 });
    const baseUrl = /Listening on (http:\/\/[^\s]+)/.exec(stdout.text)?.[1] ?? '';

    const dbRes = await fetch(`${baseUrl}/v1/workspaces/${WS_A}/databases`, {
      method: 'POST',
      headers: headers('Bearer stub:alice'),
      body: JSON.stringify({
        title: 'InMem',
        properties: [{ name: 'T', type: 'title' }],
      }),
    });
    expect(dbRes.status).toBe(201);
    expect(createPool).not.toHaveBeenCalled();

    const bobRes = await fetch(`${baseUrl}/v1/workspaces/${WS_A}/databases`, {
      method: 'POST',
      headers: headers('Bearer stub:bob'),
      body: JSON.stringify({
        title: 'Denied',
        properties: [{ name: 'T', type: 'title' }],
      }),
    });
    expect(bobRes.status).toBe(404);

    signals.emit('SIGTERM');
    expect(await exitPromise).toBe(0);
  });
});
