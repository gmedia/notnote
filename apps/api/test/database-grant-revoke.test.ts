import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import type { DatabaseGrantDto, DatabaseRowsStore } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  createPostgresDatabaseRowsStore,
  DELETE_DATABASE_GRANT_SQL,
  SELECT_DATABASE_ID_SQL,
} from '../src/postgres-database-rows-store';
import { MEMBERSHIP_SQL } from '../src/postgres-store';
import { createApiServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };

const SUBJECT_A = 'db-revoke-member-a';
const SUBJECT_B = 'db-revoke-member-b';
const SUBJECT_C = 'db-revoke-member-c';
const SUBJECT_E = 'db-revoke-outsider-e';
const TOK_A = `Bearer stub:${SUBJECT_A}`;
const TOK_E = `Bearer stub:${SUBJECT_E}`;
const USER_A = resolveStubUserId(SUBJECT_A);
const USER_B = resolveStubUserId(SUBJECT_B);
const USER_C = resolveStubUserId(SUBJECT_C);
const TITLE_PROPERTY = [{ name: 'Name', type: 'title' }];

const grantsPath = (ws: string, db: string): string =>
  `/v1/workspaces/${ws}/databases/${db}/grants`;
const itemPath = (ws: string, db: string, target: string): string =>
  `${grantsPath(ws, db)}/${target}`;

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

async function expectError(pr: Promise<Res>, status: number, code: string): Promise<Res> {
  const r = await pr;
  expect(r.status, r.text).toBe(status);
  expect((r.json as { error?: { code?: string } } | undefined)?.error?.code).toBe(code);
  return r;
}

function expectNoContent(r: Res): void {
  expect(r.status, r.text).toBe(204);
  expect(r.text).toBe('');
  expect(r.headers.get('cache-control')).toBe('no-store');
}

