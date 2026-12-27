import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { ACCESS_LEVELS, resolveChainAccess, type AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import {
  canWriteUnderParent,
  effectivePageAccess,
  hasDeniedAncestorOnChain,
  isAccessLevel,
  isPageListVisible,
  pageChainFromParents,
  type GrantsByPageId,
} from '../src/page-grants';
import type { PageDto, WorkspacePageStore } from '../src/repository';
import { shouldEnforcePageGrants as enforceGrants } from '../src/postgres-store';
import { createApiServer } from '../src/server';

const W_A = '11111111-1111-4111-8111-111111111111';
const W_B = '22222222-2222-4222-8222-222222222222';
const U_M = 'aaaaaaaa-0000-4000-8000-000000000001';
const U_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const U_B2 = 'bbbbbbbb-0000-4000-8000-000000000003';
const U_C = 'cccccccc-0000-4000-8000-000000000004';
const ORIGIN = 'http://localhost:5173';
type Ctx = { url: string };
const cleanups: (() => Promise<unknown> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const makeIds = () => {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
};
const ws = (id: string, memberIds: string[]) => ({ id, name: 'W', slug: id, memberIds });
async function startServer(o: { store?: WorkspacePageStore; corsOrigin?: string } = {}) {
  const store = o.store ?? createInMemoryWorkspacePageStore();
  const server = createApiServer({ store, ...(o.corsOrigin ? { corsOrigin: o.corsOrigin } : {}) });
  cleanups.push(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((r) => server.close(() => r()));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
  return { url: `http://127.0.0.1:${address.port}`, store };
}
async function api(ctx: Ctx, user: string | undefined, method: string, p: string, body?: unknown) {
  const res = await fetch(`${ctx.url}${p}`, {
    method,
    headers: {
      ...(user === undefined ? {} : { authorization: `Bearer stub:${user}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: () => JSON.parse(text) as unknown,
  };
}
type Res = Awaited<ReturnType<typeof api>>;
const codeOf = (r: Res) => (r.json() as { error: { code: string } }).error.code;
const ok = async (p: Promise<Res>, status: number) => {
  const r = await p;
  expect(r.status, r.text).toBe(status);
};
const codeIs = async (p: Promise<Res>, code: string) => expect(codeOf(await p)).toBe(code);
async function forbid(p: Promise<Res>) {
  const r = await p;
  expect(r.status).toBe(403);
  expect(r.json()).toEqual({ error: 'forbidden' });
  expect(r.headers.get('content-type')).toBe('application/json');
  expect(r.headers.get('cache-control')).toBe('no-store');
}

async function listIds(ctx: Ctx, user: string, ws = W_A) {
  const r = await api(ctx, user, 'GET', `/v1/workspaces/${ws}/pages`);
  expect(r.status).toBe(200);
  const arr = r.json() as PageDto[];
  for (const p of arr) expect(Object.keys(p).sort()).toEqual(['id', 'kind', 'parentId', 'title']);
  return arr.map((p) => p.id);
}
const hasAll = (list: readonly string[], ids: readonly string[]) =>
  ids.forEach((id) => expect(list).toContain(id));
const put = (ctx: Ctx, user: string | undefined, p: string, u: string, body: unknown, ws = W_A) =>
  api(ctx, user, 'PUT', `/v1/workspaces/${ws}/pages/${p}/grants/${u}`, body);
const grant = async (ctx: Ctx, pid: string, uid: string, level: AccessLevel) => {
  const r = await put(ctx, U_M, pid, uid, { level });
  expect([r.status, r.json()]).toEqual([200, { pageId: pid, userId: uid, level }]);
};
const postUnder = (ctx: Ctx, user: string, parentId?: string, ws = W_A) =>
  api(ctx, user, 'POST', `/v1/workspaces/${ws}/pages`, {
    title: 'created',
    parentId: parentId ?? null,
  });
const patch = (ctx: Ctx, user: string, id: string, body: unknown) =>
  api(ctx, user, 'PATCH', `/v1/pages/${id}`, body);
const del = (ctx: Ctx, user: string, id: string) => api(ctx, user, 'DELETE', `/v1/pages/${id}`);

async function fixture() {
  const opts = { createId: makeIds(), workspaces: [ws(W_A, [U_M, U_B, U_B2]), ws(W_B, [U_C])] };
  const store = createInMemoryWorkspacePageStore(opts);
  const ctx = await startServer({ store });
  const R = await store.createPage(U_M, W_A, { title: 'R' });
  const C = await store.createPage(U_M, W_A, { title: 'C', parentId: R.id });
  const G = await store.createPage(U_M, W_A, { title: 'G', parentId: C.id });
  const H = await store.createPage(U_M, W_A, { title: 'H', parentId: G.id });
  const D = await store.createPage(U_M, W_A, { title: 'D', parentId: C.id });
  const L = await store.createPage(U_M, W_A, { title: 'L' });
  return { ...ctx, R, C, G, H, D, L };
}

describe('page grants', () => {
  it('pure helpers match resolveChainAccess and pin list vs single-page rules', () => {
    expect(ACCESS_LEVELS).toEqual(['none', 'read', 'comment', 'edit', 'manage']);
    for (const l of ACCESS_LEVELS) expect(isAccessLevel(l)).toBe(true);
    for (const bad of ['owner', '', 'READ', null, 1, {}, undefined])
      expect(isAccessLevel(bad)).toBe(false);
    const parents = new Map<string, string | null>([
      ['r', null],
      ['c', 'r'],
      ['g', 'c'],
      ['h', 'g'],
    ]);
    const chain = (id: string) => pageChainFromParents(parents, id);
    expect(chain('h')).toEqual(['h', 'g', 'c', 'r']);
    const gmap = (rec: Record<string, AccessLevel>): GrantsByPageId =>
      new Map(Object.entries(rec).map(([p, l]) => [p, new Map([[U_B, l]])]));
    const grants = gmap({ c: 'none', g: 'edit' });
    expect(effectivePageAccess(new Map(), chain('h'), U_B)).toBe('manage');
    expect(effectivePageAccess(new Map(), chain('h'), U_B, 'read')).toBe('read');
    expect(effectivePageAccess(grants, chain('c'), U_B)).toBe('none');
    expect(effectivePageAccess(grants, chain('g'), U_B)).toBe('edit');
    expect(effectivePageAccess(grants, chain('h'), U_B)).toBe('edit');
    expect(effectivePageAccess(grants, chain('h'), U_M)).toBe('manage');
    expect(effectivePageAccess(grants, chain('h'), U_B)).toBe(
      resolveChainAccess([undefined, 'edit', 'none', undefined], 'manage'),
    );
    expect(hasDeniedAncestorOnChain(grants, chain('c'), U_B)).toBe(false);
    expect(hasDeniedAncestorOnChain(grants, chain('h'), U_B)).toBe(true);
    for (const id of ['c', 'g', 'h']) expect(isPageListVisible(grants, chain(id), U_B)).toBe(false);
    expect(isPageListVisible(grants, chain('r'), U_B)).toBe(true);
    expect(canWriteUnderParent(grants, [], U_B)).toBe(true);
    expect(canWriteUnderParent(grants, chain('g'), U_B)).toBe(false);
    for (const l of ['read', 'comment'] as const) {
      expect(isPageListVisible(gmap({ c: l }), chain('h'), U_B)).toBe(true);
      expect(canWriteUnderParent(gmap({ c: l }), chain('c'), U_B)).toBe(false);
    }
    for (const l of ['edit', 'manage'] as const) {
      expect(canWriteUnderParent(gmap({ r: l }), chain('r'), U_B)).toBe(true);
    }
  });
  it('(a) no grants keeps member CRUD, moves, cycle/parent/child codes and DTO shapes unchanged', async () => {
    const ctx = await fixture();
    expect((await listIds(ctx, U_M)).length).toBe(6);
    const made = await postUnder(ctx, U_B);
    expect(made.status).toBe(201);
    const np = made.json() as PageDto;
    expect(Object.keys(np).sort()).toEqual(['id', 'kind', 'parentId', 'title']);
    await ok(postUnder(ctx, U_B2, ctx.R.id), 201);
    await ok(patch(ctx, U_B, np.id, { title: 'renamed' }), 200);
    await ok(patch(ctx, U_B, np.id, { parentId: ctx.R.id }), 200);
    await ok(patch(ctx, U_B, np.id, { parentId: null }), 200);
    await codeIs(patch(ctx, U_B, np.id, { parentId: np.id }), 'page_cycle');
    await codeIs(patch(ctx, U_B, ctx.R.id, { parentId: ctx.H.id }), 'page_cycle');
    await codeIs(patch(ctx, U_B, np.id, { parentId: randomUUID() }), 'invalid_parent');
    await codeIs(del(ctx, U_B, ctx.R.id), 'page_has_children');
    const d1 = await del(ctx, U_B, np.id);
    expect([d1.status, d1.text]).toEqual([204, '']);
    await codeIs(del(ctx, U_B, np.id), 'page_not_found');
    const getOne = await api(ctx, U_B, 'GET', `/v1/pages/${np.id}`);
    expect([getOne.status, getOne.headers.get('allow')]).toEqual([405, 'PATCH, DELETE']);
  });
  it('(b) none on child hides subtree and denies PATCH/move/DELETE/create with 403 and zero changes', async () => {
    const ctx = await fixture();
    const before = await ctx.store.listPages(U_M, W_A);
    await grant(ctx, ctx.C.id, U_B, 'none');
    const ids = await listIds(ctx, U_B);
    hasAll(ids, [ctx.R.id, ctx.L.id]);
    for (const id of [ctx.C.id, ctx.G.id, ctx.H.id, ctx.D.id]) expect(ids).not.toContain(id);
    for (const id of [ctx.C.id, ctx.G.id]) await forbid(patch(ctx, U_B, id, { title: 'no' }));
    await forbid(patch(ctx, U_B, ctx.G.id, { parentId: ctx.L.id }));
    await forbid(patch(ctx, U_B, ctx.G.id, { parentId: null }));
    await forbid(del(ctx, U_B, ctx.D.id));
    await forbid(postUnder(ctx, U_B, ctx.C.id));
    expect(await ctx.store.listPages(U_M, W_A)).toEqual(before);
    await ok(postUnder(ctx, U_B), 201);
    hasAll(await listIds(ctx, U_B2), [ctx.C.id, ctx.G.id, ctx.D.id]);
    await ok(patch(ctx, U_B2, ctx.G.id, { title: 'b2-ok' }), 200);
  });
  it('(c) read/comment on parent keep child listed and read-only while child edit overrides PATCH', async () => {
    const ctx = await fixture();
    for (const level of ['read', 'comment'] as const) {
      await grant(ctx, ctx.C.id, U_B, level);
      hasAll(await listIds(ctx, U_B), [ctx.C.id, ctx.G.id, ctx.H.id, ctx.D.id]);
      await forbid(patch(ctx, U_B, ctx.G.id, { title: 'no' }));
      await forbid(del(ctx, U_B, ctx.D.id));
      await forbid(postUnder(ctx, U_B, ctx.C.id));
    }
    await grant(ctx, ctx.C.id, U_B, 'read');
    await grant(ctx, ctx.D.id, U_B, 'edit');
    await ok(patch(ctx, U_B, ctx.D.id, { title: 'edit-ok' }), 200);
    await forbid(del(ctx, U_B, ctx.D.id));
    await ok(postUnder(ctx, U_B), 201);
  });
  it('(d) grandchild edit beats ancestor none on single page while list stays ancestor-hidden', async () => {
    const ctx = await fixture();
    await grant(ctx, ctx.C.id, U_B, 'none');
    await grant(ctx, ctx.G.id, U_B, 'edit');
    await ok(patch(ctx, U_B, ctx.G.id, { title: 'g-edit' }), 200);
    await ok(patch(ctx, U_B, ctx.H.id, { title: 'h-inherits-edit' }), 200);
    await forbid(del(ctx, U_B, ctx.H.id));
    await forbid(postUnder(ctx, U_B, ctx.G.id));
    const ids = await listIds(ctx, U_B);
    for (const id of [ctx.C.id, ctx.G.id, ctx.H.id]) expect(ids).not.toContain(id);
    const pId = ((await postUnder(ctx, U_M)).json() as PageDto).id;
    await grant(ctx, pId, U_B, 'read');
    await forbid(patch(ctx, U_B, ctx.G.id, { parentId: pId }));
    await ok(patch(ctx, U_B, ctx.G.id, { parentId: null }), 200);
    const after = await listIds(ctx, U_B);
    hasAll(after, [ctx.G.id, ctx.H.id]);
    expect(after).not.toContain(ctx.C.id);
  });
  it('(e) non-manager PUT is 403 and manager PUT applies on immediate next request (no cache)', async () => {
    const ctx = await fixture();
    await grant(ctx, ctx.L.id, U_B, 'edit');
    await forbid(put(ctx, U_B, ctx.L.id, U_B2, { level: 'none' }));
    await ok(patch(ctx, U_B2, ctx.L.id, { title: 'still-manage' }), 200);
    await grant(ctx, ctx.L.id, U_B, 'manage');
    await grant(ctx, ctx.L.id, U_B2, 'comment');
    await forbid(patch(ctx, U_B2, ctx.L.id, { title: 'no' }));
    await grant(ctx, ctx.L.id, U_B2, 'edit');
    await ok(patch(ctx, U_B2, ctx.L.id, { title: 'yes' }), 200);
    await forbid(del(ctx, U_B2, ctx.L.id));
    expect((await put(ctx, U_M, ctx.L.id, U_C, { level: 'read' })).status).toBe(400);
    await forbid(put(ctx, U_C, ctx.L.id, U_B, { level: 'none' }));
    for (const body of [{ level: 'owner' }, { level: 'READ' }, {}, { level: null }, { level: 1 }]) {
      expect((await put(ctx, U_C, ctx.L.id, U_B, body)).status).toBe(400);
      expect((await put(ctx, U_M, ctx.L.id, U_B, body)).status).toBe(400);
    }
  });
  it('(f) non-member cross-workspace keeps 404 on CRUD even with leftover grant rows', async () => {
    const leafId = '00000000-0000-4000-8000-000000000099';
    const grants = [{ workspaceId: W_A, pageId: leafId, userId: U_C, level: 'manage' as const }];
    let seq = 0;
    const fOpts = {
      createId: () => (seq++ === 0 ? leafId : randomUUID()),
      workspaces: [ws(W_A, [U_M, U_B]), ws(W_B, [U_C])],
      grants,
    };
    const store = createInMemoryWorkspacePageStore(fOpts);
    const ctx = await startServer({ store });
    await store.createPage(U_M, W_A, { title: 'secret-leaf' });
    await codeIs(api(ctx, U_C, 'GET', `/v1/workspaces/${W_A}/pages`), 'workspace_not_found');
    await ok(postUnder(ctx, U_C, undefined, W_A), 404);
    await codeIs(patch(ctx, U_C, leafId, { title: 'stolen' }), 'page_not_found');
    await codeIs(del(ctx, U_C, leafId), 'page_not_found');
    await ok(patch(ctx, U_C, leafId, { title: 'still' }), 404);
    await ok(postUnder(ctx, U_C, undefined, W_B), 201);
    expect(await listIds(ctx, U_C, W_B)).not.toContain(leafId);
    expect(await listIds(ctx, U_M, W_A)).toEqual([leafId]);
  });
  it('validates PUT before store (0 calls on 401/400/413), 405/CORS/404 and 6-method fakes', async () => {
    const inner = createInMemoryWorkspacePageStore({ workspaces: [ws(W_A, [U_M, U_B])] });
    let calls = 0;
    const spyStore = new Proxy(inner, {
      get: (target, prop) => {
        const fn = Reflect.get(target, prop);
        if (typeof fn !== 'function') return fn;
        return (...args: unknown[]) => {
          calls += 1;
          return fn.apply(target, args);
        };
      },
    });
    const ctx = await startServer({ store: spyStore, corsOrigin: ORIGIN });
    const page = await inner.createPage(U_M, W_A, { title: 'p' });
    const gUrl = `/v1/workspaces/${W_A}/pages/${page.id}/grants/${U_B}`;
    const checkZero = async (run: () => Promise<{ status: number }>, status: number) => {
      calls = 0;
      expect((await run()).status).toBe(status);
      expect(calls).toBe(0);
    };
    await checkZero(() => api(ctx, undefined, 'PUT', gUrl, { level: 'read' }), 401);
    const rawPut = (h: Record<string, string>) =>
      fetch(`${ctx.url}${gUrl}`, { method: 'PUT', headers: h });
    await checkZero(() => rawPut({ authorization: 'x' }), 401);
    for (const bad of [{ level: 'owner' }, '{', null])
      await checkZero(() => put(ctx, U_M, page.id, U_B, bad), 400);
    await checkZero(() => put(ctx, U_M, 'bad-page', U_B, { level: 'read' }), 400);
    await checkZero(() => put(ctx, U_M, page.id, 'bad-user', { level: 'read' }), 400);
    await checkZero(() => put(ctx, U_M, page.id, U_B, { level: 'read' }, 'bad-ws'), 400);
    const bigBody = `{"level":"read","pad":"${'x'.repeat(1_048_576)}"}`;
    await checkZero(() => api(ctx, U_M, 'PUT', gUrl, bigBody), 413);
    calls = 0;
    const wrongMethod = await api(ctx, U_M, 'POST', gUrl, {});
    expect([wrongMethod.status, wrongMethod.headers.get('allow'), calls]).toEqual([405, 'PUT', 0]);
    for (const suffix of ['/grants', `/grants/${U_B}/extra`]) {
      const r = await api(ctx, U_M, 'GET', `/v1/workspaces/${W_A}/pages/${page.id}${suffix}`);
      expect([r.status, r.text]).toEqual([404, '']);
    }
    const pre = await fetch(`${ctx.url}${gUrl}`, {
      method: 'OPTIONS',
      headers: { origin: ORIGIN, 'access-control-request-method': 'PUT' },
    });
    expect([pre.status, pre.headers.get('access-control-allow-methods')]).toEqual([204, 'PUT']);

    const six: WorkspacePageStore = {
      listWorkspaces: inner.listWorkspaces,
      createWorkspace: inner.createWorkspace,
      listPages: inner.listPages,
      createPage: inner.createPage,
      updatePage: inner.updatePage,
      deletePage: inner.deletePage,
    };
    const sixCtx = await startServer({ store: six });
    expect((await put(sixCtx, U_M, page.id, U_B, { level: 'read' })).status).toBe(404);
  });
  it('self-revocation, seed/runtime guards, cascade on delete, alice and mixed case', async () => {
    const ctx = await fixture();
    await grant(ctx, ctx.L.id, U_M, 'none');
    await forbid(patch(ctx, U_M, ctx.L.id, { title: 'self-denied' }));
    await forbid(put(ctx, U_M, ctx.L.id, U_B, { level: 'edit' }));
    const fixed = '00000000-0000-4000-8000-000000000123';
    const cOpts = { createId: () => fixed, workspaces: [ws(W_A, [U_M, U_B])] };
    const store = createInMemoryWorkspacePageStore(cOpts);
    const bs = { workspaceId: W_A, pageId: fixed, userId: U_B, level: 'bad' as const };
    expect(() => createInMemoryWorkspacePageStore({ grants: [bs] })).toThrowError(NotNoteError);
    await store.createPage(U_M, W_A, { title: 'first' });
    await store.putPageGrant?.(U_M, W_A, fixed, U_B, 'read');
    const upP = store.updatePage(U_B, fixed, { title: 'x' });
    await expect(upP).rejects.toMatchObject({ code: 'forbidden' });
    if (store.putPageGrant === undefined) throw new Error('missing putPageGrant');
    const rCall = Reflect.apply(store.putPageGrant, store, [U_M, W_A, fixed, U_B, 'owner']);
    await expect(rCall).rejects.toMatchObject({ code: 'invalid_body' });
    await store.deletePage(U_M, fixed);
    await store.createPage(U_M, W_A, { title: 'recreated-same-id' });
    expect((await store.updatePage(U_B, fixed, { title: 'cascade-ok' })).title).toBe('cascade-ok');
    const aliceId = resolveStubUserId('alice');
    const mid = 'AAAAAAAA-0000-4000-8000-000000000321';
    const aSeed = [{ workspaceId: W_A, pageId: mid, userId: aliceId, level: 'read' as const }];
    const aOpts = { createId: () => mid, workspaces: [ws(W_A, [U_M, aliceId])], grants: aSeed };
    const aliceStore = createInMemoryWorkspacePageStore(aOpts);
    const aliceCtx = await startServer({ store: aliceStore });
    await aliceStore.createPage(U_M, W_A, { title: 'alice-page' });
    await forbid(patch(aliceCtx, 'alice', mid, { title: 'no' }));
    expect(await listIds(aliceCtx, 'alice')).toEqual([mid.toLowerCase()]);
    const mPut = await put(aliceCtx, U_M, mid, aliceId, { level: 'manage' });
    expect(mPut.status).toBe(200);
    expect(mPut.json()).toEqual({ pageId: mid.toLowerCase(), userId: aliceId, level: 'manage' });
  });
  it('secure default enforces on pg.Pool, isolates legacy fakes, and parity-checks /updates', async () => {
    const rp = new Pool({ connectionString: 'postgresql://u:p@127.0.0.1:1/unused' });
    const lf = { connect: async () => ({}), query: async () => ({ rows: [] }) } as unknown as Pool;
    try {
      expect([enforceGrants(rp), enforceGrants(rp, false)]).toEqual([true, false]);
      expect([enforceGrants(lf), enforceGrants(lf, true)]).toEqual([false, true]);
    } finally {
      await rp.end();
    }
    const ctx = await fixture();
    const upUrl = (id: string) => `/v1/workspaces/${W_A}/pages/${id}/updates`;
    const b64 = Buffer.from('in-memory-secret-update').toString('base64');
    await ok(api(ctx, U_M, 'POST', upUrl(ctx.G.id), { update: b64 }), 201);
    await grant(ctx, ctx.C.id, U_B, 'none');
    await grant(ctx, ctx.L.id, U_B, 'read');
    for (const id of [ctx.C.id, ctx.G.id]) {
      for (const method of ['GET', 'POST'] as const) {
        const body = method === 'POST' ? { update: b64 } : undefined;
        const r = await api(ctx, U_B, method, upUrl(id), body);
        expect([r.status, codeOf(r), r.text.includes(b64)]).toEqual([404, 'page_not_found', false]);
      }
    }
    await ok(api(ctx, U_B, 'POST', upUrl(ctx.L.id), { update: b64 }), 201);
    const openGet = await api(ctx, U_B, 'GET', upUrl(ctx.L.id));
    const openCount = (openGet.json() as { updates: unknown[] }).updates.length;
    expect([openGet.status, openCount, openGet.text.includes(b64)]).toEqual([200, 1, true]);
    await codeIs(api(ctx, U_C, 'GET', upUrl(ctx.G.id)), 'workspace_not_found');
  });
});
