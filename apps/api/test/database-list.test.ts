import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { Server } from 'node:http';
import { databaseGrantLevelSql } from '@notnote/db-engine';
import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import { DATABASE_PROPERTY_TYPES } from '../src/database-rows';
import type { CreatedDatabaseDto, DatabasePropertyType } from '../src/database-rows';
import type { DatabaseRowsStore } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import { createPostgresDatabaseRowsStore } from '../src/postgres-database-rows-store';
import { LIST_DATABASES_SQL, LIST_PROPERTIES_SQL } from '../src/postgres-database-rows-store';
import { LIST_DATA_SOURCES_SQL } from '../src/postgres-database-rows-store';
import { MEMBERSHIP_SQL } from '../src/postgres-store';
import { createApiServer, runServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };
type H = Record<string, string>;
type RawRow = Record<string, unknown>;
type Props = { name: string; type: DatabasePropertyType }[];
type PT = [string, DatabasePropertyType, number];
const ALICE = 'Bearer stub:alice';
const BOB = 'Bearer stub:bob';
const ORIGIN = 'https://app.example.test';
const DB_KEYS = ['id', 'dataSourceId', 'title', 'properties'];
const PROP_KEYS = ['name', 'type', 'position'];
const uuid = randomUUID;
const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    if (s.listening) await new Promise((r) => s.close(r));
  }
});
async function start(options: Parameters<typeof createApiServer>[0] = {}): Promise<string> {
  const server = createApiServer(options);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('No TCP address');
  return `http://127.0.0.1:${addr.port}`;
}
async function api(
  u: string,
  m: string,
  p: string,
  tok?: string,
  b?: unknown,
  x?: H,
): Promise<Res> {
  const headers: H = { ...(tok === undefined ? {} : { authorization: tok }), ...(x ?? {}) };
  const payload = b === undefined ? undefined : JSON.stringify(b);
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const body = m !== 'GET' && m !== 'HEAD' && payload !== undefined ? payload : undefined;
  const res = await fetch(u + p, { method: m, headers, ...(body === undefined ? {} : { body }) });
  const text = await res.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: res.status, headers: res.headers, text, json };
}
const get = (u: string, p: string, tok?: string) => api(u, 'GET', p, tok);
const post = (u: string, p: string, tok?: string, b?: unknown) => api(u, 'POST', p, tok, b);
const codeOf = (j: unknown) => (j as { error?: { code?: string } })?.error?.code ?? '';
const listOf = (j: unknown) => (j as { databases: CreatedDatabaseDto[] }).databases;
const dbPath = (ws: string) => `/v1/workspaces/${ws}/databases`;
const p = (name: string, type: DatabasePropertyType) => ({ name, type });
const seed = (id: string, ...memberIds: string[]) => ({ id, memberIds });
async function makeWs(u: string, tok = ALICE): Promise<string> {
  const r = await post(u, '/v1/workspaces', tok, { name: 'WS', slug: 'ws-' + uuid() });
  expect(r.status).toBe(201);
  return (r.json as { id: string }).id.toLowerCase();
}
async function makeDb(u: string, ws: string, title: string, props: Props, tok = ALICE) {
  const r = await post(u, dbPath(ws), tok, { title, properties: props });
  expect(r.status).toBe(201);
  return r.json as CreatedDatabaseDto;
}
function callList(
  s: DatabaseRowsStore,
  u: string,
  w: string,
): Promise<readonly CreatedDatabaseDto[]> {
  const fn = s.listDatabases;
  if (fn === undefined) throw new Error('listDatabases missing');
  return fn.call(s, u, w);
}
function checkShape(d: CreatedDatabaseDto): void {
  expect(Object.keys(d)).toEqual(DB_KEYS);
  for (const pr of d.properties) expect(Object.keys(pr)).toEqual([...PROP_KEYS, 'config']);
}
function dto(id: string, dataSourceId: string, title: string, ps: PT[]): CreatedDatabaseDto {
  const configOf = (type: DatabasePropertyType) =>
    type === 'number' ? { format: 'plain' as const } : type === 'select' ? { options: [] } : {};
  const properties = ps.map(([name, type, position]) => {
    return { name, type, position, config: configOf(type) };
  });
  return { id, dataSourceId, title, properties };
}
const t = (name: string, type: DatabasePropertyType, position: number): PT => [
  name,
  type,
  position,
];
const dsRow = (id: string, database_id: string) => ({ id, database_id });
const dbRow = (id: string, title: string) => ({ id, title });
const rejCode = (pr: Promise<unknown>, code: string) => expect(pr).rejects.toMatchObject({ code });
async function errOf(pr: Promise<Res>, status: number, code: string): Promise<Res> {
  const r = await pr;
  expect(r.status).toBe(status);
  expect(codeOf(r.json)).toBe(code);
  return r;
}
function noLeak(r: Res, secrets: string[]): void {
  for (const s of secrets) expect(r.text).not.toContain(s);
}
function spyStore(store = createInMemoryDatabaseRowsStore()) {
  const cSpy = vi.fn(store.createDatabase);
  const lSpy = vi.fn((u: string, w: string) => callList(store, u, w));
  const proxy: DatabaseRowsStore = {
    createDatabase: cSpy,
    addRow: store.addRow,
    listRows: store.listRows,
    listDatabases: lSpy,
  };
  return { proxy, cSpy, lSpy };
}
function fakeListPool(
  opts: { isMember?: boolean; dbs?: RawRow[]; dss?: RawRow[]; props?: RawRow[] } = {},
) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const releases: boolean[] = [];
  const client = {
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: RawRow[] }> => {
      queries.push({ sql, params });
      if (sql === MEMBERSHIP_SQL) return { rows: (opts.isMember ?? true) ? [{ ok: 1 }] : [] };
      if (sql === LIST_DATABASES_SQL) return { rows: opts.dbs ?? [] };
      if (sql === LIST_DATA_SOURCES_SQL) return { rows: opts.dss ?? [] };
      if (sql === LIST_PROPERTIES_SQL) return { rows: opts.props ?? [] };
      return { rows: [] };
    },
    release: (destroy?: boolean) => {
      releases.push(Boolean(destroy));
    },
  };
  const connect = vi.fn(async () => client);
  return { pool: { connect } as unknown as Pool, connect, queries, releases };
}

