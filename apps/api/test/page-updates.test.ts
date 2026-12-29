import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import { NotNoteError } from '@notnote/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import { createInMemoryPageUpdatesStore } from '../src/in-memory-page-updates-store';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import {
  DEFAULT_PAGE_UPDATE_LIMIT,
  INSERT_UPDATE_BASE64_MESSAGE,
  MAX_BIGINT_SEQ,
  MAX_PAGE_UPDATE_BASE64_CHARS,
  MAX_PAGE_UPDATE_BYTES,
  MAX_PAGE_UPDATE_LIMIT,
  decodePageUpdateBase64,
  parsePageUpdateAfterSeq,
  parsePageUpdateLimit,
  toReplayReply,
  type PageUpdatesStore,
} from '../src/page-updates';
import type { WorkspacePageStore } from '../src/repository';
import { createApiServer, runServer, type ApiServerOptions, type Environment } from '../src/server';

interface TestContext {
  readonly url: string;
  readonly port: number;
  readonly server: Server;
}

interface ApiResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

const cleanups: (() => Promise<unknown> | void)[] = [];
const rawSockets = new Set<Socket>();

afterEach(async () => {
  for (const socket of rawSockets) {
    socket.destroy();
  }
  rawSockets.clear();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  vi.restoreAllMocks();
});

async function startServer(options: ApiServerOptions = {}): Promise<TestContext> {
  const server = createApiServer(options);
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
  return { url: `http://127.0.0.1:${address.port}`, port: address.port, server };
}

async function api(
  ctx: { url: string },
  user: string | undefined,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<ApiResponse> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (user !== undefined) {
    headers['authorization'] = `Bearer stub:${user}`;
  }
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${ctx.url}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text };
}

function asRecord(value: unknown): Record<string, unknown> {
  expect(typeof value === 'object' && value !== null && !Array.isArray(value)).toBe(true);
  return value as Record<string, unknown>;
}

function expectErrorEnvelope(text: string): { code: string; message: string } {
  const body = asRecord(JSON.parse(text));
  expect(Object.keys(body)).toEqual(['error']);
  const error = asRecord(body['error']);
  expect(typeof error['code']).toBe('string');
  expect(typeof error['message']).toBe('string');
  return { code: error['code'] as string, message: error['message'] as string };
}

interface AppendBody {
  readonly seq: string;
  readonly createdAt: string;
}

interface ReplayItemBody {
  readonly seq: string;
  readonly update: string;
  readonly createdAt: string;
}

function readAppendBody(text: string): AppendBody {
  const obj = asRecord(JSON.parse(text));
  expect(Object.keys(obj).sort()).toEqual(['createdAt', 'seq']);
  expect(typeof obj['seq']).toBe('string');
  expect(typeof obj['createdAt']).toBe('string');
  const createdAt = obj['createdAt'] as string;
  expect(new Date(createdAt).toISOString()).toBe(createdAt);
  return { seq: obj['seq'] as string, createdAt };
}

function readReplayBody(text: string): {
  updates: ReplayItemBody[];
  nextAfterSeq: string;
} {
  const obj = asRecord(JSON.parse(text));
  expect(Object.keys(obj).sort()).toEqual(['nextAfterSeq', 'updates']);
  expect(typeof obj['nextAfterSeq']).toBe('string');
  const rawItems = obj['updates'];
  expect(Array.isArray(rawItems)).toBe(true);
  const updates = (rawItems as unknown[]).map((entry) => {
    const item = asRecord(entry);
    expect(Object.keys(item).sort()).toEqual(['createdAt', 'seq', 'update']);
    expect(typeof item['seq']).toBe('string');
    expect(typeof item['update']).toBe('string');
    expect(typeof item['createdAt']).toBe('string');
    return {
      seq: item['seq'] as string,
      update: item['update'] as string,
      createdAt: item['createdAt'] as string,
    };
  });
  return { updates, nextAfterSeq: obj['nextAfterSeq'] as string };
}

function captureDomainError(run: () => unknown): { code: string; message: string } {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(NotNoteError);
    if (error instanceof NotNoteError) {
      return { code: error.code, message: error.message };
    }
  }
  throw new Error('Expected NotNoteError to be thrown');
}

function makeSpyUpdates(inner: PageUpdatesStore) {
  const counts = { append: 0, replay: 0 };
  const calls: { method: 'append' | 'replay'; args: unknown[] }[] = [];
  const store: PageUpdatesStore = {
    async append(userId, workspaceId, pageId, update) {
      counts.append += 1;
      calls.push({ method: 'append', args: [userId, workspaceId, pageId, update] });
      return inner.append(userId, workspaceId, pageId, update);
    },
    async replay(userId, workspaceId, pageId, afterSeq, limit) {
      counts.replay += 1;
      calls.push({ method: 'replay', args: [userId, workspaceId, pageId, afterSeq, limit] });
      return inner.replay(userId, workspaceId, pageId, afterSeq, limit);
    },
  };
  return {
    store,
    counts,
    calls,
    reset() {
      counts.append = 0;
      counts.replay = 0;
      calls.length = 0;
    },
  };
}

function makeSpyWorkspace(inner: WorkspacePageStore) {
  const state = { calls: 0 };
  const store: WorkspacePageStore = {
    async listWorkspaces(userId) {
      state.calls += 1;
      return inner.listWorkspaces(userId);
    },
    async createWorkspace(userId, input) {
      state.calls += 1;
      return inner.createWorkspace(userId, input);
    },
    async listPages(userId, workspaceId) {
      state.calls += 1;
      return inner.listPages(userId, workspaceId);
    },
    async createPage(userId, workspaceId, input) {
      state.calls += 1;
      return inner.createPage(userId, workspaceId, input);
    },
    async updatePage(userId, pageId, patch) {
      state.calls += 1;
      return inner.updatePage(userId, pageId, patch);
    },
    async deletePage(userId, pageId) {
      state.calls += 1;
      return inner.deletePage(userId, pageId);
    },
  };
  return {
    store,
    state,
    reset() {
      state.calls = 0;
    },
  };
}

function accessCheckerFor(store: WorkspacePageStore) {
  return async (userId: string, workspaceId: string, pageId: string): Promise<void> => {
    const pages = await store.listPages(userId, workspaceId);
    if (!pages.some((page) => page.id.toLowerCase() === pageId.toLowerCase())) {
      throw new NotNoteError('page_not_found', 'Page not found');
    }
  };
}

function updatesPath(workspaceId: string, pageId: string): string {
  return `/v1/workspaces/${workspaceId}/pages/${pageId}/updates`;
}

function readIdBody(text: string): { id: string } {
  const obj = asRecord(JSON.parse(text));
  expect(typeof obj['id']).toBe('string');
  return { id: obj['id'] as string };
}

async function createWorkspaceOverHttp(
  ctx: { url: string },
  user: string,
  name: string,
  slug: string,
): Promise<{ id: string }> {
  const res = await api(ctx, user, 'POST', '/v1/workspaces', { name, slug });
  expect(res.status).toBe(201);
  return readIdBody(res.text);
}

async function createPageOverHttp(
  ctx: { url: string },
  user: string,
  workspaceId: string,
  title: string,
): Promise<{ id: string }> {
  const res = await api(ctx, user, 'POST', `/v1/workspaces/${workspaceId}/pages`, { title });
  expect(res.status).toBe(201);
  return readIdBody(res.text);
}

