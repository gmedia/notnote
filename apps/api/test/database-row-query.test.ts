import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import type { DatabaseRowsStore, ListRowsResult } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  SELECT_VIEW_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import { MEMBERSHIP_SQL } from '../src/postgres-store';
import { createApiServer } from '../src/server';
import { QUERY_CASES, QUERY_PROPS, QUERY_ROWS } from './row-query-cases';

const USER = resolveStubUserId('query-alice');
const READER = resolveStubUserId('query-bob');
const TOKEN = 'Bearer stub:query-alice';
const READER_TOKEN = 'Bearer stub:query-bob';
const STRANGER_TOKEN = 'Bearer stub:query-carol';
const ROWS_SQL = 'SELECT r.id, r.page_id, r.values FROM rows r WHERE';
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function seeded(rows: readonly Record<string, unknown>[] = QUERY_ROWS) {
  const ws = randomUUID();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: ws, memberIds: [USER, READER] }],
  });
  const properties = QUERY_PROPS.map((prop) => ({ ...prop }));
  const database = await store.createDatabase(USER, ws, { title: 'D', properties });
  for (const values of rows) await store.addRow(USER, ws, database.dataSourceId, values);
  return { store, ws, ds: database.dataSourceId, db: database.id };
}

async function serve(databaseRowsStore: DatabaseRowsStore) {
  const server: Server = createApiServer({ databaseRowsStore });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No TCP address');
  return async (method: string, path: string, body?: unknown, token = TOKEN) => {
    const res = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: token === '' ? {} : { authorization: token },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const json: unknown = await res.json();
    const error = (json as { error?: { code?: string } | string }).error;
    const code = typeof error === 'string' ? error : error?.code;
    return { status: res.status, allow: res.headers.get('allow'), json, code };
  };
}
type Request = Awaited<ReturnType<typeof serve>>;

/** A Postgres store whose database holds five matching rows and one view with `state.config`. */
function fakePostgres() {
  const state: { config: unknown; queries: { sql: string; params: unknown[] }[] } = {
    config: {},
    queries: [],
  };
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      state.queries.push({ sql, params });
      if (sql === MEMBERSHIP_SQL || sql === DATA_SOURCE_ID_SQL) return { rows: [{ id: 'x' }] };
      if (sql === DATA_SOURCE_PROPERTIES_SQL) return { rows: QUERY_PROPS };
      if (sql === SELECT_VIEW_SQL) return { rows: [{ id: params[2], config: state.config }] };
      if (!sql.startsWith(ROWS_SQL)) return { rows: [] };
      const [count, offset] = params.slice(-3).map(Number);
      const rows = [0, 1, 2, 3, 4].map((n) => ({ id: `r${n}`, page_id: `p${n}`, values: {} }));
      return { rows: rows.slice(offset, Number(offset) + Number(count)) };
    },
    release: () => undefined,
  };
  const store = createPostgresDatabaseRowsStore({
    pool: { connect: async () => client } as unknown as Pool,
  });
  const rowQueries = () => state.queries.filter((q) => q.sql.startsWith(ROWS_SQL));
  return { store, state, rowQueries };
}

