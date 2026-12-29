import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import {
  buildRowCountSql,
  buildViewRowsSql,
  validateStoredViewRowsQuery,
} from '../src/database-rows';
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

const USER = resolveStubUserId('count-alice');
const READER = resolveStubUserId('count-bob');
const TOKEN = 'Bearer stub:count-alice';
const READER_TOKEN = 'Bearer stub:count-bob';
const STRANGER_TOKEN = 'Bearer stub:count-carol';
const TYPES = new Map<string, string>(QUERY_PROPS.map(({ name, type }) => [name, type]));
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
  const { id: db, dataSourceId: ds } = await store.createDatabase(USER, ws, {
    title: 'D',
    properties,
  });
  for (const values of rows) await store.addRow(USER, ws, ds, values);
  const addView = async (config: unknown = {}): Promise<string> => {
    const view = await store.createView?.(USER, ws, ds, { name: randomUUID(), config });
    if (view === undefined) throw new Error('createView missing');
    return view.id;
  };
  return { store, ws, ds, db, addView, root: source(ws, ds) };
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

/** A Postgres store with one view, whose database answers every count with `state.count`. */
function fakePostgres() {
  const state: { config: unknown; count: unknown; queries: { sql: string; params: unknown[] }[] } =
    { config: {}, count: 1234, queries: [] };
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      state.queries.push({ sql, params });
      if (sql === MEMBERSHIP_SQL || sql === DATA_SOURCE_ID_SQL) return { rows: [{ id: 'x' }] };
      if (sql === DATA_SOURCE_PROPERTIES_SQL) return { rows: QUERY_PROPS };
      if (sql === SELECT_VIEW_SQL) return { rows: [{ id: params[2], config: state.config }] };
      return { rows: sql.startsWith('SELECT count(*)') ? [{ count: state.count }] : [] };
    },
    release: () => undefined,
  };
  const store = createPostgresDatabaseRowsStore({
    pool: { connect: async () => client } as unknown as Pool,
  });
  const onRows = () => state.queries.filter((q) => q.sql.includes(' FROM rows r '));
  return { store, state, onRows };
}

function source(ws: string, ds: string): string {
  return `/v1/workspaces/${ws}/data-sources/${ds}`;
}

describe('row counts', () => {
  it('counts without a filter, with several, and for a view with the same config', async () => {
    const { store, addView, root } = await seeded();
    const request = await serve(store);
    for (const { title, config, matches } of QUERY_CASES) {
      const { filters } = config;
      const body = filters === undefined ? {} : { filters };
      const posted = await request('POST', root + '/rows/count', body);
      expect([posted.status, posted.json], title).toEqual([200, { count: matches.length }]);
      const viewed = await request('GET', `${root}/views/${await addView(config)}/rows/count`);
      expect([viewed.status, viewed.json], title).toEqual([200, { count: matches.length }]);
    }
  });

  it('counts an empty table as zero', async () => {
    const { store, addView, root } = await seeded([]);
    const request = await serve(store);
    const filters = [{ prop: 'Notes', op: 'is_empty' }];
    for (const body of [{}, { filters: [] }, { filters }])
      expect((await request('POST', root + '/rows/count', body)).json).toEqual({ count: 0 });
    const view = await addView({ filters });
    expect((await request('GET', `${root}/views/${view}/rows/count`)).json).toEqual({ count: 0 });
  });

  it('is not capped at the size of a page', async () => {
    const { store, addView, root } = await seeded(
      Array.from({ length: 405 }, (_, i) => ({ Name: 'r' + String(i), Score: i % 2 })),
    );
    const request = await serve(store);
    const filters = [{ prop: 'Score', op: 'eq', value: '0' }];
    expect((await request('POST', root + '/rows/count', {})).json).toEqual({ count: 405 });
    expect((await request('POST', root + '/rows/count', { filters })).json).toEqual({ count: 203 });
    const view = await addView({ filters });
    const counted = await request('GET', `${root}/views/${view}/rows/count`);
    expect(counted.json).toEqual({ count: 203 });
    let read = 0;
    for (let offset: number | null = 0; offset !== null;) {
      const page = await request('POST', root + '/rows/query', { filters, offset });
      const { rows, nextOffset = null } = page.json as ListRowsResult;
      read += rows.length;
      offset = nextOffset;
    }
    expect(read).toBe(203);
  });

  it('answers 400 invalid_query for a stale view config, like the rows of the view', async () => {
    const stale: readonly object[] = [
      { filters: [{ prop: 'Gone', op: 'eq', value: 'x' }] },
      { filters: [{ prop: 'Score', op: 'contains', value: '1' }] },
      { filters: 'all' },
      { sorts: [{ prop: 'Gone', order: 'asc' }] },
    ];
    const root = source(randomUUID(), randomUUID());
    const postgres = fakePostgres();
    const onPostgres = await serve(postgres.store);
    for (const config of stale) {
      postgres.state.config = config;
      const path = `${root}/views/${randomUUID()}/rows`;
      const [rows, count] = [
        await onPostgres('GET', path),
        await onPostgres('GET', path + '/count'),
      ];
      expect([count.status, count.code], JSON.stringify(config)).toEqual([400, 'invalid_query']);
      expect(count.json).toEqual(rows.json);
    }
    expect(postgres.onRows()).toEqual([]);
  });
});

