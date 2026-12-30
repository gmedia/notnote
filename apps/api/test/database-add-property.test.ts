import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import { afterEach, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import {
  DATABASE_PROPERTY_TYPES,
  validateAddPropertyInput,
  validateCreateDatabaseInput,
} from '../src/database-rows';
import type { CreatedDatabaseDto, DatabasePropertyDto } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  INSERT_PROPERTY_COLUMN_SQL,
  NEXT_PROPERTY_POSITION_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import { LOCK_WORKSPACE_SQL, MEMBERSHIP_SQL } from '../src/postgres-store';
import { runServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };
type H = Record<string, string>;
type RawRow = Record<string, unknown>;
const ALICE = 'Bearer stub:alice';
const BOB = 'Bearer stub:bob';
const PROP_KEYS = ['name', 'position', 'type'];
const uuid = randomUUID;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const stop = cleanups.pop();
    if (stop !== undefined) await stop();
  }
});

async function start(options: Partial<Parameters<typeof runServer>[0]> = {}): Promise<string> {
  const signals = new EventEmitter();
  const out: string[] = [];
  const errs: string[] = [];
  const exitP = runServer({
    env: { API_HOST: '127.0.0.1', API_PORT: '0' },
    signals,
    stdout: {
      write: (s: string) => {
        out.push(s);
      },
    },
    stderr: {
      write: (s: string) => {
        errs.push(s);
      },
    },
    stopLimitMs: 2_000,
    ...options,
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
    expect(await exitP).toBe(0);
  };
  cleanups.push(stop);
  for (let i = 0; i < 400; i += 1) {
    const text = out.join('');
    const marker = 'Listening on http://';
    const at = text.indexOf(marker);
    if (at !== -1) {
      const rest = text.slice(at + 'Listening on '.length);
      const nl = rest.indexOf('\n');
      return (nl === -1 ? rest : rest.slice(0, nl)).trim();
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  await stop();
  throw new Error('Server did not start: ' + out.join('') + errs.join(''));
}

async function api(u: string, m: string, p: string, tok?: string, b?: unknown): Promise<Res> {
  const headers: H = tok === undefined ? {} : { authorization: tok };
  const payload = b === undefined ? undefined : JSON.stringify(b);
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const body = m !== 'GET' && m !== 'HEAD' && payload !== undefined ? payload : undefined;
  const res = await fetch(u + p, { method: m, headers, ...(body === undefined ? {} : { body }) });
  const text = await res.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: res.status, headers: res.headers, text, json };
}

async function errOf(pr: Promise<Res>, status: number, code: string): Promise<Res> {
  const r = await pr;
  expect(r.status, r.text).toBe(status);
  expect(codeOf(r.json), r.text).toBe(code);
  return r;
}

const codeOf = (j: unknown) => (j as { error?: { code?: string } })?.error?.code ?? '';
const propPath = (ws: string, ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}/properties`;
const dbPath = (ws: string) => `/v1/workspaces/${ws}/databases`;
const rowsPath = (ws: string, ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}/rows`;

async function makeDb(
  u: string,
  ws: string,
  title: string,
  props: Array<{ name: string; type: (typeof DATABASE_PROPERTY_TYPES)[number] }>,
): Promise<CreatedDatabaseDto> {
  const r = await api(u, 'POST', dbPath(ws), ALICE, { title, properties: props });
  expect(r.status, r.text).toBe(201);
  return r.json as CreatedDatabaseDto;
}

async function listDbProperties(
  u: string,
  ws: string,
  dbId: string,
): Promise<readonly DatabasePropertyDto[]> {
  const r = await api(u, 'GET', dbPath(ws), ALICE);
  expect(r.status, r.text).toBe(200);
  const dbs = (r.json as { databases: CreatedDatabaseDto[] }).databases;
  const found = dbs.find((d) => d.id === dbId);
  expect(found).toBeDefined();
  return found?.properties ?? [];
}

it('validateAddPropertyInput enforces exact keys, 11 types, trim and 100-char boundary', () => {
  expect(validateAddPropertyInput({ name: '  Priority  ', type: 'select' })).toEqual({
    name: 'Priority',
    type: 'select',
  });
  expect(validateAddPropertyInput({ name: 'x'.repeat(100), type: 'text' })).toEqual({
    name: 'x'.repeat(100),
    type: 'text',
  });
  expect(validateAddPropertyInput({ name: ' ' + 'y'.repeat(98) + ' ', type: 'text' })).toEqual({
    name: 'y'.repeat(98),
    type: 'text',
  });
  for (const type of DATABASE_PROPERTY_TYPES) {
    if (['relation', 'rollup', 'formula'].includes(type)) continue;
    expect(validateAddPropertyInput({ name: 'Col', type })).toEqual({ name: 'Col', type });
  }
  expect(
    validateCreateDatabaseInput({ title: 'D', properties: [{ name: 'T', type: 'title' }] }),
  ).toEqual({ title: 'D', properties: [{ name: 'T', type: 'title' }] });

  const badInputs: unknown[] = [
    null,
    undefined,
    'str',
    7,
    [],
    {},
    { name: 'OnlyName' },
    { type: 'text' },
    { name: 'X', type: 'text', config: null },
    { name: 'X', type: 'text', extra: 1 },
    { name: '', type: 'text' },
    { name: '   ', type: 'text' },
    { name: 'x'.repeat(101), type: 'text' },
    { name: '  ' + 'x'.repeat(100) + '  ', type: 'text' },
    { name: 'a' + String.fromCharCode(0) + 'b', type: 'text' },
    { name: 'bad\ud800', type: 'text' },
    { name: 123, type: 'text' },
    { name: 'X', type: 'rollup' },
    { name: 'X', type: 'formula' },
    { name: 'X', type: 'badtype' },
    { name: 'X', type: '' },
    { name: 'X', type: 1 },
  ];
  for (const input of badInputs) {
    let caught: unknown;
    try {
      validateAddPropertyInput(input);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(NotNoteError);
    expect((caught as NotNoteError).code).toBe('invalid_body');
  }
});

it('POST /properties adds trimmed columns with max+1 positions, keeps rows, filters is_empty', async () => {
  const u = await start();
  const wsRes = await api(u, 'POST', '/v1/workspaces', ALICE, {
    name: 'PropsWS',
    slug: 'props-' + uuid(),
  });
  expect(wsRes.status).toBe(201);
  const ws = (wsRes.json as { id: string }).id.toLowerCase();
  const db = await makeDb(u, ws, 'Tasks', [
    { name: 'Name', type: 'title' },
    { name: 'Notes', type: 'text' },
    { name: 'Score', type: 'number' },
  ]);
  const ds = db.dataSourceId;
  const r1 = await api(u, 'POST', rowsPath(ws, ds), ALICE, {
    values: { Name: 'First row', Notes: 'keep', Score: 10 },
  });
  const r2 = await api(u, 'POST', rowsPath(ws, ds), ALICE, {
    values: { Name: 'Second row', Score: 20 },
  });
  expect(r1.status).toBe(201);
  expect(r2.status).toBe(201);
  const beforeProps = await listDbProperties(u, ws, db.id);
  expect(beforeProps.map((p) => p.position)).toEqual([0, 1, 2]);

  const p1 = await api(u, 'POST', propPath(ws, ds), ALICE, {
    name: '  Priority  ',
    type: 'select',
  });
  expect(p1.status, p1.text).toBe(201);
  expect(Object.keys(p1.json as object).sort()).toEqual(['config', ...PROP_KEYS]);
  expect(p1.json).toEqual({
    name: 'Priority',
    type: 'select',
    position: 3,
    config: { options: [] },
  });

  const p2 = await api(u, 'POST', propPath(ws, ds), ALICE, { name: 'Due', type: 'date' });
  expect(p2.status, p2.text).toBe(201);
  expect(Object.keys(p2.json as object).sort()).toEqual(['config', ...PROP_KEYS]);
  expect(p2.json).toEqual({ name: 'Due', type: 'date', position: 4, config: {} });

  const afterProps = await listDbProperties(u, ws, db.id);
  const propsWith = (options: object[]) => [
    { name: 'Name', type: 'title', position: 0, config: {} },
    { name: 'Notes', type: 'text', position: 1, config: {} },
    { name: 'Score', type: 'number', position: 2, config: { format: 'plain' } },
    { name: 'Priority', type: 'select', position: 3, config: { options } },
    { name: 'Due', type: 'date', position: 4, config: {} },
  ];
  expect(afterProps).toEqual(propsWith([]));

  const listedRows = await api(u, 'GET', rowsPath(ws, ds), ALICE);
  expect(listedRows.status).toBe(200);
  const rows = (listedRows.json as { rows: Array<{ id: string; values: Record<string, unknown> }> })
    .rows;
  expect(rows).toHaveLength(2);
  const byId = new Map(rows.map((row) => [row.id, row.values]));
  expect(byId.get((r1.json as { id: string }).id)).toEqual({
    Name: 'First row',
    Notes: 'keep',
    Score: 10,
  });
  expect(byId.get((r2.json as { id: string }).id)).toEqual({ Name: 'Second row', Score: 20 });

  const emptyQs = new URLSearchParams({ filterProp: 'Priority', op: 'is_empty', value: '' });
  const emptyRes = await api(u, 'GET', `${rowsPath(ws, ds)}?${emptyQs.toString()}`, ALICE);
  expect(emptyRes.status, emptyRes.text).toBe(200);
  expect((emptyRes.json as { rows: unknown[] }).rows).toHaveLength(2);

  const r3 = await api(u, 'POST', rowsPath(ws, ds), ALICE, {
    values: { Name: 'Third row', Priority: 'High' },
  });
  expect(r3.status).toBe(201);
  const stillEmpty = await api(u, 'GET', `${rowsPath(ws, ds)}?${emptyQs.toString()}`, ALICE);
  expect((stillEmpty.json as { rows: unknown[] }).rows).toHaveLength(2);
  const eqQs = new URLSearchParams({ filterProp: 'Priority', op: 'eq', value: 'High' });
  const eqRes = await api(u, 'GET', `${rowsPath(ws, ds)}?${eqQs.toString()}`, ALICE);
  expect(eqRes.status, eqRes.text).toBe(200);
  expect((eqRes.json as { rows: Array<{ id: string }> }).rows.map((row) => row.id)).toEqual([
    (r3.json as { id: string }).id,
  ]);

  await errOf(
    api(u, 'POST', propPath(ws, ds), ALICE, { name: 'Priority', type: 'text' }),
    409,
    'property_name_conflict',
  );
  await errOf(
    api(u, 'POST', propPath(ws, ds), ALICE, { name: '  Priority  ', type: 'select' }),
    409,
    'property_name_conflict',
  );
  await errOf(
    api(u, 'POST', propPath(ws, ds), ALICE, { name: 'Title2', type: 'title' }),
    400,
    'invalid_body',
  );
  await errOf(
    api(u, 'POST', propPath(ws, ds), ALICE, { name: 'R', type: 'rollup' }),
    400,
    'invalid_body',
  );
  await errOf(
    api(u, 'POST', propPath(ws, ds), ALICE, { name: 'R', type: 'badtype' }),
    400,
    'invalid_body',
  );
  await errOf(api(u, 'POST', propPath(ws, ds), ALICE, { name: 'OnlyName' }), 400, 'invalid_body');
  await errOf(
    api(u, 'POST', propPath(ws, ds), ALICE, { name: 'X', type: 'text', config: null }),
    400,
    'invalid_body',
  );
  await errOf(
    api(u, 'POST', propPath(ws, ds), ALICE, { name: 'x'.repeat(101), type: 'text' }),
    400,
    'invalid_body',
  );
  const options = [{ name: 'High', color: 'default' }];
  expect(await listDbProperties(u, ws, db.id)).toEqual(propsWith(options));

  const maxOk = await api(u, 'POST', propPath(ws, ds), ALICE, {
    name: 'x'.repeat(100),
    type: 'text',
  });
  expect(maxOk.status, maxOk.text).toBe(201);
  expect(maxOk.json).toEqual({ name: 'x'.repeat(100), type: 'text', position: 5, config: {} });
});

it('enforces auth, membership, UUID, missing data source, and 405 Allow GET, POST on /properties', async () => {
  const u = await start();
  const ws = await makeWs(u, ALICE);
  const db = await makeDb(u, ws, 'SecureDB', [{ name: 'Name', type: 'title' }]);
  const ds = db.dataSourceId;
  const pp = propPath(ws, ds);

  await errOf(
    api(u, 'POST', pp, undefined, { name: 'NoAuth', type: 'text' }),
    401,
    'invalid_token',
  );
  await errOf(
    api(u, 'POST', pp, 'Bearer not-stub', { name: 'X', type: 'text' }),
    401,
    'invalid_token',
  );
  await errOf(api(u, 'POST', pp, BOB, { name: 'ByBob', type: 'text' }), 404, 'workspace_not_found');
  await errOf(
    api(u, 'POST', propPath(ws, uuid()), ALICE, { name: 'GhostDs', type: 'text' }),
    404,
    'data_source_not_found',
  );
  await errOf(
    api(u, 'POST', propPath('bad-ws', ds), ALICE, { name: 'X', type: 'text' }),
    400,
    'invalid_workspace_id',
  );
  await errOf(
    api(u, 'POST', propPath(ws, 'bad-ds'), ALICE, { name: 'X', type: 'text' }),
    400,
    'invalid_data_source_id',
  );

  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    const r = await api(u, method, pp, ALICE);
    expect(r.status).toBe(405);
    expect(r.headers.get('allow')).toBe('GET, POST');
    expect(codeOf(r.json)).toBe('method_not_allowed');
  }

  const getOk = await api(u, 'GET', pp, ALICE);
  expect(getOk.status).toBe(200);
  const properties = [{ name: 'Name', type: 'title', position: 0, config: {} }];
  expect(getOk.json).toEqual({ properties });

  expect(await listDbProperties(u, ws, db.id)).toEqual(properties);
});

async function makeWs(u: string, tok: string): Promise<string> {
  const r = await api(u, 'POST', '/v1/workspaces', tok, { name: 'WS', slug: 'ws-' + uuid() });
  expect(r.status).toBe(201);
  return (r.json as { id: string }).id.toLowerCase();
}

it('scopes in-memory addProperty per workspace and rejects non-member with seeded membership', async () => {
  const wsA = uuid();
  const wsB = uuid();
  const aliceId = resolveStubUserId('alice');
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [
      { id: wsA, memberIds: [aliceId] },
      { id: wsB, memberIds: [resolveStubUserId('bob')] },
    ],
  });
  const u = await start({ databaseRowsStore: store });
  const dbA = await store.createDatabase(aliceId, wsA, {
    title: 'A',
    properties: [{ name: 'Name', type: 'title' }],
  });
  const added = await store.addProperty?.(aliceId, wsA.toUpperCase(), dbA.dataSourceId, {
    name: ' Tag ',
    type: 'text',
  });
  expect(added).toEqual({ name: 'Tag', type: 'text', position: 1, config: {} });
  await expect(
    store.addProperty?.('stranger-user', wsA, dbA.dataSourceId, { name: 'TagB', type: 'text' }),
  ).rejects.toMatchObject({ code: 'workspace_not_found' });
  await expect(
    api(u, 'POST', propPath(wsA, dbA.dataSourceId), BOB, { name: 'HttpTag', type: 'text' }),
  ).resolves.toMatchObject({ status: 404 });

  const list = await store.listDatabases?.(aliceId, wsA);
  expect(list?.[0]?.properties.map((p) => p.name)).toEqual(['Name', 'Tag']);
  expect(wsB).not.toBe(wsA);
});