function makeIds() {
  let counter = 1;
  return () => `00000000-0000-4000-8000-${String(counter++).padStart(12, '0')}`;
}

describe('page update pure validators and constants', () => {
  it('exports exact pinned constants', () => {
    expect(MAX_PAGE_UPDATE_BYTES).toBe(1_048_576);
    expect(MAX_PAGE_UPDATE_BASE64_CHARS).toBe(1_398_104);
    expect(DEFAULT_PAGE_UPDATE_LIMIT).toBe(500);
    expect(MAX_PAGE_UPDATE_LIMIT).toBe(2_000);
    expect(MAX_BIGINT_SEQ).toBe(BigInt('9223372036854775807'));
  });

  it('accepts canonical standard base64 for 1 byte, symbols, all 256 bytes, and exact 1 MiB', () => {
    const samples: Buffer[] = [
      Buffer.from([0]),
      Buffer.from([0xfb, 0xef]),
      Buffer.from('hello', 'utf8'),
      Buffer.from(Array.from({ length: 256 }, (_, index) => index)),
      Buffer.alloc(1_048_576, 7),
    ];
    for (const sample of samples) {
      const encoded = sample.toString('base64');
      const decoded = decodePageUpdateBase64(encoded);
      expect(Buffer.isBuffer(decoded)).toBe(true);
      expect(decoded.equals(sample)).toBe(true);
    }
    expect(decodePageUpdateBase64('AA==').length).toBe(1);
    expect(decodePageUpdateBase64('++8=').toString('hex')).toBe('fbef');
    expect(decodePageUpdateBase64('AAA=').length).toBe(2);
    expect(decodePageUpdateBase64('AAAA').length).toBe(3);
    expect(decodePageUpdateBase64('aGVsbG8=').toString('utf8')).toBe('hello');
  });

  const invalidBase64Inputs: { name: string; value: unknown }[] = [
    { name: 'undefined', value: undefined },
    { name: 'null', value: null },
    { name: 'number', value: 123 },
    { name: 'boolean', value: true },
    { name: 'object', value: {} },
    { name: 'array', value: [] },
    { name: 'empty string', value: '' },
    { name: '1 char', value: 'A' },
    { name: '2 chars', value: 'AA' },
    { name: '3 chars', value: 'AAA' },
    { name: 'unpadded hello', value: 'aGVsbG8' },
    { name: 'over-padded hello', value: 'aGVsbG8==' },
    { name: 'over-padded 4', value: 'AAAA=' },
    { name: 'extra padding 6', value: 'AAAA==' },
    { name: 'non-zero pad bits AB==', value: 'AB==' },
    { name: 'non-zero pad bits ZE==', value: 'ZE==' },
    { name: 'base64url mixed', value: 'a-b_c==' },
    {
      name: 'base64url dash for plus',
      value: Buffer.from([0xfb, 0xef]).toString('base64').replace(/\+/g, '-'),
    },
    { name: 'embedded newline', value: 'Zm9v\nYmFy' },
    { name: 'embedded space', value: 'Zm9v YmFy' },
    { name: 'trailing newline', value: 'AA==\n' },
    { name: 'only padding', value: '====' },
    { name: 'three padding', value: 'A===' },
    { name: 'inner padding', value: 'AA=A' },
    { name: 'bang chars', value: '!!!!' },
    { name: '1 MiB plus 1 byte', value: Buffer.alloc(1_048_577, 7).toString('base64') },
    {
      name: '1 MiB plus 1024 bytes',
      value: Buffer.alloc(1_048_576 + 1024, 7).toString('base64'),
    },
  ];

  for (const entry of invalidBase64Inputs) {
    it(`decodePageUpdateBase64 rejects ${entry.name} with invalid_body`, () => {
      const err = captureDomainError(() => decodePageUpdateBase64(entry.value));
      expect(err.code).toBe('invalid_body');
      expect(err.message).toBe(INSERT_UPDATE_BASE64_MESSAGE);
    });
  }

  it('parsePageUpdateAfterSeq accepts omitted, zero, leading zeros, and bigint max', () => {
    expect(parsePageUpdateAfterSeq(null)).toBe('0');
    expect(parsePageUpdateAfterSeq('0')).toBe('0');
    expect(parsePageUpdateAfterSeq('007')).toBe('7');
    expect(parsePageUpdateAfterSeq('9223372036854775807')).toBe('9223372036854775807');
  });

  for (const raw of [
    '',
    '-1',
    '-0',
    '+1',
    ' 1',
    '1 ',
    '1.0',
    '1.5',
    '1e2',
    '0x10',
    'abc',
    'NaN',
    'Infinity',
    '9223372036854775808',
  ]) {
    it(`parsePageUpdateAfterSeq rejects ${JSON.stringify(raw)} with invalid_query`, () => {
      expect(captureDomainError(() => parsePageUpdateAfterSeq(raw)).code).toBe('invalid_query');
    });
  }

  it('parsePageUpdateLimit accepts omitted, bounds, and leading zeros as numbers', () => {
    expect(parsePageUpdateLimit(null)).toBe(500);
    expect(typeof parsePageUpdateLimit(null)).toBe('number');
    expect(parsePageUpdateLimit('1')).toBe(1);
    expect(parsePageUpdateLimit('005')).toBe(5);
    expect(parsePageUpdateLimit('2000')).toBe(2000);
  });

  for (const raw of [
    '',
    '0',
    '000',
    '-1',
    '2001',
    '999999999999999999999',
    '1.0',
    '1.5',
    '1e3',
    '0x10',
    '+5',
    ' 5',
    '5 ',
    'abc',
  ]) {
    it(`parsePageUpdateLimit rejects ${JSON.stringify(raw)} with invalid_query`, () => {
      expect(captureDomainError(() => parsePageUpdateLimit(raw)).code).toBe('invalid_query');
    });
  }
});

