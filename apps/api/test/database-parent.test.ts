import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import type { CreatedDatabaseDto, DatabasePropertyType } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  COUNT_DATA_SOURCE_ROWS_SQL,
  DATABASE_DATA_SOURCES_SQL,
  DATABASE_PROPERTIES_SQL,
  INSERT_DATABASE_SQL,
  INSERT_DATA_SOURCE_SQL,
  LIST_DATABASES_SQL,
  LIST_DATA_SOURCES_SQL,
  LIST_PROPERTIES_SQL,
  SELECT_DATABASE_DUPLICATE_SOURCE_SQL,
  SELECT_DATABASE_PARENT_SQL,
  SELECT_DATABASE_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import {
  CHAIN_GRANTS_CTE_SQL,
  LOCK_WORKSPACE_SQL,
  MEMBERSHIP_SQL,
  PAGES_WITH_LEVELS_SQL,
} from '../src/postgres-store';
import type { PageDto } from '../src/repository';
import { createApiServer } from '../src/server';

const ALICE = 'Bearer stub:parent-alice';
const BOB = 'Bearer stub:parent-bob';
const ALICE_ID = resolveStubUserId('parent-alice');
const BOB_ID = resolveStubUserId('parent-bob');
const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
});

type Res = { status: number; text: string; json: unknown };
type H = Record<string, string>;
const codeOf = (json: unknown): string =>
  (json as { error?: { code?: string } } | undefined)?.error?.code ?? '';
const p = (name: string, type: DatabasePropertyType) => ({ name, type });
const dbPath = (ws: string) => `/v1/workspaces/${ws}/databases`;

async function start(): Promise<string> {
  const server = createApiServer();
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
  return `http://127.0.0.1:${address.port}`;
}