type FakeOpts = {
  member?: boolean;
  dsFound?: boolean;
  props?: RawRow[];
  nextPos?: unknown;
};

function fakePool(opts: FakeOpts = {}) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const releases: boolean[] = [];
  let connectCalls = 0;
  const client = {
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: RawRow[] }> => {
      queries.push({ sql, params });
      if (sql === MEMBERSHIP_SQL) return { rows: (opts.member ?? true) ? [{ '?column?': 1 }] : [] };
      if (sql === DATA_SOURCE_ID_SQL)
        return { rows: (opts.dsFound ?? true) ? [{ id: params[1] }] : [] };
      if (sql === DATA_SOURCE_PROPERTIES_SQL)
        return {
          rows: opts.props ?? [
            { name: 'Name', type: 'title' },
            { name: 'Notes', type: 'text' },
          ],
        };
      if (sql === NEXT_PROPERTY_POSITION_SQL) return { rows: [{ position: opts.nextPos ?? 2 }] };
      if (sql === INSERT_PROPERTY_COLUMN_SQL)
        return {
          rows: [{ name: params[2], type: params[3], position: params[4] }],
        };
      return { rows: [] };
    },
    release: (destroy?: boolean) => {
      releases.push(Boolean(destroy));
    },
  };
  return {
    pool: {
      connect: async () => {
        connectCalls += 1;
        return client;
      },
    } as unknown as Pool,
    queries,
    releases,
    connectCount: () => connectCalls,
  };
}