describe('page updates HTTP happy path, pagination, and in-memory store behavior', () => {
  it('zero-config createApiServer defaults to working in-memory updates with exact DTO shapes', async () => {
    const ctx = await startServer();
    const ws = await createWorkspaceOverHttp(ctx, 'alice', 'WS A', 'ws-a-happy');
    const pageA = await createPageOverHttp(ctx, 'alice', ws.id, 'Page A');
    const pageB = await createPageOverHttp(ctx, 'alice', ws.id, 'Page B');
    const pathA = updatesPath(ws.id, pageA.id);
    const pathB = updatesPath(ws.id, pageB.id);

    const u1 = Buffer.from('first', 'utf8');
    const u2 = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x01, 0x7f]);
    const u3 = Buffer.from('first', 'utf8');
    const buffers = [u1, u2, u3];

    const r1 = await api(ctx, 'alice', 'POST', pathA, { update: u1.toString('base64') });
    const r2 = await api(ctx, 'alice', 'POST', pathA, { update: u2.toString('base64') });
    const r3 = await api(ctx, 'alice', 'POST', pathA, {
      update: u3.toString('base64'),
      seq: '999',
      createdAt: '2000-01-01T00:00:00.000Z',
      workspaceId: randomUUID(),
    });
    const responses = [r1, r2, r3];
    for (const [index, res] of responses.entries()) {
      expect(res.status).toBe(201);
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(res.headers.get('cache-control')).toBe('no-store');
      const body = readAppendBody(res.text);
      expect(body.seq).toBe(String(index + 1));
      expect(typeof body.seq).toBe('string');
    }

    const all = await api(ctx, 'alice', 'GET', pathA);
    expect(all.status).toBe(200);
    const allBody = readReplayBody(all.text);
    expect(allBody.nextAfterSeq).toBe('3');
    expect(allBody.updates.map((item) => item.seq)).toEqual(['1', '2', '3']);
    for (const [index, item] of allBody.updates.entries()) {
      expect(item.update).toBe((buffers[index] as Buffer).toString('base64'));
      expect(Buffer.from(item.update, 'base64').equals(buffers[index] as Buffer)).toBe(true);
    }

    const after1 = readReplayBody((await api(ctx, 'alice', 'GET', `${pathA}?afterSeq=1`)).text);
    expect(after1.updates.map((item) => item.seq)).toEqual(['2', '3']);
    expect(after1.nextAfterSeq).toBe('3');

    expect(JSON.parse((await api(ctx, 'alice', 'GET', `${pathA}?afterSeq=3`)).text)).toEqual({
      updates: [],
      nextAfterSeq: '3',
    });
    expect(JSON.parse((await api(ctx, 'alice', 'GET', `${pathA}?afterSeq=99`)).text)).toEqual({
      updates: [],
      nextAfterSeq: '99',
    });
    expect(JSON.parse((await api(ctx, 'alice', 'GET', pathB)).text)).toEqual({
      updates: [],
      nextAfterSeq: '0',
    });
    expect(JSON.parse((await api(ctx, 'alice', 'GET', `${pathB}?afterSeq=7`)).text)).toEqual({
      updates: [],
      nextAfterSeq: '7',
    });

    const pageBAppend = await api(ctx, 'alice', 'POST', pathB, {
      update: Buffer.from('page-b').toString('base64'),
    });
    expect(readAppendBody(pageBAppend.text).seq).toBe('1');
    const pageAAfter = readReplayBody((await api(ctx, 'alice', 'GET', pathA)).text);
    expect(pageAAfter.updates.map((item) => item.seq)).toEqual(['1', '2', '3']);
  });

  it('passes canonical default and explicit arguments to an injected pageUpdatesStore', async () => {
    const innerStore = createInMemoryWorkspacePageStore({ createId: makeIds() });
    const innerUpdates = createInMemoryPageUpdatesStore({
      checkPageAccess: accessCheckerFor(innerStore),
    });
    const spy = makeSpyUpdates(innerUpdates);
    const ctx = await startServer({ store: innerStore, pageUpdatesStore: spy.store });
    const ws = await createWorkspaceOverHttp(ctx, 'alice', 'WS', 'spy-args-ws');
    const page = await createPageOverHttp(ctx, 'alice', ws.id, 'Page');
    const path = updatesPath(ws.id, page.id);
    const expectedUserId = resolveStubUserId('alice');

    expect((await api(ctx, 'alice', 'GET', path)).status).toBe(200);
    expect(spy.counts.replay).toBe(1);
    expect(spy.calls[0]?.args).toEqual([expectedUserId, ws.id.toLowerCase(), page.id, '0', 500]);
    expect(typeof spy.calls[0]?.args[4]).toBe('number');

    expect((await api(ctx, 'alice', 'GET', `${path}?afterSeq=42&limit=7`)).status).toBe(200);
    expect(spy.calls[1]?.args).toEqual([expectedUserId, ws.id.toLowerCase(), page.id, '42', 7]);
    expect(typeof spy.calls[1]?.args[4]).toBe('number');

    expect((await api(ctx, 'alice', 'GET', `${path}?limit=2000`)).status).toBe(200);
    expect(spy.calls[2]?.args[4]).toBe(2000);

    const upperRes = await api(
      ctx,
      'alice',
      'GET',
      updatesPath(ws.id.toUpperCase(), page.id.toUpperCase()),
    );
    expect(upperRes.status).toBe(200);
    expect(spy.calls[3]?.args[1]).toBe(ws.id.toLowerCase());
    expect(spy.calls[3]?.args[2]).toBe(page.id.toLowerCase());

    const postSpy = await api(ctx, 'alice', 'POST', path, {
      update: Buffer.from('abc').toString('base64'),
    });
    expect(postSpy.status).toBe(201);
    expect(spy.counts.append).toBe(1);
    const postArgs = spy.calls.at(-1)?.args ?? [];
    expect(postArgs[0]).toBe(expectedUserId);
    expect(Buffer.isBuffer(postArgs[3])).toBe(true);
  });

  it('enforces default limit 500 and max limit 2000 behaviorally with cursor continuation', async () => {
    const innerStore = createInMemoryWorkspacePageStore({ createId: makeIds() });
    const updates = createInMemoryPageUpdatesStore({
      checkPageAccess: accessCheckerFor(innerStore),
    });
    const ctx = await startServer({ store: innerStore, pageUpdatesStore: updates });
    const ws = await createWorkspaceOverHttp(ctx, 'alice', 'WS', 'limit-default-ws');
    const page = await createPageOverHttp(ctx, 'alice', ws.id, 'Page');
    const userId = resolveStubUserId('alice');
    const path = updatesPath(ws.id, page.id);

    for (let i = 0; i < 505; i += 1) {
      await updates.append(userId, ws.id, page.id, Buffer.from([i & 0xff]));
    }
    const defaultPage = await api(ctx, 'alice', 'GET', path);
    expect(defaultPage.status).toBe(200);
    const defaultBody = readReplayBody(defaultPage.text);
    expect(defaultBody.updates).toHaveLength(500);
    expect(defaultBody.updates.at(0)?.seq).toBe('1');
    expect(defaultBody.updates.at(-1)?.seq).toBe('500');
    expect(defaultBody.nextAfterSeq).toBe('500');

    const nextPage = readReplayBody(
      (await api(ctx, 'alice', 'GET', `${path}?afterSeq=${defaultBody.nextAfterSeq}`)).text,
    );
    expect(nextPage.updates.map((item) => item.seq)).toEqual(['501', '502', '503', '504', '505']);
    expect(nextPage.nextAfterSeq).toBe('505');

    const terminal = readReplayBody((await api(ctx, 'alice', 'GET', `${path}?afterSeq=505`)).text);
    expect(terminal).toEqual({ updates: [], nextAfterSeq: '505' });

    for (let i = 505; i < 2001; i += 1) {
      await updates.append(userId, ws.id, page.id, Buffer.from([i & 0xff]));
    }
    const maxPage = await api(ctx, 'alice', 'GET', `${path}?limit=2000`);
    expect(maxPage.status).toBe(200);
    const maxBody = readReplayBody(maxPage.text);
    expect(maxBody.updates).toHaveLength(2000);
    expect(maxBody.nextAfterSeq).toBe('2000');
    const tailPage = readReplayBody(
      (await api(ctx, 'alice', 'GET', `${path}?afterSeq=2000&limit=2000`)).text,
    );
    expect(tailPage.updates.map((item) => item.seq)).toEqual(['2001']);
    expect(tailPage.nextAfterSeq).toBe('2001');

    const limitOne = readReplayBody((await api(ctx, 'alice', 'GET', `${path}?limit=1`)).text);
    expect(limitOne.updates.map((item) => item.seq)).toEqual(['1']);
    expect(limitOne.nextAfterSeq).toBe('1');
  });

  it('chains limit=2 cursors with no overlap and pin query grammar edge cases', async () => {
    const innerStore = createInMemoryWorkspacePageStore({ createId: makeIds() });
    const innerUpdates = createInMemoryPageUpdatesStore({
      checkPageAccess: accessCheckerFor(innerStore),
    });
    const spy = makeSpyUpdates(innerUpdates);
    const ctx = await startServer({ store: innerStore, pageUpdatesStore: spy.store });
    const ws = await createWorkspaceOverHttp(ctx, 'alice', 'WS', 'cursor-chain-ws');
    const page = await createPageOverHttp(ctx, 'alice', ws.id, 'Page');
    const path = updatesPath(ws.id, page.id);
    const userId = resolveStubUserId('alice');

    for (let i = 1; i <= 5; i += 1) {
      await innerUpdates.append(userId, ws.id, page.id, Buffer.from(`chunk-${i}`));
    }

    const collected: string[] = [];
    let cursor = '0';
    for (let step = 0; step < 5; step += 1) {
      const pageResult = readReplayBody(
        (await api(ctx, 'alice', 'GET', `${path}?afterSeq=${cursor}&limit=2`)).text,
      );
      if (pageResult.updates.length === 0) {
        expect(pageResult.nextAfterSeq).toBe('5');
        break;
      }
      collected.push(...pageResult.updates.map((item) => item.seq));
      cursor = pageResult.nextAfterSeq;
    }
    expect(collected).toEqual(['1', '2', '3', '4', '5']);

    spy.reset();
    expect((await api(ctx, 'alice', 'GET', `${path}?afterSeq=007`)).status).toBe(200);
    expect(spy.calls[0]?.args[3]).toBe('7');
    expect((await api(ctx, 'alice', 'GET', `${path}?limit=005`)).status).toBe(200);
    expect(spy.calls[1]?.args[4]).toBe(5);

    const dupLimit = readReplayBody(
      (await api(ctx, 'alice', 'GET', `${path}?limit=1&limit=3`)).text,
    );
    expect(dupLimit.updates).toHaveLength(1);
    const unknownParam = readReplayBody(
      (await api(ctx, 'alice', 'GET', `${path}?foo=bar&limit=2`)).text,
    );
    expect(unknownParam.updates).toHaveLength(2);
    expect((await api(ctx, 'alice', 'GET', `${path}?afterSeq=9223372036854775807`)).status).toBe(
      200,
    );
  });

  it('supports standalone direct store with clock DI, buffer copies, and concurrent appends', async () => {
    const updates = createInMemoryPageUpdatesStore({
      now: () => new Date('2026-12-01T00:00:00.000Z'),
    });
    const workspaceId = randomUUID();
    const pageId = randomUUID();
    const buf = Buffer.from([1, 2, 3]);
    const originalB64 = buf.toString('base64');
    const first = await updates.append('user-1', workspaceId, pageId, buf);
    expect(first.createdAt).toBe('2026-12-01T00:00:00.000Z');
    buf[0] = 0xff;
    const afterMutation = await updates.replay('user-1', workspaceId, pageId, '0', 10);
    expect(afterMutation.updates[0]?.update).toBe(originalB64);

    const concurrentPageId = randomUUID();
    const concurrent = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        updates.append('user-1', workspaceId, concurrentPageId, Buffer.from([index + 10])),
      ),
    );
    const seqs = concurrent.map((item) => Number(item.seq)).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
    expect(concurrent.every((item) => typeof item.seq === 'string')).toBe(true);
    const replayed = await updates.replay('user-1', workspaceId, concurrentPageId, '1', 100);
    expect(replayed.updates.map((item) => item.seq)).toEqual(
      Array.from({ length: 19 }, (_, index) => String(index + 2)),
    );
  });

  it('defensive in-memory store guards run before access checker and state mutation', async () => {
    let checks = 0;
    const updates = createInMemoryPageUpdatesStore({
      checkPageAccess: () => {
        checks += 1;
      },
    });
    const workspaceId = randomUUID();
    const pageId = randomUUID();
    await expect(updates.append('u', 'not-uuid', pageId, Buffer.from('a'))).rejects.toMatchObject({
      code: 'invalid_workspace_id',
    });
    await expect(updates.append('u', workspaceId, 'bad', Buffer.from('a'))).rejects.toMatchObject({
      code: 'invalid_page_id',
    });
    await expect(updates.append('u', workspaceId, pageId, Buffer.alloc(0))).rejects.toMatchObject({
      code: 'invalid_body',
    });
    await expect(
      updates.append('u', workspaceId, pageId, Buffer.alloc(1_048_577)),
    ).rejects.toMatchObject({ code: 'invalid_body' });
    await expect(updates.replay('u', workspaceId, pageId, '-1', 10)).rejects.toMatchObject({
      code: 'invalid_query',
    });
    await expect(updates.replay('u', workspaceId, pageId, '0', 0)).rejects.toMatchObject({
      code: 'invalid_query',
    });
    await expect(updates.replay('u', workspaceId, pageId, '0', 2001)).rejects.toMatchObject({
      code: 'invalid_query',
    });
    expect(checks).toBe(0);
  });
});

