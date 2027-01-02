import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { Server as HttpServer } from 'node:http';
import test from 'node:test';
import { applyMigrations, withWorkspaceTransaction } from '@notnote/db-engine';
import type { AccessLevel } from '@notnote/permissions';
import { Pool, type PoolClient } from 'pg';
import {
  createApiServer,
  createInMemoryWorkspacePageStore,
  createPostgresPageUpdatesStore,
  createPostgresWorkspacePageStore,
  effectivePageAccess,
  isAccessLevel,
  isPageListVisible,
  pageChainFromParents,
  runServer,
} from '../dist/index.js';

const UPSERT =
  'INSERT INTO grants (workspace_id, page_id, user_id, level) VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, page_id, user_id) WHERE page_id IS NOT NULL AND user_id IS NOT NULL DO UPDATE SET level = EXCLUDED.level, updated_at = now() RETURNING level';
const FORBIDDEN = { error: 'forbidden' };
type PageShape = { id: string; title: string; parentId: string | null };
function requireEnv(name: string): string {
  const v = process.env[name];
  if (v === undefined || v.trim() === '') throw new Error(`${name} must be set`);
  return v;
}
const dbUrl = (base: string, db: string) =>
  Object.assign(new URL(base), { pathname: `/${db}` }).href;
const bounded = <T>(p: Promise<T>, ms: number) => {
  const timer = new Promise<never>((_, j) =>
    setTimeout(() => j(new Error('timed out')), ms).unref(),
  );
  return Promise.race([p, timer]);
};
class Out {
  text = '';
  write = (s: string) => (this.text += s);
}
async function req(base: string, tok: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { authorization: tok };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const b = body === undefined ? undefined : JSON.stringify(body);
  const init = { method, headers, ...(b !== undefined ? { body: b } : {}) };
  const r = await fetch(`${base}${path}`, init);
  const text = await r.text();
  return { status: r.status, text, json: () => (text === '' ? null : JSON.parse(text)) as unknown };
}
type Res = Awaited<ReturnType<typeof req>>;
const pgUrl = (id: string) => `/v1/pages/${id}`;
const pagesUrl = (ws: string) => `/v1/workspaces/${ws}/pages`;
const putUrl = (ws: string, p: string, u: string) => `/v1/workspaces/${ws}/pages/${p}/grants/${u}`;
const st = async (p: Promise<Res>, status: number) => {
  const r = await p;
  assert.equal(r.status, status, r.text);
  return r;
};
const forbid = async (p: Promise<Res>) => assert.deepEqual((await st(p, 403)).json(), FORBIDDEN);
const pgCode = (e: unknown) => (e && typeof e === 'object' && 'code' in e ? String(e.code) : '');
const isForb = (e: unknown) => pgCode(e) === 'forbidden';
const isP404 = (e: unknown) => pgCode(e) === 'page_not_found';
const is42501 = (e: unknown) => pgCode(e) === '42501';
function closeHttp(srv: HttpServer): Promise<void> {
  srv.closeAllConnections();
  return new Promise<void>((r) => srv.close(() => r()));
}
test('page grants over real migrated Postgres with RLS', { timeout: 180_000 }, async (t) => {
  const baseApp = requireEnv('DATABASE_URL');
  const baseAdmin = requireEnv('DATABASE_ADMIN_URL');
  const testDb = `notnote_api_grants_it_${randomBytes(6).toString('hex')}`;
  const maint = new Pool({ connectionString: baseAdmin, max: 1 });
  const appU = dbUrl(baseApp, testDb);
  const admU = dbUrl(baseAdmin, testDb);
  const adminPool = new Pool({ connectionString: admU, max: 4 });
  const appPool = new Pool({ connectionString: appU, max: 10 });
  const poolErrors: Error[] = [];
  for (const p of [maint, adminPool, appPool]) p.on('error', (e: Error) => poolErrors.push(e));
  const httpServers: HttpServer[] = [];
  const signals = new EventEmitter();
  const stdout = new Out();
  const errOut = new Out();
  const env = {
    API_HOST: '127.0.0.1',
    API_PORT: '0',
    DATABASE_URL: appU,
    DATABASE_ADMIN_URL: admU,
  };
  const srvDone = runServer({ env, signals, stdout, stderr: errOut, stopLimitMs: 2_000 });
  t.after(async () => {
    try {
      if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
      await bounded(srvDone, 10_000);
      await Promise.allSettled(httpServers.map((srv) => closeHttp(srv)));
      await Promise.allSettled([appPool.end(), adminPool.end()]);
      await maint.query(`DROP DATABASE IF EXISTS "${testDb}" WITH (FORCE)`);
      const lc = await maint.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM pg_database WHERE datname = $1',
        [testDb],
      );
      assert.equal(Number(lc.rows[0]?.n ?? 0), 0);
    } finally {
      await maint.end();
    }
  });
  await maint.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
  const applied = await applyMigrations(adminPool);
  assert.ok(applied.includes('0001'));
  const rs = 'SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user';
  const [role] = (await appPool.query(rs)).rows;
  assert.deepEqual(role, { current_user: 'notnote_app', rolsuper: false, rolbypassrls: false });
  const tablesSql = "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY 1";
  const tablesBefore = (await adminPool.query(tablesSql)).rows;
  const [uM, uB, uB2, uC] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const wsA = randomUUID();
  const wsB = randomUUID();
  const userSql = 'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1,$2,$3)';
  for (const u of [uM, uB, uB2, uC]) await adminPool.query(userSql, [u, `stub:${u}`, 'U']);
  const wsSql = 'INSERT INTO workspaces (id, name, slug) VALUES ($1,$2,$3)';
  for (const w of [wsA, wsB]) await adminPool.query(wsSql, [w, 'W', w]);
  const memSql = 'INSERT INTO memberships (workspace_id, user_id) VALUES ($1,$2)';
  for (const u of [uM, uB, uB2]) await adminPool.query(memSql, [wsA, u]);
  await adminPool.query(memSql, [wsB, uC]);
  let base = '';
  for (let i = 0; i < 200 && base === ''; i += 1) {
    base = /Listening on (http:\/\/[^\s]+)/.exec(stdout.text)?.[1] ?? '';
    if (base === '') await new Promise((r) => setTimeout(r, 25));
  }
  assert.notEqual(base, '', 'server must print Listening URL');
  const mTok = `Bearer stub:${uM}`;
  const bTok = `Bearer stub:${uB}`;
  const b2Tok = `Bearer stub:${uB2}`;
  const cTok = `Bearer stub:${uC}`;
  const api = (tok: string, m: string, p: string, body?: unknown) => req(base, tok, m, p, body);
  const mk = async (tok: string, ws: string, title: string, parentId?: string) => {
    const r = await st(api(tok, 'POST', pagesUrl(ws), { title, parentId: parentId ?? null }), 201);
    return r.json() as PageShape;
  };
  const ids = async (tok: string, ws: string) => {
    const arr = (await st(api(tok, 'GET', pagesUrl(ws)), 200)).json() as PageShape[];
    for (const p of arr)
      assert.deepEqual(Object.keys(p).sort(), ['cover', 'icon', 'id', 'kind', 'parentId', 'title']);
    return arr.map((p) => p.id);
  };
  const qAdmin = (sql: string, ...p: unknown[]) => adminPool.query(sql, p).then((r) => r.rows);
  const inTx = (ws: string, sql: string, params: unknown[]) =>
    withWorkspaceTransaction(appPool, ws, (c) => c.query(sql, params));
  const defStore = createPostgresWorkspacePageStore({ pool: appPool, adminPool });
  const listenHttp = async (srv: HttpServer) => {
    srv.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    httpServers.push(srv);
    t.after(() => closeHttp(srv));
    const a = srv.address();
    assert.ok(a !== null && typeof a !== 'string');
    return `http://127.0.0.1:${a.port}`;
  };
  const snapPages = (list: readonly string[]) =>
    qAdmin('SELECT id, title, parent_id FROM pages WHERE id = ANY($1::uuid[]) ORDER BY 1', list);
  const snapGrants = () => qAdmin('SELECT * FROM grants ORDER BY 1,2,3');
  const put = (tok: string, p: string, u: string, level: unknown) =>
    api(tok, 'PUT', putUrl(wsA, p, u), { level });
  const grant = (p: string, u: string, level: AccessLevel) => st(put(mTok, p, u, level), 200);
  const patch = (tok: string, id: string, body: unknown) => api(tok, 'PATCH', pgUrl(id), body);
  const del = (tok: string, id: string) => api(tok, 'DELETE', pgUrl(id));
  await t.test('upsert twice via RLS SQL and HTTP PUT (no 42P10)', async () => {
    const p = await mk(mTok, wsA, 'up');
    const up = (level: string) => inTx(wsA, UPSERT, [wsA, p.id, uB, level]);
    assert.equal((await up('read')).rows[0]?.level, 'read');
    assert.equal((await up('none')).rows[0]?.level, 'none');
    const gSql = 'SELECT id, level FROM grants WHERE workspace_id=$1 AND page_id=$2 AND user_id=$3';
    const q1 = await qAdmin(gSql, wsA, p.id, uB);
    assert.equal(q1.length, 1);
    assert.equal(q1[0]?.level, 'none');
    await st(put(mTok, p.id, uB, 'read'), 200);
    const last = (await st(put(mTok, p.id, uB, 'edit'), 200)).json();
    assert.deepEqual(last, { pageId: p.id, userId: uB, level: 'edit' });
    assert.deepEqual(await qAdmin(gSql, wsA, p.id, uB), [{ id: q1[0]?.id, level: 'edit' }]);
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      assert.equal((await client.query('SELECT count(*)::int AS c FROM grants')).rows[0]?.c, 0);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
  await t.test('none hides subtree and blocks writes with 403 and zero diffs', async () => {
    const R = await mk(mTok, wsA, 'R');
    const C = await mk(mTok, wsA, 'C', R.id);
    const G = await mk(mTok, wsA, 'G', C.id);
    const L = await mk(mTok, wsA, 'L', C.id);
    const S = await mk(mTok, wsA, 'S');
    await grant(C.id, uB, 'none');
    const bIds = await ids(bTok, wsA);
    for (const id of [R.id, S.id]) assert.ok(bIds.includes(id));
    for (const id of [C.id, G.id, L.id]) assert.ok(!bIds.includes(id));
    const before = await snapPages([C.id, G.id, L.id]);
    for (const id of [C.id, G.id, L.id]) await forbid(patch(bTok, id, { title: 'no' }));
    await forbid(patch(bTok, G.id, { parentId: S.id }));
    await forbid(patch(bTok, G.id, { parentId: null }));
    await forbid(del(bTok, L.id));
    await forbid(api(bTok, 'POST', pagesUrl(wsA), { title: 'no', parentId: C.id }));
    assert.deepEqual(await snapPages([C.id, G.id, L.id]), before);
    assert.equal((await mk(bTok, wsA, 'b-root')).parentId, null);
    assert.ok((await ids(b2Tok, wsA)).includes(C.id));
    await st(patch(b2Tok, G.id, { title: 'b2' }), 200);
    await grant(C.id, uB, 'edit');
    await st(patch(bTok, G.id, { title: 'ok' }), 200);
  });
  await t.test('moving a page needs manage, because it changes who has access', async () => {
    const top = await mk(mTok, wsA, 'mv-top');
    const child = await mk(mTok, wsA, 'mv-child', top.id);
    const other = await mk(mTok, wsA, 'mv-other');
    await grant(top.id, uB, 'edit');
    await grant(top.id, uB2, 'none');
    const before = await snapPages([top.id, child.id]);
    for (const parentId of [null, other.id]) {
      await forbid(patch(bTok, child.id, { parentId }));
      await forbid(patch(bTok, child.id, { title: 'no', parentId }));
    }
    assert.deepEqual(await snapPages([top.id, child.id]), before);
    assert.ok(!(await ids(b2Tok, wsA)).includes(child.id));
    await st(patch(bTok, child.id, { title: 'renamed', parentId: top.id }), 200);
    await st(patch(mTok, child.id, { parentId: null }), 200);
    assert.ok((await ids(b2Tok, wsA)).includes(child.id));
  });
  await t.test('a move that would cost the caller manage is refused', async () => {
    const page = await mk(mTok, wsA, 'keep-page');
    const leaf = await mk(mTok, wsA, 'keep-leaf', page.id);
    const folder = await mk(mTok, wsA, 'keep-folder');
    await grant(folder.id, uB, 'edit');
    await grant(page.id, uB2, 'none');
    const ancestors = async () =>
      (
        await adminPool.query(
          'SELECT page_id, ancestor_id, depth FROM page_ancestors WHERE page_id = ANY($1::uuid[]) ORDER BY 1, 2',
          [[page.id, leaf.id]],
        )
      ).rows;
    const before = [await snapPages([page.id, leaf.id]), await ancestors()];
    for (const body of [{ parentId: folder.id }, { parentId: folder.id, title: 'no' }]) {
      const refused = await patch(bTok, page.id, body);
      assert.equal(refused.status, 409, refused.text);
      assert.match(refused.text, /"manager_required"/);
    }
    assert.deepEqual([await snapPages([page.id, leaf.id]), await ancestors()], before);
    // A grant of their own on the page keeps the level, wherever the page goes.
    await grant(page.id, uB, 'manage');
    await st(patch(bTok, page.id, { parentId: folder.id }), 200);
    // Another manager moves pages freely, also where someone else then has less.
    await st(patch(mTok, leaf.id, { parentId: folder.id }), 200);
  });
  await t.test('grandchild edit matches pure helper vs ancestor-hidden list', async () => {
    const R2 = await mk(mTok, wsA, 'R2');
    const C2 = await mk(mTok, wsA, 'C2', R2.id);
    const G2 = await mk(mTok, wsA, 'G2', C2.id);
    const H2 = await mk(mTok, wsA, 'H2', G2.id);
    const M3 = await mk(mTok, wsA, 'M3');
    const C3 = await mk(mTok, wsA, 'C3', M3.id);
    await grant(C2.id, uB, 'none');
    await grant(G2.id, uB, 'edit');
    await grant(M3.id, uB, 'read');
    const pSql = 'SELECT id, parent_id FROM pages WHERE workspace_id=$1';
    const ugSql =
      'SELECT page_id, level FROM grants WHERE workspace_id=$1 AND user_id=$2 AND page_id IS NOT NULL';
    const loaded = await withWorkspaceTransaction(appPool, wsA, async (c: PoolClient) => ({
      pages: (await c.query<{ id: string; parent_id: string | null }>(pSql, [wsA])).rows,
      grants: (await c.query<{ page_id: string; level: string }>(ugSql, [wsA, uB])).rows,
    }));
    const parents = new Map<string, string | null>(loaded.pages.map((r) => [r.id, r.parent_id]));
    const byPage = new Map<string, Map<string, AccessLevel>>();
    for (const g of loaded.grants) {
      if (!isAccessLevel(g.level)) throw new Error(`bad level ${g.level}`);
      byPage.set(g.page_id.toLowerCase(), new Map([[uB, g.level]]));
    }
    const ch = (id: string) => pageChainFromParents(parents, id);
    const eff = (id: string) => effectivePageAccess(byPage, ch(id), uB, 'manage');
    const vis = (id: string) => isPageListVisible(byPage, ch(id), uB, 'manage');
    assert.equal(eff(G2.id), 'edit');
    assert.equal(eff(H2.id), 'edit');
    for (const id of [C2.id, G2.id, H2.id]) assert.equal(vis(id), false);
    const expected = loaded.pages.filter((r) => vis(r.id)).map((r) => r.id);
    const sortIds = (a: readonly string[]) => [...a].sort();
    const listed = await ids(bTok, wsA);
    assert.deepEqual(sortIds(listed), sortIds(expected));
    for (const id of [M3.id, C3.id, R2.id]) assert.ok(listed.includes(id));
    await st(patch(bTok, G2.id, { title: 'g' }), 200);
    await st(patch(bTok, H2.id, { title: 'h' }), 200);
    assert.ok(!(await ids(bTok, wsA)).includes(G2.id));
    await forbid(patch(bTok, C3.id, { title: 'no' }));
    await forbid(del(bTok, C3.id));
    assert.ok(!(await defStore.listPages(uB, wsA)).some((p) => p.id === C2.id));
  });
  await t.test('PUT matrix, cross-workspace RLS, and store putPageGrant', async () => {
    const P = await mk(mTok, wsA, 'secret-P');
    await grant(P.id, uB, 'edit');
    const snap = await snapGrants();
    await forbid(put(bTok, P.id, uB2, 'none'));
    await forbid(put(cTok, P.id, uB, 'none'));
    await st(put(mTok, P.id, uC, 'read'), 400);
    await st(put(mTok, P.id, uB, 'owner'), 400);
    await st(put(mTok, randomUUID(), uB, 'read'), 404);
    await st(api('Bearer wrong', 'PUT', putUrl(wsA, P.id, uB), { level: 'read' }), 401);
    await st(req(base, mTok, 'PUT', putUrl(wsA, P.id, 'bad'), { level: 'read' }), 400);
    assert.deepEqual(await snapGrants(), snap);
    await st(api(cTok, 'GET', pagesUrl(wsA)), 404);
    await st(api(cTok, 'POST', pagesUrl(wsA), { title: 'x' }), 404);
    await st(patch(cTok, P.id, { title: 'x' }), 404);
    await st(del(cTok, P.id), 404);
    const cross = await inTx(wsB, 'SELECT 1 FROM grants WHERE workspace_id=$1', [wsA]);
    assert.equal(cross.rows.length, 0);
    await assert.rejects(inTx(wsB, UPSERT, [wsA, P.id, uC, 'edit']), is42501);
    const got = await defStore.putPageGrant?.(uM, wsA, P.id, uB, 'read');
    assert.deepEqual(got, { pageId: P.id, userId: uB, level: 'read' });
    await forbid(patch(bTok, P.id, { title: 'now-read' }));
  });
  await t.test('default-on stores and /updates ACL parity', async () => {
    const H = await mk(mTok, wsA, 'H0');
    await grant(H.id, uB, 'none');
    assert.ok(!(await defStore.listPages(uB, wsA)).some((p) => p.id === H.id));
    await assert.rejects(defStore.updatePage(uB, H.id, { title: 'no' }), isForb);
    await assert.rejects(defStore.deletePage(uB, H.id), isForb);
    await assert.rejects(defStore.createPage(uB, wsA, { title: 'x', parentId: H.id }), isForb);
    const du = createPostgresPageUpdatesStore({ pool: appPool });
    await assert.rejects(du.append(uB, wsA, H.id, Buffer.from('x')), isP404);
    await assert.rejects(du.replay(uB, wsA, H.id, '0', 10), isP404);
    const defBase = await listenHttp(createApiServer({ store: defStore, pageUpdatesStore: du }));
    const lDef = (await (await req(defBase, bTok, 'GET', pagesUrl(wsA))).json()) as PageShape[];
    assert.ok(!lDef.some((p) => p.id === H.id));
    await forbid(req(defBase, bTok, 'PATCH', pgUrl(H.id), { title: 'no' }));
    const memWs = { id: wsB, name: 'M', slug: 'mem-' + wsB, memberIds: [uM, uB] };
    const memStore = createInMemoryWorkspacePageStore({ workspaces: [memWs] });
    const memBase = await listenHttp(createApiServer({ store: memStore }));
    type Tup = (string | number | boolean | null)[];
    const p404: Tup = [404, 'page_not_found', false, null];
    const f403: Tup = [403, 'forbidden', false, null];
    const w404: Tup = [404, 'workspace_not_found', false, null];
    const matrix = async (baseUrl: string, ws: string) => {
      const call = (tok: string, m: string, p: string, b?: unknown) => req(baseUrl, tok, m, p, b);
      const mkP = async (title: string, parentId: string | null = null) =>
        (await st(call(mTok, 'POST', pagesUrl(ws), { title, parentId }), 201)).json() as PageShape;
      const upUrl = (id: string) => `/v1/workspaces/${ws}/pages/${id}/updates`;
      const seed = Buffer.from('manager-seed-secret-xyz').toString('base64');
      const nxt = Buffer.from('member-new-update-abc').toString('base64');
      const N = await mkP('un');
      const NC = await mkP('unc', N.id);
      const EG = await mkP('ueg', NC.id);
      const RP = await mkP('urp');
      const CP = await mkP('ucp');
      for (const p of [N, EG, RP, CP])
        await st(call(mTok, 'POST', upUrl(p.id), { update: seed }), 201);
      const grants = { [N.id]: 'none', [EG.id]: 'edit', [RP.id]: 'read', [CP.id]: 'comment' };
      for (const [pid, level] of Object.entries(grants))
        await st(call(mTok, 'PUT', putUrl(ws, pid, uB), { level }), 200);
      const pl = (await st(call(bTok, 'GET', pagesUrl(ws)), 200)).json() as PageShape[];
      const listed = pl.map((p) => p.id);
      for (const id of [N.id, NC.id, EG.id]) assert.ok(!listed.includes(id));
      for (const id of [RP.id, CP.id]) assert.ok(listed.includes(id));
      const steps: [string, string, string, Tup][] = [];
      steps.push([bTok, N.id, 'POST', p404], [bTok, N.id, 'GET', p404]);
      steps.push([bTok, NC.id, 'POST', p404], [bTok, NC.id, 'GET', p404]);
      steps.push([bTok, RP.id, 'POST', f403], [bTok, RP.id, 'GET', [200, null, true, 1]]);
      steps.push([bTok, CP.id, 'POST', f403], [bTok, CP.id, 'GET', [200, null, true, 1]]);
      steps.push([bTok, EG.id, 'POST', [201, null, false, null]]);
      steps.push([bTok, EG.id, 'GET', [200, null, true, 2]]);
      steps.push([cTok, RP.id, 'POST', w404], [cTok, EG.id, 'GET', w404]);
      steps.push([bTok, randomUUID(), 'GET', p404], [bTok, randomUUID(), 'POST', p404]);
      const out: Tup[] = [];
      for (const [tok, id, m, e] of steps) {
        const r = await call(tok, m, upUrl(id), m === 'POST' ? { update: nxt } : undefined);
        if (e[0] === 403) assert.deepEqual(r.json(), FORBIDDEN);
        const j = r.json() as { error?: { code?: string } | string; updates?: unknown[] } | null;
        const code = typeof j?.error === 'string' ? j.error : (j?.error?.code ?? null);
        out.push([r.status, code, r.text.includes(seed), j?.updates?.length ?? null]);
      }
      return { out, exp: steps.map((s) => s[3]), n: N.id, rp: RP.id, eg: EG.id };
    };
    const runCheck = async (baseUrl: string, ws: string) => {
      const run = await matrix(baseUrl, ws);
      assert.deepEqual(run.out, run.exp);
      return run;
    };
    const first = await runCheck(base, wsA);
    await runCheck(defBase, wsA);
    await runCheck(memBase, wsB);
    const cSql = 'SELECT count(*)::int AS c FROM doc_updates WHERE page_id=$1';
    assert.deepEqual(await qAdmin(cSql, first.n), [{ c: 1 }]);
    assert.deepEqual(await qAdmin(cSql, first.rp), [{ c: 1 }]);
    assert.deepEqual(await qAdmin(cSql, first.eg), [{ c: 2 }]);
    const body = { update: Buffer.from('after-denial').toString('base64') };
    for (const pid of [first.n, first.rp]) {
      const nx = `/v1/workspaces/${wsA}/pages/${pid}/updates`;
      const r = (await st(api(mTok, 'POST', nx, body), 201)).json() as { seq: string };
      assert.equal(r.seq, '2');
    }
    await assert.rejects(du.append(uB, wsA, first.rp, Buffer.from('x')), isForb);
    await assert.rejects(du.append(uB, wsA, first.n, Buffer.from('x')), isP404);
    await assert.rejects(du.replay(uB, wsA, first.n, '0', 10), isP404);
    const rpAll = await du.replay(uB, wsA, first.rp, '0', 10);
    assert.deepEqual([rpAll.updates.length, rpAll.updates.at(-1)?.update], [2, body.update]);
    const db = Buffer.from('direct-grandchild-edit');
    await du.append(uB, wsA, first.eg, db);
    const egUp = await du.replay(uB, wsA, first.eg, '0', 10);
    assert.equal(egUp.updates.at(-1)?.update, db.toString('base64'));

    const wrapPool = {
      connect: () => appPool.connect(),
      query: (...a: unknown[]) => Reflect.apply(appPool.query, appPool, a),
    } as unknown as Pool;
    assert.ok(!(wrapPool instanceof Pool));
    const wrapStore = createPostgresWorkspacePageStore({ pool: wrapPool, adminPool });
    const wrapUp = createPostgresPageUpdatesStore({ pool: wrapPool });
    const wN = await mk(mTok, wsA, 'wN');
    const wC = await mk(mTok, wsA, 'wC', wN.id);
    const wE = await mk(mTok, wsA, 'wE', wC.id);
    const wR = await mk(mTok, wsA, 'wRead');
    await grant(wN.id, uB, 'none');
    await grant(wE.id, uB, 'edit');
    await grant(wR.id, uB, 'read');
    const wListed = (await wrapStore.listPages(uB, wsA)).map((p) => p.id);
    assert.ok(
      wListed.includes(wR.id) &&
        !wListed.includes(wN.id) &&
        !wListed.includes(wC.id) &&
        !wListed.includes(wE.id),
    );
    await assert.rejects(wrapStore.updatePage(uB, wR.id, { title: 'no' }), isForb);
    await assert.rejects(wrapStore.deletePage(uB, wR.id), isForb);
    await assert.rejects(wrapStore.deletePage(uB, wE.id), isForb);
    await assert.rejects(wrapStore.createPage(uB, wsA, { title: 'no', parentId: wR.id }), isForb);
    assert.equal(
      (await wrapStore.updatePage(uB, wE.id, { title: 'wrap-edit-ok' })).title,
      'wrap-edit-ok',
    );
    const wPal = wrapStore.pageAccessLevel;
    assert.ok(wPal);
    assert.equal(await wPal(uB, wsA, wE.id), 'edit');
    assert.equal(await wPal(uB, wsA, wN.id), 'none');
    assert.equal(await wPal(uB, wsA, wR.id), 'read');
    await assert.rejects(wPal(uC, wsA, wE.id), (e: unknown) => pgCode(e) === 'workspace_not_found');
    await assert.rejects(wPal(uB, wsA, randomUUID()), isP404);
    assert.equal(await defStore.pageAccessLevel?.(uB, wsA, wE.id), 'edit');
    await assert.rejects(wrapUp.append(uB, wsA, wR.id, Buffer.from('no')), isForb);
    assert.deepEqual((await wrapUp.replay(uB, wsA, wR.id, '0', 10)).updates, []);
    await assert.rejects(wrapUp.append(uB, wsA, wN.id, Buffer.from('no')), isP404);
    await assert.rejects(wrapUp.replay(uB, wsA, wN.id, '0', 10), isP404);
    const wb = Buffer.from('wrap-grandchild-append');
    await wrapUp.append(uB, wsA, wE.id, wb);
    assert.equal(
      (await wrapUp.replay(uB, wsA, wE.id, '0', 10)).updates.at(-1)?.update,
      wb.toString('base64'),
    );
    const wSrv = createApiServer({ store: wrapStore });
    await runCheck(await listenHttp(wSrv), wsA);
    await closeHttp(wSrv);
    const s2Sig = new EventEmitter();
    const s2Out = new Out();
    const s2Err = new Out();
    const s2Done = runServer({
      env: { ...env, API_HOST: '127.0.0.1', API_PORT: '0' },
      signals: s2Sig,
      stdout: s2Out,
      stderr: s2Err,
      store: defStore,
    });
    t.after(async () => {
      if (s2Sig.eventNames().length > 0) {
        s2Sig.emit('SIGTERM');
        await bounded(s2Done, 10_000);
      }
    });
    let s2Base = '';
    for (let i = 0; i < 200 && s2Base === ''; i++) {
      s2Base = /Listening on (http:\/\/[^\s]+)/.exec(s2Out.text)?.[1] ?? '';
      if (s2Base === '') await new Promise((r) => setTimeout(r, 10));
    }
    assert.notEqual(s2Base, '');
    await runCheck(s2Base, wsA);
    s2Sig.emit('SIGTERM');
    assert.equal(await bounded(s2Done, 10_000), 0);
    assert.equal(s2Err.text, '');
  });
  assert.deepEqual((await adminPool.query(tablesSql)).rows, tablesBefore);
  signals.emit('SIGTERM');
  assert.equal(await bounded(srvDone, 10_000), 0);
  assert.equal(errOut.text, '');
  await assert.rejects(fetch(`${base}/v1/health`));
});

test('page grant list and revoke over Postgres RLS', { timeout: 120_000 }, async () => {
  const baseApp = requireEnv('DATABASE_URL');
  const baseAdmin = requireEnv('DATABASE_ADMIN_URL');
  const testDb = `notnote_api_grants_lr_it_${randomBytes(6).toString('hex')}`;
  const maint = new Pool({ connectionString: baseAdmin, max: 1 });
  const appU = dbUrl(baseApp, testDb);
  const admU = dbUrl(baseAdmin, testDb);
  const adminPool = new Pool({ connectionString: admU, max: 4 });
  const appPool = new Pool({ connectionString: appU, max: 4 });
  const poolErrors: Error[] = [];
  for (const p of [maint, adminPool, appPool]) p.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  const stdout = new Out();
  const errOut = new Out();
  const env = {
    API_HOST: '127.0.0.1',
    API_PORT: '0',
    DATABASE_URL: appU,
    DATABASE_ADMIN_URL: admU,
  };
  try {
    await maint.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
    const applied = await applyMigrations(adminPool);
    assert.deepEqual(applied, [
      '0001',
      '0002',
      '0003',
      '0004',
      '0005',
      '0006',
      '0007',
      '0008',
      '0009',
      '0010',
    ]);
    const srvDone = runServer({ env, signals, stdout, stderr: errOut, stopLimitMs: 2_000 });
    try {
      let base = '';
      for (let i = 0; i < 200 && base === ''; i += 1) {
        base = /Listening on (http:\/\/[^\s]+)/.exec(stdout.text)?.[1] ?? '';
        if (base === '') await new Promise((r) => setTimeout(r, 25));
      }
      assert.notEqual(base, '', 'server must print Listening URL');
      const api = (tok: string, m: string, p: string, body?: unknown) => req(base, tok, m, p, body);
      const [uM, uA, uB, uC, uD, uX] = Array.from({ length: 6 }, () => randomUUID());
      assert.ok(uM && uA && uB && uC && uD && uX);
      const wsA = randomUUID();
      const wsB = randomUUID();
      const userSql = 'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1,$2,$3)';
      for (const u of [uM, uA, uB, uC, uD, uX])
        await adminPool.query(userSql, [u, `stub:${u}`, 'U']);
      const wsSql = 'INSERT INTO workspaces (id, name, slug) VALUES ($1,$2,$3)';
      for (const w of [wsA, wsB]) await adminPool.query(wsSql, [w, 'W', w]);
      const memSql = 'INSERT INTO memberships (workspace_id, user_id) VALUES ($1,$2)';
      for (const u of [uM, uA, uB, uC, uD]) await adminPool.query(memSql, [wsA, u]);
      await adminPool.query(memSql, [wsB, uX]);

      const mTok = `Bearer stub:${uM}`;
      const cTok = `Bearer stub:${uC}`;
      const dTok = `Bearer stub:${uD}`;
      const xTok = `Bearer stub:${uX}`;
      const pageRes = await st(api(mTok, 'POST', pagesUrl(wsA), { title: 'grants-lr' }), 201);
      const pageId = (pageRes.json() as PageShape).id;
      const grantsUrl = `/v1/workspaces/${wsA}/pages/${pageId}/grants`;
      const itemUrl = (uid: string) => `${grantsUrl}/${uid}`;
      const putLevel = (tok: string, uid: string, level: string) =>
        api(tok, 'PUT', putUrl(wsA, pageId, uid), { level });
      const errCode = (r: Res) => {
        const j = r.json() as { error?: { code?: string } | string } | null;
        return typeof j?.error === 'string' ? j.error : (j?.error?.code ?? null);
      };
      const countSql =
        'SELECT count(*)::int AS c FROM grants WHERE workspace_id=$1 AND page_id=$2 AND user_id=$3';
      const grantCount = async (uid: string) =>
        Number(
          (await adminPool.query<{ c: number }>(countSql, [wsA, pageId, uid])).rows[0]?.c ?? -1,
        );
      const listGrants = async () => {
        const r = await st(api(mTok, 'GET', grantsUrl), 200);
        const body = r.json() as {
          grants: { pageId: string; userId: string; level: string }[];
          groupGrants: { pageId: string; groupId: string; level: string }[];
        };
        assert.deepEqual(Object.keys(body), ['grants', 'groupGrants']);
        for (const item of body.grants) {
          assert.deepEqual(Object.keys(item).sort(), ['level', 'pageId', 'userId']);
          assert.equal(item.pageId, pageId);
          assert.equal(item.userId, item.userId.toLowerCase());
        }
        for (const item of body.groupGrants) {
          assert.deepEqual(Object.keys(item).sort(), ['groupId', 'level', 'pageId']);
          assert.equal(item.pageId, pageId);
          assert.equal(item.groupId, item.groupId.toLowerCase());
        }
        const ids = body.grants.map((g) => g.userId);
        assert.deepEqual(ids, [...ids].sort());
        return body.grants;
      };
      const groupId = randomUUID();
      await withWorkspaceTransaction(appPool, wsA, async (client) => {
        await client.query('INSERT INTO groups (workspace_id, id, name) VALUES ($1,$2,$3)', [
          wsA,
          groupId,
          'g1',
        ]);
        await client.query(
          'INSERT INTO grants (workspace_id, page_id, group_id, level) VALUES ($1,$2,$3,$4)',
          [wsA, pageId, groupId, 'manage'],
        );
      });

      await st(putLevel(mTok, uA, 'read'), 200);
      await st(putLevel(mTok, uB, 'edit'), 200);
      await st(putLevel(mTok, uC, 'read'), 200);
      const initial = await listGrants();
      assert.ok(initial.some((g) => g.userId === uA && g.level === 'read'));
      assert.ok(initial.some((g) => g.userId === uB && g.level === 'edit'));
      assert.ok(initial.some((g) => g.userId === uC && g.level === 'read'));
      assert.ok(!initial.some((g) => g.userId === groupId));

      const putC = await putLevel(cTok, uD, 'edit');
      const putStatus = putC.status;
      assert.equal(putStatus, 403);
      assert.equal(errCode(putC), 'forbidden');
      const getC = await api(cTok, 'GET', grantsUrl);
      assert.equal(getC.status, putStatus);
      assert.equal(errCode(getC), errCode(putC));
      for (const target of [uA, uB]) {
        const delC = await api(cTok, 'DELETE', itemUrl(target));
        assert.equal(delC.status, putStatus);
        assert.equal(errCode(delC), errCode(putC));
        assert.equal(await grantCount(target), 1);
      }

      const crossPut = await api(xTok, 'PUT', itemUrl(uA), { level: 'edit' });
      const crossGet = await api(xTok, 'GET', grantsUrl);
      const crossDel = await api(xTok, 'DELETE', itemUrl(uA));
      assert.equal(crossGet.status, crossPut.status);
      assert.equal(errCode(crossGet), errCode(crossPut));
      assert.equal(crossDel.status, crossPut.status);
      assert.equal(errCode(crossDel), errCode(crossPut));
      assert.equal(await grantCount(uA), 1);
      assert.deepEqual(await listGrants(), initial);

      const delA = await st(api(mTok, 'DELETE', itemUrl(uA)), 204);
      assert.equal(delA.text, '');
      assert.equal(await grantCount(uA), 0);
      assert.equal(await grantCount(uB), 1);
      const delAAgain = await st(api(mTok, 'DELETE', itemUrl(uA)), 204);
      assert.equal(delAAgain.text, '');
      assert.equal(await grantCount(uA), 0);
      await st(api(mTok, 'DELETE', itemUrl(randomUUID())), 204);
      const afterA = await listGrants();
      assert.ok(!afterA.some((g) => g.userId === uA));
      assert.ok(afterA.some((g) => g.userId === uB && g.level === 'edit'));

      await st(putLevel(mTok, uD, 'none'), 200);
      assert.equal(await grantCount(uD), 1);
      assert.ok((await listGrants()).some((g) => g.userId === uD && g.level === 'none'));
      const hiddenIds = (await st(api(dTok, 'GET', pagesUrl(wsA)), 200)).json() as PageShape[];
      assert.ok(!hiddenIds.some((p) => p.id === pageId));
      await st(api(mTok, 'DELETE', itemUrl(uD)), 204);
      assert.equal(await grantCount(uD), 0);
      assert.ok(!(await listGrants()).some((g) => g.userId === uD));
      const visibleIds = (await st(api(dTok, 'GET', pagesUrl(wsA)), 200)).json() as PageShape[];
      assert.ok(visibleIds.some((p) => p.id === pageId));
      assert.equal(errOut.text, '');
      assert.deepEqual(poolErrors, []);
    } finally {
      if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
      assert.equal(await bounded(srvDone, 10_000), 0);
    }
  } finally {
    try {
      await appPool.end();
      await adminPool.end();
    } finally {
      try {
        await maint.query(`DROP DATABASE IF EXISTS "${testDb}" WITH (FORCE)`);
        const lc = await maint.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM pg_database WHERE datname = $1',
          [testDb],
        );
        assert.equal(Number(lc.rows[0]?.n ?? -1), 0);
      } finally {
        await maint.end();
      }
    }
  }
});

