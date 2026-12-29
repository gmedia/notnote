import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import type { DatabaseRowDto, DatabaseRowsStore, RowValues } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  createPostgresDatabaseRowsStore,
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  LOCK_ROWS_SQL,
  PAGE_CHAINS_SQL,
  PAGES_WITH_CHILDREN_SQL,
  SHARE_DATA_SOURCE_SQL,
  SYNC_ROW_PAGE_TITLE_SQL,
  UPDATE_ROW_VALUES_SQL,
} from '../src/postgres-database-rows-store';
import { DELETE_PAGE_SQL, LOCK_WORKSPACE_SQL, MEMBERSHIP_SQL } from '../src/postgres-store';
import { createApiServer } from '../src/server';

type Reply = { status: number; headers: Headers; text: string; json: unknown };
type Call = (method: string, path: string, body?: unknown, user?: string) => Promise<Reply>;
const ALICE = resolveStubUserId('alice');
const BOB = resolveStubUserId('bob');
const servers: Server[] = [];
const PROPS = [
  { name: 'Name', type: 'title' as const },
  { name: 'Score', type: 'number' as const },
];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function serve(databaseRowsStore: DatabaseRowsStore): Promise<Call> {
  const server = createApiServer({ databaseRowsStore });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  return async (method, path, body, user = 'alice') => {
    const res = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: user === '' ? {} : { authorization: 'Bearer stub:' + user },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const text = await res.text();
    const json: unknown = text === '' ? undefined : JSON.parse(text);
    return { status: res.status, headers: res.headers, text, json };
  };
}