class TextOutput {
  text = '';
  write(chunk: string): void {
    this.text += chunk;
  }
}

describe('runServer in-memory updates wiring', () => {
  it('defaults runServer to working in-memory updates without DATABASE_URL', async () => {
    const signals = new EventEmitter();
    const stdout = new TextOutput();
    const stderr = new TextOutput();
    const exitPromise = runServer({
      env: { API_HOST: '127.0.0.1', API_PORT: '0' },
      signals,
      stdout,
      stderr,
    });
    cleanups.push(async () => {
      if (signals.eventNames().length > 0) {
        signals.emit('SIGTERM');
      }
      await exitPromise.catch(() => undefined);
    });
    await vi.waitFor(() => expect(stdout.text).toContain('Listening on'), { interval: 5 });
    const url = /Listening on (http:\/\/[^\s]+)/.exec(stdout.text)?.[1] ?? '';
    expect(url).not.toBe('');
    const ctx = { url };
    const ws = await createWorkspaceOverHttp(ctx, 'alice', 'Run WS', 'run-default-ws');
    const page = await createPageOverHttp(ctx, 'alice', ws.id, 'Run page');
    const path = updatesPath(ws.id, page.id);
    const r1 = await api(ctx, 'alice', 'POST', path, {
      update: Buffer.from('one').toString('base64'),
    });
    const r2 = await api(ctx, 'alice', 'POST', path, {
      update: Buffer.from('two').toString('base64'),
    });
    expect(r1.status).toBe(201);
    expect(readAppendBody(r1.text).seq).toBe('1');
    expect(readAppendBody(r2.text).seq).toBe('2');
    const replayed = await api(ctx, 'alice', 'GET', path);
    expect(replayed.status).toBe(200);
    expect(readReplayBody(replayed.text).updates.map((item) => item.seq)).toEqual(['1', '2']);

    signals.emit('SIGTERM');
    expect(await exitPromise).toBe(0);
    expect(signals.eventNames()).toEqual([]);
    expect(stderr.text).toBe('');
  });

  it('keeps in-memory updates when store is injected alongside unreachable DATABASE_URL', async () => {
    const store = createInMemoryWorkspacePageStore({ createId: makeIds() });
    const signals = new EventEmitter();
    const stdout = new TextOutput();
    const stderr = new TextOutput();
    const env: Environment = {
      API_HOST: '127.0.0.1',
      API_PORT: '0',
      DATABASE_URL: 'postgresql://unused@127.0.0.1:1/unused',
    };
    const exitPromise = runServer({ env, signals, stdout, stderr, store });
    cleanups.push(async () => {
      if (signals.eventNames().length > 0) {
        signals.emit('SIGTERM');
      }
      await exitPromise.catch(() => undefined);
    });
    await vi.waitFor(() => expect(stdout.text).toContain('Listening on'), { interval: 5 });
    const url = /Listening on (http:\/\/[^\s]+)/.exec(stdout.text)?.[1] ?? '';
    const ctx = { url };
    const ws = await createWorkspaceOverHttp(ctx, 'alice', 'Injected WS', 'injected-store-ws');
    const page = await createPageOverHttp(ctx, 'alice', ws.id, 'Page');
    const path = updatesPath(ws.id, page.id);
    expect(
      (await api(ctx, 'alice', 'POST', path, { update: Buffer.from('x').toString('base64') }))
        .status,
    ).toBe(201);
    expect((await api(ctx, 'alice', 'GET', path)).status).toBe(200);
    signals.emit('SIGTERM');
    expect(await exitPromise).toBe(0);
    expect(stderr.text).toBe('');
  });
});

