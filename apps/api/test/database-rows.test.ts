import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { request as httpRequest, type Server } from 'node:http';
import { createConnection } from 'node:net';
import { PROPERTY_TYPES } from '@notnote/db-engine';
import { NotNoteError } from '@notnote/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import {
  MAX_ROWS_LIMIT,
  buildListRowsSql,
  type CreateDatabaseInput,
  type CreatedDatabaseDto,
  type DatabaseRowDto,
  type DatabaseRowsStore,
  type ListRowsResult,
} from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import type { WorkspacePageStore } from '../src/repository';
import { createApiServer, runServer } from '../src/server';

const WS_A = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';
const ORIGIN = 'http://localhost:5173';

const ALICE_ID = resolveStubUserId('alice');
const BOB_ID = resolveStubUserId('bob');
const BOTH_ID = resolveStubUserId('both');
const CHARLIE_ID = resolveStubUserId('charlie');

interface ApiResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  json(): unknown;
}

const cleanups: (() => Promise<unknown> | void)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function makeIds(start = 1): () => string {
  let counter = start;
  return () => `00000000-0000-4000-8000-${String(counter++).padStart(12, '0')}`;
}

function defaultWorkspaceStore(): WorkspacePageStore {
  return createInMemoryWorkspacePageStore({
    workspaces: [
      {
        id: WS_A,
        name: 'Workspace A',
        slug: 'ws-a',
        memberIds: [ALICE_ID, BOTH_ID],
      },
      {
        id: WS_B,
        name: 'Workspace B',
        slug: 'ws-b',
        memberIds: [BOB_ID, BOTH_ID],
      },
    ],
  });
}

async function startServer(
  options: {
    store?: WorkspacePageStore;
    databaseRowsStore?: DatabaseRowsStore;
    corsOrigin?: string;
    onError?: (error: unknown) => void;
  } = {},
): Promise<{ url: string; server: Server }> {
  const server = createApiServer({
    store: options.store ?? defaultWorkspaceStore(),
    ...(options.databaseRowsStore === undefined
      ? {}
      : { databaseRowsStore: options.databaseRowsStore }),
    ...(options.corsOrigin === undefined ? {} : { corsOrigin: options.corsOrigin }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected TCP address');
  }
  return { url: `http://127.0.0.1:${address.port}`, server };
}

async function api(
  baseUrl: string,
  user: string | undefined,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<ApiResponse> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (user !== undefined) {
    headers['authorization'] =
      user.startsWith('Bearer ') || user.startsWith('Basic ') ? user : `Bearer stub:${user}`;
  }
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    text,
    json: () => JSON.parse(text) as unknown,
  };
}

function rawNodeRequest(
  url: string,
  options: { method: string; headers: string[] | Record<string, string>; body?: string },
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: options.method,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  expect(typeof value).toBe('object');
  expect(value).not.toBeNull();
  expect(Array.isArray(value)).toBe(false);
  return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  expect(Array.isArray(value)).toBe(true);
  return value as unknown[];
}

function errorCode(res: ApiResponse): string {
  return asRecord(asRecord(res.json())['error'])['code'] as string;
}

function wrapCountingStore(inner: DatabaseRowsStore): {
  store: DatabaseRowsStore;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    store: {
      async createDatabase(userId, workspaceId, input) {
        calls.push('createDatabase');
        return inner.createDatabase(userId, workspaceId, input);
      },
      async addRow(userId, workspaceId, dataSourceId, values) {
        calls.push('addRow');
        return inner.addRow(userId, workspaceId, dataSourceId, values);
      },
      async listRows(userId, workspaceId, dataSourceId, query) {
        calls.push('listRows');
        return inner.listRows(userId, workspaceId, dataSourceId, query);
      },
    },
  };
}

const STANDARD_PROPS: CreateDatabaseInput['properties'] = [
  { name: 'Title', type: 'title' },
  { name: 'Body', type: 'text' },
  { name: 'Count', type: 'number' },
  { name: 'Done', type: 'checkbox' },
];

async function createDatabaseHttp(
  baseUrl: string,
  workspaceId: string,
  properties: CreateDatabaseInput['properties'] = STANDARD_PROPS,
  title = 'Test DB',
  user = 'alice',
): Promise<CreatedDatabaseDto> {
  const res = await api(baseUrl, user, 'POST', `/v1/workspaces/${workspaceId}/databases`, {
    title,
    properties,
  });
  expect(res.status).toBe(201);
  return res.json() as CreatedDatabaseDto;
}

function databasesPath(wsId: string): string {
  return `/v1/workspaces/${wsId}/databases`;
}

function rowsPath(wsId: string, dsId: string): string {
  return `/v1/workspaces/${wsId}/data-sources/${dsId}/rows`;
}