async function api(
  base: string,
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<Res> {
  const headers: H = { authorization: token };
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(base + path, {
    method,
    headers,
    ...(payload === undefined ? {} : { body: payload }),
  });
  const text = await response.text();
  return { status: response.status, text, json: text === '' ? undefined : JSON.parse(text) };
}

async function makeWorkspace(base: string, token: string): Promise<string> {
  const response = await api(base, 'POST', '/v1/workspaces', token, {
    name: 'Parent WS',
    slug: 'parent-' + randomUUID(),
  });
  expect(response.status, response.text).toBe(201);
  return (response.json as { id: string }).id;
}

async function makePage(base: string, ws: string, title: string, token = ALICE): Promise<string> {
  const response = await api(base, 'POST', `/v1/workspaces/${ws}/pages`, token, { title });
  expect(response.status, response.text).toBe(201);
  return (response.json as { id: string }).id;
}

async function makeDb(
  base: string,
  ws: string,
  token: string,
  body: unknown,
): Promise<CreatedDatabaseDto> {
  const response = await api(base, 'POST', dbPath(ws), token, body);
  expect(response.status, response.text).toBe(201);
  return response.json as CreatedDatabaseDto;
}

function findDb(json: unknown, id: string): CreatedDatabaseDto | undefined {
  return (json as { databases: CreatedDatabaseDto[] }).databases.find((db) => db.id === id);
}

it('creates, lists and gets a database under an editable page and omits parentId at the root', async () => {
  const base = await start();
  const ws = await makeWorkspace(base, ALICE);
  const parent = await makePage(base, ws, 'Parent');
  const under = await makeDb(base, ws, ALICE, {
    title: 'Under',
    properties: [p('Name', 'title')],
    parentId: parent.toUpperCase(),
  });
  expect(under.parentId).toBe(parent);
  expect(Object.keys(under).sort()).toEqual([
    'dataSourceId',
    'id',
    'parentId',
    'properties',
    'title',
  ]);

  const root = await makeDb(base, ws, ALICE, {
    title: 'Root',
    properties: [p('Name', 'title')],
    parentId: null,
  });
  expect(Object.hasOwn(root, 'parentId')).toBe(false);

  const listed = await api(base, 'GET', dbPath(ws), ALICE);
  expect(listed.status, listed.text).toBe(200);
  expect(findDb(listed.json, under.id)?.parentId).toBe(parent);
  expect(Object.hasOwn(findDb(listed.json, root.id) ?? {}, 'parentId')).toBe(false);

  const single = await api(base, 'GET', `${dbPath(ws)}/${under.id}`, ALICE);
  expect(single.status, single.text).toBe(200);
  expect((single.json as CreatedDatabaseDto).parentId).toBe(parent);
});

it('refuses bad parent ids and parents the caller cannot edit', async () => {
  const base = await start();
  await makeWorkspace(base, BOB);
  const ws = await makeWorkspace(base, ALICE);
  const added = await api(base, 'POST', `/v1/workspaces/${ws}/members`, ALICE, { userId: BOB_ID });
  expect(added.status, added.text).toBe(201);

  for (const parentId of ['', 5, {}, [], true]) {
    const response = await api(base, 'POST', dbPath(ws), ALICE, {
      title: 'D',
      properties: [p('Name', 'title')],
      parentId,
    });
    expect([response.status, codeOf(response.json)], response.text).toEqual([400, 'invalid_body']);
  }

  const missing = randomUUID();
  const absent = await api(base, 'POST', dbPath(ws), ALICE, {
    title: 'D',
    properties: [p('Name', 'title')],
    parentId: missing,
  });
  expect([absent.status, codeOf(absent.json)]).toEqual([400, 'invalid_parent']);

  const otherWs = await makeWorkspace(base, BOB);
  const otherPage = await makePage(base, otherWs, 'Other', BOB);
  const cross = await api(base, 'POST', dbPath(ws), ALICE, {
    title: 'D',
    properties: [p('Name', 'title')],
    parentId: otherPage,
  });
  expect([cross.status, codeOf(cross.json)]).toEqual([400, 'invalid_parent']);

  const trashed = await makePage(base, ws, 'Trashed');
  expect((await api(base, 'POST', `/v1/pages/${trashed}/trash`, ALICE)).status).toBe(204);
  const inTrash = await api(base, 'POST', dbPath(ws), ALICE, {
    title: 'D',
    properties: [p('Name', 'title')],
    parentId: trashed,
  });
  expect([inTrash.status, codeOf(inTrash.json)]).toEqual([400, 'invalid_parent']);

  const readOnly = await makePage(base, ws, 'Read only');
  const grant = await api(
    base,
    'PUT',
    `/v1/workspaces/${ws}/pages/${readOnly}/grants/${BOB_ID}`,
    ALICE,
    { level: 'read' },
  );
  expect(grant.status, grant.text).toBe(200);
  const forbidden = await api(base, 'POST', dbPath(ws), BOB, {
    title: 'D',
    properties: [p('Name', 'title')],
    parentId: readOnly,
  });
  expect(forbidden.status, forbidden.text).toBe(403);
  expect(forbidden.json).toEqual({ error: 'forbidden' });

  const hidden = await makePage(base, ws, 'Hidden');
  expect(
    (
      await api(base, 'PUT', `/v1/workspaces/${ws}/pages/${hidden}/grants/${BOB_ID}`, ALICE, {
        level: 'none',
      })
    ).status,
  ).toBe(200);
  const denied = await api(base, 'POST', dbPath(ws), BOB, {
    title: 'D',
    properties: [p('Name', 'title')],
    parentId: hidden,
  });
  expect(denied.status, denied.text).toBe(403);
  expect(denied.json).toEqual({ error: 'forbidden' });
});

it('hides parentId when the parent is trashed, deleted or unreadable but keeps the database', async () => {
  const base = await start();
  await makeWorkspace(base, BOB);
  const ws = await makeWorkspace(base, ALICE);
  await api(base, 'POST', `/v1/workspaces/${ws}/members`, ALICE, { userId: BOB_ID });
  const parent = await makePage(base, ws, 'Parent');
  const db = await makeDb(base, ws, ALICE, {
    title: 'Placed',
    properties: [p('Name', 'title')],
    parentId: parent,
  });
  await api(base, 'PUT', `/v1/workspaces/${ws}/pages/${parent}/grants/${BOB_ID}`, ALICE, {
    level: 'none',
  });

  const hiddenList = await api(base, 'GET', dbPath(ws), BOB);
  expect(hiddenList.status, hiddenList.text).toBe(200);
  const hiddenEntry = findDb(hiddenList.json, db.id);
  expect(hiddenEntry).toBeDefined();
  expect(Object.hasOwn(hiddenEntry ?? {}, 'parentId')).toBe(false);
  expect(hiddenList.text).not.toContain(parent);
  const hiddenGet = await api(base, 'GET', `${dbPath(ws)}/${db.id}`, BOB);
  expect(hiddenGet.status, hiddenGet.text).toBe(200);
  expect(Object.hasOwn(hiddenGet.json as object, 'parentId')).toBe(false);
  expect(hiddenGet.text).not.toContain(parent);

  expect((await api(base, 'POST', `/v1/pages/${parent}/trash`, ALICE)).status).toBe(204);
  const trashedList = await api(base, 'GET', dbPath(ws), ALICE);
  const trashedEntry = findDb(trashedList.json, db.id);
  expect(trashedEntry).toBeDefined();
  expect(Object.hasOwn(trashedEntry ?? {}, 'parentId')).toBe(false);
  expect(
    Object.hasOwn(
      (await api(base, 'GET', `${dbPath(ws)}/${db.id}`, ALICE)).json as object,
      'parentId',
    ),
  ).toBe(false);

  expect((await api(base, 'DELETE', `/v1/pages/${parent}?permanent=true`, ALICE)).status).toBe(204);
  const deletedList = await api(base, 'GET', dbPath(ws), ALICE);
  const deletedEntry = findDb(deletedList.json, db.id);
  expect(deletedEntry).toBeDefined();
  expect(Object.hasOwn(deletedEntry ?? {}, 'parentId')).toBe(false);
});

it('keeps database access decided by database grants, not by the parent page', async () => {
  const base = await start();
  await makeWorkspace(base, BOB);
  const ws = await makeWorkspace(base, ALICE);
  await api(base, 'POST', `/v1/workspaces/${ws}/members`, ALICE, { userId: BOB_ID });
  const parent = await makePage(base, ws, 'Parent');
  const db = await makeDb(base, ws, ALICE, {
    title: 'Placed',
    properties: [p('Name', 'title')],
    parentId: parent,
  });
  await api(base, 'PUT', `/v1/workspaces/${ws}/pages/${parent}/grants/${BOB_ID}`, ALICE, {
    level: 'none',
  });
  expect(findDb((await api(base, 'GET', dbPath(ws), BOB)).json, db.id)).toBeDefined();
  await api(base, 'PUT', `/v1/workspaces/${ws}/databases/${db.id}/grants/${BOB_ID}`, ALICE, {
    level: 'none',
  });
  expect(findDb((await api(base, 'GET', dbPath(ws), BOB)).json, db.id)).toBeUndefined();
  expect((await api(base, 'GET', `${dbPath(ws)}/${db.id}`, BOB)).status).toBe(404);
  expect(findDb((await api(base, 'GET', dbPath(ws), ALICE)).json, db.id)?.parentId).toBe(parent);
});

it('duplicates under the same page only while the parent is readable', async () => {
  const base = await start();
  await makeWorkspace(base, BOB);
  const ws = await makeWorkspace(base, ALICE);
  await api(base, 'POST', `/v1/workspaces/${ws}/members`, ALICE, { userId: BOB_ID });
  const parent = await makePage(base, ws, 'Parent');
  const db = await makeDb(base, ws, ALICE, {
    title: 'Placed',
    properties: [p('Name', 'title')],
    parentId: parent,
  });

  const readable = await api(base, 'POST', `${dbPath(ws)}/${db.id}/duplicate`, ALICE, {});
  expect(readable.status, readable.text).toBe(201);
  const readableCopy = readable.json as CreatedDatabaseDto;
  expect(readableCopy.parentId).toBe(parent);
  expect(
    (await api(base, 'GET', `${dbPath(ws)}/${readableCopy.id}`, ALICE)).json as CreatedDatabaseDto,
  ).toMatchObject({ parentId: parent });

  await api(base, 'PUT', `/v1/workspaces/${ws}/pages/${parent}/grants/${BOB_ID}`, ALICE, {
    level: 'none',
  });
  const hidden = await api(base, 'POST', `${dbPath(ws)}/${db.id}/duplicate`, BOB, {});
  expect(hidden.status, hidden.text).toBe(201);
  expect(Object.hasOwn(hidden.json as object, 'parentId')).toBe(false);

  expect((await api(base, 'POST', `/v1/pages/${parent}/trash`, ALICE)).status).toBe(204);
  expect((await api(base, 'DELETE', `/v1/pages/${parent}?permanent=true`, ALICE)).status).toBe(204);
  const gone = await api(base, 'POST', `${dbPath(ws)}/${db.id}/duplicate`, ALICE, {});
  expect(gone.status, gone.text).toBe(201);
  expect(Object.hasOwn(gone.json as object, 'parentId')).toBe(false);
});

it('refuses a database_row parent with invalid_parent in the in-memory store', async () => {
  const ws = randomUUID();
  const parent = randomUUID();
  const rowPage: PageDto = {
    id: parent,
    title: 'Row',
    parentId: null,
    kind: 'database_row',
    icon: null,
    cover: null,
  };
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: ws, memberIds: [ALICE_ID] }],
    pageStore: {
      listPages: async () => [rowPage],
      pageAccessLevel: async () => 'manage',
    },
  });
  await expect(
    store.createDatabase(ALICE_ID, ws, {
      title: 'D',
      properties: [p('Name', 'title')],
      parentId: parent,
    }),
  ).rejects.toMatchObject({ code: 'invalid_parent' });
});