describe('page updates byte budget of one reply', () => {
  async function openPage(sizes: readonly number[]) {
    const store = createInMemoryWorkspacePageStore({ createId: makeIds() });
    const updates = createInMemoryPageUpdatesStore({ checkPageAccess: accessCheckerFor(store) });
    const ctx = await startServer({ store, pageUpdatesStore: updates });
    const ws = await createWorkspaceOverHttp(ctx, 'alice', 'WS', 'byte-budget-ws');
    const page = await createPageOverHttp(ctx, 'alice', ws.id, 'Page');
    for (const [index, size] of sizes.entries())
      await updates.append(resolveStubUserId('alice'), ws.id, page.id, Buffer.alloc(size, index));
    const get = (query: string) =>
      api(ctx, 'alice', 'GET', `${updatesPath(ws.id, page.id)}?${query}`);
    const read = async (query: string) => {
      const res = await get(`partial=true&${query}`);
      expect(res.status).toBe(200);
      const body = JSON.parse(res.text) as {
        updates: ReplayItemBody[];
        nextAfterSeq: string;
        hasMore: boolean;
      };
      expect(Object.keys(body).sort()).toEqual(['hasMore', 'nextAfterSeq', 'updates']);
      return [body.updates.map(({ seq }) => seq), body.nextAfterSeq, body.hasMore];
    };
    return { get, read };
  }

  it('cuts a reply at 8 MiB and tells clients that ask for it', { timeout: 60_000 }, async () => {
    const { get, read } = await openPage(Array.from({ length: 10 }, () => MAX_PAGE_UPDATE_BYTES));
    const firstEight = ['1', '2', '3', '4', '5', '6', '7', '8'];
    expect(await read('')).toEqual([firstEight, '8', true]);
    expect(await read('limit=8')).toEqual([firstEight, '8', true]);
    expect(await read('afterSeq=8')).toEqual([['9', '10'], '10', false]);
    expect(await read('afterSeq=8&limit=2')).toEqual([['9', '10'], '10', false]);
    expect(await read('afterSeq=8&limit=1')).toEqual([['9'], '9', true]);
    expect(await read('afterSeq=10')).toEqual([[], '10', false]);

    // Older tabs take a short reply for the whole page, so they must not get one.
    const refused = await get('limit=500');
    expect(refused.status).toBe(413);
    expect(expectErrorEnvelope(refused.text).code).toBe('payload_too_large');
    expect((await get('afterSeq=0')).status).toBe(413);
    for (const query of ['limit=8', 'afterSeq=2', 'afterSeq=8&limit=500'])
      expect(readReplayBody((await get(query)).text).updates.length).toBeGreaterThan(0);
  });

  it('counts the bytes and not the rows', { timeout: 60_000 }, async () => {
    const half = MAX_PAGE_UPDATE_BYTES / 2;
    const exact = await openPage([...Array.from({ length: 16 }, () => half), 1]);
    expect((await exact.read(''))[1]).toBe('16');
    const over = await openPage([...Array.from({ length: 15 }, () => half), half + 1, 1]);
    expect((await over.read(''))[1]).toBe('15');
  });

  it('rejects other values of partial', async () => {
    const { get } = await openPage([1]);
    for (const value of ['', 'false', '1', 'TRUE']) {
      const res = await get(`partial=${value}`);
      expect([res.status, expectErrorEnvelope(res.text).code]).toEqual([400, 'invalid_query']);
    }
  });

  it('reports more after a full reply of a store that does not know', async () => {
    const row = { seq: '1', update: 'AA==', createdAt: '2026-01-01T00:00:00.000Z' };
    const result = { updates: [row], nextAfterSeq: '1' };
    expect(toReplayReply(result, 1, true).hasMore).toBe(true);
    expect(toReplayReply(result, 2, true).hasMore).toBe(false);
    expect(toReplayReply(result, 1, false)).toEqual(result);
  });
});

