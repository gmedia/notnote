import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';
import type {
  CreatedDatabaseDto,
  DatabasePropertyType,
  DatabaseRowsStore,
} from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  createPostgresDatabaseRowsStore,
  DATABASE_DATA_SOURCES_SQL,
  DATABASE_PROPERTIES_SQL,
  LIST_DATABASES_SQL,
  LIST_DATA_SOURCES_SQL,
  LIST_PROPERTIES_SQL,
  SELECT_DATABASE_FOR_UPDATE_SQL,
  SELECT_DATABASE_SQL,
  UPDATE_DATABASE_TITLE_SQL,
} from '../src/postgres-database-rows-store';
import { MEMBERSHIP_SQL } from '../src/postgres-store';
import { runServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };
type RawRow = Record<string, unknown>;
type Props = { name: string; type: DatabasePropertyType }[];

const ALICE = 'Bearer stub:alice';
const BOB = 'Bearer stub:bob';
const DB_KEYS = ['id', 'dataSourceId', 'title', 'properties'];
const DB_KEYS_SORTED = ['dataSourceId', 'id', 'properties', 'title'];
const uuid = randomUUID;

async function withServer(
  fn: (u: string) => Promise<void>,
  opts: { databaseRowsStore?: DatabaseRowsStore; corsOrigin?: string } = {},
): Promise<void> {
  const signals = new EventEmitter();
  let out = '';
  const done = runServer({
    env: {
      API_HOST: '127.0.0.1',
      API_PORT: '0',
      ...(opts.corsOrigin === undefined ? {} : { API_CORS_ORIGIN: opts.corsOrigin }),
    },
    signals,
    stdout: {
      write: (s: string) => {
        out += s;
      },
    },
    stderr: { write: () => undefined },
    stopLimitMs: 2_000,
    ...(opts.databaseRowsStore === undefined ? {} : { databaseRowsStore: opts.databaseRowsStore }),
  });
  try {
    let base = '';
    for (let i = 0; i < 200 && base === ''; i += 1) {
      const line = out.split('\n').find((l) => l.startsWith('Listening on http://'));
      base = line === undefined ? '' : line.slice('Listening on '.length).trim();
      if (base === '') await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(base).not.toBe('');
    await fn(base);
  } finally {
    if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
    expect(await done).toBe(0);
  }
}

async function api(
  u: string,
  m: string,
  p: string,
  tok?: string,
  b?: unknown,
  extra?: Record<string, string>,
): Promise<Res> {
  const headers: Record<string, string> = {
    ...(tok === undefined ? {} : { authorization: tok }),
    ...(extra ?? {}),
  };
  const payload = b === undefined ? undefined : JSON.stringify(b);
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const body = m !== 'GET' && m !== 'HEAD' && payload !== undefined ? payload : undefined;
  const res = await fetch(u + p, { method: m, headers, ...(body === undefined ? {} : { body }) });
  const text = await res.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: res.status, headers: res.headers, text, json };
}

const p = (name: string, type: DatabasePropertyType) => ({ name, type });
const dbListPath = (ws: string) => `/v1/workspaces/${ws}/databases`;
const dbItemPath = (ws: string, id: string) => `/v1/workspaces/${ws}/databases/${id}`;
const listOf = (j: unknown): CreatedDatabaseDto[] =>
  (j as { databases: CreatedDatabaseDto[] }).databases;
const codeOf = (j: unknown): string =>
  (j as { error?: { code?: string } } | undefined)?.error?.code ?? '';

async function makeWs(u: string, tok = ALICE): Promise<string> {
  const r = await api(u, 'POST', '/v1/workspaces', tok, { name: 'WS', slug: 'ws-' + uuid() });
  expect(r.status).toBe(201);
  return (r.json as { id: string }).id.toLowerCase();
}

async function makeDb(
  u: string,
  ws: string,
  title: string,
  props: Props,
  tok = ALICE,
): Promise<CreatedDatabaseDto> {
  const r = await api(u, 'POST', dbListPath(ws), tok, { title, properties: props });
  expect(r.status).toBe(201);
  return r.json as CreatedDatabaseDto;
}

async function expectStatusCode(pr: Promise<Res>, status: number, code: string): Promise<Res> {
  const r = await pr;
  expect(r.status).toBe(status);
  expect(codeOf(r.json)).toBe(code);
  return r;
}

function findDb(list: readonly CreatedDatabaseDto[], id: string): CreatedDatabaseDto {
  const found = list.find((d) => d.id === id);
  if (found === undefined) throw new Error('Database missing from list: ' + id);
  return found;
}

