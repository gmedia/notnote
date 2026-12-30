import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import {
  buildListRowsSql,
  buildRowCountSql,
  buildViewRowsSql,
  rowTimesSql,
  validateListRowsQuery,
  validateRowCountFilters,
  validateStoredViewRowsQuery,
} from '../src/database-rows';
import type { DatabaseRowDto, DatabaseRowsStore } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  INSERT_DATABASE_ROW_SQL,
  INSERT_ROW_PAGE_SQL,
  LOCK_ROWS_SQL,
  PAGE_CHAINS_SQL,
  SELECT_ROW_FOR_UPDATE_SQL,
  SELECT_ROW_SQL,
  SELECT_ROW_WITH_TIMES_SQL,
  UPDATE_ROW_VALUES_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import { CHAIN_GRANTS_CTE_SQL, MEMBERSHIP_SQL } from '../src/postgres-store';
import { createApiServer } from '../src/server';
import {
  TIME_BAD_FILTERS,
  TIME_FILTERS,
  TIME_PROPS,
  TIME_ROWS,
  TIME_SORTS,
} from './row-time-cases';

const USER = resolveStubUserId('times-alice');
const WS = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c13';
const T1 = '2026-04-01T10:00:00.001Z';
const T2 = '2026-04-02T10:00:00.020Z';
const T3 = '2026-04-03T10:00:00.300Z';
const TYPES = new Map<string, string>(TIME_PROPS.map(({ name, type }) => [name, type]));
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** A server with one database. Every read of the clock moves it, so a second read would be seen. */
async function setup() {
  const clock = { time: T1, reads: 0 };
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: WS, memberIds: [USER] }],
    now: () => new Date(Date.parse(clock.time) + 1000 * clock.reads++),
  });
  const at = (time: string): void => void Object.assign(clock, { time, reads: 0 });
  const server: Server = createApiServer({ databaseRowsStore: store });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No TCP address');
  const base = `http://127.0.0.1:${address.port}/v1/workspaces/${WS}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: 'Bearer stub:times-alice' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    const json: unknown = text === '' ? undefined : JSON.parse(text);
    return { status: res.status, json };
  };
  const ok = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const { status, json } = await call(method, path, body);
    expect(status, JSON.stringify(json)).toBeLessThan(300);
    return json;
  };
  const made = await ok('POST', '/databases', { title: 'D', properties: TIME_PROPS });
  const src = '/data-sources/' + (made as { dataSourceId: string }).dataSourceId;
  const add = async (values: object) =>
    (await ok('POST', src + '/rows', { values })) as DatabaseRowDto;
  const rowsOf = async (method: string, path: string, body?: unknown) =>
    ((await ok(method, src + path, body)) as { rows: DatabaseRowDto[] }).rows;
  return { store, at, call, ok, src, add, rowsOf };
}

const times = (row: DatabaseRowDto | undefined) => [row?.values['Created'], row?.values['Edited']];

describe('time columns over HTTP (in-memory)', () => {
  it('answers both times in every endpoint and never stores them', async () => {
    const { store, at, ok, src, add, rowsOf } = await setup();
    const row = await add({ Name: 'a' });
    expect(row.values).toEqual({ Name: 'a', Created: T1, Edited: T1 });

    at(T2);
    const items = [{ values: { Name: 'b' } }, { values: {} }];
    const bulk = await rowsOf('POST', '/bulk-rows', { items });
    expect(bulk.map(times)).toEqual([
      [T2, T2],
      [T2, T2],
    ]);
    const patched = await ok('PATCH', `${src}/rows/${row.id}`, { values: { Name: 'c' } });
    const later = new Date(Date.parse(T2) + 1000).toISOString();
    expect((patched as DatabaseRowDto).values).toEqual({ Name: 'c', Created: T1, Edited: later });

    at(T3);
    const changes = [row, ...bulk].map(({ id }) => ({ rowId: id, values: { Kind: 'x' } }));
    const updated = await rowsOf('POST', '/bulk-rows/update', { items: changes });
    expect(updated.map(times)).toEqual([
      [T1, T3],
      [T2, T3],
      [T2, T3],
    ]);
    const copyTime = '2026-04-04T00:00:00.000Z';
    at(copyTime);
    const copy = (await ok('POST', `${src}/rows/${row.id}/duplicate`)) as DatabaseRowDto;
    expect(copy.values).toEqual({
      Name: 'c (copy)',
      Kind: 'x',
      Created: copyTime,
      Edited: copyTime,
    });

    const all = [...updated, copy].sort((a, b) => (a.id < b.id ? -1 : 1));
    const view = (await ok('POST', src + '/views', { name: 'V' })) as { id: string };
    expect(await rowsOf('GET', '/rows')).toEqual(all);
    expect(await rowsOf('GET', '/rows?limit=50')).toEqual(all);
    expect(await rowsOf('POST', '/rows/query', {})).toEqual(all);
    expect(await rowsOf('GET', `/views/${view.id}/rows`)).toEqual(all);
    for (const one of all) expect(await ok('GET', `${src}/rows/${one.id}`)).toEqual(one);
    for (const { values } of store.snapshot().rows)
      expect(Object.keys(values).filter((name) => TYPES.get(name)?.endsWith('_time'))).toEqual([]);
  });

  it('shows the times of older rows in a column that is added later', async () => {
    const { at, ok, src, add, rowsOf } = await setup();
    await add({ Name: 'a' });
    at(T2);
    const body = { name: 'Again', type: 'created_time' };
    const added = await ok('POST', src + '/properties', body);
    expect(added).toEqual({ ...body, position: 4, config: {} });
    await ok('PATCH', src + '/properties/Edited', { name: 'Changed' });
    const [row] = await rowsOf('GET', '/rows');
    expect(row?.values).toEqual({ Name: 'a', Created: T1, Changed: T1, Again: T1 });
    await ok('DELETE', src + '/properties/Again');
    expect((await rowsOf('GET', '/rows'))[0]?.values).not.toHaveProperty('Again');
  });

  it('refuses every write of a time, names the column, and changes nothing', async () => {
    const { store, call, src, add, rowsOf } = await setup();
    const row = await add({ Name: 'a' });
    const before = store.snapshot();
    for (const name of ['Created', 'Edited'])
      for (const value of [T1, '2026-04-01', '', 5, null]) {
        const values = { Name: 'new', [name]: value };
        const good = { rowId: row.id, values: { Name: 'b' } };
        for (const [method, path, body, index] of [
          ['POST', '/rows', { values }],
          ['POST', '/bulk-rows', { items: [{ values: {} }, { values }] }],
          ['PATCH', '/rows/' + row.id, { values }],
          ['POST', '/bulk-rows/update', { items: [{ ...good, values }] }, 0],
        ] as const) {
          const { status, json } = await call(method, src + path, body);
          const error = { code: 'invalid_body', message: 'Read-only column: ' + name };
          expect([status, json], `${path} ${String(value)}`).toEqual([
            400,
            { error: { ...error, ...(index === undefined ? {} : { index }) } },
          ]);
        }
      }
    expect(store.snapshot()).toEqual(before);
    expect(await rowsOf('GET', '/rows')).toEqual([row]);
  });

  it('filters whole days in UTC and sorts, alike in every endpoint', async () => {
    const { at, call, ok, src, add, rowsOf } = await setup();
    const ids = new Map<string, string>();
    for (const { Name, Created, Edited } of TIME_ROWS) {
      at(Created);
      const row = await add({ Name });
      ids.set(Name, row.id);
      at(Edited);
      await ok('PATCH', `${src}/rows/${row.id}`, { values: { Name } });
    }
    const names = (rows: DatabaseRowDto[]) => rows.map((row) => String(row.values['Name']));
    const saved = async (name: string, config: object) =>
      `/views/${((await ok('POST', src + '/views', { name, config })) as { id: string }).id}/rows`;
    for (const { prop, op, value, matches } of TIME_FILTERS) {
      const label = `${prop} ${op} ${value}`;
      const filters = [{ prop, op, value }];
      const path = await saved(label, { filters });
      const query = new URLSearchParams({ filterProp: prop, op, value }).toString();
      for (const rows of [
        await rowsOf('GET', '/rows?' + query),
        await rowsOf('POST', '/rows/query', { filters }),
        await rowsOf('GET', path),
      ])
        expect(names(rows).sort().join(''), label).toBe(matches);
      const count = { count: matches.length };
      expect(await ok('POST', src + '/rows/count', { filters }), label).toEqual(count);
      expect(await ok('GET', `${src}${path}/count`), label).toEqual(count);
    }
    for (const { prop, order, groups } of TIME_SORTS) {
      const byId = (a: string, b: string) => ((ids.get(a) ?? '') < (ids.get(b) ?? '') ? -1 : 1);
      const expected = groups.flatMap((group) => [...group].sort(byId));
      const path = await saved(`${prop} ${order}`, { sorts: [{ prop, order }] });
      const list = `/rows?sortProp=${prop}&order=${order}`;
      for (const start of [path + '?', list + '&']) {
        const read: string[] = [];
        for (const offset of [0, 2, 4])
          read.push(...names(await rowsOf('GET', `${start}limit=2&offset=${offset}`)));
        expect(read, start).toEqual(expected);
      }
    }
    for (const filter of TIME_BAD_FILTERS) {
      const label = `${filter.op} ${filter.value}`;
      const config = { filters: [filter] };
      const query = new URLSearchParams({ filterProp: filter.prop, ...filter }).toString();
      for (const [method, path, body, code] of [
        ['GET', '/rows?' + query, undefined, 'invalid_query'],
        ['POST', '/rows/query', config, 'invalid_body'],
        ['POST', '/rows/count', config, 'invalid_body'],
        ['POST', '/views', { name: 'Bad', config }, 'invalid_body'],
      ] as const)
        expect(await call(method, src + path, body), label).toMatchObject({
          status: 400,
          json: { error: { code } },
        });
    }
  });

  it('changes the edit time of exactly the rows whose values change', async () => {
    const { at, ok, src, add, rowsOf } = await setup();
    for (const values of [
      { Name: 'x', Kind: 'old' },
      { Name: 'y', Kind: 'other' },
      { Name: 'z' },
    ]) {
      at(T1);
      await add(values);
    }
    const edited = async (time: string, method: string, path: string, body?: unknown) => {
      at(time);
      await ok(method, src + path, body);
      const rows = await rowsOf('POST', '/rows/query', { sorts: [{ prop: 'Name', order: 'asc' }] });
      expect(rows.map((row) => times(row)[0])).toEqual([T1, T1, T1]);
      return rows.map((row) => times(row)[1]);
    };
    const kind = '/properties/Kind';
    const body = { name: 'Other', type: 'last_edited_time' };
    for (const [method, path, change] of [
      ['POST', '/views', { name: 'V' }],
      ['POST', '/properties', body],
      ['PATCH', '/properties/Other', { name: 'Again' }],
      ['DELETE', '/properties/Again', undefined],
    ] as const)
      expect(await edited(T2, method, path, change), path).toEqual([T1, T1, T1]);
    const options = ['new', 'other'].map((name) => ({ name, color: 'red' }));
    const renames = [{ from: 'old', to: 'new' }];
    expect(await edited(T2, 'PUT', kind + '/config', { options, renames })).toEqual([T2, T1, T1]);
    const left = { options: options.slice(0, 1), removeFromRows: true };
    expect(await edited(T3, 'PUT', kind + '/config', left)).toEqual([T2, T3, T1]);
    const T4 = '2026-04-04T00:00:00.000Z';
    expect(await edited(T4, 'PATCH', kind, { name: 'Type' })).toEqual([T4, T3, T1]);
    const T5 = '2026-04-05T00:00:00.000Z';
    expect(await edited(T5, 'DELETE', '/properties/Type')).toEqual([T5, T3, T1]);
  });
});

describe('SQL of time columns', () => {
  const FROM = 'FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2';
  const SELECT = `SELECT r.id, r.page_id, r.values, ${rowTimesSql('r')} ${FROM}`;
  const start = "($3::date::timestamp AT TIME ZONE 'UTC')";
  const end = "(($3::date + 1)::timestamp AT TIME ZONE 'UTC')";
  const value = '2026-03-01';

  it.each([
    ['Created', 'r.created_at'],
    ['Edited', 'r.updated_at'],
  ])('compares the timestamps of %s and binds only the day', (prop, time) => {
    for (const [op, condition] of [
      ['eq', `(${time} >= ${start} AND ${time} < ${end})`],
      ['gt', `${time} >= ${end}`],
      ['gte', `${time} >= ${start}`],
      ['lt', `${time} < ${start}`],
      ['lte', `${time} < ${end}`],
    ] as const) {
      const filter = { prop, op, value };
      const sort = { prop, order: 'desc' };
      const built = {
        sql: `${SELECT} AND ${condition} ORDER BY date_trunc('milliseconds', ${time}) DESC, r.id ASC LIMIT 200`,
        params: ['ws', 'ds', value],
      };
      const list = validateListRowsQuery(TYPES, { filter, sort });
      expect(buildListRowsSql('ws', 'ds', list, null)).toEqual(built);
      const view = validateStoredViewRowsQuery(TYPES, { filters: [filter], sorts: [sort] });
      expect(buildViewRowsSql('ws', 'ds', view, null)).toEqual(built);
      const filters = validateRowCountFilters(TYPES, [filter]);
      const count = buildRowCountSql('ws', 'ds', filters, 'reader');
      expect(count.sql).toContain(`SELECT count(*)::int AS count ${FROM} AND ${condition} AND r.`);
      expect(count.params).toEqual(['ws', 'ds', value, 'reader']);
    }
  });

  it('reads the times from the row itself, whatever else the statement joins', () => {
    const iso = `AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
    for (const row of ['r', 'rows'] as const)
      expect(rowTimesSql(row)).toBe(
        `to_char(${row}.created_at ${iso} AS created_time, to_char(${row}.updated_at ${iso} AS last_edited_time`,
      );
  });

  it('numbers the parameters of other columns around those of a time', () => {
    const filters = [
      { prop: 'Name', op: 'eq', value: 'a' },
      { prop: 'Created', op: 'gte', value },
      { prop: 'Kind', op: 'eq', value: 'x' },
    ];
    const sorts = ['Edited', 'Name'].map((prop) => ({ prop, order: 'asc' }));
    const page = { limit: 2, offset: 4 };
    const query = validateStoredViewRowsQuery(TYPES, { filters, sorts }, page);
    expect(buildViewRowsSql('ws', 'ds', query, null)).toEqual({
      sql:
        `${SELECT} AND (r.values ->> $3) = $4 AND r.created_at >= ` +
        "($5::date::timestamp AT TIME ZONE 'UTC') AND (r.values ->> $6) = $7 ORDER BY " +
        "date_trunc('milliseconds', r.updated_at) ASC, (r.values ->> $8) ASC, r.id ASC" +
        ' LIMIT $9 OFFSET $10',
      params: ['ws', 'ds', 'Name', 'a', value, 'Kind', 'x', 'Name', 3, 4],
    });
  });
});

