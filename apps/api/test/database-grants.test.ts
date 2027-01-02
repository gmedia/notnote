import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import type { DatabaseGrantDto, DatabaseRowsStore } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  LIST_DATABASE_GRANTS_SQL,
  UPSERT_DATABASE_GRANT_SQL,
} from '../src/postgres-database-rows-store';
import { runServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };

const SUBJECT_A = 'db-grants-member-a';
const SUBJECT_B = 'db-grants-member-b';
const SUBJECT_C = 'db-grants-member-c';
const SUBJECT_E = 'db-grants-outsider-e';
const TOK_A = `Bearer stub:${SUBJECT_A}`;
const TOK_B = `Bearer stub:${SUBJECT_B}`;
const TOK_E = `Bearer stub:${SUBJECT_E}`;
const USER_A = resolveStubUserId(SUBJECT_A);
const USER_B = resolveStubUserId(SUBJECT_B);
const USER_C = resolveStubUserId(SUBJECT_C);
const USER_E = resolveStubUserId(SUBJECT_E);
const GRANT_KEYS_SORTED = ['databaseId', 'level', 'userId'];

async function api(
  base: string,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<Res> {
  const headers: Record<string, string> = token === undefined ? {} : { authorization: token };
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const sendBody = method !== 'GET' && method !== 'HEAD' ? payload : undefined;
  const res = await fetch(base + path, {
    method,
    headers,
    ...(sendBody === undefined ? {} : { body: sendBody }),
  });
  const text = await res.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: res.status, headers: res.headers, text, json };
}

const grantsPath = (ws: string, db: string): string =>
  `/v1/workspaces/${ws}/databases/${db}/grants`;
const itemPath = (ws: string, db: string, target: string): string =>
  `${grantsPath(ws, db)}/${target}`;
const codeOf = (j: unknown): string =>
  (j as { error?: { code?: string } } | undefined)?.error?.code ?? '';
const grantsOf = (j: unknown): DatabaseGrantDto[] => (j as { grants: DatabaseGrantDto[] }).grants;

async function expectError(pr: Promise<Res>, status: number, code: string): Promise<Res> {
  const r = await pr;
  expect(r.status, r.text).toBe(status);
  expect(codeOf(r.json)).toBe(code);
  return r;
}

