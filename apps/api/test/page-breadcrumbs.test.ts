import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Pool } from 'pg';
import { afterEach, expect, it } from 'vitest';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import {
  ALL_PAGES_SQL,
  MEMBERSHIP_SQL,
  PAGE_BREADCRUMBS_SQL,
  WORKSPACE_USER_GRANTS_SQL,
  createPostgresWorkspacePageStore,
} from '../src/postgres-store';
import type { PageDto, WorkspacePageStore } from '../src/repository';
import { runServer } from '../src/server';

const PAGE_KEYS = ['id', 'kind', 'parentId', 'title'];
const SET_WORKSPACE_SQL = "SELECT set_config('app.workspace_id', $1, true)";

interface ApiResult {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly json: unknown;
}

class Out {
  text = '';
  write(s: string): void {
    this.text += s;
  }
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startRunServer(store: WorkspacePageStore) {
  const signals = new EventEmitter();
  const stdout = new Out();
  const stderr = new Out();
  const exitP = runServer({
    env: { API_HOST: '127.0.0.1', API_PORT: '0' },
    signals,
    stdout,
    stderr,
    stopLimitMs: 2_000,
    store,
  });
  cleanups.push(async () => {
    if (signals.listenerCount('SIGTERM') > 0) {
      signals.emit('SIGTERM');
      expect(await exitP).toBe(0);
    }
    expect(stderr.text).toBe('');
  });
  let url = '';
  for (let i = 0; i < 200 && url === ''; i += 1) {
    const line = stdout.text.split('\n').find((l) => l.startsWith('Listening on http://'));
    url = line === undefined ? '' : line.slice('Listening on '.length).trim();
    if (url === '') await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (url === '') throw new Error('runServer did not listen: ' + stderr.text + ' ' + stdout.text);
  return { url, stderr };
}

async function req(
  ctx: { url: string },
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiResult> {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers['authorization'] = token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${ctx.url}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: res.status, headers: res.headers, text, json };
}

const bearer = (userId: string): string => `Bearer stub:${userId}`;
const crumbPath = (ws: string, pageId: string): string =>
  `/v1/workspaces/${ws}/pages/${pageId}/breadcrumbs`;
const errorCode = (body: unknown): string =>
  (body as { error?: { code?: string } })?.error?.code ?? '';

function ancestorsOf(res: ApiResult): PageDto[] {
  expect(res.status, res.text).toBe(200);
  expect(res.headers.get('content-type')).toContain('application/json');
  expect(Object.keys(res.json as object)).toEqual(['ancestors']);
  const list = (res.json as { ancestors: PageDto[] }).ancestors;
  expect(Array.isArray(list)).toBe(true);
  for (const item of list) {
    expect(Object.keys(item).sort()).toEqual(PAGE_KEYS);
    expect(item.id).toBe(item.id.toLowerCase());
  }
  return list;
}

async function createWs(ctx: { url: string }, token: string, name: string) {
  const res = await req(ctx, token, 'POST', '/v1/workspaces', {
    name,
    slug: `slug-${randomUUID().slice(0, 8)}`,
  });
  expect(res.status).toBe(201);
  return res.json as { id: string; name: string; slug: string };
}

async function createPg(
  ctx: { url: string },
  token: string,
  ws: string,
  title: string,
  parentId?: string,
): Promise<PageDto> {
  const res = await req(ctx, token, 'POST', `/v1/workspaces/${ws}/pages`, {
    title,
    ...(parentId === undefined ? {} : { parentId }),
  });
  expect(res.status, res.text).toBe(201);
  return res.json as PageDto;
}

it('returns root-first ancestors with exact PageDto keys and tracks moves over HTTP', async () => {
  const userA = randomUUID();
  const tokA = bearer(userA);
  const store = createInMemoryWorkspacePageStore();
  const ctx = await startRunServer(store);

  const ws = await createWs(ctx, tokA, 'Crumbs WS');
  const r = await createPg(ctx, tokA, ws.id, 'Root Page');
  const c = await createPg(ctx, tokA, ws.id, 'Child Page', r.id);
  const g = await createPg(ctx, tokA, ws.id, 'Grandchild Page', c.id);
  const r2 = await createPg(ctx, tokA, ws.id, 'Second Root');

  const rCrumb = ancestorsOf(await req(ctx, tokA, 'GET', crumbPath(ws.id, r.id)));
  expect(rCrumb).toEqual([]);

  const cCrumb = ancestorsOf(await req(ctx, tokA, 'GET', crumbPath(ws.id, c.id)));
  expect(cCrumb).toEqual([{ id: r.id, title: r.title, parentId: null, kind: 'page' }]);
  expect(cCrumb[0]?.title).toBe('Root Page');

  const gCrumb = ancestorsOf(await req(ctx, tokA, 'GET', crumbPath(ws.id, g.id)));
  expect(gCrumb.map((a) => a.title)).toEqual(['Root Page', 'Child Page']);
  expect(gCrumb.map((a) => a.id)).toEqual([r.id, c.id]);
  expect(gCrumb.map((a) => a.id)).not.toContain(g.id);
  expect(gCrumb[0]?.parentId).toBeNull();
  expect(gCrumb[1]?.parentId).toBe(r.id);

  const moveToRoot = await req(ctx, tokA, 'PATCH', `/v1/pages/${g.id}`, { parentId: null });
  expect(moveToRoot.status).toBe(200);
  expect(ancestorsOf(await req(ctx, tokA, 'GET', crumbPath(ws.id, g.id)))).toEqual([]);

  const moveCUnderG = await req(ctx, tokA, 'PATCH', `/v1/pages/${c.id}`, { parentId: g.id });
  expect(moveCUnderG.status).toBe(200);
  expect(
    ancestorsOf(await req(ctx, tokA, 'GET', crumbPath(ws.id, c.id))).map((a) => a.title),
  ).toEqual(['Grandchild Page']);

  const moveGUnderR2 = await req(ctx, tokA, 'PATCH', `/v1/pages/${g.id}`, { parentId: r2.id });
  expect(moveGUnderR2.status).toBe(200);
  expect(
    ancestorsOf(await req(ctx, tokA, 'GET', crumbPath(ws.id, g.id))).map((a) => a.title),
  ).toEqual(['Second Root']);
  expect(
    ancestorsOf(await req(ctx, tokA, 'GET', crumbPath(ws.id, c.id))).map((a) => a.title),
  ).toEqual(['Second Root', 'Grandchild Page']);
});

it('includes database_row pages in ancestors and targets when listPages shows them', async () => {
  const userA = randomUUID();
  const wsId = randomUUID();
  const rootId = randomUUID();
  const rowId = randomUUID();
  const leafId = randomUUID();
  const store = createInMemoryWorkspacePageStore({
    workspaces: [{ id: wsId, name: 'Kinds WS', slug: 'kinds-ws', memberIds: [userA] }],
    pages: [
      { id: rootId, workspaceId: wsId, title: 'Root For Row', kind: 'page' },
      {
        id: rowId,
        workspaceId: wsId,
        title: 'Row Companion',
        parentId: rootId,
        kind: 'database_row',
      },
      { id: leafId, workspaceId: wsId, title: 'Leaf Under Row', parentId: rowId, kind: 'page' },
    ],
  });
  const ctx = await startRunServer(store);
  const tokA = bearer(userA);
  const listedIds = new Set((await store.listPages(userA, wsId)).map((p) => p.id));

  const rowCrumb = ancestorsOf(await req(ctx, tokA, 'GET', crumbPath(wsId, rowId)));
  expect(rowCrumb.map((a) => a.id)).toEqual([rootId]);

  const leafCrumb = ancestorsOf(await req(ctx, tokA, 'GET', crumbPath(wsId, leafId)));
  expect(leafCrumb.map((a) => a.id)).toEqual([rootId, rowId]);
  expect(leafCrumb[1]?.kind).toBe('database_row');
  for (const item of leafCrumb) expect(listedIds.has(item.id)).toBe(true);
});

it('applies listPages none-grant subtree hiding and never leaks hidden titles', async () => {
  const userA = randomUUID();
  const userB = randomUUID();
  const tokA = bearer(userA);
  const tokB = bearer(userB);
  const wsId = randomUUID();
  const store = createInMemoryWorkspacePageStore({
    workspaces: [{ id: wsId, name: 'ACL WS', slug: 'acl-ws', memberIds: [userA, userB] }],
  });
  const ctx = await startRunServer(store);

  const secRoot = await createPg(ctx, tokA, wsId, 'ConfidentialRootBreadcrumb');
  const secChild = await createPg(ctx, tokA, wsId, 'ConfidentialChildBreadcrumb', secRoot.id);
  const secLeaf = await createPg(ctx, tokA, wsId, 'ConfidentialLeafBreadcrumb', secChild.id);
  const pubRoot = await createPg(ctx, tokA, wsId, 'PublicRootBreadcrumb');
  const pubChild = await createPg(ctx, tokA, wsId, 'PublicChildBreadcrumb', pubRoot.id);

  const grantRes = await req(
    ctx,
    tokA,
    'PUT',
    `/v1/workspaces/${wsId}/pages/${secRoot.id}/grants/${userB}`,
    { level: 'none' },
  );
  expect(grantRes.status).toBe(200);

  const bList = await req(ctx, tokB, 'GET', `/v1/workspaces/${wsId}/pages`);
  expect(bList.status).toBe(200);
  const bIds = new Set((bList.json as PageDto[]).map((p) => p.id));
  expect(bIds.has(secRoot.id)).toBe(false);
  expect(bIds.has(secChild.id)).toBe(false);
  expect(bIds.has(secLeaf.id)).toBe(false);
  expect(bIds.has(pubChild.id)).toBe(true);

  for (const hiddenTarget of [secRoot, secChild, secLeaf]) {
    const res = await req(ctx, tokB, 'GET', crumbPath(wsId, hiddenTarget.id));
    expect(res.status, res.text).toBe(404);
    expect(errorCode(res.json)).toBe('page_not_found');
    expect(res.text).not.toContain('ConfidentialRootBreadcrumb');
    expect(res.text).not.toContain('ConfidentialChildBreadcrumb');
    expect(res.text).not.toContain('ConfidentialLeafBreadcrumb');
  }

  const bPub = ancestorsOf(await req(ctx, tokB, 'GET', crumbPath(wsId, pubChild.id)));
  expect(bPub.map((a) => a.id)).toEqual([pubRoot.id]);
  expect(bPub.every((a) => bIds.has(a.id))).toBe(true);

  const aSec = ancestorsOf(await req(ctx, tokA, 'GET', crumbPath(wsId, secLeaf.id)));
  expect(aSec.map((a) => a.title)).toEqual([
    'ConfidentialRootBreadcrumb',
    'ConfidentialChildBreadcrumb',
  ]);
});

it('enforces auth, membership, workspace scoping, UUID params, and 405 method contract', async () => {
  const userA = randomUUID();
  const userC = randomUUID();
  const tokA = bearer(userA);
  const tokC = bearer(userC);
  const store = createInMemoryWorkspacePageStore();
  const ctx = await startRunServer(store);
  const wsA = await createWs(ctx, tokA, 'Alpha WS');
  const wsC = await createWs(ctx, tokC, 'Charlie WS');
  const pA = await createPg(ctx, tokA, wsA.id, 'Alpha Secret Title');
  const pC = await createPg(ctx, tokC, wsC.id, 'Charlie Secret Title');

  const nonMember = await req(ctx, tokC, 'GET', crumbPath(wsA.id, pA.id));
  expect(nonMember.status).toBe(404);
  expect(errorCode(nonMember.json)).toBe('workspace_not_found');
  expect(nonMember.text).not.toContain('Alpha Secret Title');

  const crossTarget = await req(ctx, tokA, 'GET', crumbPath(wsA.id, pC.id));
  expect(crossTarget.status).toBe(404);
  expect(errorCode(crossTarget.json)).toBe('page_not_found');
  expect(crossTarget.text).not.toContain('Charlie Secret Title');

  const nonMemberOtherWs = await req(ctx, tokA, 'GET', crumbPath(wsC.id, pC.id));
  expect(nonMemberOtherWs.status).toBe(404);
  expect(errorCode(nonMemberOtherWs.json)).toBe('workspace_not_found');
  expect(nonMemberOtherWs.text).not.toContain('Charlie Secret Title');

  for (const badTok of [undefined, 'Bearer no-stub-prefix', 'Basic abc']) {
    const res = await req(ctx, badTok, 'GET', crumbPath(wsA.id, pA.id));
    expect(res.status).toBe(401);
    expect(errorCode(res.json)).toBe('invalid_token');
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
  }

  const badWs = await req(ctx, tokA, 'GET', crumbPath('not-a-uuid', pA.id));
  expect(badWs.status).toBe(400);
  expect(errorCode(badWs.json)).toBe('invalid_workspace_id');

  const badPage = await req(ctx, tokA, 'GET', crumbPath(wsA.id, 'not-a-uuid'));
  expect(badPage.status).toBe(400);
  expect(errorCode(badPage.json)).toBe('invalid_page_id');

  const badEncoding = await req(ctx, tokA, 'GET', crumbPath(wsA.id, '%E0%A4%A'));
  expect(badEncoding.status).toBe(400);

  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const res = await req(ctx, tokA, method, crumbPath(wsA.id, pA.id), { title: 'nope' });
    expect(res.status, `${method} status`).toBe(405);
    expect(errorCode(res.json)).toBe('method_not_allowed');
    expect(res.headers.get('allow')).toBe('GET');
  }

  const optionsRes = await req(ctx, tokA, 'OPTIONS', crumbPath(wsA.id, pA.id));
  expect(optionsRes.status).toBe(405);
  expect(optionsRes.headers.get('allow')).toBe('GET');
  expect(optionsRes.text).toBe('');

  const unauthPost = await req(ctx, undefined, 'POST', crumbPath(wsA.id, pA.id), { title: 'x' });
  expect(unauthPost.status).toBe(401);
});

it('validates store arguments and handles missing optional store method', async () => {
  const userA = randomUUID();
  const wsId = randomUUID();
  const rId = randomUUID();
  const cId = randomUUID();
  const store = createInMemoryWorkspacePageStore({
    workspaces: [{ id: wsId, name: 'Direct WS', slug: 'direct-ws', memberIds: [userA] }],
    pages: [
      { id: rId, workspaceId: wsId, title: 'Root Direct', kind: 'page' },
      { id: cId, workspaceId: wsId, title: 'Child Direct', parentId: rId, kind: 'page' },
    ],
  });
  const fn = store.listPageBreadcrumbs;
  if (fn === undefined) throw new Error('listPageBreadcrumbs missing');

  const direct = await fn.call(store, userA, wsId, cId);
  expect(direct.map((a) => a.id)).toEqual([rId]);

  await expect(fn.call(store, userA, 'bad-ws', cId)).rejects.toMatchObject({
    code: 'invalid_workspace_id',
  });
  await expect(fn.call(store, userA, wsId, 'bad-page')).rejects.toMatchObject({
    code: 'invalid_page_id',
  });
  await expect(fn.call(store, randomUUID(), wsId, cId)).rejects.toMatchObject({
    code: 'workspace_not_found',
  });
  await expect(fn.call(store, userA, wsId, randomUUID())).rejects.toMatchObject({
    code: 'page_not_found',
  });

  const fakeOnlyRequired: WorkspacePageStore = {
    listWorkspaces: store.listWorkspaces,
    createWorkspace: store.createWorkspace,
    listPages: store.listPages,
    createPage: store.createPage,
    updatePage: store.updatePage,
    deletePage: store.deletePage,
  };
  const ctx = await startRunServer(fakeOnlyRequired);
  const res = await req(ctx, bearer(userA), 'GET', crumbPath(wsId, cId));
  expect(res.status).toBe(404);
  expect(errorCode(res.json)).toBe('page_not_found');
});

interface FakeRow {
  workspace_id: string;
  id: string;
  title: string;
  parent_id: string | null;
  kind: string;
}

function fakePgCrumbs(opts: {
  pages: readonly FakeRow[];
  membersByWs: ReadonlyMap<string, ReadonlySet<string>>;
  grantsByWs?: ReadonlyMap<string, ReadonlyMap<string, ReadonlyMap<string, string>>>;
}) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const releases: boolean[] = [];
  const rows = (r: Record<string, unknown>[]) => ({ rows: r });
  const depthOf = (ws: string, pageId: string, ancestorId: string): number => {
    const byId = new Map(opts.pages.filter((p) => p.workspace_id === ws).map((p) => [p.id, p]));
    let cur = byId.get(pageId)?.parent_id ?? null;
    let d = 0;
    const seen = new Set<string>();
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      d += 1;
      if (cur === ancestorId) return d;
      cur = byId.get(cur)?.parent_id ?? null;
    }
    return 0;
  };
  const client = {
    connection: { stream: { write: () => true } },
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql === SET_WORKSPACE_SQL) {
        return rows([]);
      }
      if (sql === MEMBERSHIP_SQL) {
        const ok =
          opts.membersByWs.get(String(params[0]).toLowerCase())?.has(String(params[1])) ?? false;
        return rows(ok ? [{ one: 1 }] : []);
      }
      if (sql === ALL_PAGES_SQL) {
        const ws = String(params[0]).toLowerCase();
        return rows(
          opts.pages
            .filter((p) => p.workspace_id === ws)
            .map((p) => ({ id: p.id, title: p.title, parent_id: p.parent_id, kind: p.kind })),
        );
      }
      if (sql === WORKSPACE_USER_GRANTS_SQL) {
        const ws = String(params[0]).toLowerCase();
        const uid = String(params[1]);
        const out: Record<string, unknown>[] = [];
        for (const [pid, byUser] of opts.grantsByWs?.get(ws) ?? []) {
          const level = byUser.get(uid);
          if (level !== undefined) out.push({ page_id: pid, level });
        }
        return rows(out);
      }
      if (sql === PAGE_BREADCRUMBS_SQL) {
        const ws = String(params[0]).toLowerCase();
        const pid = String(params[1]).toLowerCase();
        const byId = new Map(opts.pages.filter((p) => p.workspace_id === ws).map((p) => [p.id, p]));
        const found: {
          id: string;
          title: string;
          parent_id: string | null;
          kind: string;
          depth: number;
        }[] = [];
        for (const p of opts.pages) {
          if (p.workspace_id !== ws || p.id === pid) continue;
          const d = depthOf(ws, pid, p.id);
          if (d > 0) {
            found.push({
              id: p.id,
              title: byId.get(p.id)?.title ?? p.title,
              parent_id: p.parent_id,
              kind: p.kind,
              depth: d,
            });
          }
        }
        found.sort((a, b) => b.depth - a.depth || (a.id < b.id ? -1 : 1));
        return rows(
          found.map((f) => ({ id: f.id, title: f.title, parent_id: f.parent_id, kind: f.kind })),
        );
      }
      throw new Error('Unexpected SQL in fake pool: ' + sql);
    },
    release: (destroy?: boolean) => {
      releases.push(Boolean(destroy));
    },
  };
  const connect = async () => client;
  const poolQuery = async () => {
    throw new Error('pool.query must not be used');
  };
  const adminQuery = async () => {
    throw new Error('adminPool must not be used');
  };
  const pool = { connect, query: poolQuery } as unknown as Pool;
  const adminPool = { query: adminQuery } as unknown as Pool;
  return { pool, adminPool, queries, releases };
}

