import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createInMemoryWorkspacePageStore,
  type InMemoryPageSeed,
  type InMemoryStoreOptions,
} from '../src/in-memory-store';
import type { PageDto, WorkspacePageStore } from '../src/repository';
import {
  ALL_PAGES_SQL,
  MEMBERSHIP_SQL,
  WORKSPACE_USER_GRANTS_SQL,
  createPostgresWorkspacePageStore,
} from '../src/postgres-store';
import { createApiServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };
type H = Record<string, string>;

const PAGE_KEYS = ['id', 'kind', 'parentId', 'title'];
const SET_WORKSPACE_SQL = "SELECT set_config('app.workspace_id', $1, true)";
const ORIGIN = 'https://app.example.test';
const servers: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    if (s.listening) await new Promise((r) => s.close(r));
  }
});

async function start(options: Parameters<typeof createApiServer>[0] = {}): Promise<string> {
  const server = createApiServer(options);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('No TCP address');
  return `http://127.0.0.1:${addr.port}`;
}

async function api(
  u: string,
  m: string,
  p: string,
  tok?: string,
  b?: unknown,
  x?: H,
): Promise<Res> {
  const headers: H = { ...(tok === undefined ? {} : { authorization: tok }), ...(x ?? {}) };
  const payload = b === undefined ? undefined : JSON.stringify(b);
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const body = m !== 'GET' && m !== 'HEAD' && payload !== undefined ? payload : undefined;
  const res = await fetch(u + p, { method: m, headers, ...(body === undefined ? {} : { body }) });
  const text = await res.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: res.status, headers: res.headers, text, json };
}

const get = (u: string, p: string, tok?: string) => api(u, 'GET', p, tok);
const searchPath = (ws: string, q?: string) =>
  `/v1/workspaces/${ws}/search${q === undefined ? '' : '?q=' + encodeURIComponent(q)}`;
const codeOf = (j: unknown) => (j as { error?: { code?: string } })?.error?.code ?? '';

function bodyPages(r: Res): PageDto[] {
  expect(r.status, r.text).toBe(200);
  expect(r.headers.get('content-type')).toContain('application/json');
  expect(Object.keys(r.json as object).sort()).toEqual(['pages']);
  const pages = (r.json as { pages: PageDto[] }).pages;
  expect(Array.isArray(pages)).toBe(true);
  for (const p of pages) {
    expect(Object.keys(p).sort()).toEqual(PAGE_KEYS);
    expect(p.kind).toBe('page');
  }
  return pages;
}

async function errOf(p: Promise<Res>, status: number, code: string): Promise<Res> {
  const r = await p;
  expect(r.status, r.text).toBe(status);
  expect(codeOf(r.json)).toBe(code);
  return r;
}

function callSearch(
  store: WorkspacePageStore,
  userId: string,
  wsId: string,
  q: string,
): Promise<readonly PageDto[]> {
  const fn = store.searchPages;
  if (fn === undefined) throw new Error('searchPages missing');
  return fn.call(store, userId, wsId, q);
}

function fixtureUserTokens() {
  const userA = randomUUID();
  const userB = randomUUID();
  return { userA, userB, tokA: `Bearer stub:${userA}`, tokB: `Bearer stub:${userB}` };
}

function seedWorkspaceOption(wsId: string, memberIds: readonly string[]) {
  return { id: wsId, name: 'Search WS', slug: `ws-${wsId.slice(0, 8)}`, memberIds };
}

