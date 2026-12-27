import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { applyMigrations, withWorkspaceTransaction } from '@notnote/db-engine';
const WS_SQL = 'INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3)';
const MEM_SQL = 'INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)';
const CNT = 'SELECT count(*)::int AS c FROM ';
const p = (name: string, type: string) => ({ name, type });
const mkVal = (t: string, b: string, n: number, c: boolean) => ({
  values: { T: t, B: b, N: n, C: c },
});
import { Pool } from 'pg';
import { resolveStubUserId, runServer } from '../dist/index.js';

type RowDto = { id: string; pageId: string; values: Record<string, unknown> };
const rowsOf = (j: unknown): RowDto[] => (j as { rows: RowDto[] }).rows;
const dbP = (ws: string) => '/v1/workspaces/' + ws + '/databases';
const rp = (ws: string, ds: string) => '/v1/workspaces/' + ws + '/data-sources/' + ds + '/rows';
const pgCode = (want: string) => (e: unknown) => (e as { code?: string }).code === want;
const withDb = (b: string, n: string) => b.replace(/\/[^/]*$/, '/' + n);
const countSql = async (p: Pool, s: string, v: unknown[]) =>
  Number((await p.query(s, v)).rows[0]?.c);

test('database and row API on Postgres RLS', { timeout: 120_000 }, async (t) => {
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_db_it_' + randomBytes(6).toString('hex');
  const maint = new Pool({ connectionString: adminBase, max: 2 });
  const adminPool = new Pool({ connectionString: withDb(adminBase, testDb), max: 4 });
  const appPool = new Pool({ connectionString: withDb(appBase, testDb), max: 2 });
  const poolErrors: Error[] = [];
  for (const p of [maint, adminPool, appPool]) p.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002']);
    const aq = (sql: string, params: unknown[]) => adminPool.query(sql, params);
    for (const u of ['alice', 'bob', 'carol']) {
      const uid = resolveStubUserId(u);
      const params = [uid, 'stub:' + u, u];
      await aq('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', params);
    }
    const wsA = randomUUID();
    const wsB = randomUUID();
    const seedWs = async (ws: string, users: string[]) => {
      const slug = 'it-' + ws.slice(0, 8);
      await aq(WS_SQL, [ws, slug, slug]);
      for (const u of users) await aq(MEM_SQL, [ws, resolveStubUserId(u)]);
    };
    await seedWs(wsA, ['alice', 'carol']);
    await seedWs(wsB, ['bob', 'carol']);
    const appU = withDb(appBase, testDb);
    const adminU = withDb(adminBase, testDb);
    const env = { API_PORT: '0', DATABASE_URL: appU, DATABASE_ADMIN_URL: adminU };
    const stdout = { write: (s: string) => out.push(s) };
    const stderr = { write: (s: string) => errs.push(s) };
    done = runServer({ env, signals, stdout, stderr });
    for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
    assert.ok(url !== '');
    const call = async (m: string, p: string, tok: string, b?: unknown) => {
      const headers: Record<string, string> = { authorization: 'Bearer stub:' + tok };
      if (b !== undefined) headers['content-type'] = 'application/json';
      const body = m !== 'GET' && b !== undefined ? JSON.stringify(b) : undefined;
      const init = { method: m, headers, ...(body === undefined ? {} : { body }) };
      const r = await fetch(url + p, init);
      const text = await r.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: r.status, text, json };
    };
    const getP = (path: string, tok: string) => call('GET', path, tok);
    const postP = (path: string, tok: string, body?: unknown) => call('POST', path, tok, body);
    const cA = (sql: string) => countSql(adminPool, sql, [wsA]);
    const rpAOf = () => rp(wsA, dsA);
    const props = [p('T', 'title'), p('B', 'text'), p('N', 'number'), p('C', 'checkbox')];
    let dsA = '';
    let dsB = '';
    let rowTenId = '';
    let rowTwoId = '';

    await t.test('migrations and RLS posture', async () => {
      const roleSql =
        'SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user';
      const r = await appPool.query(roleSql);
      assert.deepEqual(r.rows[0], { u: 'notnote_app', rolsuper: false, rolbypassrls: false });
      const sql =
        "SELECT count(*)::int AS c FROM pg_class WHERE relname IN ('databases','data_sources','properties','pages','rows') AND relrowsecurity AND relforcerowsecurity";
      assert.equal(await countSql(appPool, sql, []), 5);
      const vSql = 'SELECT version FROM schema_migrations ORDER BY version';
      const vr = (await aq(vSql, [])).rows.map((x) => x.version);
      assert.deepEqual(vr, ['0001', '0002']);
    });

    await t.test('5-table RLS inserts and negatives', async () => {
      const cr = await postP(dbP(wsA), 'alice', { title: 'Tasks', properties: props });
      assert.equal(cr.status, 201);
      const dto = cr.json as { dataSourceId: string; properties: { position: number }[] };
      const posArr = dto.properties.map((x) => x.position);
      assert.deepEqual(posArr, [0, 1, 2, 3]);
      dsA = dto.dataSourceId;
      const rpA = rpAOf();
      const rTwo = await postP(rpA, 'alice', mkVal('two', 'plain', 2, false));
      const rTen = await postP(rpA, 'alice', mkVal('ten', 'a%_b', 10, true));
      const rPct = await postP(rpA, 'alice', mkVal('pct', 'axb', 1, true));
      assert.deepEqual([rTwo.status, rTen.status, rPct.status], [201, 201, 201]);
      rowTenId = (rTen.json as { id: string }).id;
      rowTwoId = (rTwo.json as { id: string }).id;
      const cDb = CNT + 'databases WHERE workspace_id = $1';
      const cDs = CNT + 'data_sources WHERE workspace_id = $1';
      const cProp = CNT + 'properties WHERE workspace_id = $1';
      const cPage = CNT + "pages WHERE workspace_id = $1 AND kind = 'database_row'";
      const cRows = CNT + 'rows WHERE workspace_id = $1';
      const counts = [await cA(cDb), await cA(cDs)];
      counts.push(await cA(cProp), await cA(cPage), await cA(cRows));
      assert.deepEqual(counts, [1, 1, 4, 3, 3]);
      const saved = (await aq('SELECT values FROM rows WHERE id = $1', [rowTenId])).rows[0]?.values;
      assert.deepEqual(saved, { T: 'ten', B: 'a%_b', N: 10, C: true });
      assert.equal(await countSql(appPool, CNT + 'rows', []), 0);
      const insDbSql = 'INSERT INTO databases (workspace_id, title) VALUES ($1, $2)';
      const p425 = withWorkspaceTransaction(appPool, wsA, (cl) =>
        cl.query(insDbSql, [wsB, 'evil']),
      );
      await assert.rejects(p425, pgCode('42501'));
      const insRowSql =
        'INSERT INTO rows (workspace_id, data_source_id, page_id, values) VALUES ($1, $2, $3, $4::jsonb)';
      const fkP = [wsA, dsA, randomUUID(), '{}'];
      const badFk = withWorkspaceTransaction(appPool, wsA, (cl) => cl.query(insRowSql, fkP));
      await assert.rejects(badFk, pgCode('23503'));
      assert.equal(await cA(cRows), 3);
    });

    await t.test('numeric gt and literal %_', async () => {
      const rpA = rpAOf();
      const gt = await getP(rpA + '?filterProp=N&op=gt&value=2', 'alice');
      assert.equal(gt.status, 200);
      const gtRows = rowsOf(gt.json);
      assert.equal(gtRows.length, 1);
      assert.deepEqual([gtRows[0]?.id, gtRows[0]?.values['N']], [rowTenId, 10]);
      assert.notEqual(gtRows[0]?.id, rowTwoId);

      const gtEq = await getP(rpA + '?filterProp=N&op=eq&value=10', 'alice');
      const eqIds = rowsOf(gtEq.json).map((r) => r.id);
      assert.deepEqual(eqIds, [rowTenId]);
      const csUrl = rpA + '?filterProp=B&op=contains&value=' + encodeURIComponent('%_');
      const cs = await getP(csUrl, 'alice');
      const csVals = rowsOf(cs.json).map((r) => r.values['B']);
      assert.deepEqual(csVals, ['a%_b']);
      const badVal = await getP(rpA + '?filterProp=N&op=eq&value=abc', 'alice');
      assert.equal(badVal.status, 400);
    });

    await t.test('cross-workspace isolation', async () => {
      const bBody = { title: 'B', properties: [p('T', 'title')] };
      const dbB = await postP(dbP(wsB), 'bob', bBody);
      assert.equal(dbB.status, 201);
      dsB = (dbB.json as { dataSourceId: string }).dataSourceId;
      const pathB = rp(wsB, dsB);
      const cross = rp(wsA, dsB);
      const marker = 'WS_B_SECRET_MARKER';
      assert.equal((await postP(pathB, 'bob', { values: { T: marker } })).status, 201);
      const ownA = await getP(rpAOf(), 'alice');
      assert.equal(ownA.status, 200);
      assert.equal(ownA.text.includes(marker), false);
      const nonMem = await getP(pathB, 'alice');
      assert.deepEqual([nonMem.status, nonMem.text.includes(marker)], [404, false]);
      const idor = await getP(cross, 'carol');
      assert.deepEqual([idor.status, idor.text.includes(marker)], [404, false]);
      assert.equal((await postP(cross, 'carol', { values: { T: 'evil' } })).status, 404);
      const pos = await getP(pathB, 'carol');
      assert.deepEqual([pos.status, pos.text.includes(marker)], [200, true]);
      const cntB = await countSql(adminPool, CNT + 'rows WHERE data_source_id = $1', [dsB]);
      assert.equal(cntB, 1);
    });

    const rowsBeforeSur = await cA(CNT + 'rows WHERE workspace_id = $1');
    const dbsBeforeSur = await cA(CNT + 'databases WHERE workspace_id = $1');
    for (const s of ['\ud800', '\udc00', 'x\ud800y']) {
      assert.equal((await postP(rpAOf(), 'alice', { values: { T: s } })).status, 400);
      const badT = { title: s, properties: [p('T', 'title')] };
      const badP = { title: 'ok', properties: [p(s, 'title')] };
      assert.equal((await postP(dbP(wsA), 'alice', badT)).status, 400);
      assert.equal((await postP(dbP(wsA), 'alice', badP)).status, 400);
      assert.equal((await postP(rpAOf(), 'alice', { values: { B: s } })).status, 400);
    }
    assert.equal(await cA(CNT + 'rows WHERE workspace_id = $1'), rowsBeforeSur);
    assert.equal(await cA(CNT + 'databases WHERE workspace_id = $1'), dbsBeforeSur);
    const emoji = '\u{1F600}\u{1F680}';
    const emRes = await postP(rpAOf(), 'alice', mkVal(emoji, emoji, 7, true));
    assert.equal(emRes.status, 201);
    const emId = (emRes.json as RowDto).id;
    const savedEm = (await aq('SELECT values FROM rows WHERE id = $1', [emId])).rows[0]?.values;
    assert.deepEqual(savedEm, { T: emoji, B: emoji, N: 7, C: true });
    const savedPage = await aq('SELECT title FROM pages WHERE id = $1', [
      (emRes.json as RowDto).pageId,
    ]);
    assert.equal(savedPage.rows[0]?.title, emoji);

    signals.emit('SIGTERM');
    assert.equal(await done, 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
    await assert.rejects(fetch(url + '/v1/health'));
  } finally {
    if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
    if (done !== undefined) await done.catch(() => undefined);
    await Promise.allSettled([appPool.end(), adminPool.end()]);
    try {
      if (createdDb) {
        await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
      }
    } finally {
      const sqlDb = CNT + 'pg_database WHERE datname = $1';
      const sqlAct = CNT + 'pg_stat_activity WHERE datname = $1';
      assert.equal(await countSql(maint, sqlDb, [testDb]), 0);
      assert.equal(await countSql(maint, sqlAct, [testDb]), 0);
      await maint.end();
    }
  }
});
