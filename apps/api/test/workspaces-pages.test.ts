import { EventEmitter, once } from 'node:events';
import { Server } from 'node:http';
import { createServer as createTcpServer, type Socket } from 'node:net';
import { NotNoteError } from '@notnote/shared';
import { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import type { WorkspacePageStore } from '../src/repository';
import { createApiServer, runServer, type Environment } from '../src/server';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const ORIGIN = 'http://localhost:5173';

interface TestContext {
  readonly url: string;
  readonly port: number;
  readonly store: WorkspacePageStore;
}

const cleanups: (() => Promise<unknown> | void)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function makeIds() {
  let counter = 1;
  return () => `00000000-0000-4000-8000-${String(counter++).padStart(12, '0')}`;
}

function makeClock() {
  let tick = 0;
  return () => new Date(Date.parse('2026-01-01T00:00:00.000Z') + tick++ * 1000);
}

async function startServer(
  options: {
    store?: WorkspacePageStore;
    corsOrigin?: string;
    onError?: (error: unknown) => void;
  } = {},
): Promise<TestContext> {
  const store =
    options.store ?? createInMemoryWorkspacePageStore({ now: makeClock(), createId: makeIds() });
  const server = createApiServer({
    store,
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
  return { url: `http://127.0.0.1:${address.port}`, port: address.port, store };
}

async function api(
  ctx: { url: string },
  user: string | undefined,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; text: string; json: () => unknown }> {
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
  return {
    status: response.status,
    headers: response.headers,
    text,
    json: () => JSON.parse(text) as unknown,
  };
}

function errorCode(text: string): string {
  return (JSON.parse(text) as { error: { code: string } }).error.code;
}

async function createWorkspace(ctx: TestContext, user: string, name: string, slug: string) {
  const response = await api(ctx, user, 'POST', '/v1/workspaces', { name, slug });
  expect(response.status).toBe(201);
  return response.json() as { id: string; name: string; slug: string; createdAt: string };
}

async function createPage(
  ctx: TestContext,
  user: string,
  workspaceId: string,
  title: string,
  parentId?: string | null,
) {
  const body = parentId === undefined ? { title } : { title, parentId };
  const response = await api(ctx, user, 'POST', `/v1/workspaces/${workspaceId}/pages`, body);
  expect(response.status).toBe(201);
  return response.json() as { id: string; title: string; parentId: string | null; kind: string };
}

function expectExactKeys(value: object, expected: string[]) {
  expect(Object.keys(value).sort()).toEqual([...expected].sort());
}

describe('workspaces CRUD and validation', () => {
  it('creates workspaces, filters by membership, sorts, and rejects duplicate slugs', async () => {
    const ctx = await startServer();

    const ws1 = await createWorkspace(ctx, 'alice', '  First Space  ', 'First-Slug');
    expectExactKeys(ws1, ['id', 'name', 'slug', 'createdAt']);
    expect(ws1.name).toBe('  First Space  ');
    expect(ws1.slug).toBe('First-Slug');
    expect(Number.isNaN(Date.parse(ws1.createdAt))).toBe(false);
    expect(new Date(ws1.createdAt).toISOString()).toBe(ws1.createdAt);

    const ws2 = await createWorkspace(ctx, 'bob', 'Second', 'second-slug');
    const ws3 = await createWorkspace(ctx, 'alice', 'Third', 'third-slug');

    const aliceList = await api(ctx, 'alice', 'GET', '/v1/workspaces');
    expect(aliceList.status).toBe(200);
    const aliceWorkspaces = aliceList.json() as { id: string }[];
    expect(aliceWorkspaces.map((w) => w.id)).toEqual([ws1.id, ws3.id]);
    expect(aliceWorkspaces.some((w) => w.id === ws2.id)).toBe(false);

    const bobList = await api(ctx, 'bob', 'GET', '/v1/workspaces');
    expect((bobList.json() as { id: string }[]).map((w) => w.id)).toEqual([ws2.id]);

    const dup = await api(ctx, 'bob', 'POST', '/v1/workspaces', {
      name: 'Other',
      slug: 'First-Slug',
    });
    expect(dup.status).toBe(409);
    expect(errorCode(dup.text)).toBe('workspace_slug_conflict');

    const after = await api(ctx, 'bob', 'GET', '/v1/workspaces');
    expect((after.json() as { id: string }[]).map((w) => w.id)).toEqual([ws2.id]);
  });

  it('rejects invalid workspace bodies and non-JSON bodies with 400', async () => {
    const ctx = await startServer();
    const invalidBodies: unknown[] = [
      { name: '   ', slug: 'ok-slug-1' },
      { name: 'ok', slug: '' },
      { name: 'ok', slug: '  ' },
      { name: 42, slug: 'ok-slug-2' },
      { name: 'bad\0name', slug: 'ok-slug-3' },
      { name: 'ok', slug: 'bad\0slug' },
      { name: 'missing-slug' },
    ];
    for (const body of invalidBodies) {
      const result = await api(ctx, 'alice', 'POST', '/v1/workspaces', body);
      expect(result.status).toBe(400);
      expect(errorCode(result.text)).toBe('invalid_body');
    }

    for (const raw of ['', '   ', '{not-json', '[]', 'null', '123', '"str"']) {
      const result = await api(ctx, 'alice', 'POST', '/v1/workspaces', raw);
      expect(result.status).toBe(400);
      expect(errorCode(result.text)).toBe('invalid_json');
    }

    const list = await api(ctx, 'alice', 'GET', '/v1/workspaces');
    expect(list.json()).toEqual([]);
  });
});

describe('page CRUD, tree moves, cycles, and deletion', () => {
  it('supports create/list/rename/move/root-move with exact DTO shapes', async () => {
    const ctx = await startServer();
    const ws = await createWorkspace(ctx, 'alice', 'Space', 'space-1');
    const base = `/v1/workspaces/${ws.id}/pages`;

    const root1 = await createPage(ctx, 'alice', ws.id, 'Root 1');
    expectExactKeys(root1, ['id', 'title', 'parentId', 'kind', 'icon', 'cover']);
    expect(root1.kind).toBe('page');
    expect(root1.parentId).toBeNull();

    const root2 = await createPage(ctx, 'alice', ws.id, 'Root 2', null);
    expect(root2.parentId).toBeNull();

    const child = await createPage(ctx, 'alice', ws.id, 'Child', root1.id);
    expect(child.parentId).toBe(root1.id);
    expect(child.kind).toBe('page');

    const forged = await api(ctx, 'alice', 'POST', base, {
      title: 'Forged',
      kind: 'database_row',
      workspaceId: UUID_A,
    });
    expect(forged.status).toBe(201);
    expect((forged.json() as { kind: string }).kind).toBe('page');

    const list = await api(ctx, 'alice', 'GET', base);
    expect(list.status).toBe(200);
    const items = list.json() as { id: string }[];
    expect(items.map((p) => p.id)).toEqual([
      root1.id,
      root2.id,
      child.id,
      (forged.json() as { id: string }).id,
    ]);
    for (const item of items) {
      expectExactKeys(item, ['id', 'title', 'parentId', 'kind', 'icon', 'cover']);
    }

    const rename = await api(ctx, 'alice', 'PATCH', `/v1/pages/${child.id}`, { title: 'Renamed' });
    expect(rename.status).toBe(200);
    expect(rename.json()).toMatchObject({ title: 'Renamed', parentId: root1.id });

    const move = await api(ctx, 'alice', 'PATCH', `/v1/pages/${child.id}`, { parentId: root2.id });
    expect(move.status).toBe(200);
    expect(move.json()).toMatchObject({ title: 'Renamed', parentId: root2.id });

    const both = await api(ctx, 'alice', 'PATCH', `/v1/pages/${child.id}`, {
      title: 'Both',
      parentId: root1.id,
    });
    expect(both.json()).toMatchObject({ title: 'Both', parentId: root1.id });

    const toRoot = await api(ctx, 'alice', 'PATCH', `/v1/pages/${child.id}`, { parentId: null });
    expect(toRoot.json()).toMatchObject({ title: 'Both', parentId: null });

    for (const badPatch of [
      {},
      { title: null },
      { parentId: 'not-uuid' },
      { title: 'bad\0title' },
    ]) {
      const bad = await api(ctx, 'alice', 'PATCH', `/v1/pages/${child.id}`, badPatch);
      expect(bad.status).toBe(400);
    }
    const unchanged = await api(ctx, 'alice', 'GET', base);
    const childAfter = (
      unchanged.json() as { id: string; title: string; parentId: string | null }[]
    ).find((p) => p.id === child.id);
    expect(childAfter).toMatchObject({ title: 'Both', parentId: null });
  });

  it('rejects bad route IDs, wrong methods, and unknown paths with exact statuses', async () => {
    const spy = { count: 0 };
    const inner = createInMemoryWorkspacePageStore();
    const store: WorkspacePageStore = {
      async listWorkspaces(u) {
        spy.count += 1;
        return inner.listWorkspaces(u);
      },
      async createWorkspace(u, i) {
        spy.count += 1;
        return inner.createWorkspace(u, i);
      },
      async listPages(u, w) {
        spy.count += 1;
        return inner.listPages(u, w);
      },
      async createPage(u, w, i) {
        spy.count += 1;
        return inner.createPage(u, w, i);
      },
      async updatePage(u, p, patch) {
        spy.count += 1;
        return inner.updatePage(u, p, patch);
      },
      async deletePage(u, p) {
        spy.count += 1;
        return inner.deletePage(u, p);
      },
    };
    const ctx = await startServer({ store });

    const badWs = await api(ctx, 'alice', 'GET', '/v1/workspaces/not-a-uuid/pages');
    expect(badWs.status).toBe(400);
    expect(errorCode(badWs.text)).toBe('invalid_workspace_id');

    const badPage = await api(ctx, 'alice', 'PATCH', '/v1/pages/nope', { title: 'x' });
    expect(badPage.status).toBe(400);
    expect(errorCode(badPage.text)).toBe('invalid_page_id');

    const badEncoding = await api(ctx, 'alice', 'PATCH', '/v1/pages/%ZZ', { title: 'x' });
    expect(badEncoding.status).toBe(400);

    expect(spy.count).toBe(0);

    const wrongOnWorkspaces = await api(ctx, 'alice', 'PUT', '/v1/workspaces', {
      name: 'x',
      slug: 'x',
    });
    expect(wrongOnWorkspaces.status).toBe(405);
    expect(wrongOnWorkspaces.headers.get('allow')).toBe('GET, POST');
    expect(errorCode(wrongOnWorkspaces.text)).toBe('method_not_allowed');

    const wrongOnPagesRoute = await api(ctx, 'alice', 'DELETE', `/v1/workspaces/${UUID_A}/pages`);
    expect(wrongOnPagesRoute.status).toBe(405);
    expect(wrongOnPagesRoute.headers.get('allow')).toBe('GET, POST');

    const wrongOnPage = await api(ctx, 'alice', 'GET', `/v1/pages/${UUID_A}`);
    expect(wrongOnPage.status).toBe(405);
    expect(wrongOnPage.headers.get('allow')).toBe('PATCH, DELETE');

    const unauthWrongMethod = await api(ctx, undefined, 'PUT', '/v1/workspaces');
    expect(unauthWrongMethod.status).toBe(401);
    expect(spy.count).toBe(0);

    const unknown = await api(ctx, undefined, 'GET', '/v1/unknown');
    expect(unknown.status).toBe(404);
    expect(unknown.text).toBe('');

    const trailing = await api(ctx, undefined, 'GET', '/v1/workspaces/');
    expect(trailing.status).toBe(404);
    expect(trailing.text).toBe('');

    const health = await fetch(`${ctx.url}/v1/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok', version: 'v1' });
  });

  it('rejects self and indirect cycles with 409 and resolves concurrent moves atomically', async () => {
    const ctx = await startServer();
    const ws = await createWorkspace(ctx, 'alice', 'Tree', 'tree-cycles');
    const base = `/v1/workspaces/${ws.id}/pages`;

    const a = await createPage(ctx, 'alice', ws.id, 'A');
    const b = await createPage(ctx, 'alice', ws.id, 'B', a.id);
    const c = await createPage(ctx, 'alice', ws.id, 'C', b.id);

    const selfMove = await api(ctx, 'alice', 'PATCH', `/v1/pages/${a.id}`, { parentId: a.id });
    expect(selfMove.status).toBe(409);
    expect(errorCode(selfMove.text)).toBe('page_cycle');

    const rootUnderGrandchild = await api(ctx, 'alice', 'PATCH', `/v1/pages/${a.id}`, {
      parentId: c.id,
    });
    expect(rootUnderGrandchild.status).toBe(409);
    expect(errorCode(rootUnderGrandchild.text)).toBe('page_cycle');

    const listAfter = await (await api(ctx, 'alice', 'GET', base)).json();
    expect(listAfter).toHaveLength(3);

    const x = await createPage(ctx, 'alice', ws.id, 'X');
    const y = await createPage(ctx, 'alice', ws.id, 'Y');
    const [r1, r2] = await Promise.all([
      api(ctx, 'alice', 'PATCH', `/v1/pages/${x.id}`, { parentId: y.id }),
      api(ctx, 'alice', 'PATCH', `/v1/pages/${y.id}`, { parentId: x.id }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);

    const afterList = (await (await api(ctx, 'alice', 'GET', base)).json()) as {
      id: string;
      parentId: string | null;
    }[];
    const parentById = new Map(afterList.map((p) => [p.id, p.parentId]));
    for (const start of [x.id, y.id, a.id]) {
      const seen = new Set<string>();
      let cur = parentById.get(start) ?? null;
      while (cur !== null) {
        expect(seen.has(cur)).toBe(false);
        seen.add(cur);
        cur = parentById.get(cur) ?? null;
      }
    }

    const missingParent = await api(ctx, 'alice', 'POST', base, {
      title: 'orphan',
      parentId: UUID_A,
    });
    expect(missingParent.status).toBe(400);
    expect(errorCode(missingParent.text)).toBe('invalid_parent');
  });

  it('rejects cross-workspace parents with 400 and non-leaf deletes with 409', async () => {
    const ctx = await startServer();
    const wsA = await createWorkspace(ctx, 'alice', 'A Space', 'a-space-del');
    const wsB = await createWorkspace(ctx, 'alice', 'B Space', 'b-space-del');
    const pageA = await createPage(ctx, 'alice', wsA.id, 'A child holder');
    const childA = await createPage(ctx, 'alice', wsA.id, 'A child', pageA.id);
    const pageB = await createPage(ctx, 'alice', wsB.id, 'B page');

    const crossCreate = await api(ctx, 'alice', 'POST', `/v1/workspaces/${wsA.id}/pages`, {
      title: 'cross',
      parentId: pageB.id,
    });
    expect(crossCreate.status).toBe(400);
    expect(errorCode(crossCreate.text)).toBe('invalid_parent');

    const crossMove = await api(ctx, 'alice', 'PATCH', `/v1/pages/${pageA.id}`, {
      parentId: pageB.id,
    });
    expect(crossMove.status).toBe(400);
    expect(errorCode(crossMove.text)).toBe('invalid_parent');

    const nonLeaf = await api(ctx, 'alice', 'DELETE', `/v1/pages/${pageA.id}`);
    expect(nonLeaf.status).toBe(409);
    expect(errorCode(nonLeaf.text)).toBe('page_has_children');
    const stillThere = await api(ctx, 'alice', 'GET', `/v1/workspaces/${wsA.id}/pages`);
    expect((stillThere.json() as { id: string }[]).map((p) => p.id).sort()).toEqual(
      [pageA.id, childA.id].sort(),
    );
  });

  it('deletes leaves with 204, returns 404 on repeat, and blocks non-leaf deletes', async () => {
    const ctx = await startServer();
    const ws = await createWorkspace(ctx, 'alice', 'Del', 'del-space');
    const parent = await createPage(ctx, 'alice', ws.id, 'Parent');
    const child = await createPage(ctx, 'alice', ws.id, 'Child', parent.id);

    const blocked = await api(ctx, 'alice', 'DELETE', `/v1/pages/${parent.id}`);
    expect(blocked.status).toBe(409);
    expect(errorCode(blocked.text)).toBe('page_has_children');

    const delChild = await api(ctx, 'alice', 'DELETE', `/v1/pages/${child.id}`);
    expect(delChild.status).toBe(204);
    expect(delChild.text).toBe('');

    const repeat = await api(ctx, 'alice', 'DELETE', `/v1/pages/${child.id}`);
    expect(repeat.status).toBe(404);
    expect(errorCode(repeat.text)).toBe('page_not_found');

    const delParent = await api(ctx, 'alice', 'DELETE', `/v1/pages/${parent.id}`);
    expect(delParent.status).toBe(204);

    const list = await api(ctx, 'alice', 'GET', `/v1/workspaces/${ws.id}/pages`);
    expect(list.json()).toEqual([]);
  });
});

describe('cross-workspace isolation over HTTP', () => {
  it('returns 404 for non-members and never leaks or mutates another tenant rows', async () => {
    const ctx = await startServer();
    const wsA = await createWorkspace(ctx, 'alice', 'Alice Space', 'alice-isolation');
    const wsB = await createWorkspace(ctx, 'bob', 'Bob Space', 'bob-isolation');
    const bRoot = await createPage(ctx, 'bob', wsB.id, 'BOB-TOP-SECRET-DISTINCTIVE-7788');
    const bChild = await createPage(ctx, 'bob', wsB.id, 'BOB-CHILD-SECRET-8899', bRoot.id);

    const bobBefore = await api(ctx, 'bob', 'GET', `/v1/workspaces/${wsB.id}/pages`);
    const bobBeforeText = bobBefore.text;

    const attacks = [
      await api(ctx, 'alice', 'GET', `/v1/workspaces/${wsB.id}/pages`),
      await api(ctx, 'alice', 'POST', `/v1/workspaces/${wsB.id}/pages`, { title: 'intrude' }),
      await api(ctx, 'alice', 'PATCH', `/v1/pages/${bRoot.id}`, { title: 'hacked' }),
      await api(ctx, 'alice', 'PATCH', `/v1/pages/${bChild.id}`, { parentId: null }),
      await api(ctx, 'alice', 'DELETE', `/v1/pages/${bChild.id}`),
      await api(ctx, 'charlie', 'GET', `/v1/workspaces/${wsA.id}/pages`),
      await api(ctx, 'charlie', 'DELETE', `/v1/pages/${bChild.id}`),
    ];
    for (const attack of attacks) {
      expect(attack.status).toBe(404);
      expect(attack.text).not.toContain('BOB-TOP-SECRET');
      expect(attack.text).not.toContain('BOB-CHILD-SECRET');
    }

    const aliceWsList = await api(ctx, 'alice', 'GET', '/v1/workspaces');
    expect(aliceWsList.text).not.toContain(wsB.id);

    const bobAfter = await api(ctx, 'bob', 'GET', `/v1/workspaces/${wsB.id}/pages`);
    expect(bobAfter.text).toBe(bobBeforeText);
    expect(bobAfter.text).toContain('BOB-TOP-SECRET-DISTINCTIVE-7788');
  });
});

describe('CORS on protected routes', () => {
  function expectCleanCors(response: { status: number; headers: Headers }, matchedOrigin: boolean) {
    expect(response.headers.get('vary')).toBe('Origin');
    if (matchedOrigin) {
      expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    } else {
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
    }
    if (response.status !== 204) {
      expect(response.headers.get('access-control-allow-methods')).toBeNull();
      expect(response.headers.get('access-control-allow-headers')).toBeNull();
    }
  }

  it('handles matching and disallowed preflights without auth or store calls', async () => {
    const inner = createInMemoryWorkspacePageStore();
    let calls = 0;
    const store: WorkspacePageStore = new Proxy(inner, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          calls += 1;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const ctx = await startServer({ store, corsOrigin: ORIGIN });

    const cases = [
      { path: '/v1/workspaces', method: 'GET', allow: 'GET, POST' },
      { path: '/v1/workspaces', method: 'POST', allow: 'GET, POST' },
      { path: `/v1/workspaces/${UUID_A}/pages`, method: 'GET', allow: 'GET, POST' },
      { path: `/v1/workspaces/${UUID_A}/pages`, method: 'POST', allow: 'GET, POST' },
      { path: `/v1/pages/${UUID_A}`, method: 'PATCH', allow: 'PATCH, DELETE' },
      { path: `/v1/pages/${UUID_A}`, method: 'DELETE', allow: 'PATCH, DELETE' },
    ];
    for (const item of cases) {
      const preflight = await api(ctx, undefined, 'OPTIONS', item.path, undefined, {
        origin: ORIGIN,
        'access-control-request-method': item.method,
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-methods')).toBe(item.allow);
      expect(preflight.headers.get('access-control-allow-headers')).toBe(
        'authorization, content-type',
      );
      expect(preflight.headers.get('content-length')).toBe('0');
      expect(preflight.text).toBe('');
      expectCleanCors(preflight, true);
    }
    expect(calls).toBe(0);

    const badPreflights = [
      { path: '/v1/workspaces', origin: 'http://evil.example', method: 'GET' },
      { path: '/v1/workspaces', origin: ORIGIN, method: 'DELETE' },
      { path: `/v1/pages/${UUID_A}`, origin: ORIGIN, method: 'GET' },
      { path: `/v1/pages/${UUID_A}`, origin: ORIGIN, method: 'get' },
    ];
    for (const item of badPreflights) {
      const preflight = await api(ctx, undefined, 'OPTIONS', item.path, undefined, {
        origin: item.origin,
        'access-control-request-method': item.method,
      });
      expect(preflight.status).toBe(405);
      expect(preflight.headers.get('access-control-allow-methods')).toBeNull();
      expect(preflight.headers.get('access-control-allow-headers')).toBeNull();
      expect(preflight.text).toBe('');
      expectCleanCors(preflight, item.origin === ORIGIN);
    }

    const missingAcrm = await api(ctx, undefined, 'OPTIONS', '/v1/workspaces', undefined, {
      origin: ORIGIN,
    });
    expect(missingAcrm.status).toBe(405);
    expectCleanCors(missingAcrm, true);
    expect(calls).toBe(0);

    const okGet = await api(ctx, 'alice', 'GET', '/v1/workspaces', undefined, { origin: ORIGIN });
    expect(okGet.status).toBe(200);
    expectCleanCors(okGet, true);

    const unauthorized = await api(ctx, undefined, 'GET', '/v1/workspaces', undefined, {
      origin: ORIGIN,
    });
    expect(unauthorized.status).toBe(401);
    expectCleanCors(unauthorized, true);
    expect(calls).toBe(1);
  });
});

describe('body size, content-type leniency, and error safety', () => {
  it('parses JSON sent with default fetch text/plain content-type', async () => {
    const ctx = await startServer();
    const response = await fetch(`${ctx.url}/v1/workspaces`, {
      method: 'POST',
      headers: { authorization: 'Bearer stub:alice' },
      body: JSON.stringify({ name: 'Plain CT', slug: 'plain-content-type' }),
    });
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.status).toBe(201);
  });

  it('returns 413 JSON (not socket reset) on oversize bodies and stays healthy', async () => {
    const ctx = await startServer();
    const bigTitle = 'x'.repeat(1_048_576 + 1024);
    const response = await api(ctx, 'alice', 'POST', `/v1/workspaces/${UUID_A}/pages`, {
      title: bigTitle,
    });
    expect(response.status).toBe(413);
    expect(errorCode(response.text)).toBe('payload_too_large');
    expect(response.headers.get('connection')).toBe('close');

    const health = await fetch(`${ctx.url}/v1/health`);
    expect(health.status).toBe(200);

    const okWs = await api(ctx, 'alice', 'POST', '/v1/workspaces', {
      name: 'After big',
      slug: 'after-big-body',
    });
    expect(okWs.status).toBe(201);
  });

  it('maps unexpected store errors to generic 500, calls onError once, and keeps serving', async () => {
    const inner = createInMemoryWorkspacePageStore({ now: makeClock(), createId: makeIds() });
    let failures = 1;
    const store: WorkspacePageStore = {
      ...inner,
      async listWorkspaces(userId) {
        if (failures > 0) {
          failures -= 1;
          throw new Error('secret-sql-or-token-detail-9911');
        }
        return inner.listWorkspaces(userId);
      },
    };
    const onError = vi.fn();
    const ctx = await startServer({ store, onError });

    const failed = await api(ctx, 'alice', 'GET', '/v1/workspaces');
    expect(failed.status).toBe(500);
    expect(errorCode(failed.text)).toBe('internal_error');
    expect(failed.text).not.toContain('secret-sql-or-token-detail-9911');
    expect(onError).toHaveBeenCalledTimes(1);

    const second = await api(ctx, 'alice', 'GET', '/v1/workspaces');
    expect(second.status).toBe(200);
    const ws = await createWorkspace(ctx, 'alice', 'Still alive', 'still-alive-ws');
    expect(ws.id).toBeDefined();
    const health = await fetch(`${ctx.url}/v1/health`);
    expect(health.status).toBe(200);
  });

  it('defaults createApiServer() to a working in-memory store', async () => {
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
    if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
    const ctx = { url: `http://127.0.0.1:${address.port}` };
    const created = await api(ctx, 'alice', 'POST', '/v1/workspaces', {
      name: 'Default',
      slug: 'default-memory-store',
    });
    expect(created.status).toBe(201);
  });
});

class TextOutput {
  text = '';
  write(chunk: string): void {
    this.text += chunk;
  }
}

describe('runServer store and API_WORKSPACE_IDS wiring', () => {
  it('uses injected store even when DATABASE_URL points to an unreachable database', async () => {
    const store = createInMemoryWorkspacePageStore({ now: makeClock(), createId: makeIds() });
    const signals = new EventEmitter();
    const stdout = new TextOutput();
    const stderr = new TextOutput();
    const env: Environment = {
      API_HOST: '127.0.0.1',
      API_PORT: '0',
      DATABASE_URL: 'postgresql://should-not-be-used@127.0.0.1:1/unused',
    };
    const exitPromise = runServer({ env, signals, stdout, stderr, store });
    await vi.waitFor(() => expect(stdout.text).toContain('Listening on'), { interval: 5 });
    const match = /Listening on (http:\/\/[^\s]+)/.exec(stdout.text);
    const url = match?.[1] ?? '';
    const ctx = { url };

    const ws = await createWorkspace(ctx as TestContext, 'alice', 'Injected', 'injected-wins');
    expect(ws.slug).toBe('injected-wins');
    expect(stderr.text).toBe('');
    expect(signals.eventNames()).toEqual(['SIGINT', 'SIGTERM']);

    signals.emit('SIGTERM');
    expect(await exitPromise).toBe(0);
    expect(signals.eventNames()).toEqual([]);
    expect(stderr.text).toBe('');
  });

  it('accepts valid API_WORKSPACE_IDS and rejects invalid values before listen', async () => {
    const signals = new EventEmitter();
    const stdout = new TextOutput();
    const stderr = new TextOutput();
    const exitPromise = runServer({
      env: { API_PORT: '0', API_WORKSPACE_IDS: `${UUID_A}, ${UUID_A}` },
      signals,
      stdout,
      stderr,
    });
    await vi.waitFor(() => expect(stdout.text).toContain('Listening on'), { interval: 5 });
    signals.emit('SIGINT');
    expect(await exitPromise).toBe(0);
    expect(signals.eventNames()).toEqual([]);
    expect(stderr.text).toBe('');

    const listenSpy = vi.spyOn(Server.prototype, 'listen');
    const initialSigint = process.listenerCount('SIGINT');
    const initialSigterm = process.listenerCount('SIGTERM');
    for (const bad of ['not-a-uuid', `${UUID_A},,${UUID_A}`, `${UUID_A},`]) {
      const badStdout = new TextOutput();
      const badStderr = new TextOutput();
      const badSignals = new EventEmitter();
      const code = await runServer({
        env: { API_PORT: '0', API_WORKSPACE_IDS: bad },
        signals: badSignals,
        stdout: badStdout,
        stderr: badStderr,
      });
      expect(code).toBe(1);
      expect(badStdout.text).toBe('');
      expect(badStderr.text).toBe('API_WORKSPACE_IDS must be a comma-separated list of UUIDs\n');
      expect(badSignals.eventNames()).toEqual([]);
    }
    expect(listenSpy).not.toHaveBeenCalled();
    expect(process.listenerCount('SIGINT')).toBe(initialSigint);
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm);
  });
});

describe('runServer bounded Postgres pool shutdown', () => {
  function fakeOwnedPool(endImpl: () => Promise<void>) {
    const emitter = new EventEmitter() as EventEmitter & {
      end: () => Promise<void>;
      _clients: { connection: { stream: { destroy(): void } } }[];
    };
    const outstandingQueries = new Set(['query-blocked-on-lock']);
    const destroySocket = vi.fn(() => {
      outstandingQueries.clear();
    });
    emitter._clients = [{ connection: { stream: { destroy: destroySocket } } }];
    emitter.end = vi.fn(endImpl);
    return {
      pool: emitter as unknown as Pool,
      outstandingQueries,
      destroySocket,
      end: emitter.end,
    };
  }

  it('bounds SIGTERM pool shutdown with an outstanding query and tears down hung client sockets', async () => {
    const rlsFake = fakeOwnedPool(() => new Promise<void>(() => undefined));
    const adminFake = fakeOwnedPool(() => new Promise<void>(() => undefined));
    const pools = [rlsFake, adminFake];
    const signals = new EventEmitter();
    const stdout = new TextOutput();
    const stderr = new TextOutput();
    let poolIndex = 0;
    const createPool = vi.fn(() => {
      const next = pools[poolIndex++];
      if (!next) throw new Error('unexpected extra pool');
      return next.pool;
    });
    const exitPromise = runServer({
      env: {
        API_HOST: '127.0.0.1',
        API_PORT: '0',
        DATABASE_URL: 'postgresql://unused@127.0.0.1:1/unused',
      },
      signals,
      stdout,
      stderr,
      stopLimitMs: 50,
      createPool,
    });
    cleanups.push(() => {
      signals.emit('SIGTERM');
      return exitPromise;
    });

    await vi.waitFor(() => expect(stdout.text).toContain('Listening on'), { interval: 5 });
    expect(rlsFake.outstandingQueries.size).toBe(1);

    const startedAt = performance.now();
    signals.emit('SIGTERM');
    expect(await exitPromise).toBe(1);
    const elapsed = performance.now() - startedAt;

    expect(elapsed).toBeLessThan(2_000);
    expect(createPool).toHaveBeenCalledTimes(2);
    for (const fake of pools) {
      expect(fake.end).toHaveBeenCalledTimes(1);
      expect(fake.destroySocket).toHaveBeenCalledTimes(1);
      expect(fake.outstandingQueries.size).toBe(0);
    }
    expect(stderr.text).toBe('PostgreSQL pool close timed out\n');
    expect(signals.eventNames()).toEqual([]);
  });

  it('closes idle owned RLS and admin pools within the limit and reports pool end errors', async () => {
    for (const failure of [false, true]) {
      const rlsFake = fakeOwnedPool(() =>
        failure
          ? Promise.reject(new Error('pool close detail must not leak'))
          : Promise.resolve(undefined),
      );
      const adminFake = fakeOwnedPool(() => Promise.resolve(undefined));
      const pools = [rlsFake, adminFake];
      const signals = new EventEmitter();
      const stdout = new TextOutput();
      const stderr = new TextOutput();
      let poolIndex = 0;
      const exitPromise = runServer({
        env: {
          API_HOST: '127.0.0.1',
          API_PORT: '0',
          DATABASE_URL: 'postgresql://unused@127.0.0.1:1/unused',
          DATABASE_ADMIN_URL: 'postgresql://admin-unused@127.0.0.1:1/admin-db',
        },
        signals,
        stdout,
        stderr,
        stopLimitMs: 500,
        createPool: (config) => {
          const next = pools[poolIndex++];
          if (!next) throw new Error('unexpected extra pool');
          if (poolIndex === 1) {
            expect(config.connectionString).toBe('postgresql://unused@127.0.0.1:1/unused');
          } else {
            expect(config.connectionString).toBe('postgresql://admin-unused@127.0.0.1:1/admin-db');
          }
          return next.pool;
        },
      });
      await vi.waitFor(() => expect(stdout.text).toContain('Listening on'), { interval: 5 });
      signals.emit('SIGTERM');
      expect(await exitPromise).toBe(failure ? 1 : 0);
      for (const fake of pools) {
        expect(fake.end).toHaveBeenCalledTimes(1);
        expect(fake.destroySocket).not.toHaveBeenCalled();
      }
      expect(stderr.text).toBe(failure ? 'Failed to close PostgreSQL pool\n' : '');
    }
  });

  it('defaults the admin pool connection string when DATABASE_ADMIN_URL is unset', async () => {
    const rlsFake = fakeOwnedPool(() => Promise.resolve(undefined));
    const adminFake = fakeOwnedPool(() => Promise.resolve(undefined));
    const configs: string[] = [];
    const pools = [rlsFake.pool, adminFake.pool];
    const signals = new EventEmitter();
    const stdout = new TextOutput();
    const stderr = new TextOutput();
    let poolIndex = 0;
    const exitPromise = runServer({
      env: {
        API_HOST: '127.0.0.1',
        API_PORT: '0',
        DATABASE_URL: 'postgresql://rls-unused@127.0.0.1:1/rls-db',
      },
      signals,
      stdout,
      stderr,
      createPool: (config) => {
        configs.push(config.connectionString);
        const next = pools[poolIndex++];
        if (!next) throw new Error('unexpected extra pool');
        return next;
      },
    });
    await vi.waitFor(() => expect(stdout.text).toContain('Listening on'), { interval: 5 });
    signals.emit('SIGTERM');
    expect(await exitPromise).toBe(0);
    expect(configs).toEqual([
      'postgresql://rls-unused@127.0.0.1:1/rls-db',
      'postgresql://notnote:notnote@127.0.0.1:5432/notnote',
    ]);
  });

  it('passes a bounded connection timeout to both owned pools', async () => {
    const rlsFake = fakeOwnedPool(() => Promise.resolve(undefined));
    const adminFake = fakeOwnedPool(() => Promise.resolve(undefined));
    const configs: { connectionString: string; connectionTimeoutMillis: number }[] = [];
    const pools = [rlsFake.pool, adminFake.pool];
    const signals = new EventEmitter();
    const stdout = new TextOutput();
    const stderr = new TextOutput();
    let poolIndex = 0;
    const exitPromise = runServer({
      env: {
        API_HOST: '127.0.0.1',
        API_PORT: '0',
        DATABASE_URL: 'postgresql://rls-unused@127.0.0.1:1/rls-db',
      },
      signals,
      stdout,
      stderr,
      createPool: (config) => {
        configs.push({
          connectionString: config.connectionString,
          connectionTimeoutMillis: config.connectionTimeoutMillis,
        });
        const next = pools[poolIndex++];
        if (!next) throw new Error('unexpected extra pool');
        return next;
      },
    });
    await vi.waitFor(() => expect(stdout.text).toContain('Listening on'), { interval: 5 });
    signals.emit('SIGTERM');
    expect(await exitPromise).toBe(0);
    expect(configs).toEqual([
      {
        connectionString: 'postgresql://rls-unused@127.0.0.1:1/rls-db',
        connectionTimeoutMillis: 5_000,
      },
      {
        connectionString: 'postgresql://notnote:notnote@127.0.0.1:5432/notnote',
        connectionTimeoutMillis: 5_000,
      },
    ]);
  });

  it('cancels a blackholed in-progress pg connection on SIGTERM and closes its socket before returning', async () => {
    const serverSideSockets = new Set<Socket>();
    const blackhole = createTcpServer((socket) => {
      serverSideSockets.add(socket);
      socket.on('close', () => serverSideSockets.delete(socket));
      socket.on('error', () => undefined);
    });
    cleanups.push(async () => {
      for (const socket of serverSideSockets) socket.destroy();
      if (blackhole.listening) {
        await new Promise<void>((resolve) => blackhole.close(() => resolve()));
      }
    });
    await new Promise<void>((resolve, reject) => {
      blackhole.once('error', reject);
      blackhole.listen({ host: '127.0.0.1', port: 0 }, () => resolve());
    });
    const address = blackhole.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Blackhole server did not bind a TCP port');
    }
    const blackholeUrl = `postgresql://user:pass@127.0.0.1:${address.port}/blackhole`;
    const ownedPools: Pool[] = [];
    const signals = new EventEmitter();
    const stdout = new TextOutput();
    const stderr = new TextOutput();
    let baseUrl = '';
    const exitPromise = runServer({
      env: {
        API_HOST: '127.0.0.1',
        API_PORT: '0',
        DATABASE_URL: blackholeUrl,
        DATABASE_ADMIN_URL: blackholeUrl,
      },
      signals,
      stdout,
      stderr,
      stopLimitMs: 80,
      createPool: (config) => {
        const pool = new Pool(config);
        ownedPools.push(pool);
        return pool;
      },
    });
    cleanups.push(async () => {
      signals.emit('SIGTERM');
      await exitPromise.catch(() => undefined);
    });
    await vi.waitFor(() => expect(stdout.text).toContain('Listening on'), { interval: 5 });
    baseUrl = stdout.text.match(/Listening on (.*)\n/)?.[1] ?? '';
    expect(baseUrl).not.toBe('');

    const requestSettled = fetch(`${baseUrl}/v1/workspaces`, {
      headers: { authorization: 'Bearer stub:alice' },
    }).catch(() => undefined);

    interface ConnectingClient {
      readonly _connecting?: boolean;
      readonly connection?: { readonly stream?: Socket };
    }
    const poolInternals = (pool: Pool) =>
      pool as unknown as {
        readonly _clients: ConnectingClient[];
        readonly ended: boolean;
        readonly options: { readonly connectionTimeoutMillis?: number };
      };

    await vi.waitFor(
      () => {
        const adminClients = poolInternals(ownedPools[1] as Pool)._clients;
        expect(adminClients.length).toBe(1);
        expect(serverSideSockets.size).toBe(1);
      },
      { interval: 5, timeout: 2_000 },
    );
    const adminPool = poolInternals(ownedPools[1] as Pool);
    const connectingClient = adminPool._clients[0];
    expect(connectingClient?._connecting).toBe(true);
    expect(adminPool.options.connectionTimeoutMillis).toBe(5_000);
    const connectingStream = connectingClient?.connection?.stream;
    expect(connectingStream?.destroyed).toBe(false);

    const startedAt = performance.now();
    signals.emit('SIGTERM');
    const exitCode = await exitPromise;
    const elapsed = performance.now() - startedAt;

    expect(exitCode).toBe(1);
    expect(elapsed).toBeLessThan(2_000);
    expect(stderr.text).toBe('PostgreSQL pool close timed out\n');
    expect(connectingStream?.destroyed).toBe(true);
    expect(connectingStream?.closed).toBe(true);
    for (const pool of ownedPools) {
      expect(poolInternals(pool).ended).toBe(true);
      expect(poolInternals(pool)._clients.length).toBe(0);
    }
    const lingeringDbSockets = process
      ._getActiveHandles()
      .map((handle) => handle as unknown as { readonly remotePort?: number })
      .filter((handle) => handle.remotePort === address.port);
    expect(lingeringDbSockets).toHaveLength(0);
    await requestSettled;
    expect(signals.eventNames()).toEqual([]);
  });
});

describe('NotNoteError import sanity', () => {
  it('uses NotNoteError codes that match domain table', () => {
    const err = new NotNoteError('invalid_parent', 'Parent page does not belong to this workspace');
    expect(err.code).toBe('invalid_parent');
  });
});