it('default-wired member GET returns empty then one database in position and key order', async () => {
  const u = await start();
  const ws = await makeWs(u);
  const empty = await get(u, dbPath(ws), ALICE);
  expect(empty.status).toBe(200);
  expect(empty.json).toEqual({ databases: [] });
  expect(Object.keys(empty.json as object)).toEqual(['databases']);
  const ps = [p('Name', 'title'), p('Zeta', 'number'), p('Alpha', 'text'), p('Done', 'checkbox')];
  const d1 = await makeDb(u, ws, 'Tasks', ps);
  const r = await get(u, dbPath(ws), ALICE);
  expect(r.status).toBe(200);
  expect(listOf(r.json).length).toBe(1);
  const first = listOf(r.json)[0];
  if (first === undefined) throw new Error('missing db');
  checkShape(first);
  expect(first.properties.map((x) => x.position)).toEqual([0, 1, 2, 3]);
  expect(first.properties.map((x) => x.name)).toEqual(['Name', 'Zeta', 'Alpha', 'Done']);
  expect(first.properties[0]).toEqual({ name: 'Name', type: 'title', position: 0, config: {} });
  expect(first.properties.map((x) => x.config)).toEqual([{}, { format: 'plain' }, {}, {}]);
  expect([first.id, first.dataSourceId]).toEqual([d1.id, d1.dataSourceId]);
});

it('lists two created databases with dataSourceIds matching their POST responses', async () => {
  const u = await start({ databaseRowsStore: createInMemoryDatabaseRowsStore() });
  const ws = uuid();
  const pb = [p('Name', 'title'), p('Txt', 'text'), p('Ok', 'checkbox')];
  const dA = await makeDb(u, ws, 'A tasks', [p('Name', 'title'), p('N', 'number')]);
  const dB = await makeDb(u, ws, 'B notes', pb);
  expect(dA.dataSourceId).not.toBe(dB.dataSourceId);
  const r = await get(u, dbPath(ws) + '?foo=1', ALICE);
  expect(r.status).toBe(200);
  expect(listOf(r.json).length).toBe(2);
  for (const exp of [dA, dB]) {
    const got = listOf(r.json).find((x) => x.id === exp.id);
    if (got === undefined) throw new Error('missing db');
    checkShape(got);
    expect(got.dataSourceId).toBe(exp.dataSourceId);
    expect(got.title).toBe(exp.title);
    expect(got.properties).toEqual(exp.properties);
  }
});