it('rejects a hidden database_row parent with invalid_parent in both stores', async () => {
  const ws = randomUUID();
  const rowParent = randomUUID();
  const memory = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: ws, memberIds: [ALICE_ID] }],
    pageStore: {
      listPages: async () => [],
      pageAccessLevel: async () => 'none' as const,
    },
  });
  const db = await memory.createDatabase(ALICE_ID, ws, {
    title: 'D',
    properties: [p('Name', 'title')],
  });
  const row = await memory.addRow(ALICE_ID, ws, db.dataSourceId, { Name: 'Row' });
  await expect(
    memory.createDatabase(ALICE_ID, ws, {
      title: 'D2',
      properties: [p('Name', 'title')],
      parentId: row.pageId,
    }),
  ).rejects.toMatchObject({ code: 'invalid_parent' });

  const fake = fakePool((sql) => {
    if (sql === SELECT_DATABASE_PARENT_SQL) return [{ kind: 'database_row' }];
    if (sql === CHAIN_GRANTS_CTE_SQL)
      return [{ page_id: rowParent, depth: 0, level: 'none', database_level: null }];
    return undefined;
  });
  const postgres = createPostgresDatabaseRowsStore({ pool: fake.pool });
  await expect(
    postgres.createDatabase('u1', ws, {
      title: 'D2',
      properties: [p('Name', 'title')],
      parentId: rowParent,
    }),
  ).rejects.toMatchObject({ code: 'invalid_parent' });
  expect(fake.queries.some((q) => q.sql === INSERT_DATABASE_SQL)).toBe(false);
});

