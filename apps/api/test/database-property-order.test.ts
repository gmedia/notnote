import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import type { CreatedDatabaseDto, DatabasePropertyDto } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  LIST_DATA_SOURCE_PROPERTIES_SQL,
  UPDATE_PROPERTY_POSITION_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import { LOCK_WORKSPACE_SQL, MEMBERSHIP_SQL } from '../src/postgres-store';
import { runServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };
type RawRow = Record<string, unknown>;
const TOK_A = 'Bearer stub:prop-order-alice';
const TOK_B = 'Bearer stub:prop-order-bob';
const USER_A = resolveStubUserId('prop-order-alice');
const PROPS = [
  { name: 'Name', type: 'title' as const },
  { name: 'Notes', type: 'text' as const },
  { name: 'Score', type: 'number' as const },
  { name: 'Done', type: 'checkbox' as const },
];
const REORDERED: DatabasePropertyDto[] = [
  { name: 'Done', type: 'checkbox', position: 0, config: {} },
  { name: 'Name', type: 'title', position: 1, config: {} },
  { name: 'Score', type: 'number', position: 2, config: { format: 'plain' } },
  { name: 'Notes', type: 'text', position: 3, config: {} },
];

async function withServer(fn: (base: string, ws: string) => Promise<void>): Promise<void> {
  const ws = randomUUID();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: ws, memberIds: [USER_A] }],
  });
  const signals = new EventEmitter();
  let out = '';
  let err = '';
  const done = runServer({
    env: { API_HOST: '127.0.0.1', API_PORT: '0' },
    signals,
    stdout: {
      write: (s: string) => {
        out += s;
      },
    },
    stderr: {
      write: (s: string) => {
        err += s;
      },
    },
    stopLimitMs: 2_000,
    databaseRowsStore: store,
  });
  try {
    let base = '';
    for (let i = 0; i < 200 && base === ''; i += 1) {
      const line = out.split('\n').find((l) => l.startsWith('Listening on http://'));
      base = line === undefined ? '' : line.slice('Listening on '.length).trim();
      if (base === '') await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(base).not.toBe('');
    await fn(base, ws);
  } finally {
    if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
    expect(await done).toBe(0);
    expect(err).toBe('');
  }
}

async function api(
  base: string,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<Res> {
  const headers: Record<string, string> = token === undefined ? {} : { authorization: token };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + path, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: res.status, headers: res.headers, text, json };
}

const propsPath = (ws: string, ds: string): string =>
  `/v1/workspaces/${ws}/data-sources/${ds}/properties`;
const orderPath = (ws: string, ds: string): string => `${propsPath(ws, ds)}-order`;
const databasesPath = (ws: string): string => `/v1/workspaces/${ws}/databases`;

async function expectError(pr: Promise<Res>, status: number, code: string): Promise<Res> {
  const r = await pr;
  expect(r.status, r.text).toBe(status);
  expect(r.json).toMatchObject({ error: { code } });
  return r;
}

async function makeDatabase(base: string, ws: string, title: string): Promise<CreatedDatabaseDto> {
  const r = await api(base, 'POST', databasesPath(ws), TOK_A, { title, properties: PROPS });
  expect(r.status, r.text).toBe(201);
  return r.json as CreatedDatabaseDto;
}

async function listDatabases(base: string, ws: string): Promise<CreatedDatabaseDto[]> {
  const r = await api(base, 'GET', databasesPath(ws), TOK_A);
  expect(r.status, r.text).toBe(200);
  return (r.json as { databases: CreatedDatabaseDto[] }).databases;
}