describe('SQL of a count', () => {
  it('has the conditions of the row query and binds the reader last', () => {
    for (const { title, config } of QUERY_CASES) {
      const { filters } = validateStoredViewRowsQuery(TYPES, config);
      const count = buildRowCountSql('ws', 'ds', filters, USER);
      const rows = buildViewRowsSql('ws', 'ds', { filters, sorts: [] }, USER);
      const conditions = (sql: string) => sql.slice(sql.indexOf(' FROM rows r '));
      expect(conditions(count.sql) + ' ORDER BY r.id ASC LIMIT 200', title).toBe(
        conditions(rows.sql),
      );
      expect(count.sql.startsWith('SELECT count(*)::int AS count FROM rows r '), title).toBe(true);
      expect(count.sql).toContain(' AND r.page_id NOT IN ');
      expect(count.params, title).toEqual(rows.params);
      expect(count.params.at(-1)).toBe(USER);
    }
  });

  it('is one statement in the transaction of the access checks, without reading rows', async () => {
    const { store, state, onRows } = fakePostgres();
    const request = await serve(store);
    const root = source(randomUUID(), randomUUID());
    const checks = [MEMBERSHIP_SQL, DATA_SOURCE_ID_SQL, DATA_SOURCE_PROPERTIES_SQL];
    const view = `/views/${randomUUID()}`;
    for (const [method, path, more] of [
      ['POST', '/rows/count', []],
      ['GET', view + '/rows/count', [SELECT_VIEW_SQL]],
    ] as const) {
      state.queries = [];
      const res = await request(method, root + path, method === 'POST' ? {} : undefined);
      expect([res.status, res.json]).toEqual([200, { count: 1234 }]);
      const sql = state.queries.map((q) => q.sql);
      expect([sql[0], ...sql.slice(2, -2), sql.at(-1)]).toEqual([
        'BEGIN',
        ...checks,
        ...more,
        'COMMIT',
      ]);
      expect(onRows().map((q) => q.sql.slice(0, 15))).toEqual(['SELECT count(*)']);
    }
  });

  it('fails instead of inventing a number when the database gives none', async () => {
    const { store, state } = fakePostgres();
    state.count = null;
    await expect(
      store.countRows?.(USER, randomUUID(), randomUUID(), { filters: [] }),
    ).rejects.toThrow('Expected a row count');
    expect(state.queries.at(-1)?.sql).toBe('ROLLBACK');
  });
});