it('Postgres createDatabase maps a parent foreign-key race to invalid_parent', async () => {
  const ws = randomUUID();
  const parent = randomUUID();
  const fake = fakePool((sql) => {
    if (sql === SELECT_DATABASE_PARENT_SQL) return [{ kind: 'page' }];
    if (sql === CHAIN_GRANTS_CTE_SQL)
      return [{ page_id: parent, depth: 0, level: null, database_level: null }];
    if (sql === INSERT_DATABASE_SQL) throw Object.assign(new Error('fk'), { code: '23503' });
    return undefined;
  });
  const store = createPostgresDatabaseRowsStore({ pool: fake.pool });
  await expect(
    store.createDatabase('u1', ws, {
      title: 'D',
      properties: [p('Name', 'title')],
      parentId: parent,
    }),
  ).rejects.toMatchObject({ code: 'invalid_parent' });
  expect(fake.queries.some((q) => q.sql === 'ROLLBACK')).toBe(true);
  expect(fake.queries.some((q) => q.sql === 'COMMIT')).toBe(false);
});

it('Postgres duplicateDatabase maps a parent foreign-key race to invalid_parent', async () => {
  const ws = randomUUID();
  const parent = randomUUID();
  const dbId = randomUUID();
  const dsId = randomUUID();
  const fake = fakePool((sql) => {
    if (sql === SELECT_DATABASE_DUPLICATE_SOURCE_SQL)
      return [{ id: dbId, title: 'D', parent_page_id: parent, access_level: null }];
    if (sql === DATABASE_DATA_SOURCES_SQL) return [{ id: dsId, database_id: dbId }];
    if (sql === DATABASE_PROPERTIES_SQL)
      return [{ data_source_id: dsId, name: 'Name', type: 'title', position: 0 }];
    if (sql === COUNT_DATA_SOURCE_ROWS_SQL) return [{ count: 0 }];
    if (sql === PAGES_WITH_LEVELS_SQL)
      return [
        {
          id: parent,
          title: 'P',
          parent_id: null,
          kind: 'page',
          icon: null,
          cover: null,
          level: null,
        },
      ];
    if (sql === INSERT_DATABASE_SQL) throw Object.assign(new Error('fk'), { code: '23503' });
    return undefined;
  });
  const store = createPostgresDatabaseRowsStore({ pool: fake.pool });
  await expect(
    store.duplicateDatabase?.('u1', ws, dbId, { includeRows: true }),
  ).rejects.toMatchObject({ code: 'invalid_parent' });
});