it('returns 401 before store without valid auth and 400 on bad UUID before store', async () => {
  const s = spyStore();
  const u = await start({ databaseRowsStore: s.proxy });
  const path = dbPath(uuid());
  for (const tok of [undefined, 'Bearer nope', 'Basic abc', 'Token stub:alice']) {
    const r = await errOf(get(u, path, tok), 401, 'invalid_token');
    if (tok === undefined) expect(r.headers.get('www-authenticate')).toBe('Bearer');
  }
  await errOf(get(u, dbPath('bad-uuid')), 401, 'invalid_token');
  await errOf(get(u, dbPath('bad-uuid'), ALICE), 400, 'invalid_workspace_id');
  expect(s.lSpy).not.toHaveBeenCalled();
  expect(s.cSpy).not.toHaveBeenCalled();
});

it('hides databases from non-members with 404 and no title or id leaks', async () => {
  const [wsA, wsB] = [uuid(), uuid()];
  const wsSeeds = [seed(wsA, resolveStubUserId('alice')), seed(wsB, resolveStubUserId('bob'))];
  const store = createInMemoryDatabaseRowsStore({ workspaces: wsSeeds });
  const u = await start({ databaseRowsStore: store });
  const pb = [p('Name', 'title'), p('OnlyB', 'text')];
  const dA = await makeDb(u, wsA, 'SECRET_A_' + uuid(), [p('Name', 'title'), p('OnlyA', 'text')]);
  const dB = await makeDb(u, wsB, 'SECRET_B_' + uuid(), pb, BOB);
  const own = await get(u, dbPath(wsA), ALICE);
  expect(own.status).toBe(200);
  expect(listOf(own.json).length).toBe(1);
  noLeak(own, [dB.title, dB.id, dB.dataSourceId]);
  const cross = await errOf(get(u, dbPath(wsB), ALICE), 404, 'workspace_not_found');
  noLeak(cross, [dB.title, dB.id, dB.dataSourceId]);
  const stranger = await get(u, dbPath(wsA), 'Bearer stub:stranger-' + uuid());
  expect(stranger.status).toBe(404);
  noLeak(stranger, [dA.title, dA.id]);
  const u2 = await start();
  const wsDefB = await makeWs(u2, BOB);
  await makeWs(u2, ALICE);
  const dDefB = await makeDb(u2, wsDefB, 'DEF_SECRET_' + uuid(), [p('Name', 'title')], BOB);
  const defCross = await errOf(get(u2, dbPath(wsDefB), ALICE), 404, 'workspace_not_found');
  noLeak(defCross, [dDefB.title, dDefB.id]);
  const deny = async () => {
    throw new NotNoteError('workspace_not_found', 'Workspace not found');
  };
  const failing: DatabaseRowsStore = {
    createDatabase: store.createDatabase,
    addRow: store.addRow,
    listRows: store.listRows,
    listDatabases: deny,
  };
  await errOf(
    get(await start({ databaseRowsStore: failing }), dbPath(uuid()), ALICE),
    404,
    'workspace_not_found',
  );
});