function callGet(s: DatabaseRowsStore, u: string, ws: string, id: string) {
  const fn = s.getDatabase;
  if (fn === undefined) throw new Error('getDatabase missing');
  return fn.call(s, u, ws, id);
}

function callRename(s: DatabaseRowsStore, u: string, ws: string, id: string, body: unknown) {
  const fn = s.renameDatabase;
  if (fn === undefined) throw new Error('renameDatabase missing');
  return fn.call(s, u, ws, id, body);
}

function callList(s: DatabaseRowsStore, u: string, ws: string) {
  const fn = s.listDatabases;
  if (fn === undefined) throw new Error('listDatabases missing');
  return fn.call(s, u, ws);
}

it('GET matches exact list item DTO and PATCH stores trimmed title visible in GET and list', async () => {
  await withServer(async (u) => {
    const ws = await makeWs(u);
    const d1 = await makeDb(u, ws, 'Roadmap', [
      p('Name', 'title'),
      p('Notes', 'text'),
      p('Done', 'checkbox'),
    ]);
    const d2 = await makeDb(u, ws, 'Tasks', [p('Title', 'title'), p('Count', 'number')]);

    const listBefore = await api(u, 'GET', dbListPath(ws), ALICE);
    expect(listBefore.status).toBe(200);
    expect(listOf(listBefore.json)).toHaveLength(2);
    const single = await api(u, 'GET', dbItemPath(ws, d1.id), ALICE);
    expect(single.status).toBe(200);
    expect(single.json).toEqual(findDb(listOf(listBefore.json), d1.id));
    expect(Object.keys(single.json as object)).toEqual(DB_KEYS);
    expect(Object.keys(single.json as object).sort()).toEqual(DB_KEYS_SORTED);
    for (const pr of (single.json as CreatedDatabaseDto).properties) {
      expect(Object.keys(pr).sort()).toEqual(['config', 'name', 'position', 'type']);
      expect(pr.config).toEqual({});
    }
    expect(d2.properties.map((pr) => pr.config)).toEqual([{}, { format: 'plain' }]);

    const patched = await api(u, 'PATCH', dbItemPath(ws, d1.id), ALICE, {
      title: '  Renamed DB  ',
    });
    expect(patched.status).toBe(200);
    const patchedDto = patched.json as CreatedDatabaseDto;
    expect(Object.keys(patchedDto).sort()).toEqual(DB_KEYS_SORTED);
    expect(patchedDto).toEqual({
      id: d1.id,
      dataSourceId: d1.dataSourceId,
      title: 'Renamed DB',
      properties: d1.properties,
    });

    const singleAfter = await api(u, 'GET', dbItemPath(ws, d1.id), ALICE);
    expect(singleAfter.status).toBe(200);
    expect(singleAfter.json).toEqual(patchedDto);
    const items = listOf((await api(u, 'GET', dbListPath(ws), ALICE)).json);
    expect(items).toHaveLength(2);
    expect(findDb(items, d1.id)).toEqual(patchedDto);
    expect(findDb(items, d2.id)).toEqual(d2);
  });
});

it('PATCH invalid bodies return 400 invalid_body and leave title unchanged', async () => {
  await withServer(async (u) => {
    const ws = await makeWs(u);
    const d1 = await makeDb(u, ws, 'Original title', [p('Name', 'title'), p('Txt', 'text')]);
    const path = dbItemPath(ws, d1.id);
    const invalidBodies: unknown[] = [
      { title: '' },
      { title: '   ' },
      { title: '\t\n ' },
      { title: 'x'.repeat(1000) },
      { title: 'x'.repeat(201) },
      { title: 'Ok', extra: 1 },
      {},
      { title: 123 },
      { title: null },
      { title: 'a\0b' },
      { title: '\ud800' },
    ];
    for (const body of invalidBodies) {
      await expectStatusCode(api(u, 'PATCH', path, ALICE, body), 400, 'invalid_body');
      const check = await api(u, 'GET', path, ALICE);
      expect(check.status).toBe(200);
      expect((check.json as CreatedDatabaseDto).title).toBe('Original title');
    }
    const maxTitle = 'x'.repeat(200);
    const okBoundary = await api(u, 'PATCH', path, ALICE, { title: maxTitle });
    expect(okBoundary.status).toBe(200);
    expect((okBoundary.json as CreatedDatabaseDto).title).toBe(maxTitle);
  });
});