it('reorders properties and shows the order in the properties and database lists', async () => {
  await withServer(async (base, ws) => {
    const dbA = await makeDatabase(base, ws, 'DB A');
    const dbB = await makeDatabase(base, ws, 'DB B');
    const values = { Name: 'Row', Notes: 'text', Score: 3, Done: true };
    const rowsPath = `/v1/workspaces/${ws}/data-sources/${dbA.dataSourceId}/rows`;
    const row = await api(base, 'POST', rowsPath, TOK_A, { values });
    expect(row.status, row.text).toBe(201);

    const put = await api(base, 'PUT', orderPath(ws, dbA.dataSourceId), TOK_A, {
      names: REORDERED.map((p) => p.name),
    });
    expect(put.status, put.text).toBe(200);
    expect(put.json).toEqual({ properties: REORDERED });

    const listed = await api(base, 'GET', propsPath(ws, dbA.dataSourceId), TOK_A);
    expect(listed.status, listed.text).toBe(200);
    expect(listed.text).toBe(put.text);
    const databases = await listDatabases(base, ws);
    expect(databases.find((d) => d.id === dbA.id)?.properties).toEqual(REORDERED);
    expect(databases.find((d) => d.id === dbB.id)?.properties).toEqual(dbB.properties);
    const rows = await api(base, 'GET', rowsPath, TOK_A);
    expect(rows.json).toEqual({ rows: [row.json] });

    const added = await api(base, 'POST', propsPath(ws, dbA.dataSourceId), TOK_A, {
      name: 'Later',
      type: 'text',
    });
    expect(added.status, added.text).toBe(201);
    expect(added.json).toEqual({ name: 'Later', type: 'text', position: 4, config: {} });
  });
});

it('rejects every invalid body with 400 and leaves the order unchanged', async () => {
  await withServer(async (base, ws) => {
    const { dataSourceId: ds } = await makeDatabase(base, ws, 'DB A');
    const seeded = await api(base, 'PUT', orderPath(ws, ds), TOK_A, {
      names: REORDERED.map((p) => p.name),
    });
    expect(seeded.status, seeded.text).toBe(200);

    const names = PROPS.map((p) => p.name);
    const badBodies: unknown[] = [
      null,
      'names',
      names,
      {},
      { names, extra: true },
      { order: names },
      { names: 'Name' },
      { names: null },
      { names: { 0: 'Name' } },
      { names: ['Name', 'Notes', 'Score', 4] },
      { names: ['Name', 'Notes', 'Score', null] },
      { names: ['Name', 'Notes', 'Score', 'Score'] },
      { names: [...names, 'Name'] },
      { names: ['Name', 'Notes', 'Score'] },
      { names: [] },
      { names: ['Name', 'Notes', 'Score', 'Unknown'] },
      { names: [...names, 'Unknown'] },
      { names: ['Name', 'Notes', 'Score', ' Done '] },
      { names: ['Name', 'Notes', 'Score', 'done'] },
    ];
    for (const body of badBodies) {
      await expectError(api(base, 'PUT', orderPath(ws, ds), TOK_A, body), 400, 'invalid_body');
      const after = await api(base, 'GET', propsPath(ws, ds), TOK_A);
      expect(after.json, JSON.stringify(body)).toEqual({ properties: REORDERED });
    }
    expect((await listDatabases(base, ws))[0]?.properties).toEqual(REORDERED);
  });
});

it('enforces auth, membership, path IDs, and the PUT method', async () => {
  await withServer(async (base, ws) => {
    const { dataSourceId: ds, properties } = await makeDatabase(base, ws, 'DB A');
    const body = { names: REORDERED.map((p) => p.name) };

    await expectError(
      api(base, 'PUT', orderPath(ws, randomUUID()), TOK_A, body),
      404,
      'data_source_not_found',
    );
    await expectError(api(base, 'PUT', orderPath(ws, ds), TOK_B, body), 404, 'workspace_not_found');
    const noAuth = await expectError(
      api(base, 'PUT', orderPath(ws, ds), undefined, body),
      401,
      'invalid_token',
    );
    expect(noAuth.headers.get('www-authenticate')).toBe('Bearer');
    await expectError(
      api(base, 'PUT', orderPath('bad-ws', ds), TOK_A, body),
      400,
      'invalid_workspace_id',
    );
    await expectError(
      api(base, 'PUT', orderPath(ws, 'bad-ds'), TOK_A, body),
      400,
      'invalid_data_source_id',
    );
    for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
      const wrong = await api(
        base,
        method,
        orderPath(ws, ds),
        TOK_A,
        method === 'GET' ? undefined : body,
      );
      expect(wrong.status, wrong.text).toBe(405);
      expect(wrong.headers.get('allow')).toBe('PUT');
    }

    const after = await api(base, 'GET', propsPath(ws, ds), TOK_A);
    expect(after.json).toEqual({ properties });
  });
});