async function withServer(
  databaseRowsStore: DatabaseRowsStore,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const signals = new EventEmitter();
  let out = '';
  const done = runServer({
    env: { API_HOST: '127.0.0.1', API_PORT: '0' },
    signals,
    stdout: {
      write: (s: string) => {
        out += s;
      },
    },
    stderr: { write: () => undefined },
    stopLimitMs: 2_000,
    databaseRowsStore,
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

type Fixture = {
  base: string;
  wsA: string;
  wsB: string;
  dbA: string;
  dbB: string;
  store: ReturnType<typeof createInMemoryDatabaseRowsStore>;
};

async function withFixture(fn: (f: Fixture) => Promise<void>): Promise<void> {
  const wsA = randomUUID();
  const wsB = randomUUID();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [
      { id: wsA, memberIds: [USER_A, USER_B, USER_C] },
      { id: wsB, memberIds: [USER_B] },
    ],
  });
  const dbA = await store.createDatabase(USER_A, wsA, {
    title: 'Alpha DB',
    properties: [{ name: 'Name', type: 'title' }],
  });
  const dbB = await store.createDatabase(USER_B, wsB, {
    title: 'Beta DB',
    properties: [{ name: 'Name', type: 'title' }],
  });
  await withServer(store, (base) =>
    fn({ base, wsA, wsB, dbA: dbA.id.toLowerCase(), dbB: dbB.id.toLowerCase(), store }),
  );
}

function expectExactGrant(item: unknown, databaseId: string, userId: string, level: string): void {
  expect(Object.keys(item as object).sort()).toEqual(GRANT_KEYS_SORTED);
  expect(item).toEqual({ databaseId, userId, level });
}

it('PUT upserts in place and GET lists exact three-key DTOs in userId ascending order', async () => {
  expect(USER_B).toBe(USER_B.toLowerCase());
  await withFixture(async ({ base, wsA, dbA }) => {
    const r1 = await api(base, 'PUT', itemPath(wsA, dbA, USER_B), TOK_A, { level: 'read' });
    expect(r1.status, r1.text).toBe(200);
    expectExactGrant(r1.json, dbA, USER_B, 'read');

    const none = await api(base, 'PUT', itemPath(wsA, dbA, USER_B), TOK_A, { level: 'none' });
    expect(none.status, none.text).toBe(200);
    expectExactGrant(none.json, dbA, USER_B, 'none');

    const r2 = await api(base, 'PUT', itemPath(wsA, dbA, USER_B), TOK_A, { level: 'edit' });
    expect(r2.status, r2.text).toBe(200);
    expectExactGrant(r2.json, dbA, USER_B, 'edit');

    const rC = await api(base, 'PUT', itemPath(wsA, dbA, USER_C), TOK_A, { level: 'manage' });
    expect(rC.status, rC.text).toBe(200);
    expectExactGrant(rC.json, dbA, USER_C, 'manage');

    const list = await api(base, 'GET', grantsPath(wsA, dbA), TOK_A);
    expect(list.status, list.text).toBe(200);
    expect(Object.keys(list.json as object)).toEqual(['grants', 'groupGrants']);
    const grants = grantsOf(list.json);
    expect(grants).toHaveLength(2);
    const expectedUsers = [USER_B, USER_C].sort();
    expect(grants.map((g) => g.userId)).toEqual(expectedUsers);
    for (const g of grants) {
      expect(Object.keys(g).sort()).toEqual(GRANT_KEYS_SORTED);
      expect(g.databaseId).toBe(dbA);
    }
    const byUser = new Map(grants.map((g) => [g.userId, g.level]));
    expect(byUser.get(USER_B)).toBe('edit');
    expect(byUser.get(USER_C)).toBe('manage');
  });
});

it('rejects bad bodies, non-member targets, bad database IDs, cross-workspace and non-member callers, missing auth, and wrong methods without state changes', async () => {
  await withFixture(async ({ base, wsA, wsB, dbA, dbB }) => {
    const seeded = await api(base, 'PUT', itemPath(wsA, dbA, USER_B), TOK_A, { level: 'read' });
    expect(seeded.status).toBe(200);
    const beforeList = grantsOf((await api(base, 'GET', grantsPath(wsA, dbA), TOK_A)).json);
    expect(beforeList).toHaveLength(1);

    for (const level of ['admin', 'owner', 'write', 123, null]) {
      await expectError(
        api(base, 'PUT', itemPath(wsA, dbA, USER_B), TOK_A, { level }),
        400,
        'invalid_body',
      );
    }
    for (const body of [
      {},
      { level: 'read', pageId: randomUUID() },
      { level: 'read', userId: USER_C },
      { level: 'read', extra: 1 },
    ]) {
      await expectError(
        api(base, 'PUT', itemPath(wsA, dbA, USER_B), TOK_A, body),
        400,
        'invalid_body',
      );
    }

    const outsiderTarget = randomUUID();
    await expectError(
      api(base, 'PUT', itemPath(wsA, dbA, outsiderTarget), TOK_A, { level: 'edit' }),
      400,
      'invalid_body',
    );
    expect(grantsOf((await api(base, 'GET', grantsPath(wsA, dbA), TOK_A)).json)).toEqual(
      beforeList,
    );

    const missingDb = randomUUID();
    await expectError(
      api(base, 'PUT', itemPath(wsA, missingDb, USER_B), TOK_A, { level: 'edit' }),
      404,
      'database_not_found',
    );
    await expectError(
      api(base, 'GET', grantsPath(wsA, missingDb), TOK_A),
      404,
      'database_not_found',
    );

    for (const r of [
      await api(base, 'PUT', itemPath(wsA, dbB, USER_C), TOK_A, { level: 'edit' }),
      await api(base, 'GET', grantsPath(wsA, dbB), TOK_A),
      await api(base, 'PUT', itemPath(wsB, dbA, USER_C), TOK_B, { level: 'edit' }),
      await api(base, 'GET', grantsPath(wsB, dbA), TOK_B),
    ]) {
      expect(r.status, r.text).toBe(404);
      expect(codeOf(r.json)).toBe('database_not_found');
    }

    await expectError(api(base, 'GET', grantsPath(wsA, dbA), TOK_E), 404, 'workspace_not_found');
    await expectError(
      api(base, 'PUT', itemPath(wsA, dbA, USER_C), TOK_E, { level: 'edit' }),
      404,
      'workspace_not_found',
    );

    for (const tok of [undefined, 'Bearer nope']) {
      await expectError(api(base, 'GET', grantsPath(wsA, dbA), tok), 401, 'invalid_token');
      await expectError(
        api(base, 'PUT', itemPath(wsA, dbA, USER_B), tok, { level: 'edit' }),
        401,
        'invalid_token',
      );
    }

    await expectError(
      api(base, 'GET', grantsPath('bad-ws', dbA), TOK_A),
      400,
      'invalid_workspace_id',
    );
    await expectError(api(base, 'GET', grantsPath(wsA, 'bad-db'), TOK_A), 400, 'invalid_body');
    await expectError(
      api(base, 'PUT', itemPath(wsA, dbA, 'bad-user'), TOK_A, { level: 'read' }),
      400,
      'invalid_body',
    );

    const postItem = await api(base, 'POST', itemPath(wsA, dbA, USER_C), TOK_A, { level: 'read' });
    expect(postItem.status).toBe(405);
    expect(postItem.headers.get('allow')).toBe('PUT, DELETE');
    for (const m of ['PUT', 'POST']) {
      const r = await api(base, m, grantsPath(wsA, dbA), TOK_A, { level: 'read' });
      expect(r.status).toBe(405);
      expect(r.headers.get('allow')).toBe('GET');
    }

    expect(grantsOf((await api(base, 'GET', grantsPath(wsA, dbA), TOK_A)).json)).toEqual(
      beforeList,
    );
    expect(beforeList[0]).toEqual({ databaseId: dbA, userId: USER_B, level: 'read' });
  });
});

it('in-memory store validates level/UUIDs on direct calls and isolates workspaces', async () => {
  const wsA = randomUUID();
  const wsB = randomUUID();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [
      { id: wsA, memberIds: [USER_A, USER_B] },
      { id: wsB, memberIds: [USER_B] },
    ],
  });
  const dbA = await store.createDatabase(USER_A, wsA, {
    title: 'A',
    properties: [{ name: 'Name', type: 'title' }],
  });
  const dbB = await store.createDatabase(USER_B, wsB, {
    title: 'B',
    properties: [{ name: 'Name', type: 'title' }],
  });
  const put = store.putDatabaseGrant?.bind(store);
  const list = store.listDatabaseGrants?.bind(store);
  if (!put || !list) throw new Error('Expected grant methods on in-memory store');

  await expect(put(USER_A, wsA, dbA.id, USER_B, 'owner')).rejects.toMatchObject({
    code: 'invalid_body',
  });
  await expect(put(USER_A, wsA, dbA.id, USER_B, 'bad-uuid')).rejects.toMatchObject({
    code: 'invalid_body',
  });
  await expect(put(USER_E, wsA, dbA.id, USER_B, 'read')).rejects.toMatchObject({
    code: 'workspace_not_found',
  });
  await expect(put(USER_A, wsA, dbB.id, USER_B, 'read')).rejects.toMatchObject({
    code: 'database_not_found',
  });
  await expect(put(USER_A, wsA, dbA.id, randomUUID(), 'read')).rejects.toMatchObject({
    code: 'invalid_body',
  });

  await put(USER_A, wsA.toUpperCase(), dbA.id.toUpperCase(), USER_B.toUpperCase(), 'read');
  await put(USER_A, wsA, dbA.id, USER_B, 'comment');
  await put(USER_B, wsB, dbB.id, USER_B, 'manage');
  expect(await list(USER_A, wsA, dbA.id)).toEqual([
    { databaseId: dbA.id, userId: USER_B, level: 'comment' },
  ]);
  expect(await list(USER_B, wsB, dbB.id)).toEqual([
    { databaseId: dbB.id, userId: USER_B, level: 'manage' },
  ]);
});