describe('page updates negative validation without store calls', () => {
  async function setupNegativeHarness() {
    const innerStore = createInMemoryWorkspacePageStore({ createId: makeIds() });
    const wsSpy = makeSpyWorkspace(innerStore);
    const innerUpdates = createInMemoryPageUpdatesStore({
      checkPageAccess: accessCheckerFor(innerStore),
    });
    const updatesSpy = makeSpyUpdates(innerUpdates);
    const ctx = await startServer({
      store: wsSpy.store,
      pageUpdatesStore: updatesSpy.store,
    });
    const userId = resolveStubUserId('alice');
    const ws = await innerStore.createWorkspace(userId, { name: 'WS', slug: 'neg-ws' });
    const page = await innerStore.createPage(userId, ws.id, { title: 'Page' });
    const path = updatesPath(ws.id, page.id);

    async function expectNoStoreCall(
      run: () => Promise<ApiResponse>,
      expectedStatus: number,
      expectedCode?: string,
    ): Promise<ApiResponse> {
      wsSpy.reset();
      updatesSpy.reset();
      const res = await run();
      expect(res.status).toBe(expectedStatus);
      expect(updatesSpy.counts).toEqual({ append: 0, replay: 0 });
      expect(wsSpy.state.calls).toBe(0);
      if (expectedCode !== undefined) {
        expect(expectErrorEnvelope(res.text).code).toBe(expectedCode);
      }
      return res;
    }

    return { ctx, ws, page, path, wsSpy, updatesSpy, expectNoStoreCall };
  }

  const overOneMiBPlus1 = Buffer.alloc(1_048_577, 7).toString('base64');
  const overOneMiBPlus1024 = Buffer.alloc(1_048_576 + 1024, 7).toString('base64');
  const overTwoMiB = Buffer.alloc(2 * 1_048_576, 7).toString('base64');
  const urlSafeFromPlus = Buffer.from([0xfb, 0xef]).toString('base64').replace(/\+/g, '-');

  const invalidUpdates: { name: string; body: Record<string, unknown> }[] = [
    { name: 'missing update key', body: {} },
    { name: 'null', body: { update: null } },
    { name: 'number', body: { update: 123 } },
    { name: 'boolean', body: { update: true } },
    { name: 'object', body: { update: {} } },
    { name: 'array', body: { update: [] } },
    { name: 'empty string', body: { update: '' } },
    { name: 'only padding', body: { update: '====' } },
    { name: '1 char', body: { update: 'A' } },
    { name: '2 chars', body: { update: 'AA' } },
    { name: '3 chars', body: { update: 'AAA' } },
    { name: 'unpadded', body: { update: 'aGVsbG8' } },
    { name: 'over-padded', body: { update: 'aGVsbG8==' } },
    { name: 'extra pad', body: { update: 'AAAA=' } },
    { name: 'non-canonical pad bits AB==', body: { update: 'AB==' } },
    { name: 'non-canonical pad bits ZE==', body: { update: 'ZE==' } },
    { name: 'base64url alphabet', body: { update: urlSafeFromPlus } },
    { name: 'base64url chars', body: { update: 'a-b_c==' } },
    { name: 'newline inside', body: { update: 'Zm9v\nYmFy' } },
    { name: 'space inside', body: { update: 'Zm9v YmFy' } },
    { name: 'bang chars', body: { update: '!!!!' } },
    { name: '1 MiB plus 1 byte decoded', body: { update: overOneMiBPlus1 } },
    { name: '1 MiB plus 1024 bytes decoded', body: { update: overOneMiBPlus1024 } },
    { name: '2 MiB decoded', body: { update: overTwoMiB } },
  ];

  for (const entry of invalidUpdates) {
    it(`POST rejects ${entry.name} with 400 invalid_body and zero store calls`, async () => {
      const h = await setupNegativeHarness();
      if (entry.name === 'non-canonical pad bits AB==') {
        expect(Buffer.from('AB==', 'base64')).toHaveLength(1);
      }
      const res = await h.expectNoStoreCall(
        () => api(h.ctx, 'alice', 'POST', h.path, entry.body),
        400,
        'invalid_body',
      );
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(res.headers.get('cache-control')).toBe('no-store');
    });
  }

  for (const raw of ['', '   ', '{not-json', '[]', 'null', '123', '"str"']) {
    it(`POST rejects malformed JSON ${JSON.stringify(raw)} with 400 invalid_json and zero store calls`, async () => {
      const h = await setupNegativeHarness();
      await h.expectNoStoreCall(
        () => api(h.ctx, 'alice', 'POST', h.path, raw),
        400,
        'invalid_json',
      );
    });
  }

  it('POST rejects >4 MiB raw bodies with 400 and stays healthy afterwards', async () => {
    const h = await setupNegativeHarness();
    const hugeBase64Json = JSON.stringify({ update: 'A'.repeat(4_300_000) });
    const res1 = await h.expectNoStoreCall(
      () => api(h.ctx, 'alice', 'POST', h.path, hugeBase64Json),
      400,
      'invalid_body',
    );
    expect(res1.status).not.toBe(413);
    const rawGarbage = 'x'.repeat(4_300_000);
    await h.expectNoStoreCall(
      () => api(h.ctx, 'alice', 'POST', h.path, rawGarbage),
      400,
      'invalid_body',
    );

    const health = await fetch(`${h.ctx.url}/v1/health`);
    expect(health.status).toBe(200);
    const okAppend = await api(h.ctx, 'alice', 'POST', h.path, {
      update: Buffer.from('ok').toString('base64'),
    });
    expect(okAppend.status).toBe(201);
  });

  it('accepts exact 1 MiB binary update whose JSON body exceeds 1 MiB raw bytes', async () => {
    const h = await setupNegativeHarness();
    const oneMiB = Buffer.alloc(1_048_576, 0x5a);
    const rawJson = JSON.stringify({ update: oneMiB.toString('base64') });
    expect(Buffer.byteLength(rawJson)).toBeGreaterThan(1_048_576);

    const res = await api(h.ctx, 'alice', 'POST', h.path, rawJson);
    expect(res.status).toBe(201);
    expect(readAppendBody(res.text).seq).toBe('1');
    expect(h.updatesSpy.counts.append).toBe(1);
    const args = h.updatesSpy.calls.at(-1)?.args ?? [];
    expect(Buffer.isBuffer(args[3])).toBe(true);
    expect((args[3] as Buffer).length).toBe(1_048_576);

    const replayed = await api(h.ctx, 'alice', 'GET', h.path);
    expect(replayed.status).toBe(200);
    expect(readReplayBody(replayed.text).updates[0]?.update).toBe(oneMiB.toString('base64'));
  });

  const badAfterSeq = [
    '-1',
    '-0',
    '1.5',
    '1.0',
    'abc',
    '',
    '%20',
    '+5',
    '%2B5',
    '0x10',
    '1e2',
    '9223372036854775808',
  ];
  for (const value of badAfterSeq) {
    it(`GET rejects invalid afterSeq ${value} with 400 invalid_query and zero store calls`, async () => {
      const h = await setupNegativeHarness();
      await h.expectNoStoreCall(
        () => api(h.ctx, 'alice', 'GET', `${h.path}?afterSeq=${value}`),
        400,
        'invalid_query',
      );
    });
  }

  const badLimit = ['0', '-1', '2001', '100000', '1.5', 'abc', '1e3', '', '%205', '%2B5'];
  for (const value of badLimit) {
    it(`GET rejects invalid limit ${value} with 400 invalid_query and zero store calls`, async () => {
      const h = await setupNegativeHarness();
      await h.expectNoStoreCall(
        () => api(h.ctx, 'alice', 'GET', `${h.path}?limit=${value}`),
        400,
        'invalid_query',
      );
    });
  }

  it('accepts valid afterSeq and limit boundaries on GET after negative matrix', async () => {
    const h = await setupNegativeHarness();
    for (const suffix of ['?afterSeq=0', '?limit=1', '?limit=2000']) {
      const res = await api(h.ctx, 'alice', 'GET', `${h.path}${suffix}`);
      expect(res.status).toBe(200);
    }
  });

  it('rejects malformed workspace/page UUIDs and percent-encoding with 400 before store calls', async () => {
    const h = await setupNegativeHarness();
    for (const badWs of ['not-a-uuid', '%ZZ']) {
      await h.expectNoStoreCall(
        () => api(h.ctx, 'alice', 'GET', updatesPath(badWs, h.page.id)),
        400,
      );
      await h.expectNoStoreCall(
        () => api(h.ctx, 'alice', 'POST', updatesPath(badWs, h.page.id), { update: '!!!!' }),
        400,
      );
    }
    for (const badPage of ['nope', '%ZZ']) {
      await h.expectNoStoreCall(
        () => api(h.ctx, 'alice', 'GET', updatesPath(h.ws.id, badPage)),
        400,
      );
      await h.expectNoStoreCall(
        () => api(h.ctx, 'alice', 'POST', updatesPath(h.ws.id, badPage), { update: '!!!!' }),
        400,
      );
    }
  });

  const badAuthHeaders: { name: string; headers: Record<string, string>; secret?: string }[] = [
    { name: 'missing header', headers: {} },
    { name: 'empty header', headers: { authorization: '' } },
    { name: 'basic scheme', headers: { authorization: 'Basic dGVzdA==' } },
    {
      name: 'bearer without stub prefix',
      headers: { authorization: 'Bearer tokendistinctive123' },
      secret: 'tokendistinctive123',
    },
    {
      name: 'token-stub prefix',
      headers: { authorization: 'Bearer token-stub:tokendistinctive123' },
      secret: 'tokendistinctive123',
    },
    {
      name: 'uppercase STUB prefix',
      headers: { authorization: 'Bearer STUB:tokendistinctive123' },
      secret: 'tokendistinctive123',
    },
    { name: 'empty stub subject', headers: { authorization: 'Bearer stub:' } },
    {
      name: 'space in subject',
      headers: { authorization: 'Bearer stub:tokendistinctive123 b' },
      secret: 'tokendistinctive123',
    },
    {
      name: 'tab in subject',
      headers: { authorization: 'Bearer stub:tokendistinctive123\tb' },
      secret: 'tokendistinctive123',
    },
  ];

  for (const bad of badAuthHeaders) {
    it(`returns 401 invalid_token without store calls for ${bad.name} on GET and POST`, async () => {
      const h = await setupNegativeHarness();
      for (const method of ['GET', 'POST']) {
        const res = await h.expectNoStoreCall(
          () =>
            api(
              h.ctx,
              undefined,
              method,
              h.path,
              method === 'POST' ? { update: Buffer.from('x').toString('base64') } : undefined,
              bad.headers,
            ),
          401,
          'invalid_token',
        );
        expect(res.headers.get('content-type')).toContain('application/json');
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(res.headers.get('www-authenticate')).toBe('Bearer');
        expect(res.headers.get('connection')).toBe('close');
        if (bad.secret !== undefined) {
          expect(res.text).not.toContain(bad.secret);
        }
      }
    });
  }

  interface RawResponse {
    readonly status: number;
    readonly body: string;
  }

  function rawRequest(port: number, rawHead: string, body = ''): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
      const socket = connect(port, '127.0.0.1');
      rawSockets.add(socket);
      let received = '';
      socket.setEncoding('utf8');
      socket.setTimeout(3_000, () => {
        socket.destroy();
        reject(new Error('Timed out waiting for raw HTTP response'));
      });
      socket.on('connect', () => {
        socket.write(`${rawHead}\r\nConnection: close\r\n\r\n${body}`);
      });
      socket.on('data', (chunk) => {
        received += chunk;
      });
      socket.on('error', reject);
      socket.on('close', () => {
        rawSockets.delete(socket);
        const separator = received.indexOf('\r\n\r\n');
        if (separator < 0) {
          reject(new Error(`Incomplete HTTP response: ${received}`));
          return;
        }
        const head = received.slice(0, separator).split('\r\n');
        const status = Number((head[0] ?? '').split(' ')[1]);
        resolve({ status, body: received.slice(separator + 4) });
      });
    });
  }

  it('rejects duplicate Authorization headers via raw TCP on GET and POST with 401 and zero store calls', async () => {
    const h = await setupNegativeHarness();
    h.updatesSpy.reset();
    h.wsSpy.reset();
    const getRaw = await rawRequest(
      h.ctx.port,
      `GET ${h.path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer stub:alice\r\nAuthorization: Bearer stub:alice`,
    );
    expect(getRaw.status).toBe(401);
    expect(expectErrorEnvelope(getRaw.body).code).toBe('invalid_token');

    const postBody = JSON.stringify({ update: Buffer.from('x').toString('base64') });
    const postRaw = await rawRequest(
      h.ctx.port,
      `POST ${h.path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(postBody)}\r\nAuthorization: Bearer stub:alice\r\nAuthorization: Bearer stub:alice`,
      postBody,
    );
    expect(postRaw.status).toBe(401);
    expect(expectErrorEnvelope(postRaw.body).code).toBe('invalid_token');
    expect(h.updatesSpy.counts).toEqual({ append: 0, replay: 0 });
    expect(h.wsSpy.state.calls).toBe(0);
  });

  it('checks auth before method (unauthenticated PUT returns 401, authenticated PUT 405)', async () => {
    const h = await setupNegativeHarness();
    await h.expectNoStoreCall(() => api(h.ctx, undefined, 'PUT', h.path, { update: 'AAAA' }), 401);
    await h.expectNoStoreCall(
      () => api(h.ctx, 'alice', 'PUT', h.path, { update: 'AAAA' }),
      405,
      'method_not_allowed',
    );
  });

  it('returns 405 with Allow GET, POST on PUT/PATCH/DELETE/HEAD and non-CORS OPTIONS', async () => {
    const h = await setupNegativeHarness();
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const res = await h.expectNoStoreCall(
        () => api(h.ctx, 'alice', method, h.path, { update: 'AAAA' }),
        405,
        'method_not_allowed',
      );
      expect(res.headers.get('allow')).toBe('GET, POST');
    }
    h.wsSpy.reset();
    h.updatesSpy.reset();
    const head = await fetch(`${h.ctx.url}${h.path}`, {
      method: 'HEAD',
      headers: { authorization: 'Bearer stub:alice' },
    });
    expect(head.status).toBe(405);
    expect(head.headers.get('allow')).toBe('GET, POST');
    expect(h.updatesSpy.counts).toEqual({ append: 0, replay: 0 });
    expect(h.wsSpy.state.calls).toBe(0);

    const options = await h.expectNoStoreCall(() => api(h.ctx, undefined, 'OPTIONS', h.path), 405);
    expect(options.headers.get('allow')).toBe('GET, POST');
    expect(options.text).toBe('');
  });

  it('handles CORS preflight OPTIONS for GET and POST without store calls', async () => {
    const innerStore = createInMemoryWorkspacePageStore();
    const wsSpy = makeSpyWorkspace(innerStore);
    const updatesSpy = makeSpyUpdates(createInMemoryPageUpdatesStore());
    const ctx = await startServer({
      store: wsSpy.store,
      pageUpdatesStore: updatesSpy.store,
      corsOrigin: 'http://localhost:3000',
    });
    const wsId = randomUUID();
    const pageId = randomUUID();
    const path = updatesPath(wsId, pageId);

    for (const method of ['GET', 'POST']) {
      wsSpy.reset();
      updatesSpy.reset();
      const preflight = await api(ctx, undefined, 'OPTIONS', path, undefined, {
        origin: 'http://localhost:3000',
        'access-control-request-method': method,
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, POST');
      expect(preflight.headers.get('access-control-allow-headers')).toBe(
        'authorization, content-type',
      );
      expect(preflight.headers.get('content-length')).toBe('0');
      expect(preflight.text).toBe('');
      expect(updatesSpy.counts).toEqual({ append: 0, replay: 0 });
      expect(wsSpy.state.calls).toBe(0);
    }

    wsSpy.reset();
    updatesSpy.reset();
    const disallowed = await api(ctx, undefined, 'OPTIONS', path, undefined, {
      origin: 'http://localhost:3000',
      'access-control-request-method': 'DELETE',
    });
    expect(disallowed.status).toBe(405);
    expect(disallowed.headers.get('allow')).toBe('GET, POST');
    expect(updatesSpy.counts).toEqual({ append: 0, replay: 0 });
    expect(wsSpy.state.calls).toBe(0);
  });

  it('returns unmatched 404 empty body on forbidden /updates/:page and trailing slash routes', async () => {
    const h = await setupNegativeHarness();
    const forbidden = `/v1/workspaces/${h.ws.id}/updates/${h.page.id}`;
    for (const user of ['alice', undefined]) {
      for (const method of ['GET', 'POST']) {
        const res = await h.expectNoStoreCall(
          () =>
            api(
              h.ctx,
              user,
              method,
              method === 'POST' ? forbidden : `${forbidden}?foo=1`,
              method === 'POST' ? { update: 'AAAA' } : undefined,
            ),
          404,
        );
        expect(res.text).toBe('');
      }
    }
    const slashPost = await h.expectNoStoreCall(
      () => api(h.ctx, 'alice', 'POST', `${h.path}/`, { update: 'AAAA' }),
      404,
    );
    expect(slashPost.text).toBe('');
    const slashGet = await h.expectNoStoreCall(() => api(h.ctx, 'alice', 'GET', `${h.path}/`), 404);
    expect(slashGet.text).toBe('');
  });

  it('maps unexpected pageUpdatesStore errors to generic 500, calls onError once each, stays healthy', async () => {
    const innerStore = createInMemoryWorkspacePageStore({ createId: makeIds() });
    const stub: PageUpdatesStore = {
      async append() {
        throw new Error('secret-sql-detail-9911');
      },
      async replay() {
        throw new NotNoteError('unmapped_custom_code', 'secret-sql-detail-9911');
      },
    };
    const onError = vi.fn();
    const ctx = await startServer({ store: innerStore, pageUpdatesStore: stub, onError });
    const ws = await createWorkspaceOverHttp(ctx, 'alice', 'WS', 'err-map-ws');
    const page = await createPageOverHttp(ctx, 'alice', ws.id, 'Page');
    const path = updatesPath(ws.id, page.id);

    const failedPost = await api(ctx, 'alice', 'POST', path, {
      update: Buffer.from('ok').toString('base64'),
    });
    expect(failedPost.status).toBe(500);
    expect(failedPost.text).not.toContain('secret-sql-detail-9911');
    expect(JSON.parse(failedPost.text)).toEqual({
      error: { code: 'internal_error', message: 'Internal server error' },
    });
    expect(onError).toHaveBeenCalledTimes(1);

    const failedGet = await api(ctx, 'alice', 'GET', path);
    expect(failedGet.status).toBe(500);
    expect(failedGet.text).not.toContain('secret-sql-detail-9911');
    expect(onError).toHaveBeenCalledTimes(2);

    const health = await fetch(`${ctx.url}/v1/health`);
    expect(health.status).toBe(200);
    const okWorkspace = await api(ctx, 'alice', 'POST', '/v1/workspaces', {
      name: 'Still ok',
      slug: 'still-ok-after-500',
    });
    expect(okWorkspace.status).toBe(201);
  });
});

