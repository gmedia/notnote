import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import type { CreatedDatabaseDto, DatabaseRowsStore, DatabaseViewDto } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import { runServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };
const TOK_A = 'Bearer stub:view-get-alice';
const TOK_B = 'Bearer stub:view-get-bob';
const USER_A = resolveStubUserId('view-get-alice');
const USER_B = resolveStubUserId('view-get-bob');
const VIEW_KEYS = ['config', 'dataSourceId', 'id', 'name', 'position'];
const ALLOW = 'GET, PUT, DELETE';
const PROPS = [
  { name: 'Name', type: 'title' as const },
  { name: 'Notes', type: 'text' as const },
  { name: 'Score', type: 'number' as const },
  { name: 'Done', type: 'checkbox' as const },
];

async function withServer(
  databaseRowsStore: DatabaseRowsStore,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const signals = new EventEmitter();
  let out = '';
  let err = '';
  const done = runServer({
    env: { API_HOST: '127.0.0.1', API_PORT: '0' },
    signals,
    stdout: {
      write: (s: string) => {
        out += s;
      },
    },
    stderr: {
      write: (s: string) => {
        err += s;
      },
    },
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
    expect(err).toBe('');
  }
}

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

const viewsPath = (ws: string, ds: string): string =>
  `/v1/workspaces/${ws}/data-sources/${ds}/views`;
const itemPath = (ws: string, ds: string, viewId: string): string =>
  `${viewsPath(ws, ds)}/${viewId}`;
const codeOf = (j: unknown): string =>
  (j as { error?: { code?: string } } | undefined)?.error?.code ?? '';

async function expectError(pr: Promise<Res>, status: number, code: string): Promise<Res> {
  const r = await pr;
  expect(r.status, r.text).toBe(status);
  expect(codeOf(r.json)).toBe(code);
  return r;
}

async function makeDatabase(base: string, ws: string, title: string): Promise<CreatedDatabaseDto> {
  const r = await api(base, 'POST', `/v1/workspaces/${ws}/databases`, TOK_A, {
    title,
    properties: PROPS,
  });
  expect(r.status, r.text).toBe(201);
  return r.json as CreatedDatabaseDto;
}

async function makeView(
  base: string,
  ws: string,
  ds: string,
  name: string,
  config?: unknown,
): Promise<Res> {
  const r = await api(base, 'POST', viewsPath(ws, ds), TOK_A, {
    name,
    ...(config === undefined ? {} : { config }),
  });
  expect(r.status, r.text).toBe(201);
  return r;
}

function seededStore() {
  const wsA = randomUUID();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: wsA, memberIds: [USER_A] }],
  });
  return { wsA, store };
}

it('GET item returns exact DatabaseViewDto matching PUT and detached config copy', async () => {
  const { wsA, store } = seededStore();
  await withServer(store, async (base) => {
    const dbA = await makeDatabase(base, wsA, 'Tasks A');
    const dsA = dbA.dataSourceId;
    const config = {
      filters: [
        { prop: 'Score', op: 'gte', value: '5' },
        { prop: 'Done', op: 'eq', value: 'true' },
      ],
      sorts: [{ prop: 'Name', order: 'desc' }],
    };
    const p1 = await makeView(base, wsA, dsA, '  Active  ', config);
    const p2 = await makeView(base, wsA, dsA, 'Second');
    const created1 = p1.json as DatabaseViewDto;
    const created2 = p2.json as DatabaseViewDto;
    expect(created1.name).toBe('Active');

    const got = await api(base, 'GET', itemPath(wsA, dsA, created1.id), TOK_A);
    expect(got.status, got.text).toBe(200);
    expect(got.headers.get('cache-control')).toBe('no-store');
    const body = got.json as DatabaseViewDto;
    expect(Object.keys(body).sort()).toEqual(VIEW_KEYS);
    expect(body).toEqual(created1);
    expect(body.dataSourceId).toBe(dsA);
    expect(body.position).toBe(0);

    const put = await api(base, 'PUT', itemPath(wsA, dsA, created1.id), TOK_A, {
      name: 'Renamed first',
    });
    expect(put.status, put.text).toBe(200);
    const afterPut = await api(base, 'GET', itemPath(wsA, dsA, created1.id), TOK_A);
    expect(afterPut.status, afterPut.text).toBe(200);
    expect(afterPut.json).toEqual(put.json);
    expect(Object.keys(afterPut.json as object).sort()).toEqual(VIEW_KEYS);
    const renamed = afterPut.json as DatabaseViewDto;
    expect(renamed.name).toBe('Renamed first');
    expect(renamed.config).toEqual({ ...config, layout: { type: 'table' } });
    expect(created2.position).toBe(1);

    const getView = store.getView;
    expect(getView).toBeDefined();
    if (!getView) throw new Error('getView missing');
    const g = await getView.call(
      store,
      USER_A,
      wsA.toUpperCase(),
      dsA.toUpperCase(),
      created1.id.toUpperCase(),
    );
    expect(g).toEqual(renamed);
    Object.assign(g, { name: 'Mutated locally' });
    Array.prototype.push.call(g.config.filters, { prop: 'Notes', op: 'eq', value: 'mutated' });
    const innerFilter = g.config.filters[0];
    if (innerFilter !== undefined) Object.assign(innerFilter, { value: '999' });
    const innerSort = g.config.sorts[0];
    if (innerSort !== undefined) Object.assign(innerSort, { order: 'asc' });

    const refetched = await getView.call(store, USER_A, wsA, dsA, created1.id);
    expect(refetched).toEqual(renamed);
    expect((await api(base, 'GET', itemPath(wsA, dsA, created1.id), TOK_A)).json).toEqual(renamed);
  });
});