it('in-memory store applies the caller level to every database method', async () => {
  const ws = randomUUID();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: ws, memberIds: [USER_A, USER_B] }],
  });
  const made = await store.createDatabase(USER_A, ws, {
    title: 'Payroll',
    properties: [{ name: 'Name', type: 'title' }],
  });
  const { id: db, dataSourceId: ds } = made;
  const row = await store.addRow(USER_A, ws, ds, { Name: 'secret' });
  const second = await store.addRow(USER_A, ws, ds, { Name: 'second' });
  const patch = { rowId: second.id, values: { Name: 'x' } };
  const view = (await store.createView?.(USER_A, ws, ds, { name: 'Main' }))?.id ?? '';
  const everyRow = { filters: [], sorts: [], page: { limit: 200, offset: 0 } };
  type Case = readonly [name: string, run: (user: string) => Promise<unknown> | undefined];
  const reads: readonly Case[] = [
    ['getDatabase', (u) => store.getDatabase?.(u, ws, db)],
    ['listRows', (u) => store.listRows(u, ws, ds, {})],
    ['getRow', (u) => store.getRow?.(u, ws, ds, row.id)],
    ['listViews', (u) => store.listViews?.(u, ws, ds)],
    ['getView', (u) => store.getView?.(u, ws, ds, view)],
    ['listViewRows', (u) => store.listViewRows?.(u, ws, ds, view)],
    ['queryRows', (u) => store.queryRows?.(u, ws, ds, everyRow)],
    ['countRows', (u) => store.countRows?.(u, ws, ds, { filters: [] })],
    ['countRows of a view', (u) => store.countRows?.(u, ws, ds, { viewId: view })],
    ['listProperties', (u) => store.listDataSourceProperties?.(u, ws, ds)],
  ];
  const edits: readonly Case[] = [
    ['renameDatabase', (u) => store.renameDatabase?.(u, ws, db, { title: 'Mine' })],
    ['reorderViews', (u) => store.reorderViews?.(u, ws, ds, { viewIds: [view] })],
    ['reorderProperties', (u) => store.reorderProperties?.(u, ws, ds, { names: ['Name'] })],
    ['addRow', (u) => store.addRow(u, ws, ds, { Name: 'x' })],
    ['bulkAddRows', (u) => store.bulkAddRows?.(u, ws, ds, { items: [{ values: {} }] })],
    ['updateRow', (u) => store.updateRow?.(u, ws, ds, row.id, { values: { Name: 'x' } })],
    ['duplicateRow', (u) => store.duplicateRow?.(u, ws, ds, row.id)],
    ['bulkUpdateRows', (u) => store.bulkUpdateRows?.(u, ws, ds, { items: [patch] })],
    ['bulkDeleteRows', (u) => store.bulkDeleteRows?.(u, ws, ds, { rowIds: [second.id] })],
    ['createView', (u) => store.createView?.(u, ws, ds, { name: 'New' })],
    ['duplicateView', (u) => store.duplicateView?.(u, ws, ds, view, { name: 'Copy' })],
    ['updateView', (u) => store.updateView?.(u, ws, ds, view, { name: 'Renamed' })],
    ['addProperty', (u) => store.addProperty?.(u, ws, ds, { name: 'Notes', type: 'text' })],
    ['deleteProperty', (u) => store.deleteProperty?.(u, ws, ds, 'Notes')],
    ['deleteView', (u) => store.deleteView?.(u, ws, ds, view)],
    ['deleteRow', (u) => store.deleteRow?.(u, ws, ds, row.id)],
  ];
  const manages: readonly Case[] = [
    ['putDatabaseGrant', (u) => store.putDatabaseGrant?.(u, ws, db, USER_B, 'manage')],
    ['listDatabaseGrants', (u) => store.listDatabaseGrants?.(u, ws, db)],
    ['deleteDatabaseGrant', (u) => store.deleteDatabaseGrant?.(u, ws, db, USER_B)],
  ];
  const setLevel = (level: string) => store.putDatabaseGrant?.(USER_A, ws, db, USER_B, level);
  const outcomes = async (cases: readonly Case[]): Promise<Record<string, string>> => {
    const out = new Map<string, string>();
    for (const [name, run] of cases) {
      const result = run(USER_B);
      if (result === undefined) throw new Error('Missing store method ' + name);
      out.set(
        name,
        await result.then(
          () => 'ok',
          (error: unknown) => String((error as { code?: string }).code),
        ),
      );
    }
    return Object.fromEntries(out);
  };
  const all = (cases: readonly Case[], outcome: string) =>
    Object.fromEntries(cases.map(([name]) => [name, outcome]));
  const before = store.snapshot();

  await setLevel('none');
  const byDatabase = new Set(['getDatabase', 'renameDatabase', ...manages.map(([name]) => name)]);
  expect(await outcomes([...reads, ...edits, ...manages])).toEqual(
    Object.fromEntries(
      [...reads, ...edits, ...manages].map(([name]) => [
        name,
        byDatabase.has(name) ? 'database_not_found' : 'data_source_not_found',
      ]),
    ),
  );
  expect(await store.listDatabases?.(USER_B, ws)).toEqual([]);

  for (const level of ['read', 'comment']) {
    await setLevel(level);
    expect(await outcomes(reads)).toEqual(all(reads, 'ok'));
    expect(await outcomes([...edits, ...manages])).toEqual(
      all([...edits, ...manages], 'forbidden'),
    );
    expect(await store.listDatabases?.(USER_B, ws)).toHaveLength(1);
  }
  expect(store.snapshot()).toEqual(before);

  await setLevel('edit');
  expect(await outcomes(manages)).toEqual(all(manages, 'forbidden'));
  expect(await outcomes([...reads, ...edits])).toEqual(all([...reads, ...edits], 'ok'));
  await setLevel('manage');
  expect(await outcomes(manages)).toEqual(all(manages, 'ok'));
});