it('scopes in-memory lists across colliding IDs and returns fresh unmutated copies', async () => {
  const [wsA, wsB, dbShared, dsA, dsB] = [uuid(), uuid(), uuid(), uuid(), uuid()];
  expect(new Set([dbShared, dsA, dsB]).size).toBe(3);
  const queue = [dbShared, dsA, dbShared, dsB];
  const opts = {
    workspaces: [seed(wsA, 'uA'), seed(wsB, 'uB')],
    createId: () => queue.shift() ?? uuid(),
  };
  const store = createInMemoryDatabaseRowsStore(opts);
  const inA = { title: 'DB Alpha', properties: [p('Name', 'title'), p('Txt', 'text')] };
  const inB = { title: 'DB Beta', properties: [p('Name', 'title'), p('Num', 'number')] };
  const dbARec = await store.createDatabase('uA', wsA, inA);
  const dbBRec = await store.createDatabase('uB', wsB, inB);
  expect([dbARec.id, dbBRec.id]).toEqual([dbShared, dbShared]);
  expect([dbARec.dataSourceId, dbBRec.dataSourceId]).toEqual([dsA, dsB]);
  const tA: PT[] = [t('Name', 'title', 0), t('Txt', 'text', 1)];
  const tB: PT[] = [t('Name', 'title', 0), t('Num', 'number', 1)];
  const listA = await callList(store, 'uA', wsA);
  expect(listA).toEqual([dto(dbShared, dsA, 'DB Alpha', tA)]);
  const listB = await callList(store, 'uB', wsB);
  expect(listB).toEqual([dto(dbShared, dsB, 'DB Beta', tB)]);
  await rejCode(callList(store, 'stranger', wsB), 'workspace_not_found');
  await rejCode(callList(store, 'uA', 'not-a-uuid'), 'invalid_workspace_id');
  expect(await callList(store, 'uA', wsA.toUpperCase())).toEqual(listA);
  const beforeSnap = store.snapshot();
  const first = listA[0];
  const p1 = first?.properties[1];
  if (first === undefined || p1 === undefined) throw new Error('missing entry');
  const propsArr = first.properties;
  const propObj = p1;
  p1.name = 'BAD';
  p1.type = 'number';
  p1.position = 42;
  first.title = 'BAD TITLE';
  first.properties.push({ name: 'Extra', type: 'text', position: 99 });
  const r2 = await callList(store, 'uA', wsA);
  expect(r2).toEqual([dbARec]);
  expect(store.snapshot()).toEqual(beforeSnap);
  expect(first).not.toBe(r2[0]);
  expect(propsArr).not.toBe(r2[0]?.properties);
  expect(propObj).not.toBe(r2[0]?.properties[1]);
  const rowVals = { Name: 'row1', Txt: 'still text' };
  await expect(store.addRow('uA', wsA, dbARec.dataSourceId, rowVals)).resolves.toBeDefined();
});

it('returns 405 with Allow GET and POST plus clean CORS and non-CORS preflights', async () => {
  const s = spyStore();
  const u = await start({ corsOrigin: ORIGIN, databaseRowsStore: s.proxy });
  const path = dbPath(uuid());
  for (const m of ['PUT', 'PATCH', 'DELETE', 'HEAD']) {
    const r = await api(u, m, path, ALICE);
    expect(r.status).toBe(405);
    if (m !== 'HEAD') expect(codeOf(r.json)).toBe('method_not_allowed');
    expect(r.headers.get('allow')).toBe('GET, POST');
    expect(r.headers.get('allow')).toContain('GET');
    expect(r.headers.get('allow')).toContain('POST');
  }
  const opt = await api(u, 'OPTIONS', path);
  expect(opt.status).toBe(405);
  expect(opt.headers.get('allow')).toBe('GET, POST');
  expect(opt.headers.get('access-control-allow-methods')).toBeNull();
  const hdr = (m: string): H => ({ origin: ORIGIN, 'access-control-request-method': m });
  for (const m of ['GET', 'POST']) {
    const pre = await api(u, 'OPTIONS', path, undefined, undefined, hdr(m));
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-methods')).toBe('GET, POST');
    expect(pre.headers.get('access-control-allow-headers')).toBe('authorization, content-type');
  }
  const disallowed = await api(u, 'OPTIONS', path, undefined, undefined, hdr('PUT'));
  expect(disallowed.status).toBe(405);
  expect(disallowed.headers.get('allow')).toBe('GET, POST');
  expect(s.lSpy).not.toHaveBeenCalled();
  expect(s.cSpy).not.toHaveBeenCalled();
});

