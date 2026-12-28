import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import type { CreatedDatabaseDto, DatabaseRowsStore, DatabaseRowDto } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  createPostgresDatabaseRowsStore,
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  SELECT_ROW_FOR_UPDATE_SQL,
  SELECT_ROW_PAGE_FOR_UPDATE_SQL,
  SYNC_ROW_PAGE_TITLE_SQL,
  UPDATE_ROW_VALUES_SQL,
} from '../src/postgres-database-rows-store';
import {
  CHILD_PAGE_SQL,
  DELETE_PAGE_SQL,
  LOCK_WORKSPACE_SQL,
  MEMBERSHIP_SQL,
} from '../src/postgres-store';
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

const rp = (ws: string, ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}/rows`;
const rpOne = (ws: string, ds: string, r: string) => `${rp(ws, ds)}/${r}`;
const codeOf = (j: unknown) => (j as { error?: { code?: string } })?.error?.code ?? '';
const rowsOf = (j: unknown) => (j as { rows: DatabaseRowDto[] }).rows;

async function errOf(pr: Promise<Res>, status: number, code: string): Promise<Res> {
  const r = await pr;
  expect(r.status).toBe(status);
  expect(codeOf(r.json)).toBe(code);
  return r;
}

async function seedRowsStore(memberIds: readonly string[] = [ALICE_ID]) {
  const ws = uuid();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: ws, memberIds: [...memberIds] }],
  });
  const userId = ALICE_ID;
  const dbA = await store.createDatabase(userId, ws, { title: 'DB A', properties: PROPS });
  const dbB = await store.createDatabase(userId, ws, { title: 'DB B', properties: PROPS });
  return { ws, store, dbA, dbB };
}

async function addRow(
  u: string,
  ws: string,
  ds: string,
  values: Record<string, unknown>,
): Promise<DatabaseRowDto> {
  const r = await api(u, 'POST', rp(ws, ds), ALICE, { values });
  expect(r.status).toBe(201);
  return r.json as DatabaseRowDto;
}

describe('database row update and delete HTTP (in-memory)', () => {
  it('merges partial PATCH values, syncs companion page title on Name patch, and preserves fields', async () => {
    const { ws, store, dbA } = await seedRowsStore();
    const ds = dbA.dataSourceId;
    const u = await start({ databaseRowsStore: store });
    const row = await addRow(u, ws, ds, { Name: 'First', Score: 10, Stage: 'Todo' });

    const p1 = await api(u, 'PATCH', rpOne(ws, ds, row.id), ALICE, { values: { Score: 25 } });
    expect(p1.status).toBe(200);
    expect(p1.headers.get('cache-control')).toBe('no-store');
    const dto1 = p1.json as DatabaseRowDto;
    expect(Object.keys(dto1).sort()).toEqual(['id', 'pageId', 'values']);
    expect(dto1).toEqual({
      id: row.id,
      pageId: row.pageId,
      values: { Name: 'First', Score: 25, Stage: 'Todo' },
    });
    const pageAfterNonTitle = store.snapshot().pages.find((p) => p.id === row.pageId);
    expect(pageAfterNonTitle?.title).toBe('First');

    const p2 = await api(u, 'PATCH', rpOne(ws, ds, row.id), ALICE, { values: { Name: 'Renamed' } });
    expect(p2.status).toBe(200);
    expect((p2.json as DatabaseRowDto).values).toEqual({
      Name: 'Renamed',
      Score: 25,
      Stage: 'Todo',
    });
    const pageAfterRename = store.snapshot().pages.find((p) => p.id === row.pageId);
    expect(pageAfterRename?.title).toBe('Renamed');

    const p3 = await api(u, 'PATCH', rpOne(ws, ds, row.id.toUpperCase()), ALICE, {
      values: { Stage: 'Doing' },
    });
    expect(p3.status).toBe(200);
    expect((p3.json as DatabaseRowDto).values).toEqual({
      Name: 'Renamed',
      Score: 25,
      Stage: 'Doing',
    });

    const list = await store.listRows(ALICE_ID, ws, ds, {});
    expect(list.rows).toHaveLength(1);
    expect(list.rows[0]?.values).toEqual({ Name: 'Renamed', Score: 25, Stage: 'Doing' });
  });

  it('rejects invalid PATCH bodies with 400 invalid_body and leaves values unchanged', async () => {
    const { ws, store, dbA } = await seedRowsStore();
    const ds = dbA.dataSourceId;
    const u = await start({ databaseRowsStore: store });
    const row = await addRow(u, ws, ds, { Name: 'First', Score: 10, Stage: 'Todo' });
    const path = rpOne(ws, ds, row.id);
    const badBodies: unknown[] = [
      { values: { Score: 'abc' } },
      { values: { UnknownProp: 1 } },
      { values: {} },
      { wrong: 1 },
      { values: { Score: 5 }, extra: true },
      {},
      { values: null },
      { values: [] },
      { values: 'not-object' },
      { values: { Name: '' } },
      { values: { Name: 42 } },
    ];
    for (const body of badBodies) {
      await errOf(api(u, 'PATCH', path, ALICE, body), 400, 'invalid_body');
      const listed = await api(u, 'GET', rp(ws, ds), ALICE);
      expect(listed.status).toBe(200);
      expect(rowsOf(listed.json)).toHaveLength(1);
      expect(rowsOf(listed.json)[0]?.values).toEqual({
        Name: 'First',
        Score: 10,
        Stage: 'Todo',
      });
      expect(store.snapshot().pages.find((p) => p.id === row.pageId)?.title).toBe('First');
    }
    const badJson = await fetch(u + path, {
      method: 'PATCH',
      headers: { authorization: ALICE, 'content-type': 'application/json' },
      body: '{bad json',
    });
    expect(badJson.status).toBe(400);
    expect(codeOf(await badJson.json())).toBe('invalid_json');
  });

  it('deletes row and companion page atomically, returns 204 empty body without reading body', async () => {
    const { ws, store, dbA } = await seedRowsStore();
    const ds = dbA.dataSourceId;
    const u = await start({ databaseRowsStore: store });
    const row = await addRow(u, ws, ds, { Name: 'First', Score: 10, Stage: 'Todo' });
    const other = await addRow(u, ws, ds, { Name: 'Second', Score: 20, Stage: 'Todo' });
    const path = rpOne(ws, ds, row.id);

    const del = await api(u, 'DELETE', path, ALICE);
    expect(del.status).toBe(204);
    expect(del.text).toBe('');
    expect(del.headers.get('cache-control')).toBe('no-store');

    const listed = await api(u, 'GET', rp(ws, ds), ALICE);
    expect(rowsOf(listed.json).map((r) => r.id)).toEqual([other.id]);
    const snap = store.snapshot();
    expect(snap.rows.some((r) => r.id === row.id)).toBe(false);
    expect(snap.pages.some((p) => p.id === row.pageId)).toBe(false);
    expect(snap.pages.some((p) => p.id === other.pageId)).toBe(true);

    await errOf(api(u, 'DELETE', path, ALICE), 404, 'row_not_found');
    await errOf(api(u, 'PATCH', path, ALICE, { values: { Score: 1 } }), 404, 'row_not_found');

    const otherDel = await fetch(u + rpOne(ws, ds, other.id), {
      method: 'DELETE',
      headers: { authorization: ALICE, 'content-type': 'application/json' },
      body: 'this is not valid JSON and must never be read',
    });
    expect(otherDel.status).toBe(204);
    expect(await otherDel.text()).toBe('');
    expect((await api(u, 'GET', rp(ws, ds), ALICE)).json).toEqual({ rows: [] });
  });

  it('scopes rows to data source and workspace and returns non-disclosing 404 row_not_found', async () => {
    const { ws, store, dbA, dbB } = await seedRowsStore();
    const otherWs = uuid();
    const storeWithTwo = createInMemoryDatabaseRowsStore({
      workspaces: [
        { id: ws, memberIds: [ALICE_ID] },
        { id: otherWs, memberIds: [ALICE_ID] },
      ],
    });
    const a1 = await storeWithTwo.createDatabase(ALICE_ID, ws, { title: 'A1', properties: PROPS });
    const b1 = await storeWithTwo.createDatabase(ALICE_ID, ws, { title: 'B1', properties: PROPS });
    const other = await storeWithTwo.createDatabase(ALICE_ID, otherWs, {
      title: 'Other',
      properties: PROPS,
    });
    expect(dbA.dataSourceId).not.toBe(dbB.dataSourceId);
    const u = await start({ databaseRowsStore: storeWithTwo });
    const rowA = await addRow(u, ws, a1.dataSourceId, { Name: 'FromA', Score: 10, Stage: 'Todo' });

    await errOf(
      api(u, 'PATCH', rpOne(ws, b1.dataSourceId, rowA.id), ALICE, { values: { Score: 99 } }),
      404,
      'row_not_found',
    );
    await errOf(api(u, 'DELETE', rpOne(ws, b1.dataSourceId, rowA.id), ALICE), 404, 'row_not_found');
    await errOf(
      api(u, 'PATCH', rpOne(otherWs, other.dataSourceId, rowA.id), ALICE, {
        values: { Score: 99 },
      }),
      404,
      'row_not_found',
    );
    await errOf(
      api(u, 'DELETE', rpOne(otherWs, other.dataSourceId, rowA.id), ALICE),
      404,
      'row_not_found',
    );

    const stillA = await storeWithTwo.listRows(ALICE_ID, ws, a1.dataSourceId, {});
    expect(stillA.rows).toEqual([rowA]);
    const dsBRows = await api(u, 'GET', rp(ws, b1.dataSourceId), ALICE);
    expect(rowsOf(dsBRows.json)).toEqual([]);
  });

  it('enforces path UUID validation, non-member 404 parity, 401 auth, and 405 Allow header', async () => {
    const { ws, store, dbA } = await seedRowsStore();
    const ds = dbA.dataSourceId;
    const u = await start({ databaseRowsStore: store });
    const row = await addRow(u, ws, ds, { Name: 'First', Score: 10, Stage: 'Todo' });
    const item = rpOne(ws, ds, row.id);

    await errOf(
      api(u, 'PATCH', rpOne(ws, ds, 'not-uuid'), ALICE, { values: { Score: 1 } }),
      400,
      'invalid_body',
    );
    await errOf(api(u, 'DELETE', rpOne(ws, ds, 'not-uuid'), ALICE), 400, 'invalid_body');
    await errOf(
      api(u, 'PATCH', rpOne('bad-ws', ds, row.id), ALICE, { values: { Score: 1 } }),
      400,
      'invalid_workspace_id',
    );
    await errOf(
      api(u, 'DELETE', rpOne(ws, 'bad-ds', row.id), ALICE),
      400,
      'invalid_data_source_id',
    );
    await errOf(
      api(u, 'DELETE', rpOne(ws, 'bad-ds', row.id), ALICE),
      400,
      'invalid_data_source_id',
    );

    const nonMemGetStatus = (await api(u, 'GET', rp(ws, ds), BOB)).status;
    const nonMemAddStatus = (await api(u, 'POST', rp(ws, ds), BOB, { values: { Name: 'x' } }))
      .status;
    expect(nonMemGetStatus).toBe(404);
    expect(nonMemAddStatus).toBe(nonMemGetStatus);
    await errOf(
      api(u, 'PATCH', item, BOB, { values: { Score: 5 } }),
      nonMemAddStatus,
      'workspace_not_found',
    );
    await errOf(api(u, 'DELETE', item, BOB), nonMemGetStatus, 'workspace_not_found');

    const unPatch = await errOf(
      api(u, 'PATCH', item, undefined, { values: { Score: 5 } }),
      401,
      'invalid_token',
    );
    expect(unPatch.headers.get('www-authenticate')).toBe('Bearer');
    const unDel = await errOf(api(u, 'DELETE', item, undefined), 401, 'invalid_token');
    expect(unDel.headers.get('www-authenticate')).toBe('Bearer');

    for (const m of ['GET', 'POST', 'PUT']) {
      const r = await api(u, m, item, ALICE, m === 'GET' ? undefined : { values: { Score: 1 } });
      expect(r.status).toBe(405);
      expect(r.headers.get('allow')).toBe('PATCH, DELETE');
    }
    for (const m of ['PATCH', 'DELETE']) {
      const r = await api(
        u,
        m,
        rp(ws, ds),
        ALICE,
        m === 'PATCH' ? { values: { Score: 1 } } : undefined,
      );
      expect(r.status).toBe(405);
      expect(r.headers.get('allow')).toBe('GET, POST');
    }

    const after = await store.listRows(ALICE_ID, ws, ds, {});
    expect(after.rows).toEqual([row]);
  });

  it('works with default server in-memory store wiring over POSTed workspaces', async () => {
    const u = await start();
    const wsRes = await api(u, 'POST', '/v1/workspaces', ALICE, {
      name: 'Default WS',
      slug: 'default-' + uuid().slice(0, 8),
    });
    expect(wsRes.status).toBe(201);
    const ws = (wsRes.json as { id: string }).id;
    const dbRes = await api(u, 'POST', `/v1/workspaces/${ws}/databases`, ALICE, {
      title: 'DB',
      properties: PROPS,
    } satisfies { title: string; properties: typeof PROPS });
    expect(dbRes.status).toBe(201);
    const db = dbRes.json as CreatedDatabaseDto;
    const row = await addRow(u, ws, db.dataSourceId, { Name: 'First', Score: 10, Stage: 'Todo' });
    const p = await api(u, 'PATCH', rpOne(ws, db.dataSourceId, row.id), ALICE, {
      values: { Score: 42 },
    });
    expect(p.status).toBe(200);
    expect((p.json as DatabaseRowDto).values).toEqual({
      Name: 'First',
      Score: 42,
      Stage: 'Todo',
    });
    const d = await api(u, 'DELETE', rpOne(ws, db.dataSourceId, row.id), ALICE);
    expect(d.status).toBe(204);
    expect(d.text).toBe('');
  });

  it('maps page_has_children from deleteRow to 409 without deleting the row', async () => {
    const base = await seedRowsStore();
    const uSeed = await start({
      databaseRowsStore: base.store,
    });
    const row = await addRow(uSeed, base.ws, base.dbA.dataSourceId, {
      Name: 'Parent row',
      Score: 1,
      Stage: 'Todo',
    });
    const nonLeafStore: DatabaseRowsStore = {
      createDatabase: (userId, ws, body) => base.store.createDatabase(userId, ws, body),
      addRow: (userId, ws, ds, values) => base.store.addRow(userId, ws, ds, values),
      listRows: (userId, ws, ds, query) => base.store.listRows(userId, ws, ds, query),
      updateRow: (userId, ws, ds, rowId, body) =>
        base.store.updateRow!(userId, ws, ds, rowId, body),
      deleteRow: async () => {
        throw new NotNoteError('page_has_children', 'Page has child pages');
      },
    };
    const u2 = await start({ databaseRowsStore: nonLeafStore });
    const r = await errOf(
      api(u2, 'DELETE', rpOne(base.ws, base.dbA.dataSourceId, row.id), ALICE),
      409,
      'page_has_children',
    );
    expect(r.text).not.toContain('23503');
    const listed = await base.store.listRows(ALICE_ID, base.ws, base.dbA.dataSourceId, {});
    expect(listed.rows.map((x) => x.id)).toEqual([row.id]);
  });

  it('guards missing optional updateRow/deleteRow methods as 404 row_not_found', async () => {
    const base = await seedRowsStore();
    const row = await base.store.addRow(ALICE_ID, base.ws, base.dbA.dataSourceId, {
      Name: 'First',
      Score: 10,
      Stage: 'Todo',
    });
    const minimal: DatabaseRowsStore = {
      createDatabase: (userId, ws, body) => base.store.createDatabase(userId, ws, body),
      addRow: (userId, ws, ds, values) => base.store.addRow(userId, ws, ds, values),
      listRows: (userId, ws, ds, query) => base.store.listRows(userId, ws, ds, query),
    };
    const u = await start({ databaseRowsStore: minimal });
    await errOf(
      api(u, 'PATCH', rpOne(base.ws, base.dbA.dataSourceId, row.id), ALICE, {
        values: { Score: 1 },
      }),
      404,
      'row_not_found',
    );
    await errOf(
      api(u, 'DELETE', rpOne(base.ws, base.dbA.dataSourceId, row.id), ALICE),
      404,
      'row_not_found',
    );
  });

  it('supports direct in-memory store updateRow/deleteRow including uppercase IDs and membership', async () => {
    const { ws, store, dbA } = await seedRowsStore();
    const ds = dbA.dataSourceId;
    const row = await store.addRow(ALICE_ID, ws, ds, {
      Name: 'First',
      Score: 10,
      Stage: 'Todo',
    });
    const updated = await store.updateRow!(
      ALICE_ID,
      ws.toUpperCase(),
      ds.toUpperCase(),
      row.id.toUpperCase(),
      {
        values: { Name: 'Direct' },
      },
    );
    expect(updated.values).toEqual({ Name: 'Direct', Score: 10, Stage: 'Todo' });
    expect(updated.id).toBe(row.id);

    await expect(
      store.updateRow!('stranger', ws, ds, row.id, { values: { Score: 1 } }),
    ).rejects.toMatchObject({ code: 'workspace_not_found' });
    await expect(store.deleteRow!('stranger', ws, ds, row.id)).rejects.toMatchObject({
      code: 'workspace_not_found',
    });
    await expect(store.deleteRow!(ALICE_ID, ws, uuid(), row.id)).rejects.toMatchObject({
      code: 'data_source_not_found',
    });
    await expect(store.updateRow!(ALICE_ID, ws, ds, 'bad', {})).rejects.toMatchObject({
      code: 'invalid_body',
    });
    await store.deleteRow!(ALICE_ID, ws, ds, row.id.toUpperCase());
    expect(store.snapshot().rows).toEqual([]);
    expect(store.snapshot().pages).toEqual([]);
  });
});

type RawRow = Record<string, unknown>;

function fakePgPool(
  opts: {
    member?: boolean;
    lockRows?: RawRow[];
    children?: RawRow[];
  } = {},
) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const releases: boolean[] = [];
  let connects = 0;
  const defaultLock = [
    {
      id: uuid(),
      page_id: uuid(),
      values: { Name: 'First', Score: 10, Stage: 'Todo' },
    },
  ];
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
      if (sql === SELECT_ROW_FOR_UPDATE_SQL || sql === SELECT_ROW_PAGE_FOR_UPDATE_SQL) {
        const rows = opts.lockRows ?? defaultLock;
        return { rows: rows.map((r) => ({ ...r, id: params[2] })) };
      }
      if (sql === UPDATE_ROW_VALUES_SQL) {
        const raw = String(params[3]);
        return {
          rows: [
            {
              id: params[2],
              page_id: defaultLock[0]?.page_id,
              values: JSON.parse(raw) as unknown,
            },
          ],
        };
      }
      if (sql === CHILD_PAGE_SQL) return { rows: opts.children ?? [] };
      if (sql === DELETE_PAGE_SQL || sql === SYNC_ROW_PAGE_TITLE_SQL || sql === LOCK_WORKSPACE_SQL)
        return { rows: [] };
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
    connectCount: () => connects,
    defaultRow: defaultLock[0] as RawRow,
  };
}

describe('postgres database row mutations store transactions (fake pool, no DB)', () => {
  it('locks row FOR UPDATE before merging, binds jsonb, syncs title only on title patch', async () => {
    const ws = uuid();
    const ds = uuid();
    const rid = uuid();
    const f = fakePgPool();
    const store = createPostgresDatabaseRowsStore({ pool: f.pool });

    const dto = await store.updateRow!(ALICE_ID, ws.toUpperCase(), ds, rid, {
      values: { Score: 25 },
    });
    expect(dto.id).toBe(rid);
    expect(dto.values).toEqual({ Name: 'First', Score: 25, Stage: 'Todo' });
    const sqls = f.queries.map((q) => q.sql);
    const idx = (s: string) => sqls.indexOf(s);
    expect(idx(MEMBERSHIP_SQL)).toBeLessThan(idx(DATA_SOURCE_ID_SQL));
    expect(idx(DATA_SOURCE_ID_SQL)).toBeLessThan(idx(SELECT_ROW_FOR_UPDATE_SQL));
    expect(idx(SELECT_ROW_FOR_UPDATE_SQL)).toBeLessThan(idx(UPDATE_ROW_VALUES_SQL));
    expect(sqls[sqls.length - 1]).toBe('COMMIT');
    expect(f.releases).toEqual([false]);
    expect(SELECT_ROW_FOR_UPDATE_SQL).toContain('FOR UPDATE');
    expect(f.queries.find((q) => q.sql === SELECT_ROW_FOR_UPDATE_SQL)?.params).toEqual([
      ws,
      ds,
      rid,
    ]);
    const upd = f.queries.find((q) => q.sql === UPDATE_ROW_VALUES_SQL);
    expect(upd?.params.slice(0, 3)).toEqual([ws, ds, rid]);
    expect(JSON.parse(String(upd?.params[3]))).toEqual({
      Name: 'First',
      Score: 25,
      Stage: 'Todo',
    });
    expect(f.queries.some((q) => q.sql === SYNC_ROW_PAGE_TITLE_SQL)).toBe(false);

    const f2 = fakePgPool();
    const store2 = createPostgresDatabaseRowsStore({ pool: f2.pool });
    const renamed = await store2.updateRow!(ALICE_ID, ws, ds, rid, {
      values: { Name: 'New title' },
    });
    expect(renamed.values['Name']).toBe('New title');
    const sync = f2.queries.find((q) => q.sql === SYNC_ROW_PAGE_TITLE_SQL);
    expect(sync?.params).toEqual([ws, f2.defaultRow['page_id'], 'New title']);
    expect(f2.queries.at(-1)?.sql).toBe('COMMIT');
  });

  it('rolls back without UPDATE on missing row, non-member, invalid patch, or bad UUID', async () => {
    const ws = uuid();
    const ds = uuid();
    const rid = uuid();

    const missing = fakePgPool({ lockRows: [] });
    await expect(
      createPostgresDatabaseRowsStore({ pool: missing.pool }).updateRow!(ALICE_ID, ws, ds, rid, {
        values: { Score: 5 },
      }),
    ).rejects.toMatchObject({ code: 'row_not_found' });
    expect(missing.queries.some((q) => q.sql === UPDATE_ROW_VALUES_SQL)).toBe(false);
    expect(missing.queries.at(-1)?.sql).toBe('ROLLBACK');
    expect(missing.releases).toEqual([false]);

    const nonMem = fakePgPool({ member: false });
    await expect(
      createPostgresDatabaseRowsStore({ pool: nonMem.pool }).updateRow!(ALICE_ID, ws, ds, rid, {
        values: { Score: 5 },
      }),
    ).rejects.toMatchObject({ code: 'workspace_not_found' });
    expect(nonMem.queries.some((q) => q.sql === SELECT_ROW_FOR_UPDATE_SQL)).toBe(false);
    expect(nonMem.queries.at(-1)?.sql).toBe('ROLLBACK');

    for (const body of [{ values: { Score: 'bad' } }, { wrong: 1 }, { values: {} }]) {
      const bad = fakePgPool();
      await expect(
        createPostgresDatabaseRowsStore({ pool: bad.pool }).updateRow!(ALICE_ID, ws, ds, rid, body),
      ).rejects.toMatchObject({ code: 'invalid_body' });
      expect(bad.queries.some((q) => q.sql === UPDATE_ROW_VALUES_SQL)).toBe(false);
      expect(bad.queries.some((q) => q.sql === SYNC_ROW_PAGE_TITLE_SQL)).toBe(false);
      expect(bad.queries.at(-1)?.sql).toBe('ROLLBACK');
    }

    const badId = fakePgPool();
    await expect(
      createPostgresDatabaseRowsStore({ pool: badId.pool }).updateRow!(ALICE_ID, ws, ds, 'bad', {}),
    ).rejects.toMatchObject({ code: 'invalid_body' });
    expect(badId.connectCount()).toBe(0);
  });

  it('deleteRow locks workspace before row lock, checks children before delete, maps row_not_found', async () => {
    const ws = uuid();
    const ds = uuid();
    const rid = uuid();
    const pageId = uuid();
    const f = fakePgPool({
      lockRows: [{ id: rid, page_id: pageId }],
    });
    const store = createPostgresDatabaseRowsStore({ pool: f.pool });
    await store.deleteRow!(ALICE_ID, ws.toUpperCase(), ds, rid.toUpperCase());
    const sqls = f.queries.map((q) => q.sql);
    const idx = (s: string) => sqls.indexOf(s);
    expect(idx(MEMBERSHIP_SQL)).toBeLessThan(idx(DATA_SOURCE_ID_SQL));
    expect(idx(DATA_SOURCE_ID_SQL)).toBeLessThan(idx(LOCK_WORKSPACE_SQL));
    expect(idx(LOCK_WORKSPACE_SQL)).toBeLessThan(idx(SELECT_ROW_PAGE_FOR_UPDATE_SQL));
    expect(idx(SELECT_ROW_PAGE_FOR_UPDATE_SQL)).toBeLessThan(idx(CHILD_PAGE_SQL));
    expect(idx(CHILD_PAGE_SQL)).toBeLessThan(idx(DELETE_PAGE_SQL));
    expect(sqls[sqls.length - 1]).toBe('COMMIT');
    expect(SELECT_ROW_PAGE_FOR_UPDATE_SQL).toContain('FOR UPDATE');
    expect(f.queries.find((q) => q.sql === CHILD_PAGE_SQL)?.params).toEqual([ws, pageId]);
    expect(f.queries.find((q) => q.sql === DELETE_PAGE_SQL)?.params).toEqual([ws, pageId]);

    const withChild = fakePgPool({
      lockRows: [{ id: rid, page_id: pageId }],
      children: [{ id: uuid() }],
    });
    await expect(
      createPostgresDatabaseRowsStore({ pool: withChild.pool }).deleteRow!(ALICE_ID, ws, ds, rid),
    ).rejects.toMatchObject({ code: 'page_has_children' });
    expect(withChild.queries.some((q) => q.sql === DELETE_PAGE_SQL)).toBe(false);
    expect(withChild.queries.at(-1)?.sql).toBe('ROLLBACK');
    expect(withChild.releases).toEqual([false]);

    const missingRow = fakePgPool({ lockRows: [] });
    await expect(
      createPostgresDatabaseRowsStore({ pool: missingRow.pool }).deleteRow!(ALICE_ID, ws, ds, rid),
    ).rejects.toMatchObject({ code: 'row_not_found' });
    expect(missingRow.queries.some((q) => q.sql === CHILD_PAGE_SQL)).toBe(false);
    expect(missingRow.queries.some((q) => q.sql === DELETE_PAGE_SQL)).toBe(false);
    expect(missingRow.queries.at(-1)?.sql).toBe('ROLLBACK');
  });
});
