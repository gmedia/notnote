import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import { DATABASE_PROPERTY_TYPES, copyRowValues } from '../src/database-rows';
import type { DatabaseRowDto, DatabaseRowsStore, RowValues } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  createPostgresDatabaseRowsStore,
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  INSERT_DATABASE_ROW_SQL,
  INSERT_ROW_PAGE_SQL,
  SELECT_ROW_SQL,
  SHARE_DATA_SOURCE_SQL,
  SHARE_WORKSPACE_SQL,
} from '../src/postgres-database-rows-store';
import { MEMBERSHIP_SQL } from '../src/postgres-store';
import { createApiServer } from '../src/server';
import {
  COPY_INVALID,
  COPY_INVALID_EMPTY_TITLE,
  COPY_PROPS,
  COPY_TITLES,
  COPY_VALUES,
} from './row-duplicate-cases';

type Reply = { status: number; headers: Headers; text: string; json: unknown };
type Call = (method: string, path: string, body?: string, user?: string) => Promise<Reply>;
const ALICE = resolveStubUserId('alice');
const BOB = resolveStubUserId('bob');
const servers: Server[] = [];
const TYPES = new Map<string, string>(COPY_PROPS.map(({ name, type }) => [name, type]));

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
      ...(body === undefined ? {} : { body }),
    });
    const text = await res.text();
    const json: unknown = text === '' ? undefined : JSON.parse(text);
    return { status: res.status, headers: res.headers, text, json };
  };
}