it('returns clean 404 data_source_not_found when listDatabases is undefined and keeps POST working', async () => {
  const [dbId, dsId] = [uuid(), uuid()];
  const createDatabase: DatabaseRowsStore['createDatabase'] = async (_u, _w, b) => {
    const properties = b.properties.map((pr, position) => ({ ...pr, position }));
    return { id: dbId, dataSourceId: dsId, title: b.title, properties };
  };
  const addRow = async () => ({ id: uuid(), pageId: uuid(), values: {} });
  const listRows = async () => ({ rows: [] });
  const partial: DatabaseRowsStore = { createDatabase, addRow, listRows };
  const createSpy = vi.fn(createDatabase);
  partial.createDatabase = createSpy;
  const u = await start({ databaseRowsStore: partial });
  const r = await get(u, dbPath(uuid()), ALICE);
  expect(r.status).toBe(404);
  expect(codeOf(r.json)).toBe('data_source_not_found');
  expect(r.text).not.toContain('internal_error');
  expect(Object.keys(r.json as object)).toEqual(['error']);
  const body = { title: 'AfterGuard', properties: [p('Name', 'title')] };
  expect((await post(u, dbPath(uuid()), ALICE, body)).status).toBe(201);
  expect(createSpy).toHaveBeenCalledTimes(1);
  expect((await get(u, '/v1/health')).status).toBe(200);
});

it('assembles Postgres lists in one tx with exact SQL, default DS, type filter and numeric sort', async () => {
  const [ws, dbA, dbB, dsA1, dsB1, dsB2] = [uuid(), uuid(), uuid(), uuid(), uuid(), uuid()];
  const Q1 = `SELECT id, title, parent_page_id, ${databaseGrantLevelSql('$1', 'databases.id', '$2')} AS access_level FROM databases WHERE workspace_id = $1 ORDER BY created_at ASC, id ASC`;
  const Q2 =
    'SELECT id, database_id FROM data_sources WHERE workspace_id = $1 ORDER BY created_at ASC, id ASC';
  const Q3 =
    'SELECT data_source_id, name, type, position FROM properties WHERE workspace_id = $1 ORDER BY position ASC';
  expect(LIST_DATABASES_SQL).toBe(Q1);
  expect(LIST_DATA_SOURCES_SQL).toBe(Q2);
  expect(LIST_PROPERTIES_SQL).toBe(Q3);
  const dss = [dsRow(dsB1, dbB), dsRow(dsB2, dbB), dsRow(dsA1, dbA)];
  const props: RawRow[] = [
    { data_source_id: dsB1, name: 'Done', type: 'checkbox', position: 2, config: { c: 1 } },
    { data_source_id: dsB1, name: 'Status', type: 'select', position: 1 },
    { data_source_id: dsB1, name: 'Count', type: 'number', position: 10 },
    { data_source_id: dsB1, name: 'Name', type: 'title', position: 0 },
    { data_source_id: dsB2, name: 'OtherDsProp', type: 'text', position: 0 },
    { data_source_id: dsA1, name: 'Name', type: 'title', position: 0 },
    { data_source_id: dsA1, name: 'When', type: 'date', position: 1 },
  ];
  const dbs = [dbRow(dbB.toUpperCase(), 'B title'), dbRow(dbA.toUpperCase(), 'A title')];
  const f = fakeListPool({ dbs, dss, props });
  const store = createPostgresDatabaseRowsStore({ pool: f.pool });
  const r1 = await callList(store, 'user-1', ws.toUpperCase());
  const tB: PT[] = [
    t('Name', 'title', 0),
    t('Status', 'select', 1),
    t('Done', 'checkbox', 2),
    t('Count', 'number', 10),
  ];
  const expected = [
    dto(dbB, dsB1, 'B title', tB),
    dto(dbA, dsA1, 'A title', [
      ['Name', 'title', 0],
      ['When', 'date', 1],
    ]),
  ];
  expect(r1).toEqual(expected);
  for (const d of r1) checkShape(d);
  const sqls = f.queries.map((q) => q.sql);
  expect(sqls.slice(3, 6)).toEqual([Q1, Q2, Q3]);
  const HEAD = ['BEGIN', "SELECT set_config('app.workspace_id', $1, true)", MEMBERSHIP_SQL];
  const configs = expect.stringContaining('type, config FROM properties') as string;
  expect(sqls).toEqual([...HEAD, Q1, Q2, Q3, configs, 'COMMIT']);
  expect(f.queries[1]?.params).toEqual([ws]);
  expect(f.queries[2]?.params).toEqual([ws, 'user-1']);
  expect(f.queries.slice(3, 6).map((q) => q.params)).toEqual([[ws, 'user-1'], [ws], [ws]]);
  expect(f.connect).toHaveBeenCalledTimes(1);
  expect(f.releases).toEqual([false]);
  const firstProp = r1[0]?.properties[0];
  if (firstProp === undefined) throw new Error('missing prop');
  firstProp.name = 'MUTATED';
  const r2 = await callList(store, 'user-1', ws);
  expect(r2).toEqual(expected);
  expect(r2[0]).not.toBe(r1[0]);
  expect(r2[0]?.properties).not.toBe(r1[0]?.properties);
});

