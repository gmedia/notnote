import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import type { CreatedDatabaseDto, DatabaseRowsStore } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  CLOSE_PROPERTY_POSITIONS_SQL,
  DATA_SOURCE_ID_SQL,
  DELETE_PROPERTY_SQL,
  DELETE_ROW_VALUES_KEY_SQL,
  LIST_DATA_SOURCE_PROPERTIES_SQL,
  LOCK_DATA_SOURCE_SQL,
  REMOVE_VIEW_LAYOUT_PROP_SQL,
  RENAME_LOCK_WORKSPACE_SQL,
  VIEW_USING_PROPERTY_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import { ROLLUP_USING_PROPERTY_SQL } from '../src/postgres-rollups';
import { MEMBERSHIP_SQL } from '../src/postgres-store';
import { runServer } from '../src/server';
import { DELETE_CASES, DELETE_PROPS, DELETE_ROWS, DELETE_VIEWS } from './database-delete-cases';

type Res = { status: number; headers: Headers; text: string; json: unknown };
type RowJson = { id: string; pageId: string; values: Record<string, unknown> };
type Call = (method: string, path: string, body?: unknown, subject?: string) => Promise<Res>;
const USER_A = resolveStubUserId('delete-alice');
const USER_READER = resolveStubUserId('delete-reader');

