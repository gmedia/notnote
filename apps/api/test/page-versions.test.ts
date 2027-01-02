import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { Server } from 'node:http';
import { NotNoteError } from '@notnote/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import { createInMemoryPageVersionsStore } from '../src/in-memory-page-versions-store';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import {
  DEFAULT_PAGE_VERSION_LIMIT,
  INSERT_PAGE_VERSION_BASE64_MESSAGE,
  MAX_PAGE_VERSION_BASE64_CHARS,
  MAX_PAGE_VERSION_LIMIT,
  MAX_PAGE_VERSION_SNAPSHOT_BYTES,
  assertPageVersionId,
  assertPageVersionIds,
  assertPageVersionLimit,
  assertPageVersionSnapshotBuffer,
  decodePageVersionSnapshotBase64,
  parsePageVersionLimit,
  type PageVersionAccessAction,
  type PageVersionDto,
  type PageVersionsStore,
} from '../src/page-versions';
import { createApiServer, runServer, type ApiServerOptions, type Environment } from '../src/server';

interface TestContext {
  readonly url: string;
  readonly server: Server;
}

interface ApiResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

const cleanups: (() => Promise<unknown> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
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
  return { url: `http://127.0.0.1:${address.port}`, server };
}

async function api(
  ctx: { url: string },
  user: string | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiResponse> {
  const headers: Record<string, string> = {};
  if (user !== undefined) {
    headers['authorization'] = `Bearer stub:${user}`;
  }
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${ctx.url}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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

function readVersionDto(value: unknown): PageVersionDto {
  const obj = asRecord(value);
  expect(Object.keys(obj).sort()).toEqual(['byteSize', 'createdAt', 'createdBy', 'id', 'version']);
  expect(typeof obj['id']).toBe('string');
  expect(typeof obj['version']).toBe('string');
  expect(typeof obj['createdAt']).toBe('string');
  expect(new Date(obj['createdAt'] as string).toISOString()).toBe(obj['createdAt']);
  expect(obj['createdBy'] === null || typeof obj['createdBy'] === 'string').toBe(true);
  expect(typeof obj['byteSize']).toBe('number');
  return {
    id: obj['id'] as string,
    version: obj['version'] as string,
    createdAt: obj['createdAt'] as string,
    createdBy: obj['createdBy'] as string | null,
    byteSize: obj['byteSize'] as number,
  };
}

function readVersionBody(text: string): PageVersionDto {
  return readVersionDto(JSON.parse(text));
}

function readSnapshotBody(text: string): PageVersionDto & { snapshot: string } {
  const obj = asRecord(JSON.parse(text));
  expect(Object.keys(obj).sort()).toEqual([
    'byteSize',
    'createdAt',
    'createdBy',
    'id',
    'snapshot',
    'version',
  ]);
  expect(typeof obj['snapshot']).toBe('string');
  const { snapshot, ...rest } = obj;
  const dto = readVersionDto(rest);
  return { ...dto, snapshot: snapshot as string };
}

function readListBody(text: string): { versions: PageVersionDto[]; hasMore: boolean } {
  const obj = asRecord(JSON.parse(text));
  expect(Object.keys(obj).sort()).toEqual(['hasMore', 'versions']);
  expect(typeof obj['hasMore']).toBe('boolean');
  const raw = obj['versions'];
  expect(Array.isArray(raw)).toBe(true);
  return {
    versions: (raw as unknown[]).map(readVersionDto),
    hasMore: obj['hasMore'] as boolean,
  };
}

function versionsPath(workspaceId: string, pageId: string): string {
  return `/v1/workspaces/${workspaceId}/pages/${pageId}/versions`;
}

function versionPath(workspaceId: string, pageId: string, versionId: string): string {
  return `${versionsPath(workspaceId, pageId)}/${versionId}`;
}

async function createWorkspaceOverHttp(
  ctx: { url: string },
  user: string,
  name: string,
  slug: string,
): Promise<{ id: string }> {
  const res = await api(ctx, user, 'POST', '/v1/workspaces', { name, slug });
  expect(res.status).toBe(201);
  const body = asRecord(JSON.parse(res.text));
  expect(typeof body['id']).toBe('string');
  return { id: body['id'] as string };
}

async function createPageOverHttp(
  ctx: { url: string },
  user: string,
  workspaceId: string,
  title: string,
): Promise<{ id: string }> {
  const res = await api(ctx, user, 'POST', `/v1/workspaces/${workspaceId}/pages`, { title });
  expect(res.status).toBe(201);
  const body = asRecord(JSON.parse(res.text));
  expect(typeof body['id']).toBe('string');
  return { id: body['id'] as string };
}

function b64(bytes: Buffer): string {
  return bytes.toString('base64');
}

describe('page version validation helpers', () => {
  it('decodes canonical standard base64 snapshots from 1 byte through 1 MiB', () => {
    const small = Buffer.from([0x00, 0xff, 0x80, 0x01]);
    expect(decodePageVersionSnapshotBase64(b64(small)).equals(small)).toBe(true);

    const oneMiB = Buffer.alloc(MAX_PAGE_VERSION_SNAPSHOT_BYTES, 0x5a);
    const encoded = b64(oneMiB);
    expect(encoded.length).toBe(MAX_PAGE_VERSION_BASE64_CHARS);
    expect(decodePageVersionSnapshotBase64(encoded).equals(oneMiB)).toBe(true);
  });

  it('rejects missing, malformed, non-canonical, empty and oversized snapshots with invalid_body', () => {
    const badValues: unknown[] = [
      undefined,
      null,
      42,
      '',
      'A',
      'AB==',
      '!!!!',
      'YWJj ',
      'YWJj\n',
      'YW-j',
      b64(Buffer.alloc(MAX_PAGE_VERSION_SNAPSHOT_BYTES + 1, 0x01)),
      b64(Buffer.alloc(MAX_PAGE_VERSION_SNAPSHOT_BYTES + 1024, 0x01)),
    ];
    for (const value of badValues) {
      const error = captureDomainError(() => decodePageVersionSnapshotBase64(value));
      expect(error.code).toBe('invalid_body');
      expect(error.message).toBe(INSERT_PAGE_VERSION_BASE64_MESSAGE);
    }
  });

  it('parses limit defaults and bounds with invalid_query errors', () => {
    expect(DEFAULT_PAGE_VERSION_LIMIT).toBe(50);
    expect(MAX_PAGE_VERSION_LIMIT).toBe(200);
    expect(parsePageVersionLimit(null)).toBe(50);
    expect(parsePageVersionLimit('1')).toBe(1);
    expect(parsePageVersionLimit('50')).toBe(50);
    expect(parsePageVersionLimit('200')).toBe(200);

    for (const raw of [
      '0',
      '201',
      'abc',
      '',
      '-1',
      '+5',
      '5 ',
      ' 5',
      '1.5',
      '999999999999999999999',
    ]) {
      const error = captureDomainError(() => parsePageVersionLimit(raw));
      expect(error.code).toBe('invalid_query');
      expect(error.message).toBe('limit must be an integer from 1 to 200');
    }
  });

  it('validates store ids, limits and snapshot buffers before touching state', () => {
    const workspaceId = randomUUID();
    const pageId = randomUUID();
    expect(assertPageVersionIds(workspaceId.toUpperCase(), pageId.toUpperCase())).toEqual({
      workspaceId: workspaceId.toLowerCase(),
      pageId: pageId.toLowerCase(),
    });
    expect(captureDomainError(() => assertPageVersionIds('bad', pageId)).code).toBe(
      'invalid_workspace_id',
    );
    expect(captureDomainError(() => assertPageVersionIds(workspaceId, 'bad')).code).toBe(
      'invalid_page_id',
    );
    expect(captureDomainError(() => assertPageVersionId('bad')).code).toBe(
      'invalid_page_version_id',
    );
    const versionId = randomUUID();
    expect(assertPageVersionId(versionId.toUpperCase())).toBe(versionId);
    expect(captureDomainError(() => assertPageVersionLimit(0)).code).toBe('invalid_query');
    expect(captureDomainError(() => assertPageVersionLimit(201)).code).toBe('invalid_query');
    expect(captureDomainError(() => assertPageVersionLimit(1.5)).code).toBe('invalid_query');
    expect(captureDomainError(() => assertPageVersionSnapshotBuffer(Buffer.alloc(0))).code).toBe(
      'invalid_body',
    );
    expect(
      captureDomainError(() =>
        assertPageVersionSnapshotBuffer(Buffer.alloc(MAX_PAGE_VERSION_SNAPSHOT_BYTES + 1)),
      ).code,
    ).toBe('invalid_body');
  });
});

describe('in-memory page versions store', () => {
  it('creates sequential versions, dedupes only against the latest sha256, and copies buffers', async () => {
    const ids = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
    ];
    let nextId = 0;
    const versions = createInMemoryPageVersionsStore({
      now: () => new Date('2026-12-01T00:00:00.000Z'),
      createId: () => ids[nextId++] ?? randomUUID(),
    });
    const workspaceId = randomUUID();
    const pageId = randomUUID();
    const firstBytes = Buffer.from([1, 2, 3]);
    const secondBytes = Buffer.from([4, 5, 6]);

    const first = await versions.create('USER-1', workspaceId, pageId, firstBytes);
    expect(first.created).toBe(true);
    expect(first.version).toEqual({
      id: ids[0],
      version: '1',
      createdAt: '2026-12-01T00:00:00.000Z',
      createdBy: 'user-1',
      byteSize: 3,
    });
    firstBytes[0] = 0xff;
    const firstSnapshot = await versions.get('USER-1', workspaceId, pageId, ids[0] ?? '');
    expect(firstSnapshot.snapshot).toBe(b64(Buffer.from([1, 2, 3])));

    const deduped = await versions.create('user-1', workspaceId, pageId, Buffer.from([1, 2, 3]));
    expect(deduped.created).toBe(false);
    expect(deduped.version.id).toBe(ids[0]);
    expect(deduped.version.version).toBe('1');

    const second = await versions.create('user-1', workspaceId, pageId, secondBytes);
    expect(second.created).toBe(true);
    expect(second.version.version).toBe('2');
    expect(second.version.id).toBe(ids[1]);

    const third = await versions.create('user-1', workspaceId, pageId, Buffer.from([1, 2, 3]));
    expect(third.created).toBe(true);
    expect(third.version.version).toBe('3');
    expect(third.version.id).toBe(ids[2]);

    const listed = await versions.list('user-1', workspaceId, pageId, 2);
    expect(listed.versions.map((item) => item.version)).toEqual(['3', '2']);
    expect(listed.hasMore).toBe(true);
    const all = await versions.list('user-1', workspaceId, pageId, 10);
    expect(all.versions.map((item) => item.version)).toEqual(['3', '2', '1']);
    expect(all.hasMore).toBe(false);
    expect(Object.keys(all.versions[0] ?? {}).sort()).toEqual([
      'byteSize',
      'createdAt',
      'createdBy',
      'id',
      'version',
    ]);

    const missing = await versions
      .get('user-1', workspaceId, pageId, randomUUID())
      .then(() => 'resolved')
      .catch((error: unknown) => (error instanceof NotNoteError ? error.code : 'other'));
    expect(missing).toBe('page_version_not_found');
    const otherPage = await versions
      .get('user-1', workspaceId, randomUUID(), ids[0] ?? '')
      .then(() => 'resolved')
      .catch((error: unknown) => (error instanceof NotNoteError ? error.code : 'other'));
    expect(otherPage).toBe('page_version_not_found');
  });

  it('passes list/get/create actions to checkPageAccess after input guards', async () => {
    const actions: PageVersionAccessAction[] = [];
    let checks = 0;
    const versions = createInMemoryPageVersionsStore({
      checkPageAccess: (_userId, _workspaceId, _pageId, action) => {
        checks += 1;
        actions.push(action);
      },
    });
    const workspaceId = randomUUID();
    const pageId = randomUUID();

    await expect(versions.create('u', 'not-uuid', pageId, Buffer.from('a'))).rejects.toMatchObject({
      code: 'invalid_workspace_id',
    });
    await expect(versions.create('u', workspaceId, 'bad', Buffer.from('a'))).rejects.toMatchObject({
      code: 'invalid_page_id',
    });
    await expect(versions.create('u', workspaceId, pageId, Buffer.alloc(0))).rejects.toMatchObject({
      code: 'invalid_body',
    });
    await expect(
      versions.create('u', workspaceId, pageId, Buffer.alloc(MAX_PAGE_VERSION_SNAPSHOT_BYTES + 1)),
    ).rejects.toMatchObject({ code: 'invalid_body' });
    await expect(versions.list('u', workspaceId, pageId, 0)).rejects.toMatchObject({
      code: 'invalid_query',
    });
    await expect(versions.list('u', workspaceId, pageId, 201)).rejects.toMatchObject({
      code: 'invalid_query',
    });
    await expect(versions.get('u', workspaceId, pageId, 'bad')).rejects.toMatchObject({
      code: 'invalid_page_version_id',
    });
    expect(checks).toBe(0);

    const created = await versions.create('u', workspaceId, pageId, Buffer.from('one'));
    await versions.list('u', workspaceId, pageId, 10);
    await versions.get('u', workspaceId, pageId, created.version.id);
    expect(actions).toEqual(['create', 'list', 'get']);
  });
});

describe('page version HTTP API', () => {
  it('serves create, dedupe, list and snapshot retrieval with exact DTOs and no-store', async () => {
    const ctx = await startServer();
    const ws = await createWorkspaceOverHttp(ctx, 'alice', 'WS A', 'versions-happy-ws');
    const page = await createPageOverHttp(ctx, 'alice', ws.id, 'Page A');
    const path = versionsPath(ws.id, page.id);
    const aliceId = resolveStubUserId('alice');

    const bytes1 = Buffer.from('snapshot-one');
    const bytes2 = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x01, 0x7f]);
    const bytes3 = Buffer.from('snapshot-three');

    const r1 = await api(ctx, 'alice', 'POST', path, { snapshot: b64(bytes1) });
    expect(r1.status).toBe(201);
    expect(r1.headers.get('content-type')).toContain('application/json');
    expect(r1.headers.get('cache-control')).toBe('no-store');
    const v1 = readVersionBody(r1.text);
    expect(v1.version).toBe('1');
    expect(v1.byteSize).toBe(bytes1.length);
    expect(v1.createdBy).toBe(aliceId);
    expect(v1.createdAt).toBe(new Date(v1.createdAt).toISOString());

    const r2 = await api(ctx, 'alice', 'POST', path, {
      snapshot: b64(bytes2),
      extraKey: 'ignored',
    });
    expect(r2.status).toBe(201);
    expect(r2.headers.get('cache-control')).toBe('no-store');
    const v2 = readVersionBody(r2.text);
    expect(v2.version).toBe('2');
    expect(v2.byteSize).toBe(bytes2.length);
    expect(v2.id).not.toBe(v1.id);

    const deduped = await api(ctx, 'alice', 'POST', path, { snapshot: b64(bytes2) });
    expect(deduped.status).toBe(200);
    expect(deduped.headers.get('cache-control')).toBe('no-store');
    expect(readVersionBody(deduped.text)).toEqual(v2);

    const r3 = await api(ctx, 'alice', 'POST', path, { snapshot: b64(bytes3) });
    expect(r3.status).toBe(201);
    expect(readVersionBody(r3.text).version).toBe('3');

    const listed = await api(ctx, 'alice', 'GET', path);
    expect(listed.status).toBe(200);
    expect(listed.headers.get('cache-control')).toBe('no-store');
    const list = readListBody(listed.text);
    expect(list.versions.map((item) => item.version)).toEqual(['3', '2', '1']);
    expect(list.versions.map((item) => item.id)).toEqual(
      [r3, r2, r1].map((res) => readVersionBody(res.text).id),
    );
    expect(list.hasMore).toBe(false);

    const limited = readListBody((await api(ctx, 'alice', 'GET', `${path}?limit=1`)).text);
    expect(limited.versions.map((item) => item.version)).toEqual(['3']);
    expect(limited.hasMore).toBe(true);
    const exact = readListBody((await api(ctx, 'alice', 'GET', `${path}?limit=3`)).text);
    expect(exact.versions.map((item) => item.version)).toEqual(['3', '2', '1']);
    expect(exact.hasMore).toBe(false);

    const snapshot = await api(ctx, 'alice', 'GET', versionPath(ws.id, page.id, v1.id));
    expect(snapshot.status).toBe(200);
    expect(snapshot.headers.get('cache-control')).toBe('no-store');
    const snapshotBody = readSnapshotBody(snapshot.text);
    expect(snapshotBody.id).toBe(v1.id);
    expect(snapshotBody.version).toBe('1');
    expect(snapshotBody.snapshot).toBe(b64(bytes1));
    expect(Buffer.from(snapshotBody.snapshot, 'base64').equals(bytes1)).toBe(true);
    expect(snapshotBody.byteSize).toBe(bytes1.length);
    expect(snapshotBody.createdBy).toBe(aliceId);

    const upperPath = versionPath(ws.id.toUpperCase(), page.id.toUpperCase(), v2.id.toUpperCase());
    const upperSnapshot = await api(ctx, 'alice', 'GET', upperPath);
    expect(upperSnapshot.status).toBe(200);
    expect(readSnapshotBody(upperSnapshot.text).snapshot).toBe(b64(bytes2));
  });

  it('accepts an exact 1 MiB snapshot and rejects invalid bodies, queries and ids', async () => {
    const ctx = await startServer();
    const ws = await createWorkspaceOverHttp(ctx, 'alice', 'WS', 'versions-limits-ws');
    const page = await createPageOverHttp(ctx, 'alice', ws.id, 'Page');
    const path = versionsPath(ws.id, page.id);

    const oneMiB = Buffer.alloc(MAX_PAGE_VERSION_SNAPSHOT_BYTES, 0x7f);
    const ok = await api(ctx, 'alice', 'POST', path, { snapshot: b64(oneMiB) });
    expect(ok.status).toBe(201);
    expect(readVersionBody(ok.text).byteSize).toBe(MAX_PAGE_VERSION_SNAPSHOT_BYTES);

    const badBodies: unknown[] = [
      {},
      { snapshot: 42 },
      { snapshot: '' },
      { snapshot: 'AB==' },
      { snapshot: '!!!!' },
      { snapshot: 'YWJj ' },
      { snapshot: b64(Buffer.alloc(MAX_PAGE_VERSION_SNAPSHOT_BYTES + 1, 1)) },
    ];
    for (const body of badBodies) {
      const res = await api(ctx, 'alice', 'POST', path, body);
      expect(res.status).toBe(400);
      const error = expectErrorEnvelope(res.text);
      expect(error.code).toBe('invalid_body');
      expect(error.message).toBe(INSERT_PAGE_VERSION_BASE64_MESSAGE);
    }

    for (const query of ['limit=0', 'limit=201', 'limit=abc', 'limit=', 'limit=1.5', 'limit=-1']) {
      const res = await api(ctx, 'alice', 'GET', `${path}?${query}`);
      expect(res.status).toBe(400);
      const error = expectErrorEnvelope(res.text);
      expect(error.code).toBe('invalid_query');
      expect(error.message).toBe('limit must be an integer from 1 to 200');
    }
    expect((await api(ctx, 'alice', 'GET', `${path}?limit=200`)).status).toBe(200);
    expect((await api(ctx, 'alice', 'GET', `${path}?limit=1`)).status).toBe(200);

    const badWs = await api(ctx, 'alice', 'GET', versionsPath('not-a-uuid', page.id));
    expect(badWs.status).toBe(400);
    expect(expectErrorEnvelope(badWs.text).code).toBe('invalid_workspace_id');
    const badPage = await api(ctx, 'alice', 'POST', versionsPath(ws.id, 'bad'), {
      snapshot: b64(Buffer.from('x')),
    });
    expect(badPage.status).toBe(400);
    expect(expectErrorEnvelope(badPage.text).code).toBe('invalid_page_id');
    const badVersion = await api(ctx, 'alice', 'GET', versionPath(ws.id, page.id, 'bad'));
    expect(badVersion.status).toBe(400);
    expect(expectErrorEnvelope(badVersion.text).code).toBe('invalid_page_version_id');

    const unknownVersion = await api(
      ctx,
      'alice',
      'GET',
      versionPath(ws.id, page.id, randomUUID()),
    );
    expect(unknownVersion.status).toBe(404);
    expect(expectErrorEnvelope(unknownVersion.text).code).toBe('page_version_not_found');

    const unknownPage = await api(ctx, 'alice', 'GET', versionsPath(ws.id, randomUUID()));
    expect(unknownPage.status).toBe(404);
    expect(expectErrorEnvelope(unknownPage.text).code).toBe('page_not_found');
    const unknownWorkspace = await api(
      ctx,
      'alice',
      'GET',
      versionsPath(randomUUID(), randomUUID()),
    );
    expect(unknownWorkspace.status).toBe(404);
    expect(expectErrorEnvelope(unknownWorkspace.text).code).toBe('workspace_not_found');
  });

  it('requires auth before method checks and returns 405 with Allow for wrong methods', async () => {
    const ctx = await startServer();
    const ws = await createWorkspaceOverHttp(ctx, 'alice', 'WS', 'versions-method-ws');
    const page = await createPageOverHttp(ctx, 'alice', ws.id, 'Page');
    const path = versionsPath(ws.id, page.id);
    const created = await api(ctx, 'alice', 'POST', path, {
      snapshot: b64(Buffer.from('one')),
    });
    const versionId = readVersionBody(created.text).id;
    const itemPath = versionPath(ws.id, page.id, versionId);

    for (const target of [
      { method: 'GET', path },
      { method: 'POST', path, body: { snapshot: b64(Buffer.from('x')) } },
      { method: 'GET', path: itemPath },
    ]) {
      const noAuth = await api(ctx, undefined, target.method, target.path, target.body);
      expect(noAuth.status).toBe(401);
      expect(noAuth.headers.get('cache-control')).toBe('no-store');
      expect(expectErrorEnvelope(noAuth.text).code).toBe('invalid_token');
    }

    const badToken = await fetch(`${ctx.url}${path}`, {
      method: 'GET',
      headers: { authorization: 'Bearer garbage-token' },
    });
    expect(badToken.status).toBe(401);
    expect(expectErrorEnvelope(await badToken.text()).code).toBe('invalid_token');

    const unauthPut = await api(ctx, undefined, 'PUT', path, { snapshot: b64(Buffer.from('x')) });
    expect(unauthPut.status).toBe(401);

    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const res = await api(ctx, 'alice', method, path, { snapshot: b64(Buffer.from('x')) });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET, POST');
      expect(expectErrorEnvelope(res.text).code).toBe('method_not_allowed');
    }
    const options = await api(ctx, undefined, 'OPTIONS', path);
    expect(options.status).toBe(405);
    expect(options.headers.get('allow')).toBe('GET, POST');
    expect(options.headers.get('cache-control')).toBe('no-store');
    expect(options.text).toBe('');

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await api(ctx, 'alice', method, itemPath, { snapshot: b64(Buffer.from('x')) });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET');
      expect(expectErrorEnvelope(res.text).code).toBe('method_not_allowed');
    }
    const itemOptions = await api(ctx, undefined, 'OPTIONS', itemPath);
    expect(itemOptions.status).toBe(405);
    expect(itemOptions.headers.get('allow')).toBe('GET');
  });

  it('returns unmatched 404 for trailing slashes and delegates canonical args to an injected store', async () => {
    const innerStore = createInMemoryWorkspacePageStore();
    const calls: { method: 'list' | 'get' | 'create'; args: unknown[] }[] = [];
    const inner = createInMemoryPageVersionsStore();
    const store: PageVersionsStore = {
      async list(userId, workspaceId, pageId, limit) {
        calls.push({ method: 'list', args: [userId, workspaceId, pageId, limit] });
        return inner.list(userId, workspaceId, pageId, limit);
      },
      async get(userId, workspaceId, pageId, versionId) {
        calls.push({ method: 'get', args: [userId, workspaceId, pageId, versionId] });
        return inner.get(userId, workspaceId, pageId, versionId);
      },
      async create(userId, workspaceId, pageId, snapshot) {
        calls.push({ method: 'create', args: [userId, workspaceId, pageId, snapshot] });
        return inner.create(userId, workspaceId, pageId, snapshot);
      },
    };
    const ctx = await startServer({ store: innerStore, pageVersionsStore: store });
    const ws = await createWorkspaceOverHttp(ctx, 'alice', 'WS', 'versions-inject-ws');
    const page = await createPageOverHttp(ctx, 'alice', ws.id, 'Page');
    const path = versionsPath(ws.id, page.id);
    const expectedUserId = resolveStubUserId('alice');

    expect((await api(ctx, 'alice', 'GET', path)).status).toBe(200);
    expect(calls[0]?.args).toEqual([expectedUserId, ws.id.toLowerCase(), page.id, 50]);
    expect(typeof calls[0]?.args[3]).toBe('number');

    expect((await api(ctx, 'alice', 'GET', `${path}?limit=7`)).status).toBe(200);
    expect(calls[1]?.args).toEqual([expectedUserId, ws.id.toLowerCase(), page.id, 7]);

    const created = await api(ctx, 'alice', 'POST', path, {
      snapshot: b64(Buffer.from('abc')),
    });
    expect(created.status).toBe(201);
    const createArgs = calls[2]?.args ?? [];
    expect(createArgs[0]).toBe(expectedUserId);
    expect(createArgs[1]).toBe(ws.id.toLowerCase());
    expect(createArgs[2]).toBe(page.id);
    expect(Buffer.isBuffer(createArgs[3])).toBe(true);
    expect((createArgs[3] as Buffer).toString('base64')).toBe(b64(Buffer.from('abc')));

    const versionId = readVersionBody(created.text).id;
    expect((await api(ctx, 'alice', 'GET', versionPath(ws.id, page.id, versionId))).status).toBe(
      200,
    );
    expect(calls[3]?.args).toEqual([
      expectedUserId,
      ws.id.toLowerCase(),
      page.id,
      versionId.toLowerCase(),
    ]);

    for (const trailing of [`${path}/`, `${versionPath(ws.id, page.id, versionId)}/`]) {
      const res = await api(ctx, 'alice', 'GET', trailing);
      expect(res.status).toBe(404);
      expect(res.text).toBe('');
    }
  });

  it('maps unexpected store failures to a generic 500 without leaking details', async () => {
    const innerStore = createInMemoryWorkspacePageStore();
    const store: PageVersionsStore = {
      async list() {
        throw new Error('secret-page-version-detail');
      },
      async get() {
        throw new NotNoteError('unmapped_version_code', 'secret-page-version-detail');
      },
      async create() {
        throw new Error('secret-page-version-detail');
      },
    };
    const ctx = await startServer({ store: innerStore, pageVersionsStore: store });
    const ws = await createWorkspaceOverHttp(ctx, 'alice', 'WS', 'versions-err-ws');
    const page = await createPageOverHttp(ctx, 'alice', ws.id, 'Page');
    const path = versionsPath(ws.id, page.id);
    const responses = [
      await api(ctx, 'alice', 'GET', path),
      await api(ctx, 'alice', 'GET', versionPath(ws.id, page.id, randomUUID())),
      await api(ctx, 'alice', 'POST', path, { snapshot: b64(Buffer.from('x')) }),
    ];
    for (const res of responses) {
      expect(res.status).toBe(500);
      expect(res.text).not.toContain('secret-page-version-detail');
      expect(JSON.parse(res.text)).toEqual({
        error: { code: 'internal_error', message: 'Internal server error' },
      });
    }
  });
});

