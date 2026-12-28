import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import type { CreatedDatabaseDto, DatabaseRowDto, DatabaseRowsStore } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  createPostgresDatabaseRowsStore,
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  INSERT_DATABASE_ROW_SQL,
  INSERT_ROW_PAGE_SQL,
} from '../src/postgres-database-rows-store';
import { MEMBERSHIP_SQL } from '../src/postgres-store';
import { createApiServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };
type H = Record<string, string>;
const ALICE = 'Bearer stub:alice';
const BOB = 'Bearer stub:bob';
const ALICE_ID = resolveStubUserId('alice');
const uuid = randomUUID;
const servers: Server[] = [];
const PROPS = [
  { name: 'Name', type: 'title' as const },
  { name: 'Score', type: 'number' as const },
  { name: 'Stage', type: 'select' as const },
  { name: 'Done', type: 'checkbox' as const },
  { name: 'Tags', type: 'multi_select' as const },
];

afterEach(async () => {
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

const bp = (ws: string, ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}/bulk-rows`;
const rp = (ws: string, ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}/rows`;
const codeOf = (j: unknown) => (j as { error?: { code?: string } })?.error?.code ?? '';
const rowsOf = (j: unknown) => (j as { rows: DatabaseRowDto[] }).rows;

async function errOf(pr: Promise<Res>, status: number, code: string): Promise<Res> {
  const r = await pr;
  expect(r.status).toBe(status);
  expect(codeOf(r.json)).toBe(code);
  return r;
}

async function seed() {
  const ws = uuid();
  const otherWs = uuid();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [
      { id: ws, memberIds: [ALICE_ID] },
      { id: otherWs, memberIds: [ALICE_ID] },
    ],
  });
  const dbA = await store.createDatabase(ALICE_ID, ws, { title: 'DB A', properties: PROPS });
  const dbB = await store.createDatabase(ALICE_ID, ws, { title: 'DB B', properties: PROPS });
  const dbOtherWs = await store.createDatabase(ALICE_ID, otherWs, {
    title: 'Other WS DB',
    properties: PROPS,
  });
  const u = await start({ databaseRowsStore: store });
  return { ws, otherWs, store, dbA, dbB, dbOtherWs, u };
}