it('rejects Postgres non-members before list SELECTs with rollback and bad UUID before connect', async () => {
  const f = fakeListPool({ isMember: false, dbs: [{ id: uuid(), title: 'Secret' }] });
  const store = createPostgresDatabaseRowsStore({ pool: f.pool });
  await rejCode(callList(store, 'nonmember', uuid()), 'workspace_not_found');
  const HEAD = ['BEGIN', "SELECT set_config('app.workspace_id', $1, true)", MEMBERSHIP_SQL];
  expect(f.queries.map((q) => q.sql)).toEqual([...HEAD, 'ROLLBACK']);
  expect(f.releases).toEqual([false]);
  expect(f.connect).toHaveBeenCalledTimes(1);
  const f2 = fakeListPool();
  const store2 = createPostgresDatabaseRowsStore({ pool: f2.pool });
  await rejCode(callList(store2, 'u', 'not-a-uuid'), 'invalid_workspace_id');
  expect(f2.connect).not.toHaveBeenCalled();
  expect(f2.queries).toEqual([]);
});

it('returns all 13 property types without a target via runServer in-memory HTTP in position order', async () => {
  const types = DATABASE_PROPERTY_TYPES.filter(
    (type) => !['relation', 'rollup', 'formula'].includes(type),
  );
  const shuffled: DatabasePropertyType[] = [
    'status',
    'phone',
    'multi_select',
    'title',
    'date',
    'url',
    'checkbox',
    'email',
    'text',
    'select',
    'number',
    'last_edited_time',
    'created_time',
  ];
  expect(shuffled).toHaveLength(13);
  expect([...shuffled].sort()).toEqual([...types].sort());
  const props = shuffled.map((type, i) => p('Col' + i + '_' + type, type));
  const signals = new EventEmitter();
  let out = '';
  let errText = '';
  const exitP = runServer({
    env: { API_HOST: '127.0.0.1', API_PORT: '0' },
    signals,
    stdout: {
      write: (s: string) => {
        out += s;
      },
    },
    stderr: {
      write: (s: string) => {
        errText += s;
      },
    },
    stopLimitMs: 2_000,
  });
  try {
    let base = '';
    for (let i = 0; i < 200 && base === ''; i += 1) {
      const line = out.split('\n').find((l) => l.startsWith('Listening on http://'));
      base = line === undefined ? '' : line.slice('Listening on '.length).trim();
      if (base === '') await new Promise((r) => setTimeout(r, 10));
    }
    expect(base).not.toBe('');
    const wsList = await post(base, '/v1/workspaces', ALICE, {
      name: 'AllWS',
      slug: 'all-' + uuid(),
    });
    expect(wsList.status).toBe(201);
    const ws = (wsList.json as { id: string }).id;
    const createdInWs = await makeDb(base, ws, 'All types', props);
    expect(createdInWs.properties).toHaveLength(13);
    const listed = await get(base, dbPath(ws), ALICE);
    expect(listed.status).toBe(200);
    const dbs = listOf(listed.json);
    expect(dbs).toHaveLength(1);
    const got = dbs[0];
    if (got === undefined) throw new Error('missing db');
    checkShape(got);
    expect(Object.keys(got).sort()).toEqual([...DB_KEYS].sort());
    expect(got.id).toBe(createdInWs.id);
    expect(got.dataSourceId).toBe(createdInWs.dataSourceId);
    expect(got.title).toBe('All types');
    expect(got.properties).toHaveLength(13);
    expect(got.properties.map((pr) => pr.type)).toEqual(shuffled);
    expect(got.properties.map((pr) => pr.position)).toEqual([...Array(13).keys()]);
    expect(got.properties.map((pr) => pr.name)).toEqual(props.map((pr) => pr.name));
    const [none, options, format] = [{}, { options: [] }, { format: 'plain' }];
    const configs = [
      options,
      none,
      options,
      none,
      none,
      none,
      none,
      none,
      none,
      options,
      format,
      none,
      none,
    ];
    expect(got.properties.map((pr) => pr.config)).toEqual(configs);
    expect(errText).toBe('');
  } finally {
    if (signals.listenerCount('SIGTERM') > 0) {
      signals.emit('SIGTERM');
      expect(await exitP).toBe(0);
    }
  }
});