test('database user grants over Postgres RLS', { timeout: 120_000 }, async () => {
  const baseApp = requireEnv('DATABASE_URL');
  const baseAdmin = requireEnv('DATABASE_ADMIN_URL');
  const testDb = `notnote_api_db_grants_it_${randomBytes(6).toString('hex')}`;
  const maint = new Pool({ connectionString: baseAdmin, max: 1 });
  const appU = dbUrl(baseApp, testDb);
  const admU = dbUrl(baseAdmin, testDb);
  const adminPool = new Pool({ connectionString: admU, max: 4 });
  const appPool = new Pool({ connectionString: appU, max: 4 });
  const poolErrors: Error[] = [];
  for (const p of [maint, adminPool, appPool]) p.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  const stdout = new Out();
  const errOut = new Out();
  const env = {
    API_HOST: '127.0.0.1',
    API_PORT: '0',
    DATABASE_URL: appU,
    DATABASE_ADMIN_URL: admU,
  };
  let srvDone: Promise<number> | undefined;
  try {
    await maint.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
    const applied = await applyMigrations(adminPool);
    assert.deepEqual(applied, [
      '0001',
      '0002',
      '0003',
      '0004',
      '0005',
      '0006',
      '0007',
      '0008',
      '0009',
      '0010',
    ]);
    srvDone = runServer({ env, signals, stdout, stderr: errOut, stopLimitMs: 2_000 });

    let base = '';
    for (let i = 0; i < 200 && base === ''; i += 1) {
      base = /Listening on (http:\/\/[^\s]+)/.exec(stdout.text)?.[1] ?? '';
      if (base === '') await new Promise((r) => setTimeout(r, 25));
    }
    assert.notEqual(base, '', 'server must print Listening URL');

    const roleSql =
      'SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user';
    assert.deepEqual((await appPool.query(roleSql)).rows[0], {
      current_user: 'notnote_app',
      rolsuper: false,
      rolbypassrls: false,
    });

    const [uA, uB, uC, uE] = Array.from({ length: 4 }, () => randomUUID());
    const uD = randomUUID();
    const ws1 = randomUUID();
    const ws2 = randomUUID();
    const userSql = 'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1,$2,$3)';
    for (const u of [uA, uB, uC, uE]) {
      await adminPool.query(userSql, [u, `stub:dbgrants-${u}`, 'Grant IT user']);
    }
    const wsSql = 'INSERT INTO workspaces (id, name, slug) VALUES ($1,$2,$3)';
    await adminPool.query(wsSql, [ws1, 'Grant WS1', `grant-ws1-${ws1.slice(0, 8)}`]);
    await adminPool.query(wsSql, [ws2, 'Grant WS2', `grant-ws2-${ws2.slice(0, 8)}`]);
    const memSql = 'INSERT INTO memberships (workspace_id, user_id) VALUES ($1,$2)';
    for (const u of [uA, uB, uC]) await adminPool.query(memSql, [ws1, u]);
    await adminPool.query(memSql, [ws2, uA]);

    const aTok = `Bearer stub:${uA}`;
    const eTok = `Bearer stub:${uE}`;
    const api = (tok: string, m: string, p: string, body?: unknown) => req(base, tok, m, p, body);
    const createDb = async (ws: string, title: string): Promise<string> => {
      const r = await st(
        api(aTok, 'POST', `/v1/workspaces/${ws}/databases`, {
          title,
          properties: [{ name: 'Name', type: 'title' }],
        }),
        201,
      );
      const id = (r.json() as { id: string }).id.toLowerCase();
      assert.ok(id.length === 36);
      return id;
    };
    const db1 = await createDb(ws1, 'Grants DB 1');
    const db2 = await createDb(ws2, 'Grants DB 2');
    const collUrl = (ws: string, db: string) => `/v1/workspaces/${ws}/databases/${db}/grants`;
    const itemUrl = (ws: string, db: string, uid: string) => `${collUrl(ws, db)}/${uid}`;
    const putGrant = (tok: string, ws: string, db: string, uid: string, level: string) =>
      api(tok, 'PUT', itemUrl(ws, db, uid), { level });
    const errCode = (r: Res) => {
      const j = r.json() as { error?: { code?: string } | string } | null;
      return typeof j?.error === 'string' ? j.error : (j?.error?.code ?? null);
    };
    type GrantDto = { databaseId: string; userId: string; level: string };
    const sortByUser = (list: GrantDto[]) =>
      [...list].sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
    const listGrants = async (ws: string, db: string) => {
      const r = await st(api(aTok, 'GET', collUrl(ws, db)), 200);
      const body = r.json() as { grants: GrantDto[]; groupGrants: unknown[] };
      assert.deepEqual(Object.keys(body), ['grants', 'groupGrants']);
      assert.ok(Array.isArray(body.groupGrants));
      for (const item of body.grants) {
        assert.deepEqual(Object.keys(item).sort(), ['databaseId', 'level', 'userId']);
        assert.equal(item.databaseId, db);
        assert.equal(item.userId, item.userId.toLowerCase());
      }
      const users = body.grants.map((g) => g.userId);
      assert.deepEqual(users, [...users].sort());
      return body.grants;
    };
    const countSql = 'SELECT count(*)::int AS c FROM grants WHERE database_id=$1 AND user_id=$2';
    const grantCount = async (db: string, uid: string) =>
      Number((await adminPool.query<{ c: number }>(countSql, [db, uid])).rows[0]?.c ?? -1);
    const shapeSql =
      'SELECT id, level, (page_id IS NULL) AS page_null, (group_id IS NULL) AS group_null FROM grants WHERE database_id=$1 AND user_id=$2';
    const sqlRows = async () =>
      (
        await adminPool.query<GrantDto>(
          'SELECT database_id, user_id, level FROM grants WHERE database_id=$1 ORDER BY user_id ASC',
          [db1],
        )
      ).rows;
    const rlsCount = (ws: string, db: string) =>
      withWorkspaceTransaction(appPool, ws, (c) =>
        c
          .query<{ c: number }>('SELECT count(*)::int AS c FROM grants WHERE database_id=$1', [db])
          .then((r) => Number(r.rows[0]?.c ?? -1)),
      );

    assert.deepEqual(await listGrants(ws1, db1), []);
    assert.equal(await rlsCount(ws1, db1), 0);

    const noneRes = await st(putGrant(aTok, ws1, db1, uB, 'none'), 200);
    assert.deepEqual(noneRes.json(), { databaseId: db1, userId: uB, level: 'none' });
    assert.equal(await grantCount(db1, uB), 1);
    const noneShape = (await adminPool.query(shapeSql, [db1, uB])).rows[0];
    assert.equal(noneShape?.page_null, true);
    assert.equal(noneShape?.group_null, true);
    assert.equal(noneShape?.level, 'none');

    const readRes = await st(putGrant(aTok, ws1, db1, uB, 'read'), 200);
    assert.deepEqual(readRes.json(), { databaseId: db1, userId: uB, level: 'read' });
    assert.equal(await grantCount(db1, uB), 1);
    const readShape = (await adminPool.query(shapeSql, [db1, uB])).rows[0];
    assert.equal(readShape?.id, noneShape?.id);
    assert.equal(readShape?.page_null, true);
    assert.equal(readShape?.group_null, true);

    const cRes = await st(putGrant(aTok, ws1, db1, uC, 'manage'), 200);
    assert.deepEqual(cRes.json(), { databaseId: db1, userId: uC, level: 'manage' });
    const initial = await listGrants(ws1, db1);
    assert.deepEqual(
      initial,
      sortByUser([
        { databaseId: db1, userId: uB, level: 'read' },
        { databaseId: db1, userId: uC, level: 'manage' },
      ]),
    );
    assert.equal(await rlsCount(ws1, db1), 2);
    assert.equal(await rlsCount(ws2, db1), 0);

    const dPut = await putGrant(aTok, ws1, db1, uD, 'read');
    assert.equal(dPut.status, 400, dPut.text);
    assert.equal(errCode(dPut), 'invalid_body');
    assert.equal(await grantCount(db1, uD), 0);
    assert.deepEqual(await listGrants(ws1, db1), initial);

    const nonMemberGet = await api(eTok, 'GET', collUrl(ws1, db1));
    assert.equal(nonMemberGet.status, 404, nonMemberGet.text);
    assert.equal(errCode(nonMemberGet), 'workspace_not_found');
    const nonMemberPut = await putGrant(eTok, ws1, db1, uB, 'edit');
    assert.equal(nonMemberPut.status, 404, nonMemberPut.text);
    assert.equal(errCode(nonMemberPut), 'workspace_not_found');
    const beforeBad = await sqlRows();
    for (const level of ['admin', 'owner']) {
      const r = await putGrant(aTok, ws1, db1, uB, level);
      assert.equal(r.status, 400, r.text);
      assert.equal(errCode(r), 'invalid_body');
    }
    const crossPut = await putGrant(aTok, ws1, db2, uB, 'edit');
    assert.equal(crossPut.status, 404, crossPut.text);
    assert.equal(errCode(crossPut), 'database_not_found');
    const crossGet = await api(aTok, 'GET', collUrl(ws2, db1));
    assert.equal(crossGet.status, 404, crossGet.text);
    assert.equal(errCode(crossGet), 'database_not_found');
    assert.deepEqual(await sqlRows(), beforeBad);
    assert.deepEqual(await listGrants(ws1, db1), initial);

    const [conc1, conc2] = await Promise.all([
      putGrant(aTok, ws1, db1, uB, 'read'),
      putGrant(aTok, ws1, db1, uB, 'comment'),
    ]);
    assert.equal(conc1.status, 200, conc1.text);
    assert.equal(conc2.status, 200, conc2.text);
    assert.equal(await grantCount(db1, uB), 1);
    const finalB = (
      await adminPool.query<{ level: string }>(
        'SELECT level FROM grants WHERE database_id=$1 AND user_id=$2',
        [db1, uB],
      )
    ).rows[0]?.level;
    assert.ok(finalB === 'read' || finalB === 'comment');
    const afterConc = await listGrants(ws1, db1);
    assert.equal(afterConc.length, 2);
    assert.equal(afterConc.find((g) => g.userId === uB)?.level, finalB);
    assert.equal(await rlsCount(ws1, db1), 2);
    assert.equal(errOut.text, '');
    assert.deepEqual(poolErrors, []);
  } finally {
    try {
      if (srvDone !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        assert.equal(await bounded(srvDone, 10_000), 0);
      }
    } finally {
      try {
        await Promise.all([appPool.end(), adminPool.end()]);
      } finally {
        try {
          await maint.query(`DROP DATABASE IF EXISTS "${testDb}" WITH (FORCE)`);
          const lc = await maint.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM pg_database WHERE datname = $1',
            [testDb],
          );
          assert.equal(Number(lc.rows[0]?.n ?? -1), 0);
        } finally {
          await maint.end();
        }
      }
    }
  }
});