function fakePool(opts: { member?: boolean; dsFound?: boolean; lockedNames?: string[] } = {}) {
  const queries: { sql: string; params: unknown[] }[] = [];
  let locked = false;
  const client = {
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: RawRow[] }> => {
      queries.push({ sql, params });
      if (sql === MEMBERSHIP_SQL) return { rows: (opts.member ?? true) ? [{ ok: 1 }] : [] };
      if (sql === DATA_SOURCE_ID_SQL)
        return { rows: (opts.dsFound ?? true) ? [{ id: params[1] }] : [] };
      if (sql === LOCK_WORKSPACE_SQL) locked = true;
      if (sql === DATA_SOURCE_PROPERTIES_SQL) {
        const names = locked ? (opts.lockedNames ?? ['A', 'B']) : ['A', 'B'];
        return { rows: names.map((name) => ({ name, type: 'text' })) };
      }
      if (sql === LIST_DATA_SOURCE_PROPERTIES_SQL)
        return {
          rows: queries
            .filter((q) => q.sql === UPDATE_PROPERTY_POSITION_SQL)
            .map((q) => ({ name: q.params[3], type: 'text', position: q.params[2] })),
        };
      return { rows: [] };
    },
    release: () => undefined,
  };
  return { pool: { connect: async () => client } as unknown as Pool, queries };
}

it('Postgres store validates the names it re-reads under the workspace lock before updating', async () => {
  const ws = randomUUID();
  const ds = randomUUID();
  const reorder = async (pool: Pool, names: string[]) => {
    const store = createPostgresDatabaseRowsStore({ pool });
    if (!store.reorderProperties) throw new Error('reorderProperties missing');
    return store.reorderProperties(USER_A, ws, ds, { names });
  };

  const ok = fakePool();
  await expect(reorder(ok.pool, ['B', 'A'])).resolves.toEqual([
    { name: 'B', type: 'text', position: 0, config: {} },
    { name: 'A', type: 'text', position: 1, config: {} },
  ]);
  const sqls = ok.queries.map((q) => q.sql);
  const lockAt = sqls.indexOf(LOCK_WORKSPACE_SQL);
  const lockedReadAt = sqls.lastIndexOf(DATA_SOURCE_PROPERTIES_SQL);
  const firstUpdateAt = sqls.indexOf(UPDATE_PROPERTY_POSITION_SQL);
  expect(sqls.indexOf(MEMBERSHIP_SQL)).toBeLessThan(sqls.indexOf(DATA_SOURCE_ID_SQL));
  expect(sqls.indexOf(DATA_SOURCE_ID_SQL)).toBeLessThan(lockAt);
  expect(lockAt).toBeLessThan(lockedReadAt);
  expect(lockedReadAt).toBeLessThan(firstUpdateAt);
  expect(
    ok.queries.filter((q) => q.sql === UPDATE_PROPERTY_POSITION_SQL).map((q) => q.params),
  ).toEqual([
    [ws, ds, 0, 'B'],
    [ws, ds, 1, 'A'],
  ]);
  expect(sqls.at(-1)).toBe('COMMIT');

  const stale = fakePool({ lockedNames: ['A', 'B', 'AddedMeanwhile'] });
  await expect(reorder(stale.pool, ['B', 'A'])).rejects.toMatchObject({ code: 'invalid_body' });
  expect(stale.queries.some((q) => q.sql === UPDATE_PROPERTY_POSITION_SQL)).toBe(false);
  expect(stale.queries.at(-1)?.sql).toBe('ROLLBACK');

  const stranger = fakePool({ member: false });
  await expect(reorder(stranger.pool, ['B', 'A'])).rejects.toMatchObject({
    code: 'workspace_not_found',
  });
  const missing = fakePool({ dsFound: false });
  await expect(reorder(missing.pool, ['B', 'A'])).rejects.toMatchObject({
    code: 'data_source_not_found',
  });
  for (const { queries } of [stranger, missing])
    expect(queries.some((q) => q.sql === LOCK_WORKSPACE_SQL)).toBe(false);
});
