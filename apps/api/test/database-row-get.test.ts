import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import type { CreatedDatabaseDto, DatabaseRowDto, DatabaseRowsStore } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import { runServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };
const TOK_A = 'Bearer stub:row-get-alice';
const TOK_B = 'Bearer stub:row-get-bob';
const USER_A = resolveStubUserId('row-get-alice');
const USER_B = resolveStubUserId('row-get-bob');
const ROW_KEYS = ['id', 'pageId', 'values'];
const PROPS = [
  { name: 'Name', type: 'title' as const },
  { name: 'Notes', type: 'text' as const },
  { name: 'Score', type: 'number' as const },
  { name: 'Done', type: 'checkbox' as const },
  { name: 'Tags', type: 'multi_select' as const },
];

async function withServer(
  databaseRowsStore: DatabaseRowsStore,
  fn: (base: string) => Promise<void>,
  corsOrigin?: string,
): Promise<void> {
  const signals = new EventEmitter();
  let out = '';
  let err = '';
  const done = runServer({
    env: {
      API_HOST: '127.0.0.1',
      API_PORT: '0',
      ...(corsOrigin === undefined ? {} : { API_CORS_ORIGIN: corsOrigin }),
    },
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
  extraHeaders?: Record<string, string>,
): Promise<Res> {
  const headers: Record<string, string> = {
    ...(token === undefined ? {} : { authorization: token }),
    ...(extraHeaders ?? {}),
  };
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

const rowsPath = (ws: string, ds: string): string => `/v1/workspaces/${ws}/data-sources/${ds}/rows`;
const itemPath = (ws: string, ds: string, rowId: string): string => `${rowsPath(ws, ds)}/${rowId}`;
const codeOf = (j: unknown): string =>
  (j as { error?: { code?: string } } | undefined)?.error?.code ?? '';

async function expectError(pr: Promise<Res>, status: number, code: string): Promise<Res> {
  const r = await pr;
  expect(r.status, r.text).toBe(status);
  expect(codeOf(r.json)).toBe(code);
  return r;
}

async function seedHttp(base: string, ws: string): Promise<string> {
  const r = await api(base, 'POST', `/v1/workspaces/${ws}/databases`, TOK_A, {
    title: 'Tasks',
    properties: PROPS,
  });
  expect(r.status, r.text).toBe(201);
  return (r.json as CreatedDatabaseDto).dataSourceId;
}

function seededStore() {
  const wsA = randomUUID();
  const wsB = randomUUID();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [
      { id: wsA, memberIds: [USER_A] },
      { id: wsB, memberIds: [USER_B] },
    ],
  });
  return { wsA, wsB, store };
}

it('GET item returns exact DatabaseRowDto and detached values without breaking PATCH', async () => {
  const { wsA, store } = seededStore();
  await withServer(store, async (base) => {
    const ds = await seedHttp(base, wsA);
    const values = { Name: 'First', Notes: 'hello', Score: 7, Done: true, Tags: ['a', 'b'] };
    const add = await api(base, 'POST', rowsPath(wsA, ds), TOK_A, { values });
    expect(add.status, add.text).toBe(201);
    const created = add.json as DatabaseRowDto;
    const r = await api(base, 'GET', itemPath(wsA, ds, created.id), TOK_A);
    expect(r.status, r.text).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const body = r.json as DatabaseRowDto;
    expect(Object.keys(body).sort()).toEqual(ROW_KEYS);
    expect(body).toEqual({ id: created.id, pageId: created.pageId, values });

    const direct = await store.getRow!(
      USER_A,
      wsA.toUpperCase(),
      ds.toUpperCase(),
      created.id.toUpperCase(),
    );
    expect(direct).toEqual(body);
    direct.values['Name'] = 'Changed outside';
    (direct.values['Tags'] as string[]).push('mutated');
    expect((await store.getRow!(USER_A, wsA, ds, created.id)).values).toEqual(values);

    const patched = await api(base, 'PATCH', itemPath(wsA, ds, created.id), TOK_A, {
      values: { Score: 42 },
    });
    expect(patched.status, patched.text).toBe(200);
    const afterPatch = await api(base, 'GET', itemPath(wsA, ds, created.id), TOK_A);
    expect((afterPatch.json as DatabaseRowDto).values).toEqual({ ...values, Score: 42 });
  });
});

it('GET item scopes to data source and workspace without disclosing other rows', async () => {
  const { wsA, wsB, store } = seededStore();
  const dbA = await store.createDatabase(USER_A, wsA, { title: 'A', properties: PROPS });
  const dbB = await store.createDatabase(USER_A, wsA, { title: 'B', properties: PROPS });
  const dbW = await store.createDatabase(USER_B, wsB, { title: 'W', properties: PROPS });
  const rowA = await store.addRow(USER_A, wsA, dbA.dataSourceId, { Name: 'SecretFromA', Score: 1 });
  const rowW = await store.addRow(USER_B, wsB, dbW.dataSourceId, { Name: 'SecretFromW', Score: 2 });
  await store.addRow(USER_A, wsA, dbB.dataSourceId, { Name: 'RowInB', Score: 3 });

  await withServer(store, async (base) => {
    const crossDs = await expectError(
      api(base, 'GET', itemPath(wsA, dbB.dataSourceId, rowA.id), TOK_A),
      404,
      'row_not_found',
    );
    expect(crossDs.text).not.toContain(rowA.id);
    expect(crossDs.text).not.toContain('SecretFromA');
    await expectError(
      api(base, 'GET', itemPath(wsA, dbA.dataSourceId, randomUUID()), TOK_A),
      404,
      'row_not_found',
    );
    const crossRow = await expectError(
      api(base, 'GET', itemPath(wsA, dbA.dataSourceId, rowW.id), TOK_A),
      404,
      'row_not_found',
    );
    expect(crossRow.text).not.toContain(rowW.id);
    const crossCaller = await expectError(
      api(base, 'GET', itemPath(wsB, dbW.dataSourceId, rowW.id), TOK_A),
      404,
      'workspace_not_found',
    );
    expect(crossCaller.text).not.toContain('SecretFromW');
  });
});

it('GET item enforces UUID, membership parity, 401, 405 Allow, and missing getRow guard', async () => {
  const { wsA, store } = seededStore();
  const db = await store.createDatabase(USER_A, wsA, { title: 'A', properties: PROPS });
  const ds = db.dataSourceId;
  const row = await store.addRow(USER_A, wsA, ds, { Name: 'First', Score: 5 });
  await expect(store.getRow!(USER_B, wsA, ds, row.id)).rejects.toMatchObject({
    code: 'workspace_not_found',
  });
  await expect(store.getRow!(USER_A, wsA, ds, 'bad')).rejects.toMatchObject({
    code: 'invalid_body',
  });

  await withServer(
    store,
    async (base) => {
      const item = itemPath(wsA, ds, row.id);
      await expectError(api(base, 'GET', itemPath(wsA, ds, 'bad'), TOK_A), 400, 'invalid_body');
      await expectError(
        api(base, 'GET', itemPath('bad-ws', ds, row.id), TOK_A),
        400,
        'invalid_workspace_id',
      );
      await expectError(
        api(base, 'GET', itemPath(wsA, 'bad-ds', row.id), TOK_A),
        400,
        'invalid_data_source_id',
      );
      await expectError(
        api(base, 'GET', itemPath(wsA, randomUUID(), row.id), TOK_A),
        404,
        'data_source_not_found',
      );

      const patchNonMember = await api(base, 'PATCH', item, TOK_B, { values: { Score: 6 } });
      const getNonMember = await expectError(
        api(base, 'GET', item, TOK_B),
        patchNonMember.status,
        'workspace_not_found',
      );
      expect(getNonMember.status).toBe(404);
      expect(getNonMember.text).not.toContain('First');

      const unauth = await expectError(api(base, 'GET', item), 401, 'invalid_token');
      expect(unauth.headers.get('www-authenticate')).toBe('Bearer');
      expect(unauth.text).not.toContain('First');

      for (const m of ['PUT', 'POST']) {
        const r = await api(base, m, item, TOK_A, { values: { Score: 1 } });
        expect(r.status, r.text).toBe(405);
        const allow = r.headers.get('allow') ?? '';
        expect(allow).toBe('GET, PATCH, DELETE');
        for (const method of ['GET', 'PATCH', 'DELETE']) expect(allow).toContain(method);
      }

      const pre = await api(base, 'OPTIONS', item, undefined, undefined, {
        origin: 'https://app.example',
        'access-control-request-method': 'GET',
      });
      expect(pre.status).toBe(204);
      expect(pre.headers.get('access-control-allow-methods')).toBe('GET, PATCH, DELETE');
    },
    'https://app.example',
  );

  const minimal: DatabaseRowsStore = {
    createDatabase: (u, w, b) => store.createDatabase(u, w, b),
    addRow: (u, w, d, v) => store.addRow(u, w, d, v),
    listRows: (u, w, d, q) => store.listRows(u, w, d, q),
  };
  await withServer(minimal, async (base) => {
    await expectError(api(base, 'GET', itemPath(wsA, ds, row.id), TOK_A), 404, 'row_not_found');
  });
});