type RawRow = Record<string, unknown>;

function fakePool(rowsFor: (sql: string, params: readonly unknown[]) => RawRow[] | undefined) {
  const queries: { sql: string; params: readonly unknown[] }[] = [];
  const client = {
    query: async (sql: string, params: readonly unknown[] = []): Promise<{ rows: RawRow[] }> => {
      queries.push({ sql, params });
      if (sql === MEMBERSHIP_SQL) return { rows: [{ ok: 1 }] };
      if (sql === LOCK_WORKSPACE_SQL) return { rows: [{ id: params[0] }] };
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (sql.startsWith('SELECT set_config(')) return { rows: [] };
      return { rows: rowsFor(sql, params) ?? [] };
    },
    release: () => undefined,
  };
  return { pool: { connect: async () => client } as unknown as Pool, queries };
}

it('Postgres createDatabase stores parentId, refuses bad parents and checks edit access', async () => {
  const ws = randomUUID();
  const parent = randomUUID();
  const dbId = randomUUID();
  const dsId = randomUUID();
  const create = async (handler: (sql: string) => RawRow[] | undefined, parentId?: string) => {
    const fake = fakePool(handler);
    const store = createPostgresDatabaseRowsStore({ pool: fake.pool });
    const result = await store.createDatabase('u1', ws, {
      title: 'D',
      properties: [p('Name', 'title')],
      ...(parentId === undefined ? {} : { parentId }),
    });
    return { result, queries: fake.queries };
  };
  const ok = await create((sql) => {
    if (sql === SELECT_DATABASE_PARENT_SQL) return [{ kind: 'page' }];
    if (sql === CHAIN_GRANTS_CTE_SQL)
      return [{ page_id: parent, depth: 0, level: null, database_level: null }];
    if (sql === INSERT_DATABASE_SQL) return [{ id: dbId }];
    if (sql === INSERT_DATA_SOURCE_SQL) return [{ id: dsId }];
    return [];
  }, parent);
  expect(ok.result.parentId).toBe(parent);
  expect(ok.queries.find((q) => q.sql === INSERT_DATABASE_SQL)?.params).toEqual([ws, 'D', parent]);

  const root = await create((sql) => {
    if (sql === INSERT_DATABASE_SQL) return [{ id: dbId }];
    if (sql === INSERT_DATA_SOURCE_SQL) return [{ id: dsId }];
    return [];
  });
  expect(Object.hasOwn(root.result, 'parentId')).toBe(false);
  expect(root.queries.some((q) => q.sql === SELECT_DATABASE_PARENT_SQL)).toBe(false);
  expect(root.queries.find((q) => q.sql === INSERT_DATABASE_SQL)?.params).toEqual([ws, 'D', null]);

  for (const rows of [[], [{ kind: 'database_row' }]]) {
    const fake = fakePool((sql) => (sql === SELECT_DATABASE_PARENT_SQL ? rows : undefined));
    const store = createPostgresDatabaseRowsStore({ pool: fake.pool });
    await expect(
      store.createDatabase('u1', ws, {
        title: 'D',
        properties: [p('Name', 'title')],
        parentId: parent,
      }),
    ).rejects.toMatchObject({ code: 'invalid_parent' });
    expect(fake.queries.some((q) => q.sql === INSERT_DATABASE_SQL)).toBe(false);
  }

  const fake = fakePool((sql) => {
    if (sql === SELECT_DATABASE_PARENT_SQL) return [{ kind: 'page' }];
    if (sql === CHAIN_GRANTS_CTE_SQL)
      return [{ page_id: parent, depth: 0, level: 'read', database_level: null }];
    return undefined;
  });
  const store = createPostgresDatabaseRowsStore({ pool: fake.pool });
  await expect(
    store.createDatabase('u1', ws, {
      title: 'D',
      properties: [p('Name', 'title')],
      parentId: parent,
    }),
  ).rejects.toMatchObject({ code: 'forbidden' });
});