it('GET item scopes to data source and returns non-disclosing 404s', async () => {
  const { wsA, store } = seededStore();
  await withServer(store, async (base) => {
    const dbA = await makeDatabase(base, wsA, 'DB A');
    const dbB = await makeDatabase(base, wsA, 'DB B');
    const dsA = dbA.dataSourceId;
    const dsB = dbB.dataSourceId;
    const viewA = (await makeView(base, wsA, dsA, 'Only in A')).json as DatabaseViewDto;

    const crossDs = await expectError(
      api(base, 'GET', itemPath(wsA, dsB, viewA.id), TOK_A),
      404,
      'view_not_found',
    );
    expect(crossDs.text).not.toContain(viewA.id);
    expect(crossDs.text).not.toContain('Only in A');
    await expectError(
      api(base, 'GET', itemPath(wsA, dsA, randomUUID()), TOK_A),
      404,
      'view_not_found',
    );
    const unknownDs = await expectError(
      api(base, 'GET', itemPath(wsA, randomUUID(), viewA.id), TOK_A),
      404,
      'data_source_not_found',
    );
    expect(unknownDs.text).not.toContain('Only in A');

    const stillThere = await api(base, 'GET', itemPath(wsA, dsA, viewA.id), TOK_A);
    expect(stillThere.status).toBe(200);
    expect(stillThere.json).toEqual(viewA);
    const listA = (await api(base, 'GET', viewsPath(wsA, dsA), TOK_A)).json as {
      views: DatabaseViewDto[];
    };
    expect(listA.views.map((v) => v.id)).toEqual([viewA.id]);
  });
});

it('GET item enforces UUID, non-member parity with updateView, 401, 405 Allow, and getView guard', async () => {
  const { wsA, store } = seededStore();
  const db = await store.createDatabase(USER_A, wsA, { title: 'DB A', properties: PROPS });
  const ds = db.dataSourceId;
  const view = await store.createView!(USER_A, wsA, ds, {
    name: 'Secret view',
    config: { filters: [{ prop: 'Notes', op: 'contains', value: 'needle' }] },
  });
  const item = itemPath(wsA, ds, view.id);

  const getView = store.getView;
  if (!getView) throw new Error('getView missing');
  await expect(getView.call(store, USER_B, wsA, ds, view.id)).rejects.toMatchObject({
    code: 'workspace_not_found',
  });
  await expect(getView.call(store, USER_A, wsA, ds, 'bad-view')).rejects.toMatchObject({
    code: 'invalid_body',
  });
  await expect(getView.call(store, USER_A, wsA, 'bad-ds', view.id)).rejects.toMatchObject({
    code: 'invalid_data_source_id',
  });
  await expect(getView.call(store, USER_A, 'bad-ws', ds, view.id)).rejects.toMatchObject({
    code: 'invalid_workspace_id',
  });

  await withServer(store, async (base) => {
    await expectError(
      api(base, 'GET', itemPath('bad-ws', ds, view.id), TOK_A),
      400,
      'invalid_workspace_id',
    );
    await expectError(
      api(base, 'GET', itemPath(wsA, 'bad-ds', view.id), TOK_A),
      400,
      'invalid_data_source_id',
    );
    await expectError(api(base, 'GET', itemPath(wsA, ds, 'bad-view'), TOK_A), 400, 'invalid_body');

    const putNonMember = await api(base, 'PUT', item, TOK_B, { name: 'Hijack' });
    expect(codeOf(putNonMember.json)).toBe('workspace_not_found');
    const getNonMember = await expectError(
      api(base, 'GET', item, TOK_B),
      putNonMember.status,
      'workspace_not_found',
    );
    expect(getNonMember.status).toBe(404);
    expect(getNonMember.text).not.toContain('Secret view');
    expect(getNonMember.text).not.toContain('needle');

    const unauth = await expectError(api(base, 'GET', item), 401, 'invalid_token');
    expect(unauth.headers.get('www-authenticate')).toBe('Bearer');
    expect(unauth.text).not.toContain('Secret view');

    for (const m of ['POST', 'PATCH']) {
      const r = await api(base, m, item, TOK_A, { name: 'x' });
      expect(r.status, r.text).toBe(405);
      const allow = r.headers.get('allow') ?? '';
      expect(allow).toBe(ALLOW);
      for (const method of ['GET', 'PUT', 'DELETE']) expect(allow).toContain(method);
    }
  });

  const withoutGet: DatabaseRowsStore = {
    createDatabase: (u, w, b) => store.createDatabase(u, w, b),
    addRow: (u, w, d, v) => store.addRow(u, w, d, v),
    listRows: (u, w, d, q) => store.listRows(u, w, d, q),
  };
  await withServer(withoutGet, async (base) => {
    await expectError(api(base, 'GET', item, TOK_A), 404, 'view_not_found');
  });
});