it('Postgres listDatabases returns all 16 types, numeric position sort, and drops legacy types', async () => {
  expect(DATABASE_PROPERTY_TYPES).toHaveLength(16);
  const [ws, dbId, dsId, dsOther] = [uuid(), uuid(), uuid(), uuid()];
  const positionOrder = [10, 2, 15, 7, 12, 0, 9, 13, 1, 14, 8, 4, 6, 11, 3, 5];
  const legacyTypes = ['people', 'files', 'not_a_type'];
  const props: RawRow[] = [];
  for (const position of positionOrder) {
    const type = DATABASE_PROPERTY_TYPES[position];
    if (type === undefined) throw new Error('bad fixture position ' + String(position));
    props.push({ data_source_id: dsId.toUpperCase(), name: 'Prop' + position, type, position });
  }
  for (const [i, type] of legacyTypes.entries()) {
    props.push({ data_source_id: dsId, name: 'Legacy' + i, type, position: 20 + i });
  }
  props.push({ data_source_id: dsOther, name: 'OtherDs', type: 'status', position: 0 });
  const f = fakeListPool({
    dbs: [dbRow(dbId.toUpperCase(), 'Schema DB')],
    dss: [dsRow(dsId.toUpperCase(), dbId.toUpperCase())],
    props,
  });
  const store = createPostgresDatabaseRowsStore({ pool: f.pool });
  const listed = await callList(store, 'user-all', ws.toUpperCase());
  expect(listed).toHaveLength(1);
  const got = listed[0];
  if (got === undefined) throw new Error('missing db');
  expect(Object.keys(got).sort()).toEqual(['dataSourceId', 'id', 'properties', 'title']);
  expect(got.id).toBe(dbId);
  expect(got.dataSourceId).toBe(dsId);
  expect(got.title).toBe('Schema DB');
  expect(got.properties).toHaveLength(16);
  expect(got.properties.map((pr) => pr.position)).toEqual([...Array(16).keys()]);
  expect(got.properties.map((pr) => pr.type)).toEqual([...DATABASE_PROPERTY_TYPES]);
  expect(got.properties.map((pr) => pr.name)).toEqual(
    DATABASE_PROPERTY_TYPES.map((_type, position) => 'Prop' + position),
  );
  expect(got.properties.some((pr) => legacyTypes.includes(pr.type))).toBe(false);
  for (const pr of got.properties)
    expect(Object.keys(pr).sort()).toEqual(['config', 'name', 'position', 'type']);
  expect(f.queries.map((q) => q.sql)).toEqual([
    'BEGIN',
    "SELECT set_config('app.workspace_id', $1, true)",
    MEMBERSHIP_SQL,
    LIST_DATABASES_SQL,
    LIST_DATA_SOURCES_SQL,
    LIST_PROPERTIES_SQL,
    expect.stringContaining('type, config FROM properties'),
    'COMMIT',
  ]);
  expect(LIST_PROPERTIES_SQL).toBe(
    'SELECT data_source_id, name, type, position FROM properties WHERE workspace_id = $1 ORDER BY position ASC',
  );
  expect(f.releases).toEqual([false]);
});