it('returns non-disclosing 404s for cross-workspace/unknown/non-member and 401, 400, 405 guards', async () => {
  await withServer(
    async (u) => {
      const wsA = await makeWs(u, ALICE);
      const wsB = await makeWs(u, BOB);
      const dA = await makeDb(u, wsA, 'Alice secret DB', [p('Name', 'title')], ALICE);
      const dB = await makeDb(
        u,
        wsB,
        'Bob secret DB',
        [p('Name', 'title'), p('B note', 'text')],
        BOB,
      );
      const missingId = uuid();
      await expectStatusCode(
        api(u, 'GET', dbItemPath(wsA, missingId), ALICE),
        404,
        'database_not_found',
      );
      await expectStatusCode(
        api(u, 'PATCH', dbItemPath(wsA, missingId), ALICE, { title: 'Missing' }),
        404,
        'database_not_found',
      );

      for (const r of [
        await api(u, 'GET', dbItemPath(wsA, dB.id), ALICE),
        await api(u, 'PATCH', dbItemPath(wsA, dB.id), ALICE, { title: 'Stolen' }),
      ]) {
        expect(r.status).toBe(404);
        expect(codeOf(r.json)).toBe('database_not_found');
        expect(r.text).not.toContain(dB.title);
        expect(r.text).not.toContain(dB.dataSourceId);
      }
      expect((await api(u, 'GET', dbItemPath(wsB, dB.id), BOB)).json).toEqual(dB);

      const nonMemList = await api(u, 'GET', dbListPath(wsA), BOB);
      expect(nonMemList.status).toBe(404);
      expect(codeOf(nonMemList.json)).toBe('workspace_not_found');
      for (const r of [
        await api(u, 'GET', dbItemPath(wsA, dA.id), BOB),
        await api(u, 'PATCH', dbItemPath(wsA, dA.id), BOB, { title: 'NonMem' }),
      ]) {
        expect(r.status).toBe(nonMemList.status);
        expect(codeOf(r.json)).toBe(codeOf(nonMemList.json));
      }
      expect((await api(u, 'GET', dbItemPath(wsA, dA.id), ALICE)).json).toEqual(dA);

      for (const tok of [undefined, 'Bearer nope']) {
        await expectStatusCode(api(u, 'GET', dbItemPath(wsA, dA.id), tok), 401, 'invalid_token');
        await expectStatusCode(
          api(u, 'PATCH', dbItemPath(wsA, dA.id), tok, { title: 'Nope' }),
          401,
          'invalid_token',
        );
      }
      await expectStatusCode(
        api(u, 'GET', `/v1/workspaces/bad-ws/databases/${dA.id}`, ALICE),
        400,
        'invalid_workspace_id',
      );
      await expectStatusCode(
        api(u, 'PATCH', `/v1/workspaces/bad-ws/databases/${dA.id}`, ALICE, { title: 'Nope' }),
        400,
        'invalid_workspace_id',
      );
      await expectStatusCode(api(u, 'GET', dbItemPath(wsA, 'bad-db'), ALICE), 400, 'invalid_body');
      await expectStatusCode(
        api(u, 'PATCH', dbItemPath(wsA, 'bad-db'), ALICE, { title: 'Nope' }),
        400,
        'invalid_body',
      );

      const path = dbItemPath(wsA, dA.id);
      for (const m of ['POST', 'PUT', 'DELETE']) {
        const r = await api(u, m, path, ALICE, m === 'DELETE' ? undefined : { title: 'Nope' });
        expect(r.status).toBe(405);
        expect(codeOf(r.json)).toBe('method_not_allowed');
        expect(r.headers.get('allow')).toBe('GET, PATCH');
      }
      const preOk = await api(u, 'OPTIONS', path, undefined, undefined, {
        origin: 'https://app.example.test',
        'access-control-request-method': 'PATCH',
      });
      expect(preOk.status).toBe(204);
      expect(preOk.headers.get('access-control-allow-methods')).toBe('GET, PATCH');
      const preBad = await api(u, 'OPTIONS', path, undefined, undefined, {
        origin: 'https://app.example.test',
        'access-control-request-method': 'DELETE',
      });
      expect(preBad.status).toBe(405);
      expect(preBad.headers.get('allow')).toBe('GET, PATCH');
      expect((await api(u, 'GET', path, ALICE)).json).toEqual(dA);
    },
    { corsOrigin: 'https://app.example.test' },
  );

  const partial: DatabaseRowsStore = {
    createDatabase: async (_u, _w, input) => ({
      id: uuid(),
      dataSourceId: uuid(),
      title: input.title,
      properties: [],
    }),
    addRow: async () => ({ id: uuid(), pageId: uuid(), values: {} }),
    listRows: async () => ({ rows: [] }),
  };
  await withServer(
    async (u) => {
      const path = dbItemPath(uuid(), uuid());
      const g = await expectStatusCode(api(u, 'GET', path, ALICE), 404, 'database_not_found');
      expect(g.text).not.toContain('internal_error');
      await expectStatusCode(
        api(u, 'PATCH', path, ALICE, { title: 'X' }),
        404,
        'database_not_found',
      );
    },
    { databaseRowsStore: partial },
  );
});