async function withServer(
  databaseRowsStore: DatabaseRowsStore,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const server = createApiServer({ databaseRowsStore });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

type Fixture = {
  base: string;
  wsA: string;
  dbA: string;
  dbA2: string;
  dbB: string;
  put: (db: string, target: string, level: string) => Promise<void>;
  list: (db: string) => Promise<DatabaseGrantDto[]>;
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
  const create = async (userId: string, ws: string, title: string): Promise<string> =>
    (await store.createDatabase(userId, ws, { title, properties: TITLE_PROPERTY })).id;
  const dbA = await create(USER_A, wsA, 'Alpha');
  const dbA2 = await create(USER_A, wsA, 'Alpha 2');
  const dbB = await create(USER_B, wsB, 'Beta');
  await withServer(store, async (base) => {
    const put = async (db: string, target: string, level: string): Promise<void> => {
      const r = await api(base, 'PUT', itemPath(wsA, db, target), TOK_A, { level });
      expect(r.status, r.text).toBe(200);
      expect(r.json).toEqual({ databaseId: db, userId: target, level });
    };
    const list = async (db: string): Promise<DatabaseGrantDto[]> => {
      const r = await api(base, 'GET', grantsPath(wsA, db), TOK_A);
      expect(r.status, r.text).toBe(200);
      return (r.json as { grants: DatabaseGrantDto[] }).grants;
    };
    await fn({ base, wsA, dbA, dbA2, dbB, put, list });
  });
}

it('revokes one grant, keeps the others, and stays 204 on repeat', async () => {
  await withFixture(async ({ base, wsA, dbA, dbA2, put, list }) => {
    await put(dbA, USER_B, 'read');
    await put(dbA, USER_C, 'edit');
    await put(dbA2, USER_B, 'manage');
    expect((await list(dbA)).map((g) => g.userId)).toEqual([USER_B, USER_C].sort());

    expectNoContent(await api(base, 'DELETE', itemPath(wsA, dbA, USER_B), TOK_A));
    const remaining = [{ databaseId: dbA, userId: USER_C, level: 'edit' }];
    expect(await list(dbA)).toEqual(remaining);
    expect(await list(dbA2)).toEqual([{ databaseId: dbA2, userId: USER_B, level: 'manage' }]);

    expectNoContent(await api(base, 'DELETE', itemPath(wsA, dbA, USER_B), TOK_A));
    expectNoContent(await api(base, 'DELETE', itemPath(wsA, dbA, randomUUID()), TOK_A));
    expect(await list(dbA)).toEqual(remaining);

    const upper = itemPath(wsA.toUpperCase(), dbA.toUpperCase(), USER_C.toUpperCase());
    expectNoContent(await api(base, 'DELETE', upper, TOK_A));
    expect(await list(dbA)).toEqual([]);

    await put(dbA, USER_B, 'comment');
    expect(await list(dbA)).toEqual([{ databaseId: dbA, userId: USER_B, level: 'comment' }]);
  });
});

it('rejects unknown databases, non-members, bad UUIDs, missing auth, and wrong methods without changes', async () => {
  await withFixture(async ({ base, wsA, dbA, dbB, put, list }) => {
    await put(dbA, USER_B, 'read');
    const before = await list(dbA);
    const revoke = (path: string, token?: string): Promise<Res> => api(base, 'DELETE', path, token);

    for (const db of [randomUUID(), dbB]) {
      await expectError(revoke(itemPath(wsA, db, USER_B), TOK_A), 404, 'database_not_found');
    }
    for (const db of [dbA, randomUUID()]) {
      await expectError(revoke(itemPath(wsA, db, USER_B), TOK_E), 404, 'workspace_not_found');
    }
    await expectError(revoke(itemPath(wsA, dbA, 'bad-user'), TOK_A), 400, 'invalid_body');
    await expectError(revoke(itemPath(wsA, 'bad-db', USER_B), TOK_A), 400, 'invalid_body');
    await expectError(revoke(itemPath('bad-ws', dbA, USER_B), TOK_A), 400, 'invalid_workspace_id');
    await expectError(revoke(itemPath(wsA, dbA, USER_B)), 401, 'invalid_token');

    const post = await expectError(
      api(base, 'POST', itemPath(wsA, dbA, USER_B), TOK_A, { level: 'read' }),
      405,
      'method_not_allowed',
    );
    expect(post.headers.get('allow')).toBe('PUT, DELETE');
    expect(await list(dbA)).toEqual(before);
  });
});

it('removes a stale grant after the target left the workspace', async () => {
  const ws = randomUUID();
  const members = new Set([USER_A, USER_B]);
  const store = createInMemoryDatabaseRowsStore({
    checkMembership: async (userId) => {
      if (!members.has(userId))
        throw new NotNoteError('workspace_not_found', 'Workspace not found');
    },
  });
  const db = await store.createDatabase(USER_A, ws, { title: 'Stale', properties: TITLE_PROPERTY });
  await store.putDatabaseGrant?.(USER_A, ws, db.id, USER_B, 'edit');
  members.delete(USER_B);
  expect(await store.listDatabaseGrants?.(USER_A, ws, db.id)).toHaveLength(1);
  await withServer(store, async (base) => {
    expectNoContent(await api(base, 'DELETE', itemPath(ws, db.id, USER_B), TOK_A));
  });
  expect(await store.listDatabaseGrants?.(USER_A, ws, db.id)).toEqual([]);
});

it('returns 404 database_not_found when a custom store has no revoke method', async () => {
  const partial: DatabaseRowsStore = {
    createDatabase: () => Promise.reject(new Error('not used')),
    addRow: () => Promise.reject(new Error('not used')),
    listRows: () => Promise.reject(new Error('not used')),
  };
  await withServer(partial, async (base) => {
    await expectError(
      api(base, 'DELETE', itemPath(randomUUID(), randomUUID(), USER_B), TOK_A),
      404,
      'database_not_found',
    );
  });
});

it('Postgres store checks membership, then the database, then runs one bound DELETE', async () => {
  const ws = randomUUID();
  const db = randomUUID();
  const calls: { sql: string; params: unknown[] }[] = [];
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql === MEMBERSHIP_SQL) return { rows: params[1] === USER_A ? [{}] : [] };
      if (sql === SELECT_DATABASE_ID_SQL) return { rows: params[1] === db ? [{ id: db }] : [] };
      return { rows: [] };
    },
    release: () => undefined,
  };
  const pool = {
    connect: async () => client,
    query: () => Promise.reject(new Error('pool.query must not be used')),
  } as unknown as Pool;
  const store = createPostgresDatabaseRowsStore({ pool });
  const revoke = store.deleteDatabaseGrant?.bind(store);
  if (!revoke) throw new Error('Expected revoke method on Postgres store');
  const tenantCalls = () =>
    calls.filter((c) =>
      [MEMBERSHIP_SQL, SELECT_DATABASE_ID_SQL, DELETE_DATABASE_GRANT_SQL].includes(c.sql),
    );

  expect(DELETE_DATABASE_GRANT_SQL).toBe(
    'DELETE FROM grants WHERE workspace_id = $1 AND database_id = $2 AND user_id = $3',
  );
  await revoke(USER_A, ws, db, USER_B.toUpperCase());
  expect(tenantCalls()).toEqual([
    { sql: MEMBERSHIP_SQL, params: [ws, USER_A] },
    { sql: SELECT_DATABASE_ID_SQL, params: [ws, db, USER_A] },
    { sql: DELETE_DATABASE_GRANT_SQL, params: [ws, db, USER_B] },
  ]);
  expect(calls.at(-1)?.sql).toBe('COMMIT');

  calls.length = 0;
  await expect(revoke(USER_C, ws, db, USER_B)).rejects.toMatchObject({
    code: 'workspace_not_found',
  });
  expect(tenantCalls().map((c) => c.sql)).toEqual([MEMBERSHIP_SQL]);
  expect(calls.at(-1)?.sql).toBe('ROLLBACK');

  calls.length = 0;
  await expect(revoke(USER_A, ws, randomUUID(), USER_B)).rejects.toMatchObject({
    code: 'database_not_found',
  });
  expect(tenantCalls().map((c) => c.sql)).toEqual([MEMBERSHIP_SQL, SELECT_DATABASE_ID_SQL]);
  expect(calls.at(-1)?.sql).toBe('ROLLBACK');

  calls.length = 0;
  await expect(revoke(USER_A, ws, db, 'bad-user')).rejects.toMatchObject({ code: 'invalid_body' });
  expect(calls).toEqual([]);
});