describe('create database POST /v1/workspaces/:workspaceId/databases', () => {
  it('creates database, default data source, and properties in position order with exact DTO keys', async () => {
    const onError = vi.fn();
    const store = createInMemoryDatabaseRowsStore();
    const { url } = await startServer({ databaseRowsStore: store, onError });
    const properties = [
      { name: 'Body', type: 'text' },
      { name: 'Name', type: 'title' },
      { name: 'Count', type: 'number' },
      { name: 'Done', type: 'checkbox' },
    ];
    const res = await api(url, 'alice', 'POST', databasesPath(WS_A), {
      title: '  My Database  ',
      properties,
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(onError).not.toHaveBeenCalled();

    const body = asRecord(res.json());
    expect(Object.keys(body).sort()).toEqual(['dataSourceId', 'id', 'properties', 'title']);
    expect(body['title']).toBe('  My Database  ');
    expect(body['id']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(body['dataSourceId']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(body['dataSourceId']).not.toBe(body['id']);

    const returnedProps = asArray(body['properties']).map((p) => asRecord(p));
    expect(returnedProps.map((p) => p['name'])).toEqual(['Body', 'Name', 'Count', 'Done']);
    expect(returnedProps.map((p) => p['position'])).toEqual([0, 1, 2, 3]);
    for (const p of returnedProps) {
      expect(Object.keys(p).sort()).toEqual(['name', 'position', 'type']);
    }

    const snap = store.snapshot();
    expect(snap.databases).toEqual([
      { id: body['id'], workspaceId: WS_A, title: '  My Database  ' },
    ]);
    expect(snap.dataSources).toEqual([
      {
        id: body['dataSourceId'],
        workspaceId: WS_A,
        databaseId: body['id'],
        title: '  My Database  ',
      },
    ]);
    expect(snap.properties).toHaveLength(4);
  });

  it('accepts boundary lengths, non-first title, case-distinct and special names, and strips forged keys', async () => {
    const store = createInMemoryDatabaseRowsStore();
    const { url } = await startServer({ databaseRowsStore: store });
    const props = [
      { name: 'A', type: 'text', position: 99, config: { evil: true }, id: 'forged' },
      { name: 'a', type: 'text' },
      { name: '__proto__', type: 'text' },
      { name: 'constructor', type: 'text' },
      { name: 'toString', type: 'text' },
      { name: '  padded  ', type: 'checkbox' },
      { name: 'x'.repeat(100), type: 'text' },
    ];
    const propsWithTitle = [...props, { name: 'T', type: 'title' }];
    const body = await api(url, 'alice', 'POST', databasesPath(WS_A), {
      title: ' ',
      properties: propsWithTitle,
      workspace_id: WS_B,
      id: 'forged-db',
      extra: 'ignored',
    });
    expect(body.status).toBe(201);
    const created = body.json() as CreatedDatabaseDto;
    expect(created.title).toBe(' ');
    expect(created.properties).toHaveLength(8);
    expect(created.properties.map((p) => p.name)).toContain('A');
    expect(created.properties.map((p) => p.name)).toContain('a');
    expect(created.properties.map((p) => p.name)).toContain('  padded  ');
    for (const p of created.properties) {
      expect(Object.keys(p).sort()).toEqual(['name', 'position', 'type']);
    }
    expect(Object.keys(created).sort()).toEqual(['dataSourceId', 'id', 'properties', 'title']);

    const maxTitle = await api(url, 'alice', 'POST', databasesPath(WS_A), {
      title: 'd'.repeat(200),
      properties: [
        { name: 'title', type: 'title' },
        ...Array.from({ length: 29 }, (_, i) => ({ name: `p${i}`, type: 'text' })),
      ],
    });
    expect(maxTitle.status).toBe(201);
    expect(maxTitle.json()).toMatchObject({ title: 'd'.repeat(200) });
  });

  it('rejects every invalid create-database body with 400 invalid_body and zero store writes/calls', async () => {
    const inner = createInMemoryDatabaseRowsStore({ createId: makeIds() });
    const { store, calls } = wrapCountingStore(inner);
    const { url } = await startServer({ databaseRowsStore: store });
    const validTitle = { name: 'Name', type: 'title' };
    const validText = { name: 'Body', type: 'text' };

    const otherTypes = PROPERTY_TYPES.filter(
      (t) => t !== 'title' && t !== 'text' && t !== 'number' && t !== 'checkbox',
    );
    expect(otherTypes.length).toBeGreaterThanOrEqual(15);

    const invalidBodies: unknown[] = [
      {},
      { properties: [validTitle] },
      { title: '', properties: [validTitle] },
      { title: 'x'.repeat(201), properties: [validTitle] },
      { title: 123, properties: [validTitle] },
      { title: null, properties: [validTitle] },
      { title: 'bad\u0000title', properties: [validTitle] },
      { title: 'Ok' },
      { title: 'Ok', properties: null },
      { title: 'Ok', properties: 'not-array' },
      { title: 'Ok', properties: {} },
      { title: 'Ok', properties: [] },
      {
        title: 'Ok',
        properties: [
          validTitle,
          ...Array.from({ length: 30 }, (_, i) => ({ name: `n${i}`, type: 'text' })),
        ],
      },
      { title: 'Ok', properties: [null, validTitle] },
      { title: 'Ok', properties: [42, validTitle] },
      { title: 'Ok', properties: ['text', validTitle] },
      { title: 'Ok', properties: [{ type: 'title' }] },
      { title: 'Ok', properties: [{ name: '', type: 'title' }] },
      { title: 'Ok', properties: [{ name: '   ', type: 'title' }] },
      { title: 'Ok', properties: [{ name: '\t\n ', type: 'title' }] },
      { title: 'Ok', properties: [{ name: 'n'.repeat(101), type: 'title' }] },
      { title: 'Ok', properties: [{ name: 'bad\u0000', type: 'title' }] },
      { title: 'Ok', properties: [{ name: 12, type: 'title' }] },
      { title: 'Ok', properties: [{ name: 'Name', type: 'TITLE' }] },
      { title: 'Ok', properties: [{ name: 'Name', type: '' }] },
      { title: 'Ok', properties: [{ name: 'Name', type: 'unknown_type' }] },
      { title: 'Ok', properties: [{ name: 'Name', type: 3 }] },
      { title: 'Ok', properties: [{ name: 'Name', type: null }] },
      {
        title: 'Ok',
        properties: [validText, { name: 'N', type: 'number' }, { name: 'C', type: 'checkbox' }],
      },
      { title: 'Ok', properties: [validTitle, { name: 'Title2', type: 'title' }] },
      {
        title: 'Ok',
        properties: [validTitle, { name: 'T2', type: 'title' }, { name: 'T3', type: 'title' }],
      },
      { title: 'Ok', properties: [validTitle, { name: 'Name', type: 'text' }] },
      { title: 'Ok', properties: [validTitle, { name: 'Name', type: 'title' }] },
      ...otherTypes.map((t) => ({
        title: 'Ok',
        properties: [validTitle, { name: `Prop_${t}`, type: t }],
      })),
    ];

    const before = inner.snapshot();
    for (const bad of invalidBodies) {
      const res = await api(url, 'alice', 'POST', databasesPath(WS_A), bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(errorCode(res)).toBe('invalid_body');
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    expect(calls).toEqual([]);
    expect(inner.snapshot()).toEqual(before);
  });

  it('returns invalid_json and 413 payload_too_large on bad/oversize JSON bodies with zero store calls', async () => {
    const inner = createInMemoryDatabaseRowsStore();
    const { store, calls } = wrapCountingStore(inner);
    const { url } = await startServer({ databaseRowsStore: store });

    for (const raw of ['', '   ', 'not-json', '{broken', '[1,2]', 'null', '42', '"str"']) {
      const res = await api(url, 'alice', 'POST', databasesPath(WS_A), raw);
      expect(res.status).toBe(400);
      expect(errorCode(res)).toBe('invalid_json');
    }

    const huge = JSON.stringify({
      title: 'x'.repeat(1_048_600),
      properties: [{ name: 'T', type: 'title' }],
    });
    const tooBig = await api(url, 'alice', 'POST', databasesPath(WS_A), huge);
    expect(tooBig.status).toBe(413);
    expect(errorCode(tooBig)).toBe('payload_too_large');

    expect(calls).toEqual([]);
  });
});

describe('add row POST .../data-sources/:dataSourceId/rows', () => {
  it('stores a companion database_row page and row, derives page title, allows {} and subsets', async () => {
    const store = createInMemoryDatabaseRowsStore();
    const { url } = await startServer({ databaseRowsStore: store });
    const db = await createDatabaseHttp(url, WS_A);

    const fullInput = { Title: 'Row ten', Body: 'hello', Count: 10, Done: true };
    const r1 = await api(url, 'alice', 'POST', rowsPath(WS_A, db.dataSourceId), {
      values: fullInput,
    });
    expect(r1.status).toBe(201);
    expect(r1.headers.get('cache-control')).toBe('no-store');
    const b1 = asRecord(r1.json());
    expect(Object.keys(b1).sort()).toEqual(['id', 'pageId', 'values']);
    expect(b1['id']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(b1['pageId']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(b1['id']).not.toBe(b1['pageId']);
    expect(b1['values']).toEqual(fullInput);

    const r2 = await api(url, 'alice', 'POST', rowsPath(WS_A, db.dataSourceId), { values: {} });
    expect(r2.status).toBe(201);
    expect((r2.json() as DatabaseRowDto).values).toEqual({});

    const r3 = await api(url, 'alice', 'POST', rowsPath(WS_A, db.dataSourceId), {
      values: { Body: 'no title provided' },
    });
    expect(r3.status).toBe(201);

    const snap = store.snapshot();
    expect(snap.rows).toHaveLength(3);
    expect(snap.pages).toHaveLength(3);
    const pageTitles = snap.pages.map((p) => p.title).sort();
    expect(pageTitles).toEqual(['', '', 'Row ten']);
    for (const p of snap.pages) {
      expect(p.kind).toBe('database_row');
      expect(p.parentId).toBeNull();
      expect(p.workspaceId).toBe(WS_A);
    }
    for (const row of snap.rows) {
      expect(snap.pages.some((p) => p.id === row.pageId && p.id !== row.id)).toBe(true);
      expect(row.dataSourceId).toBe(db.dataSourceId);
    }

    const list = await api(url, 'alice', 'GET', rowsPath(WS_A, db.dataSourceId));
    expect(list.status).toBe(200);
    expect(asRecord(list.json())['rows']).toHaveLength(3);
  });

  it('accepts exact boundary lengths, whitespace-only title of length 1, and special names safely', async () => {
    const store = createInMemoryDatabaseRowsStore();
    const { url } = await startServer({ databaseRowsStore: store });
    const db = await createDatabaseHttp(url, WS_A, [
      { name: 'T', type: 'title' },
      { name: 'txt', type: 'text' },
      { name: 'n', type: 'number' },
    ]);

    const ok1 = await api(url, 'alice', 'POST', rowsPath(WS_A, db.dataSourceId), {
      values: { T: ' ', txt: '', n: 0 },
    });
    expect(ok1.status).toBe(201);
    const ok2 = await api(url, 'alice', 'POST', rowsPath(WS_A, db.dataSourceId), {
      values: { T: 't'.repeat(500), txt: 'x'.repeat(20_000), n: -12.5 },
    });
    expect(ok2.status).toBe(201);

    const special = await api(url, 'alice', 'POST', databasesPath(WS_A), {
      title: 'Special',
      properties: [
        { name: 'title', type: 'title' },
        { name: '__proto__', type: 'text' },
        { name: 'toString', type: 'text' },
        { name: 'constructor', type: 'text' },
        { name: 'toJSON', type: 'text' },
      ],
    });
    expect(special.status).toBe(201);
    const specialDs = (special.json() as CreatedDatabaseDto).dataSourceId;

    const rawBody =
      '{"values":{"__proto__":"proto-value","toString":"ts-value","constructor":"ctor-value","toJSON":"json-value","title":"special ok"}}';
    const specialRow = await api(url, 'alice', 'POST', rowsPath(WS_A, specialDs), rawBody, {
      'content-type': 'application/json',
    });
    expect(specialRow.status).toBe(201);
    expect((specialRow.json() as DatabaseRowDto).values).toEqual(
      Object.fromEntries([
        ['__proto__', 'proto-value'],
        ['toString', 'ts-value'],
        ['constructor', 'ctor-value'],
        ['toJSON', 'json-value'],
        ['title', 'special ok'],
      ]),
    );
    const gotProto = (specialRow.json() as DatabaseRowDto).values;
    expect(gotProto['__proto__']).toBe('proto-value');
  });

  it('returns cloned values so caller/DTO mutations cannot corrupt stored rows', async () => {
    const store = createInMemoryDatabaseRowsStore();
    const { url } = await startServer({ databaseRowsStore: store });
    const db = await createDatabaseHttp(url, WS_A);
    const original = { Title: 'Original', Count: 1 };
    const created = await store.addRow('alice', WS_A, db.dataSourceId, original);
    original['Title'] = 'MUTATED';
    created.values['Count'] = 999;
    (created.values as Record<string, unknown>)['extra'] = true;

    const snap = store.snapshot();
    (snap.rows[0]!.values as Record<string, unknown>)['Title'] = 'SNAP_MUTATED';

    const listed = await store.listRows('alice', WS_A, db.dataSourceId, {});
    expect(listed.rows).toEqual([
      { id: created.id, pageId: created.pageId, values: { Title: 'Original', Count: 1 } },
    ]);
    expect(url).toBeTruthy();
  });

  it('rejects wrong types, NaN/Infinity (direct and 1e400 HTTP), unknown keys, lengths, NUL with zero writes', async () => {
    const inner = createInMemoryDatabaseRowsStore({ createId: makeIds() });
    const { url } = await startServer({ databaseRowsStore: inner });
    const db = await createDatabaseHttp(url, WS_A);

    const otherDb = await createDatabaseHttp(url, WS_A, [
      { name: 'OtherProp', type: 'title' },
      { name: 'Count', type: 'text' },
    ]);
    expect(otherDb.dataSourceId).not.toBe(db.dataSourceId);

    const badValuesHttp: unknown[] = [
      { Count: '5' },
      { Count: '10' },
      { Count: true },
      { Count: null },
      { Done: 'true' },
      { Done: 1 },
      { Done: null },
      { Title: '' },
      { Title: 'x'.repeat(501) },
      { Title: 42 },
      { Body: 'x'.repeat(20_001) },
      { Body: 99 },
      { Body: 'bad\u0000text' },
      { Title: 'bad\u0000title' },
      { Nope: 1 },
      { toString: 'x' },
      { constructor: 'x' },
      Object.fromEntries([['__proto__', 'x']]),
      { OtherProp: 'cross-ds' },
      { Title: 'Valid title', ExtraUnknown: 1 },
    ];

    const baseline = inner.snapshot();
    for (const values of badValuesHttp) {
      const res = await api(url, 'alice', 'POST', rowsPath(WS_A, db.dataSourceId), { values });
      expect(res.status, JSON.stringify(values)).toBe(400);
      expect(errorCode(res)).toBe('invalid_body');
    }

    const infViaHttp = await api(
      url,
      'alice',
      'POST',
      rowsPath(WS_A, db.dataSourceId),
      '{"values":{"Count":1e400}}',
      { 'content-type': 'application/json' },
    );
    expect(infViaHttp.status).toBe(400);
    expect(errorCode(infViaHttp)).toBe('invalid_body');

    for (const values of [
      { Count: NaN },
      { Count: Infinity },
      { Count: -Infinity },
      Object.fromEntries([['__proto__', 'proto']]) as Record<string, unknown>,
    ]) {
      await expect(
        inner.addRow(ALICE_ID, WS_A, db.dataSourceId, values as Record<string, unknown>),
      ).rejects.toMatchObject({ code: 'invalid_body' });
    }

    expect(inner.snapshot()).toEqual(baseline);

    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto['Title'] = 'Null proto ok';
    await expect(inner.addRow(ALICE_ID, WS_A, db.dataSourceId, nullProto)).resolves.toMatchObject({
      values: { Title: 'Null proto ok' },
    });

    expect(inner.snapshot().rows).toHaveLength(baseline.rows.length + 1);
    const afterBadOnly = inner.snapshot();
    expect(afterBadOnly.rows.slice(0, baseline.rows.length)).toEqual(baseline.rows);

    const countBeforeOther = inner.snapshot().rows.length;
    await expect(
      inner.addRow(ALICE_ID, WS_A, otherDb.dataSourceId, { Count: 5 }),
    ).rejects.toMatchObject({ code: 'invalid_body' });
    expect(inner.snapshot().rows).toHaveLength(countBeforeOther);
  });

  it('rejects non-plain-object values containers pre-store (0 store calls) and missing data sources with 404', async () => {
    const inner = createInMemoryDatabaseRowsStore();
    const { store, calls } = wrapCountingStore(inner);
    const { url } = await startServer({ databaseRowsStore: store });
    const db = await createDatabaseHttp(url, WS_A);
    calls.length = 0;

    for (const body of [
      {},
      { values: null },
      { values: [] },
      { values: [1, 2] },
      { values: 42 },
      { values: 'text' },
      { values: true },
    ]) {
      const res = await api(url, 'alice', 'POST', rowsPath(WS_A, db.dataSourceId), body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(errorCode(res)).toBe('invalid_body');
    }
    expect(calls).toEqual([]);

    const missingDs = randomUUID();
    const res404 = await api(url, 'alice', 'POST', rowsPath(WS_A, missingDs), { values: {} });
    expect(res404.status).toBe(404);
    expect(errorCode(res404)).toBe('data_source_not_found');
    expect(calls).toEqual(['addRow']);

    const crossRes = await api(url, 'both', 'POST', rowsPath(WS_A, randomUUID()), { values: {} });
    expect(crossRes.status).toBe(404);
    expect(errorCode(crossRes)).toBe('data_source_not_found');
  });
});

describe('list rows GET .../data-sources/:dataSourceId/rows filtering and SQL safety', () => {
  interface SeedIds {
    dsId: string;
    ids: string[];
  }

  async function seedFilterRows(
    store: DatabaseRowsStore,
  ): Promise<{ ctx: SeedIds; db: CreatedDatabaseDto }> {
    const db = await store.createDatabase(ALICE_ID, WS_A, {
      title: 'Filter DB',
      properties: STANDARD_PROPS,
    });
    const rowsInput: Record<string, unknown>[] = [
      { Title: 'Alpha', Body: 'apple pie', Count: 2, Done: true },
      { Title: 'beta', Body: 'Banana bread', Count: 10, Done: false },
      { Title: 'Gamma 50%_off', Body: 'Discount 50%_off and a%_b', Count: -3.5, Done: true },
      { Title: 'Delta', Body: '50xYoff and axb', Count: 10, Done: false },
      { Title: 'Epsilon', Body: 'a%_b_extra', Done: true },
      { Title: 'Zeta', Body: '', Count: 0, Done: false },
      { Title: 'Eta', Count: 7 },
      { Title: 'Percent % only', Body: 'a%%b', Count: 10.5, Done: true },
    ];
    const ids: string[] = [];
    for (const values of rowsInput) {
      const created = await store.addRow(ALICE_ID, WS_A, db.dataSourceId, values);
      ids.push(created.id);
    }
    return { ctx: { dsId: db.dataSourceId, ids }, db };
  }

  it('supports title/text eq and contains (case-insensitive), numeric gt/eq/lt, checkbox eq', async () => {
    const store = createInMemoryDatabaseRowsStore({ createId: makeIds() });
    const { ctx } = await seedFilterRows(store);
    const { url } = await startServer({ databaseRowsStore: store });

    const query = async (qs: string): Promise<string[]> => {
      const res = await api(url, 'alice', 'GET', `${rowsPath(WS_A, ctx.dsId)}?${qs}`);
      expect(res.status, `${qs}: ${res.text}`).toBe(200);
      const rows = asArray(asRecord(res.json())['rows']) as DatabaseRowDto[];
      for (const r of rows) {
        expect(Object.keys(r).sort()).toEqual(['id', 'pageId', 'values']);
      }
      expect(asArray(asRecord(res.json())['rows']).length).toBe(rows.length);
      return rows.map((r) => r.id);
    };

    expect(await query('filterProp=Title&op=eq&value=Alpha')).toEqual([ctx.ids[0]]);
    expect(await query('filterProp=Title&op=eq&value=alpha')).toEqual([]);
    expect(await query('filterProp=Title&op=contains&value=ALP')).toEqual([ctx.ids[0]]);
    expect(await query('filterProp=Title&op=contains&value=beta')).toEqual([ctx.ids[1]]);

    expect(
      await query(`filterProp=Body&op=eq&value=${encodeURIComponent('Banana bread')}`),
    ).toEqual([ctx.ids[1]]);
    expect(await query('filterProp=Body&op=eq&value=')).toEqual([ctx.ids[5]]);
    const emptyContains = await query('filterProp=Body&op=contains&value=');
    expect(emptyContains.sort()).toEqual(ctx.ids.filter((_, i) => i !== 6).sort());

    expect(await query('filterProp=Count&op=gt&value=2')).toEqual(
      expect.arrayContaining([ctx.ids[1], ctx.ids[3], ctx.ids[6], ctx.ids[7]]),
    );
    expect(await query('filterProp=Count&op=gt&value=2')).toHaveLength(4);
    expect(await query('filterProp=Count&op=eq&value=2')).toEqual([ctx.ids[0]]);
    expect(await query('filterProp=Count&op=eq&value=10')).toEqual([ctx.ids[1], ctx.ids[3]]);
    expect(await query('filterProp=Count&op=lt&value=0')).toEqual([ctx.ids[2]]);
    expect(await query('filterProp=Count&op=gt&value=1e1')).toEqual([ctx.ids[7]]);
    expect(await query('filterProp=Count&op=eq&value=%2B2')).toEqual([ctx.ids[0]]);

    expect(await query('filterProp=Done&op=eq&value=true')).toEqual(
      expect.arrayContaining([ctx.ids[0], ctx.ids[2], ctx.ids[4], ctx.ids[7]]),
    );
    expect(await query('filterProp=Done&op=eq&value=true')).toHaveLength(4);
    expect(await query('filterProp=Done&op=eq&value=false')).toEqual(
      expect.arrayContaining([ctx.ids[1], ctx.ids[3], ctx.ids[5]]),
    );
    expect(await query('filterProp=Done&op=eq&value=false')).toHaveLength(3);
  });

  it("numeric 'gt 2' on rows with 2 and 10 returns 10, never lexicographic '2' vs '10'", async () => {
    const store = createInMemoryDatabaseRowsStore();
    const { url } = await startServer({ databaseRowsStore: store });
    const db = await createDatabaseHttp(url, WS_A, [
      { name: 'Title', type: 'title' },
      { name: 'Count', type: 'number' },
    ]);
    await store.addRow(ALICE_ID, WS_A, db.dataSourceId, { Count: 10 });
    await store.addRow(ALICE_ID, WS_A, db.dataSourceId, { Count: 2 });

    const res = await api(
      url,
      'alice',
      'GET',
      `${rowsPath(WS_A, db.dataSourceId)}?filterProp=Count&op=gt&value=2`,
    );
    expect(res.status).toBe(200);
    const rows = (res.json() as ListRowsResult).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.values).toEqual({ Count: 10 });
  });

  it('treats % and _ in contains filter literally (no SQL wildcard semantics) — pinned pin test', async () => {
    const store = createInMemoryDatabaseRowsStore();
    const { url } = await startServer({ databaseRowsStore: store });
    const db = await createDatabaseHttp(url, WS_A, [
      { name: 'Label', type: 'title' },
      { name: 'Text', type: 'text' },
    ]);
    const labels = ['a%_b', 'a%_b_extra', '%_', '50xYoff', 'axxb', 'ax_b', 'plain'];
    for (const label of labels) {
      await store.addRow(ALICE_ID, WS_A, db.dataSourceId, { Label: label, Text: label });
    }

    const literalPctUnderscore = await api(
      url,
      'alice',
      'GET',
      `${rowsPath(WS_A, db.dataSourceId)}?filterProp=Text&op=contains&value=${encodeURIComponent('%_')}`,
    );
    expect(literalPctUnderscore.status).toBe(200);
    const matchedRows = (literalPctUnderscore.json() as ListRowsResult).rows;
    const matchedLabels = matchedRows.map((r) => r.values['Text']).sort();
    expect(matchedLabels).toEqual(['%_', 'a%_b', 'a%_b_extra']);
    expect(matchedLabels).not.toContain('50xYoff');
    expect(matchedLabels).not.toContain('axxb');

    const onlyPercent = await api(
      url,
      'alice',
      'GET',
      `${rowsPath(WS_A, db.dataSourceId)}?filterProp=Text&op=contains&value=${encodeURIComponent('%')}`,
    );
    expect((onlyPercent.json() as ListRowsResult).rows.map((r) => r.values['Text']).sort()).toEqual(
      ['%_', 'a%_b', 'a%_b_extra'],
    );

    const onlyUnderscore = await api(
      url,
      'alice',
      'GET',
      `${rowsPath(WS_A, db.dataSourceId)}?filterProp=Label&op=contains&value=${encodeURIComponent('_')}`,
    );
    expect(
      (onlyUnderscore.json() as ListRowsResult).rows.map((r) => r.values['Label']).sort(),
    ).toEqual(['%_', 'a%_b', 'a%_b_extra', 'ax_b']);

    const quoteText = await store.createDatabase(ALICE_ID, WS_A, {
      title: 'Quotes',
      properties: [
        { name: 'Q', type: 'text' },
        { name: 'T', type: 'title' },
      ],
    });
    await store.addRow(ALICE_ID, WS_A, quoteText.dataSourceId, { Q: "O'Reilly" });
    const quoted = await api(
      url,
      'alice',
      'GET',
      `${rowsPath(WS_A, quoteText.dataSourceId)}?filterProp=Q&op=eq&value=${encodeURIComponent("O'Reilly")}`,
    );
    expect(quoted.status).toBe(200);
    expect((quoted.json() as ListRowsResult).rows).toHaveLength(1);
  });

  it('rejects invalid pre-store query params with 400 invalid_query and ZERO store calls', async () => {
    const inner = createInMemoryDatabaseRowsStore({ createId: makeIds() });
    const { store, calls } = wrapCountingStore(inner);
    const { url } = await startServer({ databaseRowsStore: store });
    const db = await createDatabaseHttp(url, WS_A);
    calls.length = 0;

    const badQueries = [
      'order=sideways',
      'order=DESC',
      'order=',
      'order=descending',
      'op=neq',
      'op=gte',
      'op=lte',
      'op=EQ',
      'op=',
      'filterProp=Body&op=bad&value=x',
      'op=eq',
      'value=x',
      'op=eq&value=x',
      'filterProp=Body',
      'filterProp=Body&value=x',
      'filterProp=Body&op=eq',
      'filterProp=Body&op=contains&value=a%00b',
    ];
    for (const qs of badQueries) {
      const res = await api(url, 'alice', 'GET', `${rowsPath(WS_A, db.dataSourceId)}?${qs}`);
      expect(res.status, `${qs} -> ${res.text}`).toBe(400);
      expect(errorCode(res), qs).toBe('invalid_query');
    }
    expect(calls).toEqual([]);
  });

  it('rejects property-dependent filter/sort rule violations with 400 invalid_query before row SELECT', async () => {
    const store = createInMemoryDatabaseRowsStore({ createId: makeIds() });
    const { url } = await startServer({ databaseRowsStore: store });
    const db = await createDatabaseHttp(url, WS_A);

    const badQueries = [
      'filterProp=missing&op=eq&value=x',
      'filterProp=&op=eq&value=x',
      'filterProp=Count&op=contains&value=1',
      'filterProp=Count&op=gt&value=abc',
      'filterProp=Count&op=gt&value=',
      'filterProp=Count&op=gt&value=%20',
      'filterProp=Count&op=gt&value=0x10',
      'filterProp=Count&op=gt&value=0b10',
      'filterProp=Count&op=gt&value=0o10',
      'filterProp=Count&op=gt&value=NaN',
      'filterProp=Count&op=gt&value=Infinity',
      'filterProp=Count&op=gt&value=-Infinity',
      'filterProp=Count&op=gt&value=1%2C000',
      'filterProp=Count&op=gt&value=1_000',
      'filterProp=Count&op=gt&value=1e999',
      'filterProp=Count&op=contains&value=x',
      'filterProp=Title&op=gt&value=a',
      'filterProp=Body&op=lt&value=a',
      'filterProp=Done&op=gt&value=true',
      'filterProp=Done&op=contains&value=true',
      'filterProp=Done&op=eq&value=TRUE',
      'filterProp=Done&op=eq&value=1',
      'filterProp=Done&op=eq&value=0',
      'filterProp=Done&op=eq&value=yes',
      'filterProp=Done&op=eq&value=',
      'sortProp=Count',
      'sortProp=Done',
      'sortProp=missing',
      'sortProp=',
      'filterProp=Body&op=eq&value=x&sortProp=Count',
      'filterProp=Body&op=eq&value=x&order=DOWN',
    ];
    for (const qs of badQueries) {
      const res = await api(url, 'alice', 'GET', `${rowsPath(WS_A, db.dataSourceId)}?${qs}`);
      expect(res.status, `${qs} -> ${res.text}`).toBe(400);
      expect(errorCode(res), qs).toBe('invalid_query');
    }
  });
});

describe('list rows sorting, determinism, 200 cap, and empty vs nonexistent data sources', () => {
  it('sorts asc/desc on text and title with r.id ASC tie-break even on desc and NULL placement', async () => {
    const store = createInMemoryDatabaseRowsStore();
    const db = await store.createDatabase(ALICE_ID, WS_A, {
      title: 'Sort DB',
      properties: [
        { name: 'Title', type: 'title' },
        { name: 'Body', type: 'text' },
      ],
    });
    const ds = db.dataSourceId;
    const inserted: Record<string, string> = {};
    for (const [key, body] of [
      ['mid', 'banana'],
      ['t1', 'apple'],
      ['t2', 'apple'],
      ['top', 'cherry'],
    ] as const) {
      const r = await store.addRow(ALICE_ID, WS_A, ds, { Title: body, Body: body });
      inserted[key] = r.id;
    }
    const missing = await store.addRow(ALICE_ID, WS_A, ds, { Title: 'zzz' });
    inserted['missing'] = missing.id;

    const tieIds = [inserted['t1']!, inserted['t2']!].sort();
    const { url } = await startServer({ databaseRowsStore: store });

    for (let run = 0; run < 3; run += 1) {
      const asc = await api(url, 'alice', 'GET', `${rowsPath(WS_A, ds)}?sortProp=Body&order=asc`);
      expect(asc.status).toBe(200);
      const ascIds = (asc.json() as ListRowsResult).rows.map((r) => r.id);
      expect(ascIds).toEqual([tieIds[0], tieIds[1], inserted['mid'], inserted['top'], missing.id]);

      const desc = await api(url, 'alice', 'GET', `${rowsPath(WS_A, ds)}?sortProp=Body&order=desc`);
      expect(desc.status).toBe(200);
      const descIds = (desc.json() as ListRowsResult).rows.map((r) => r.id);
      expect(descIds).toEqual([missing.id, inserted['top'], inserted['mid'], tieIds[0], tieIds[1]]);

      const titleSort = await api(
        url,
        'alice',
        'GET',
        `${rowsPath(WS_A, ds)}?sortProp=Title&order=desc`,
      );
      expect(titleSort.status).toBe(200);

      const defaultOrder = await api(url, 'alice', 'GET', `${rowsPath(WS_A, ds)}`);
      const defaultIds = (defaultOrder.json() as ListRowsResult).rows.map((r) => r.id);
      expect(defaultIds).toEqual([...defaultIds].sort());

      const filterOnly = await api(
        url,
        'alice',
        'GET',
        `${rowsPath(WS_A, ds)}?filterProp=Body&op=contains&value=a`,
      );
      expect(filterOnly.status).toBe(200);
      const fIds = (filterOnly.json() as ListRowsResult).rows.map((r) => r.id);
      expect(fIds).toEqual([...fIds].sort());
      expect(fIds).not.toContain(inserted['top']);

      const filterAndSort = await api(
        url,
        'alice',
        'GET',
        `${rowsPath(WS_A, ds)}?filterProp=Title&op=contains&value=&sortProp=Body&order=desc`,
      );
      expect(filterAndSort.status).toBe(200);
      expect((filterAndSort.json() as ListRowsResult).rows.map((r) => r.id)).toEqual(descIds);
    }
  });

  it('sorts before applying LIMIT 200 (205 rows inserted in reverse order)', async () => {
    const store = createInMemoryDatabaseRowsStore();
    const db = await store.createDatabase(ALICE_ID, WS_A, {
      title: 'Cap DB',
      properties: [
        { name: 'T', type: 'title' },
        { name: 'Label', type: 'text' },
      ],
    });
    const ds = db.dataSourceId;
    for (let i = 204; i >= 0; i -= 1) {
      const label = `row${String(i).padStart(3, '0')}`;
      await store.addRow(ALICE_ID, WS_A, ds, { Label: label });
    }

    const { url } = await startServer({ databaseRowsStore: store });
    const asc = await api(url, 'alice', 'GET', `${rowsPath(WS_A, ds)}?sortProp=Label&order=asc`);
    expect(asc.status).toBe(200);
    const ascLabels = (asc.json() as ListRowsResult).rows.map((r) => r.values['Label']);
    expect(ascLabels).toHaveLength(200);
    expect(ascLabels[0]).toBe('row000');
    expect(ascLabels[199]).toBe('row199');

    const desc = await api(url, 'alice', 'GET', `${rowsPath(WS_A, ds)}?sortProp=Label&order=desc`);
    expect(desc.status).toBe(200);
    const descLabels = (desc.json() as ListRowsResult).rows.map((r) => r.values['Label']);
    expect(descLabels).toHaveLength(200);
    expect(descLabels[0]).toBe('row204');
    expect(descLabels[199]).toBe('row005');

    const noSort = await api(url, 'alice', 'GET', `${rowsPath(WS_A, ds)}?limit=1`);
    const noSortRows = (noSort.json() as ListRowsResult).rows;
    expect(noSortRows).toHaveLength(MAX_ROWS_LIMIT);
    const ids = noSortRows.map((r) => r.id);
    expect(ids).toEqual([...ids].sort());
  });

  it('distinguishes existing data source with zero rows / zero matches (200) from nonexistent (404)', async () => {
    const { url } = await startServer();
    const db = await createDatabaseHttp(url, WS_A);
    const path = rowsPath(WS_A, db.dataSourceId);

    const empty = await api(url, 'alice', 'GET', path);
    expect(empty.status).toBe(200);
    expect(empty.json()).toEqual({ rows: [] });
    expect(Object.keys(asRecord(empty.json()))).toEqual(['rows']);

    await createDatabaseHttp(url, WS_A, STANDARD_PROPS, 'Another');
    const noMatch = await api(
      url,
      'alice',
      'GET',
      `${path}?filterProp=Title&op=eq&value=${encodeURIComponent('does-not-exist')}`,
    );
    expect(noMatch.status).toBe(200);
    expect(noMatch.json()).toEqual({ rows: [] });

    const missing = await api(url, 'alice', 'GET', rowsPath(WS_A, randomUUID()));
    expect(missing.status).toBe(404);
    expect(errorCode(missing)).toBe('data_source_not_found');
  });
});

describe('tenancy isolation, 401/400/405/CORS rules, and store seam defaults', () => {
  it('enforces non-member 404, member-of-both foreign DS 404, nonexistent workspace 404 with zero leaks or writes', async () => {
    const inner = createInMemoryDatabaseRowsStore({
      createId: makeIds(),
      workspaces: [
        { id: WS_A, memberIds: [ALICE_ID, BOTH_ID] },
        { id: WS_B, memberIds: [BOB_ID, BOTH_ID] },
      ],
    });
    const { url } = await startServer({ databaseRowsStore: inner });

    const dbA = await createDatabaseHttp(
      url,
      WS_A,
      [
        { name: 'Title', type: 'title' },
        { name: 'Body', type: 'text' },
      ],
      'DB A',
    );
    const dbB = await createDatabaseHttp(
      url,
      WS_B,
      [
        { name: 'Title', type: 'title' },
        { name: 'Body', type: 'text' },
      ],
      'DB B',
      'bob',
    );
    await inner.addRow(ALICE_ID, WS_A, dbA.dataSourceId, { Title: 'WS_A_SECRET_MARKER' });
    await inner.addRow(BOB_ID, WS_B, dbB.dataSourceId, { Title: 'WS_B_SECRET_MARKER' });

    const snapBefore = inner.snapshot();

    for (const user of ['bob', 'charlie']) {
      const getA = await api(url, user, 'GET', rowsPath(WS_A, dbA.dataSourceId));
      expect(getA.status).toBe(404);
      expect(errorCode(getA)).toBe('workspace_not_found');
      expect(getA.text).not.toContain('WS_A_SECRET_MARKER');

      const postA = await api(url, user, 'POST', rowsPath(WS_A, dbA.dataSourceId), {
        values: { Title: 'attack' },
      });
      expect(postA.status).toBe(404);
      expect(postA.text).not.toContain('WS_A_SECRET_MARKER');

      const createA = await api(url, user, 'POST', databasesPath(WS_A), {
        title: 'Evil DB',
        properties: [{ name: 'T', type: 'title' }],
      });
      expect(createA.status).toBe(404);
      expect(errorCode(createA)).toBe('workspace_not_found');
    }

    const crossMemberGet = await api(url, 'both', 'GET', rowsPath(WS_A, dbB.dataSourceId));
    expect(crossMemberGet.status).toBe(404);
    expect(errorCode(crossMemberGet)).toBe('data_source_not_found');
    expect(crossMemberGet.text).not.toContain('WS_B_SECRET_MARKER');

    const crossMemberPost = await api(url, 'both', 'POST', rowsPath(WS_A, dbB.dataSourceId), {
      values: { Title: 'cross' },
    });
    expect(crossMemberPost.status).toBe(404);
    expect(crossMemberPost.text).not.toContain('WS_B_SECRET_MARKER');

    const bothOwnB = await api(url, 'both', 'GET', rowsPath(WS_B, dbB.dataSourceId));
    expect(bothOwnB.status).toBe(200);

    const nonExistWs = randomUUID();
    for (const req of [
      api(url, 'alice', 'POST', databasesPath(nonExistWs), {
        title: 'x',
        properties: [{ name: 'T', type: 'title' }],
      }),
      api(url, 'alice', 'POST', rowsPath(nonExistWs, dbA.dataSourceId), { values: {} }),
      api(url, 'alice', 'GET', rowsPath(nonExistWs, dbA.dataSourceId)),
    ]) {
      const res = await req;
      expect(res.status).toBe(404);
      expect(errorCode(res)).toBe('workspace_not_found');
    }

    const positiveBob = await api(url, 'bob', 'GET', rowsPath(WS_B, dbB.dataSourceId));
    expect(positiveBob.status).toBe(200);
    expect(positiveBob.text).toContain('WS_B_SECRET_MARKER');
    const positiveAlice = await api(url, 'alice', 'GET', rowsPath(WS_A, dbA.dataSourceId));
    expect(positiveAlice.status).toBe(200);
    expect(positiveAlice.text).toContain('WS_A_SECRET_MARKER');
    expect(positiveAlice.text).not.toContain('WS_B_SECRET_MARKER');

    expect(inner.snapshot()).toEqual(snapBefore);
  });

  it('enforces membership and UUID checks on direct in-memory store calls with seeds too', async () => {
    const store = createInMemoryDatabaseRowsStore({
      workspaces: [
        { id: WS_A, memberIds: [ALICE_ID] },
        { id: WS_B, memberIds: [BOB_ID] },
      ],
    });
    const dbA = await store.createDatabase(ALICE_ID, WS_A, {
      title: 'Direct A',
      properties: [{ name: 'T', type: 'title' }],
    });
    await expect(
      store.createDatabase(BOB_ID, WS_A, {
        title: 'Deny',
        properties: [{ name: 'T', type: 'title' }],
      }),
    ).rejects.toMatchObject({ code: 'workspace_not_found' });
    await expect(store.listRows(BOB_ID, WS_A, dbA.dataSourceId, {})).rejects.toBeInstanceOf(
      NotNoteError,
    );
    await expect(store.addRow(BOB_ID, WS_A, dbA.dataSourceId, {})).rejects.toMatchObject({
      code: 'workspace_not_found',
    });
    await expect(store.listRows(ALICE_ID, 'not-uuid', dbA.dataSourceId, {})).rejects.toMatchObject({
      code: 'invalid_workspace_id',
    });
    await expect(store.listRows(ALICE_ID, WS_A, 'not-uuid', {})).rejects.toMatchObject({
      code: 'invalid_data_source_id',
    });

    const bare = createInMemoryDatabaseRowsStore();
    await expect(bare.listRows('anyone', WS_A, randomUUID(), {})).rejects.toMatchObject({
      code: 'data_source_not_found',
    });
  });

  it('default createApiServer with no options uses fail-closed membership checks (404 on random workspace)', async () => {
    const server = createApiServer();
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no addr');
    const url = `http://127.0.0.1:${address.port}`;
    const res = await api(url, 'alice', 'POST', databasesPath(randomUUID()), {
      title: 'x',
      properties: [{ name: 'T', type: 'title' }],
    });
    expect(res.status).toBe(404);
    expect(errorCode(res)).toBe('workspace_not_found');
  });

  it('returns 401 invalid_token before 405, UUID, and store on bad or missing bearer tokens', async () => {
    const inner = createInMemoryDatabaseRowsStore();
    const { store, calls } = wrapCountingStore(inner);
    const { url } = await startServer({ databaseRowsStore: store });

    const badTokens: (string | undefined)[] = [
      undefined,
      'Basic abc',
      'Bearer wrongprefix:alice',
      'Bearer STUB:alice',
      'bearer ',
      'not-a-bearer',
      'Bearer',
    ];
    for (const tok of badTokens) {
      const headers: Record<string, string> = {};
      if (tok !== undefined) headers['authorization'] = tok;
      const res = await rawNodeRequest(`${url}/v1/workspaces/not-a-uuid/databases`, {
        method: 'GET',
        headers,
      });
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');

      const postHeaders: Record<string, string> = { 'content-type': 'application/json' };
      if (tok !== undefined) postHeaders['authorization'] = tok;
      const postRes = await rawNodeRequest(`${url}${databasesPath('bad-uuid')}`, {
        method: 'POST',
        headers: postHeaders,
        body: '{"bad":1}',
      });
      expect(postRes.status).toBe(401);
      expect(postRes.headers['www-authenticate']).toBe('Bearer');
      expect(JSON.parse(postRes.text).error.code).toBe('invalid_token');
    }

    const wrongMethodNoAuth = await rawNodeRequest(`${url}${rowsPath('not-uuid', 'bad')}`, {
      method: 'DELETE',
      headers: {},
    });
    expect(wrongMethodNoAuth.status).toBe(401);
    expect(wrongMethodNoAuth.headers['connection']).toBe('close');
    expect(wrongMethodNoAuth.headers['www-authenticate']).toBe('Bearer');

    expect(calls).toEqual([]);
  });

  it('rejects duplicate Authorization header lines with 401 before store', async () => {
    const inner = createInMemoryDatabaseRowsStore();
    const { store, calls } = wrapCountingStore(inner);
    const { url } = await startServer({ databaseRowsStore: store });
    const target = new URL(`${url}${rowsPath(WS_A, randomUUID())}`);
    const rawResponse = await new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: target.hostname, port: Number(target.port) }, () => {
        socket.write(
          `GET ${target.pathname} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer stub:alice\r\nAuthorization: Bearer stub:bob\r\nConnection: close\r\n\r\n`,
        );
      });
      let text = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        text += chunk;
      });
      socket.on('end', () => resolve(text));
      socket.on('error', reject);
    });
    expect(rawResponse.startsWith('HTTP/1.1 401')).toBe(true);
    expect(rawResponse.toLowerCase()).toContain('www-authenticate: bearer');
    expect(rawResponse).toContain('"code":"invalid_token"');
    expect(calls).toEqual([]);
  });

  it('returns 400 on malformed path UUIDs before store and 405 with correct Allow headers', async () => {
    const inner = createInMemoryDatabaseRowsStore();
    const { store, calls } = wrapCountingStore(inner);
    const { url } = await startServer({ databaseRowsStore: store });

    const badWs1 = await api(url, 'alice', 'POST', databasesPath('not-a-uuid'), {
      title: 'T',
      properties: [{ name: 'T', type: 'title' }],
    });
    expect(badWs1.status).toBe(400);
    expect(errorCode(badWs1)).toBe('invalid_workspace_id');

    const badDsGet = await api(url, 'alice', 'GET', rowsPath(WS_A, 'bad-ds'));
    expect(badDsGet.status).toBe(400);
    expect(errorCode(badDsGet)).toBe('invalid_data_source_id');

    const badDsPost = await api(url, 'alice', 'POST', rowsPath(WS_A, 'bad-ds'), { values: {} });
    expect(badDsPost.status).toBe(400);
    expect(errorCode(badDsPost)).toBe('invalid_data_source_id');

    const badPct = await rawNodeRequest(`${url}/v1/workspaces/${WS_A}/data-sources/%ZZ/rows`, {
      method: 'GET',
      headers: { authorization: 'Bearer stub:alice' },
    });
    expect(badPct.status).toBe(400);
    expect(
      errorCode({
        status: 400,
        headers: new Headers(),
        text: badPct.text,
        json: () => JSON.parse(badPct.text),
      }),
    ).toBe('invalid_body');

    expect(calls).toEqual([]);

    const getDatabases = await api(url, 'alice', 'GET', databasesPath(WS_A));
    expect(getDatabases.status).toBe(405);
    expect(getDatabases.headers.get('allow')).toBe('POST');
    expect(errorCode(getDatabases)).toBe('method_not_allowed');

    const delRows = await api(url, 'alice', 'DELETE', rowsPath(WS_A, randomUUID()));
    expect(delRows.status).toBe(405);
    expect(delRows.headers.get('allow')).toBe('GET, POST');

    const putRows = await api(url, 'alice', 'PUT', rowsPath(WS_A, randomUUID()), {});
    expect(putRows.status).toBe(405);
    expect(putRows.headers.get('allow')).toBe('GET, POST');

    const authedBadMethodNoStore = await api(url, 'alice', 'PATCH', databasesPath('not-uuid'), {});
    expect(authedBadMethodNoStore.status).toBe(405);
    expect(calls).toEqual([]);
  });

  it('handles CORS preflights on new routes without auth or store calls', async () => {
    const inner = createInMemoryDatabaseRowsStore();
    const { store, calls } = wrapCountingStore(inner);
    const { url } = await startServer({ databaseRowsStore: store, corsOrigin: ORIGIN });
    const dsId = randomUUID();

    for (const [path, method, expectedAllow] of [
      [databasesPath(WS_A), 'POST', 'POST'],
      [rowsPath(WS_A, dsId), 'GET', 'GET, POST'],
      [rowsPath(WS_A, dsId), 'POST', 'GET, POST'],
    ] as const) {
      const res = await fetch(`${url}${path}`, {
        method: 'OPTIONS',
        headers: { origin: ORIGIN, 'access-control-request-method': method },
      });
      await res.text();
      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-methods')).toBe(expectedAllow);
    }

    const nonMatch = await fetch(`${url}${databasesPath(WS_A)}`, {
      method: 'OPTIONS',
      headers: { origin: ORIGIN, 'access-control-request-method': 'DELETE' },
    });
    await nonMatch.text();
    expect(nonMatch.status).toBe(405);
    expect(nonMatch.headers.get('allow')).toBe('POST');
    expect(nonMatch.headers.get('access-control-allow-methods')).toBeNull();

    expect(calls).toEqual([]);
  });

  it('respects explicitly injected databaseRowsStore option on createApiServer', async () => {
    const calls: string[] = [];
    const custom: DatabaseRowsStore = {
      async createDatabase(_userId, workspaceId, input): Promise<CreatedDatabaseDto> {
        calls.push(`create:${workspaceId}:${input.title}`);
        return {
          id: randomUUID(),
          dataSourceId: randomUUID(),
          title: input.title,
          properties: [{ name: 'T', type: 'title', position: 0 }],
        };
      },
      async addRow(_userId, workspaceId, dataSourceId, values): Promise<DatabaseRowDto> {
        calls.push(`add:${workspaceId}:${dataSourceId}:${JSON.stringify(values)}`);
        return { id: randomUUID(), pageId: randomUUID(), values };
      },
      async listRows(): Promise<ListRowsResult> {
        calls.push('list');
        return { rows: [] };
      },
    };
    const { url } = await startServer({ databaseRowsStore: custom });
    const db = await api(url, 'bob', 'POST', databasesPath(WS_A), {
      title: 'Custom DB',
      properties: [{ name: 'T', type: 'title' }],
    });
    expect(db.status).toBe(201);
    const dsId = (db.json() as CreatedDatabaseDto).dataSourceId;
    const row = await api(url, 'bob', 'POST', rowsPath(WS_A, dsId), { values: { T: 'custom' } });
    expect(row.status).toBe(201);
    const list = await api(url, 'bob', 'GET', rowsPath(WS_A, dsId));
    expect(list.status).toBe(200);
    expect(calls).toHaveLength(3);
  });

  it('runServer uses in-memory default with membership checker when DATABASE_URL unset and stops cleanly on SIGTERM', async () => {
    const signals = new EventEmitter();
    const stdout = {
      text: '',
      write(chunk: string) {
        this.text += chunk;
      },
    };
    const stderr = {
      text: '',
      write(chunk: string) {
        this.text += chunk;
      },
    };
    const exitPromise = runServer({
      env: { API_HOST: '127.0.0.1', API_PORT: '0' },
      signals,
      stdout,
      stderr,
    });
    cleanups.push(async () => {
      if (signals.eventNames().length > 0) signals.emit('SIGTERM');
      await exitPromise.catch(() => undefined);
    });
    await vi.waitFor(() => expect(stdout.text).toContain('Listening on'), { interval: 5 });
    const baseUrl = /Listening on (http:\/\/[^\s]+)/.exec(stdout.text)?.[1] ?? '';
    expect(baseUrl).not.toBe('');

    const wsRes = await api(baseUrl, 'alice', 'POST', '/v1/workspaces', {
      name: 'Alice WS',
      slug: `alice-ws-${randomUUID().slice(0, 8)}`,
    });
    expect(wsRes.status).toBe(201);
    const wsId = (wsRes.json() as { id: string }).id;

    const db = await createDatabaseHttp(baseUrl, wsId, STANDARD_PROPS, 'Run DB');
    const added = await api(baseUrl, 'alice', 'POST', rowsPath(wsId, db.dataSourceId), {
      values: { Title: 'E2E row', Count: 42 },
    });
    expect(added.status).toBe(201);
    const listed = await api(
      baseUrl,
      'alice',
      'GET',
      `${rowsPath(wsId, db.dataSourceId)}?filterProp=Count&op=gt&value=40`,
    );
    expect(listed.status).toBe(200);
    expect((listed.json() as ListRowsResult).rows).toHaveLength(1);

    const bobDenied = await api(baseUrl, 'bob', 'GET', rowsPath(wsId, db.dataSourceId));
    expect(bobDenied.status).toBe(404);

    signals.emit('SIGTERM');
    expect(await exitPromise).toBe(0);
    expect(stderr.text).toBe('');
    expect(signals.eventNames()).toEqual([]);
  });
});

describe('buildListRowsSql pure builder', () => {
  const BASE =
    'SELECT r.id, r.page_id, r.values FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2';

  it('builds fixed literal SQL with compact parameters for every filter/sort combination', () => {
    const none = buildListRowsSql(WS_A, WS_B, {});
    expect(none.sql).toBe(`${BASE} ORDER BY r.id ASC LIMIT 200`);
    expect(none.params).toEqual([WS_A, WS_B]);

    const sortOnlyAsc = buildListRowsSql(WS_A, WS_B, { sort: { prop: 'Body', order: 'asc' } });
    expect(sortOnlyAsc.sql).toBe(`${BASE} ORDER BY (r.values ->> $3) ASC, r.id ASC LIMIT 200`);
    expect(sortOnlyAsc.params).toEqual([WS_A, WS_B, 'Body']);

    const sortOnlyDesc = buildListRowsSql(WS_A, WS_B, { sort: { prop: 'Body', order: 'desc' } });
    expect(sortOnlyDesc.sql).toBe(`${BASE} ORDER BY (r.values ->> $3) DESC, r.id ASC LIMIT 200`);
    expect(sortOnlyDesc.params).toEqual([WS_A, WS_B, 'Body']);

    const cases: {
      filter: Parameters<typeof buildListRowsSql>[2]['filter'];
      fragment: string;
      operand: unknown;
    }[] = [
      {
        filter: { prop: 'Body', kind: 'text_eq', value: 'x' },
        fragment: '(r.values ->> $3) = $4',
        operand: 'x',
      },
      {
        filter: { prop: 'Body', kind: 'text_contains', value: '%_' },
        fragment: 'position(lower($4) in lower(r.values ->> $3)) > 0',
        operand: '%_',
      },
      {
        filter: { prop: 'N', kind: 'number_eq', value: 2.5 },
        fragment: "jsonb_typeof(r.values -> $3) = 'number' AND (r.values ->> $3)::numeric = $4",
        operand: '2.5',
      },
      {
        filter: { prop: 'N', kind: 'number_gt', value: 10 },
        fragment: "jsonb_typeof(r.values -> $3) = 'number' AND (r.values ->> $3)::numeric > $4",
        operand: '10',
      },
      {
        filter: { prop: 'N', kind: 'number_lt', value: -1 },
        fragment: "jsonb_typeof(r.values -> $3) = 'number' AND (r.values ->> $3)::numeric < $4",
        operand: '-1',
      },
      {
        filter: { prop: 'B', kind: 'boolean_eq', value: 'true' },
        fragment: "jsonb_typeof(r.values -> $3) = 'boolean' AND (r.values ->> $3) = $4",
        operand: 'true',
      },
    ];
    for (const c of cases) {
      const filterOnly = buildListRowsSql(WS_A, WS_B, { filter: c.filter! });
      expect(filterOnly.sql).toBe(`${BASE} AND ${c.fragment} ORDER BY r.id ASC LIMIT 200`);
      expect(filterOnly.params).toEqual([WS_A, WS_B, c.filter!.prop, c.operand]);
      expect(filterOnly.sql).not.toContain('ILIKE');
      expect(filterOnly.sql).not.toContain('LIKE');

      const bothAsc = buildListRowsSql(WS_A, WS_B, {
        filter: c.filter,
        sort: { prop: 'Title', order: 'asc' },
      });
      expect(bothAsc.sql).toBe(
        `${BASE} AND ${c.fragment} ORDER BY (r.values ->> $5) ASC, r.id ASC LIMIT 200`,
      );
      expect(bothAsc.params).toEqual([WS_A, WS_B, c.filter!.prop, c.operand, 'Title']);

      const bothDesc = buildListRowsSql(WS_A, WS_B, {
        filter: c.filter,
        sort: { prop: 'Title', order: 'desc' },
      });
      expect(bothDesc.sql).toBe(
        `${BASE} AND ${c.fragment} ORDER BY (r.values ->> $5) DESC, r.id ASC LIMIT 200`,
      );
      expect(bothDesc.params).toEqual([WS_A, WS_B, c.filter!.prop, c.operand, 'Title']);
    }

    const evilProp = 'Body) OR 1=1 --';
    const evil = buildListRowsSql(WS_A, WS_B, {
      filter: { prop: evilProp, kind: 'text_eq', value: evilProp },
    });
    expect(evil.sql).not.toContain(evilProp);
    expect(evil.params).toEqual([WS_A, WS_B, evilProp, evilProp]);
  });
});