const source = (ws: string, ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}`;

async function readAll(page: (offset: number) => ReturnType<Request>): Promise<ListRowsResult[]> {
  const pages: ListRowsResult[] = [];
  for (let offset: number | null = 0; offset !== null;) {
    const res = await page(offset);
    expect(res.status).toBe(200);
    expect(Object.keys(res.json as object)).toEqual(['rows', 'nextOffset']);
    const result = res.json as { rows: ListRowsResult['rows']; nextOffset: number | null };
    pages.push(result);
    offset = result.nextOffset;
  }
  return pages;
}

const TOO_MANY_FILTERS = Array.from({ length: 21 }, () => ({ prop: 'Notes', op: 'is_empty' }));
const TOO_MANY_SORTS = Array.from({ length: 6 }, () => ({ prop: 'Name', order: 'asc' }));
/** Wrong whatever the columns are, so they are rejected before the store is called. */
const BAD_CONFIGS: readonly object[] = [
  { filters: null },
  { filters: {} },
  { filters: [null] },
  { filters: [[]] },
  { filters: [{}] },
  { filters: [{ prop: 1, op: 'eq', value: 'x' }] },
  { filters: [{ prop: 'Notes', op: 'within', value: 'x' }] },
  { filters: [{ prop: 'Notes', op: 'eq' }] },
  { filters: [{ prop: 'Notes', op: 'eq', value: null }] },
  { filters: [{ prop: 'Score', op: 'eq', value: 3 }] },
  { filters: [{ prop: 'Notes', op: 'eq', value: 'x', not: true }] },
  { filters: [{ prop: 'Notes', op: 'eq', value: 'x\u0000' }] },
  { filters: [{ prop: 'Notes', op: 'eq', value: '\ud800' }] },
  { filters: [{ prop: 'Notes', op: 'eq', value: 'x'.repeat(2001) }] },
  { filters: [{ prop: 'Notes', op: 'is_empty', value: 'x'.repeat(2001) }] },
  ...['is_empty', 'is_not_empty'].flatMap((op) =>
    [123, null, false, {}, ['x']].map((value) => ({ filters: [{ prop: 'Notes', op, value }] })),
  ),
  { filters: TOO_MANY_FILTERS },
  { sorts: null },
  { sorts: 'Name' },
  { sorts: ['Name'] },
  { sorts: [{ prop: 'Name' }] },
  { sorts: [{ prop: 'Name', order: 'ASC' }] },
  { sorts: [{ prop: 'Name', order: 'asc', nulls: 'first' }] },
  { sorts: TOO_MANY_SORTS },
];
/** Wrong only for these columns, so access is checked first. */
const BAD_FOR_COLUMNS: readonly object[] = [
  { filters: [{ prop: 'Gone', op: 'eq', value: 'x' }] },
  { filters: [{ prop: 'Gone', op: 'is_empty' }] },
  { filters: [{ prop: 'name', op: 'eq', value: 'x' }] },
  { filters: [{ prop: 'Score', op: 'contains', value: '1' }] },
  { filters: [{ prop: 'Score', op: 'gt', value: 'abc' }] },
  { filters: [{ prop: 'Done', op: 'eq', value: 'yes' }] },
  { filters: [{ prop: 'Day', op: 'eq', value: '2026-02-30' }] },
  { filters: [{ prop: 'Tags', op: 'eq', value: 'x' }] },
  { filters: [{ prop: 'Notes', op: 'starts_with', value: '' }] },
  { filters: [{ prop: 'Notes', op: 'ends_with', value: '' }] },
  { sorts: [{ prop: 'Gone', order: 'asc' }] },
  { sorts: [{ prop: 'Tags', order: 'asc' }] },
  {
    sorts: [
      { prop: 'Name', order: 'asc' },
      { prop: 'Gone', order: 'asc' },
    ],
  },
];

describe('POST /rows/query', () => {
  it('returns the pages of a saved view with the same config in both stores', async () => {
    expect(QUERY_CASES.length).toBeGreaterThanOrEqual(10);
    const memory = await seeded();
    const postgres = fakePostgres();
    const root = source(memory.ws, memory.ds);
    const onMemory = await serve(memory.store);
    const onPostgres = await serve(postgres.store);
    for (const { title, config, matches } of QUERY_CASES) {
      const saved = await onMemory('POST', root + '/views', { name: title, config });
      expect(saved.status, title).toBe(201);
      const { id, config: stored } = saved.json as { id: string; config: unknown };
      postgres.state.config = stored;
      for (const request of [onMemory, onPostgres])
        for (const limit of [2, 200]) {
          const queried = await readAll((offset) =>
            request('POST', root + '/rows/query', { ...config, limit, offset }),
          );
          const queriedSql = postgres.rowQueries();
          postgres.state.queries = [];
          const viewed = await readAll((offset) =>
            request('GET', `${root}/views/${id}/rows?limit=${limit}&offset=${offset}`),
          );
          expect(queried, title).toEqual(viewed);
          expect(queriedSql, title).toEqual(postgres.rowQueries());
          postgres.state.queries = [];
          if (request === onPostgres) {
            expect(queriedSql).toHaveLength(queried.length);
            continue;
          }
          const names = queried.flatMap(({ rows }) => rows.map((row) => row.values['Name']));
          expect(names.sort().join(''), title).toBe(matches);
        }
    }
  });

  it('reads the first 200 rows for an empty object and pages to the end', async () => {
    const { store, ws, ds } = await seeded(
      Array.from({ length: 401 }, (_, i) => ({ Name: 'r' + String(i), Score: i % 2 })),
    );
    const queryRows = vi.fn(store.queryRows);
    const request = await serve({ ...store, queryRows });
    const path = source(ws, ds) + '/rows/query';
    const first = await request('POST', path, {});
    expect(queryRows.mock.calls[0]?.[3]).toEqual({
      filters: [],
      sorts: [],
      page: { limit: 200, offset: 0 },
    });
    expect(first.json).toEqual((await request('GET', source(ws, ds) + '/rows?offset=0')).json);
    const sorts = [{ prop: 'Score', order: 'desc' }];
    const pages = await readAll((offset) => request('POST', path, { sorts, offset }));
    expect(pages.map((page) => [page.rows.length, page.nextOffset])).toEqual([
      [200, 200],
      [200, 400],
      [1, null],
    ]);
    expect(new Set(pages.flatMap((page) => page.rows.map((row) => row.id))).size).toBe(401);
    const beyond = await request('POST', path, { limit: 1, offset: 1_000_000 });
    expect(beyond.json).toEqual({ rows: [], nextOffset: null });
  });

  it('applies all five sorts, each one only to the ties of those before it', async () => {
    const row = (Name: string, Score: number, Done: boolean, Kind: string, Day: string) => ({
      Name,
      Notes: 'same',
      Score,
      Done,
      Kind,
      Day,
    });
    const { store, ws, ds } = await seeded([
      row('6', 2, false, 'a', '2026-01-01'),
      row('2', 1, true, 'b', '2026-01-01'),
      row('4', 1, true, 'a', '2026-01-02'),
      row('1', 1, false, 'a', '2026-01-09'),
      row('5', 1, true, 'a', '2026-01-02'),
      row('3', 1, true, 'a', '2026-01-01'),
    ]);
    const request = await serve(store);
    const sorts = [
      { prop: 'Score', order: 'asc' },
      { prop: 'Done', order: 'asc' },
      { prop: 'Kind', order: 'desc' },
      { prop: 'Day', order: 'asc' },
      { prop: 'Name', order: 'desc' },
    ];
    const res = await request('POST', source(ws, ds) + '/rows/query', { sorts });
    const { rows } = res.json as ListRowsResult;
    expect(rows.map((r) => r.values['Name']).join('')).toBe('123546');
  });

  it('rejects every invalid body before the store is called', async () => {
    const { store, ws, ds } = await seeded();
    const queryRows = vi.fn(store.queryRows);
    const request = await serve({ ...store, queryRows });
    const path = source(ws, ds) + '/rows/query';
    const numbers = [0, -1, 1.5, 201, '5', null, true, [1]];
    const bodies: unknown[] = [
      ...BAD_CONFIGS,
      ...numbers.map((limit) => ({ limit })),
      ...numbers
        .slice(1)
        .filter((n) => n !== 201)
        .map((offset) => ({ offset })),
      { offset: 1_000_001 },
      { filter: [] },
      { filters: [], sorts: [], name: 'x' },
      { config: {} },
      { limit: 5, Limit: 5 },
      [],
      'null',
      '"text"',
      '{"filters":',
      ' ',
      '',
    ];
    for (const body of bodies) {
      const label = JSON.stringify(body);
      const res = await request('POST', path, body);
      expect([res.status, res.code], label).toEqual([400, 'invalid_body']);
    }
    const missing = await request('POST', path);
    expect([missing.status, missing.code]).toEqual([400, 'invalid_body']);
    for (const query of ['?limit=5', '?sortProp=Name', '?x']) {
      const res = await request('POST', path + query, {});
      expect([res.status, res.code], query).toEqual([400, 'invalid_query']);
    }
    expect(queryRows).not.toHaveBeenCalled();
    expect((await request('POST', path, 'x'.repeat(1_048_577))).code).toBe('payload_too_large');
  });

  it('rejects what does not fit the columns before a row is read, like a new view', async () => {
    const memory = await seeded();
    const postgres = fakePostgres();
    const root = source(memory.ws, memory.ds);
    const [onMemory, onPostgres] = [await serve(memory.store), await serve(postgres.store)];
    for (const config of [...BAD_FOR_COLUMNS, ...BAD_CONFIGS]) {
      const label = JSON.stringify(config);
      const results = [
        await onMemory('POST', root + '/rows/query', config),
        await onPostgres('POST', root + '/rows/query', config),
        await onMemory('POST', root + '/views', { name: 'V', config }),
      ];
      expect(
        results.map((r) => [r.status, r.code]),
        label,
      ).toEqual(results.map(() => [400, 'invalid_body']));
    }
    expect(postgres.rowQueries()).toEqual([]);
    expect(postgres.state.queries.at(-1)?.sql).toBe('ROLLBACK');
  });

  it('reports the fault of a view config first when the page is wrong too', async () => {
    const { store, ws, ds } = await seeded();
    const request = await serve(store);
    const root = source(ws, ds);
    for (const config of BAD_CONFIGS) {
      const label = JSON.stringify(config);
      const view = await request('POST', root + '/views', { name: 'V', config });
      expect(view.code, label).toBe('invalid_body');
      for (const page of [{ limit: '5' }, { limit: 0 }, { offset: null }, { offset: -1 }]) {
        const query = await request('POST', root + '/rows/query', { ...config, ...page });
        expect([query.status, query.json], label).toEqual([400, view.json]);
      }
    }
  });

  it('checks a query again when a store is called directly', async () => {
    const memory = await seeded();
    const { filters, sorts } = { filters: [], sorts: [] };
    for (const store of [memory.store, fakePostgres().store])
      for (const page of [
        { limit: 0, offset: 0 },
        { limit: 201, offset: 0 },
        { limit: 1, offset: -1 },
        { limit: 1, offset: Number.NaN },
      ])
        await expect(
          store.queryRows?.(USER, memory.ws, memory.ds, { filters, sorts, page }),
        ).rejects.toMatchObject({ code: 'invalid_body' });
  });
});

describe('access and errors of POST /rows/query', () => {
  it('answers in the same order and with the same errors as GET /rows', async () => {
    const { store, ws, ds, db } = await seeded();
    const request = await serve(store);
    const [open, closed] = [source(ws, ds), source(ws, randomUUID())];
    // Pairs of the same mistake: one that needs no columns, one that does, and none.
    const mistakes = [
      [{ limit: 0 }, '?limit=0', 'invalid_body', 'invalid_query'],
      [
        { sorts: [{ prop: 'Gone', order: 'asc' }] },
        '?sortProp=Gone&order=asc',
        'invalid_body',
        'invalid_query',
      ],
      [{}, '', undefined, undefined],
    ] as const;
    const compare = async (path: string, token: string) => {
      const seen: unknown[] = [];
      for (const [body, query, bodyCode, queryCode] of mistakes) {
        const post = await request('POST', path + '/rows/query', body, token);
        const get = await request('GET', path + '/rows' + query, undefined, token);
        expect(post.status).toBe(get.status);
        expect(post.code === bodyCode ? queryCode : post.code).toBe(get.code);
        seen.push(post.code ?? post.status);
      }
      return seen;
    };
    const all = (code: string) => [code, code, code];
    expect(await compare(open, '')).toEqual(all('invalid_token'));
    expect(await compare(source('bad', ds), TOKEN)).toEqual(all('invalid_workspace_id'));
    expect(await compare(source(ws, 'bad'), TOKEN)).toEqual(all('invalid_data_source_id'));
    expect(await compare(open, STRANGER_TOKEN)).toEqual([
      'invalid_body',
      'workspace_not_found',
      'workspace_not_found',
    ]);
    const notFound = ['invalid_body', 'data_source_not_found', 'data_source_not_found'];
    expect(await compare(closed, TOKEN)).toEqual(notFound);
    expect(await compare(open, TOKEN)).toEqual(['invalid_body', 'invalid_body', 200]);
    const before = store.snapshot();
    for (const [level, expected] of [
      ['none', notFound],
      ['read', ['invalid_body', 'invalid_body', 200]],
      ['comment', ['invalid_body', 'invalid_body', 200]],
    ] as const) {
      await store.putDatabaseGrant?.(USER, ws, db, READER, level);
      expect(await compare(open, READER_TOKEN), level).toEqual(expected);
    }
    expect(store.snapshot()).toEqual(before);
  });

  it('reads in one transaction and binds the caller for the page level of each row', async () => {
    const { store, state } = fakePostgres();
    const request = await serve(store);
    const res = await request('POST', source(randomUUID(), randomUUID()) + '/rows/query', {});
    expect(res.status).toBe(200);
    const sql = state.queries.map((q) => q.sql);
    expect([sql[0], ...sql.slice(2, 5), sql.at(-1)]).toEqual([
      'BEGIN',
      MEMBERSHIP_SQL,
      DATA_SOURCE_ID_SQL,
      DATA_SOURCE_PROPERTIES_SQL,
      'COMMIT',
    ]);
    expect(sql).toHaveLength(7);
    expect(sql[5]).toContain(' AND r.page_id NOT IN ');
    expect(state.queries[5]?.params.slice(2)).toEqual([201, 0, USER]);
  });

  it('is not a row ID, and leaves the routes of single rows alone', async () => {
    const { store, ws, ds } = await seeded();
    const getRow = vi.fn(store.getRow);
    const request = await serve({ ...store, getRow });
    const rowsPath = source(ws, ds) + '/rows';
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
      const body = method === 'GET' ? undefined : {};
      const res = await request(method, rowsPath + '/query', body);
      expect([res.status, res.allow, res.code]).toEqual([405, 'POST', 'method_not_allowed']);
    }
    for (const id of ['querys', 'Query', '%71uery', 'query%20']) {
      const res = await request('GET', rowsPath + '/' + id);
      expect([res.status, res.code], id).toEqual([400, 'invalid_body']);
    }
    expect(getRow).not.toHaveBeenCalled();
    const [row] = (await store.listRows(USER, ws, ds, {})).rows;
    const found = await request('GET', rowsPath + '/' + String(row?.id));
    expect([found.status, found.json]).toEqual([200, row]);
    const absent = await request('GET', rowsPath + '/' + randomUUID());
    expect([absent.status, absent.code]).toEqual([404, 'row_not_found']);
    const posted = await request('POST', rowsPath + '/' + String(row?.id), {});
    expect([posted.status, posted.allow]).toEqual([405, 'GET, PATCH, DELETE']);
  });

  it('answers 404 data_source_not_found when a custom store has no queryRows', async () => {
    const { store, ws, ds } = await seeded();
    const { createDatabase, addRow, listRows } = store;
    const request = await serve({ createDatabase, addRow, listRows });
    const res = await request('POST', source(ws, ds) + '/rows/query', {});
    expect([res.status, res.code]).toEqual([404, 'data_source_not_found']);
  });
});