it('returns { pages } with exact four-key PageDto items, case-insensitive and literal substring matching, and no database_row pages', async () => {
  const wsId = randomUUID();
  const { userA, tokA } = fixtureUserTokens();
  const rowId = randomUUID();
  const pages: InMemoryPageSeed[] = [
    { id: rowId, workspaceId: wsId, title: 'Roadmap row companion', kind: 'database_row' },
    { id: randomUUID(), workspaceId: wsId, title: '100% row companion', kind: 'database_row' },
  ];
  const store = createInMemoryWorkspacePageStore({
    workspaces: [seedWorkspaceOption(wsId, [userA])],
    pages,
  });
  const roadmap = await store.createPage(userA, wsId, { title: 'Roadmap' });
  const crossRoad = await store.createPage(userA, wsId, { title: 'Crossroad Notes' });
  const pct = await store.createPage(userA, wsId, { title: '100%' });
  await store.createPage(userA, wsId, { title: '1000' });
  await store.createPage(userA, wsId, { title: 'a_b' });
  await store.createPage(userA, wsId, { title: 'acb' });
  const u = await start({ store });

  const road = await get(u, searchPath(wsId, 'road'), tokA);
  const roadPages = bodyPages(road);
  expect(roadPages.map((p) => p.id).sort()).toEqual([crossRoad.id, roadmap.id].sort());
  expect(road.text).not.toContain(rowId);
  expect(road.text).not.toContain('row companion');

  const upper = bodyPages(await get(u, searchPath(wsId, 'ROAD'), tokA));
  expect(upper.map((p) => p.id).sort()).toEqual([crossRoad.id, roadmap.id].sort());

  const pctRes = await get(u, searchPath(wsId, '100%'), tokA);
  const pctPages = bodyPages(pctRes);
  expect(pctPages.map((p) => p.id)).toEqual([pct.id]);
  expect(pctPages[0]?.title).toBe('100%');
  expect(pctRes.text).not.toContain('1000');

  const underscore = bodyPages(await get(u, searchPath(wsId, '_'), tokA));
  expect(underscore.map((p) => p.title)).toEqual(['a_b']);

  const missing = bodyPages(await get(u, searchPath(wsId, 'zzz-no-match'), tokA));
  expect(missing).toEqual([]);
  const listed = await store.listPages(userA, wsId);
  expect(listed.some((p) => p.id === rowId && p.kind === 'database_row')).toBe(true);
  const listedIds = new Set(listed.map((p) => p.id));
  for (const p of roadPages) expect(listedIds.has(p.id)).toBe(true);
});

it('rejects invalid q values with 400 invalid_query before calling store and allows exact boundaries', async () => {
  const wsId = randomUUID();
  const { userA, tokA } = fixtureUserTokens();
  const base = createInMemoryWorkspacePageStore({
    workspaces: [seedWorkspaceOption(wsId, [userA])],
  });
  const searchSpy = vi.fn((u: string, w: string, q: string) => callSearch(base, u, w, q));
  const store: WorkspacePageStore = {
    listWorkspaces: base.listWorkspaces,
    createWorkspace: base.createWorkspace,
    listPages: base.listPages,
    createPage: base.createPage,
    updatePage: base.updatePage,
    deletePage: base.deletePage,
    searchPages: searchSpy,
  };
  const u = await start({ store });
  await store.createPage(userA, wsId, { title: 'abc' });

  const badQueries = [
    searchPath(wsId),
    searchPath(wsId, '  '),
    '/v1/workspaces/' + wsId + '/search?q=%20%20',
    searchPath(wsId, '\t\n'),
    searchPath(wsId, 'a'.repeat(201)),
    searchPath(wsId, 'a'.repeat(101)),
    searchPath(wsId, '  ' + 'a'.repeat(101) + '  '),
    searchPath(wsId, 'a' + String.fromCharCode(0) + 'b'),
  ];
  for (const p of badQueries) {
    await errOf(get(u, p, tokA), 400, 'invalid_query');
  }
  expect(searchSpy).not.toHaveBeenCalled();

  const exactBoundary = ' '.repeat(50) + 'a'.repeat(100) + ' '.repeat(50);
  expect(exactBoundary.length).toBe(200);
  bodyPages(await get(u, searchPath(wsId, exactBoundary), tokA));
  bodyPages(await get(u, searchPath(wsId, 'a'), tokA));
  expect(searchSpy).toHaveBeenCalledTimes(2);
  const lastCall = searchSpy.mock.calls[1];
  expect(lastCall?.[2]).toBe('a');
});

