import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import type { CreatedDatabaseDto, DatabaseRowsStore } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  INSERT_DATABASE_ROW_SQL,
  INSERT_ROW_PAGE_SQL,
  INSERT_VIEW_SQL,
  LIST_DATA_SOURCE_PROPERTIES_SQL,
  LOCK_DATA_SOURCE_SQL,
  RENAME_LOCK_WORKSPACE_SQL,
  RENAME_PROPERTY_SQL,
  RENAME_ROW_VALUES_KEY_SQL,
  RENAME_VIEW_CONFIG_PROP_SQL,
  RENAME_VIEW_LAYOUT_PROP_SQL,
  SELECT_ROW_FOR_UPDATE_SQL,
  SELECT_VIEW_SQL,
  SHARE_DATA_SOURCE_SQL,
  SHARE_WORKSPACE_SQL,
  UPDATE_ROW_VALUES_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import { RENAME_ROLLUP_PROPERTY_SQL } from '../src/postgres-rollups';
import { LOCK_WORKSPACE_SQL, MEMBERSHIP_SQL } from '../src/postgres-store';
import { runServer } from '../src/server';
import { RENAME_CASES, RENAME_START } from './database-rename-cases';

type Res = { status: number; headers: Headers; text: string; json: unknown };
type RawRow = Record<string, unknown>;
type Call = (method: string, path: string, body?: unknown, subject?: string) => Promise<Res>;
const USER_A = resolveStubUserId('rename-alice');
const USER_READER = resolveStubUserId('rename-reader');
const PROPS = [
  { name: 'T', type: 'title' },
  { name: RENAME_START, type: 'text' },
  { name: 'N', type: 'number' },
  { name: 'Taken', type: 'select' },
];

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
    await fn(async (method, path, body, subject = 'rename-alice') => {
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
    call('POST', `/v1/workspaces/${ws}/databases`, { title: 'DB', properties: PROPS }),
  );
  const db = made as CreatedDatabaseDto;
  const src = sourcePath(ws, db.dataSourceId);
  for (const values of [
    { T: 'one', [RENAME_START]: 'b', N: 1 },
    { T: 'two', [RENAME_START]: 'a', N: 2 },
    { T: 'three', N: 3 },
  ])
    await ok(call('POST', src + '/rows', { values }));
  for (const [name, prop] of [
    ['Uses it', RENAME_START],
    ['Does not', 'T'],
  ])
    await ok(
      call('POST', src + '/views', {
        name,
        config: {
          filters: [
            { prop, op: 'is_not_empty' },
            { prop: 'N', op: 'gt', value: '0' },
            { prop, op: 'neq', value: RENAME_START },
          ],
          sorts: [
            { prop, order: 'asc' },
            { prop: 'N', order: 'desc' },
          ],
        },
      }),
    );
  return db;
}

async function stateOf(call: Call, ws: string, ds: string): Promise<string> {
  const src = sourcePath(ws, ds);
  const parts = ['/properties', '/rows', '/views'].map((path) => call('GET', src + path));
  return (await Promise.all(parts)).map((r) => r.text).join('\n');
}

it('renames the column, the row keys and the view props, and nothing else', async () => {
  await withServer(async (call, ws) => {
    const { dataSourceId: ds } = await seed(call, ws);
    const { dataSourceId: other } = await seed(call, ws);
    const otherBefore = await stateOf(call, ws, other);
    let expected = await stateOf(call, ws, ds);
    let current = RENAME_START;

    for (const { from, body, status, result } of RENAME_CASES) {
      const label = JSON.stringify([from, body]);
      const r = await call('PATCH', propPath(ws, ds, from), body);
      expect(r.status, label + r.text).toBe(status);
      if (status === 200) {
        expect(r.json, label).toEqual({ name: result, type: 'text', position: 1, config: {} });
        // Only the JSON of a key or a prop changes; the filter value 'Old name' has to stay.
        expected = expected
          .replaceAll(`"name":${JSON.stringify(current)}`, `"name":${JSON.stringify(result)}`)
          .replaceAll(`"prop":${JSON.stringify(current)}`, `"prop":${JSON.stringify(result)}`)
          .replaceAll(`${JSON.stringify(current)}:`, `${JSON.stringify(result)}:`);
        current = result;
      } else {
        expect(codeOf(r), label).toBe(result);
      }
      expect(await stateOf(call, ws, ds), label).toBe(expected);
    }
    expect(expected).toContain(`"value":"${RENAME_START}"`);
    expect(await stateOf(call, ws, other)).toBe(otherBefore);

    const views = (await ok(call('GET', sourcePath(ws, ds) + '/views'))) as {
      views: Array<{ id: string }>;
    };
    const rows = (await ok(
      call('GET', `${sourcePath(ws, ds)}/views/${views.views[0]?.id}/rows`),
    )) as { rows: Array<{ values: RawRow }> };
    expect(rows.rows.map((r) => r.values['T'])).toEqual(['two', 'one']);
  });
});

