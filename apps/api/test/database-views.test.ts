import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import { validateViewConfigForTypes } from '../src/database-rows';
import type {
  CreatedDatabaseDto,
  DatabaseRowsStore,
  DatabaseViewConfigDto,
  DatabaseViewDto,
} from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  createPostgresDatabaseRowsStore,
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  DELETE_VIEW_SQL,
  INSERT_VIEW_SQL,
  LIST_VIEWS_SQL,
  NEXT_VIEW_POSITION_SQL,
  SELECT_VIEW_SQL,
  UPDATE_VIEW_NAME_CONFLICT_SQL,
  UPDATE_VIEW_NAME_SQL,
  UPDATE_VIEW_SQL,
  VIEW_NAME_CONFLICT_SQL,
} from '../src/postgres-database-rows-store';
import { LOCK_WORKSPACE_SQL, MEMBERSHIP_SQL } from '../src/postgres-store';
import { createApiServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };
type H = Record<string, string>;
const ALICE = 'Bearer stub:alice';
const BOB = 'Bearer stub:bob';
const VIEW_KEYS = ['config', 'dataSourceId', 'id', 'name', 'position'];
const uuid = randomUUID;
/** What the answer of a view without a stored layout adds to its config. */
const TABLE = { layout: { type: 'table' } };
const servers: Server[] = [];
const TYPES: ReadonlyMap<string, string> = new Map([
  ['Name', 'title'],
  ['Notes', 'text'],
  ['Score', 'number'],
  ['Done', 'checkbox'],
  ['Stage', 'select'],
  ['Due', 'date'],
  ['Tags', 'multi_select'],
]);
const PROPS = [
  { name: 'Name', type: 'title' as const },
  { name: 'Notes', type: 'text' as const },
  { name: 'Score', type: 'number' as const },
  { name: 'Done', type: 'checkbox' as const },
];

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