it('enforces auth, workspace UUID and membership checks with proper status codes', async () => {
  const wsId = randomUUID();
  const otherWsId = randomUUID();
  const { userA, userB, tokA, tokB } = fixtureUserTokens();
  const base = createInMemoryWorkspacePageStore({
    workspaces: [seedWorkspaceOption(wsId, [userA]), seedWorkspaceOption(otherWsId, [userB])],
  });
  const secret = await base.createPage(userB, otherWsId, { title: 'OtherTenantSecretTitle' });
  const searchSpy = vi.fn((u: string, w: string, q: string) => callSearch(base, u, w, q));
  const store: WorkspacePageStore = {
    listWorkspaces: base.listWorkspaces,
    createWorkspace: base.createWorkspace,
    listPages: base.listPages,
    createPage: base.createPage,
    updatePage: base.updatePage,
    deletePage: base.deletePage,
    searchPages: searchSpy,
  };
  const u = await start({ store });

  for (const tok of [undefined, 'Bearer nope', 'Basic abc', 'Token stub:x']) {
    const r = await errOf(get(u, searchPath(wsId, 'a'), tok), 401, 'invalid_token');
    expect(r.headers.get('www-authenticate')).toBe('Bearer');
  }
  await errOf(get(u, searchPath('not-a-uuid', 'a'), tokA), 400, 'invalid_workspace_id');
  const nonMember = await errOf(
    get(u, searchPath(otherWsId, 'Secret'), tokA),
    404,
    'workspace_not_found',
  );
  expect(nonMember.text).not.toContain('OtherTenantSecretTitle');
  expect(nonMember.text).not.toContain(secret.id);
  await errOf(get(u, searchPath(randomUUID(), 'a'), tokA), 404, 'workspace_not_found');
  expect(searchSpy).toHaveBeenCalledTimes(2);
});

it('never leaks none-granted or hidden-subtree titles to a workspace member while owner finds them', async () => {
  const wsId = randomUUID();
  const { userA, userB, tokA, tokB } = fixtureUserTokens();
  const store = createInMemoryWorkspacePageStore({
    workspaces: [seedWorkspaceOption(wsId, [userA, userB])],
  });
  const pub = await store.createPage(userA, wsId, { title: 'PublicPage' });
  const parent = await store.createPage(userA, wsId, { title: 'SecretParentTitle' });
  const child = await store.createPage(userA, wsId, {
    title: 'SecretChildTitle',
    parentId: parent.id,
  });
  const grandchild = await store.createPage(userA, wsId, {
    title: 'SecretGrandchildTitle',
    parentId: child.id,
  });
  const u = await start({ store });

  const grantRes = await api(
    u,
    'PUT',
    `/v1/workspaces/${wsId}/pages/${parent.id}/grants/${userB}`,
    tokA,
    { level: 'none' },
  );
  expect(grantRes.status).toBe(200);
  const grandGrant = await api(
    u,
    'PUT',
    `/v1/workspaces/${wsId}/pages/${grandchild.id}/grants/${userB}`,
    tokA,
    { level: 'edit' },
  );
  expect(grandGrant.status).toBe(200);

  const secrets = ['SecretParentTitle', 'SecretChildTitle', 'SecretGrandchildTitle'];
  const bRes = await get(u, searchPath(wsId, 'Secret'), tokB);
  const bPages = bodyPages(bRes);
  expect(bPages).toEqual([]);
  for (const title of secrets) expect(bRes.text).not.toContain(title);
  for (const id of [parent.id, child.id, grandchild.id]) expect(bRes.text).not.toContain(id);
  expect(JSON.stringify(bRes.json)).not.toContain('Secret');

  const bBroad = bodyPages(await get(u, searchPath(wsId, 'a'), tokB));
  expect(bBroad.map((p) => p.id)).toEqual([pub.id]);
  const bList = await store.listPages(userB, wsId);
  expect(bList.map((p) => p.id)).toEqual(bBroad.map((p) => p.id));

  const aRes = await get(u, searchPath(wsId, 'secret'), tokA);
  const aPages = bodyPages(aRes);
  const aIds = aPages.map((p) => p.id);
  for (const id of [parent.id, child.id, grandchild.id]) expect(aIds).toContain(id);
  expect(aIds).not.toContain(pub.id);
});