it('Postgres store queries page_ancestors root-first under RLS with listPages visibility parity', async () => {
  const ws = randomUUID();
  const otherWs = randomUUID();
  const uA = randomUUID();
  const uB = randomUUID();
  const root: FakeRow = {
    workspace_id: ws,
    id: randomUUID(),
    title: 'RootT',
    parent_id: null,
    kind: 'page',
  };
  const child: FakeRow = {
    workspace_id: ws,
    id: randomUUID(),
    title: 'ChildT',
    parent_id: root.id,
    kind: 'page',
  };
  const grand: FakeRow = {
    workspace_id: ws,
    id: randomUUID(),
    title: 'GrandT',
    parent_id: child.id,
    kind: 'page',
  };
  const foreign: FakeRow = {
    workspace_id: otherWs,
    id: randomUUID(),
    title: 'ForeignT',
    parent_id: null,
    kind: 'page',
  };
  const grantsByWs = new Map<string, Map<string, Map<string, string>>>([
    [
      ws,
      new Map<string, Map<string, string>>([[root.id, new Map<string, string>([[uB, 'none']])]]),
    ],
  ]);
  const f = fakePgCrumbs({
    pages: [root, child, grand, foreign],
    membersByWs: new Map([
      [ws, new Set([uA, uB])],
      [otherWs, new Set([uA])],
    ]),
    grantsByWs,
  });
  const store = createPostgresWorkspacePageStore({ pool: f.pool, adminPool: f.adminPool });
  const fn = store.listPageBreadcrumbs;
  if (fn === undefined) throw new Error('listPageBreadcrumbs missing');

  const aList = await store.listPages(uA, ws);
  const aGrand = await fn.call(store, uA, ws.toUpperCase(), grand.id.toUpperCase());
  expect(aGrand.map((p) => p.id)).toEqual([root.id, child.id]);
  expect(aGrand.map((p) => p.title)).toEqual(['RootT', 'ChildT']);
  for (const item of aGrand) {
    expect(Object.keys(item).sort()).toEqual(PAGE_KEYS);
    expect(aList.some((p) => p.id === item.id)).toBe(true);
  }

  expect(PAGE_BREADCRUMBS_SQL).toContain('ORDER BY a.depth DESC');
  expect(PAGE_BREADCRUMBS_SQL).toContain('a.ancestor_id <> $2');
  expect(PAGE_BREADCRUMBS_SQL).toContain('p.workspace_id = a.workspace_id');

  await expect(fn.call(store, uB, ws, root.id)).rejects.toMatchObject({ code: 'page_not_found' });
  f.queries.length = 0;
  await expect(fn.call(store, uB, ws, grand.id)).rejects.toMatchObject({ code: 'page_not_found' });
  expect(f.queries.map((q) => q.sql)).toEqual([
    'BEGIN',
    SET_WORKSPACE_SQL,
    MEMBERSHIP_SQL,
    ALL_PAGES_SQL,
    WORKSPACE_USER_GRANTS_SQL,
    'ROLLBACK',
  ]);
  expect(f.queries.some((q) => q.sql === PAGE_BREADCRUMBS_SQL)).toBe(false);

  f.queries.length = 0;
  await expect(fn.call(store, uB, ws, child.id)).rejects.toMatchObject({ code: 'page_not_found' });
  expect(f.queries.some((q) => q.sql === PAGE_BREADCRUMBS_SQL)).toBe(false);

  const noAclStore = createPostgresWorkspacePageStore({
    pool: f.pool,
    adminPool: f.adminPool,
    enforcePageGrants: false,
  });
  const noAclFn = noAclStore.listPageBreadcrumbs;
  if (noAclFn === undefined) throw new Error('listPageBreadcrumbs missing');
  f.queries.length = 0;
  const unfiltered = await noAclFn.call(noAclStore, uB, ws, grand.id);
  expect(unfiltered.map((p) => p.id)).toEqual([root.id, child.id]);
  expect(f.queries.some((q) => q.sql === WORKSPACE_USER_GRANTS_SQL)).toBe(false);
  expect((await noAclStore.listPages(uB, ws)).some((p) => p.id === grand.id)).toBe(true);

  f.queries.length = 0;
  await expect(fn.call(store, uA, ws, foreign.id)).rejects.toMatchObject({
    code: 'page_not_found',
  });
  expect(f.queries.some((q) => q.sql === PAGE_BREADCRUMBS_SQL)).toBe(false);

  f.queries.length = 0;
  await expect(fn.call(store, randomUUID(), ws, grand.id)).rejects.toMatchObject({
    code: 'workspace_not_found',
  });
  expect(f.queries.map((q) => q.sql)).toEqual([
    'BEGIN',
    SET_WORKSPACE_SQL,
    MEMBERSHIP_SQL,
    'ROLLBACK',
  ]);
  expect(f.releases.every((d) => d === false)).toBe(true);
  expect(f.releases.length).toBeGreaterThan(0);
});