const vp = (ws: string, ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}/views`;
const vpOne = (ws: string, ds: string, v: string) => `${vp(ws, ds)}/${v}`;
const codeOf = (j: unknown) => (j as { error?: { code?: string } })?.error?.code ?? '';
const viewsOf = (j: unknown) => (j as { views: DatabaseViewDto[] }).views;

async function errOf(pr: Promise<Res>, status: number, code: string): Promise<Res> {
  const r = await pr;
  expect(r.status).toBe(status);
  expect(codeOf(r.json)).toBe(code);
  return r;
}

async function makeWs(u: string, tok = ALICE): Promise<string> {
  const r = await api(u, 'POST', '/v1/workspaces', tok, {
    name: 'WS',
    slug: 'ws-' + uuid(),
  });
  expect(r.status).toBe(201);
  return (r.json as { id: string }).id.toLowerCase();
}

async function makeDb(
  u: string,
  ws: string,
  title: string,
  tok = ALICE,
): Promise<CreatedDatabaseDto> {
  const r = await api(u, 'POST', `/v1/workspaces/${ws}/databases`, tok, {
    title,
    properties: PROPS,
  });
  expect(r.status).toBe(201);
  return r.json as CreatedDatabaseDto;
}

function expectConfigInvalid(types: ReadonlyMap<string, string>, input: unknown): void {
  let caught: unknown;
  try {
    validateViewConfigForTypes(types, input);
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(NotNoteError);
  expect((caught as NotNoteError).code).toBe('invalid_body');
}

describe('validateViewConfigForTypes', () => {
  it('defaults omitted filters and sorts and normalizes valid config', () => {
    expect(validateViewConfigForTypes(TYPES, {})).toEqual({ filters: [], sorts: [] });
    const valid = validateViewConfigForTypes(TYPES, {
      filters: [
        { prop: 'Score', op: 'gte', value: '5' },
        { prop: 'Notes', op: 'contains', value: 'abc' },
        { prop: 'Tags', op: 'is_empty' },
        { prop: 'Done', op: 'is_not_empty', value: 'dropped' },
      ],
      sorts: [
        { prop: 'Name', order: 'asc' },
        { prop: 'Score', order: 'desc' },
      ],
    });
    expect(valid).toEqual({
      filters: [
        { prop: 'Score', op: 'gte', value: '5' },
        { prop: 'Notes', op: 'contains', value: 'abc' },
        { prop: 'Tags', op: 'is_empty' },
        { prop: 'Done', op: 'is_not_empty' },
      ],
      sorts: [
        { prop: 'Name', order: 'asc' },
        { prop: 'Score', order: 'desc' },
      ],
    });
    expect(Object.hasOwn(valid.filters[2] ?? {}, 'value')).toBe(false);
    expect(Object.hasOwn(valid.filters[3] ?? {}, 'value')).toBe(false);
    expect(
      validateViewConfigForTypes(TYPES, { filters: [{ prop: 'Done', op: 'eq', value: 'true' }] })
        .sorts,
    ).toEqual([]);
    expect(
      validateViewConfigForTypes(TYPES, { sorts: [{ prop: 'Notes', order: 'asc' }] }).filters,
    ).toEqual([]);
    const f20 = Array.from({ length: 20 }, () => ({ prop: 'Name', op: 'eq', value: 'x' }));
    const s5 = Array.from({ length: 5 }, () => ({ prop: 'Score', order: 'asc' }));
    expect(validateViewConfigForTypes(TYPES, { filters: f20, sorts: s5 })).toEqual({
      filters: f20,
      sorts: s5,
    });
  });

  it('rejects invalid configs uniformly with invalid_body', () => {
    const badFilter = (f: unknown) => ({ filters: [f] });
    const f = (prop: string, op: string, value?: unknown) => ({
      prop,
      op,
      ...(value === undefined ? {} : { value }),
    });
    const badInputs: unknown[] = [
      null,
      [],
      'cfg',
      7,
      { extra: 1 },
      { filters: [], sorts: [], extra: true },
      { filters: {} },
      { filters: 'bad' },
      { filters: null },
      { sorts: {} },
      { sorts: null },
      { filters: Array.from({ length: 21 }, () => f('Name', 'eq', 'x')) },
      { sorts: Array.from({ length: 6 }, () => ({ prop: 'Name', order: 'asc' })) },
      badFilter(null),
      badFilter('x'),
      badFilter(f('Missing', 'eq', 'x')),
      badFilter(f('Score', 'contains', '5')),
      badFilter(f('Stage', 'gt', 'a')),
      badFilter(f('Tags', 'eq', 'a')),
      badFilter(f('Name', 'before', '2026-01-01')),
      badFilter(f('Name', 'eq')),
      badFilter(f('Name', 'eq', undefined)),
      badFilter({ prop: 'Name', op: 'eq', value: null }),
      badFilter(f('Name', 'eq', 5)),
      badFilter(f('Done', 'eq', true)),
      badFilter(f('Score', 'gt', 'abc')),
      badFilter(f('Due', 'eq', '2026-99-99')),
      badFilter({ prop: 'Name', op: 'eq', value: 'x', extra: 1 }),
      { sorts: [{ prop: 'Name', order: 'up' }] },
      { sorts: [{ prop: 'Name', order: 'DESC' }] },
      { sorts: [{ prop: 'Tags', order: 'asc' }] },
      { sorts: [{ prop: 'Missing', order: 'asc' }] },
      { sorts: [{ prop: 'Name', order: 'asc', extra: 1 }] },
      { sorts: [null] },
    ];
    for (const input of badInputs) expectConfigInvalid(TYPES, input);
    const noValueEq = { filters: [{ prop: 'Name', op: 'eq', value: undefined }] };
    expectConfigInvalid(TYPES, noValueEq);
  });

  it('distinguishes omitted filters/sorts from explicitly present undefined values', () => {
    expect(validateViewConfigForTypes(TYPES, {})).toEqual({ filters: [], sorts: [] });
    expect(validateViewConfigForTypes(TYPES, { filters: [] })).toEqual({
      filters: [],
      sorts: [],
    });
    expect(validateViewConfigForTypes(TYPES, { sorts: [] })).toEqual({
      filters: [],
      sorts: [],
    });
    for (const input of [
      { filters: undefined },
      { sorts: undefined },
      { filters: undefined, sorts: [] },
      { filters: [], sorts: undefined },
      { filters: undefined, sorts: undefined },
    ]) {
      expectConfigInvalid(TYPES, input);
    }
  });

  it('rejects NUL and unpaired surrogates in filter values with invalid_body', () => {
    const badValues = [
      'a\u0000b',
      '\u0000',
      '\ud800',
      '\udc00',
      'x\ud800y',
      'x\udc00y',
      '\ud800\ud800',
    ];
    for (const value of badValues) {
      expectConfigInvalid(TYPES, { filters: [{ prop: 'Notes', op: 'contains', value }] });
      expectConfigInvalid(TYPES, { filters: [{ prop: 'Name', op: 'eq', value }] });
      expectConfigInvalid(TYPES, { filters: [{ prop: 'Tags', op: 'is_empty', value }] });
    }
    const okEmoji = 'emoji \u{1F600} rocket \ud83d\ude80';
    expect(
      validateViewConfigForTypes(TYPES, {
        filters: [{ prop: 'Notes', op: 'contains', value: okEmoji }],
      }),
    ).toEqual({ filters: [{ prop: 'Notes', op: 'contains', value: okEmoji }], sorts: [] });
  });
});

describe('database views HTTP CRUD (in-memory)', () => {
  it('supports full CRUD, positions, key shapes, config preservation, and 204 empty delete', async () => {
    const u = await start();
    const ws = await makeWs(u);
    const dbA = await makeDb(u, ws, 'DB A');
    const dbB = await makeDb(u, ws, 'DB B');
    expect(dbA.dataSourceId).not.toBe(dbB.dataSourceId);
    const empty = await api(u, 'GET', vp(ws, dbA.dataSourceId), ALICE);
    expect(empty.status).toBe(200);
    expect(empty.json).toEqual({ views: [] });

    const cfg1: DatabaseViewConfigDto = {
      filters: [
        { prop: 'Notes', op: 'contains', value: 'todo' },
        { prop: 'Done', op: 'eq', value: 'false' },
      ],
      sorts: [{ prop: 'Score', order: 'desc' }],
    };
    const p1 = await api(u, 'POST', vp(ws, dbA.dataSourceId), ALICE, {
      name: '  First view  ',
      config: cfg1,
    });
    expect(p1.status).toBe(201);
    const v1 = p1.json as DatabaseViewDto;
    expect(v1.position).toBe(0);
    expect(v1.name).toBe('First view');
    expect(v1.dataSourceId).toBe(dbA.dataSourceId);
    expect(Object.keys(v1).sort()).toEqual(VIEW_KEYS);
    expect(v1.config).toEqual({ ...cfg1, ...TABLE });

    const p2 = await api(u, 'POST', vp(ws, dbA.dataSourceId), ALICE, { name: 'Second view' });
    expect(p2.status).toBe(201);
    const v2 = p2.json as DatabaseViewDto;
    expect(v2.position).toBe(1);
    expect(v2.config).toEqual({ filters: [], sorts: [], ...TABLE });

    const list = await api(u, 'GET', vp(ws, dbA.dataSourceId), ALICE);
    expect(list.status).toBe(200);
    expect(Object.keys(list.json as object)).toEqual(['views']);
    const listed = viewsOf(list.json);
    expect(listed.length).toBe(2);
    expect(listed.map((v) => v.position)).toEqual([0, 1]);
    expect(listed.map((v) => v.id)).toEqual([v1.id, v2.id]);
    for (const item of listed) expect(Object.keys(item).sort()).toEqual(VIEW_KEYS);

    const u1 = await api(u, 'PUT', vpOne(ws, dbA.dataSourceId, v1.id), ALICE, {
      name: 'Renamed view',
    });
    expect(u1.status).toBe(200);
    const ru1 = u1.json as DatabaseViewDto;
    expect(ru1.name).toBe('Renamed view');
    expect(ru1.config).toEqual({ ...cfg1, ...TABLE });
    expect(ru1.position).toBe(0);

    const cfg2: DatabaseViewConfigDto = {
      filters: [{ prop: 'Score', op: 'gte', value: '10' }],
      sorts: [{ prop: 'Name', order: 'asc' }],
    };
    const u2 = await api(u, 'PUT', vpOne(ws, dbA.dataSourceId, v1.id), ALICE, {
      name: 'Renamed view',
      config: cfg2,
    });
    expect(u2.status).toBe(200);
    expect((u2.json as DatabaseViewDto).config).toEqual({ ...cfg2, ...TABLE });

    await errOf(
      api(u, 'PUT', vpOne(ws, dbA.dataSourceId, v1.id), ALICE, {
        name: 'Still same',
        config: { filters: [{ prop: 'Nope', op: 'eq', value: '1' }] },
      }),
      400,
      'invalid_body',
    );
    const afterBad = await api(u, 'GET', vp(ws, dbA.dataSourceId), ALICE);
    expect(viewsOf(afterBad.json)[0]?.config).toEqual({ ...cfg2, ...TABLE });

    await errOf(
      api(u, 'POST', vp(ws, dbA.dataSourceId), ALICE, { name: '  Renamed view ' }),
      409,
      'view_name_conflict',
    );
    await errOf(
      api(u, 'PUT', vpOne(ws, dbA.dataSourceId, v2.id), ALICE, { name: 'Renamed view' }),
      409,
      'view_name_conflict',
    );
    const selfPut = await api(u, 'PUT', vpOne(ws, dbA.dataSourceId, v1.id), ALICE, {
      name: 'Renamed view',
    });
    expect(selfPut.status).toBe(200);

    const del = await api(u, 'DELETE', vpOne(ws, dbA.dataSourceId, v2.id), ALICE);
    expect(del.status).toBe(204);
    expect(del.text).toBe('');
    const afterDel = await api(u, 'GET', vp(ws, dbA.dataSourceId), ALICE);
    expect(viewsOf(afterDel.json).length).toBe(1);
    await errOf(api(u, 'DELETE', vpOne(ws, dbA.dataSourceId, v2.id), ALICE), 404, 'view_not_found');
  });

  it('rejects NUL and lone-surrogate filter values over HTTP with 400 invalid_body without persisting', async () => {
    const u = await start();
    const ws = await makeWs(u);
    const dbA = await makeDb(u, ws, 'DB unicode');
    const ds = dbA.dataSourceId;
    const cfg: DatabaseViewConfigDto = {
      filters: [{ prop: 'Notes', op: 'contains', value: 'original' }],
      sorts: [],
    };
    const created = await api(u, 'POST', vp(ws, ds), ALICE, { name: 'Keep me', config: cfg });
    expect(created.status).toBe(201);
    const v1 = created.json as DatabaseViewDto;

    const badValues = ['nul\u0000byte', 'high\ud800surrogate', 'low\udc00surrogate'];
    for (const [i, value] of badValues.entries()) {
      await errOf(
        api(u, 'POST', vp(ws, ds), ALICE, {
          name: `Bad ${i}`,
          config: { filters: [{ prop: 'Notes', op: 'contains', value }] },
        }),
        400,
        'invalid_body',
      );
      await errOf(
        api(u, 'PUT', vpOne(ws, ds, v1.id), ALICE, {
          name: 'Hijacked name',
          config: { filters: [{ prop: 'Notes', op: 'contains', value }] },
        }),
        400,
        'invalid_body',
      );
    }
    const listed = await api(u, 'GET', vp(ws, ds), ALICE);
    expect(listed.status).toBe(200);
    const views = viewsOf(listed.json);
    expect(views.length).toBe(1);
    expect(views[0]?.name).toBe('Keep me');
    expect(views[0]?.config).toEqual({ ...cfg, ...TABLE });
  });

  it('enforces per-data-source name scope, cross-data-source/workspace isolation, and non-member 404', async () => {
    const u = await start();
    const wsA = await makeWs(u, ALICE);
    const wsB = await makeWs(u, ALICE);
    const dbA = await makeDb(u, wsA, 'A', ALICE);
    const dbB = await makeDb(u, wsA, 'B', ALICE);
    const dbOther = await makeDb(u, wsB, 'Other', ALICE);
    const pa = vp(wsA, dbA.dataSourceId);
    const pb = vp(wsA, dbB.dataSourceId);
    const created = await api(u, 'POST', pa, ALICE, { name: 'Shared name' });
    expect(created.status).toBe(201);
    const va = created.json as DatabaseViewDto;

    const sameNameB = await api(u, 'POST', pb, ALICE, { name: 'Shared name' });
    expect(sameNameB.status).toBe(201);
    expect((sameNameB.json as DatabaseViewDto).position).toBe(0);
    const listB = await api(u, 'GET', pb, ALICE);
    expect(viewsOf(listB.json).length).toBe(1);
    expect(viewsOf(listB.json)[0]?.dataSourceId).toBe(dbB.dataSourceId);
    const freshDb = await makeDb(u, wsA, 'Fresh', ALICE);
    expect(await api(u, 'GET', vp(wsA, freshDb.dataSourceId), ALICE).then((r) => r.json)).toEqual({
      views: [],
    });

    await errOf(
      api(u, 'PUT', vpOne(wsA, dbB.dataSourceId, va.id), ALICE, { name: 'Hijack' }),
      404,
      'view_not_found',
    );
    await errOf(
      api(u, 'DELETE', vpOne(wsA, dbB.dataSourceId, va.id), ALICE),
      404,
      'view_not_found',
    );

    const po = vp(wsB, dbOther.dataSourceId);
    await errOf(
      api(u, 'PUT', `${po}/${va.id}`, ALICE, { name: 'Cross ws' }),
      404,
      'view_not_found',
    );
    await errOf(api(u, 'DELETE', `${po}/${va.id}`, ALICE), 404, 'view_not_found');

    await errOf(api(u, 'GET', pa, BOB), 404, 'workspace_not_found');
    await errOf(api(u, 'POST', pa, BOB, { name: 'Nope' }), 404, 'workspace_not_found');
    await errOf(api(u, 'PUT', `${pa}/${va.id}`, BOB, { name: 'Nope' }), 404, 'workspace_not_found');
    await errOf(api(u, 'DELETE', `${pa}/${va.id}`, BOB), 404, 'workspace_not_found');

    for (const [m, path, body] of [
      ['GET', pa, undefined],
      ['POST', pa, { name: 'NoAuth' }],
      ['PUT', `${pa}/${va.id}`, { name: 'NoAuth' }],
      ['DELETE', `${pa}/${va.id}`, undefined],
    ] as const) {
      const r = await errOf(api(u, m, path, undefined, body), 401, 'invalid_token');
      expect(r.headers.get('www-authenticate')).toBe('Bearer');
    }

    const listA = viewsOf((await api(u, 'GET', pa, ALICE)).json);
    expect(listA.length).toBe(1);
    expect(listA[0]?.name).toBe('Shared name');
    expect(listA[0]?.config).toEqual(va.config);

    const crossDsParam = await errOf(
      api(u, 'GET', vp(wsB, dbA.dataSourceId), ALICE),
      404,
      'data_source_not_found',
    );
    expect(crossDsParam.text).not.toContain('Shared name');
  });

  it('rejects bad UUID params, bad names, extra body keys, and wrong methods', async () => {
    const u = await start();
    const ws = await makeWs(u);
    const db = await makeDb(u, ws, 'DB');
    const ds = db.dataSourceId;
    const p = vp(ws, ds);
    await errOf(api(u, 'GET', vp('bad-ws', ds), ALICE), 400, 'invalid_workspace_id');
    await errOf(
      api(u, 'POST', vp('bad-ws', ds), ALICE, { name: 'x' }),
      400,
      'invalid_workspace_id',
    );
    await errOf(api(u, 'GET', vp(ws, 'bad-ds'), ALICE), 400, 'invalid_data_source_id');
    await errOf(
      api(u, 'POST', vp(ws, 'bad-ds'), ALICE, { name: 'x' }),
      400,
      'invalid_data_source_id',
    );
    await errOf(
      api(u, 'PUT', vpOne(ws, ds, 'bad-view'), ALICE, { name: 'x' }),
      400,
      'invalid_body',
    );
    await errOf(api(u, 'DELETE', vpOne(ws, ds, 'bad-view'), ALICE), 400, 'invalid_body');

    for (const body of [
      { name: '' },
      { name: '   ' },
      { name: 'x'.repeat(101) },
      { name: 12 },
      { config: {} },
      { name: 'ok', extra: 1 },
      { name: 'ok', config: null },
      { name: 'ok', config: [] },
      { name: 'ok', config: 'x' },
      { name: 'a\0b' },
    ]) {
      await errOf(api(u, 'POST', p, ALICE, body), 400, 'invalid_body');
    }
    expect((await api(u, 'POST', p, ALICE, { name: 'x'.repeat(100) })).status).toBe(201);
    expect((await api(u, 'POST', p, ALICE, { name: '  ' + 'y'.repeat(100) + '  ' })).status).toBe(
      201,
    );

    for (const m of ['PUT', 'PATCH', 'DELETE']) {
      const r = await api(u, m, p, ALICE, m === 'PUT' ? { name: 'x' } : undefined);
      expect(r.status).toBe(405);
      expect(r.headers.get('allow')).toBe('GET, POST');
    }
    for (const m of ['POST']) {
      const r = await api(u, m, `${p}/${uuid()}`, ALICE, m === 'POST' ? { name: 'x' } : undefined);
      expect(r.status).toBe(405);
      expect(r.headers.get('allow')).toBe('GET, PUT, DELETE');
    }
  });

  it('uses workspaces-seeded membership in in-memory store and max+1 positions after delete', async () => {
    const ws = uuid();
    const store = createInMemoryDatabaseRowsStore({
      workspaces: [{ id: ws, memberIds: [resolveStubUserId('alice')] }],
    });
    const u = await start({ databaseRowsStore: store });
    const db = await makeDb(u, ws, 'Seeded', ALICE);
    const ds = db.dataSourceId;
    await errOf(api(u, 'GET', vp(ws, ds), BOB), 404, 'workspace_not_found');
    const a = await store.createView!(resolveStubUserId('alice'), ws, ds, { name: 'A' });
    const b = await store.createView!(resolveStubUserId('alice'), ws, ds, { name: 'B' });
    const c = await store.createView!(resolveStubUserId('alice'), ws, ds, { name: 'C' });
    expect([a.position, b.position, c.position]).toEqual([0, 1, 2]);
    await store.deleteView!(resolveStubUserId('alice'), ws, ds, b.id);
    const d = await store.createView!(resolveStubUserId('alice'), ws, ds, { name: 'D' });
    expect(d.position).toBe(3);
    const list = await store.listViews!(resolveStubUserId('alice'), ws, ds);
    expect(list.map((v) => v.name)).toEqual(['A', 'C', 'D']);
    Object.assign(list[0] ?? {}, { name: 'MUTATED' });
    Object.assign((list[0] as DatabaseViewDto).config, { sorts: [{ prop: 'Name', order: 'asc' }] });
    expect(await store.listViews!(resolveStubUserId('alice'), ws, ds)).toEqual([a, c, d]);
    await expect(store.createView!('stranger', ws, ds, { name: 'E' })).rejects.toMatchObject({
      code: 'workspace_not_found',
    });
  });
});

type RawRow = Record<string, unknown>;

function fakePgPool(
  opts: {
    member?: boolean;
    dup?: boolean;
    selectRows?: RawRow[];
    updateRows?: RawRow[];
  } = {},
) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const releases: boolean[] = [];
  const client = {
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: RawRow[] }> => {
      queries.push({ sql, params });
      if (sql === MEMBERSHIP_SQL) return { rows: (opts.member ?? true) ? [{ ok: 1 }] : [] };
      if (sql === DATA_SOURCE_ID_SQL) return { rows: [{ id: params[1] }] };
      if (sql === DATA_SOURCE_PROPERTIES_SQL)
        return {
          rows: [
            { name: 'Name', type: 'title' },
            { name: 'Score', type: 'number' },
          ],
        };
      if (sql === VIEW_NAME_CONFLICT_SQL || sql === UPDATE_VIEW_NAME_CONFLICT_SQL)
        return { rows: opts.dup ? [{ id: uuid() }] : [] };
      if (sql === NEXT_VIEW_POSITION_SQL) return { rows: [{ position: 4 }] };
      if (sql === SELECT_VIEW_SQL || sql === LIST_VIEWS_SQL) return { rows: opts.selectRows ?? [] };
      if (sql === INSERT_VIEW_SQL) {
        const raw = String(params[3]);
        return {
          rows: [
            {
              id: uuid(),
              data_source_id: params[1],
              name: params[2],
              config: JSON.parse(raw) as unknown,
              config_text: raw,
              position: params[4],
            },
          ],
        };
      }
      if (sql === UPDATE_VIEW_SQL) {
        if (opts.updateRows !== undefined) return { rows: opts.updateRows };
        const raw = String(params[4]);
        return {
          rows: [
            {
              id: params[2],
              data_source_id: params[1],
              name: params[3],
              config: JSON.parse(raw) as unknown,
              config_text: raw,
              position: 2,
            },
          ],
        };
      }
      if (sql === UPDATE_VIEW_NAME_SQL) {
        if (opts.updateRows !== undefined) return { rows: opts.updateRows };
        const stored = opts.selectRows?.[0];
        const raw = stored?.['config_text'];
        return {
          rows: [
            {
              id: params[2],
              data_source_id: params[1],
              name: params[3],
              config: structuredClone(stored?.['config'] ?? { filters: [], sorts: [] }),
              ...(typeof raw === 'string' ? { config_text: raw } : {}),
              position: Number(stored?.['position'] ?? 2),
            },
          ],
        };
      }
      if (sql === DELETE_VIEW_SQL) return { rows: [{ id: params[2] }] };
      return { rows: [] };
    },
    release: (destroy?: boolean) => {
      releases.push(Boolean(destroy));
    },
  };
  return { pool: { connect: async () => client } as unknown as Pool, queries, releases };
}

describe('postgres database views store transactions', () => {
  it('serializes create under workspace lock before name check and binds jsonb config', async () => {
    const ws = uuid();
    const ds = uuid();
    const f = fakePgPool();
    const store = createPostgresDatabaseRowsStore({ pool: f.pool });
    const dto = await store.createView!('u1', ws, ds, {
      name: '  Board  ',
      config: { filters: [{ prop: 'Score', op: 'gte', value: '3' }] },
    });
    expect(typeof dto.id).toBe('string');
    expect(dto).toMatchObject({
      dataSourceId: ds,
      name: 'Board',
      config: { filters: [{ prop: 'Score', op: 'gte', value: '3' }], sorts: [] },
      position: 4,
    });
    const sqls = f.queries.map((q) => q.sql);
    const idx = (s: string) => sqls.indexOf(s);
    expect(idx(MEMBERSHIP_SQL)).toBeLessThan(idx(DATA_SOURCE_ID_SQL));
    expect(idx(DATA_SOURCE_ID_SQL)).toBeLessThan(idx(LOCK_WORKSPACE_SQL));
    expect(idx(LOCK_WORKSPACE_SQL)).toBeLessThan(idx(VIEW_NAME_CONFLICT_SQL));
    expect(idx(VIEW_NAME_CONFLICT_SQL)).toBeLessThan(idx(INSERT_VIEW_SQL));
    expect(sqls[sqls.length - 1]).toBe('COMMIT');
    expect(f.releases).toEqual([false]);
    const ins = f.queries.find((q) => q.sql === INSERT_VIEW_SQL);
    expect(ins?.params[0]).toBe(ws);
    expect(ins?.params[1]).toBe(ds);
    expect(ins?.params[2]).toBe('Board');
    expect(typeof ins?.params[3]).toBe('string');
    expect(ins?.params[4]).toBe(4);

    const dup = fakePgPool({ dup: true });
    const s2 = createPostgresDatabaseRowsStore({ pool: dup.pool });
    await expect(s2.createView!('u1', ws, ds, { name: 'Board' })).rejects.toMatchObject({
      code: 'view_name_conflict',
    });
    expect(dup.queries.some((q) => q.sql === INSERT_VIEW_SQL)).toBe(false);
    expect(dup.queries.at(-1)?.sql).toBe('ROLLBACK');
  });

  it('keeps config on omitted PUT update and never updates missing or cross-DS views', async () => {
    const ws = uuid();
    const ds = uuid();
    const vid = uuid();
    const existingCfg = { filters: [{ prop: 'Name', op: 'eq', value: 'a' }], sorts: [] };
    const f = fakePgPool({
      selectRows: [{ id: vid, data_source_id: ds, name: 'Old', config: existingCfg, position: 2 }],
    });
    const store = createPostgresDatabaseRowsStore({ pool: f.pool });
    const updated = await store.updateView!('u1', ws, ds, vid, { name: 'New name' });
    expect(updated.name).toBe('New name');
    expect(updated.config).toEqual({ ...existingCfg, ...TABLE });
    const upd = f.queries.find((q) => q.sql === UPDATE_VIEW_NAME_SQL);
    expect(upd?.params).toEqual([ws, ds, vid, 'New name']);
    expect(f.queries.some((q) => q.sql === UPDATE_VIEW_SQL)).toBe(false);

    const missing = fakePgPool({ selectRows: [] });
    const s2 = createPostgresDatabaseRowsStore({ pool: missing.pool });
    await expect(s2.updateView!('u1', ws, ds, vid, { name: 'X' })).rejects.toMatchObject({
      code: 'view_not_found',
    });
    expect(missing.queries.some((q) => q.sql === UPDATE_VIEW_SQL)).toBe(false);
    expect(missing.queries.some((q) => q.sql === UPDATE_VIEW_NAME_CONFLICT_SQL)).toBe(false);

    const listed = await s2.listViews!('u1', ws, ds);
    expect(listed).toEqual([]);
    expect(LIST_VIEWS_SQL).toContain('ORDER BY position ASC, id ASC');
  });

  it('preserves stored config JSON verbatim on omitted-config PUT and rejects unsupported shapes first', async () => {
    const ws = uuid();
    const ds = uuid();
    const vid = uuid();
    const legacyConfigs: RawRow[] = [
      { filters: [], sorts: [], meta: 1 },
      {
        filters: [{ prop: 'Name', op: 'eq', value: 42, extraKey: 'kept' }],
        meta: { nested: true },
      },
    ];
    for (const legacyConfig of legacyConfigs) {
      const snapshot = structuredClone(legacyConfig);
      const f = fakePgPool({
        selectRows: [
          { id: vid, data_source_id: ds, name: 'Old', config: legacyConfig, position: 2 },
        ],
      });
      const store = createPostgresDatabaseRowsStore({ pool: f.pool });
      const updated = await store.updateView!('u1', ws, ds, vid, { name: 'Renamed legacy' });
      expect(updated.name).toBe('Renamed legacy');
      expect(updated.config).toEqual({ ...legacyConfig, ...TABLE });
      expect(updated.config).not.toBe(legacyConfig);
      expect(legacyConfig).toEqual(snapshot);
      const upd = f.queries.find((q) => q.sql === UPDATE_VIEW_NAME_SQL);
      expect(upd?.params).toEqual([ws, ds, vid, 'Renamed legacy']);
      expect(f.queries.some((q) => q.sql === UPDATE_VIEW_SQL)).toBe(false);
      expect(f.queries.at(-1)?.sql).toBe('COMMIT');
    }

    const badStored: RawRow[] = [
      { filters: 'not-array', sorts: [] },
      { filters: [null], sorts: [] },
      { filters: [], sorts: 5 },
    ];
    for (const badConfig of badStored) {
      const f = fakePgPool({
        selectRows: [{ id: vid, data_source_id: ds, name: 'Old', config: badConfig, position: 2 }],
      });
      const store = createPostgresDatabaseRowsStore({ pool: f.pool });
      await expect(store.updateView!('u1', ws, ds, vid, { name: 'Nope' })).rejects.toMatchObject({
        code: 'invalid_body',
      });
      expect(f.queries.some((q) => q.sql === UPDATE_VIEW_NAME_SQL)).toBe(false);
      expect(f.queries.some((q) => q.sql === UPDATE_VIEW_SQL)).toBe(false);
      expect(f.queries.at(-1)?.sql).toBe('ROLLBACK');
    }
  });

  it('returns lossless HTTP config and leaves JSONB untouched in SQL on omitted PUT', async () => {
    const ws = uuid();
    const ds = uuid();
    const vid = uuid();
    const pgConfigText =
      '{"filters": [{"op": "gt", "prop": "Score", "value": 123456789012345678901234567890}], "huge": ' +
      '1' +
      '0'.repeat(400) +
      ', "sorts": []}';
    const answered = pgConfigText.slice(0, -1) + ',"layout":{"type":"table"}}';
    const parsedByPg = JSON.parse(pgConfigText) as RawRow;
    expect((parsedByPg['filters'] as RawRow[])[0]?.['value']).toBe(1.2345678901234568e29);
    expect(parsedByPg['huge']).toBe(Infinity);

    const f = fakePgPool({
      selectRows: [
        {
          id: vid,
          data_source_id: ds,
          name: 'Old',
          config: parsedByPg,
          config_text: pgConfigText,
          position: 2,
        },
      ],
    });
    const store = createPostgresDatabaseRowsStore({ pool: f.pool });
    const renamed = await store.updateView!('u1', ws, ds, vid, { name: 'Large number kept' });
    expect(renamed.name).toBe('Large number kept');
    expect(UPDATE_VIEW_NAME_SQL).not.toContain('config =');
    const nameOnly = f.queries.find((q) => q.sql === UPDATE_VIEW_NAME_SQL);
    expect(nameOnly?.params).toEqual([ws, ds, vid, 'Large number kept']);
    expect(f.queries.some((q) => q.sql === UPDATE_VIEW_SQL)).toBe(false);
    expect(f.queries.at(-1)?.sql).toBe('COMMIT');

    const httpStore = createPostgresDatabaseRowsStore({ pool: f.pool });
    const base = await start({ databaseRowsStore: httpStore });
    const putRes = await api(base, 'PUT', vpOne(ws, ds, vid), ALICE, { name: 'HTTP rename' });
    expect(putRes.status).toBe(200);
    expect(putRes.text).toBe(
      `{"id":"${vid}","dataSourceId":"${ds}","name":"HTTP rename","config":${answered},"position":2}`,
    );
    expect(putRes.text).not.toContain('"huge":null');
    expect(putRes.text).not.toContain('1.2345678901234568e');

    const getRes = await api(base, 'GET', vp(ws, ds), ALICE);
    expect(getRes.status).toBe(200);
    expect(getRes.text).toContain('123456789012345678901234567890');
    expect(getRes.text).toContain(answered);

    const replaced = await store.updateView!('u1', ws, ds, vid, {
      name: 'Replaced config',
      config: { filters: [{ prop: 'Score', op: 'gt', value: '10' }] },
    });
    expect(replaced.name).toBe('Replaced config');
    const full = f.queries.filter((q) => q.sql === UPDATE_VIEW_SQL);
    expect(full).toHaveLength(1);
    expect(full[0]?.params).toEqual([
      ws,
      ds,
      vid,
      'Replaced config',
      JSON.stringify({ filters: [{ prop: 'Score', op: 'gt', value: '10' }], sorts: [] }),
    ]);
  });

  it('maps zero-row UPDATE result to view_not_found rather than a generic error', async () => {
    const ws = uuid();
    const ds = uuid();
    const vid = uuid();
    const f = fakePgPool({
      selectRows: [
        {
          id: vid,
          data_source_id: ds,
          name: 'Old',
          config: { filters: [], sorts: [] },
          position: 0,
        },
      ],
      updateRows: [],
    });
    const store = createPostgresDatabaseRowsStore({ pool: f.pool });
    await expect(store.updateView!('u1', ws, ds, vid, { name: 'Gone' })).rejects.toMatchObject({
      code: 'view_not_found',
    });
    expect(f.queries.some((q) => q.sql === UPDATE_VIEW_NAME_SQL)).toBe(true);
    expect(f.queries.some((q) => q.sql === UPDATE_VIEW_SQL)).toBe(false);
    expect(f.queries.at(-1)?.sql).toBe('ROLLBACK');
  });
});
