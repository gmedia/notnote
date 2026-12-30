import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { PROPERTY_TYPES } from '@notnote/db-engine';
import type { Pool } from 'pg';
import { afterEach, expect, it, vi } from 'vitest';
import { buildListRowsSql } from '../src/database-rows';
import type { CreateDatabaseInput, CreatedDatabaseDto } from '../src/database-rows';
import type { DatabasePropertyType, DatabaseRowDto } from '../src/database-rows';
import type { ListRowsResult } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  INSERT_DATABASE_ROW_SQL,
  INSERT_ROW_PAGE_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import { MEMBERSHIP_SQL } from '../src/postgres-store';
import { createApiServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };
type HttpOpts = Parameters<typeof createApiServer>[0];
const ALICE = 'Bearer stub:alice';
const BOB = 'Bearer stub:bob';
const NUL = String.fromCharCode(0);
const servers: Server[] = [];
const closeS = (s: Server) => {
  s.closeAllConnections();
  return s.listening ? new Promise((r) => s.close(r)) : Promise.resolve();
};
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) await closeS(s);
});
async function start(options: HttpOpts = {}): Promise<string> {
  const server: Server = createApiServer(options);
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
  raw?: string,
): Promise<Res> {
  const headers: Record<string, string> = tok === undefined ? {} : { authorization: tok };
  const payload = raw !== undefined ? raw : b === undefined ? undefined : JSON.stringify(b);
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const withB = m !== 'GET' && m !== 'HEAD' && payload !== undefined;
  const res = await fetch(u + p, { method: m, headers, ...(withB ? { body: payload } : {}) });
  const text = await res.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: res.status, headers: res.headers, text, json };
}
const post = (u: string, p: string, tok?: string, b?: unknown, raw?: string) =>
  api(u, 'POST', p, tok, b, raw);