it('in-memory store isolates workspaces, checks membership, and returns fresh DTOs', async () => {
  const [wsA, wsB, sharedId, dsA, dsB, extraDbB] = [uuid(), uuid(), uuid(), uuid(), uuid(), uuid()];
  const ids = [sharedId, dsA, sharedId, dsB, extraDbB, uuid()];
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [
      { id: wsA, memberIds: ['uA'] },
      { id: wsB, memberIds: ['uB'] },
    ],
    createId: () => ids.shift() ?? uuid(),
  });
  const props = [p('Name', 'title')];
  const dbA = await store.createDatabase('uA', wsA, { title: 'Alpha', properties: props });
  const dbB = await store.createDatabase('uB', wsB, { title: 'Beta', properties: props });
  const dbB2 = await store.createDatabase('uB', wsB, { title: 'Beta2', properties: props });
  expect(dbA.id).toBe(dbB.id);
  expect(dbB2.id).toBe(extraDbB);

  expect(await callGet(store, 'uA', wsA.toUpperCase(), sharedId.toUpperCase())).toEqual(dbA);
  await expect(callGet(store, 'uB', wsA, sharedId)).rejects.toMatchObject({
    code: 'workspace_not_found',
  });
  await expect(callGet(store, 'uA', wsA, extraDbB)).rejects.toMatchObject({
    code: 'database_not_found',
  });
  await expect(callRename(store, 'uA', wsA, extraDbB, { title: 'Steal' })).rejects.toMatchObject({
    code: 'database_not_found',
  });
  await expect(callRename(store, 'uB', wsA, sharedId, { title: 'X' })).rejects.toMatchObject({
    code: 'workspace_not_found',
  });

  const renamedB = await callRename(store, 'uB', wsB, sharedId, { title: '  Beta renamed  ' });
  expect(renamedB).toEqual({ ...dbB, title: 'Beta renamed' });
  expect(await callGet(store, 'uA', wsA, sharedId)).toEqual(dbA);

  const snap = store.snapshot();
  for (const bad of [null, [], 's', { title: '' }, { title: '  ' }, { title: 'a', b: 1 }]) {
    await expect(callRename(store, 'uA', wsA, sharedId, bad)).rejects.toMatchObject({
      code: 'invalid_body',
    });
  }
  expect(store.snapshot()).toEqual(snap);
  const got = await callGet(store, 'uB', wsB, sharedId);
  got.title = 'Mutated';
  got.properties[0]!.name = 'Mutated';
  expect(await callGet(store, 'uB', wsB, sharedId)).toEqual(renamedB);
  expect(findDb(await callList(store, 'uB', wsB), sharedId)).toEqual(renamedB);
});

function fakeDatabasePool(opts: {
  member?: boolean;
  rows?: RawRow[];
  dss?: RawRow[];
  props?: RawRow[];
}) {
  const dbRows = (opts.rows ?? []).map((r) => ({ ...r }));
  const queries: { sql: string; params: unknown[] }[] = [];
  const client = {
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: RawRow[] }> => {
      queries.push({ sql, params });
      if (sql === MEMBERSHIP_SQL) return { rows: (opts.member ?? true) ? [{ ok: 1 }] : [] };
      if (sql === SELECT_DATABASE_SQL || sql === SELECT_DATABASE_FOR_UPDATE_SQL) {
        const match = dbRows.find(
          (r) => String(r.id).toLowerCase() === String(params[1]).toLowerCase(),
        );
        return { rows: match === undefined ? [] : [{ ...match }] };
      }
      if (sql === UPDATE_DATABASE_TITLE_SQL) {
        for (const r of dbRows) {
          if (String(r.id).toLowerCase() === String(params[1]).toLowerCase())
            r['title'] = params[2];
        }
        return { rows: [] };
      }
      if (sql === LIST_DATABASES_SQL) return { rows: dbRows.map((r) => ({ ...r })) };
      if (sql === LIST_DATA_SOURCES_SQL || sql === DATABASE_DATA_SOURCES_SQL) {
        return {
          rows:
            sql === DATABASE_DATA_SOURCES_SQL
              ? (opts.dss ?? []).filter(
                  (r) => String(r.database_id).toLowerCase() === String(params[1]).toLowerCase(),
                )
              : (opts.dss ?? []),
        };
      }
      if (sql === LIST_PROPERTIES_SQL || sql === DATABASE_PROPERTIES_SQL) {
        return {
          rows:
            sql === DATABASE_PROPERTIES_SQL
              ? (opts.props ?? []).filter(
                  (r) => String(r.data_source_id).toLowerCase() === String(params[1]).toLowerCase(),
                )
              : (opts.props ?? []),
        };
      }
      return { rows: [] };
    },
    release: () => undefined,
  };
  return { pool: { connect: async () => client } as unknown as Pool, queries };
}