it('keeps the titles of row pages when the title column is renamed', async () => {
  const store = createInMemoryDatabaseRowsStore();
  const ws = randomUUID();
  const { dataSourceId: ds } = await store.createDatabase(USER_A, ws, {
    title: 'DB',
    properties: [{ name: 'T', type: 'title' }],
  });
  const row = await store.addRow(USER_A, ws, ds, { T: 'Page title' });
  const before = store.snapshot();
  await store.renameProperty?.(USER_A, ws, ds, 'T', { name: 'Name' });
  const after = store.snapshot();
  expect(after.pages).toEqual(before.pages);
  expect(after.rows).toEqual([{ ...before.rows[0], values: { Name: 'Page title' } }]);
  await store.updateRow?.(USER_A, ws, ds, row.id, { values: { Name: 'Edited' } });
  expect(store.snapshot().pages.map((p) => p.title)).toEqual(['Edited']);
});

it('checks the request in the same order as PUT properties-order', async () => {
  await withServer(async (call, ws) => {
    const { id: db, dataSourceId: ds } = await seed(call, ws);
    const grant = `/v1/workspaces/${ws}/databases/${db}/grants/${USER_READER}`;
    const before = await stateOf(call, ws, ds);
    const good = { name: 'New' };
    const names = { names: ['N', 'T', RENAME_START, 'Taken'] };
    const both = async (
      [w, d]: readonly [string, string],
      valid: boolean,
      subject: string,
      code: string,
    ) => {
      const mine = await call(
        'PATCH',
        propPath(w, d, RENAME_START),
        valid ? good : { name: 1 },
        subject,
      );
      const order = await call(
        'PUT',
        sourcePath(w, d) + '/properties-order',
        valid ? names : { names: 1 },
        subject,
      );
      expect([mine.status, mine.json]).toEqual([
        order.status,
        code === 'forbidden'
          ? order.json
          : {
              error: { code, message: (mine.json as { error: { message: string } }).error.message },
            },
      ]);
      if (code !== 'forbidden') expect(codeOf(order)).toBe(code);
    };
    await both(['bad', 'bad'], false, '', 'invalid_token');
    await both(['bad', 'bad'], false, 'stranger', 'invalid_workspace_id');
    await both([ws, 'bad'], false, 'stranger', 'invalid_data_source_id');
    await both([ws, randomUUID()], false, 'stranger', 'invalid_body');
    await both([ws, randomUUID()], true, 'stranger', 'workspace_not_found');
    await both([ws, randomUUID()], true, 'rename-alice', 'data_source_not_found');
    await ok(call('PUT', grant, { level: 'none' }));
    await both([ws, ds], true, 'rename-reader', 'data_source_not_found');
    await ok(call('PUT', grant, { level: 'comment' }));
    await both([ws, ds], true, 'rename-reader', 'forbidden');

    for (const segment of ['%', '%zz', '%E0%A4%A', '%ff']) {
      const r = await call('PATCH', `${sourcePath(ws, ds)}/properties/${segment}`, good);
      expect([r.status, codeOf(r)], segment).toEqual([400, 'invalid_body']);
    }
    for (const method of ['GET', 'POST', 'PUT']) {
      const body = method === 'GET' ? undefined : good;
      const r = await call(method, propPath(ws, ds, RENAME_START), body);
      expect([r.status, r.headers.get('allow')], method).toEqual([405, 'PATCH, DELETE']);
    }
    const list = await call('PATCH', sourcePath(ws, ds) + '/properties', good);
    expect([list.status, list.headers.get('allow')]).toEqual([405, 'GET, POST']);
    expect(await stateOf(call, ws, ds)).toBe(before);
  });
});

it('answers 404 property_not_found for a custom store without renameProperty', async () => {
  const withoutRename = (store: DatabaseRowsStore): DatabaseRowsStore => ({
    createDatabase: store.createDatabase,
    addRow: store.addRow,
    listRows: store.listRows,
  });
  await withServer(async (call, ws) => {
    const r = await call('PATCH', propPath(ws, randomUUID(), 'T'), { name: 'New' });
    expect([r.status, codeOf(r)]).toEqual([404, 'property_not_found']);
  }, withoutRename);
});

/** Columns are `T` and `Old` until a lock is taken, then `T` and `New`, as after a waiting rename. */
function fakePool() {
  const queries: { sql: string; params: unknown[] }[] = [];
  const locks = new Set([LOCK_WORKSPACE_SQL, LOCK_DATA_SOURCE_SQL, SHARE_DATA_SOURCE_SQL]);
  const id = randomUUID();
  const client = {
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: RawRow[] }> => {
      queries.push({ sql, params });
      const row = { id, page_id: id, values: { T: 't' } };
      const props = ['T', queries.some((q) => locks.has(q.sql)) ? 'New' : 'Old'].map(
        (name, position) => ({ name, type: name === 'T' ? 'title' : 'text', position }),
      );
      switch (sql) {
        case MEMBERSHIP_SQL:
        case DATA_SOURCE_ID_SQL:
        case INSERT_ROW_PAGE_SQL:
          return { rows: [{ id }] };
        case DATA_SOURCE_PROPERTIES_SQL:
        case LIST_DATA_SOURCE_PROPERTIES_SQL:
          return { rows: props };
        case SELECT_ROW_FOR_UPDATE_SQL:
        case INSERT_DATABASE_ROW_SQL:
        case UPDATE_ROW_VALUES_SQL:
          return { rows: [row] };
        case SELECT_VIEW_SQL:
          return { rows: [{ id, data_source_id: id, name: 'V', config: {}, position: 0 }] };
        default:
          return { rows: [] };
      }
    },
    release: () => undefined,
  };
  return { pool: { connect: async () => client } as unknown as Pool, queries };
}