it('custom store fakes without optional grant methods get 404 database_not_found and upsert SQL infers partial index', async () => {
  const partial: DatabaseRowsStore = {
    createDatabase: () => Promise.reject(new Error('not used')),
    addRow: () => Promise.reject(new Error('not used')),
    listRows: () => Promise.reject(new Error('not used')),
  };
  await withServer(partial, async (base) => {
    const ws = randomUUID();
    const db = randomUUID();
    await expectError(api(base, 'GET', grantsPath(ws, db), TOK_A), 404, 'database_not_found');
    await expectError(
      api(base, 'PUT', itemPath(ws, db, USER_B), TOK_A, { level: 'read' }),
      404,
      'database_not_found',
    );
  });

  expect(UPSERT_DATABASE_GRANT_SQL).toBe(
    'INSERT INTO grants (workspace_id, database_id, user_id, level) VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, database_id, user_id) WHERE database_id IS NOT NULL AND user_id IS NOT NULL DO UPDATE SET level = EXCLUDED.level, updated_at = now() RETURNING database_id, user_id, level',
  );
  expect(UPSERT_DATABASE_GRANT_SQL).not.toContain('page_id');
  expect(LIST_DATABASE_GRANTS_SQL).toContain('AND user_id IS NOT NULL ORDER BY user_id ASC');
});