it('Postgres getDatabase and renameDatabase share listDatabases mapping and run transactional SQL', async () => {
  const [ws, dbA, dbB, dsA, dsB] = [uuid(), uuid(), uuid(), uuid(), uuid()];
  expect(UPDATE_DATABASE_TITLE_SQL).toBe(
    'UPDATE databases SET title = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2',
  );
  expect(SELECT_DATABASE_FOR_UPDATE_SQL).toContain('FROM databases');
  expect(SELECT_DATABASE_FOR_UPDATE_SQL.endsWith('FOR UPDATE')).toBe(true);
  const fixture = {
    rows: [
      { id: dbA.toUpperCase(), title: 'A title' },
      { id: dbB.toUpperCase(), title: 'B title' },
    ],
    dss: [
      { id: dsA.toUpperCase(), database_id: dbA.toUpperCase() },
      { id: dsB.toUpperCase(), database_id: dbB.toUpperCase() },
    ],
    props: [
      { data_source_id: dsA, name: 'Notes', type: 'text', position: 1 },
      { data_source_id: dsA, name: 'Legacy', type: 'formula', position: 2 },
      { data_source_id: dsA, name: 'Name', type: 'title', position: 0 },
      { data_source_id: dsB, name: 'Other', type: 'text', position: 0 },
    ],
  };
  const f = fakeDatabasePool(fixture);
  const store = createPostgresDatabaseRowsStore({ pool: f.pool });
  const single = await callGet(store, 'user-1', ws.toUpperCase(), dbA.toUpperCase());
  expect(Object.keys(single).sort()).toEqual(DB_KEYS_SORTED);
  expect(single).toEqual(findDb(await callList(store, 'user-1', ws), dbA));
  expect(single.properties.map((x) => x.name)).toEqual(['Name', 'Notes']);

  f.queries.length = 0;
  const renamed = await callRename(store, 'user-1', ws, dbA, { title: '  New title  ' });
  expect(renamed).toEqual({ ...single, title: 'New title' });
  const head = ['BEGIN', "SELECT set_config('app.workspace_id', $1, true)", MEMBERSHIP_SQL];
  expect(f.queries.map((q) => q.sql)).toEqual([
    ...head,
    SELECT_DATABASE_FOR_UPDATE_SQL,
    UPDATE_DATABASE_TITLE_SQL,
    SELECT_DATABASE_SQL,
    DATABASE_DATA_SOURCES_SQL,
    DATABASE_PROPERTIES_SQL,
    'COMMIT',
  ]);
  expect(f.queries[4]?.params).toEqual([ws, dbA, 'New title']);

  for (const [target, body, code] of [
    [dbA, { title: '' }, 'invalid_body'],
    [uuid(), { title: 'Ok' }, 'database_not_found'],
  ] as const) {
    f.queries.length = 0;
    await expect(callRename(store, 'user-1', ws, target, body)).rejects.toMatchObject({ code });
    expect(f.queries.map((q) => q.sql)).toEqual([
      ...head,
      SELECT_DATABASE_FOR_UPDATE_SQL,
      'ROLLBACK',
    ]);
  }

  const nonMem = fakeDatabasePool({ ...fixture, member: false });
  const nmStore = createPostgresDatabaseRowsStore({ pool: nonMem.pool });
  await expect(callGet(nmStore, 'outsider', ws, dbA)).rejects.toMatchObject({
    code: 'workspace_not_found',
  });
  await expect(callRename(nmStore, 'outsider', ws, dbA, { title: 'N' })).rejects.toMatchObject({
    code: 'workspace_not_found',
  });
  expect(nonMem.queries.map((q) => q.sql)).toEqual([...head, 'ROLLBACK', ...head, 'ROLLBACK']);
});