it('caps results at 50 in listPages deterministic order without letting hidden pages consume slots', async () => {
  const wsId = randomUUID();
  const { userA, userB, tokA, tokB } = fixtureUserTokens();
  const store = createInMemoryWorkspacePageStore({
    workspaces: [seedWorkspaceOption(wsId, [userA, userB])],
  });
  const u = await start({ store });
  const hiddenEarly: PageDto[] = [];
  for (let i = 0; i < 55; i += 1) {
    const p = await store.createPage(userA, wsId, {
      title: `CapItem ${String(i).padStart(2, '0')}`,
    });
    if (i < 2) hiddenEarly.push(p);
  }
  for (const hp of hiddenEarly) {
    const g = await store.putPageGrant?.(userA, wsId, hp.id, userB, 'none');
    expect(g?.level).toBe('none');
  }

  const aPages = bodyPages(await get(u, searchPath(wsId, 'capitem'), tokA));
  expect(aPages).toHaveLength(50);
  const aListed = (await store.listPages(userA, wsId)).filter((p) =>
    p.title.toLowerCase().includes('capitem'),
  );
  expect(aPages.map((p) => p.id)).toEqual(aListed.slice(0, 50).map((p) => p.id));

  const bPages = bodyPages(await get(u, searchPath(wsId, 'capitem'), tokB));
  expect(bPages).toHaveLength(50);
  const bIds = bPages.map((p) => p.id);
  for (const hp of hiddenEarly) expect(bIds).not.toContain(hp.id);
  const bListed = (await store.listPages(userB, wsId)).filter((p) =>
    p.title.toLowerCase().includes('capitem'),
  );
  expect(bIds).toEqual(bListed.slice(0, 50).map((p) => p.id));
});

it('handles 405 with Allow GET, CORS preflight, and stores without optional searchPages', async () => {
  const wsId = randomUUID();
  const { userA, tokA } = fixtureUserTokens();
  const base = createInMemoryWorkspacePageStore({
    workspaces: [seedWorkspaceOption(wsId, [userA])],
  });
  const spy = vi.fn((u: string, w: string, q: string) => callSearch(base, u, w, q));
  const store: WorkspacePageStore = {
    listWorkspaces: base.listWorkspaces,
    createWorkspace: base.createWorkspace,
    listPages: base.listPages,
    createPage: base.createPage,
    updatePage: base.updatePage,
    deletePage: base.deletePage,
    searchPages: spy,
  };
  const u = await start({ store, corsOrigin: ORIGIN });
  const p = searchPath(wsId, 'road');
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
    const r = await api(u, m, p, tokA, m === 'POST' ? { title: 'x' } : undefined);
    expect(r.status).toBe(405);
    expect(r.headers.get('allow')).toBe('GET');
    if (m !== 'HEAD') expect(codeOf(r.json)).toBe('method_not_allowed');
  }
  const preflight = await api(u, 'OPTIONS', p, undefined, undefined, {
    origin: ORIGIN,
    'access-control-request-method': 'GET',
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-methods')).toBe('GET');
  const badPre = await api(u, 'OPTIONS', p, undefined, undefined, {
    origin: ORIGIN,
    'access-control-request-method': 'POST',
  });
  expect(badPre.status).toBe(405);
  expect(badPre.headers.get('allow')).toBe('GET');
  expect(spy).not.toHaveBeenCalled();

  const noSearch: WorkspacePageStore = {
    listWorkspaces: base.listWorkspaces,
    createWorkspace: base.createWorkspace,
    listPages: base.listPages,
    createPage: base.createPage,
    updatePage: base.updatePage,
    deletePage: base.deletePage,
  };
  const u2 = await start({ store: noSearch });
  const r = await errOf(get(u2, searchPath(wsId, 'road'), tokA), 500, 'internal_error');
  expect(r.text).not.toContain('road');
});

interface PgFakePage {
  workspace_id: string;
  id: string;
  title: string;
  parent_id: string | null;
  kind: string;
}

function fakePgSearch(opts: {
  pages: readonly PgFakePage[];
  membersByWs: ReadonlyMap<string, ReadonlySet<string>>;
  grantsByWs?: ReadonlyMap<string, ReadonlyMap<string, ReadonlyMap<string, string>>>;
  isMember?: boolean;
}) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const releases: boolean[] = [];
  const rows = (r: Record<string, unknown>[]) => ({ rows: r });
  const client = {
    connection: { stream: { write: () => true } },
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql === SET_WORKSPACE_SQL) {
        return rows([]);
      }
      if (sql === MEMBERSHIP_SQL) {
        const ws = String(params[0]).toLowerCase();
        const uid = String(params[1]);
        const member = opts.membersByWs.get(ws)?.has(uid) ?? false;
        const ok = opts.isMember === undefined ? member : opts.isMember;
        return rows(ok ? [{ one: 1 }] : []);
      }
      if (sql === ALL_PAGES_SQL) {
        const ws = String(params[0]).toLowerCase();
        return rows(
          opts.pages
            .filter((r) => r.workspace_id.toLowerCase() === ws)
            .map((r) => ({
              id: r.id,
              title: r.title,
              parent_id: r.parent_id,
              kind: r.kind,
            })),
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
      throw new Error('Unexpected SQL in fake pool: ' + sql);
    },
    release: (destroy?: boolean) => {
      releases.push(Boolean(destroy));
    },
  };
  const connect = vi.fn(async () => client);
  const poolQuery = vi.fn(() => {
    throw new Error('pool.query must not be used');
  });
  const adminQuery = vi.fn(() => {
    throw new Error('adminPool must not be used');
  });
  const pool = { connect, query: poolQuery } as unknown as Pool;
  const adminPool = { query: adminQuery } as unknown as Pool;
  return { pool, adminPool, queries, releases, connect, poolQuery, adminQuery };
}