describe('Postgres store', () => {
  const DS = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c21';
  const ROW = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c31';
  const PAGE = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c41';
  const row = { id: ROW, page_id: PAGE, values: { Name: 'a' } };
  const answer = { ...row, created_time: T1, last_edited_time: T2 };
  const chain = [{ page_id: PAGE, depth: 0, level: null, database_level: null }];

  /** Answers the times only when the statement selects them, like a real database. */
  function fake(timeColumns: boolean) {
    const queries: { sql: string; params: readonly unknown[] }[] = [];
    const props = TIME_PROPS.filter(({ type }) => timeColumns || !type.endsWith('_time'));
    const answers = new Map<string, readonly unknown[]>([
      [MEMBERSHIP_SQL, [{}]],
      [DATA_SOURCE_ID_SQL, [{ id: DS, access_level: null }]],
      [DATA_SOURCE_PROPERTIES_SQL, props],
      [INSERT_ROW_PAGE_SQL, [{ id: PAGE }]],
      [SELECT_ROW_FOR_UPDATE_SQL, [row]],
      [LOCK_ROWS_SQL, [row]],
      [CHAIN_GRANTS_CTE_SQL, chain],
      [PAGE_CHAINS_SQL, [{ page_id: PAGE, page_chain: chain }]],
      [SELECT_ROW_SQL, [{ ...row, page_chain: chain }]],
      [SELECT_ROW_WITH_TIMES_SQL, [{ ...answer, page_chain: chain }]],
    ]);
    const client = {
      query: async (sql: string, params: readonly unknown[] = []) => {
        queries.push({ sql, params });
        const isRow = /^(SELECT r\.id|INSERT INTO rows|UPDATE rows)/.test(sql);
        const found = sql.includes(' AS created_time') ? answer : row;
        return { rows: answers.get(sql) ?? (isRow ? [found] : []) };
      },
      release: () => undefined,
    };
    const pool = { connect: async () => client } as unknown as Pool;
    return { store: createPostgresDatabaseRowsStore({ pool }), queries };
  }

  const values = { Name: 'a' };
  const calls: [string, (store: DatabaseRowsStore) => Promise<unknown> | undefined, string?][] = [
    ['addRow', (s) => s.addRow(USER, WS, DS, values), INSERT_DATABASE_ROW_SQL],
    [
      'bulkAddRows',
      (s) => s.bulkAddRows?.(USER, WS, DS, { items: [{ values }] }),
      INSERT_DATABASE_ROW_SQL,
    ],
    ['duplicateRow', (s) => s.duplicateRow?.(USER, WS, DS, ROW), INSERT_DATABASE_ROW_SQL],
    ['updateRow', (s) => s.updateRow?.(USER, WS, DS, ROW, { values }), UPDATE_ROW_VALUES_SQL],
    [
      'bulkUpdateRows',
      (s) => s.bulkUpdateRows?.(USER, WS, DS, { items: [{ rowId: ROW, values }] }),
      UPDATE_ROW_VALUES_SQL,
    ],
    ['getRow', (s) => s.getRow?.(USER, WS, DS, ROW)],
    ['listRows', (s) => s.listRows(USER, WS, DS, {})],
    [
      'queryRows',
      (s) => s.queryRows?.(USER, WS, DS, { filters: [], sorts: [], page: { limit: 1, offset: 0 } }),
    ],
  ];

  it.each(calls)('%s reads the times only when a column needs them', async (_name, run, write) => {
    for (const timeColumns of [true, false]) {
      const { store, queries } = fake(timeColumns);
      const result = (await run(store)) as DatabaseRowDto | DatabaseRowDto[] | { rows: unknown[] };
      const [found] = 'rows' in result ? result.rows : [result].flat();
      const shown = timeColumns ? { ...values, Created: T1, Edited: T2 } : values;
      expect(found).toEqual({ id: ROW, pageId: PAGE, values: shown });
      expect(queries.some(({ sql }) => sql.includes('created_time'))).toBe(timeColumns);
      if (write === undefined) continue;
      const written = queries.find(({ sql }) => sql.startsWith(write));
      expect(written?.sql).toBe(timeColumns ? `${write}, ${rowTimesSql('rows')}` : write);
      expect(String(written?.params[3])).not.toContain('Created');
    }
  });

  it('refuses a time before anything is written', async () => {
    const bad = { Name: 'a', Edited: T1 };
    for (const run of [
      (s: DatabaseRowsStore) => s.addRow(USER, WS, DS, bad),
      (s: DatabaseRowsStore) => s.bulkAddRows?.(USER, WS, DS, { items: [{ values: bad }] }),
      (s: DatabaseRowsStore) => s.updateRow?.(USER, WS, DS, ROW, { values: { Edited: null } }),
      (s: DatabaseRowsStore) =>
        s.bulkUpdateRows?.(USER, WS, DS, { items: [{ rowId: ROW, values: bad }] }),
    ]) {
      const { store, queries } = fake(true);
      await expect(run(store)).rejects.toMatchObject({
        code: 'invalid_body',
        message: 'Read-only column: Edited',
      });
      expect(queries.filter(({ sql }) => /^(INSERT|UPDATE)/.test(sql))).toEqual([]);
      expect(queries.at(-1)?.sql).toBe('ROLLBACK');
    }
  });
});