it('Postgres addProperty locks workspace, re-reads locked props, and serializes max+1 insert', async () => {
  const ws = uuid();
  const ds = uuid();
  const f = fakePool();
  const store = createPostgresDatabaseRowsStore({ pool: f.pool });
  const fn = store.addProperty;
  if (fn === undefined) throw new Error('addProperty missing');
  const dto = await fn.call(store, 'user-a', ws.toUpperCase(), ds.toUpperCase(), {
    name: '  Priority  ',
    type: 'select',
  });
  expect(dto).toEqual({ name: 'Priority', type: 'select', position: 2, config: { options: [] } });
  expect(Object.keys(dto).sort()).toEqual(['config', ...PROP_KEYS]);

  const sqls = f.queries.map((q) => q.sql);
  expect(sqls[0]).toBe('BEGIN');
  expect(sqls[1]).toBe("SELECT set_config('app.workspace_id', $1, true)");
  expect(sqls[sqls.length - 1]).toBe('COMMIT');
  expect(sqls).not.toContain('ROLLBACK');
  const memberIdx = sqls.indexOf(MEMBERSHIP_SQL);
  const lockIdx = sqls.indexOf(LOCK_WORKSPACE_SQL);
  const nextIdx = sqls.indexOf(NEXT_PROPERTY_POSITION_SQL);
  const insIdx = sqls.indexOf(INSERT_PROPERTY_COLUMN_SQL);
  const propSqlIndexes = sqls
    .map((s, i) => (s === DATA_SOURCE_PROPERTIES_SQL ? i : -1))
    .filter((i) => i !== -1);
  expect(memberIdx).toBeGreaterThan(1);
  expect(propSqlIndexes).toHaveLength(2);
  expect(propSqlIndexes[0] ?? -1).toBeLessThan(lockIdx);
  expect(lockIdx).toBeLessThan(propSqlIndexes[1] ?? -1);
  expect(propSqlIndexes[1] ?? -1).toBeLessThan(nextIdx);
  expect(nextIdx).toBeLessThan(insIdx);
  expect(f.queries.find((q) => q.sql === INSERT_PROPERTY_COLUMN_SQL)?.params).toEqual([
    ws,
    ds,
    'Priority',
    'select',
    2,
  ]);
  expect(f.releases).toEqual([false]);

  const dup = fakePool({
    props: [
      { name: 'Name', type: 'title' },
      { name: 'Priority', type: 'select' },
    ],
  });
  const dupStore = createPostgresDatabaseRowsStore({ pool: dup.pool });
  await expect(
    dupStore.addProperty?.('u', ws, ds, { name: ' Priority ', type: 'text' }),
  ).rejects.toMatchObject({ code: 'property_name_conflict' });
  expect(dup.queries.some((q) => q.sql === LOCK_WORKSPACE_SQL)).toBe(true);
  expect(dup.queries.some((q) => q.sql === INSERT_PROPERTY_COLUMN_SQL)).toBe(false);
  expect(dup.queries.at(-1)?.sql).toBe('ROLLBACK');

  const secondTitle = fakePool();
  await expect(
    createPostgresDatabaseRowsStore({ pool: secondTitle.pool }).addProperty?.('u', ws, ds, {
      name: 'Title2',
      type: 'title',
    }),
  ).rejects.toMatchObject({ code: 'invalid_body' });
  expect(secondTitle.queries.some((q) => q.sql === INSERT_PROPERTY_COLUMN_SQL)).toBe(false);

  const nonMember = fakePool({ member: false });
  await expect(
    createPostgresDatabaseRowsStore({ pool: nonMember.pool }).addProperty?.('u', ws, ds, {
      name: 'X',
      type: 'text',
    }),
  ).rejects.toMatchObject({ code: 'workspace_not_found' });
  expect(nonMember.queries.some((q) => q.sql === LOCK_WORKSPACE_SQL)).toBe(false);

  const noDs = fakePool({ dsFound: false });
  await expect(
    createPostgresDatabaseRowsStore({ pool: noDs.pool }).addProperty?.('u', ws, ds, {
      name: 'X',
      type: 'text',
    }),
  ).rejects.toMatchObject({ code: 'data_source_not_found' });

  const badUuid = fakePool();
  const badStore = createPostgresDatabaseRowsStore({ pool: badUuid.pool });
  await expect(
    badStore.addProperty?.('u', 'not-uuid', ds, { name: 'X', type: 'text' }),
  ).rejects.toMatchObject({ code: 'invalid_workspace_id' });
  await expect(
    badStore.addProperty?.('u', ws, 'not-uuid', { name: 'X', type: 'text' }),
  ).rejects.toMatchObject({ code: 'invalid_data_source_id' });
  expect(badUuid.connectCount()).toBe(0);
});