function pgPage(
  ws: string,
  n: number,
  title: string,
  parentId: string | null = null,
  kind: string = 'page',
): PgFakePage {
  return {
    workspace_id: ws,
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    title,
    parent_id: parentId,
    kind,
  };
}

it('Postgres searchPages mirrors listPages SQL/ACL visibility, excludes database_row, slices 50 and preserves order', async () => {
  const ws = randomUUID();
  const otherWs = randomUUID();
  const uA = randomUUID();
  const uB = randomUUID();
  const secretParent = pgPage(ws, 1, 'SecretParent');
  const secretChild = pgPage(ws, 2, 'SecretChild', secretParent.id);
  const grantedChild = pgPage(ws, 3, 'SecretGrandchild', secretChild.id);
  const pub = pgPage(ws, 4, 'Public Roadmap');
  const roadRow = pgPage(ws, 5, 'Roadmap row companion', null, 'database_row');
  const crossWs = pgPage(otherWs, 6, 'CrossWorkspace Roadmap');
  const pctRow = pgPage(ws, 7, '100% row', null, 'database_row');
  const capPages = Array.from({ length: 55 }, (_, i) =>
    pgPage(ws, 100 + i, `CapEntry ${String(i).padStart(2, '0')}`),
  );
  const allPages = [
    secretParent,
    secretChild,
    grantedChild,
    pub,
    roadRow,
    crossWs,
    pctRow,
    ...capPages,
  ];
  const noneGrants = new Map<string, string>([[uB, 'none']]);
  const editGrants = new Map<string, string>([[uB, 'edit']]);
  const grantsForB = new Map<string, Map<string, string>>([
    [secretParent.id, noneGrants],
    [grantedChild.id, editGrants],
  ]);
  const grantsByWs = new Map<string, Map<string, Map<string, string>>>([[ws, grantsForB]]);
  const membersByWs = new Map<string, Set<string>>([
    [ws, new Set([uA, uB])],
    [otherWs, new Set([uA])],
  ]);
  const f = fakePgSearch({ pages: allPages, membersByWs, grantsByWs });
  const store = createPostgresWorkspacePageStore({ pool: f.pool, adminPool: f.adminPool });

  const bSecret = await callSearch(store, uB, ws, 'secret');
  expect(bSecret).toEqual([]);
  const bList = await store.listPages(uB, ws);
  const bListIds = new Set(bList.map((p) => p.id));
  expect(bListIds.has(secretParent.id)).toBe(false);
  expect(bListIds.has(secretChild.id)).toBe(false);
  expect(bListIds.has(grantedChild.id)).toBe(false);
  expect(bListIds.has(pub.id)).toBe(true);

  const aSecret = await callSearch(store, uA, ws.toUpperCase(), 'SECRET');
  expect(aSecret.map((p) => p.title)).toEqual(['SecretParent', 'SecretChild', 'SecretGrandchild']);
  for (const p of aSecret) expect(Object.keys(p).sort()).toEqual(PAGE_KEYS);

  const road = await callSearch(store, uA, ws, 'road');
  expect(road.map((p) => p.id)).toEqual([pub.id]);
  expect(JSON.stringify(road)).not.toContain('companion');

  const capB = await callSearch(store, uB, ws, 'capentry');
  expect(capB).toHaveLength(50);
  expect(capB.map((p) => p.id)).toEqual(capPages.slice(0, 50).map((p) => p.id));
  const bVisibleIds = new Set((await store.listPages(uB, ws)).map((p) => p.id));
  for (const p of capB) expect(bVisibleIds.has(p.id)).toBe(true);

  f.queries.length = 0;
  await callSearch(store, uB, ws, "x'); DROP TABLE pages; --");
  const sqls = f.queries.map((q) => q.sql);
  expect(sqls).toEqual([
    'BEGIN',
    SET_WORKSPACE_SQL,
    MEMBERSHIP_SQL,
    ALL_PAGES_SQL,
    WORKSPACE_USER_GRANTS_SQL,
    'COMMIT',
  ]);
  for (const q of f.queries) {
    expect(q.sql.toLowerCase()).not.toContain('ilike');
    expect(q.sql).not.toContain('DROP TABLE');
  }
  expect(f.poolQuery).not.toHaveBeenCalled();
  expect(f.adminQuery).not.toHaveBeenCalled();
  expect(f.releases.every((d) => d === false)).toBe(true);
  expect(f.releases.length).toBeGreaterThan(0);
});