const rowsPath = (ws: string, ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}/rows`;
const outcome = (r: Reply) => {
  const { error } = r.json as { error: string | { code: string } };
  return [r.status, typeof error === 'string' ? error : error.code];
};

async function seed(values: RowValues = { ...COPY_VALUES }) {
  const ws = randomUUID();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: ws, memberIds: [ALICE, BOB] }],
  });
  const properties = COPY_PROPS.map((prop) => ({ ...prop }));
  const made = await store.createDatabase(ALICE, ws, { title: 'A', properties });
  const other = await store.createDatabase(ALICE, ws, { title: 'B', properties });
  const row = await store.addRow(ALICE, ws, made.dataSourceId, values);
  const path = `${rowsPath(ws, made.dataSourceId)}/${row.id}/duplicate`;
  return { ws, made, other, store, row, path, call: await serve(store) };
}

describe('row duplicate over HTTP (in-memory)', () => {
  it('copies all 11 types with stored values into a new row with a new page, without a body and with {}', async () => {
    expect(COPY_PROPS.map(({ type }) => type).sort()).toEqual(
      DATABASE_PROPERTY_TYPES.filter(
        (type) => !['relation', 'rollup', 'formula'].includes(type) && !type.endsWith('_time'),
      ).sort(),
    );
    const { ws, made, store, row, path, call } = await seed();
    const copies: DatabaseRowDto[] = [];
    for (const body of [undefined, '{}', ' {} ']) {
      const reply = await call('POST', path.replace(row.id, row.id.toUpperCase()), body);
      expect(reply.status).toBe(201);
      expect(reply.headers.get('cache-control')).toBe('no-store');
      const copy = reply.json as DatabaseRowDto;
      expect(copy).toEqual({
        id: expect.any(String),
        pageId: expect.any(String),
        values: { ...COPY_VALUES, Name: 'Plan (copy)' },
      });
      copies.push(copy);
    }
    const all = [row, ...copies];
    expect(new Set(all.flatMap(({ id, pageId }) => [id, pageId])).size).toBe(8);
    const { rows, pages } = store.snapshot();
    expect(rows.map(({ id, pageId, values }) => ({ id, pageId, values }))).toEqual(all);
    expect(pages.map(({ id, title, parentId, kind }) => [id, title, parentId, kind])).toEqual(
      all.map(({ pageId, values }) => [pageId, values['Name'], null, 'database_row']),
    );

    // The copy is independent of its original, also inside of a list value.
    const [copy] = copies;
    if (copy === undefined) throw new Error('Expected a copy');
    await store.updateRow?.(ALICE, ws, made.dataSourceId, row.id, { values: { Tags: ['z'] } });
    const kept = await store.getRow?.(ALICE, ws, made.dataSourceId, copy.id);
    expect(kept).toEqual(copy);
  });

  it('adds the suffix without cutting a character and keeps the page title equal', async () => {
    for (const [label, title, expected] of COPY_TITLES) {
      const { store, path, call } = await seed({ Name: title });
      const reply = await call('POST', path);
      expect((reply.json as DatabaseRowDto).values, label).toEqual({ Name: expected });
      expect(store.snapshot().pages.at(-1)?.title, label).toBe(expected);
      expect(expected.length, label).toBeLessThanOrEqual(500);
    }
  });

  it('keeps an empty title empty', async () => {
    for (const values of [{}, { Score: 1 }]) {
      const { store, path, call } = await seed(values);
      expect(((await call('POST', path)).json as DatabaseRowDto).values).toEqual(values);
      expect(store.snapshot().pages.at(-1)?.title).toBe('');
    }
  });

  it('rejects every other body and every other method, and writes nothing', async () => {
    const { store, path, call } = await seed();
    const before = store.snapshot();
    const bodies = ['{"values":{}}', '{"__proto__":1}', '[]', 'null', '"x"', '1', '{broken', ' '];
    for (const body of [...bodies, `{"x":"${'y'.repeat(1_048_576)}"}`])
      expect(outcome(await call('POST', path, body)), body.slice(0, 20)).toEqual([
        400,
        'invalid_body',
      ]);
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
      const reply = await call(method, path);
      expect(outcome(reply)).toEqual([405, 'method_not_allowed']);
      expect(reply.headers.get('allow')).toBe('POST');
    }
    expect(store.snapshot()).toEqual(before);
  });

  it('has the errors of PATCH in the same order', async () => {
    const { ws, made, other, store, row, call } = await seed();
    const before = store.snapshot();
    const ds = made.dataSourceId;
    const missing = randomUUID();
    const bad = '{"nonsense":true}';
    const cases: ReadonlyArray<readonly [string, string, string, string, number, string]> = [
      ['', 'bad', 'bad', 'bad', 401, 'invalid_token'],
      ['eve', 'bad', 'bad', 'bad', 400, 'invalid_workspace_id'],
      ['eve', ws, 'bad', 'bad', 400, 'invalid_data_source_id'],
      ['eve', ws, ds, 'bad', 400, 'invalid_body'],
      ['eve', ws, ds, row.id, 404, 'workspace_not_found'],
      ['alice', randomUUID(), ds, row.id, 404, 'workspace_not_found'],
      ['alice', ws, missing, row.id, 404, 'data_source_not_found'],
      ['alice', ws, ds, missing, 404, 'row_not_found'],
      ['alice', ws, other.dataSourceId, row.id, 404, 'row_not_found'],
      ['alice', ws, ds, row.id, 400, 'invalid_body'],
    ];
    for (const [user, w, d, r, status, code] of cases) {
      const item = `${rowsPath(w, d)}/${r}`;
      const copied = await call('POST', item + '/duplicate', bad, user);
      expect(outcome(copied)).toEqual([status, code]);
      expect(outcome(await call('PATCH', item, bad, user))).toEqual([status, code]);
    }
    const grant = async (level: string) => store.putDatabaseGrant?.(ALICE, ws, made.id, BOB, level);
    for (const [level, status, code] of [
      ['none', 404, 'data_source_not_found'],
      ['read', 403, 'forbidden'],
      ['comment', 403, 'forbidden'],
    ] as const) {
      await grant(level);
      for (const id of [row.id, missing])
        expect(
          outcome(await call('POST', `${rowsPath(ws, ds)}/${id}/duplicate`, bad, 'bob')),
        ).toEqual([status, code]);
    }
    expect(store.snapshot()).toEqual(before);
    await grant('edit');
    const allowed = await call('POST', `${rowsPath(ws, ds)}/${row.id}/duplicate`, '{}', 'bob');
    expect(allowed.status).toBe(201);
  });

  it('answers 404 row_not_found for a custom store without the method', async () => {
    const { store, path } = await seed();
    const { createDatabase, addRow, listRows } = store;
    const call = await serve({ createDatabase, addRow, listRows });
    expect(outcome(await call('POST', path))).toEqual([404, 'row_not_found']);
  });
});

it('copyRowValues rejects stored values that are no longer valid', () => {
  expect(new Set(COPY_INVALID.map(([prop]) => prop))).toEqual(new Set([...TYPES.keys(), 'Gone']));
  for (const [prop, value] of [...COPY_INVALID, COPY_INVALID_EMPTY_TITLE])
    expect(() => copyRowValues({ ...COPY_VALUES, [prop]: value }, TYPES), prop).toThrow(
      'Bad value: ' + prop,
    );
  for (const stored of [null, undefined, [], 'text'])
    expect(() => copyRowValues(stored, TYPES)).toThrow('values must be object');
});

const [WS, DS, ROW, PAGE] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const [NEW_ROW, NEW_PAGE] = [randomUUID(), randomUUID()];
type FakeOptions = {
  readonly values?: unknown;
  readonly level?: string | null;
  readonly parent?: string;
  readonly database?: string;
  readonly failing?: string;
};

/** A row whose page has the grant `level`, below a page with the grant `parent`. */
function fakePostgres(options: FakeOptions = {}) {
  const { values = COPY_VALUES, level = null, parent, database = null, failing } = options;
  const queries: { sql: string; params: readonly unknown[] }[] = [];
  const chain = [
    { page_id: PAGE, depth: 0, level, database_level: database },
    ...(parent === undefined ? [] : [{ page_id: randomUUID(), depth: 1, level: parent }]),
  ];
  const answer = (sql: string, params: readonly unknown[]): readonly object[] => {
    switch (sql) {
      case MEMBERSHIP_SQL:
        return [{}];
      case DATA_SOURCE_ID_SQL:
        return [{ id: DS, access_level: database }];
      case DATA_SOURCE_PROPERTIES_SQL:
        return COPY_PROPS;
      case SELECT_ROW_SQL:
        return params[2] === ROW ? [{ id: ROW, page_id: PAGE, values, page_chain: chain }] : [];
      case INSERT_ROW_PAGE_SQL:
        return [{ id: NEW_PAGE }];
      case INSERT_DATABASE_ROW_SQL:
        return [{ id: NEW_ROW, page_id: params[2], values: JSON.parse(String(params[3])) }];
      default:
        return [];
    }
  };
  const client = {
    query: async (sql: string, params: readonly unknown[] = []) => {
      queries.push({ sql, params });
      if (sql === failing) throw new Error('injected');
      return { rows: answer(sql, params) };
    },
    release: () => undefined,
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = createPostgresDatabaseRowsStore({ pool }) as Required<DatabaseRowsStore>;
  const inserts = [INSERT_ROW_PAGE_SQL, INSERT_DATABASE_ROW_SQL];
  return {
    store,
    sqls: () => queries.map(({ sql }) => sql),
    writes: () => queries.filter(({ sql }) => inserts.includes(sql)),
  };
}
const copyPath = (row = ROW) => `${rowsPath(WS, DS)}/${row}/duplicate`;

describe('row duplicate on Postgres (fake pool)', () => {
  it('takes the locks of addRow, reads the row once, and writes like addRow', async () => {
    const fake = fakePostgres();
    const copied = await fake.store.duplicateRow(ALICE, WS, DS, ROW);
    const values = { ...COPY_VALUES, Name: 'Plan (copy)' };
    expect(copied).toEqual({ id: NEW_ROW, pageId: NEW_PAGE, values });
    const added = fakePostgres();
    await added.store.addRow(ALICE, WS, DS, values);
    expect(fake.writes()).toEqual(added.writes());
    const access = [MEMBERSHIP_SQL, SHARE_WORKSPACE_SQL, SHARE_DATA_SOURCE_SQL, DATA_SOURCE_ID_SQL];
    const writes = [INSERT_ROW_PAGE_SQL, INSERT_DATABASE_ROW_SQL, 'COMMIT'];
    const configs = expect.stringContaining('type, config FROM properties') as string;
    const expected = [...access, DATA_SOURCE_PROPERTIES_SQL, configs, ...writes];
    expect(added.sqls().slice(2)).toEqual(expected);
    expect(fake.sqls().slice(2)).toEqual([
      ...access,
      DATA_SOURCE_PROPERTIES_SQL,
      SELECT_ROW_SQL,
      configs,
      ...writes,
    ]);
  });

  it('gives the titles of the in-memory store to the row and to its page', async () => {
    for (const [label, title, expected] of COPY_TITLES) {
      const fake = fakePostgres({ values: { Name: title } });
      const { values } = await fake.store.duplicateRow(ALICE, WS, DS, ROW, {});
      expect(values, label).toEqual({ Name: expected });
      expect(fake.writes()[0]?.params, label).toEqual([WS, expected]);
    }
    const untitled = fakePostgres({ values: { Score: 1 } });
    expect((await untitled.store.duplicateRow(ALICE, WS, DS, ROW)).values).toEqual({ Score: 1 });
    expect(untitled.writes()[0]?.params).toEqual([WS, '']);
  });

  it('needs edit on the database and any level except none on the row page', async () => {
    const missing = await (await serve(fakePostgres().store))('POST', copyPath(randomUUID()));
    expect(outcome(missing)).toEqual([404, 'row_not_found']);
    const cases: ReadonlyArray<readonly [FakeOptions, number, string?]> = [
      [{}, 201],
      [{ level: 'read' }, 201],
      [{ level: 'comment' }, 201],
      [{ level: 'read', parent: 'none' }, 201],
      [{ database: 'edit' }, 201],
      [{ level: 'none' }, 404, 'row_not_found'],
      [{ parent: 'none' }, 404, 'row_not_found'],
      [{ database: 'none', level: 'manage' }, 404, 'data_source_not_found'],
      [{ database: 'read', level: 'manage' }, 403, 'forbidden'],
    ];
    for (const [options, status, code] of cases) {
      const label = JSON.stringify(options);
      const fake = fakePostgres(options);
      const call = await serve(fake.store);
      const reply = await call('POST', copyPath());
      expect(reply.status, label).toBe(status);
      expect(fake.writes(), label).toHaveLength(status === 201 ? 2 : 0);
      if (code === undefined) continue;
      expect(outcome(reply), label).toEqual([status, code]);
      expect(fake.sqls().at(-1), label).toBe('ROLLBACK');
      // A wrong body must not tell a hidden row from a missing one.
      const wrongBody = await call('POST', copyPath(), '{"a":1}');
      expect(wrongBody.text, label).toBe(reply.text);
      if (code === 'row_not_found') expect(reply.text, label).toBe(missing.text);
    }
  });

  it('answers 400 for a stored value that is no longer valid and writes nothing', async () => {
    const broken = COPY_INVALID.map(([prop, value]) => ({ ...COPY_VALUES, [prop]: value }));
    for (const values of [...broken, null, ['x']]) {
      const fake = fakePostgres({ values });
      const reply = await (await serve(fake.store))('POST', copyPath());
      expect(outcome(reply)).toEqual([400, 'invalid_body']);
      expect(fake.writes()).toEqual([]);
      expect(fake.sqls().at(-1)).toBe('ROLLBACK');
    }
  });

  it('rolls back when the row cannot be written after its page', async () => {
    const fake = fakePostgres({ failing: INSERT_DATABASE_ROW_SQL });
    await expect(fake.store.duplicateRow(ALICE, WS, DS, ROW)).rejects.toThrow('injected');
    expect(fake.sqls().slice(-3)).toEqual([
      INSERT_ROW_PAGE_SQL,
      INSERT_DATABASE_ROW_SQL,
      'ROLLBACK',
    ]);
  });
});