describe('database bulk row creation HTTP (in-memory)', () => {
  it('creates a mixed-type batch of 3 in input order with distinct ids and companion pages', async () => {
    const { ws, store, dbA, u } = await seed();
    const ds = dbA.dataSourceId;
    const items = [
      { values: { Name: 'First', Score: 10, Stage: 'Todo', Done: false, Tags: ['a', 'b'] } },
      { values: { Name: 'Second', Score: 2.5, Stage: 'Doing', Done: true } },
      { values: { Name: 'Third', Score: -3, Tags: [] } },
    ];
    const res = await api(u, 'POST', bp(ws, ds), ALICE, { items });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(Object.keys(res.json as object)).toEqual(['rows']);
    const created = rowsOf(res.json);
    expect(created).toHaveLength(3);
    for (let i = 0; i < created.length; i += 1) {
      expect(created[i]?.values).toEqual(items[i]?.values);
      expect(Object.keys(created[i] ?? {}).sort()).toEqual(['id', 'pageId', 'values']);
      expect(typeof created[i]?.id).toBe('string');
      expect(created[i]?.id.length).toBeGreaterThan(0);
      expect(typeof created[i]?.pageId).toBe('string');
      expect(created[i]?.pageId.length).toBeGreaterThan(0);
    }
    expect(new Set(created.map((r) => r.id)).size).toBe(3);
    expect(new Set(created.map((r) => r.pageId)).size).toBe(3);
    for (const row of created) {
      expect(created.some((other) => other.pageId === row.id)).toBe(false);
    }

    const snap = store.snapshot();
    expect(snap.rows).toHaveLength(3);
    expect(snap.pages).toHaveLength(3);
    expect(snap.pages.map((p) => p.title)).toEqual(['First', 'Second', 'Third']);
    expect(snap.pages.every((p) => p.kind === 'database_row')).toBe(true);
    for (const row of created) {
      expect(snap.pages.some((p) => p.id === row.pageId)).toBe(true);
    }

    const listed = await api(u, 'GET', rp(ws, ds), ALICE);
    expect(listed.status).toBe(200);
    expect(rowsOf(listed.json)).toHaveLength(3);
    expect(new Set(rowsOf(listed.json).map((r) => r.id))).toEqual(
      new Set(created.map((r) => r.id)),
    );
    const viaStore = await store.listRows(ALICE_ID, ws, ds, {});
    expect(viaStore.rows).toHaveLength(3);
  });

  it('supports bounds 1 and 50, uppercase path UUIDs, and default server wiring', async () => {
    const { ws, store, dbA } = await seed();
    const direct = await store.bulkAddRows!(
      ALICE_ID,
      ws.toUpperCase(),
      dbA.dataSourceId.toUpperCase(),
      { items: [{ values: { Name: 'Direct' } }] },
    );
    expect(direct).toHaveLength(1);
    expect(direct[0]?.values).toEqual({ Name: 'Direct' });
    expect(direct[0]?.id).toBe(direct[0]?.id.toLowerCase());

    const fifty = Array.from({ length: 50 }, (_, i) => ({
      values: { Name: 'Item ' + i, Score: i },
    }));
    const fiftyRes = await store.bulkAddRows!(ALICE_ID, ws, dbA.dataSourceId, { items: fifty });
    expect(fiftyRes).toHaveLength(50);
    for (let i = 0; i < fifty.length; i += 1) {
      expect(fiftyRes[i]?.values).toEqual(fifty[i]?.values);
    }

    const u = await start();
    const wsRes = await api(u, 'POST', '/v1/workspaces', ALICE, {
      name: 'Default WS',
      slug: 'bulk-' + uuid().slice(0, 8),
    });
    expect(wsRes.status).toBe(201);
    const defWs = (wsRes.json as { id: string }).id;
    const dbRes = await api(u, 'POST', `/v1/workspaces/${defWs}/databases`, ALICE, {
      title: 'DB',
      properties: PROPS,
    });
    expect(dbRes.status).toBe(201);
    const db = dbRes.json as CreatedDatabaseDto;
    const defBulk = await api(u, 'POST', bp(defWs, db.dataSourceId), ALICE, {
      items: [{ values: { Name: 'One' } }, { values: { Name: 'Two' } }],
    });
    expect(defBulk.status).toBe(201);
    expect(rowsOf(defBulk.json).map((r) => r.values['Name'])).toEqual(['One', 'Two']);
    await errOf(api(u, 'GET', bp(defWs, db.dataSourceId), ALICE), 405, 'method_not_allowed');
  });

  it('rejects all-or-nothing invalid batches with 400 invalid_body and zero row/page changes', async () => {
    const { ws, store, dbA, u } = await seed();
    const ds = dbA.dataSourceId;
    for (const name of ['Keep 1', 'Keep 2']) {
      const seeded = await api(u, 'POST', rp(ws, ds), ALICE, { values: { Name: name, Score: 1 } });
      expect(seeded.status).toBe(201);
    }
    const beforeList = rowsOf((await api(u, 'GET', rp(ws, ds), ALICE)).json);
    expect(beforeList).toHaveLength(2);
    const beforeRows = store.snapshot().rows.length;
    const beforePages = store.snapshot().pages.length;

    const valid3 = [
      { values: { Name: 'v1', Score: 1 } },
      { values: { Name: 'v2', Score: 2 } },
      { values: { Name: 'v3', Score: 3 } },
    ];
    const badBodies: unknown[] = [
      { items: [] },
      { items: Array.from({ length: 51 }, (_, i) => ({ values: { Name: 'N' + i, Score: i } })) },
      {
        items: [valid3[0], valid3[1], { values: { Name: 'broken', Score: 'abc' } }],
      },
      { items: [{ values: { Name: 'ok' }, extra: true }] },
      { items: [{ values: { Name: 'ok' } }], foo: 1 },
      {},
      { items: 'not-array' },
      { items: null },
      { items: [null] },
      { items: [{}] },
      { items: [{ values: null }] },
      { items: [{ values: [] }] },
      { items: [valid3[0], valid3[1], { values: { Name: 'ok', UnknownProp: 1 } }] },
      { items: [{ values: { Name: '' } }] },
      { items: [{ values: { Tags: ['dup', 'dup'] } }] },
      { items: [{ values: { Tags: 'not-array' } }] },
    ];
    for (const body of badBodies) {
      await errOf(api(u, 'POST', bp(ws, ds), ALICE, body), 400, 'invalid_body');
      const afterList = await api(u, 'GET', rp(ws, ds), ALICE);
      expect(afterList.status).toBe(200);
      expect(rowsOf(afterList.json)).toEqual(beforeList);
      expect(store.snapshot().rows).toHaveLength(beforeRows);
      expect(store.snapshot().pages).toHaveLength(beforePages);
    }
  });

  it('enforces membership, DS scoping, UUID params, auth, methods, and JSON body rules', async () => {
    const { ws, otherWs, store, dbA, dbOtherWs, u } = await seed();
    const ds = dbA.dataSourceId;
    const validBody = { items: [{ values: { Name: 'Nope', Score: 1 } }] };

    await errOf(api(u, 'POST', bp(ws, ds), BOB, validBody), 404, 'workspace_not_found');
    await errOf(api(u, 'POST', bp(ws, uuid()), BOB, validBody), 404, 'workspace_not_found');

    await errOf(api(u, 'POST', bp(ws, uuid()), ALICE, validBody), 404, 'data_source_not_found');
    await errOf(
      api(u, 'POST', bp(ws, dbOtherWs.dataSourceId), ALICE, validBody),
      404,
      'data_source_not_found',
    );
    expect((await store.listRows(ALICE_ID, otherWs, dbOtherWs.dataSourceId, {})).rows).toEqual([]);

    await errOf(
      api(u, 'POST', bp(ws, 'not-a-uuid'), ALICE, validBody),
      400,
      'invalid_data_source_id',
    );
    await errOf(
      api(u, 'POST', bp('not-a-uuid', ds), ALICE, validBody),
      400,
      'invalid_workspace_id',
    );

    const unauth = await errOf(
      api(u, 'POST', bp(ws, ds), undefined, validBody),
      401,
      'invalid_token',
    );
    expect(unauth.headers.get('www-authenticate')).toBe('Bearer');

    for (const m of ['GET', 'PUT', 'PATCH', 'DELETE']) {
      const r = await api(
        u,
        m,
        bp(ws, ds),
        ALICE,
        m === 'GET' || m === 'DELETE' ? undefined : validBody,
      );
      expect(r.status).toBe(405);
      expect(r.headers.get('allow')).toBe('POST');
      expect(codeOf(r.json)).toBe('method_not_allowed');
    }

    const badJson = await fetch(u + bp(ws, ds), {
      method: 'POST',
      headers: { authorization: ALICE, 'content-type': 'application/json' },
      body: '{not-json',
    });
    expect(badJson.status).toBe(400);
    expect(codeOf(await badJson.json())).toBe('invalid_json');
    const arrJson = await api(u, 'POST', bp(ws, ds), ALICE, [validBody]);
    expect(arrJson.status).toBe(400);

    expect(store.snapshot().rows).toHaveLength(0);
    expect(store.snapshot().pages).toHaveLength(0);
    const otherList = await store.listRows(ALICE_ID, otherWs, dbOtherWs.dataSourceId, {});
    expect(otherList.rows).toEqual([]);

    const single = await api(u, 'POST', rp(ws, ds), ALICE, {
      values: { Name: 'Single', Score: 5 },
    });
    expect(single.status).toBe(201);
    const rowId = (single.json as DatabaseRowDto).id;
    expect(
      (await api(u, 'PATCH', `${rp(ws, ds)}/${rowId}`, ALICE, { values: { Score: 6 } })).status,
    ).toBe(200);
    expect(
      (await api(u, 'GET', `${rp(ws, ds)}?filterProp=Score&op=gt&value=5`, ALICE)).status,
    ).toBe(200);
    const del = await api(u, 'DELETE', `${rp(ws, ds)}/${rowId}`, ALICE);
    expect(del.status).toBe(204);
    expect(del.text).toBe('');
    expect(store.snapshot().rows).toHaveLength(0);
  });

  it('guards missing optional bulkAddRows and keeps in-memory state safe on direct calls', async () => {
    const { ws, store, dbA } = await seed();
    const minimal: DatabaseRowsStore = {
      createDatabase: (userId, w, body) => store.createDatabase(userId, w, body),
      addRow: (userId, w, d, values) => store.addRow(userId, w, d, values),
      listRows: (userId, w, d, query) => store.listRows(userId, w, d, query),
    };
    const u2 = await start({ databaseRowsStore: minimal });
    await errOf(
      api(u2, 'POST', bp(ws, dbA.dataSourceId), ALICE, { items: [{ values: { Name: 'x' } }] }),
      404,
      'data_source_not_found',
    );

    const inputValues = { Name: 'Clone me', Score: 7 };
    const created = await store.bulkAddRows!(ALICE_ID, ws, dbA.dataSourceId, {
      items: [{ values: inputValues }],
    });
    inputValues.Name = 'Caller mutated';
    (created[0]?.values as Record<string, unknown>)['Name'] = 'Dto mutated';
    const stored = await store.listRows(ALICE_ID, ws, dbA.dataSourceId, {});
    expect(stored.rows[0]?.values['Name']).toBe('Clone me');

    await expect(
      store.bulkAddRows!('stranger', ws, dbA.dataSourceId, { items: [{ values: {} }] }),
    ).rejects.toMatchObject({ code: 'workspace_not_found' });
    await expect(
      store.bulkAddRows!(ALICE_ID, 'bad', dbA.dataSourceId, { items: [{ values: {} }] }),
    ).rejects.toMatchObject({ code: 'invalid_workspace_id' });
    await expect(
      store.bulkAddRows!(ALICE_ID, ws, 'bad', { items: [{ values: {} }] }),
    ).rejects.toMatchObject({ code: 'invalid_data_source_id' });
    expect(store.snapshot().rows).toHaveLength(1);
  });
});