it('Postgres searchPages rejects bad workspace UUID before connect and non-members before page SELECTs', async () => {
  const ws = randomUUID();
  const uA = randomUUID();
  const f = fakePgSearch({
    pages: [pgPage(ws, 1, 'SecretPage')],
    membersByWs: new Map([[ws, new Set([uA])]]),
  });
  const store = createPostgresWorkspacePageStore({ pool: f.pool, adminPool: f.adminPool });

  await expect(callSearch(store, uA, 'not-a-uuid', 'Secret')).rejects.toMatchObject({
    code: 'invalid_workspace_id',
  });
  expect(f.connect).not.toHaveBeenCalled();
  expect(f.queries).toEqual([]);

  await expect(callSearch(store, randomUUID(), ws, 'Secret')).rejects.toMatchObject({
    code: 'workspace_not_found',
  });
  expect(f.queries.map((q) => q.sql)).toEqual([
    'BEGIN',
    SET_WORKSPACE_SQL,
    MEMBERSHIP_SQL,
    'ROLLBACK',
  ]);
  expect(f.queries.some((q) => q.sql === ALL_PAGES_SQL)).toBe(false);
  expect(f.releases).toEqual([false]);
});

it('optional page seed validates shape and in-memory searchPages rejects invalid workspace and non-member', async () => {
  const wsId = randomUUID();
  const userId = randomUUID();
  const badCrossParent: InMemoryStoreOptions = {
    workspaces: [seedWorkspaceOption(wsId, [userId])],
    pages: [
      {
        id: randomUUID(),
        workspaceId: wsId,
        title: 'Orphan',
        parentId: randomUUID(),
        kind: 'page',
      },
    ],
  };
  let caught: unknown;
  try {
    createInMemoryWorkspacePageStore(badCrossParent);
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({ code: 'invalid_parent' });
  const store = createInMemoryWorkspacePageStore({
    workspaces: [seedWorkspaceOption(wsId, [userId])],
  });
  await expect(callSearch(store, userId, 'bad', 'x')).rejects.toMatchObject({
    code: 'invalid_workspace_id',
  });
  await expect(callSearch(store, randomUUID(), wsId, 'x')).rejects.toMatchObject({
    code: 'workspace_not_found',
  });
});