describe('page version access matrix and tenant isolation', () => {
  it('enforces membership, page grants, trash and cross-workspace isolation through createApiServer', async () => {
    const alice = resolveStubUserId('alice');
    const bob = resolveStubUserId('bob');
    const carol = resolveStubUserId('carol');
    const dave = resolveStubUserId('dave');
    const erin = resolveStubUserId('erin');
    const frank = resolveStubUserId('frank');
    const grace = resolveStubUserId('grace');

    const wsA = randomUUID();
    const wsB = randomUUID();
    const pageA = randomUUID();
    const pageOther = randomUUID();
    const pageTrash = randomUUID();
    const pageB = randomUUID();
    const store = createInMemoryWorkspacePageStore({
      workspaces: [
        {
          id: wsA,
          name: 'Tenant A',
          slug: 'tenant-a',
          memberIds: [alice, carol, dave, erin, frank, grace],
        },
        { id: wsB, name: 'Tenant B', slug: 'tenant-b', memberIds: [bob] },
      ],
      pages: [
        { id: pageA, workspaceId: wsA, title: 'Page A', kind: 'page' },
        { id: pageOther, workspaceId: wsA, title: 'Page Other', kind: 'page' },
        { id: pageTrash, workspaceId: wsA, title: 'Page Trash', kind: 'page' },
        { id: pageB, workspaceId: wsB, title: 'Page B', kind: 'page' },
      ],
      grants: [
        { workspaceId: wsA, pageId: pageA, userId: carol, level: 'read' },
        { workspaceId: wsA, pageId: pageA, userId: dave, level: 'comment' },
        { workspaceId: wsA, pageId: pageA, userId: erin, level: 'edit' },
        { workspaceId: wsA, pageId: pageA, userId: frank, level: 'none' },
        { workspaceId: wsA, pageId: pageA, userId: grace, level: 'manage' },
      ],
    });
    const trashPage = store.trashPage;
    if (trashPage === undefined) throw new Error('in-memory store must support trashPage');
    await trashPage.call(store, alice, pageTrash);

    const ctx = await startServer({ store });
    const pathA = versionsPath(wsA, pageA);
    const secret = Buffer.from('ALICE-SECRET-PAGE-VERSION-7788');
    const secretB64 = b64(secret);
    const seed = await api(ctx, 'alice', 'POST', pathA, { snapshot: secretB64 });
    expect(seed.status).toBe(201);
    const v1 = readVersionBody(seed.text);
    expect(v1.createdBy).toBe(alice);
    const itemPathA = versionPath(wsA, pageA, v1.id);

    const expectForbidden = async (
      user: string,
      method: 'GET' | 'POST',
      path: string,
      body?: unknown,
    ) => {
      const res = await api(ctx, user, method, path, body);
      expect(res.status).toBe(403);
      expect(JSON.parse(res.text)).toEqual({ error: 'forbidden' });
      expect(res.text).not.toContain(secretB64);
      expect(res.text).not.toContain('ALICE-SECRET');
      return res;
    };

    // Non-member sees nothing about the workspace.
    for (const [method, path, body] of [
      ['GET', pathA, undefined],
      ['GET', itemPathA, undefined],
      ['POST', pathA, { snapshot: b64(Buffer.from('bob-attempt')) }],
    ] as const) {
      const res = await api(ctx, 'bob', method, path, body);
      expect(res.status).toBe(404);
      expect(expectErrorEnvelope(res.text).code).toBe('workspace_not_found');
      expect(res.text).not.toContain(secretB64);
      expect(res.text).not.toContain('ALICE-SECRET');
    }

    // Effective none is reported as a missing page, before any version is read or written.
    for (const [method, path, body] of [
      ['GET', pathA, undefined],
      ['GET', itemPathA, undefined],
      ['POST', pathA, { snapshot: b64(Buffer.from('frank-attempt')) }],
    ] as const) {
      const res = await api(ctx, 'frank', method, path, body);
      expect(res.status).toBe(404);
      expect(expectErrorEnvelope(res.text).code).toBe('page_not_found');
      expect(res.text).not.toContain(secretB64);
      expect(res.text).not.toContain('ALICE-SECRET');
    }

    for (const user of ['carol', 'dave']) {
      const list = await api(ctx, user, 'GET', pathA);
      expect(list.status).toBe(200);
      expect(readListBody(list.text).versions.map((item) => item.id)).toEqual([v1.id]);
      const snapshot = await api(ctx, user, 'GET', itemPathA);
      expect(snapshot.status).toBe(200);
      expect(readSnapshotBody(snapshot.text).snapshot).toBe(secretB64);
      await expectForbidden(user, 'POST', pathA, { snapshot: b64(Buffer.from(`${user}-attempt`)) });
    }
    const afterReadAttempts = readListBody((await api(ctx, 'alice', 'GET', pathA)).text);
    expect(afterReadAttempts.versions).toHaveLength(1);

    const erinCreate = await api(ctx, 'erin', 'POST', pathA, {
      snapshot: b64(Buffer.from('erin-edit-snapshot')),
    });
    expect(erinCreate.status).toBe(201);
    const v2 = readVersionBody(erinCreate.text);
    expect(v2.version).toBe('2');
    expect(v2.createdBy).toBe(erin);

    const graceCreate = await api(ctx, 'grace', 'POST', pathA, {
      snapshot: b64(Buffer.from('grace-manage-snapshot')),
    });
    expect(graceCreate.status).toBe(201);
    const v3 = readVersionBody(graceCreate.text);
    expect(v3.version).toBe('3');
    expect(v3.createdBy).toBe(grace);

    // A page in the trash is gone for list, get and create alike.
    for (const [method, path, body] of [
      ['GET', versionsPath(wsA, pageTrash), undefined],
      ['GET', versionPath(wsA, pageTrash, v1.id), undefined],
      ['POST', versionsPath(wsA, pageTrash), { snapshot: b64(Buffer.from('trash-attempt')) }],
    ] as const) {
      const res = await api(ctx, 'alice', method, path, body);
      expect(res.status).toBe(404);
      expect(expectErrorEnvelope(res.text).code).toBe('page_not_found');
    }

    // A version of another page in the same workspace is not found.
    const wrongPage = await api(ctx, 'alice', 'GET', versionPath(wsA, pageOther, v1.id));
    expect(wrongPage.status).toBe(404);
    expect(expectErrorEnvelope(wrongPage.text).code).toBe('page_version_not_found');

    // Another tenant works on its own page and cannot reach tenant A.
    const bobCreate = await api(ctx, 'bob', 'POST', versionsPath(wsB, pageB), {
      snapshot: b64(Buffer.from('bob-own-snapshot')),
    });
    expect(bobCreate.status).toBe(201);
    const bobVersion = readVersionBody(bobCreate.text);
    expect(bobVersion.createdBy).toBe(bob);
    const bobList = await api(ctx, 'bob', 'GET', versionsPath(wsB, pageB));
    expect(bobList.status).toBe(200);
    expect(readListBody(bobList.text).versions).toHaveLength(1);

    const aliceOnB = await api(ctx, 'alice', 'GET', versionsPath(wsB, pageB));
    expect(aliceOnB.status).toBe(404);
    expect(expectErrorEnvelope(aliceOnB.text).code).toBe('workspace_not_found');
    const aliceOnBItem = await api(ctx, 'alice', 'GET', versionPath(wsB, pageB, bobVersion.id));
    expect(aliceOnBItem.status).toBe(404);
    expect(expectErrorEnvelope(aliceOnBItem.text).code).toBe('workspace_not_found');
    const bobOnA = await api(ctx, 'bob', 'GET', versionPath(wsA, pageA, v1.id));
    expect(bobOnA.status).toBe(404);
    expect(expectErrorEnvelope(bobOnA.text).code).toBe('workspace_not_found');
  });
});

