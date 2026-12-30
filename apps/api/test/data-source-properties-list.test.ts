import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request as httpRequest } from 'node:http';
import { afterEach, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import { DATABASE_PROPERTY_TYPES } from '../src/database-rows';
import type {
  CreatedDatabaseDto,
  DatabasePropertyDto,
  DatabasePropertyType,
  DatabaseRowsStore,
} from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import { runServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };
type PropInput = { name: string; type: DatabasePropertyType };

const ALICE = 'Bearer stub:prop-list-alice';
const BOB = 'Bearer stub:prop-list-bob';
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
    expect(errs.join('')).toBe('');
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
  const headers: Record<string, string> = tok === undefined ? {} : { authorization: tok };
  const payload = b === undefined ? undefined : JSON.stringify(b);
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const body = m !== 'GET' && m !== 'HEAD' && payload !== undefined ? payload : undefined;
  const res = await fetch(u + p, { method: m, headers, ...(body === undefined ? {} : { body }) });
  const text = await res.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: res.status, headers: res.headers, text, json };
}

const codeOf = (j: unknown): string =>
  (j as { error?: { code?: string } } | undefined)?.error?.code ?? '';
const propPath = (ws: string, ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}/properties`;
const dbPath = (ws: string) => `/v1/workspaces/${ws}/databases`;

async function expectError(pr: Promise<Res>, status: number, code: string): Promise<Res> {
  const r = await pr;
  expect(r.status, r.text).toBe(status);
  expect(codeOf(r.json), r.text).toBe(code);
  return r;
}

async function makeWs(u: string, tok: string, name: string): Promise<string> {
  const r = await api(u, 'POST', '/v1/workspaces', tok, { name, slug: 'ws-' + uuid() });
  expect(r.status, r.text).toBe(201);
  return (r.json as { id: string }).id.toLowerCase();
}

async function makeDb(
  u: string,
  ws: string,
  title: string,
  properties: PropInput[],
  tok = ALICE,
): Promise<CreatedDatabaseDto> {
  const r = await api(u, 'POST', dbPath(ws), tok, { title, properties });
  expect(r.status, r.text).toBe(201);
  return r.json as CreatedDatabaseDto;
}

async function getProps(
  u: string,
  ws: string,
  ds: string,
  tok = ALICE,
): Promise<DatabasePropertyDto[]> {
  const r = await api(u, 'GET', propPath(ws, ds), tok);
  expect(r.status, r.text).toBe(200);
  expect(Object.keys(r.json as object)).toEqual(['properties']);
  const list = (r.json as { properties: DatabasePropertyDto[] }).properties;
  expect(Array.isArray(list)).toBe(true);
  for (const item of list) {
    expect(Object.keys(item).sort()).toEqual(['config', ...PROP_KEYS]);
  }
  return list;
}

it('GET lists properties in position order across all 13 types including POST-added select', async () => {
  const u = await start();
  const ws = await makeWs(u, ALICE, 'PropsListWS');
  const db = await makeDb(u, ws, 'AllTypes', [
    { name: 'Name', type: 'title' },
    { name: 'Score', type: 'number' },
    { name: 'Stage', type: 'select' },
  ]);
  const ds = db.dataSourceId;

  const initial = await getProps(u, ws, ds);
  expect(initial.map((p) => p.type)).toContain('select');
  expect(initial).toEqual([
    { name: 'Name', type: 'title', position: 0, config: {} },
    { name: 'Score', type: 'number', position: 1, config: { format: 'plain' } },
    { name: 'Stage', type: 'select', position: 2, config: { options: [] } },
  ]);

  const extra: PropInput[] = [
    { name: 'Notes', type: 'text' },
    { name: 'Done', type: 'checkbox' },
    { name: 'Tags', type: 'multi_select' },
    { name: 'State', type: 'status' },
    { name: 'Due', type: 'date' },
    { name: 'Link', type: 'url' },
    { name: 'Mail', type: 'email' },
    { name: 'Tel', type: 'phone' },
    { name: 'Created', type: 'created_time' },
    { name: 'Edited', type: 'last_edited_time' },
  ];
  const configs = [{}, {}, { options: [] }, { options: [] }, {}, {}, {}, {}, {}, {}];
  for (const [i, item] of extra.entries()) {
    const added = await api(u, 'POST', propPath(ws, ds), ALICE, item);
    expect(added.status, added.text).toBe(201);
    expect(added.json).toEqual({ ...item, position: 3 + i, config: configs[i] });
  }

  const listed = await getProps(u, ws, ds);
  const added = extra.map((p, i) => ({ ...p, position: 3 + i, config: configs[i] }));
  const expected = [...db.properties, ...added];
  expect(listed).toEqual(expected);
  expect(listed.map((p) => p.position)).toEqual([...Array(13).keys()]);
  expect(new Set(listed.map((p) => p.type))).toEqual(
    new Set(
      DATABASE_PROPERTY_TYPES.filter((type) => !['relation', 'rollup', 'formula'].includes(type)),
    ),
  );
  expect(listed.map((p) => p.type)).toContain('select');
});

it('enforces membership before DS lookup, cross-workspace 404, UUID 400, 401, and 405 Allow', async () => {
  const u = await start();
  const wsA = await makeWs(u, ALICE, 'PropsListA');
  const wsB = await makeWs(u, ALICE, 'PropsListB');
  const wsBob = await makeWs(u, BOB, 'PropsListBob');
  const dbA = await makeDb(u, wsA, 'DB A', [
    { name: 'Name', type: 'title' },
    { name: 'SecretPropMarker', type: 'select' },
  ]);
  const dsA = dbA.dataSourceId;
  await makeDb(u, wsBob, 'DB Bob', [{ name: 'Name', type: 'title' }], BOB);

  const crossWs = await expectError(
    api(u, 'GET', propPath(wsB, dsA), ALICE),
    404,
    'data_source_not_found',
  );
  expect(crossWs.text).not.toContain('SecretPropMarker');

  const crossWsBobUrl = await expectError(
    api(u, 'GET', propPath(wsBob, dsA), BOB),
    404,
    'data_source_not_found',
  );
  expect(crossWsBobUrl.text).not.toContain('SecretPropMarker');

  const crossByNonMember = await expectError(
    api(u, 'GET', propPath(wsBob, dsA), ALICE),
    404,
    'workspace_not_found',
  );
  expect(crossByNonMember.text).not.toContain('SecretPropMarker');

  await expectError(api(u, 'GET', propPath(wsA, uuid()), ALICE), 404, 'data_source_not_found');

  const postNonMember = await api(u, 'POST', propPath(wsA, dsA), BOB, { name: 'X', type: 'text' });
  expect(postNonMember.status).toBe(404);
  expect(codeOf(postNonMember.json)).toBe('workspace_not_found');
  const getNonMember = await expectError(
    api(u, 'GET', propPath(wsA, dsA), BOB),
    postNonMember.status,
    'workspace_not_found',
  );
  expect(getNonMember.text).not.toContain('SecretPropMarker');

  const noAuth = await expectError(api(u, 'GET', propPath(wsA, dsA)), 401, 'invalid_token');
  expect(noAuth.headers.get('www-authenticate')).toBe('Bearer');
  expect(noAuth.text).not.toContain('SecretPropMarker');

  await expectError(api(u, 'GET', propPath('bad-ws', dsA), ALICE), 400, 'invalid_workspace_id');
  await expectError(api(u, 'GET', propPath(wsA, 'bad-ds'), ALICE), 400, 'invalid_data_source_id');

  for (const m of ['PUT', 'PATCH', 'DELETE']) {
    const r = await api(u, m, propPath(wsA, dsA), ALICE, { name: 'Nope', type: 'text' });
    expect(r.status, r.text).toBe(405);
    const allow = r.headers.get('allow') ?? '';
    expect(allow).toBe('GET, POST');
    expect(allow).toContain('GET');
    expect(allow).toContain('POST');
    expect(codeOf(r.json)).toBe('method_not_allowed');
  }

  expect(await getProps(u, wsA, dsA)).toEqual([
    { name: 'Name', type: 'title', position: 0, config: {} },
    { name: 'SecretPropMarker', type: 'select', position: 1, config: { options: [] } },
  ]);
});

it('GET never invokes the JSON body reader and handles absent optional store method with 404', async () => {
  const u = await start();
  const ws = await makeWs(u, ALICE, 'PropsListNoBody');
  const db = await makeDb(u, ws, 'BodyDB', [{ name: 'Name', type: 'title' }]);
  const path = propPath(ws, db.dataSourceId);

  const statusAndBody = await new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = httpRequest(
      u + path,
      {
        method: 'GET',
        headers: {
          authorization: ALICE,
          'content-length': '2097152',
          connection: 'close',
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          text += chunk;
        });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          req.destroy();
          resolve({ status, text });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
  expect(statusAndBody.status, statusAndBody.text).toBe(200);
  expect(JSON.parse(statusAndBody.text)).toEqual({
    properties: [{ name: 'Name', type: 'title', position: 0, config: {} }],
  });

  const backing = createInMemoryDatabaseRowsStore();
  const withoutList: DatabaseRowsStore = {
    createDatabase: (user, w, b) => backing.createDatabase(user, w, b),
    addRow: (user, w, d, v) => backing.addRow(user, w, d, v),
    listRows: (user, w, d, q) => backing.listRows(user, w, d, q),
  };
  const u2 = await start({ databaseRowsStore: withoutList });
  await expectError(api(u2, 'GET', path, ALICE), 404, 'data_source_not_found');
});

it('in-memory listDataSourceProperties validates UUIDs, checks membership first, and returns fresh DTOs', async () => {
  const wsA = uuid();
  const aliceId = resolveStubUserId('prop-list-store-alice');
  const bobId = resolveStubUserId('prop-list-store-bob');
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: wsA, memberIds: [aliceId] }],
  });
  const db = await store.createDatabase(aliceId, wsA, {
    title: 'Direct',
    properties: [
      { name: 'Title', type: 'title' },
      { name: 'Stage', type: 'select' },
    ],
  });
  const listFn = store.listDataSourceProperties;
  expect(listFn).toBeDefined();
  if (!listFn) return;

  const first = await listFn.call(store, aliceId, wsA.toUpperCase(), db.dataSourceId.toUpperCase());
  expect(first).toEqual([
    { name: 'Title', type: 'title', position: 0, config: {} },
    { name: 'Stage', type: 'select', position: 1, config: { options: [] } },
  ]);
  const item0 = first[0];
  if (item0 !== undefined) Object.assign(item0, { name: 'Mutated' });
  const second = await listFn.call(store, aliceId, wsA, db.dataSourceId);
  expect(second).toEqual([
    { name: 'Title', type: 'title', position: 0, config: {} },
    { name: 'Stage', type: 'select', position: 1, config: { options: [] } },
  ]);
  expect(second[0]).not.toBe(first[0]);

  await expect(listFn.call(store, aliceId, 'not-uuid', db.dataSourceId)).rejects.toMatchObject({
    code: 'invalid_workspace_id',
  });
  await expect(listFn.call(store, aliceId, wsA, 'not-uuid')).rejects.toMatchObject({
    code: 'invalid_data_source_id',
  });
  await expect(listFn.call(store, bobId, wsA, uuid())).rejects.toMatchObject({
    code: 'workspace_not_found',
  });
  await expect(listFn.call(store, aliceId, wsA, uuid())).rejects.toMatchObject({
    code: 'data_source_not_found',
  });
});
