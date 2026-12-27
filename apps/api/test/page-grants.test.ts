import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { ACCESS_LEVELS, atLeast, resolveChainAccess, type AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import { Pool, type PoolClient } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import { createInMemoryPageUpdatesStore } from '../src/in-memory-page-updates-store';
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
import {
  ALL_PAGES_SQL,
  CHAIN_GRANTS_CTE_SQL,
  CHILD_PAGE_SQL,
  DELETE_PAGE_SQL,
  INSERT_PAGE_SQL,
  MEMBERSHIP_SQL,
  PAGE_ID_SQL,
  UPDATE_PAGE_SQL,
  WORKSPACE_USER_GRANTS_SQL,
  ADMIN_PAGE_WORKSPACE_SQL,
  createPostgresWorkspacePageStore,
  shouldEnforcePageGrants as enforceGrants,
} from '../src/postgres-store';
import { createApiServer, runServer } from '../src/server';
import {
  INSERT_PAGE_UPDATE_SQL,
  SELECT_PAGE_UPDATES_SQL,
  createPostgresPageUpdatesStore,
} from '../src/postgres-page-updates-store';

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
  const headers: Record<string, string> = {};
  if (user !== undefined) headers['authorization'] = `Bearer stub:${user}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const b = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  const init = { method, headers, ...(b !== undefined ? { body: b } : {}) };
  const res = await fetch(`${ctx.url}${p}`, init);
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
const rejectsCode = (p: Promise<unknown>, code: string) =>
  expect(p).rejects.toMatchObject({ code });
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
function wirePool() {
  const parents = new Map<string, string | null>();
  const wsOf = new Map<string, string>();
  const grants = new Map<string, Map<string, AccessLevel>>();
  const members: Record<string, string[]> = { [W_A]: [U_M, U_B, U_B2], [W_B]: [U_C] };
  const sqls: string[] = [];
  const docs: { page_id: string; seq: string; update: unknown; created_at: Date }[] = [];
  let seq = 0;
  type Row = Record<string, unknown>;
  const rows = (r: Row[]) => ({ rows: r, rowCount: r.length });
  const chain = (ws: string, id: string, uid: string): Row[] => {
    const out: Row[] = [];
    for (
      let cur: string | null = id;
      cur !== null && wsOf.get(cur) === ws && !out.some((r) => r['page_id'] === cur);
      cur = parents.get(cur) ?? null
    )
      out.push({ page_id: cur, depth: out.length, level: grants.get(cur)?.get(uid) ?? null });
    return out;
  };
  const titles = new Map<string, string>();
  const pageRow = (id: string) => ({
    id,
    title: titles.get(id) ?? id,
    parent_id: parents.get(id) ?? null,
    kind: 'page',
  });
  const upd = (p: unknown[]) => {
    titles.set(String(p[1]), String(p[2]));
    parents.set(String(p[1]), p[3] == null ? null : String(p[3]));
    return [pageRow(String(p[1]))];
  };
  const h: Record<string, (p: unknown[]) => Row[]> = {
    [MEMBERSHIP_SQL]: (p) => (members[String(p[0])]?.includes(String(p[1])) ? [{ one: 1 }] : []),
    [PAGE_ID_SQL]: (p) => (wsOf.get(String(p[1])) === String(p[0]) ? [{ id: p[1] }] : []),
    [CHAIN_GRANTS_CTE_SQL]: (p) => chain(String(p[0]), String(p[1]), String(p[2])),
    [WORKSPACE_USER_GRANTS_SQL]: (p) =>
      [...grants]
        .filter(([id, m]) => wsOf.get(id) === String(p[0]) && m.has(String(p[1])))
        .map(([id, m]) => ({ page_id: id, level: m.get(String(p[1])) ?? null })),
    [ALL_PAGES_SQL]: (p) =>
      [...wsOf.keys()].filter((id) => wsOf.get(id) === String(p[0])).map(pageRow),
    [CHILD_PAGE_SQL]: (p) =>
      [...parents].some(([id, par]) => wsOf.get(id) === String(p[0]) && par === String(p[1]))
        ? [{ id: 'c' }]
        : [],
    [UPDATE_PAGE_SQL]: (p) => upd(p),
    [INSERT_PAGE_SQL]: (p) => (wsOf.set(String(p[1]), String(p[0])), upd(p)),
    [DELETE_PAGE_SQL]: (p) => (wsOf.delete(String(p[1])), parents.delete(String(p[1])), []),
    [INSERT_PAGE_UPDATE_SQL]: (p) => {
      const s = String(++seq);
      docs.push({ page_id: String(p[1]), seq: s, update: p[2], created_at: new Date(0) });
      return [{ seq: s, created_at: new Date(0) }];
    },
    [SELECT_PAGE_UPDATES_SQL]: (p) =>
      docs
        .filter((d) => d.page_id === String(p[1]) && Number(d.seq) > Number(p[2]))
        .slice(0, Number(p[3])),
  };
  const query = async (sql: string, params: unknown[] = []) => {
    if (
      sql === 'BEGIN' ||
      sql === 'COMMIT' ||
      sql === 'ROLLBACK' ||
      sql.startsWith('SELECT set_config')
    )
      return rows([]);
    sqls.push(sql);
    return rows((h[sql] ?? (() => []))(params));
  };
  const client = { connection: { stream: { write: () => true } }, query, release: () => {} };
  const pool = {
    connect: async () => client,
    query: () => Promise.reject(new Error('no pool.query')),
  } as unknown as Pool;
  const adminPool = {
    query: async (sql: string, params: unknown[] = []) =>
      sql === ADMIN_PAGE_WORKSPACE_SQL
        ? rows(wsOf.has(String(params[0])) ? [{ workspace_id: wsOf.get(String(params[0])) }] : [])
        : rows([]),
  } as unknown as Pool;
  const addPage = (id: string, parentId: string | null) => {
    parents.set(id, parentId);
    wsOf.set(id, W_A);
  };
  const setGrant = (pid: string, uid: string, level: AccessLevel) =>
    grants.set(pid, (grants.get(pid) ?? new Map<string, AccessLevel>()).set(uid, level)).get(pid);
  return {
    pool,
    adminPool,
    client,
    sqls,
    addPage,
    setGrant: (pid: string, l: AccessLevel) => setGrant(pid, U_B, l),
  };
}
describe('page grants', () => {
  it('pure helpers match resolveChainAccess and pin list vs single-page rules', () => {
    expect(ACCESS_LEVELS).toEqual(['none', 'read', 'comment', 'edit', 'manage']);
    for (const l of ACCESS_LEVELS) expect(isAccessLevel(l)).toBe(true);
    for (const bad of ['owner', '', 'READ', null, 1, {}, undefined])
      expect(isAccessLevel(bad)).toBe(false);
    const parents = new Map<string, string | null>([['r', null]]).set('c', 'r');
    parents.set('g', 'c').set('h', 'g');
    const chain = (id: string) => pageChainFromParents(parents, id);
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
    for (const l of ['edit', 'manage'] as const)
      expect(canWriteUnderParent(gmap({ r: l }), chain('r'), U_B)).toBe(true);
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
    const w = [ws(W_A, [U_M, U_B]), ws(W_B, [U_C])];
    const fOpts = { createId: () => (seq++ === 0 ? leafId : randomUUID()), workspaces: w, grants };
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
    const oh = { origin: ORIGIN, 'access-control-request-method': 'PUT' };
    const pre = await fetch(`${ctx.url}${gUrl}`, { method: 'OPTIONS', headers: oh });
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
    await rejectsCode(store.updatePage(U_B, fixed, { title: 'x' }), 'forbidden');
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
  it('secure default enforces on wire clients via plain pool wrappers without instanceof, with explicit opt-out', async () => {
    const w = wirePool();
    const wireC = w.client as unknown as PoolClient;
    const legacyC = {
      query: async () => ({ rows: [] }),
      release: () => {},
    } as unknown as PoolClient;
    expect([enforceGrants(wireC), enforceGrants(wireC, false)]).toEqual([true, false]);
    expect([enforceGrants(legacyC), enforceGrants(legacyC, true)]).toEqual([false, true]);
    const [n, nc, eg, rp, cp, f] = Array.from({ length: 6 }, randomUUID);
    const tree: Record<string, string | null> = {
      [n]: null,
      [nc]: n,
      [eg]: nc,
      [rp]: null,
      [cp]: null,
      [f]: null,
    };
    for (const [pid, p] of Object.entries(tree)) w.addPage(pid, p);
    w.setGrant(n, 'none');
    w.setGrant(eg, 'edit');
    w.setGrant(rp, 'read');
    w.setGrant(cp, 'comment');
    const pgS = createPostgresWorkspacePageStore({ pool: w.pool, adminPool: w.adminPool });
    const listed = (await pgS.listPages(U_B, W_A)).map((p) => p.id);
    expect(listed.sort()).toEqual([cp, f, rp].sort());
    expect(w.sqls).toContain(WORKSPACE_USER_GRANTS_SQL);
    w.sqls.length = 0;
    await rejectsCode(pgS.updatePage(U_B, rp, { title: 'no' }), 'forbidden');
    await rejectsCode(pgS.updatePage(U_B, rp, { parentId: randomUUID() }), 'forbidden');
    await rejectsCode(pgS.createPage(U_B, W_A, { title: 'x', parentId: rp }), 'forbidden');
    await rejectsCode(pgS.deletePage(U_B, eg), 'forbidden');
    await rejectsCode(pgS.updatePage(U_B, n, { title: 'no' }), 'forbidden');
    expect(
      w.sqls.filter((x) => [UPDATE_PAGE_SQL, INSERT_PAGE_SQL, DELETE_PAGE_SQL].includes(x)),
    ).toEqual([]);
    const pal = pgS.pageAccessLevel;
    if (!pal) throw new Error('expected pageAccessLevel on Postgres store');
    expect(await pal(U_B, W_A, eg)).toBe('edit');
    await rejectsCode(pal(U_C, W_A, eg), 'workspace_not_found');
    await rejectsCode(pal(U_B, W_A, randomUUID()), 'page_not_found');
    const upS = createPostgresPageUpdatesStore({ pool: w.pool });
    await rejectsCode(upS.append(U_B, W_A, rp, Buffer.from('x')), 'forbidden');
    expect(w.sqls).not.toContain(INSERT_PAGE_UPDATE_SQL);
    expect((await upS.replay(U_B, W_A, rp, '0', 10)).updates).toHaveLength(0);
    await rejectsCode(upS.append(U_B, W_A, n, Buffer.from('x')), 'page_not_found');
    await rejectsCode(upS.replay(U_B, W_A, n, '0', 10), 'page_not_found');
    const optOut = createPostgresWorkspacePageStore({
      pool: w.pool,
      adminPool: w.adminPool,
      enforcePageGrants: false,
    });
    expect((await optOut.updatePage(U_B, rp, { title: 'opt-out-ok' })).title).toBe('opt-out-ok');
    const inMem = createInMemoryWorkspacePageStore({ workspaces: [ws(W_A, [U_M, U_B])] });
    const rpMem = await inMem.createPage(U_M, W_A, { title: 'rp' });
    await inMem.putPageGrant?.(U_M, W_A, rpMem.id, U_B, 'read');
    await rejectsCode(inMem.updatePage(U_B, rpMem.id, { parentId: randomUUID() }), 'forbidden');
  });
  it('PG pageAccessLevel default /updates wiring enforces effective ACL on createApiServer and runServer(store)', async () => {
    const w = wirePool();
    const [r, n, nc, eg, rp, cp, f] = Array.from({ length: 7 }, randomUUID);
    const tree: Record<string, string | null> = {
      [r]: null,
      [n]: r,
      [nc]: n,
      [eg]: nc,
      [rp]: null,
      [cp]: null,
      [f]: null,
    };
    for (const [pid, p] of Object.entries(tree)) w.addPage(pid, p);
    w.setGrant(n, 'none');
    w.setGrant(eg, 'edit');
    w.setGrant(rp, 'read');
    w.setGrant(cp, 'comment');
    const pgStore = createPostgresWorkspacePageStore({ pool: w.pool, adminPool: w.adminPool });
    const ctx1 = await startServer({ store: pgStore });
    const signals = new EventEmitter();
    const out = {
      text: '',
      write(s: string) {
        this.text += s;
      },
    };
    const exitP = runServer({
      env: { API_HOST: '127.0.0.1', API_PORT: '0' },
      signals,
      stdout: out,
      stderr: out,
      store: pgStore,
    });
    cleanups.push(async () => {
      if (signals.eventNames().length > 0) {
        signals.emit('SIGTERM');
        await exitP;
      }
    });
    for (let i = 0; i < 200 && !out.text.includes('Listening'); i++)
      await new Promise((res) => setTimeout(res, 5));
    const url2 = /Listening on (http:\/\/[^\s]+)/.exec(out.text)?.[1] ?? '';
    expect(url2).not.toBe('');
    const uPath = (pid: string) => `/v1/workspaces/${W_A}/pages/${pid}/updates`;
    const seedB = Buffer.from('seed-s').toString('base64');
    const cases: [string, number, number, number][] = [
      [n, 404, 404, 0],
      [nc, 404, 404, 0],
      [eg, 201, 200, 2],
      [rp, 403, 200, 1],
      [cp, 403, 200, 1],
      [f, 201, 200, 2],
    ];
    for (const base of [ctx1.url, url2]) {
      for (const pid of [eg, rp, cp, f])
        await ok(api({ url: base }, U_M, 'POST', uPath(pid), { update: seedB }), 201);
      for (const [pid, ps, gs, len] of cases) {
        const pr = await api({ url: base }, U_B, 'POST', uPath(pid), { update: 'bmV3' });
        expect(pr.status, pr.text).toBe(ps);
        if (ps === 403) expect(pr.json()).toEqual({ error: 'forbidden' });
        if (ps === 404) expect(codeOf(pr)).toBe('page_not_found');
        const gr = await api({ url: base }, U_B, 'GET', uPath(pid));
        expect(gr.status).toBe(gs);
        if (gs === 200) expect((gr.json() as { updates: unknown[] }).updates).toHaveLength(len);
      }
      for (const m of ['GET', 'POST'] as const) {
        const body = m === 'POST' ? { update: 'eA==' } : undefined;
        expect(codeOf(await api({ url: base }, U_C, m, uPath(eg), body))).toBe(
          'workspace_not_found',
        );
      }
      const lr = await api({ url: base }, U_B, 'GET', `/v1/workspaces/${W_A}/pages`);
      expect((lr.json() as PageDto[]).map((x) => x.id).sort()).toEqual([r, rp, cp, f].sort());
      w.sqls.length = 0;
      expect((await api({ url: base }, U_B, 'POST', uPath(rp), { update: 'eA==' })).status).toBe(
        403,
      );
      expect(w.sqls).toEqual([MEMBERSHIP_SQL, CHAIN_GRANTS_CTE_SQL]);
    }
    signals.emit('SIGTERM');
    expect(await exitP).toBe(0);
  });
  it('updates HTTP ACL uses effectivePageAccess without list ancestor-hidden filter', async () => {
    const ctx = await fixture();
    const upUrl = (id: string) => `/v1/workspaces/${W_A}/pages/${id}/updates`;
    const b64 = Buffer.from('seed-secret-bytes').toString('base64');
    for (const id of [ctx.C.id, ctx.G.id, ctx.L.id])
      await ok(api(ctx, U_M, 'POST', upUrl(id), { update: b64 }), 201);
    await grant(ctx, ctx.C.id, U_B, 'none');
    await grant(ctx, ctx.G.id, U_B, 'edit');
    await grant(ctx, ctx.L.id, U_B, 'read');
    await grant(ctx, ctx.D.id, U_B, 'comment');
    const listed = await listIds(ctx, U_B);
    for (const id of [ctx.C.id, ctx.G.id, ctx.H.id, ctx.D.id]) expect(listed).not.toContain(id);
    for (const id of [ctx.L.id, ctx.R.id]) expect(listed).toContain(id);
    type Tup = (string | number | boolean | null)[];
    const p404: Tup = [404, 'page_not_found', false, null];
    const f403: Tup = [403, 'forbidden', false, null];
    const checkUp = async (user: string, id: string, m: 'GET' | 'POST', exp: Tup) => {
      const r = await api(ctx, user, m, upUrl(id), m === 'POST' ? { update: b64 } : undefined);
      const j = r.json() as { error?: { code?: string } | string; updates?: unknown[] } | null;
      const code = typeof j?.error === 'string' ? j.error : (j?.error?.code ?? null);
      if (exp[0] === 403) expect(r.json()).toEqual({ error: 'forbidden' });
      expect([r.status, code, r.text.includes(b64), j?.updates?.length ?? null]).toEqual(exp);
    };
    for (const [id, ep, eg] of [
      [ctx.C.id, p404, p404],
      [ctx.G.id, [201, null, false, null], [200, null, true, 2]],
      [ctx.H.id, [201, null, false, null], [200, null, true, 1]],
      [ctx.L.id, f403, [200, null, true, 1]],
      [ctx.D.id, f403, [200, null, false, 0]],
    ] as [string, Tup, Tup][]) {
      await checkUp(U_B, id, 'POST', ep);
      await checkUp(U_B, id, 'GET', eg);
    }
    for (const m of ['GET', 'POST'] as const) {
      await checkUp(U_C, ctx.G.id, m, [404, 'workspace_not_found', false, null]);
      await checkUp(U_B, randomUUID(), m, p404);
    }
    const pal = ctx.store.pageAccessLevel;
    if (!pal) throw new Error('expected pageAccessLevel');
    expect(await pal(U_B, W_A, ctx.G.id)).toBe('edit');
    expect(await pal(U_B, W_A, ctx.C.id)).toBe('none');
    await rejectsCode(pal(U_C, W_A, ctx.G.id), 'workspace_not_found');
    await rejectsCode(pal(U_B, W_A, randomUUID()), 'page_not_found');
  });
  it('direct in-memory updates store passes action and enforces effective level thresholds', async () => {
    const store = createInMemoryWorkspacePageStore({ workspaces: [ws(W_A, [U_M, U_B])] });
    const p = await store.createPage(U_M, W_A, { title: 'root' });
    const n = await store.createPage(U_M, W_A, { title: 'denied', parentId: p.id });
    const g = await store.createPage(U_M, W_A, { title: 'grandchild', parentId: n.id });
    if (store.putPageGrant === undefined) throw new Error('missing putPageGrant');
    await store.putPageGrant(U_M, W_A, n.id, U_B, 'none');
    await store.putPageGrant(U_M, W_A, g.id, U_B, 'edit');
    const actions: unknown[] = [];
    const gm = (l: AccessLevel) => new Map<string, AccessLevel>([[U_B, l]]);
    const grants = new Map([[n.id, gm('none')]]).set(g.id, gm('edit'));
    const parents = new Map<string, string | null>([[p.id, null]]).set(n.id, p.id).set(g.id, n.id);
    const updates = createInMemoryPageUpdatesStore({
      checkPageAccess: (...args: unknown[]) => {
        const [uid, , pid, action] = args as [string, string, string, 'append' | 'replay'];
        actions.push(action);
        const level = effectivePageAccess(grants, pageChainFromParents(parents, pid), uid);
        if (level === 'none') throw new NotNoteError('page_not_found', 'Page not found');
        if (action === 'append' && !atLeast(level, 'edit'))
          throw new NotNoteError('forbidden', 'Forbidden');
      },
    });
    const bytes = Buffer.from('direct-update');
    await updates.append(U_M, W_A, n.id, bytes);
    await rejectsCode(updates.append(U_B, W_A, n.id, bytes), 'page_not_found');
    await rejectsCode(updates.replay(U_B, W_A, n.id, '0', 10), 'page_not_found');
    expect((await updates.append(U_B, W_A, g.id, bytes)).seq).toBe('1');
    const replayed = await updates.replay(U_B, W_A, g.id, '0', 10);
    expect(replayed.updates.map((u) => u.update)).toEqual([bytes.toString('base64')]);
    expect(actions).toEqual(['append', 'append', 'replay', 'append', 'replay']);
  });
  it('postgres updates store gates doc_updates SQL behind effectivePageAccess on append and replay', async () => {
    const g = '00000000-0000-4000-8000-000000000777';
    const bytes = Buffer.from('x');
    const row = (level: string, id: string, depth = 0) => ({ page_id: id, depth, level });
    const kinds = ['page_chain', 'memberships', 'FROM pages', 'INTO doc_updates', 'seq, update'];
    const names = ['c', 'm', 'p', 'i', 's'];
    const mk = (rows: unknown[], member = true) => {
      const tags: string[] = [];
      const query = async (sql: string) => {
        const idx = kinds.findIndex((k) => sql.includes(k));
        const t = idx < 0 ? '' : (names[idx] ?? '');
        if (!t) return { rows: [] };
        tags.push(t);
        if (t === 'm') return { rows: member ? [{ x: 1 }] : [] };
        if (t === 'p') return { rows: [{ id: 1 }] };
        if (t === 'c') return { rows };
        if (t === 'i') return { rows: [{ seq: '1', created_at: new Date(0) }] };
        return { rows: [{ seq: '1', update: bytes, created_at: new Date(0) }] };
      };
      const pool = { connect: async () => ({ query, release: () => {} }) } as unknown as Pool;
      return { store: createPostgresPageUpdatesStore({ pool, enforcePageGrants: true }), tags };
    };
    const none = mk([row('none', g)]);
    await rejectsCode(none.store.append(U_B, W_A, g, bytes), 'page_not_found');
    await rejectsCode(none.store.replay(U_B, W_A, g, '0', 5), 'page_not_found');
    expect(none.tags).toEqual(['m', 'p', 'c', 'm', 'p', 'c']);
    const rd = mk([row('read', g)]);
    await rejectsCode(rd.store.append(U_B, W_A, g, bytes), 'forbidden');
    expect(rd.tags).toEqual(['m', 'p', 'c']);
    expect((await rd.store.replay(U_B, W_A, g, '0', 5)).updates).toHaveLength(1);
    expect(rd.tags).toEqual(['m', 'p', 'c', 'm', 'p', 'c', 's']);
    const eg = mk([row('edit', g), row('none', W_B, 1)]);
    expect((await eg.store.append(U_B, W_A, g, bytes)).seq).toBe('1');
    expect((await eg.store.replay(U_B, W_A, g, '0', 5)).updates).toHaveLength(1);
    expect(eg.tags).toEqual(['m', 'p', 'c', 'i', 'm', 'p', 'c', 's']);
    const nm = mk([], false);
    await rejectsCode(nm.store.append(U_B, W_A, g, bytes), 'workspace_not_found');
    await rejectsCode(nm.store.replay(U_B, W_A, g, '0', 5), 'workspace_not_found');
    expect(nm.tags).toEqual(['m', 'm']);
  });
});
