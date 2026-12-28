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
    signals.emit('SIGTERM');
    await bounded(srvDone, 10_000);
    try {
      await Promise.allSettled([appPool.end(), adminPool.end()]);
      await maint.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [testDb],
      );
      const deadline = Date.now() + 5_000;
      let activeRows = await maint.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1',
        [testDb],
      );
      let remaining = Number(activeRows.rows[0]?.n ?? 0);
      while (remaining > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        activeRows = await maint.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1',
          [testDb],
        );
        remaining = Number(activeRows.rows[0]?.n ?? 0);
      }
      await maint.query(`DROP DATABASE IF EXISTS "${testDb}"`);
      const lc = await maint.query('SELECT 1 FROM pg_database WHERE datname=$1', [testDb]);
      assert.deepEqual(lc.rows, []);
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
      assert.deepEqual(Object.keys(p).sort(), ['id', 'kind', 'parentId', 'title']);
    return arr.map((p) => p.id);
  };
  const qAdmin = (sql: string, ...p: unknown[]) => adminPool.query(sql, p).then((r) => r.rows);
  const inTx = (ws: string, sql: string, params: unknown[]) =>
    withWorkspaceTransaction(appPool, ws, (c) => c.query(sql, params));
  const defStore = createPostgresWorkspacePageStore({ pool: appPool, adminPool });
  const listenHttp = async (srv: HttpServer) => {
    srv.listen(0, '127.0.0.1');
    await once(srv, 'listening');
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
