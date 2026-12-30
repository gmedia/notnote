import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import type { CreatedDatabaseDto, DatabaseViewDto } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import { runServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };
const TOK_A = 'Bearer stub:view-order-alice';
const TOK_B = 'Bearer stub:view-order-bob';
const USER_A = resolveStubUserId('view-order-alice');
const PROPS = [
  { name: 'Name', type: 'title' as const },
  { name: 'Notes', type: 'text' as const },
  { name: 'Score', type: 'number' as const },
  { name: 'Done', type: 'checkbox' as const },
];

async function withServer(
  fn: (
    base: string,
    ws: string,
    store: ReturnType<typeof createInMemoryDatabaseRowsStore>,
  ) => Promise<void>,
): Promise<void> {
  const ws = randomUUID();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: ws, memberIds: [USER_A] }],
  });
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
    databaseRowsStore: store,
  });
  try {
    let base = '';
    for (let i = 0; i < 200 && base === ''; i += 1) {
      const line = out.split('\n').find((l) => l.startsWith('Listening on http://'));
      base = line === undefined ? '' : line.slice('Listening on '.length).trim();
      if (base === '') await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(base).not.toBe('');
    await fn(base, ws, store);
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
const orderPath = (ws: string, ds: string): string =>
  `/v1/workspaces/${ws}/data-sources/${ds}/views-order`;
const codeOf = (j: unknown): string =>
  (j as { error?: { code?: string } } | undefined)?.error?.code ?? '';
const viewsOf = (j: unknown): DatabaseViewDto[] => (j as { views: DatabaseViewDto[] }).views;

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
): Promise<DatabaseViewDto> {
  const r = await api(base, 'POST', viewsPath(ws, ds), TOK_A, {
    name,
    ...(config === undefined ? {} : { config }),
  });
  expect(r.status, r.text).toBe(201);
  return r.json as DatabaseViewDto;
}

it('reorders views atomically and matches the GET views list serialization', async () => {
  await withServer(async (base, ws, store) => {
    const dbA = await makeDatabase(base, ws, 'DB A');
    const dbB = await makeDatabase(base, ws, 'DB B');
    const dsA = dbA.dataSourceId;
    const dsB = dbB.dataSourceId;
    const config = {
      filters: [
        { prop: 'Score', op: 'gte', value: '5' },
        { prop: 'Done', op: 'eq', value: 'true' },
      ],
      sorts: [{ prop: 'Name', order: 'desc' }],
    };
    const v1 = await makeView(base, ws, dsA, 'V1', config);
    const v2 = await makeView(base, ws, dsA, 'V2');
    const v3 = await makeView(base, ws, dsA, 'V3');

    const initial = await api(base, 'GET', viewsPath(ws, dsA), TOK_A);
    expect(initial.status, initial.text).toBe(200);
    expect(viewsOf(initial.json).map((v) => v.name)).toEqual(['V1', 'V2', 'V3']);
    expect(viewsOf(initial.json).map((v) => v.position)).toEqual([0, 1, 2]);

    const put = await api(base, 'PUT', orderPath(ws, dsA), TOK_A, {
      viewIds: [v3.id, v1.id, v2.id],
    });
    expect(put.status, put.text).toBe(200);
    const reordered = viewsOf(put.json);
    expect(reordered.map((v) => v.id)).toEqual([v3.id, v1.id, v2.id]);
    expect(reordered.map((v) => v.name)).toEqual(['V3', 'V1', 'V2']);
    expect(reordered.map((v) => v.position)).toEqual([0, 1, 2]);
    expect(reordered[1]?.config).toEqual({ ...config, layout: { type: 'table' } });

    const after = await api(base, 'GET', viewsPath(ws, dsA), TOK_A);
    expect(after.status, after.text).toBe(200);
    expect(put.json).toEqual(after.json);
    expect(put.text).toBe(after.text);

    const otherView = await makeView(base, ws, dsB, 'Other');
    const listB = await api(base, 'GET', viewsPath(ws, dsB), TOK_A);
    expect(listB.status, listB.text).toBe(200);
    expect(viewsOf(listB.json).map((v) => v.id)).toEqual([otherView.id]);

    for (const method of ['GET', 'POST']) {
      const wrong = await api(base, method, orderPath(ws, dsA), TOK_A, { viewIds: [] });
      expect(wrong.status, wrong.text).toBe(405);
      expect(wrong.headers.get('allow')).toBe('PUT');
    }

    const reorderViews = store.reorderViews;
    expect(reorderViews).toBeDefined();
    if (!reorderViews) throw new Error('reorderViews missing');
    const detached = await reorderViews.call(store, USER_A, ws, dsA, {
      viewIds: [v1.id, v3.id, v2.id],
    });
    expect(detached.map((v) => v.name)).toEqual(['V1', 'V3', 'V2']);
    expect(detached.map((v) => v.position)).toEqual([0, 1, 2]);
    Object.assign(detached[0]?.config.filters[0] ?? {}, { value: '999' });
    Array.prototype.push.call(detached[0]?.config.filters ?? [], {
      prop: 'Notes',
      op: 'eq',
      value: 'mutated',
    });
    const listViews = store.listViews;
    if (!listViews) throw new Error('listViews missing');
    const stored = await listViews.call(store, USER_A, ws, dsA);
    expect(stored.map((v) => v.name)).toEqual(['V1', 'V3', 'V2']);
    expect(stored[0]?.config).toEqual({ ...config, layout: { type: 'table' } });
  });
});

it('rejects invalid bodies and unauthorized callers without changing stored order', async () => {
  await withServer(async (base, ws) => {
    const dbA = await makeDatabase(base, ws, 'DB A');
    const dbB = await makeDatabase(base, ws, 'DB B');
    const dsA = dbA.dataSourceId;
    const dsB = dbB.dataSourceId;
    const v1 = await makeView(base, ws, dsA, 'V1');
    const v2 = await makeView(base, ws, dsA, 'V2');
    const v3 = await makeView(base, ws, dsA, 'V3');
    const other1 = await makeView(base, ws, dsB, 'Other 1');
    await makeView(base, ws, dsB, 'Other 2');

    const beforeA = await api(base, 'GET', viewsPath(ws, dsA), TOK_A);
    const beforeB = await api(base, 'GET', viewsPath(ws, dsB), TOK_A);
    expect(beforeA.status, beforeA.text).toBe(200);
    expect(beforeB.status, beforeB.text).toBe(200);

    const badBodies: unknown[] = [
      { viewIds: [v1.id, v2.id] },
      { viewIds: [v1.id, v2.id, other1.id] },
      { viewIds: [v1.id, v2.id, v3.id, randomUUID()] },
      { viewIds: [v1.id, v1.id, v3.id] },
      { viewIds: ['bad'] },
      { viewIds: [v1.id, v2.id, v3.id], name: 'x' },
      { viewIds: 'x' },
      { viewIds: [] },
      {},
    ];
    for (const body of badBodies) {
      await expectError(api(base, 'PUT', orderPath(ws, dsA), TOK_A, body), 400, 'invalid_body');
      const afterA = await api(base, 'GET', viewsPath(ws, dsA), TOK_A);
      const afterB = await api(base, 'GET', viewsPath(ws, dsB), TOK_A);
      expect(afterA.json).toEqual(beforeA.json);
      expect(afterB.json).toEqual(beforeB.json);
    }

    await expectError(
      api(base, 'PUT', orderPath(ws, dsA), TOK_B, { viewIds: [v1.id, v2.id, v3.id] }),
      404,
      'workspace_not_found',
    );
    const noAuth = await expectError(
      api(base, 'PUT', orderPath(ws, dsA), undefined, { viewIds: [v1.id, v2.id, v3.id] }),
      401,
      'invalid_token',
    );
    expect(noAuth.headers.get('www-authenticate')).toBe('Bearer');
    await expectError(
      api(base, 'PUT', orderPath('bad-ws', dsA), TOK_A, { viewIds: [] }),
      400,
      'invalid_workspace_id',
    );
    await expectError(
      api(base, 'PUT', orderPath(ws, 'bad-ds'), TOK_A, { viewIds: [] }),
      400,
      'invalid_data_source_id',
    );
    await expectError(
      api(base, 'PUT', orderPath(ws, randomUUID()), TOK_A, { viewIds: [] }),
      404,
      'data_source_not_found',
    );

    const finalA = await api(base, 'GET', viewsPath(ws, dsA), TOK_A);
    const finalB = await api(base, 'GET', viewsPath(ws, dsB), TOK_A);
    expect(finalA.json).toEqual(beforeA.json);
    expect(finalB.json).toEqual(beforeB.json);
  });
});