type RawRow = Record<string, unknown>;

function fakeBulkPgPool(opts: { member?: boolean; failInsertAt?: number } = {}) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const releases: boolean[] = [];
  const pageIds: string[] = [];
  let connects = 0;
  let rowInserts = 0;
  const client = {
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: RawRow[] }> => {
      queries.push({ sql, params });
      if (sql === MEMBERSHIP_SQL) return { rows: (opts.member ?? true) ? [{ ok: 1 }] : [] };
      if (sql === DATA_SOURCE_ID_SQL) return { rows: [{ id: params[1] }] };
      if (sql === DATA_SOURCE_PROPERTIES_SQL) {
        return {
          rows: [
            { name: 'Name', type: 'title' },
            { name: 'Score', type: 'number' },
            { name: 'Stage', type: 'select' },
          ],
        };
      }
      if (sql === INSERT_ROW_PAGE_SQL) {
        const id = uuid();
        pageIds.push(id);
        return { rows: [{ id }] };
      }
      if (sql === INSERT_DATABASE_ROW_SQL) {
        rowInserts += 1;
        if (opts.failInsertAt === rowInserts) throw new Error('simulated row insert failure');
        return {
          rows: [
            {
              id: uuid(),
              page_id: params[2],
              values: JSON.parse(String(params[3])) as unknown,
            },
          ],
        };
      }
      return { rows: [] };
    },
    release: (destroy?: boolean) => {
      releases.push(Boolean(destroy));
    },
  };
  return {
    pool: {
      connect: async () => {
        connects += 1;
        return client;
      },
    } as unknown as Pool,
    queries,
    releases,
    pageIds,
    connectCount: () => connects,
  };
}