const get = (u: string, p: string, tok?: string) => api(u, 'GET', p, tok);
const codeOf = (j: unknown): string => (j as { error?: { code?: string } })?.error?.code ?? '';
const rowsOf = (j: unknown) => (j as ListRowsResult).rows;
const idsOf = (j: unknown) => rowsOf(j).map((r) => r.id);
const sorted = (xs: string[]) => [...xs].sort();
const exIds = (...rs: { id: string }[]) => sorted(rs.map((r) => r.id));
const p = (name: string, type: DatabasePropertyType) => ({ name, type });
const v = (k: string, val: unknown) => ({ [k]: val });
const body = (properties: unknown[], title = 'D') => ({ title, properties });
const rawDb = (title: unknown, properties: unknown) => ({ title, properties });
const rawProp = (name: unknown, type: unknown) => ({ name, type });
const seed = (id: string, ...memberIds: string[]) => ({ id, memberIds });
const dbPath = (ws: string) => `/v1/workspaces/${ws}/databases`;
const rowsPath = (ws: string, ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}/rows`;
const p4 = () => [p('T', 'title'), p('B', 'text'), p('N', 'number'), p('C', 'checkbox')];
const pad = (n: number) => 'row' + String(n).padStart(3, '0');
const fill = <T>(n: number, fn: (i: number) => T): T[] =>
  Array.from({ length: n }, (_, i) => fn(i));
const rej = (pr: Promise<unknown>, code: string) => expect(pr).rejects.toMatchObject({ code });
async function err(p: Promise<Res>, st: number, code: string) {
  const r = await p;
  expect(r.status, r.text).toBe(st);
  expect(codeOf(r.json), r.text).toBe(code);
}
let wsSeq = 0;
async function makeWs(url: string, token = ALICE) {
  const r = await post(url, '/v1/workspaces', token, { name: 'WS' + ++wsSeq, slug: 'ws-' + wsSeq });
  expect(r.status).toBe(201);
  return (r.json as { id: string }).id.toLowerCase();
}
async function makeDb(url: string, ws: string, token = ALICE, input?: unknown) {
  const r = await post(url, dbPath(ws), token, input ?? body(p4(), 'Tasks'));
  expect(r.status).toBe(201);
  return r.json as CreatedDatabaseDto;
}
function spyStore() {
  const inner = createInMemoryDatabaseRowsStore();
  const cSpy = vi.fn(inner.createDatabase);
  const aSpy = vi.fn(inner.addRow);
  const lSpy = vi.fn(inner.listRows);
  return { inner, proxy: { createDatabase: cSpy, addRow: aSpy, listRows: lSpy }, cSpy, aSpy, lSpy };
}
async function http(input?: unknown) {
  const cs = spyStore();
  const url = await start({ databaseRowsStore: cs.proxy });
  const ws = await makeWs(url);
  const db = await makeDb(url, ws, ALICE, input);
  const ds = db.dataSourceId;
  return { cs, url, ws, ds, rp: rowsPath(ws, ds), dp: dbPath(ws) };
}
async function mem(props = p4()) {
  const store = createInMemoryDatabaseRowsStore();
  const ws = randomUUID();
  const ds = (await store.createDatabase('u', ws, { title: 'D', properties: props })).dataSourceId;
  const add = (vals: Record<string, unknown>) => store.addRow('u', ws, ds, vals);
  return { store, ws, ds, add };
}

it('create db invalid 400 zero store calls/writes; valid position order', async () => {
  const e = await http();
  e.cs.cSpy.mockClear();
  const one = [p('Name', 'title')];
  const allowSet: ReadonlySet<string> = new Set([
    'title',
    'text',
    'number',
    'checkbox',
    'select',
    'multi_select',
    'status',
    'date',
    'url',
    'email',
    'phone',
    'created_time',
    'last_edited_time',
  ]);
  const bad: unknown[] = [rawDb(undefined, one), body([]), body([p('x', 'number')])];
  bad.push(body(one.concat(p('T2', 'title'))), body([one[0], one[0]]));
  bad.push(body([p('A', 'title'), p('A', 'text')]), rawDb('D', {}));
  bad.push(body([...one, rawProp('u', 'bad')]), body([rawProp('', 'title')]));
  bad.push(body([rawProp(' ', 'title')]), body([rawProp(5, 'title')]));
  bad.push(body([rawProp('n'.repeat(101), 'title')]), body([rawProp('a' + NUL, 'title')]));
  const many = fill(31, (i) => p('p' + i, 'text'));
  bad.push(rawDb('D', many), rawDb('D', [null]), rawDb('', one));
  bad.push(rawDb('x'.repeat(201), one));
  const others = PROPERTY_TYPES.filter((t) => !allowSet.has(t));
  const typeBodies = others.map((t) => body(one.concat(p('x' + t, t as DatabasePropertyType))));
  bad.push(...typeBodies);
  bad.push(
    body(one.concat(p('Sel1', 'select'), p('Sel1', 'status'))),
    body(one.concat(p('Multi', 'multi_select'), p('Multi', 'date'))),
    body(one.concat(rawProp('', 'select'))),
    body(one.concat(rawProp(' ', 'status'))),
    ...['created_time', 'last_edited_time'].map((type) =>
      body([...one, { name: 'At', type, config: { format: 'plain' } }]),
    ),
  );
  expect(bad.length).toBeGreaterThanOrEqual(30);
  const before = e.cs.inner.snapshot();
  for (const b of bad) await err(post(e.url, e.dp, ALICE, b), 400, 'invalid_body');
  expect(e.cs.cSpy).not.toHaveBeenCalled();
  expect(e.cs.inner.snapshot()).toEqual(before);
  const inMem = createInMemoryDatabaseRowsStore({ workspaces: [seed(e.ws, 'u1')] });
  const cr = (b: unknown) => inMem.createDatabase('u1', e.ws, b as CreateDatabaseInput);
  for (const b of bad.slice(0, 8)) await rej(cr(b), 'invalid_body');
  expect(inMem.snapshot().databases).toEqual([]);
  const ex = fill(25, (i) => p('extra' + i, 'text'));
  const props = [p('B', 'number'), p('A', 'title'), p('a', 'text')].concat(ex);
  const payload = Object.assign(body(props, ' '), { workspace_id: randomUUID(), extra: 1 });
  const r = await post(e.url, e.dp, ALICE, payload);
  expect(r.status).toBe(201);
  const dto = r.json as CreatedDatabaseDto;
  expect(dto.properties.map((x) => x.name)).toEqual(props.map((x) => x.name));
  expect(dto.properties.map((x) => x.position)).toEqual(fill(28, (i) => i));
  expect(Object.keys(dto).sort()).toEqual(['dataSourceId', 'id', 'properties', 'title']);
  expect(dto.title).toBe(' ');
  const maxDb = await makeDb(
    e.url,
    e.ws,
    ALICE,
    body([p('n'.repeat(100), 'title')], 't'.repeat(200)),
  );
  expect(maxDb.properties[0]?.name).toHaveLength(100);
});

it('add row bad values 400 zero rows written, valid stores page/row', async () => {
  const e = await http();
  const addH = (val: unknown) => post(e.url, e.rp, ALICE, { values: val });
  const bad: unknown[] = [v('N', '5'), v('C', 'true'), v('T', '')];
  bad.push(v('N', null), v('C', 1), v('C', null));
  bad.push(v('T', 'x'.repeat(501)), v('B', 5));
  bad.push(v('B', 'x'.repeat(20_001)), v('X', 'x'));
  bad.push(v('B', 'a' + NUL), JSON.parse('{"__proto__":"x"}'));
  bad.push(JSON.parse('{"toString":1}'), JSON.parse('{"constructor":1}'));
  const before = e.cs.inner.snapshot();
  for (const val of bad) await err(addH(val), 400, 'invalid_body');
  e.cs.aSpy.mockClear();
  const raws = ['{}', '{"values":null}', '{"values":[]}', '{"values":"hi"}'];
  const rawAdd = (raw: string) => post(e.url, e.rp, ALICE, undefined, raw);
  for (const raw of raws) await err(rawAdd(raw), 400, 'invalid_body');
  expect(e.cs.aSpy).not.toHaveBeenCalled();
  const nums = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  const addD = (n: number) => e.cs.inner.addRow('u', e.ws, e.ds, { N: n });
  for (const n of nums) await rej(addD(n), 'invalid_body');
  expect(e.cs.inner.snapshot()).toEqual(before);
  const valid = await addH({ T: '  Row  ', B: '', N: 0, C: false });
  expect(valid.status).toBe(201);
  const row = valid.json as DatabaseRowDto;
  expect(row.id).not.toBe(row.pageId);
  expect(Object.keys(row).sort()).toEqual(['id', 'pageId', 'values']);
  (row.values as Record<string, unknown>)['T'] = 'MUTATED';
  const listed = rowsOf((await get(e.url, e.rp, ALICE)).json);
  expect(listed.find((r) => r.id === row.id)?.values['T']).toBe('  Row  ');
  const m = await mem([p('T', 'title'), p('B', 'text')]);
  await m.add({});
  await m.add({ T: 'Page Title', B: 'x'.repeat(20_000) });
  const snap = m.store.snapshot();
  expect(snap.pages.map((x) => x.title)).toEqual(['', 'Page Title']);
  expect(snap.pages.every((x) => x.kind === 'database_row' && x.parentId === null)).toBe(true);
});

it('list filters 4 types, numeric 10 vs 2, literal %_, missing keys', async () => {
  const m = await mem();
  const { store, ws, ds, add } = m;
  const r0 = await add({ T: 'apple', B: 'red', N: 2, C: true });
  const r1 = await add({ T: 'banana', B: '10%_', N: 10, C: false });
  const r2 = await add({ T: '100%_lit', B: '100%_x', N: 2, C: true });
  const r3 = await add({ T: '100ax', B: '100ax', N: 5, C: false });
  const r4 = await add({ B: '', N: 0 });
  const fids = async (prop: string, op: string, value: string) =>
    idsOf(await store.listRows('u', ws, ds, { filter: { prop, op, value } }));
  expect(await fids('T', 'eq', 'apple')).toEqual([r0.id]);
  expect(await fids('T', 'contains', 'APP')).toEqual([r0.id]);
  expect(await fids('T', 'contains', '%_')).toEqual([r2.id]);
  expect(await fids('B', 'eq', '')).toEqual([r4.id]);
  expect(await fids('N', 'gt', '2')).toEqual(exIds(r1, r3));
  expect(await fids('N', 'eq', '2')).toEqual(exIds(r0, r2));
  expect(await fids('N', 'lt', '10')).toEqual(exIds(r0, r2, r3, r4));
  expect(await fids('C', 'eq', 'true')).toEqual(exIds(r0, r2));
  expect(await fids('C', 'eq', 'false')).toEqual(exIds(r1, r3));
  const m2 = await mem([p('T', 'title'), p('N', 'number')]);
  await m2.add({ N: 2 });
  await m2.add({ N: 10 });
  const gtQ = { filter: { prop: 'N', op: 'gt', value: '2' } };
  const gt = await m2.store.listRows('u', m2.ws, m2.ds, gtQ);
  expect(gt.rows.map((r) => r.values['N'])).toEqual([10]);
  const e = await http();
  for (const b of ['a%_b', 'axb', 'other']) await post(e.url, e.rp, ALICE, { values: v('B', b) });
  const qs = new URLSearchParams({ filterProp: 'B', op: 'contains', value: '%_' }).toString();
  expect(rowsOf((await get(e.url, `${e.rp}?${qs}`, ALICE)).json).map((r) => r.values['B'])).toEqual(
    ['a%_b'],
  );
});

it('list invalid query params 400 invalid_query and query edge rules', async () => {
  const e = await http();
  const q = (s: string) => get(e.url, `${e.rp}?${s}`, ALICE);
  const preBad = ['order=up', 'op=neq', 'filterProp=T&value=a'];
  preBad.push('filterProp=T&op=eq', 'op=eq&value=a');
  for (const s of preBad) await err(q(s), 400, 'invalid_query');
  const propBad = ['filterProp=Nope&op=eq&value=a', 'filterProp=B&op=gt&value=a'];
  propBad.push('filterProp=N&op=eq&value=abc', 'filterProp=N&op=contains&value=1');
  propBad.push('filterProp=C&op=eq&value=yes', 'sortProp=Nope', 'sortProp=');
  for (const s of propBad) await err(q(s), 400, 'invalid_query');
  expect((await q('foo=1&limit=10')).status).toBe(200);
});

it('sort asc/desc + tie-break determinism + 200 row cap after sort', async () => {
  const m = await mem([p('T', 'title')]);
  const { store, ws, ds } = m;
  const a1 = (await m.add({ T: 'a' })).id;
  const b1 = (await m.add({ T: 'b' })).id;
  const a2 = (await m.add({ T: 'a' })).id;
  const n1 = (await m.add({})).id;
  const n2 = (await m.add({})).id;
  const ls = (order: string) => store.listRows('u', ws, ds, { sort: { prop: 'T', order } });
  expect((await ls('asc')).rows.map((r) => r.id)).toEqual(
    sorted([a1, a2]).concat([b1], sorted([n1, n2])),
  );
  expect((await ls('desc')).rows.map((r) => r.id)).toEqual(
    sorted([n1, n2]).concat([b1], sorted([a1, a2])),
  );
  expect(idsOf(await store.listRows('u', ws, ds, {}))).toEqual(sorted([a1, b1, a2, n1, n2]));
  const m2 = await mem([p('T', 'title'), p('L', 'text')]);
  for (let i = 205; i >= 1; i -= 1) await m2.add({ L: pad(i) });
  const capA = await m2.store.listRows('u', m2.ws, m2.ds, { sort: { prop: 'L', order: 'asc' } });
  const capD = await m2.store.listRows('u', m2.ws, m2.ds, { sort: { prop: 'L', order: 'desc' } });
  expect(capA.rows.map((r) => r.values['L'])).toEqual(fill(200, (i) => pad(i + 1)));
  expect(capD.rows.map((r) => r.values['L'])).toEqual(fill(200, (i) => pad(205 - i)));
});

it('nonexistent DS 404 vs empty 200, non-member/cross-workspace denial', async () => {
  const url = await start();
  const wsA = await makeWs(url, ALICE);
  const wsB = await makeWs(url, BOB);
  const dbA = await makeDb(url, wsA, ALICE, body(p4(), 'A'));
  const dbB = await makeDb(url, wsB, BOB, body([p('T', 'title')], 'B'));
  const rpA = rowsPath(wsA, dbA.dataSourceId);
  const rpB = rowsPath(wsB, dbB.dataSourceId);
  expect((await get(url, rpA, ALICE)).json).toEqual({ rows: [] });
  await err(get(url, rowsPath(wsA, randomUUID()), ALICE), 404, 'data_source_not_found');
  const marker = 'WS_B_SECRET_MARKER';
  await post(url, rpB, BOB, { values: v('T', marker) });
  const cross = await get(url, rowsPath(wsA, dbB.dataSourceId), ALICE);
  expect([cross.status, cross.text.includes(marker)]).toEqual([404, false]);
  await err(post(url, dbPath(wsB), ALICE, body([p('T', 'title')])), 404, 'workspace_not_found');
  await err(post(url, rpB, ALICE, { values: v('T', 'hack') }), 404, 'workspace_not_found');
  await err(get(url, rpB, ALICE), 404, 'workspace_not_found');
  const wseeds = [seed(wsA, 'uB'), seed(wsB, 'uB')];
  const seeded = createInMemoryDatabaseRowsStore({ workspaces: wseeds });
  const dB = await seeded.createDatabase('uB', wsB, { title: 'B', properties: [p('T', 'title')] });
  await seeded.addRow('uB', wsB, dB.dataSourceId, { T: marker });
  const before = seeded.snapshot();
  await rej(seeded.listRows('uB', wsA, dB.dataSourceId, {}), 'data_source_not_found');
  await rej(seeded.listRows('stranger', wsB, dB.dataSourceId, {}), 'workspace_not_found');
  expect(seeded.snapshot()).toEqual(before);
});

it('401 on bad/missing bearer before store; 400 path UUIDs', async () => {
  const cs = spyStore();
  const url = await start({ databaseRowsStore: cs.proxy });
  const ws = await makeWs(url);
  const ds = (await makeDb(url, ws)).dataSourceId;
  cs.cSpy.mockClear();
  cs.aSpy.mockClear();
  cs.lSpy.mockClear();
  const toks = [undefined, 'Bearer nope', 'Basic abc', 'Token stub:alice'];
  for (const t of toks) {
    await err(post(url, rowsPath(ws, ds), t), 401, 'invalid_token');
    await err(get(url, rowsPath(ws, ds), t), 401, 'invalid_token');
    await err(post(url, dbPath(ws), t), 401, 'invalid_token');
  }
  await err(get(url, dbPath('bad')), 401, 'invalid_token');
  expect([cs.cSpy, cs.aSpy, cs.lSpy].map((s) => s.mock.calls.length)).toEqual([0, 0, 0]);
  expect((await get(url, dbPath(ws))).headers.get('www-authenticate')).toBe('Bearer');
  await err(get(url, rowsPath('bad', ds), ALICE), 400, 'invalid_workspace_id');
  await err(get(url, rowsPath(ws, 'nope'), ALICE), 400, 'invalid_data_source_id');
});

it('buildListRowsSql param binding and createApiServer in-memory default', async () => {
  const prev = process.env['DATABASE_URL'];
  process.env['DATABASE_URL'] = 'postgresql://127.0.0.1:1/never-connect';
  try {
    const url = await start();
    const ws = await makeWs(url);
    const ds = (await makeDb(url, ws)).dataSourceId;
    expect((await get(url, rowsPath(ws, ds), ALICE)).status).toBe(200);
  } finally {
    if (prev === undefined) delete process.env['DATABASE_URL'];
    else process.env['DATABASE_URL'] = prev;
  }
  const out = buildListRowsSql(
    'ws',
    'ds',
    {
      filter: { prop: 'x" OR 1=1', kind: 'number_gt', value: 2 },
    },
    null,
  );
  expect(out.params).toEqual(['ws', 'ds', 'x" OR 1=1', '2']);
  expect(out.sql).not.toContain('OR 1=1');
  expect(out.sql.endsWith(' LIMIT 200')).toBe(true);
});

const LONE = ['\ud800', '\udc00', 'a\ud800b', 'a\udfffb', '\ud800\ud800', '\udc00\udc00', '\ud83d'];

it('unpaired surrogates in db title, prop name, row values -> 400 zero writes; emoji ok', async () => {
  const e = await http();
  e.cs.cSpy.mockClear();
  e.cs.aSpy.mockClear();
  const before = e.cs.inner.snapshot();
  const badDb: unknown[] = [];
  for (const s of LONE) {
    badDb.push(body([p('T', 'title')], s), body([p('T', 'title')], 'ok' + s));
    badDb.push(body([p('x' + s, 'text'), p('T', 'title')], 'D'));
    await rej(e.cs.inner.addRow('u', e.ws, e.ds, { T: s }), 'invalid_body');
    await rej(e.cs.inner.addRow('u', e.ws, e.ds, { B: s }), 'invalid_body');
    await err(post(e.url, e.rp, ALICE, { values: v('T', s) }), 400, 'invalid_body');
    await err(post(e.url, e.rp, ALICE, { values: v('B', 'x' + s) }), 400, 'invalid_body');
  }
  for (const b of badDb) {
    await err(post(e.url, e.dp, ALICE, b), 400, 'invalid_body');
    await rej(e.cs.inner.createDatabase('u', e.ws, b as CreateDatabaseInput), 'invalid_body');
  }
  expect(e.cs.cSpy).not.toHaveBeenCalled();
  expect(e.cs.inner.snapshot()).toEqual(before);
  expect(e.cs.inner.snapshot().rows).toHaveLength(0);
  const emoji = '\u{1F600}\u{1F680}';
  const okDb = await makeDb(e.url, e.ws, ALICE, body([p('P' + emoji, 'title')], emoji));
  const okRow = await post(e.url, rowsPath(e.ws, okDb.dataSourceId), ALICE, {
    values: { ['P' + emoji]: emoji },
  });
  expect(okRow.status).toBe(201);
  expect((okRow.json as DatabaseRowDto).values).toEqual({ ['P' + emoji]: emoji });
});

it('in-memory listRows isolates workspaces sharing data-source and row ids from createId', async () => {
  const wsA = randomUUID();
  const wsB = randomUUID();
  const sharedDs = randomUUID();
  const sharedRow = randomUUID();
  const queue = [
    randomUUID(),
    sharedDs,
    randomUUID(),
    sharedDs,
    randomUUID(),
    sharedRow,
    randomUUID(),
    sharedRow,
  ];
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [seed(wsA, 'u'), seed(wsB, 'u')],
    createId: () => queue.shift() ?? randomUUID(),
  });
  const props = [p('T', 'title')];
  const dbA = await store.createDatabase('u', wsA, { title: 'A', properties: props });
  const dbB = await store.createDatabase('u', wsB, { title: 'B', properties: props });
  expect(dbB.dataSourceId).toBe(dbA.dataSourceId);
  const marker = 'WS_B_ONLY_SECRET';
  const rB = await store.addRow('u', wsB, dbB.dataSourceId, { T: marker });
  const rA = await store.addRow('u', wsA, dbA.dataSourceId, { T: 'ws-a-row' });
  expect(rA.id).toBe(rB.id);
  expect(await store.listRows('u', wsA, dbA.dataSourceId, {})).toEqual({ rows: [rA] });
  expect(await store.listRows('u', wsB, dbB.dataSourceId, {})).toEqual({ rows: [rB] });
  const leakQ = { filter: { prop: 'T', op: 'contains', value: 'SECRET' } };
  expect(await store.listRows('u', wsA, dbA.dataSourceId, leakQ)).toEqual({ rows: [] });
  expect(await store.listRows('u', wsB, dbB.dataSourceId, leakQ)).toEqual({ rows: [rB] });
});

function fakeRowsPool(types: { name: string; type: string }[]) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const releases: boolean[] = [];
  const pageId = randomUUID();
  const rowId = randomUUID();
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql === MEMBERSHIP_SQL) return { rows: [{ id: randomUUID() }] };
      if (sql === DATA_SOURCE_ID_SQL) return { rows: [{ id: params[1] }] };
      if (sql === DATA_SOURCE_PROPERTIES_SQL) return { rows: types };
      if (sql === INSERT_ROW_PAGE_SQL) return { rows: [{ id: pageId }] };
      if (sql === INSERT_DATABASE_ROW_SQL) {
        const values: unknown = JSON.parse(String(params[3]));
        return { rows: [{ id: rowId, page_id: pageId, values }] };
      }
      if (sql.startsWith('INSERT INTO databases')) return { rows: [{ id: randomUUID() }] };
      if (sql.startsWith('INSERT INTO data_sources')) return { rows: [{ id: randomUUID() }] };
      return { rows: [] };
    },
    release: (destroy?: boolean) => releases.push(Boolean(destroy)),
  };
  const connect = vi.fn(async () => client);
  return { pool: { connect } as unknown as Pool, connect, queries, releases, pageId, rowId };
}

it('postgres store serializes validated snapshot once and rejects surrogates before writes', async () => {
  const ws = randomUUID();
  const ds = randomUUID();
  const types = [p('T', 'title'), p('B', 'text')];
  const f = fakeRowsPool(types);
  const store = createPostgresDatabaseRowsStore({ pool: f.pool });
  let reads = 0;
  const input = {
    get T() {
      reads += 1;
      return reads === 1 ? 'first' : 'second';
    },
    B: 'body',
  };
  const row = await store.addRow('u', ws, ds, input);
  expect(reads).toBe(1);
  expect(row.values).toEqual({ T: 'first', B: 'body' });
  const insertSqls = f.queries.map((q) => q.sql).filter((s) => s.startsWith('INSERT'));
  expect(insertSqls).toEqual([INSERT_ROW_PAGE_SQL, INSERT_DATABASE_ROW_SQL]);
  expect(f.queries.find((q) => q.sql === INSERT_ROW_PAGE_SQL)?.params).toEqual([ws, 'first']);
  expect(f.queries.find((q) => q.sql === INSERT_DATABASE_ROW_SQL)?.params).toEqual([
    ws,
    ds,
    f.pageId,
    JSON.stringify({ T: 'first', B: 'body' }),
  ]);
  expect(f.releases).toEqual([false]);

  f.queries.length = 0;
  const inserts = () => f.queries.filter((q) => q.sql.startsWith('INSERT'));
  const commits = () => f.queries.filter((q) => q.sql === 'COMMIT');
  for (const s of LONE) {
    await rej(store.addRow('u', ws, ds, { T: s }), 'invalid_body');
    await rej(store.addRow('u', ws, ds, { B: 'pre' + s }), 'invalid_body');
    await rej(store.createDatabase('u', ws, body([p('T', 'title')], s)), 'invalid_body');
    await rej(store.createDatabase('u', ws, body([p(s, 'title')], 'D')), 'invalid_body');
  }
  expect(inserts()).toEqual([]);
  expect(commits()).toEqual([]);
  const good = await store.addRow('u', ws, ds, { T: '\u{1F600}', B: 'ok\u{1D11E}' });
  expect(good.values).toEqual({ T: '\u{1F600}', B: 'ok\u{1D11E}' });
});