async function withServer(
  fn: (call: Call, ws: string) => Promise<void>,
  wrap: (store: DatabaseRowsStore) => DatabaseRowsStore = (store) => store,
): Promise<void> {
  const ws = randomUUID();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: ws, memberIds: [USER_A, USER_READER] }],
  });
  const signals = new EventEmitter();
  let out = '';
  let err = '';
  const done = runServer({
    env: { API_HOST: '127.0.0.1', API_PORT: '0' },
    signals,
    stdout: { write: (s: string) => (out += s) },
    stderr: { write: (s: string) => (err += s) },
    stopLimitMs: 2_000,
    databaseRowsStore: wrap(store),
  });
  try {
    let base = '';
    for (let i = 0; i < 200 && base === ''; i += 1) {
      const line = out.split('\n').find((l) => l.startsWith('Listening on http://'));
      base = line === undefined ? '' : line.slice('Listening on '.length).trim();
      if (base === '') await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(base).not.toBe('');
    await fn(async (method, path, body, subject = 'delete-alice') => {
      const res = await fetch(base + path, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(subject === '' ? {} : { authorization: 'Bearer stub:' + subject }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: res.status, headers: res.headers, text, json };
    }, ws);
  } finally {
    if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
    expect(await done).toBe(0);
    expect(err).toBe('');
  }
}

const sourcePath = (ws: string, ds: string): string => `/v1/workspaces/${ws}/data-sources/${ds}`;
const propPath = (ws: string, ds: string, name: string): string =>
  `${sourcePath(ws, ds)}/properties/${encodeURIComponent(name)}`;
const codeOf = (r: Res): unknown => (r.json as { error?: { code?: string } }).error?.code;

async function ok(pr: Promise<Res>): Promise<unknown> {
  const r = await pr;
  expect(r.status, r.text).toBeLessThan(300);
  return r.json;
}

async function seed(call: Call, ws: string): Promise<CreatedDatabaseDto> {
  const made = await ok(
    call('POST', `/v1/workspaces/${ws}/databases`, { title: 'DB', properties: DELETE_PROPS }),
  );
  const db = made as CreatedDatabaseDto;
  const src = sourcePath(ws, db.dataSourceId);
  for (const values of DELETE_ROWS) await ok(call('POST', src + '/rows', { values }));
  for (const view of DELETE_VIEWS) await ok(call('POST', src + '/views', view));
  return db;
}

async function stateOf(call: Call, ws: string, ds: string) {
  const src = sourcePath(ws, ds);
  const { properties } = (await ok(call('GET', src + '/properties'))) as {
    properties: CreatedDatabaseDto['properties'];
  };
  const { rows } = (await ok(call('GET', src + '/rows'))) as { rows: RowJson[] };
  const { views } = (await ok(call('GET', src + '/views'))) as { views: Array<{ id: string }> };
  return { properties, rows, views };
}

it('deletes the column and its values, closes the gap, and changes nothing else', async () => {
  await withServer(async (call, ws) => {
    const { dataSourceId: ds } = await seed(call, ws);
    const { dataSourceId: other } = await seed(call, ws);
    // A view of another data source that uses the same names must not block a deletion here.
    const sorts = [
      { prop: 'First', order: 'asc' },
      { prop: 'Last', order: 'asc' },
    ];
    const elsewhere = { name: 'Elsewhere', config: { filters: [], sorts } };
    await ok(call('POST', sourcePath(ws, other) + '/views', elsewhere));
    const otherBefore = await stateOf(call, ws, other);

    const options = ['b', 'a'].map((name) => ({ name, color: 'default' as const }));
    const configs = new Map([['Sorted', { options }]]);
    let expected = await stateOf(call, ws, ds);
    for (const { name, status, result } of DELETE_CASES) {
      const r = await call('DELETE', propPath(ws, ds, name));
      expect(r.status, name + r.text).toBe(status);
      if (typeof result === 'string') {
        expect(codeOf(r), name).toBe(result);
      } else {
        expect([r.text, r.headers.get('cache-control')], name).toEqual(['', 'no-store']);
        expected = {
          properties: result.map((left, position) => ({
            name: left,
            type: DELETE_PROPS.find((p) => p.name === left)?.type ?? 'text',
            position,
            config: configs.get(left) ?? {},
          })),
          rows: expected.rows.map((row) => ({
            ...row,
            values: Object.fromEntries(Object.entries(row.values).filter(([key]) => key !== name)),
          })),
          views: expected.views,
        };
      }
      expect(await stateOf(call, ws, ds), name).toEqual(expected);
    }
    expect(await stateOf(call, ws, other)).toEqual(otherBefore);
  });
});

it('starts empty when a column with the old name is added again', async () => {
  await withServer(async (call, ws) => {
    const { dataSourceId: ds } = await seed(call, ws);
    const src = sourcePath(ws, ds);
    for (const type of ['number', 'text']) {
      await ok(call('DELETE', propPath(ws, ds, 'First')));
      const { rows } = await stateOf(call, ws, ds);
      const added = await ok(call('POST', src + '/properties', { name: 'First', type }));
      const config = type === 'number' ? { format: 'plain' } : {};
      expect(added).toEqual({ name: 'First', type, position: 5, config });
      expect((await stateOf(call, ws, ds)).rows).toEqual(rows);
      expect(rows.filter((row) => Object.hasOwn(row.values, 'First'))).toEqual([]);
      const value = type === 'number' ? 7 : 'seven';
      await ok(call('PATCH', `${src}/rows/${rows[0]?.id}`, { values: { First: value } }));
    }
  });
});

it('can delete a column once no view uses it any more', async () => {
  await withServer(async (call, ws) => {
    const { dataSourceId: ds } = await seed(call, ws);
    const [filtering, sorting] = (await stateOf(call, ws, ds)).views;
    const viewPath = `${sourcePath(ws, ds)}/views/`;
    await ok(call('DELETE', viewPath + sorting?.id));
    expect((await call('DELETE', propPath(ws, ds, 'Sorted'))).status).toBe(204);
    const config = { filters: [], sorts: [] };
    await ok(call('PUT', viewPath + filtering?.id, { name: 'Empty', config }));
    expect((await call('DELETE', propPath(ws, ds, 'Filtered'))).status).toBe(204);
  });
});

it('checks the request in the same order as a rename', async () => {
  await withServer(async (call, ws) => {
    const { id: db, dataSourceId: ds } = await seed(call, ws);
    const grant = `/v1/workspaces/${ws}/databases/${db}/grants/${USER_READER}`;
    const before = await stateOf(call, ws, ds);
    const both = async (w: string, d: string, subject: string, status: number, code?: string) => {
      const path = propPath(w, d, 'Gone');
      const mine = await call('DELETE', path, undefined, subject);
      const rename = await call('PATCH', path, { name: 'New' }, subject);
      expect([mine.status, mine.json]).toEqual([rename.status, rename.json]);
      expect(mine.status).toBe(status);
      if (code !== undefined) expect(codeOf(mine)).toBe(code);
    };
    await both('bad', 'bad', '', 401, 'invalid_token');
    await both('bad', 'bad', 'stranger', 400, 'invalid_workspace_id');
    await both(ws, 'bad', 'stranger', 400, 'invalid_data_source_id');
    await both(ws, randomUUID(), 'stranger', 404, 'workspace_not_found');
    await both(ws, randomUUID(), 'delete-alice', 404, 'data_source_not_found');
    await ok(call('PUT', grant, { level: 'none' }));
    await both(ws, ds, 'delete-reader', 404, 'data_source_not_found');
    await ok(call('PUT', grant, { level: 'comment' }));
    await both(ws, ds, 'delete-reader', 403);
    await ok(call('PUT', grant, { level: 'edit' }));
    await both(ws, ds, 'delete-reader', 404, 'property_not_found');

    for (const segment of ['%', '%zz', '%ff']) {
      const r = await call('DELETE', `${sourcePath(ws, ds)}/properties/${segment}`);
      expect([r.status, codeOf(r)], segment).toEqual([400, 'invalid_body']);
    }
    const put = await call('PUT', propPath(ws, ds, 'First'), {});
    expect([put.status, put.headers.get('allow')]).toEqual([405, 'PATCH, DELETE']);
    expect(await stateOf(call, ws, ds)).toEqual(before);
  });
});

it('answers 404 property_not_found for a custom store without deleteProperty', async () => {
  const withoutDelete = (store: DatabaseRowsStore): DatabaseRowsStore => ({
    createDatabase: store.createDatabase,
    addRow: store.addRow,
    listRows: store.listRows,
  });
  await withServer(async (call, ws) => {
    const r = await call('DELETE', propPath(ws, randomUUID(), 'T'));
    expect([r.status, codeOf(r)]).toEqual([404, 'property_not_found']);
  }, withoutDelete);
});

it('Postgres takes the locks of a rename, then checks the views and rollups, then writes', async () => {
  const ws = randomUUID();
  const ds = randomUUID();
  const run = async (name: string) => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const client = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql === MEMBERSHIP_SQL || sql === DATA_SOURCE_ID_SQL) return { rows: [{ id: ds }] };
        if (sql === VIEW_USING_PROPERTY_SQL)
          return { rows: params[2] === 'Used' ? [{ id: ds }] : [] };
        if (sql === ROLLUP_USING_PROPERTY_SQL)
          return { rows: params[2] === 'Rolled' ? [{ id: ds }] : [] };
        // `Old` is gone by the time the locks are held, as after a deletion that ran first.
        const locked = queries.some((q) => q.sql === LOCK_DATA_SOURCE_SQL);
        const names = ['T', 'Used', 'Rolled', 'Free', ...(locked ? [] : ['Old'])];
        if (sql !== LIST_DATA_SOURCE_PROPERTIES_SQL) return { rows: [] };
        return {
          rows: names.map((n, position) => ({
            name: n,
            type: n === 'T' ? 'title' : 'text',
            position,
          })),
        };
      },
      release: () => undefined,
    };
    const pool = { connect: async () => client } as unknown as Pool;
    const store = createPostgresDatabaseRowsStore({ pool });
    if (!store.deleteProperty) throw new Error('deleteProperty missing');
    const result = await store.deleteProperty(USER_A, ws, ds, name).then(
      () => 'deleted',
      (error: unknown) => (error as { code?: string }).code,
    );
    const sqls = queries.map((q) => q.sql);
    return { result, queries, tail: sqls.slice(sqls.indexOf(RENAME_LOCK_WORKSPACE_SQL)) };
  };
  const locked = [RENAME_LOCK_WORKSPACE_SQL, LOCK_DATA_SOURCE_SQL, LIST_DATA_SOURCE_PROPERTIES_SQL];
  const writes = [DELETE_PROPERTY_SQL, DELETE_ROW_VALUES_KEY_SQL, REMOVE_VIEW_LAYOUT_PROP_SQL];

  const free = await run('Free');
  expect(free.result).toBe('deleted');
  expect(free.tail).toEqual([
    ...locked,
    VIEW_USING_PROPERTY_SQL,
    ROLLUP_USING_PROPERTY_SQL,
    ...writes,
    CLOSE_PROPERTY_POSITIONS_SQL,
    'COMMIT',
  ]);
  for (const { params } of free.queries.filter((q) => writes.includes(q.sql)))
    expect(params).toEqual([ws, ds, 'Free']);
  expect(free.queries.at(-2)?.params).toEqual([ws, ds]);

  for (const [name, code, checks] of [
    ['Old', 'property_not_found', []],
    ['T', 'title_property_required', []],
    ['Used', 'property_in_use', [VIEW_USING_PROPERTY_SQL]],
    ['Rolled', 'property_in_use', [VIEW_USING_PROPERTY_SQL, ROLLUP_USING_PROPERTY_SQL]],
  ] as const) {
    const refused = await run(name);
    expect(refused.result).toBe(code);
    expect(refused.tail).toEqual([...locked, ...checks, 'ROLLBACK']);
  }
});