test('database grant revoke over Postgres RLS', { timeout: 120_000 }, async () => {
  const baseApp = requireEnv('DATABASE_URL');
  const baseAdmin = requireEnv('DATABASE_ADMIN_URL');
  const testDb = `notnote_api_db_revoke_it_${randomBytes(6).toString('hex')}`;
  const maint = new Pool({ connectionString: baseAdmin, max: 1 });
  const appU = dbUrl(baseApp, testDb);
  const admU = dbUrl(baseAdmin, testDb);
  const adminPool = new Pool({ connectionString: admU, max: 4 });
  const appPool = new Pool({ connectionString: appU, max: 4 });
  const poolErrors: Error[] = [];
  for (const p of [maint, adminPool, appPool]) p.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  const stdout = new Out();
  const errOut = new Out();
  const env = {
    API_HOST: '127.0.0.1',
    API_PORT: '0',
    DATABASE_URL: appU,
    DATABASE_ADMIN_URL: admU,
  };
  let srvDone: Promise<number> | undefined;
  try {
    await maint.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
    assert.deepEqual(await applyMigrations(adminPool), [
      '0001',
      '0002',
      '0003',
      '0004',
      '0005',
      '0006',
      '0007',
      '0008',
      '0009',
      '0010',
    ]);
    srvDone = runServer({ env, signals, stdout, stderr: errOut, stopLimitMs: 2_000 });
    let base = '';
    for (let i = 0; i < 200 && base === ''; i += 1) {
      base = /Listening on (http:\/\/[^\s]+)/.exec(stdout.text)?.[1] ?? '';
      if (base === '') await new Promise((r) => setTimeout(r, 25));
    }
    assert.notEqual(base, '', 'server must print Listening URL');

    const [uA, uB, uC, uE] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const [ws1, ws2] = [randomUUID(), randomUUID()];
    for (const u of [uA, uB, uC, uE])
      await adminPool.query(
        'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1,$2,$3)',
        [u, `stub:${u}`, 'Revoke IT user'],
      );
    for (const w of [ws1, ws2])
      await adminPool.query('INSERT INTO workspaces (id, name, slug) VALUES ($1,$2,$3)', [
        w,
        'Revoke WS',
        w,
      ]);
    for (const [w, u] of [
      [ws1, uA],
      [ws1, uB],
      [ws1, uC],
      [ws2, uA],
      [ws2, uB],
    ])
      await adminPool.query('INSERT INTO memberships (workspace_id, user_id) VALUES ($1,$2)', [
        w,
        u,
      ]);

    const aTok = `Bearer stub:${uA}`;
    const eTok = `Bearer stub:${uE}`;
    const api = (tok: string, m: string, p: string, body?: unknown) => req(base, tok, m, p, body);
    const createDb = async (ws: string, title: string) => {
      const body = { title, properties: [{ name: 'Name', type: 'title' }] };
      const r = await st(api(aTok, 'POST', `/v1/workspaces/${ws}/databases`, body), 201);
      return (r.json() as { id: string }).id;
    };
    const db1 = await createDb(ws1, 'Revoke DB 1');
    const db2 = await createDb(ws1, 'Revoke DB 2');
    const dbOther = await createDb(ws2, 'Revoke DB other workspace');
    const itemUrl = (ws: string, db: string, u: string) =>
      `/v1/workspaces/${ws}/databases/${db}/grants/${u}`;
    const page = (
      await st(api(aTok, 'POST', pagesUrl(ws1), { title: 'revoke-page' }), 201)
    ).json() as PageShape;
    await st(api(aTok, 'PUT', putUrl(ws1, page.id, uB), { level: 'comment' }), 200);
    for (const [ws, db, u, level] of [
      [ws1, db1, uB, 'read'],
      [ws1, db1, uC, 'edit'],
      [ws1, db2, uB, 'manage'],
      [ws2, dbOther, uB, 'edit'],
    ] as const)
      await st(api(aTok, 'PUT', itemUrl(ws, db, u), { level }), 200);
    const groupId = randomUUID();
    await withWorkspaceTransaction(appPool, ws1, async (client) => {
      await client.query('INSERT INTO groups (workspace_id, id, name) VALUES ($1,$2,$3)', [
        ws1,
        groupId,
        'revoke-group',
      ]);
      await client.query(
        'INSERT INTO grants (workspace_id, database_id, group_id, level) VALUES ($1,$2,$3,$4)',
        [ws1, db1, groupId, 'manage'],
      );
    });

    type GrantRow = { id: string; database_id: string | null; user_id: string | null };
    const allGrants = async () =>
      (await adminPool.query<GrantRow>('SELECT * FROM grants ORDER BY id')).rows;
    const without = (rows: GrantRow[], db: string, u: string) =>
      rows.filter((r) => !(r.database_id === db && r.user_id === u));
    const errCode = (r: Res) => (r.json() as { error?: { code?: string } } | null)?.error?.code;
    const before = await allGrants();
    assert.equal(before.length, 6);

    const outsider = await st(api(eTok, 'DELETE', itemUrl(ws1, db1, uB)), 404);
    assert.equal(errCode(outsider), 'workspace_not_found');
    for (const [ws, db] of [
      [ws1, dbOther],
      [ws2, db1],
      [ws1, randomUUID()],
    ] as const) {
      const r = await st(api(aTok, 'DELETE', itemUrl(ws, db, uB)), 404);
      assert.equal(errCode(r), 'database_not_found');
    }
    assert.deepEqual(await allGrants(), before);

    const afterB = without(before, db1, uB);
    assert.equal(afterB.length, before.length - 1);
    for (let i = 0; i < 2; i += 1) {
      const r = await st(api(aTok, 'DELETE', itemUrl(ws1, db1, uB)), 204);
      assert.equal(r.text, '');
      assert.deepEqual(await allGrants(), afterB);
    }
    const listed = await st(api(aTok, 'GET', `/v1/workspaces/${ws1}/databases/${db1}/grants`), 200);
    assert.deepEqual(listed.json(), {
      grants: [{ databaseId: db1, userId: uC, level: 'edit' }],
      groupGrants: [{ databaseId: db1, groupId, level: 'manage' }],
    });

    await adminPool.query('DELETE FROM memberships WHERE workspace_id=$1 AND user_id=$2', [
      ws1,
      uC,
    ]);
    assert.deepEqual(await allGrants(), afterB);
    await st(api(aTok, 'DELETE', itemUrl(ws1, db1, uC)), 204);
    assert.deepEqual(await allGrants(), without(afterB, db1, uC));
    assert.equal(errOut.text, '');
    assert.deepEqual(poolErrors, []);
  } finally {
    try {
      if (srvDone !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        assert.equal(await bounded(srvDone, 10_000), 0);
      }
    } finally {
      try {
        await Promise.all([appPool.end(), adminPool.end()]);
      } finally {
        try {
          await maint.query(`DROP DATABASE IF EXISTS "${testDb}" WITH (FORCE)`);
          const lc = await maint.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM pg_database WHERE datname = $1',
            [testDb],
          );
          assert.equal(Number(lc.rows[0]?.n ?? -1), 0);
        } finally {
          await maint.end();
        }
      }
    }
  }
});