describe('page updates in-memory tenant isolation', () => {
  it('denies non-member, cross-workspace, and cross-page access with 404 and zero leaks or seq gaps', async () => {
    const ctx = await startServer();
    const aliceWsA = await createWorkspaceOverHttp(ctx, 'alice', 'Alice A', 'alice-ws-a-iso');
    const aliceWsC = await createWorkspaceOverHttp(ctx, 'alice', 'Alice C', 'alice-ws-c-iso');
    const bobWsB = await createWorkspaceOverHttp(ctx, 'bob', 'Bob B', 'bob-ws-b-iso');
    const pageA = await createPageOverHttp(ctx, 'alice', aliceWsA.id, 'A');
    const pageC = await createPageOverHttp(ctx, 'alice', aliceWsC.id, 'C');
    const pageB = await createPageOverHttp(ctx, 'bob', bobWsB.id, 'B');

    const secretAliceBuf = Buffer.from('ALICE-SECRET-UPDATE-BYTES-7788', 'utf8');
    const b64Secret = secretAliceBuf.toString('base64');
    const bobSecretBuf = Buffer.from('BOB-SECRET-UPDATE-BYTES-9911', 'utf8');
    const b64Bob = bobSecretBuf.toString('base64');

    expect(
      (
        await api(ctx, 'alice', 'POST', updatesPath(aliceWsA.id, pageA.id), {
          update: b64Secret,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await api(ctx, 'alice', 'POST', updatesPath(aliceWsA.id, pageA.id), {
          update: Buffer.from('second-alice').toString('base64'),
        })
      ).status,
    ).toBe(201);
    expect(
      (await api(ctx, 'bob', 'POST', updatesPath(bobWsB.id, pageB.id), { update: b64Bob })).status,
    ).toBe(201);

    const aliceBefore = await api(ctx, 'alice', 'GET', updatesPath(aliceWsA.id, pageA.id));
    const bobBefore = await api(ctx, 'bob', 'GET', updatesPath(bobWsB.id, pageB.id));
    expect(aliceBefore.status).toBe(200);
    expect(bobBefore.status).toBe(200);
    expect(aliceBefore.text).toContain(b64Secret);
    expect(bobBefore.text).toContain(b64Bob);

    const attacks: {
      user: string;
      wsId: string;
      pageId: string;
      code: string;
      forbiddenMarkers: string[];
    }[] = [
      {
        user: 'bob',
        wsId: aliceWsA.id,
        pageId: pageA.id,
        code: 'workspace_not_found',
        forbiddenMarkers: [b64Secret, 'ALICE-SECRET'],
      },
      {
        user: 'bob',
        wsId: aliceWsC.id,
        pageId: pageC.id,
        code: 'workspace_not_found',
        forbiddenMarkers: [],
      },
      {
        user: 'alice',
        wsId: aliceWsA.id,
        pageId: pageB.id,
        code: 'page_not_found',
        forbiddenMarkers: [b64Bob, 'BOB-SECRET'],
      },
      {
        user: 'alice',
        wsId: aliceWsA.id,
        pageId: pageC.id,
        code: 'page_not_found',
        forbiddenMarkers: [],
      },
      {
        user: 'bob',
        wsId: bobWsB.id,
        pageId: pageA.id,
        code: 'page_not_found',
        forbiddenMarkers: [b64Secret, 'ALICE-SECRET'],
      },
      {
        user: 'alice',
        wsId: bobWsB.id,
        pageId: pageB.id,
        code: 'workspace_not_found',
        forbiddenMarkers: [b64Bob, 'BOB-SECRET'],
      },
      {
        user: 'alice',
        wsId: aliceWsA.id,
        pageId: randomUUID(),
        code: 'page_not_found',
        forbiddenMarkers: [b64Secret],
      },
    ];

    for (const attack of attacks) {
      const path = updatesPath(attack.wsId, attack.pageId);
      for (const method of ['GET', 'POST']) {
        const res = await api(
          ctx,
          attack.user,
          method,
          path,
          method === 'POST' ? { update: Buffer.from('intruder').toString('base64') } : undefined,
        );
        expect(res.status).toBe(404);
        expect(res.headers.get('content-type')).toContain('application/json');
        expect(expectErrorEnvelope(res.text).code).toBe(attack.code);
        for (const marker of attack.forbiddenMarkers) {
          expect(res.text).not.toContain(marker);
        }
        expect(res.text).not.toContain('ALICE-SECRET-UPDATE-BYTES-7788');
        expect(res.text).not.toContain('BOB-SECRET-UPDATE-BYTES-9911');
      }
    }

    const aliceAfter = await api(ctx, 'alice', 'GET', updatesPath(aliceWsA.id, pageA.id));
    const bobAfter = await api(ctx, 'bob', 'GET', updatesPath(bobWsB.id, pageB.id));
    expect(aliceAfter.text).toBe(aliceBefore.text);
    expect(bobAfter.text).toBe(bobBefore.text);

    const nextValid = await api(ctx, 'alice', 'POST', updatesPath(aliceWsA.id, pageA.id), {
      update: Buffer.from('third-legit').toString('base64'),
    });
    expect(nextValid.status).toBe(201);
    expect(readAppendBody(nextValid.text).seq).toBe('3');
  });
});