describe('access and errors of a count', () => {
  it('rejects every body but an object with filters before the store is called', async () => {
    const { store, root } = await seeded();
    const countRows = vi.fn(store.countRows);
    const request = await serve({ ...store, countRows });
    const path = root + '/rows/count';
    const bodies: unknown[] = [
      { sorts: [] },
      { limit: 10 },
      { offset: 0 },
      { filters: [], sorts: [] },
      { filters: [], viewId: randomUUID() },
      { filter: [] },
      { filters: null },
      { filters: {} },
      { filters: [{ prop: 'Notes', op: 'eq' }] },
      { filters: [{ prop: 'Score', op: 'eq', value: 3 }] },
      { filters: Array.from({ length: 21 }, () => ({ prop: 'Notes', op: 'is_empty' })) },
      [],
      'null',
      '{"filters":',
      '',
    ];
    for (const body of bodies) {
      const res = await request('POST', path, body);
      expect([res.status, res.code], JSON.stringify(body)).toEqual([400, 'invalid_body']);
    }
    for (const query of ['?limit=5', '?filterProp=Name', '?x']) {
      const res = await request('POST', path + query, {});
      expect([res.status, res.code], query).toEqual([400, 'invalid_query']);
    }
    expect(countRows).not.toHaveBeenCalled();
  });

  it('answers like rows/query in the same order', async () => {
    const { store, ws, ds, db, root } = await seeded();
    await store.putDatabaseGrant?.(USER, ws, db, READER, 'none');
    const request = await serve(store);
    const unknownColumn = { filters: [{ prop: 'Gone', op: 'eq', value: 'x' }] };
    const expected = [
      [root, '', 'invalid_token', 'invalid_token'],
      [source('bad', ds), TOKEN, 'invalid_workspace_id', 'invalid_workspace_id'],
      [source(ws, 'bad'), TOKEN, 'invalid_data_source_id', 'invalid_data_source_id'],
      [root, STRANGER_TOKEN, 'workspace_not_found', 'workspace_not_found'],
      [source(ws, randomUUID()), TOKEN, 'data_source_not_found', 'data_source_not_found'],
      [root, READER_TOKEN, 'data_source_not_found', 'data_source_not_found'],
      [root, TOKEN, undefined, 'invalid_body'],
    ] as const;
    for (const [path, token, plain, column] of expected)
      for (const [body, code] of [
        [{}, plain],
        [unknownColumn, column],
      ] as const) {
        const count = await request('POST', path + '/rows/count', body, token);
        const query = await request('POST', path + '/rows/query', body, token);
        expect([count.status, count.code]).toEqual([query.status, code]);
        if (code !== undefined) expect(count.json).toEqual(query.json);
      }
    await store.putDatabaseGrant?.(USER, ws, db, READER, 'read');
    const reader = await request('POST', root + '/rows/count', {}, READER_TOKEN);
    expect(reader.json).toEqual({ count: QUERY_ROWS.length });
  });

  it('answers for a view like the rows of the view, and takes no query parameter', async () => {
    const { store, ws, ds, db, addView, root } = await seeded();
    await store.putDatabaseGrant?.(USER, ws, db, READER, 'none');
    const countRows = vi.fn(store.countRows);
    const request = await serve({ ...store, countRows });
    const view = await addView();
    for (const [base, id, token, code] of [
      [root, view, '', 'invalid_token'],
      [source('bad', ds), view, TOKEN, 'invalid_workspace_id'],
      [source(ws, 'bad'), view, TOKEN, 'invalid_data_source_id'],
      [root, 'bad', TOKEN, 'invalid_body'],
      [root, view, STRANGER_TOKEN, 'workspace_not_found'],
      [root, view, READER_TOKEN, 'data_source_not_found'],
      [source(ws, randomUUID()), view, TOKEN, 'data_source_not_found'],
      [root, randomUUID(), TOKEN, 'view_not_found'],
    ] as const) {
      const path = `${base}/views/${id}/rows`;
      const count = await request('GET', path + '/count', undefined, token);
      const rows = await request('GET', path, undefined, token);
      expect(count.code).toBe(code);
      expect([count.status, count.json]).toEqual([rows.status, rows.json]);
    }
    countRows.mockClear();
    for (const query of ['?limit=5', '?offset=0', '?x=1', '?x']) {
      const res = await request('GET', `${root}/views/${view}/rows/count${query}`);
      expect([res.status, res.code], query).toEqual([400, 'invalid_query']);
    }
    expect(countRows).not.toHaveBeenCalled();
  });

  it('allows one method per route and is not a row ID', async () => {
    const { store, addView, root } = await seeded();
    const getRow = vi.fn(store.getRow);
    const request = await serve({ ...store, getRow });
    const view = `${root}/views/${await addView()}/rows/count`;
    for (const [path, allow, others] of [
      [root + '/rows/count', 'POST', ['GET', 'PUT', 'PATCH', 'DELETE']],
      [view, 'GET', ['POST', 'PUT', 'PATCH', 'DELETE']],
    ] as const)
      for (const method of others) {
        const res = await request(method, path, method === 'GET' ? undefined : {});
        expect([res.status, res.allow, res.code]).toEqual([405, allow, 'method_not_allowed']);
      }
    expect(getRow).not.toHaveBeenCalled();
  });

  it('answers 404 data_source_not_found when a custom store has no countRows', async () => {
    const { store, addView, root } = await seeded();
    const view = await addView();
    const { createDatabase, addRow, listRows, queryRows, listViewRows } = store;
    const custom = { createDatabase, addRow, listRows, ...(queryRows ? { queryRows } : {}) };
    const request = await serve({ ...custom, ...(listViewRows ? { listViewRows } : {}) });
    for (const res of [
      await request('POST', root + '/rows/count', {}),
      await request('GET', `${root}/views/${view}/rows/count`),
    ])
      expect([res.status, res.code]).toEqual([404, 'data_source_not_found']);
  });
});