it('Postgres rename locks the workspace, then the data source, then reads and writes', async () => {
  const ws = randomUUID();
  const ds = randomUUID();
  const run = async (from: string, name: string) => {
    const { pool, queries } = fakePool();
    const store = createPostgresDatabaseRowsStore({ pool });
    if (!store.renameProperty) throw new Error('renameProperty missing');
    const result = await store.renameProperty(USER_A, ws, ds, from, { name }).then(
      (dto) => dto,
      (error: unknown) => (error as { code?: string }).code,
    );
    const sqls = queries.map((q) => q.sql);
    return { result, queries, tail: sqls.slice(sqls.indexOf(RENAME_LOCK_WORKSPACE_SQL)) };
  };
  const locked = [RENAME_LOCK_WORKSPACE_SQL, LOCK_DATA_SOURCE_SQL, LIST_DATA_SOURCE_PROPERTIES_SQL];
  const writes = [
    RENAME_ROLLUP_PROPERTY_SQL,
    RENAME_PROPERTY_SQL,
    RENAME_ROW_VALUES_KEY_SQL,
    RENAME_VIEW_CONFIG_PROP_SQL,
    RENAME_VIEW_LAYOUT_PROP_SQL,
  ];

  const renamed = await run('New', 'Newer');
  expect(renamed.result).toEqual({ name: 'Newer', type: 'text', position: 1, config: {} });
  expect(renamed.tail).toEqual([...locked, ...writes, 'COMMIT']);
  for (const { params } of renamed.queries.filter((q) => writes.includes(q.sql)))
    expect(params).toEqual([ws, ds, 'New', 'Newer']);

  const same = await run('New', ' New ');
  expect(same.result).toEqual({ name: 'New', type: 'text', position: 1, config: {} });
  expect(same.tail).toEqual([...locked, 'COMMIT']);
  for (const [from, name, code] of [
    ['Old', 'Newer', 'property_not_found'],
    ['New', 'T', 'property_name_conflict'],
  ] as const) {
    const refused = await run(from, name);
    expect(refused.result).toBe(code);
    expect(refused.tail).toEqual([...locked, 'ROLLBACK']);
  }
});

it('Postgres writers read the columns only after their locks', async () => {
  const ids = [USER_A, randomUUID(), randomUUID()] as const;
  const values = { Old: 'x' };
  const config = { filters: [], sorts: [{ prop: 'Old', order: 'asc' }] };
  const insertLocks = [SHARE_WORKSPACE_SQL, SHARE_DATA_SOURCE_SQL];
  type Run = (store: Required<DatabaseRowsStore>) => Promise<unknown>;
  const writers: ReadonlyArray<readonly [string, readonly string[], Run]> = [
    ['add', insertLocks, (s) => s.addRow(...ids, values)],
    ['bulk add', insertLocks, (s) => s.bulkAddRows(...ids, { items: [{ values }] })],
    ['edit', [SHARE_DATA_SOURCE_SQL], (s) => s.updateRow(...ids, randomUUID(), { values })],
    ['add view', [LOCK_WORKSPACE_SQL], (s) => s.createView(...ids, { name: 'V', config })],
    [
      'edit view',
      [LOCK_WORKSPACE_SQL],
      (s) => s.updateView(...ids, randomUUID(), { name: 'V', config }),
    ],
  ];
  const lockSqls = [LOCK_WORKSPACE_SQL, SHARE_WORKSPACE_SQL, SHARE_DATA_SOURCE_SQL];
  const writeSqls = [INSERT_ROW_PAGE_SQL, UPDATE_ROW_VALUES_SQL, INSERT_VIEW_SQL];
  for (const [label, locks, run] of writers) {
    const { pool, queries } = fakePool();
    const store = createPostgresDatabaseRowsStore({ pool }) as Required<DatabaseRowsStore>;
    await expect(run(store), label).rejects.toMatchObject({ code: 'invalid_body' });
    const sqls = queries.map((q) => q.sql);
    expect(
      sqls.filter((sql) => lockSqls.includes(sql)),
      label,
    ).toEqual(locks);
    expect(sqls.lastIndexOf(DATA_SOURCE_PROPERTIES_SQL), label).toBeGreaterThan(
      sqls.indexOf(locks.at(-1) ?? ''),
    );
    expect(
      sqls.filter((sql) => writeSqls.includes(sql)),
      label,
    ).toEqual([]);
  }
});