describe('postgres bulkAddRows store transactions (fake pool, no DB)', () => {
  it('validates all items before any INSERT and commits in input order in one transaction', async () => {
    const ws = uuid();
    const ds = uuid();
    const f = fakeBulkPgPool();
    const store = createPostgresDatabaseRowsStore({ pool: f.pool });
    const items = [
      { values: { Name: 'A', Score: 10 } },
      { values: { Name: 'B', Score: 20 } },
      { values: { Score: 30 } },
    ];
    const created = await store.bulkAddRows!(ALICE_ID, ws.toUpperCase(), ds.toUpperCase(), {
      items,
    });
    expect(created).toHaveLength(3);
    for (let i = 0; i < items.length; i += 1) {
      expect(created[i]?.values).toEqual(items[i]?.values);
    }
    expect(f.connectCount()).toBe(1);
    expect(f.releases).toEqual([false]);
    const sqls = f.queries.map((q) => q.sql);
    expect(sqls[sqls.length - 1]).toBe('COMMIT');
    expect(sqls).not.toContain('ROLLBACK');
    const pageQueries = f.queries.filter((q) => q.sql === INSERT_ROW_PAGE_SQL);
    const rowQueries = f.queries.filter((q) => q.sql === INSERT_DATABASE_ROW_SQL);
    expect(pageQueries).toHaveLength(3);
    expect(rowQueries).toHaveLength(3);
    expect(pageQueries.map((q) => q.params)).toEqual([
      [ws, 'A'],
      [ws, 'B'],
      [ws, ''],
    ]);
    for (let i = 0; i < rowQueries.length; i += 1) {
      expect(rowQueries[i]?.params[0]).toBe(ws);
      expect(rowQueries[i]?.params[1]).toBe(ds);
      expect(rowQueries[i]?.params[2]).toBe(f.pageIds[i]);
      expect(JSON.parse(String(rowQueries[i]?.params[3]))).toEqual(items[i]?.values);
    }
    expect(sqls.indexOf(MEMBERSHIP_SQL)).toBeLessThan(sqls.indexOf(DATA_SOURCE_ID_SQL));
    expect(sqls.indexOf(DATA_SOURCE_ID_SQL)).toBeLessThan(sqls.indexOf(INSERT_ROW_PAGE_SQL));
    const insertSqls = sqls.filter(
      (s) => s === INSERT_ROW_PAGE_SQL || s === INSERT_DATABASE_ROW_SQL,
    );
    expect(insertSqls).toEqual([
      INSERT_ROW_PAGE_SQL,
      INSERT_DATABASE_ROW_SQL,
      INSERT_ROW_PAGE_SQL,
      INSERT_DATABASE_ROW_SQL,
      INSERT_ROW_PAGE_SQL,
      INSERT_DATABASE_ROW_SQL,
    ]);
  });

  it('runs zero INSERT statements when body or any item fails validation, then rolls back', async () => {
    const ws = uuid();
    const ds = uuid();
    const badBodies: unknown[] = [
      { items: [] },
      { items: [{ values: { Name: 'ok', Score: 1 } }], extra: 1 },
      { items: [{ values: { Name: 'ok' }, extra: 1 }] },
      {
        items: [
          { values: { Name: 'ok', Score: 1 } },
          { values: { Name: 'ok2' } },
          { values: { Name: 'bad', Score: 'abc' } },
        ],
      },
      {},
    ];
    for (const body of badBodies) {
      const f = fakeBulkPgPool();
      const store = createPostgresDatabaseRowsStore({ pool: f.pool });
      await expect(store.bulkAddRows!(ALICE_ID, ws, ds, body)).rejects.toMatchObject({
        code: 'invalid_body',
      });
      expect(f.queries.some((q) => q.sql === INSERT_ROW_PAGE_SQL)).toBe(false);
      expect(f.queries.some((q) => q.sql === INSERT_DATABASE_ROW_SQL)).toBe(false);
      expect(f.queries.at(-1)?.sql).toBe('ROLLBACK');
      expect(f.releases).toEqual([false]);
    }

    const nonMem = fakeBulkPgPool({ member: false });
    const s2 = createPostgresDatabaseRowsStore({ pool: nonMem.pool });
    await expect(
      s2.bulkAddRows!(ALICE_ID, ws, ds, { items: [{ values: { Name: 'x' } }] }),
    ).rejects.toMatchObject({ code: 'workspace_not_found' });
    expect(nonMem.queries.some((q) => q.sql === INSERT_ROW_PAGE_SQL)).toBe(false);
    expect(nonMem.queries.at(-1)?.sql).toBe('ROLLBACK');

    const badDs = fakeBulkPgPool();
    const s3 = createPostgresDatabaseRowsStore({ pool: badDs.pool });
    await expect(
      s3.bulkAddRows!(ALICE_ID, ws, 'not-a-uuid', { items: [{ values: { Name: 'x' } }] }),
    ).rejects.toMatchObject({ code: 'invalid_data_source_id' });
    expect(badDs.connectCount()).toBe(0);
  });

  it('rolls back the single transaction when an INSERT fails mid-batch', async () => {
    const ws = uuid();
    const ds = uuid();
    const f = fakeBulkPgPool({ failInsertAt: 2 });
    const store = createPostgresDatabaseRowsStore({ pool: f.pool });
    await expect(
      store.bulkAddRows!(ALICE_ID, ws, ds, {
        items: [
          { values: { Name: 'first', Score: 1 } },
          { values: { Name: 'second', Score: 2 } },
          { values: { Name: 'third', Score: 3 } },
        ],
      }),
    ).rejects.toThrow('simulated row insert failure');
    const sqls = f.queries.map((q) => q.sql);
    expect(sqls).not.toContain('COMMIT');
    expect(sqls[sqls.length - 1]).toBe('ROLLBACK');
    expect(f.queries.filter((q) => q.sql === INSERT_DATABASE_ROW_SQL)).toHaveLength(2);
    expect(f.releases).toEqual([false]);
  });
});
