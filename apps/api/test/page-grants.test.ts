import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { ACCESS_LEVELS, atLeast, resolveChainAccess, type AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import { createInMemoryPageUpdatesStore } from '../src/in-memory-page-updates-store';
import {
  createInMemoryWorkspacePageStore,
  type InMemoryPageGrantSeed,
} from '../src/in-memory-store';
import {
  canWriteUnderParent,
  effectivePageAccess,
  hasDeniedAncestorOnChain,
  isAccessLevel,
  isPageListVisible,
  pageChainFromParents,
  visiblePageIds,
  type GrantsByPageId,
} from '../src/page-grants';
import type { PageDto, WorkspacePageStore } from '../src/repository';
import {
  ADMIN_PAGE_WORKSPACE_SQL,
  ALL_PAGES_SQL,
  CHAIN_GRANTS_CTE_SQL,
  CHILD_PAGE_SQL,
  DELETE_PAGE_SQL,
  INSERT_PAGE_SQL,
  MEMBERSHIP_SQL,
  PAGE_ID_SQL,
  UPDATE_PAGE_SQL,
  PAGES_WITH_LEVELS_SQL,
  createPostgresWorkspacePageStore,
  shouldEnforcePageGrants as enforceGrants,
} from '../src/postgres-store';
import { createApiServer, runServer } from '../src/server';
import {
  INSERT_PAGE_UPDATE_SQL,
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
type Row = Record<string, unknown>;
const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const hex = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ws = (id: string, memberIds: string[]) => ({ id, name: 'W', slug: id, memberIds });
const gSeed = (w: string, p: string, u: string, level: AccessLevel): InMemoryPageGrantSeed => {
  return { workspaceId: w, pageId: p, userId: u, level };
};
async function startServer(o: { store?: WorkspacePageStore; corsOrigin?: string } = {}) {
  const store = o.store ?? createInMemoryWorkspacePageStore();
  const server = createApiServer(o.corsOrigin ? { store, corsOrigin: o.corsOrigin } : { store });
  cleanups.push(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((r) => server.close(() => r()));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const a = server.address();
  if (a === null || typeof a === 'string') throw new Error('Expected TCP address');
  return { url: `http://127.0.0.1:${a.port}`, store };
}
async function api(ctx: Ctx, user: string | undefined, method: string, p: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (user !== undefined) headers['authorization'] = `Bearer stub:${user}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const b = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(`${ctx.url}${p}`, { method, headers, body: b });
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
  for (const p of arr)
    expect(Object.keys(p).sort()).toEqual(['cover', 'icon', 'id', 'kind', 'parentId', 'title']);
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
  const opts = { workspaces: [ws(W_A, [U_M, U_B, U_B2]), ws(W_B, [U_C])] };
  const store = createInMemoryWorkspacePageStore(opts);
  const ctx = await startServer({ store });
  const R = (await store.createPage(U_M, W_A, { title: 'R' })).id;
  const C = (await store.createPage(U_M, W_A, { title: 'C', parentId: R })).id;
  const G = (await store.createPage(U_M, W_A, { title: 'G', parentId: C })).id;
  const H = (await store.createPage(U_M, W_A, { title: 'H', parentId: G })).id;
  const D = (await store.createPage(U_M, W_A, { title: 'D', parentId: C })).id;
  const L = (await store.createPage(U_M, W_A, { title: 'L' })).id;
  return { ...ctx, R, C, G, H, D, L };
}
function wirePool() {
  const parents = new Map<string, string | null>();
  const wsOf = new Map<string, string>();
  const titles = new Map<string, string>();
  const grants = new Map<string, Map<string, AccessLevel>>();
  const members: Record<string, string[]> = { [W_A]: [U_M, U_B, U_B2], [W_B]: [U_C] };
  const sqls: string[] = [];
  const rows = (r: Row[]) => ({ rows: r, rowCount: r.length });
  const chain = (ws: string, id: string, uid: string): Row[] => {
    const out: Row[] = [];
    for (
      let cur: string | null = id;
      cur !== null && wsOf.get(cur) === ws && out.length < 99;
      cur = parents.get(cur) ?? null
    )
      out.push({ page_id: cur, depth: out.length, level: grants.get(cur)?.get(uid) ?? null });
    return out;
  };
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
    [PAGES_WITH_LEVELS_SQL]: (p) =>
      [...wsOf.keys()]
        .filter((id) => wsOf.get(id) === String(p[0]))
        .map((id) => ({ ...pageRow(id), level: grants.get(id)?.get(String(p[1])) ?? null })),
    [ALL_PAGES_SQL]: (p) =>
      [...wsOf.keys()].filter((id) => wsOf.get(id) === String(p[0])).map(pageRow),
    [CHILD_PAGE_SQL]: (p) =>
      [...parents].some(([id, par]) => wsOf.get(id) === String(p[0]) && par === String(p[1]))
        ? [{ id: 'c' }]
        : [],
    [UPDATE_PAGE_SQL]: (p) => upd(p),
    [INSERT_PAGE_SQL]: (p) => (wsOf.set(String(p[1]), String(p[0])), upd(p)),
    [DELETE_PAGE_SQL]: (p) => (wsOf.delete(String(p[1])), parents.delete(String(p[1])), []),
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
  const addChain = (...ids: string[]) =>
    ids.forEach((id, i) => addPage(id, i === 0 ? null : (ids[i - 1] ?? null)));
  const setGrant = (pid: string, level: AccessLevel) =>
    grants.set(pid, (grants.get(pid) ?? new Map<string, AccessLevel>()).set(U_B, level)).get(pid);
  return { pool, adminPool, client, sqls, addPage, addChain, setGrant };
}
const reqPal = (s: WorkspacePageStore) => {
  const pal = s.pageAccessLevel;
  if (!pal) throw new Error('expected pageAccessLevel');
  return pal;
};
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
    const npDto = made.json() as PageDto;
    expect(Object.keys(npDto).sort()).toEqual(['cover', 'icon', 'id', 'kind', 'parentId', 'title']);
    const np = npDto.id;
    await ok(postUnder(ctx, U_B2, ctx.R), 201);
    await ok(patch(ctx, U_B, np, { title: 'renamed' }), 200);
    await ok(patch(ctx, U_B, np, { parentId: ctx.R }), 200);
    await ok(patch(ctx, U_B, np, { parentId: null }), 200);
    await codeIs(patch(ctx, U_B, np, { parentId: np }), 'page_cycle');
    await codeIs(patch(ctx, U_B, ctx.R, { parentId: ctx.H }), 'page_cycle');
    await codeIs(patch(ctx, U_B, np, { parentId: randomUUID() }), 'invalid_parent');
    await codeIs(del(ctx, U_B, ctx.R), 'page_has_children');
    const d1 = await del(ctx, U_B, np);
    expect([d1.status, d1.text]).toEqual([204, '']);
    await codeIs(del(ctx, U_B, np), 'page_not_found');
    const getOne = await api(ctx, U_B, 'GET', `/v1/pages/${np}`);
    expect([getOne.status, getOne.headers.get('allow')]).toEqual([405, 'PATCH, DELETE']);
  });
  it('(b) none on child hides subtree and denies PATCH/move/DELETE/create with 403 and zero changes', async () => {
    const ctx = await fixture();
    const before = await ctx.store.listPages(U_M, W_A);
    await grant(ctx, ctx.C, U_B, 'none');
    const ids = await listIds(ctx, U_B);
    hasAll(ids, [ctx.R, ctx.L]);
    for (const id of [ctx.C, ctx.G, ctx.H, ctx.D]) expect(ids).not.toContain(id);
    for (const id of [ctx.C, ctx.G]) await forbid(patch(ctx, U_B, id, { title: 'no' }));
    await forbid(patch(ctx, U_B, ctx.G, { parentId: ctx.L }));
    await forbid(patch(ctx, U_B, ctx.G, { parentId: null }));
    await forbid(del(ctx, U_B, ctx.D));
    await forbid(postUnder(ctx, U_B, ctx.C));
    expect(await ctx.store.listPages(U_M, W_A)).toEqual(before);
    await ok(postUnder(ctx, U_B), 201);
    hasAll(await listIds(ctx, U_B2), [ctx.C, ctx.G, ctx.D]);
    await ok(patch(ctx, U_B2, ctx.G, { title: 'b2-ok' }), 200);
  });
  it('(c) read/comment on parent keep child listed and read-only while child edit overrides PATCH', async () => {
    const ctx = await fixture();
    for (const level of ['read', 'comment'] as const) {
      await grant(ctx, ctx.C, U_B, level);
      hasAll(await listIds(ctx, U_B), [ctx.C, ctx.G, ctx.H, ctx.D]);
      await forbid(patch(ctx, U_B, ctx.G, { title: 'no' }));
      await forbid(del(ctx, U_B, ctx.D));
      await forbid(postUnder(ctx, U_B, ctx.C));
    }
    await grant(ctx, ctx.C, U_B, 'read');
    await grant(ctx, ctx.D, U_B, 'edit');
    await ok(patch(ctx, U_B, ctx.D, { title: 'edit-ok' }), 200);
    await forbid(del(ctx, U_B, ctx.D));
    await ok(postUnder(ctx, U_B), 201);
  });
  it('(d) grandchild edit beats ancestor none on single page while list stays ancestor-hidden', async () => {
    const ctx = await fixture();
    await grant(ctx, ctx.C, U_B, 'none');
    await grant(ctx, ctx.G, U_B, 'edit');
    await ok(patch(ctx, U_B, ctx.G, { title: 'g-edit' }), 200);
    await ok(patch(ctx, U_B, ctx.H, { title: 'h-inherits-edit' }), 200);
    await forbid(del(ctx, U_B, ctx.H));
    await forbid(postUnder(ctx, U_B, ctx.G));
    const ids = await listIds(ctx, U_B);
    for (const id of [ctx.C, ctx.G, ctx.H]) expect(ids).not.toContain(id);
    const pId = ((await postUnder(ctx, U_M)).json() as PageDto).id;
    await grant(ctx, pId, U_B, 'read');
    await forbid(patch(ctx, U_B, ctx.G, { parentId: null }));
    await grant(ctx, ctx.G, U_B, 'manage');
    await forbid(patch(ctx, U_B, ctx.G, { parentId: pId }));
    await ok(patch(ctx, U_B, ctx.G, { parentId: null }), 200);
    const after = await listIds(ctx, U_B);
    hasAll(after, [ctx.G, ctx.H]);
    expect(after).not.toContain(ctx.C);
  });
  it('an editor cannot change access by moving a page', async () => {
    const ctx = await fixture();
    await grant(ctx, ctx.C, U_B, 'edit');
    await grant(ctx, ctx.C, U_B2, 'none');
    const own = ((await postUnder(ctx, U_B)).json() as PageDto).id;
    const before = await ctx.store.listPages(U_M, W_A);
    for (const parentId of [null, ctx.L, own]) await forbid(patch(ctx, U_B, ctx.G, { parentId }));
    await forbid(patch(ctx, U_B, ctx.G, { title: 'no', parentId: null }));
    await forbid(del(ctx, U_B, ctx.D));
    expect(await listIds(ctx, U_B2)).not.toContain(ctx.G);
    expect(await ctx.store.listPages(U_M, W_A)).toEqual(before);
    await ok(patch(ctx, U_B, ctx.G, { title: 'same parent', parentId: ctx.C }), 200);
    await ok(patch(ctx, U_M, ctx.G, { parentId: null }), 200);
  });
  it('refuses a move that would cost the caller manage', async () => {
    const ctx = await fixture();
    await grant(ctx, ctx.L, U_B, 'edit');
    const before = await ctx.store.listPages(U_M, W_A);
    for (const body of [{ parentId: ctx.L }, { parentId: ctx.L, title: 'no' }]) {
      const refused = await patch(ctx, U_B, ctx.G, body);
      expect(refused.status).toBe(409);
      expect(codeOf(refused)).toBe('manager_required');
    }
    expect(await ctx.store.listPages(U_M, W_A)).toEqual(before);
    await grant(ctx, ctx.G, U_B, 'manage');
    await ok(patch(ctx, U_B, ctx.G, { parentId: ctx.L }), 200);
    // A cycle is reported as one, also when the level would be lost as well.
    const child = ((await postUnder(ctx, U_M, ctx.D)).json() as PageDto).id;
    await grant(ctx, child, U_B, 'edit');
    await codeIs(patch(ctx, U_B, ctx.D, { parentId: child }), 'page_cycle');
  });
  it('resolves every page of a deep tree once and agrees with the single-page rule', () => {
    let seed = 7;
    const next = (n: number): number => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % n;
    };
    for (let round = 0; round < 300; round += 1) {
      const parents = new Map<string, string | null>();
      const grants = new Map<string, Map<string, AccessLevel>>();
      for (let i = 0; i < 25; i += 1) {
        parents.set('p' + i, i === 0 || next(6) === 0 ? null : 'p' + next(i));
        const level = ACCESS_LEVELS[next(ACCESS_LEVELS.length * 2)];
        if (level !== undefined) grants.set('p' + i, new Map([[U_B, level]]));
      }
      const visible = visiblePageIds(grants, parents, U_B);
      for (const id of parents.keys()) {
        const chain = pageChainFromParents(parents, id);
        const levels = (fallback: AccessLevel) =>
          chain.map((_, i) => effectivePageAccess(grants, chain.slice(i), U_B, fallback));
        expect(visible.has(id)).toBe(!levels('manage').includes('none'));
        expect(isPageListVisible(grants, chain, U_B)).toBe(visible.has(id));
        for (const fallback of ['none', 'read'] as const)
          expect(hasDeniedAncestorOnChain(grants, chain, U_B, fallback)).toBe(
            levels(fallback).slice(1).includes('none'),
          );
      }
    }

    const size = 20_000;
    const parents = new Map<string, string | null>();
    for (let i = 0; i < size; i += 1) parents.set('d' + i, i === 0 ? null : 'd' + (i - 1));
    let lookups = 0;
    class CountingMap extends Map<string, ReadonlyMap<string, AccessLevel>> {
      override get(id: string) {
        lookups += 1;
        return super.get(id);
      }
    }
    const grants = new CountingMap([['d' + (size - 1), new Map([[U_B, 'manage' as const]])]]);
    expect(visiblePageIds(grants, parents, U_B).size).toBe(size);
    expect(lookups).toBe(size);
  });
  it('(e) non-manager PUT is 403 and manager PUT applies on immediate next request (no cache)', async () => {
    const ctx = await fixture();
    await grant(ctx, ctx.L, U_B, 'edit');
    await forbid(put(ctx, U_B, ctx.L, U_B2, { level: 'none' }));
    await ok(patch(ctx, U_B2, ctx.L, { title: 'still-manage' }), 200);
    await grant(ctx, ctx.L, U_B, 'manage');
    await grant(ctx, ctx.L, U_B2, 'comment');
    await forbid(patch(ctx, U_B2, ctx.L, { title: 'no' }));
    await grant(ctx, ctx.L, U_B2, 'edit');
    await ok(patch(ctx, U_B2, ctx.L, { title: 'yes' }), 200);
    await forbid(del(ctx, U_B2, ctx.L));
    expect((await put(ctx, U_M, ctx.L, U_C, { level: 'read' })).status).toBe(400);
    await forbid(put(ctx, U_C, ctx.L, U_B, { level: 'none' }));
    for (const body of [{ level: 'owner' }, { level: 'READ' }, {}, { level: null }, { level: 1 }]) {
      expect((await put(ctx, U_C, ctx.L, U_B, body)).status).toBe(400);
      expect((await put(ctx, U_M, ctx.L, U_B, body)).status).toBe(400);
    }
  });
  it('(f) non-member cross-workspace keeps 404 on CRUD even with leftover grant rows', async () => {
    const leafId = hex(99);
    const grants = [gSeed(W_A, leafId, U_C, 'manage')];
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
    const pid = (await inner.createPage(U_M, W_A, { title: 'p' })).id;
    const gUrl = `/v1/workspaces/${W_A}/pages/${pid}/grants/${U_B}`;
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
      await checkZero(() => put(ctx, U_M, pid, U_B, bad), 400);
    await checkZero(() => put(ctx, U_M, 'bad-page', U_B, { level: 'read' }), 400);
    await checkZero(() => put(ctx, U_M, pid, 'bad-user', { level: 'read' }), 400);
    await checkZero(() => put(ctx, U_M, pid, U_B, { level: 'read' }, 'bad-ws'), 400);
    const bigBody = `{"level":"read","pad":"${'x'.repeat(1_048_576)}"}`;
    await checkZero(() => api(ctx, U_M, 'PUT', gUrl, bigBody), 413);
    calls = 0;
    const wrongMethod = await api(ctx, U_M, 'POST', gUrl, {});
    expect([wrongMethod.status, wrongMethod.headers.get('allow'), calls]).toEqual([
      405,
      'PUT, DELETE',
      0,
    ]);
    const listGrantsRes = await api(ctx, U_M, 'GET', `/v1/workspaces/${W_A}/pages/${pid}/grants`);
    expect(listGrantsRes.status).toBe(200);
    expect(listGrantsRes.json()).toEqual({ grants: [], groupGrants: [] });
    const extraSuffix = await api(
      ctx,
      U_M,
      'GET',
      `/v1/workspaces/${W_A}/pages/${pid}/grants/${U_B}/extra`,
    );
    expect([extraSuffix.status, extraSuffix.text]).toEqual([404, '']);
    const oh = { origin: ORIGIN, 'access-control-request-method': 'PUT' };
    const pre = await fetch(`${ctx.url}${gUrl}`, { method: 'OPTIONS', headers: oh });
    expect([pre.status, pre.headers.get('access-control-allow-methods')]).toEqual([
      204,
      'PUT, DELETE',
    ]);
    const { listWorkspaces, createWorkspace, listPages, createPage } = inner;
    const { updatePage, deletePage } = inner;
    const six: WorkspacePageStore = {
      listWorkspaces,
      createWorkspace,
      listPages,
      createPage,
      updatePage,
      deletePage,
    };
    const sixCtx = await startServer({ store: six });
    expect((await put(sixCtx, U_M, pid, U_B, { level: 'read' })).status).toBe(404);
  });
  it('self-revocation is refused, seed/runtime guards, cascade on delete, alice and mixed case', async () => {
    const ctx = await fixture();
    await codeIs(put(ctx, U_M, ctx.L, U_M, { level: 'none' }), 'manager_required');
    await ok(patch(ctx, U_M, ctx.L, { title: 'still-manager' }), 200);
    await ok(put(ctx, U_M, ctx.L, U_B, { level: 'edit' }), 200);
    const fixed = hex(123);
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
    const aSeed = [gSeed(W_A, mid, aliceId, 'read')];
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
  it('scopes in-memory seeds and grants by workspaceId so cross-workspace grants never apply or overwrite', async () => {
    const [aId, shared, bId, cId] = [556, 555, 557, 558].map(hex);
    const ids = [aId, shared, bId, cId];
    const store = createInMemoryWorkspacePageStore({
      createId: () => ids.shift() ?? randomUUID(),
      workspaces: [ws(W_A, [U_M, U_B]), ws(W_B, [U_M, U_B, U_C])],
      grants: [
        gSeed(W_A, aId, U_B, 'none'),
        gSeed(W_B, aId, U_B, 'edit'),
        gSeed(W_A, shared, U_B, 'none'),
        gSeed(W_B, bId, U_B, 'read'),
      ],
    });
    const madeIds: string[] = [];
    for (const w of [W_A, W_B, W_B, W_B]) {
      madeIds.push((await store.createPage(U_M, w, { title: 'p' })).id);
    }
    expect(madeIds).toEqual([aId, shared, bId, cId]);
    const pal = reqPal(store);
    expect(await pal(U_B, W_A, aId)).toBe('none');
    expect(await pal(U_B, W_B, shared)).toBe('manage');
    expect(await pal(U_B, W_B, bId)).toBe('read');
    expect(await pal(U_B, W_B, cId)).toBe('manage');
    expect(await pal(U_C, W_B, cId)).toBe('manage');
    await rejectsCode(pal(U_B, W_A, shared), 'page_not_found');
    await rejectsCode(pal(U_B, W_B, aId), 'page_not_found');
    expect(await store.listPages(U_B, W_A)).toEqual([]);
    const bList = (await store.listPages(U_B, W_B)).map((p) => p.id).sort();
    expect(bList).toEqual([shared, bId, cId].sort());
    await rejectsCode(store.updatePage(U_B, aId, { title: 'no' }), 'forbidden');
    await rejectsCode(store.updatePage(U_B, bId, { title: 'no' }), 'forbidden');
    expect((await store.updatePage(U_B, shared, { title: 'shared-ok' })).title).toBe('shared-ok');
    expect((await store.updatePage(U_B, cId, { title: 'c-ok' })).title).toBe('c-ok');
    await store.putPageGrant?.(U_M, W_B, cId, U_B, 'edit');
    expect(await pal(U_B, W_B, cId)).toBe('edit');
    expect(await pal(U_C, W_B, cId)).toBe('manage');
    expect(await pal(U_B, W_A, aId)).toBe('none');
    await rejectsCode(store.putPageGrant?.(U_M, W_B, aId, U_C, 'read'), 'page_not_found');
    expect(await pal(U_B, W_A, aId)).toBe('none');
    const httpCtx = await startServer({ store });
    await codeIs(put(httpCtx, U_M, aId, U_C, { level: 'read' }, W_B), 'page_not_found');
    await rejectsCode(pal(U_C, W_B, aId), 'page_not_found');
    await store.deletePage(U_M, aId);
    ids.unshift(aId);
    expect((await store.createPage(U_M, W_B, { title: 'recreated-in-b' })).id).toBe(aId);
    expect(await pal(U_B, W_B, aId)).toBe('edit');
    expect(await pal(U_C, W_B, aId)).toBe('manage');
    expect((await store.updatePage(U_B, aId, { title: 'free' })).title).toBe('free');
    await rejectsCode(store.deletePage(U_B, aId), 'forbidden');
    const badSeed = [gSeed(W_B, aId, U_M, 'read')];
    const mkBad = () =>
      createInMemoryWorkspacePageStore({ workspaces: [ws(W_A, [U_M])], grants: badSeed });
    expect(mkBad).toThrowError(NotNoteError);
  });
  it('secure default enforces for every client, with explicit opt-out', async () => {
    const w = wirePool();
    const wireC = w.client as unknown as PoolClient;
    const legacyC = {
      query: async () => ({ rows: [] }),
      release: () => {},
    } as unknown as PoolClient;
    expect([enforceGrants(wireC), enforceGrants(wireC, false)]).toEqual([true, false]);
    expect([enforceGrants(legacyC), enforceGrants(legacyC, true)]).toEqual([true, true]);
    const [n, nc, eg, rp, cp, f] = Array.from({ length: 6 }, randomUUID);
    w.addChain(n, nc, eg);
    for (const p of [rp, cp, f]) w.addPage(p, null);
    w.setGrant(n, 'none');
    w.setGrant(eg, 'edit');
    w.setGrant(rp, 'read');
    w.setGrant(cp, 'comment');
    const pgS = createPostgresWorkspacePageStore({ pool: w.pool, adminPool: w.adminPool });
    expect((await pgS.listPages(U_B, W_A)).map((p) => p.id).sort()).toEqual([cp, f, rp].sort());
    expect(w.sqls).toEqual([MEMBERSHIP_SQL, PAGES_WITH_LEVELS_SQL]);
    w.sqls.length = 0;
    await rejectsCode(pgS.updatePage(U_B, rp, { title: 'no' }), 'forbidden');
    await rejectsCode(pgS.updatePage(U_B, rp, { parentId: randomUUID() }), 'forbidden');
    await rejectsCode(pgS.createPage(U_B, W_A, { title: 'x', parentId: rp }), 'forbidden');
    await rejectsCode(pgS.deletePage(U_B, eg), 'forbidden');
    await rejectsCode(pgS.updatePage(U_B, n, { title: 'no' }), 'forbidden');
    const dml = [UPDATE_PAGE_SQL, INSERT_PAGE_SQL, DELETE_PAGE_SQL];
    expect(w.sqls.filter((x) => dml.includes(x))).toEqual([]);
    const pal = reqPal(pgS);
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
    w.addChain(r, n, nc, eg);
    for (const p of [rp, cp, f]) w.addPage(p, null);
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
    const cIds = [n, nc, eg, rp, cp, f];
    const pSts = [404, 404, 201, 403, 403, 201];
    const gSts = [404, 404, 200, 200, 200, 200];
    const gLens = [0, 0, 2, 1, 1, 2];
    for (const base of [ctx1.url, url2]) {
      for (const pid of [eg, rp, cp, f])
        await ok(api({ url: base }, U_M, 'POST', uPath(pid), { update: seedB }), 201);
      for (const [i, pid] of cIds.entries()) {
        const ps = pSts[i] ?? 0;
        const pr = await api({ url: base }, U_B, 'POST', uPath(pid), { update: 'bmV3' });
        expect(pr.status, pr.text).toBe(ps);
        if (ps === 403) expect(pr.json()).toEqual({ error: 'forbidden' });
        if (ps === 404) expect(codeOf(pr)).toBe('page_not_found');
        const gr = await api({ url: base }, U_B, 'GET', uPath(pid));
        const gs = gSts[i] ?? 0;
        expect(gr.status).toBe(gs);
        if (gs === 200)
          expect((gr.json() as { updates: unknown[] }).updates).toHaveLength(gLens[i] ?? -1);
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
    const upUrlFn = (id: string) => `/v1/workspaces/${W_A}/pages/${id}/updates`;
    const b64 = Buffer.from('seed-secret-bytes').toString('base64');
    for (const id of [ctx.C, ctx.G, ctx.L])
      await ok(api(ctx, U_M, 'POST', upUrlFn(id), { update: b64 }), 201);
    await grant(ctx, ctx.C, U_B, 'none');
    await grant(ctx, ctx.G, U_B, 'edit');
    await grant(ctx, ctx.L, U_B, 'read');
    await grant(ctx, ctx.D, U_B, 'comment');
    const listed = await listIds(ctx, U_B);
    for (const id of [ctx.C, ctx.G, ctx.H, ctx.D]) expect(listed).not.toContain(id);
    for (const id of [ctx.L, ctx.R]) expect(listed).toContain(id);
    const checkUp = async (
      user: string,
      id: string,
      m: 'GET' | 'POST',
      st: number,
      len: number | null,
    ) => {
      const r = await api(ctx, user, m, upUrlFn(id), m === 'POST' ? { update: b64 } : undefined);
      const j = r.json() as { error?: { code?: string } | string; updates?: unknown[] } | null;
      const code =
        st === 403
          ? 'forbidden'
          : st === 404
            ? user === U_C
              ? 'workspace_not_found'
              : 'page_not_found'
            : null;
      if (st === 403) expect(r.json()).toEqual({ error: 'forbidden' });
      expect(r.status).toBe(st);
      expect(typeof j?.error === 'string' ? j.error : (j?.error?.code ?? null)).toBe(code);
      expect(r.text.includes(b64)).toBe(st === 200 && (len ?? 0) > 0);
      expect(j?.updates?.length ?? null).toBe(len);
    };
    const cIds = [ctx.C, ctx.G, ctx.H, ctx.L, ctx.D];
    const pSts = [404, 201, 201, 403, 403];
    const gSts = [404, 200, 200, 200, 200];
    const gLens: (number | null)[] = [null, 2, 1, 1, 0];
    for (const [i, id] of cIds.entries()) {
      await checkUp(U_B, id, 'POST', pSts[i] ?? 0, null);
      await checkUp(U_B, id, 'GET', gSts[i] ?? 0, gLens[i] ?? null);
    }
    for (const m of ['GET', 'POST'] as const) {
      await checkUp(U_C, ctx.G, m, 404, null);
      await checkUp(U_B, randomUUID(), m, 404, null);
    }
    const pal = reqPal(ctx.store);
    expect(await pal(U_B, W_A, ctx.G)).toBe('edit');
    expect(await pal(U_B, W_A, ctx.C)).toBe('none');
    await rejectsCode(pal(U_C, W_A, ctx.G), 'workspace_not_found');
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
    const g = hex(777);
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