class TextOutput {
  text = '';
  write(chunk: string): void {
    this.text += chunk;
  }
}

describe('runServer in-memory page versions wiring', () => {
  it('defaults runServer to working in-memory page versions without DATABASE_URL', async () => {
    const signals = new EventEmitter();
    const stdout = new TextOutput();
    const stderr = new TextOutput();
    const env: Environment = { API_HOST: '127.0.0.1', API_PORT: '0' };
    const exitPromise = runServer({ env, signals, stdout, stderr });
    cleanups.push(async () => {
      if (signals.eventNames().length > 0) {
        signals.emit('SIGTERM');
      }
      await exitPromise.catch(() => undefined);
    });
    for (let attempt = 0; attempt < 200 && !stdout.text.includes('Listening on'); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const url = /Listening on (http:\/\/[^\s]+)/.exec(stdout.text)?.[1] ?? '';
    expect(url).not.toBe('');
    const ctx = { url };
    const ws = await createWorkspaceOverHttp(ctx, 'alice', 'Run WS', 'versions-run-ws');
    const page = await createPageOverHttp(ctx, 'alice', ws.id, 'Run page');
    const path = versionsPath(ws.id, page.id);
    const created = await api(ctx, 'alice', 'POST', path, {
      snapshot: b64(Buffer.from('run-one')),
    });
    expect(created.status).toBe(201);
    expect(readVersionBody(created.text).version).toBe('1');
    const listed = await api(ctx, 'alice', 'GET', path);
    expect(listed.status).toBe(200);
    expect(readListBody(listed.text).versions).toHaveLength(1);

    signals.emit('SIGTERM');
    expect(await exitPromise).toBe(0);
    expect(signals.eventNames()).toEqual([]);
    expect(stderr.text).toBe('');
  });
});