const source = (ws: string, ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}`;
const errorOf = (r: Reply) =>
  (r.json as { error: { code: string; message: string; index?: number } }).error;
/** The answer of the endpoint for one row, with the position of the item added. */
const withIndex = (single: Reply, index: number) => ({ error: { ...errorOf(single), index } });

async function seed(count = 4) {
  const ws = randomUUID();
  const store = createInMemoryDatabaseRowsStore({ workspaces: [{ id: ws, memberIds: [ALICE] }] });
  const made = await store.createDatabase(ALICE, ws, { title: 'A', properties: PROPS });
  const other = await store.createDatabase(ALICE, ws, { title: 'B', properties: PROPS });
  const rows: DatabaseRowDto[] = [];
  for (let i = 0; i < count; i += 1)
    rows.push(await store.addRow(ALICE, ws, made.dataSourceId, { Name: 'row ' + i, Score: i }));
  const foreign = await store.addRow(ALICE, ws, other.dataSourceId, { Name: 'foreign' });
  const src = source(ws, made.dataSourceId);
  return { ws, ds: made.dataSourceId, src, store, rows, foreign, call: await serve(store) };
}
const idAt = (rows: readonly DatabaseRowDto[], index: number): string => {
  const row = rows[index];
  if (row === undefined) throw new Error('Expected a row');
  return row.id;
};

describe('bulk row changes over HTTP (in-memory)', () => {
  it('updates rows in the order of the request and the titles of their pages', async () => {
    const { src, store, rows, call } = await seed();
    const reply = await call('POST', src + '/bulk-rows/update', {
      items: [
        { rowId: idAt(rows, 2).toUpperCase(), values: { Name: 'renamed' } },
        { rowId: idAt(rows, 0), values: { Score: 50 } },
      ],
    });
    expect(reply.status).toBe(200);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    expect(reply.json).toEqual({
      rows: [
        { ...rows[2], values: { Name: 'renamed', Score: 2 } },
        { ...rows[0], values: { Name: 'row 0', Score: 50 } },
      ],
    });
    const { pages } = store.snapshot();
    expect(pages.map((page) => page.title)).toEqual([
      'row 0',
      'row 1',
      'renamed',
      'row 3',
      'foreign',
    ]);
    expect((await call('GET', src + '/rows/' + idAt(rows, 1))).json).toEqual(rows[1]);
  });

  it('deletes rows with their pages and answers with an empty body', async () => {
    const { src, store, rows, foreign, call } = await seed();
    const rowIds = [idAt(rows, 3), idAt(rows, 1).toUpperCase()];
    const reply = await call('POST', src + '/bulk-rows/delete', { rowIds });
    expect([reply.status, reply.text]).toEqual([204, '']);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    const left = [rows[0], rows[2], foreign];
    const snapshot = store.snapshot();
    expect(snapshot.rows.map((row) => row.id)).toEqual(left.map((row) => row?.id));
    expect(snapshot.pages.map((page) => page.id)).toEqual(left.map((row) => row?.pageId));
  });

  it('takes 1 to 50 items and rejects every wrong shape before anything is written', async () => {
    const { src, store, rows, call } = await seed(51);
    const before = store.snapshot();
    const [a, b] = [idAt(rows, 0), idAt(rows, 1)];
    const ok = { rowId: a, values: { Score: 9 } };
    const patches = rows.map(({ id }) => ({ rowId: id, values: { Score: 9 } }));
    const ids = rows.map(({ id }) => id);
    // The position is known only when one item is wrong, and not when the whole body is.
    const cases: ReadonlyArray<readonly [string, unknown, number | undefined]> = [
      ['update', { items: [] }, undefined],
      ['update', { items: patches }, undefined],
      ['update', { items: { 0: ok } }, undefined],
      ['update', { items: [ok], extra: 1 }, undefined],
      ['update', { rowIds: [a] }, undefined],
      ['update', {}, undefined],
      ['update', [ok], undefined],
      ['update', '{broken', undefined],
      ['update', '', undefined],
      ['update', { items: [ok, null] }, 1],
      ['update', { items: [ok, { rowId: b }] }, 1],
      ['update', { items: [ok, { values: { Score: 1 } }] }, 1],
      ['update', { items: [ok, { rowId: b, values: { Score: 1 }, extra: 1 }] }, 1],
      ['update', { items: [ok, { rowId: 'x', values: { Score: 1 } }] }, 1],
      ['update', { items: [ok, { rowId: b, values: {} }] }, 1],
      ['update', { items: [ok, { rowId: b, values: [] }] }, 1],
      ['update', { items: [ok, { ...ok, rowId: a.toUpperCase() }] }, 1],
      ['delete', { rowIds: [] }, undefined],
      ['delete', { rowIds: ids }, undefined],
      ['delete', { rowIds: a }, undefined],
      ['delete', { rowIds: [a], extra: 1 }, undefined],
      ['delete', { items: [a] }, undefined],
      ['delete', [a], undefined],
      ['delete', '{broken', undefined],
      ['delete', { rowIds: [a, 7] }, 1],
      ['delete', { rowIds: [a, 'x'] }, 1],
      ['delete', { rowIds: [a, b, a.toUpperCase()] }, 2],
    ];
    for (const [change, body, index] of cases) {
      const reply = await call('POST', `${src}/bulk-rows/${change}`, body);
      const label = change + ' ' + JSON.stringify(body).slice(0, 120);
      expect([reply.status, errorOf(reply).code], label).toEqual([400, 'invalid_body']);
      expect(errorOf(reply).index, label).toBe(index);
    }
    expect(store.snapshot()).toEqual(before);

    const fifty = { items: patches.slice(0, 50) };
    expect((await call('POST', src + '/bulk-rows/update', fifty)).status).toBe(200);
    const deleted = await call('POST', src + '/bulk-rows/delete', { rowIds: ids.slice(0, 50) });
    expect(deleted.status).toBe(204);
    expect(store.snapshot().rows.map((row) => row.values)).toEqual([
      { Name: 'row 50', Score: 50 },
      { Name: 'foreign' },
    ]);
  });

  it('changes nothing when the last item fails and answers like the endpoint for one row', async () => {
    const { src, store, rows, foreign, call } = await seed();
    const before = store.snapshot();
    const good = [0, 1].map((i) => ({ rowId: idAt(rows, i), values: { Name: 'lost' } }));
    const failing: ReadonlyArray<readonly [string, RowValues, number]> = [
      [randomUUID(), { Score: 1 }, 404],
      [foreign.id, { Score: 1 }, 404],
      [idAt(rows, 2), { Score: 'text' }, 400],
      [idAt(rows, 2), { Unknown: 1 }, 400],
      [idAt(rows, 2), { Name: '' }, 400],
    ];
    for (const [rowId, values, status] of failing) {
      const single = await call('PATCH', src + '/rows/' + rowId, { values });
      const items = [...good, { rowId, values }];
      const bulk = await call('POST', src + '/bulk-rows/update', { items });
      expect([single.status, bulk.status]).toEqual([status, status]);
      expect(bulk.json).toEqual(withIndex(single, 2));
    }
    for (const rowId of [randomUUID(), foreign.id]) {
      const single = await call('DELETE', src + '/rows/' + rowId);
      const rowIds = [idAt(rows, 0), rowId, randomUUID()];
      const bulk = await call('POST', src + '/bulk-rows/delete', { rowIds });
      expect(bulk.status).toBe(404);
      expect(bulk.json).toEqual(withIndex(single, 1));
    }
    expect(store.snapshot()).toEqual(before);
  });

  it('applies auth, path, membership and database access like the other row routes', async () => {
    const { ws, ds, src, store, rows, call } = await seed();
    const before = store.snapshot();
    const bodies = [
      ['update', { items: [{ rowId: idAt(rows, 0), values: { Score: 9 } }] }],
      ['delete', { rowIds: [idAt(rows, 0)] }],
    ] as const;
    for (const [change, body] of bodies) {
      const path = '/bulk-rows/' + change;
      const outcomes = [
        await call('POST', src + path, body, ''),
        await call('POST', source('bad', ds) + path, body),
        await call('POST', source(ws, 'bad') + path, body),
        await call('POST', source(ws, randomUUID()) + path, body),
        await call('POST', src + path, body, 'bob'),
        await call('POST', src + path, {}, 'bob'),
      ].map((reply) => [reply.status, errorOf(reply).code, errorOf(reply).index]);
      expect(outcomes).toEqual([
        [401, 'invalid_token', undefined],
        [400, 'invalid_workspace_id', undefined],
        [400, 'invalid_data_source_id', undefined],
        [404, 'data_source_not_found', undefined],
        [404, 'workspace_not_found', undefined],
        [404, 'workspace_not_found', undefined],
      ]);
      const wrongMethod = await call('PATCH', src + path, body);
      expect([wrongMethod.status, wrongMethod.headers.get('allow')]).toEqual([405, 'POST']);
    }
    expect((await call('POST', src + '/bulk-rows/other', {})).status).toBe(404);
    expect(store.snapshot()).toEqual(before);
  });

  it('answers 404 data_source_not_found for a custom store without the methods', async () => {
    const { src, store, rows } = await seed();
    const { createDatabase, addRow, listRows } = store;
    const call = await serve({ createDatabase, addRow, listRows });
    const items = [{ rowId: idAt(rows, 0), values: { Score: 9 } }];
    for (const reply of [
      await call('POST', src + '/bulk-rows/update', { items }),
      await call('POST', src + '/bulk-rows/delete', { rowIds: [idAt(rows, 0)] }),
    ])
      expect([reply.status, errorOf(reply).code]).toEqual([404, 'data_source_not_found']);
  });
});

type FakeRow = { id: string; pageId: string; level?: string; children?: boolean };

/** Rows with the IDs `...01`, `...02` and so on. `database` is the level after the locks. */
function fakePostgres(rows: readonly FakeRow[], database: string | null = null) {
  const queries: { sql: string; params: readonly unknown[] }[] = [];
  const byPage = new Map(rows.map((row) => [row.pageId, row]));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const answer = (sql: string, params: readonly unknown[]): readonly object[] => {
    const listed = (at: number) => params[at] as readonly string[];
    const stored = ({ id, pageId }: FakeRow, values: unknown = { Name: 'old', Score: 1 }) => ({
      id,
      page_id: pageId,
      values,
    });
    switch (sql) {
      case MEMBERSHIP_SQL:
      case DATA_SOURCE_ID_SQL:
        return [{ id: params[1] }];
      case DATA_SOURCE_PROPERTIES_SQL:
        return PROPS;
      case LOCK_ROWS_SQL:
        return rows.filter((row) => listed(2).includes(row.id)).map((row) => stored(row));
      case PAGE_CHAINS_SQL:
        return listed(1).map((page_id) => {
          const level = byPage.get(page_id)?.level ?? null;
          const own = { page_id, depth: 0, level, database_level: database };
          return { page_id, page_chain: [own] };
        });
      case PAGES_WITH_CHILDREN_SQL:
        return listed(1)
          .filter((id) => byPage.get(id)?.children === true)
          .map((parent_id) => ({ parent_id }));
      case UPDATE_ROW_VALUES_SQL: {
        const row = byId.get(String(params[2]));
        return row === undefined ? [] : [stored(row, JSON.parse(String(params[3])))];
      }
      default:
        return [];
    }
  };
  const client = {
    query: async (sql: string, params: readonly unknown[] = []) => {
      queries.push({ sql, params });
      return { rows: answer(sql, params) };
    },
    release: () => undefined,
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = createPostgresDatabaseRowsStore({ pool }) as Required<DatabaseRowsStore>;
  const isWrite = (sql: string) =>
    [UPDATE_ROW_VALUES_SQL, SYNC_ROW_PAGE_TITLE_SQL, DELETE_PAGE_SQL].includes(sql);
  return {
    store,
    queries,
    writes: () => queries.filter((query) => isWrite(query.sql)),
    checks: () =>
      queries.map((query) => query.sql).filter((sql) => !isWrite(sql) && sql.includes(' ')),
  };
}

const [WS, DS] = [randomUUID(), randomUUID()];
const fakeRow = (n: number, extra: Omit<FakeRow, 'id' | 'pageId'> = {}): FakeRow => {
  const end = '-0000-4000-8000-' + String(n).padStart(12, '0');
  return { id: '00000000' + end, pageId: 'aaaaaaaa' + end, ...extra };
};

describe('bulk row changes on Postgres (fake pool)', () => {
  const rows = Array.from({ length: 50 }, (_, i) => fakeRow(i + 1));
  const reversed = [...rows].reverse();
  const patch = (row: FakeRow, values: RowValues = { Score: 2 }) => ({ rowId: row.id, values });

  it('locks rows last and by ID, and checks 50 rows with as many statements as one', async () => {
    expect(LOCK_ROWS_SQL).toMatch(/ ORDER BY id ASC FOR UPDATE$/);
    const rowIds = reversed.map((row) => row.id);
    const setWorkspace = "SELECT set_config('app.workspace_id', $1, true)";
    const access = [DATA_SOURCE_ID_SQL, DATA_SOURCE_PROPERTIES_SQL];

    const update = fakePostgres(rows);
    const items = reversed.map((row) => patch(row));
    const updated = await update.store.bulkUpdateRows(ALICE, WS, DS, { items });
    expect(updated.map((row) => row.id)).toEqual(rowIds);
    const checks = [setWorkspace, MEMBERSHIP_SQL, SHARE_DATA_SOURCE_SQL, ...access];
    expect(update.checks()).toEqual([...checks, LOCK_ROWS_SQL, PAGE_CHAINS_SQL]);
    const one = fakePostgres(rows);
    await one.store.bulkUpdateRows(ALICE, WS, DS, { items: items.slice(0, 1) });
    expect(one.checks()).toEqual(update.checks());

    const removal = fakePostgres(rows);
    await removal.store.bulkDeleteRows(ALICE, WS, DS, { rowIds });
    expect(removal.checks()).toEqual([
      ...[setWorkspace, MEMBERSHIP_SQL, ...access, LOCK_WORKSPACE_SQL],
      ...[LOCK_ROWS_SQL, PAGE_CHAINS_SQL, PAGES_WITH_CHILDREN_SQL],
    ]);
    const pageIds = reversed.map((row) => row.pageId);
    expect(removal.queries.find((q) => q.sql === PAGES_WITH_CHILDREN_SQL)?.params).toEqual([
      WS,
      pageIds,
    ]);
    expect(removal.writes()).toEqual(
      pageIds.map((id) => ({ sql: DELETE_PAGE_SQL, params: [WS, id] })),
    );
    for (const { queries } of [update, one, removal]) expect(queries.at(-1)?.sql).toBe('COMMIT');
  });

  it('writes merged values and the title of a row page only when the title changes', async () => {
    const [a, b] = [fakeRow(1), fakeRow(2)];
    const { store, writes } = fakePostgres([a, b]);
    const items = [patch(b, { Name: 'new' }), patch(a)];
    expect(await store.bulkUpdateRows(ALICE, WS, DS, { items })).toEqual([
      { id: b.id, pageId: b.pageId, values: { Name: 'new', Score: 1 } },
      { id: a.id, pageId: a.pageId, values: { Name: 'old', Score: 2 } },
    ]);
    expect(writes()).toEqual([
      { sql: UPDATE_ROW_VALUES_SQL, params: [WS, DS, b.id, '{"Name":"new","Score":1}'] },
      { sql: SYNC_ROW_PAGE_TITLE_SQL, params: [WS, b.pageId, 'new'] },
      { sql: UPDATE_ROW_VALUES_SQL, params: [WS, DS, a.id, '{"Name":"old","Score":2}'] },
    ]);
  });

  it('writes nothing when an item fails and names only the first one', async () => {
    const [open, hidden, readOnly, parent] = [
      fakeRow(1, { level: 'edit' }),
      fakeRow(2, { level: 'none' }),
      fakeRow(3, { level: 'read' }),
      fakeRow(4, { children: true }),
    ];
    const missing = fakeRow(5);
    const row = (index: number) => ({ code: 'row_not_found', message: 'Row not found', index });
    const forbidden = (index: number) => ({ code: 'forbidden', message: 'Forbidden', index });
    const children = { code: 'page_has_children', message: 'Page has child pages' };
    const stored = [open, hidden, readOnly, parent];
    const cases: ReadonlyArray<readonly [string, readonly FakeRow[], number, object]> = [
      ['update', [open, parent, hidden], 404, row(2)],
      ['update', [open, parent, missing], 404, row(2)],
      ['update', [open, readOnly, hidden], 403, forbidden(1)],
      ['delete', [open, hidden], 404, row(1)],
      ['delete', [open, missing], 404, row(1)],
      ['delete', [open, readOnly, parent], 403, forbidden(1)],
      ['delete', [open, parent, readOnly], 409, { ...children, index: 1 }],
    ];
    for (const [change, wanted, status, error] of cases) {
      const fake = fakePostgres(stored);
      const call = await serve(fake.store);
      const body =
        change === 'update'
          ? { items: wanted.map((item) => patch(item)) }
          : { rowIds: wanted.map((item) => item.id) };
      const reply = await call('POST', `${source(WS, DS)}/bulk-rows/${change}`, body);
      expect([reply.status, reply.json]).toEqual([status, { error }]);
      expect(fake.writes()).toEqual([]);
      expect(fake.queries.at(-1)?.sql).toBe('ROLLBACK');
    }
  });

  it('names no item when the whole database was closed during the wait for the locks', async () => {
    for (const [level, expected] of [
      ['none', { error: { code: 'data_source_not_found', message: 'Not found' } }],
      ['read', { error: 'forbidden' }],
    ] as const) {
      const fake = fakePostgres([fakeRow(1), fakeRow(2)], level);
      const call = await serve(fake.store);
      const rowIds = [fakeRow(1).id, fakeRow(2).id];
      const items = rowIds.map((rowId) => ({ rowId, values: { Score: 2 } }));
      const path = source(WS, DS) + '/bulk-rows/';
      expect((await call('POST', path + 'update', { items })).json).toEqual(expected);
      expect((await call('POST', path + 'delete', { rowIds })).json).toEqual(expected);
      expect(fake.writes()).toEqual([]);
    }
  });

  it('rejects a wrong shape before any row is locked', async () => {
    const { store, queries } = fakePostgres([fakeRow(1)]);
    const twice = [fakeRow(1).id, fakeRow(1).id];
    const items = twice.map((rowId) => ({ rowId, values: { Score: 2 } }));
    const expected = { code: 'invalid_body', index: 1 };
    await expect(store.bulkUpdateRows(BOB, WS, DS, { items })).rejects.toMatchObject(expected);
    await expect(store.bulkDeleteRows(BOB, WS, DS, { rowIds: twice })).rejects.toMatchObject(
      expected,
    );
    expect(queries.map((query) => query.sql)).not.toContain(LOCK_ROWS_SQL);
  });
});