test('page access rules over Postgres RLS', { timeout: 180_000 }, async (t) => {
  const baseAdmin = requireEnv('DATABASE_ADMIN_URL');
  const testDb = `notnote_api_rules_it_${randomBytes(6).toString('hex')}`;
  const appU = dbUrl(requireEnv('DATABASE_URL'), testDb);
  const admU = dbUrl(baseAdmin, testDb);
  const maint = new Pool({ connectionString: baseAdmin, max: 1 });
  const adminPool = new Pool({ connectionString: admU, max: 4 });
  const poolErrors: Error[] = [];
  for (const p of [maint, adminPool]) p.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  const stdout = new Out();
  const errOut = new Out();
  let srvDone: Promise<number> | undefined;
  try {
    await maint.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
    await applyMigrations(adminPool);
    const env = { API_PORT: '0', DATABASE_URL: appU, DATABASE_ADMIN_URL: admU };
    srvDone = runServer({ env, signals, stdout, stderr: errOut, stopLimitMs: 2_000 });
    let base = '';
    for (let i = 0; i < 200 && base === ''; i += 1) {
      base = /Listening on (http:\/\/[^\s]+)/.exec(stdout.text)?.[1] ?? '';
      if (base === '') await new Promise((r) => setTimeout(r, 25));
    }
    assert.notEqual(base, '', 'server must print Listening URL');
    const [uA, uB, ws] = [randomUUID(), randomUUID(), randomUUID()];
    await adminPool.query('INSERT INTO workspaces (id, name, slug) VALUES ($1,$2,$3)', [
      ws,
      'W',
      ws,
    ]);
    for (const u of [uA, uB]) {
      const userSql = 'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1,$2,$3)';
      await adminPool.query(userSql, [u, `stub:${u}`, 'U']);
      await adminPool.query('INSERT INTO memberships (workspace_id, user_id) VALUES ($1,$2)', [
        ws,
        u,
      ]);
    }
    const call = (user: string, method: string, path: string, body?: unknown) =>
      req(base, `Bearer stub:${user}`, method, path, body);
    const codeOf = (r: Res) => {
      const error = (r.json() as { error?: { code?: string } | string } | null)?.error;
      return typeof error === 'string' ? error : error?.code;
    };
    const mk = async (title: string, parentId: string | null = null) =>
      ((await st(call(uA, 'POST', pagesUrl(ws), { title, parentId }), 201)).json() as PageShape).id;
    const put = (user: string, page: string, target: string, level: AccessLevel) =>
      call(user, 'PUT', putUrl(ws, page, target), { level });
    const revoke = (user: string, page: string, target: string) =>
      call(user, 'DELETE', putUrl(ws, page, target));
    const levelsOf = async (page: string) =>
      (
        await adminPool.query<{ user_id: string; level: string }>(
          'SELECT user_id, level FROM grants WHERE page_id = $1 ORDER BY level',
          [page],
        )
      ).rows.map((r) => [r.user_id, r.level]);
    /** Runs `before`, starts the requests, lets them wait, then runs `after` and commits first. */
    const during = async (
      before: readonly (readonly [string, readonly unknown[]])[],
      requests: () => Promise<Res>[],
      after: readonly (readonly [string, readonly unknown[]])[] = [],
    ) => {
      const holder = await adminPool.connect();
      try {
        await holder.query('BEGIN');
        for (const [sql, params] of before) await holder.query(sql, [...params]);
        const running = requests();
        const waiting =
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'";
        let blocked = 0;
        for (let i = 0; i < 200 && blocked !== running.length; i += 1) {
          await new Promise((r) => setTimeout(r, 25));
          blocked = Number((await maint.query<{ n: number }>(waiting, [testDb])).rows[0]?.n);
        }
        assert.equal(blocked, running.length, 'every request must wait for the lock');
        for (const [sql, params] of after) await holder.query(sql, [...params]);
        await holder.query('COMMIT');
        return await Promise.all(running);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    };

    await t.test('a revocation that commits first wins over a waiting grant change', async () => {
      for (const send of [
        (page: string) => put(uB, page, uB, 'manage'),
        (page: string) => revoke(uB, page, uB),
      ]) {
        const page = await mk('revoked');
        await st(put(uA, page, uB, 'manage'), 200);
        const [late] = await during(
          [
            ['SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [ws]],
            ["UPDATE grants SET level = 'none' WHERE page_id = $1 AND user_id = $2", [page, uB]],
          ],
          () => [send(page)],
        );
        assert.ok(late);
        assert.deepEqual([late.status, late.json()], [403, FORBIDDEN]);
        assert.deepEqual(await levelsOf(page), [[uB, 'none']]);
      }
    });

    await t.test('lists, search and breadcrumbs never show a page deleted meanwhile', async () => {
      for (const read of [
        () => call(uB, 'GET', pagesUrl(ws)),
        () => call(uB, 'GET', `/v1/workspaces/${ws}/search?q=payroll`),
      ]) {
        const secret = await mk('Payroll secret');
        await st(put(uA, secret, uB, 'none'), 200);
        const [listed] = await during(
          [['LOCK TABLE grants IN ACCESS EXCLUSIVE MODE', []]],
          () => [read()],
          // The grant that hides the page goes with it.
          [['DELETE FROM pages WHERE id = $1', [secret]]],
        );
        assert.equal(listed?.status, 200);
        assert.ok(!listed.text.includes('Payroll') && !listed.text.includes(secret), listed.text);
      }
      const secret = await mk('Payroll parent');
      await st(put(uA, secret, uB, 'none'), 200);
      const [crumbs] = await during(
        [['LOCK TABLE grants IN ACCESS EXCLUSIVE MODE', []]],
        () => [call(uB, 'GET', `/v1/workspaces/${ws}/pages/${secret}/breadcrumbs`)],
        [['DELETE FROM pages WHERE id = $1', [secret]]],
      );
      assert.ok(crumbs);
      assert.deepEqual([crumbs.status, codeOf(crumbs)], [404, 'page_not_found']);
      const child = await mk('Leaf', await mk('Middle', await mk('Top')));
      const path = `/v1/workspaces/${ws}/pages/${child}/breadcrumbs`;
      const { ancestors } = (await st(call(uB, 'GET', path), 200)).json() as {
        ancestors: PageShape[];
      };
      assert.deepEqual(
        ancestors.map((a) => a.title),
        ['Top', 'Middle'],
      );
    });

    await t.test('a manager cannot give up manage on the same page or database', async () => {
      const top = await mk('restricted');
      const child = await mk('managed', top);
      await st(put(uA, child, uA, 'manage'), 200);
      await st(put(uB, top, uA, 'read'), 200);
      const before = await levelsOf(child);
      for (const attempt of [
        ...(['none', 'read', 'comment', 'edit'] as const).map((l) => () => put(uA, child, uA, l)),
        () => revoke(uA, child, uA),
      ]) {
        const refused = await st(attempt(), 409);
        assert.equal(codeOf(refused), 'manager_required');
        assert.deepEqual(await levelsOf(child), before);
      }
      await st(put(uB, child, uA, 'edit'), 200);
      await forbid(put(uA, child, uA, 'manage'));

      const free = await mk('free');
      await st(put(uA, free, uA, 'manage'), 200);
      await st(revoke(uA, free, uA), 204);

      const body = { title: 'D', properties: [{ name: 'Name', type: 'title' }] };
      const made = await st(call(uA, 'POST', `/v1/workspaces/${ws}/databases`, body), 201);
      const { id } = made.json() as { id: string };
      const own = `/v1/workspaces/${ws}/databases/${id}/grants/${uA}`;
      const refused = await st(call(uA, 'PUT', own, { level: 'none' }), 409);
      assert.equal(codeOf(refused), 'manager_required');
      const list = await st(call(uA, 'GET', `/v1/workspaces/${ws}/databases/${id}/grants`), 200);
      assert.deepEqual(list.json(), { grants: [], groupGrants: [] });
      await st(call(uB, 'PUT', own, { level: 'read' }), 200);
      await forbid(call(uA, 'PUT', own, { level: 'manage' }));
    });

    await t.test('a rename does not return the ID of a hidden parent', async () => {
      const top = await mk('hidden top');
      const middle = await mk('hidden middle', top);
      const child = await mk('shared child', middle);
      await st(put(uA, top, uB, 'none'), 200);
      await st(put(uA, child, uB, 'edit'), 200);
      const renamed = await st(call(uB, 'PATCH', pgUrl(child), { title: 'new' }), 200);
      assert.deepEqual(renamed.json(), {
        id: child,
        title: 'new',
        parentId: null,
        kind: 'page',
        icon: null,
        cover: null,
      });
      const seen = await st(call(uA, 'PATCH', pgUrl(child), { title: 'new' }), 200);
      assert.equal((seen.json() as PageShape).parentId, middle);
    });

    await t.test('new titles and workspace names are limited, stored titles are not', async () => {
      const long = 'x'.repeat(5_000);
      const page = await mk('short');
      const folder = await mk('folder');
      await adminPool.query('UPDATE pages SET title = $2 WHERE id = $1', [page, long]);
      const titles = (await st(call(uA, 'GET', pagesUrl(ws)), 200)).json() as PageShape[];
      assert.equal(titles.find((p) => p.id === page)?.title, long);
      const moved = await st(call(uA, 'PATCH', pgUrl(page), { parentId: folder }), 200);
      assert.equal((moved.json() as PageShape).title, long);
      for (const [method, path] of [
        ['PATCH', pgUrl(page)],
        ['POST', pagesUrl(ws)],
      ] as const) {
        const tooLong = await st(call(uA, method, path, { title: 'x'.repeat(501) }), 400);
        assert.equal(codeOf(tooLong), 'invalid_body');
      }
      await st(call(uA, 'DELETE', pgUrl(page)), 204);
      for (const [name, slug, status] of [
        [200, 100, 201],
        [201, 100, 400],
        [200, 101, 400],
      ] as const) {
        const body = { name: 'n'.repeat(name), slug: randomUUID().padEnd(slug, 's') };
        await st(call(uA, 'POST', '/v1/workspaces', body), status);
      }
    });
    assert.equal(errOut.text, '');
    assert.deepEqual(poolErrors, []);
  } finally {
    if (srvDone !== undefined) {
      signals.emit('SIGTERM');
      assert.equal(await bounded(srvDone, 10_000), 0);
    }
    await adminPool.end();
    await maint.query(`DROP DATABASE IF EXISTS "${testDb}" WITH (FORCE)`);
    await maint.end();
  }
});

test('workspace groups and group grants over Postgres', { timeout: 180_000 }, async () => {
  const baseApp = requireEnv('DATABASE_URL');
  const baseAdmin = requireEnv('DATABASE_ADMIN_URL');
  const testDb = `notnote_api_groups_it_${randomBytes(6).toString('hex')}`;
  const maint = new Pool({ connectionString: baseAdmin, max: 1 });
  const appU = dbUrl(baseApp, testDb);
  const admU = dbUrl(baseAdmin, testDb);
  const adminPool = new Pool({ connectionString: admU, max: 4 });
  const appPool = new Pool({ connectionString: appU, max: 6 });
  const poolErrors: Error[] = [];
  for (const p of [maint, adminPool, appPool]) p.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  const stdout = new Out();
  const errOut = new Out();
  const env = {
    API_HOST: '127.0.0.1',
    API_PORT: '0',
    DATABASE_URL: appU,
    DATABASE_ADMIN_URL: admU,
  };
  let srvDone: Promise<number> | undefined;
  try {
    await maint.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
    const applied = await applyMigrations(adminPool);
    assert.deepEqual(applied, [
      '0001',
      '0002',
      '0003',
      '0004',
      '0005',
      '0006',
      '0007',
      '0008',
      '0009',
      '0010',
    ]);
    srvDone = runServer({ env, signals, stdout, stderr: errOut, stopLimitMs: 2_000 });
    let base = '';
    for (let i = 0; i < 200 && base === ''; i += 1) {
      base = /Listening on (http:\/\/[^\s]+)/.exec(stdout.text)?.[1] ?? '';
      if (base === '') await new Promise((r) => setTimeout(r, 25));
    }
    assert.notEqual(base, '', 'server must print Listening URL');

    const [uA, uB, uD, uX] = Array.from({ length: 4 }, () => randomUUID());
    assert.ok(uA && uB && uD && uX);
    const ws = randomUUID();
    const otherWs = randomUUID();
    const userSql = 'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1,$2,$3)';
    await adminPool.query(userSql, [uA, `stub:${uA}`, 'Admin']);
    await adminPool.query(userSql, [uB, `stub:${uB}`, 'Member B']);
    await adminPool.query(userSql, [uD, `stub:${uD}`, 'Member D']);
    await adminPool.query(userSql, [uX, `stub:${uX}`, 'Outsider']);
    const wsSql = 'INSERT INTO workspaces (id, name, slug) VALUES ($1,$2,$3)';
    await adminPool.query(wsSql, [ws, 'Groups', `groups-${ws.slice(0, 8)}`]);
    await adminPool.query(wsSql, [otherWs, 'Other', `other-${otherWs.slice(0, 8)}`]);
    const memSql = 'INSERT INTO memberships (workspace_id, user_id) VALUES ($1,$2)';
    for (const u of [uA, uB]) await adminPool.query(memSql, [ws, u]);
    await adminPool.query(memSql, [otherWs, uX]);

    const aTok = `Bearer stub:${uA}`;
    const bTok = `Bearer stub:${uB}`;
    const xTok = `Bearer stub:${uX}`;
    const api = (tok: string, m: string, p: string, body?: unknown) => req(base, tok, m, p, body);
    const errorCode = (r: Res) => {
      const error = (r.json() as { error?: { code?: string } | string } | null)?.error;
      return typeof error === 'string' ? error : error?.code;
    };
    const groupsUrl = `/v1/workspaces/${ws}/groups`;
    const groupUrl = (g: string) => `${groupsUrl}/${g}`;
    const groupMemberUrl = (g: string, u: string) => `${groupUrl(g)}/members/${u}`;
    const pageGrantsUrl = (p: string) => `/v1/workspaces/${ws}/pages/${p}/grants`;
    const pageGroupGrantUrl = (p: string, g: string) => `${pageGrantsUrl(p)}/group/${g}`;
    const dbGrantsUrl = (d: string) => `/v1/workspaces/${ws}/databases/${d}/grants`;
    const dbGroupGrantUrl = (d: string, g: string) => `${dbGrantsUrl(d)}/group/${g}`;
    const mkPage = async (title: string, parentId: string | null = null) => {
      const r = await st(api(aTok, 'POST', pagesUrl(ws), { title, parentId }), 201);
      return (r.json() as PageShape).id;
    };
    const pageIds = async (tok: string) => {
      const list = (await st(api(tok, 'GET', pagesUrl(ws)), 200)).json() as PageShape[];
      return list.map((p) => p.id);
    };
    const createGroup = async (name: string) => {
      const r = await st(api(aTok, 'POST', groupsUrl, { name }), 201);
      return (r.json() as { id: string }).id;
    };

    // Group CRUD, validation, admin-only rule and membership cascade.
    assert.deepEqual((await st(api(bTok, 'GET', groupsUrl), 200)).json(), { groups: [] });
    const group = await createGroup('  Editors  ');
    const listedGroup = (await st(api(bTok, 'GET', groupsUrl), 200)).json() as {
      groups: { id: string; name: string; members: unknown[] }[];
    };
    assert.deepEqual(listedGroup, { groups: [{ id: group, name: 'Editors', members: [] }] });
    const duplicate = await api(aTok, 'POST', groupsUrl, { name: 'Editors' });
    assert.deepEqual(
      [duplicate.status, (duplicate.json() as { error: { code: string } }).error.code],
      [409, 'group_name_conflict'],
    );
    for (const body of [{}, { name: '   ' }, { name: 'x'.repeat(101) }, { name: 'a\u0007b' }]) {
      const bad = await api(aTok, 'POST', groupsUrl, body);
      assert.deepEqual(
        [bad.status, (bad.json() as { error: { code: string } }).error.code],
        [400, 'invalid_body'],
      );
    }
    await st(api(aTok, 'PATCH', groupUrl(group), { name: 'Writers' }), 200);
    assert.equal((await api(aTok, 'PATCH', groupUrl(group), { name: 'Writers' })).status, 200);
    assert.equal((await api(aTok, 'PATCH', groupUrl(randomUUID()), { name: 'X' })).status, 404);
    assert.equal((await api(xTok, 'GET', groupsUrl)).status, 404);
    assert.equal((await api(xTok, 'POST', groupsUrl, { name: 'X' })).status, 404);
    await st(api(aTok, 'PUT', groupMemberUrl(group, uB)), 204);
    await st(api(aTok, 'PUT', groupMemberUrl(group, uB)), 204);
    assert.equal((await api(aTok, 'PUT', groupMemberUrl(group, uX))).status, 404);
    const withMember = (await st(api(aTok, 'GET', groupsUrl), 200)).json() as {
      groups: { id: string; name: string; members: { userId: string; displayName: string }[] }[];
    };
    assert.deepEqual(withMember, {
      groups: [
        {
          id: group,
          name: 'Writers',
          members: [{ userId: uB, displayName: 'Member B' }],
        },
      ],
    });
    await adminPool.query('DELETE FROM memberships WHERE workspace_id=$1 AND user_id=$2', [ws, uB]);
    assert.equal(
      Number(
        (
          await adminPool.query(
            'SELECT count(*)::int AS n FROM group_members WHERE workspace_id=$1 AND group_id=$2',
            [ws, group],
          )
        ).rows[0]?.n,
      ),
      0,
      'deleting a membership cascades group_members',
    );
    await adminPool.query(memSql, [ws, uB]);
    await st(api(aTok, 'PUT', groupMemberUrl(group, uB)), 204);

    // Page grants: group read/edit/none, user override, ancestor none, list, search, trash, comments.
    const parent = await mkPage('Parent');
    const child = await mkPage('Findable child', parent);
    const sibling = await mkPage('Sibling');
    const putPageGroupGrant = (page: string, g: string, level: string) =>
      api(aTok, 'PUT', pageGroupGrantUrl(page, g), { level });
    await st(putPageGroupGrant(parent, group, 'edit'), 200);
    assert.deepEqual((await st(api(aTok, 'GET', pageGrantsUrl(parent)), 200)).json(), {
      grants: [],
      groupGrants: [{ pageId: parent, groupId: group, level: 'edit' }],
    });
    assert.ok((await pageIds(bTok)).includes(parent));
    await st(api(bTok, 'PATCH', pgUrl(parent), { title: 'Renamed by B' }), 200);
    await st(putPageGroupGrant(parent, group, 'read'), 200);
    assert.equal((await api(bTok, 'PATCH', pgUrl(parent), { title: 'No' })).status, 403);
    assert.equal(
      (await api(bTok, 'PUT', pageGroupGrantUrl(parent, group), { level: 'manage' })).status,
      403,
    );
    assert.equal((await api(bTok, 'GET', pageGrantsUrl(parent))).status, 403);
    await st(putPageGroupGrant(parent, group, 'none'), 200);
    assert.ok(!(await pageIds(bTok)).includes(parent));
    assert.ok(!(await pageIds(bTok)).includes(child));
    assert.deepEqual(
      (await st(api(bTok, 'GET', `/v1/workspaces/${ws}/search?q=Findable`), 200)).json(),
      { pages: [] },
    );
    await st(api(aTok, 'DELETE', pageGroupGrantUrl(parent, group)), 204);
    assert.ok((await pageIds(bTok)).includes(parent));
    assert.equal((await api(aTok, 'DELETE', pageGroupGrantUrl(parent, group))).status, 204);

    await st(putPageGroupGrant(parent, group, 'none'), 200);
    await st(putPageGroupGrant(child, group, 'edit'), 200);
    assert.ok(!(await pageIds(bTok)).includes(child));
    await st(api(bTok, 'PATCH', pgUrl(child), { title: 'Edited under none' }), 200);
    assert.deepEqual(
      (await st(api(bTok, 'GET', `/v1/workspaces/${ws}/search?q=Edited`), 200)).json(),
      { pages: [] },
    );

    await st(putPageGroupGrant(sibling, group, 'edit'), 200);
    await st(api(aTok, 'PUT', putUrl(ws, sibling, uB), { level: 'read' }), 200);
    assert.equal((await api(bTok, 'PATCH', pgUrl(sibling), { title: 'No' })).status, 403);
    await st(api(aTok, 'PUT', putUrl(ws, sibling, uB), { level: 'none' }), 200);
    assert.ok(!(await pageIds(bTok)).includes(sibling));
    await st(api(aTok, 'DELETE', putUrl(ws, sibling, uB)), 204);
    await st(api(bTok, 'PATCH', pgUrl(sibling), { title: 'Group edit again' }), 200);

    const trashable = await mkPage('Trash me');
    await st(putPageGroupGrant(trashable, group, 'edit'), 200);
    assert.equal((await api(bTok, 'POST', `/v1/pages/${trashable}/trash`)).status, 403);
    await st(putPageGroupGrant(trashable, group, 'manage'), 200);
    await st(api(bTok, 'POST', `/v1/pages/${trashable}/trash`), 204);
    const trash = (await st(api(bTok, 'GET', `/v1/workspaces/${ws}/trash`), 200)).json() as {
      pages: { id: string }[];
    };
    assert.ok(trash.pages.some((p) => p.id === trashable));
    await st(api(bTok, 'POST', `/v1/pages/${trashable}/restore`), 200);

    const discussed = await mkPage('Discuss');
    const threadsUrl = `/v1/workspaces/${ws}/pages/${discussed}/threads`;
    const threadBody = { parts: [{ type: 'text', text: 'hello' }], anchor: null };
    await st(putPageGroupGrant(discussed, group, 'comment'), 200);
    await st(api(bTok, 'POST', threadsUrl, threadBody), 201);
    await st(api(bTok, 'GET', threadsUrl), 200);
    await st(putPageGroupGrant(discussed, group, 'read'), 200);
    assert.equal((await api(bTok, 'POST', threadsUrl, threadBody)).status, 403);
    await st(putPageGroupGrant(discussed, group, 'none'), 200);
    assert.equal((await api(bTok, 'GET', threadsUrl)).status, 404);

    // Database grants, rows, user override and group deletion cascade.
    const madeDb = await st(
      api(aTok, 'POST', `/v1/workspaces/${ws}/databases`, {
        title: 'Tasks',
        properties: [{ name: 'Name', type: 'title' }],
      }),
      201,
    );
    const { id: dbId, dataSourceId } = madeDb.json() as { id: string; dataSourceId: string };
    const madeRow = await st(
      api(aTok, 'POST', `/v1/workspaces/${ws}/data-sources/${dataSourceId}/rows`, {
        values: { Name: 'Row 1' },
      }),
      201,
    );
    const rowId = (madeRow.json() as { id: string }).id;
    const putDbGroupGrant = (level: string) =>
      api(aTok, 'PUT', dbGroupGrantUrl(dbId, group), { level });
    await st(putDbGroupGrant('edit'), 200);
    assert.deepEqual((await st(api(aTok, 'GET', dbGrantsUrl(dbId)), 200)).json(), {
      grants: [],
      groupGrants: [{ databaseId: dbId, groupId: group, level: 'edit' }],
    });
    await st(api(bTok, 'GET', `/v1/workspaces/${ws}/databases/${dbId}`), 200);
    await st(
      api(bTok, 'PATCH', `/v1/workspaces/${ws}/databases/${dbId}`, { title: 'Renamed' }),
      200,
    );
    await st(api(bTok, 'GET', `/v1/workspaces/${ws}/data-sources/${dataSourceId}/rows`), 200);
    await st(
      api(bTok, 'PATCH', `/v1/workspaces/${ws}/data-sources/${dataSourceId}/rows/${rowId}`, {
        values: { Name: 'Changed' },
      }),
      200,
    );
    await st(putDbGroupGrant('read'), 200);
    assert.equal(
      (await api(bTok, 'PATCH', `/v1/workspaces/${ws}/databases/${dbId}`, { title: 'No' })).status,
      403,
    );
    assert.equal(
      (
        await api(
          bTok,
          'PATCH',
          `/v1/workspaces/${ws}/data-sources/${dataSourceId}/rows/${rowId}`,
          { values: { Name: 'No' } },
        )
      ).status,
      403,
    );
    assert.equal((await api(bTok, 'GET', dbGrantsUrl(dbId))).status, 403);
    await st(putDbGroupGrant('none'), 200);
    assert.equal((await api(bTok, 'GET', `/v1/workspaces/${ws}/databases/${dbId}`)).status, 404);
    assert.equal(
      (await api(bTok, 'GET', `/v1/workspaces/${ws}/data-sources/${dataSourceId}/rows`)).status,
      404,
    );
    await st(putDbGroupGrant('edit'), 200);
    await st(api(aTok, 'PUT', `${dbGrantsUrl(dbId)}/${uB}`, { level: 'read' }), 200);
    assert.equal(
      (await api(bTok, 'PATCH', `/v1/workspaces/${ws}/databases/${dbId}`, { title: 'No' })).status,
      403,
    );
    await st(api(aTok, 'PUT', `${dbGrantsUrl(dbId)}/${uB}`, { level: 'none' }), 200);
    assert.equal((await api(bTok, 'GET', `/v1/workspaces/${ws}/databases/${dbId}`)).status, 404);
    await st(api(aTok, 'DELETE', `${dbGrantsUrl(dbId)}/${uB}`), 204);
    await st(api(bTok, 'GET', `/v1/workspaces/${ws}/databases/${dbId}`), 200);

    assert.equal(
      (await api(aTok, 'PUT', dbGroupGrantUrl(dbId, randomUUID()), { level: 'read' })).status,
      404,
    );
    assert.equal(
      (await api(aTok, 'PUT', dbGroupGrantUrl(dbId, group), { level: 'admin' })).status,
      400,
    );
    assert.equal(
      (await api(xTok, 'PUT', dbGroupGrantUrl(dbId, group), { level: 'read' })).status,
      404,
    );
    await st(putDbGroupGrant('none'), 200);
    assert.equal((await api(bTok, 'GET', `/v1/workspaces/${ws}/databases/${dbId}`)).status, 404);
    await st(api(aTok, 'DELETE', groupUrl(group)), 204);
    assert.equal((await api(aTok, 'GET', dbGrantsUrl(dbId))).status, 200);
    assert.deepEqual((await st(api(aTok, 'GET', dbGrantsUrl(dbId)), 200)).json(), {
      grants: [],
      groupGrants: [],
    });
    assert.deepEqual((await st(api(aTok, 'GET', pageGrantsUrl(parent)), 200)).json(), {
      grants: [],
      groupGrants: [],
    });
    await st(api(bTok, 'GET', `/v1/workspaces/${ws}/databases/${dbId}`), 200);

    // A member restricted only through a group cannot manage groups or add members.
    const restrictedGroup = await createGroup('Restricted');
    await st(api(aTok, 'PUT', groupMemberUrl(restrictedGroup, uB)), 204);
    const restrictedPage = await mkPage('Restricted page');
    await st(
      api(aTok, 'PUT', pageGroupGrantUrl(restrictedPage, restrictedGroup), { level: 'read' }),
      200,
    );
    for (const [method, path, body] of [
      ['POST', groupsUrl, { name: 'Blocked' }],
      ['PATCH', groupUrl(restrictedGroup), { name: 'Blocked' }],
      ['DELETE', groupUrl(restrictedGroup), undefined],
      ['PUT', groupMemberUrl(restrictedGroup, uD), undefined],
      ['POST', `/v1/workspaces/${ws}/members`, { userId: uD }],
    ] as const) {
      const res = await api(bTok, method, path, body);
      assert.deepEqual(
        [res.status, (res.json() as { error?: string | { code: string } }).error],
        [403, 'forbidden'],
      );
    }
    assert.equal((await api(bTok, 'GET', groupsUrl)).status, 200);
    await st(api(aTok, 'POST', `/v1/workspaces/${ws}/members`, { userId: uD }), 201);

    // A group from another workspace is never accepted in this workspace.
    const otherGroup = (
      await st(api(xTok, 'POST', `/v1/workspaces/${otherWs}/groups`, { name: 'Other' }), 201)
    ).json() as { id: string };
    const otherPage = await mkPage('Other group page');
    const otherDb = (
      await st(
        api(aTok, 'POST', `/v1/workspaces/${ws}/databases`, {
          title: 'Other group db',
          properties: [{ name: 'Name', type: 'title' }],
        }),
        201,
      )
    ).json() as { id: string };
    for (const [method, path, body] of [
      ['PUT', pageGroupGrantUrl(otherPage, otherGroup.id), { level: 'read' }],
      ['DELETE', pageGroupGrantUrl(otherPage, otherGroup.id), undefined],
      ['PUT', dbGroupGrantUrl(otherDb.id, otherGroup.id), { level: 'read' }],
      ['DELETE', dbGroupGrantUrl(otherDb.id, otherGroup.id), undefined],
      ['PUT', groupMemberUrl(otherGroup.id, uB), undefined],
      ['DELETE', groupMemberUrl(otherGroup.id, uB), undefined],
    ] as const) {
      const res = await api(aTok, method, path, body);
      assert.deepEqual([res.status, errorCode(res)], [404, 'group_not_found']);
      assert.ok(!res.text.includes(otherWs));
    }
    assert.deepEqual((await st(api(aTok, 'GET', pageGrantsUrl(otherPage)), 200)).json(), {
      grants: [],
      groupGrants: [],
    });
    assert.deepEqual((await st(api(aTok, 'GET', dbGrantsUrl(otherDb.id)), 200)).json(), {
      grants: [],
      groupGrants: [],
    });

    // A member restricted only by a database group grant cannot manage groups or add members.
    const dTok = `Bearer stub:${uD}`;
    const dbRestrictedGroup = await createGroup('Database restricted');
    await st(api(aTok, 'PUT', groupMemberUrl(dbRestrictedGroup, uD)), 204);
    const dbRestricted = (
      await st(
        api(aTok, 'POST', `/v1/workspaces/${ws}/databases`, {
          title: 'Restricted database',
          properties: [{ name: 'Name', type: 'title' }],
        }),
        201,
      )
    ).json() as { id: string };
    await st(
      api(aTok, 'PUT', dbGroupGrantUrl(dbRestricted.id, dbRestrictedGroup), { level: 'read' }),
      200,
    );
    for (const [method, path, body] of [
      ['POST', groupsUrl, { name: 'Blocked db' }],
      ['PATCH', groupUrl(dbRestrictedGroup), { name: 'Blocked db' }],
      ['DELETE', groupUrl(dbRestrictedGroup), undefined],
      ['PUT', groupMemberUrl(dbRestrictedGroup, uB), undefined],
      ['DELETE', groupMemberUrl(dbRestrictedGroup, uB), undefined],
      ['POST', `/v1/workspaces/${ws}/members`, { userId: uB }],
    ] as const) {
      const res = await api(dTok, method, path, body);
      assert.deepEqual([res.status, errorCode(res)], [403, 'forbidden']);
    }
    assert.equal((await api(dTok, 'GET', groupsUrl)).status, 200);
    await st(
      api(aTok, 'PUT', dbGroupGrantUrl(dbRestricted.id, dbRestrictedGroup), { level: 'manage' }),
      200,
    );
    assert.equal((await api(dTok, 'POST', groupsUrl, { name: 'Allowed again' })).status, 201);

    // Removing the own database grant must keep the caller at manage through their groups.
    await st(
      api(aTok, 'PUT', dbGroupGrantUrl(dbRestricted.id, dbRestrictedGroup), { level: 'none' }),
      200,
    );
    await st(api(aTok, 'PUT', `${dbGrantsUrl(dbRestricted.id)}/${uD}`, { level: 'manage' }), 200);
    const ownGrant = await api(dTok, 'DELETE', `${dbGrantsUrl(dbRestricted.id)}/${uD}`);
    assert.deepEqual([ownGrant.status, errorCode(ownGrant)], [409, 'manager_required']);
    assert.deepEqual((await st(api(aTok, 'GET', dbGrantsUrl(dbRestricted.id)), 200)).json(), {
      grants: [{ databaseId: dbRestricted.id, userId: uD, level: 'manage' }],
      groupGrants: [{ databaseId: dbRestricted.id, groupId: dbRestrictedGroup, level: 'none' }],
    });
    await st(
      api(aTok, 'PUT', dbGroupGrantUrl(dbRestricted.id, dbRestrictedGroup), { level: 'manage' }),
      200,
    );
    await st(api(dTok, 'DELETE', `${dbGrantsUrl(dbRestricted.id)}/${uD}`), 204);
    assert.deepEqual((await st(api(aTok, 'GET', dbGrantsUrl(dbRestricted.id)), 200)).json(), {
      grants: [],
      groupGrants: [{ databaseId: dbRestricted.id, groupId: dbRestrictedGroup, level: 'manage' }],
    });

    // An administrator cannot add themselves to a restrictive group and lose group management.
    const lockWs = randomUUID();
    await adminPool.query(wsSql, [lockWs, 'Lockout', `lockout-${lockWs.slice(0, 8)}`]);
    await adminPool.query(memSql, [lockWs, uA]);
    const lockGroupsUrl = `/v1/workspaces/${lockWs}/groups`;
    const lockGroup = (
      await st(api(aTok, 'POST', lockGroupsUrl, { name: 'Lockout' }), 201)
    ).json() as { id: string };
    const lockPage = (
      await st(api(aTok, 'POST', pagesUrl(lockWs), { title: 'Private' }), 201)
    ).json() as PageShape;
    await st(
      api(
        aTok,
        'PUT',
        `/v1/workspaces/${lockWs}/pages/${lockPage.id}/grants/group/${lockGroup.id}`,
        { level: 'none' },
      ),
      200,
    );
    const selfAdd = await api(
      aTok,
      'PUT',
      `/v1/workspaces/${lockWs}/groups/${lockGroup.id}/members/${uA}`,
    );
    assert.deepEqual([selfAdd.status, errorCode(selfAdd)], [409, 'manager_required']);
    assert.deepEqual((await st(api(aTok, 'GET', lockGroupsUrl), 200)).json(), {
      groups: [{ id: lockGroup.id, name: 'Lockout', members: [] }],
    });
    await st(
      api(aTok, 'PATCH', `/v1/workspaces/${lockWs}/groups/${lockGroup.id}`, {
        name: 'Still manageable',
      }),
      200,
    );
    await st(api(aTok, 'POST', lockGroupsUrl, { name: 'Second' }), 201);
    await adminPool.query(memSql, [lockWs, uD]);
    await st(
      api(aTok, 'PUT', `/v1/workspaces/${lockWs}/groups/${lockGroup.id}/members/${uD}`),
      204,
    );
    await st(
      api(aTok, 'DELETE', `/v1/workspaces/${lockWs}/groups/${lockGroup.id}/members/${uD}`),
      204,
    );

    assert.equal(errOut.text, '');
    assert.deepEqual(poolErrors, []);
  } finally {
    if (srvDone !== undefined) {
      signals.emit('SIGTERM');
      assert.equal(await bounded(srvDone, 10_000), 0);
    }
    await Promise.allSettled([appPool.end(), adminPool.end()]);
    await maint.query(`DROP DATABASE IF EXISTS "${testDb}" WITH (FORCE)`);
    await maint.end();
  }
});