it('Postgres listDatabases and getDatabase include parentId only for a visible live page', async () => {
  const ws = randomUUID();
  const parent = randomUUID();
  const dbId = randomUUID();
  const dsId = randomUUID();
  const dbRow = { id: dbId, title: 'D', parent_page_id: parent, access_level: null };
  const pageRow = {
    id: parent,
    title: 'P',
    parent_id: null,
    kind: 'page',
    icon: null,
    cover: null,
    level: null,
  };
  const make = (visible: RawRow[]) =>
    fakePool((sql) => {
      if (sql === LIST_DATABASES_SQL || sql === SELECT_DATABASE_SQL) return [dbRow];
      if (sql === LIST_DATA_SOURCES_SQL || sql === DATABASE_DATA_SOURCES_SQL)
        return [{ id: dsId, database_id: dbId }];
      if (sql === LIST_PROPERTIES_SQL || sql === DATABASE_PROPERTIES_SQL)
        return [{ data_source_id: dsId, name: 'Name', type: 'title', position: 0 }];
      if (sql === PAGES_WITH_LEVELS_SQL) return visible;
      return [];
    });

  const visibleFake = make([pageRow]);
  const visibleStore = createPostgresDatabaseRowsStore({ pool: visibleFake.pool });
  const listed = await visibleStore.listDatabases?.('u1', ws);
  expect(listed?.[0]?.parentId).toBe(parent);
  expect((await visibleStore.getDatabase?.('u1', ws, dbId))?.parentId).toBe(parent);

  const hiddenFake = make([]);
  const hiddenStore = createPostgresDatabaseRowsStore({ pool: hiddenFake.pool });
  const hidden = await hiddenStore.listDatabases?.('u1', ws);
  expect(hidden?.[0]?.id).toBe(dbId);
  expect(Object.hasOwn(hidden?.[0] ?? {}, 'parentId')).toBe(false);
  const single = await hiddenStore.getDatabase?.('u1', ws, dbId);
  expect(single?.id).toBe(dbId);
  expect(Object.hasOwn(single ?? {}, 'parentId')).toBe(false);
});

it('Postgres duplicateDatabase copies parentId only while the parent is readable', async () => {
  const ws = randomUUID();
  const parent = randomUUID();
  const dbId = randomUUID();
  const dsId = randomUUID();
  const newDbId = randomUUID();
  const newDsId = randomUUID();
  const run = async (visible: RawRow[]) => {
    const fake = fakePool((sql, params) => {
      if (sql === SELECT_DATABASE_DUPLICATE_SOURCE_SQL)
        return [{ id: dbId, title: 'D', parent_page_id: parent, access_level: null }];
      if (sql === DATABASE_DATA_SOURCES_SQL)
        return [{ id: params[1] === dbId ? dsId : newDsId, database_id: params[1] }];
      if (sql === DATABASE_PROPERTIES_SQL)
        return [{ data_source_id: dsId, name: 'Name', type: 'title', position: 0 }];
      if (sql === COUNT_DATA_SOURCE_ROWS_SQL) return [{ count: 0 }];
      if (sql === PAGES_WITH_LEVELS_SQL) return visible;
      if (sql === INSERT_DATABASE_SQL) return [{ id: newDbId }];
      if (sql === INSERT_DATA_SOURCE_SQL) return [{ id: newDsId }];
      return [];
    });
    const store = createPostgresDatabaseRowsStore({ pool: fake.pool });
    const result = await store.duplicateDatabase?.('u1', ws, dbId, { includeRows: true });
    return { result, queries: fake.queries };
  };

  const pageRow = {
    id: parent,
    title: 'P',
    parent_id: null,
    kind: 'page',
    icon: null,
    cover: null,
    level: null,
  };
  const readable = await run([pageRow]);
  expect(readable.result?.database.parentId).toBe(parent);
  expect(readable.queries.find((q) => q.sql === INSERT_DATABASE_SQL)?.params).toEqual([
    ws,
    'Copy of D',
    parent,
  ]);

  const hidden = await run([]);
  expect(hidden.result?.database.id).toBe(newDbId);
  expect(Object.hasOwn(hidden.result?.database ?? {}, 'parentId')).toBe(false);
  expect(hidden.queries.find((q) => q.sql === INSERT_DATABASE_SQL)?.params).toEqual([
    ws,
    'Copy of D',
    null,
  ]);
});
