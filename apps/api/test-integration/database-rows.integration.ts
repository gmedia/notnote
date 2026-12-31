import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { applyMigrations, withWorkspaceTransaction } from '@notnote/db-engine';
import { buildListRowsSql } from '../dist/database-rows.js';
import { DATA_SOURCE_ID_SQL } from '../dist/postgres-database-rows-store.js';
import { FORMULAS_SQL } from '../dist/postgres-formulas.js';
import { ROLLUPS_SQL } from '../dist/postgres-rollups.js';
const CNT = 'SELECT count(*)::int AS c FROM ';
const p = (name: string, type: string) => ({ name, type });
const mkVal = (t: string, b: string, n: number, c: boolean) => ({
  values: { T: t, B: b, N: n, C: c },
});
import { Pool, type PoolClient } from 'pg';
import {
  DATABASE_PROPERTY_TYPES,
  createInMemoryDatabaseRowsStore,
  resolveStubUserId,
  runServer,
} from '../dist/index.js';
import type { DatabaseViewFilterDto } from '../dist/index.js';
import { MEM_SQL, WS_SQL, countSql, withAccessServer, withDb } from './access-server.ts';
import type { AccessReply, AccessUser } from './access-server.ts';
import {
  DELETE_CASES,
  DELETE_PROPS,
  DELETE_ROWS,
  DELETE_VIEWS,
} from '../test/database-delete-cases.ts';
import { RENAME_CASES, RENAME_START } from '../test/database-rename-cases.ts';
import { SORT_CASES } from '../test/database-sort-cases.ts';
import {
  RELATION_BAD_FILTERS,
  RELATION_FILTERS,
  RELATION_ROWS,
  badLinks,
} from '../test/relation-cases.ts';
import {
  FORMULA_BAD_EXPRESSIONS,
  FORMULA_BAD_SHAPES,
  FORMULA_CASES,
  FORMULA_PROPS,
  FORMULA_RENAMES,
  FORMULA_RENAME_START,
  FORMULA_ROW,
  FORMULA_STALE_CONFIGS,
} from '../test/formula-cases.ts';
import {
  ROLLUP_BAD_CONFIGS,
  ROLLUP_CASES,
  ROLLUP_TARGETS,
  ROLLUP_TARGET_PROPS,
} from '../test/rollup-cases.ts';
import { COPY_INVALID, COPY_PROPS, COPY_TITLES, COPY_VALUES } from '../test/row-duplicate-cases.ts';
import { QUERY_CASES, QUERY_PROPS, QUERY_ROWS } from '../test/row-query-cases.ts';
import {
  RELATIVE_BAD_FILTERS,
  RELATIVE_CLOCKS,
  RELATIVE_FILTERS,
  RELATIVE_PROPS,
  RELATIVE_ROWS,
  relativeMatches,
} from '../test/relative-date-cases.ts';
import { FILTER_CASES } from '../test/row-filter-cases.ts';
import {
  TIME_BAD_FILTERS,
  TIME_FILTERS,
  TIME_PROPS,
  TIME_ROWS,
  TIME_SORTS,
} from '../test/row-time-cases.ts';
import {
  FULL_BOARD,
  INVALID_LAYOUTS,
  LAYOUT_PROPS,
  RENAMED_BOARD,
  VALID_LAYOUTS,
} from '../test/view-layout-cases.ts';

/** What the answer of a view without a stored layout adds to its config. */
const TABLE = { layout: { type: 'table' } };
type RowDto = { id: string; pageId: string; values: Record<string, unknown> };
const rowsOf = (j: unknown): RowDto[] => (j as { rows: RowDto[] }).rows;
const dbP = (ws: string) => '/v1/workspaces/' + ws + '/databases';
const rp = (ws: string, ds: string) => '/v1/workspaces/' + ws + '/data-sources/' + ds + '/rows';
const pgCode = (want: string) => (e: unknown) => (e as { code?: string }).code === want;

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
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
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
      assert.deepEqual(vr, ['0001', '0002', '0003', '0004', '0005']);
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

test('database listing on Postgres RLS', { timeout: 120_000 }, async () => {
  type PropShape = { name: string; type: string; position: number };
  type DbShape = { id: string; dataSourceId: string; title: string; properties: PropShape[] };
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_dblist_it_' + randomBytes(6).toString('hex');
  const urlForDb = (base: string, db: string) =>
    Object.assign(new URL(base), { pathname: `/${db}` }).href;
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: urlForDb(adminBase, testDb), max: 4 });
  const appPool = new Pool({ connectionString: urlForDb(appBase, testDb), max: 2 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool, appPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pr,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    const applied = await applyMigrations(adminPool);
    assert.ok(applied.includes('0001') && applied.includes('0002'), '0001 and 0002 applied');
    const roleRes = await appPool.query(
      'SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    assert.deepEqual(roleRes.rows[0], { u: 'notnote_app', rolsuper: false, rolbypassrls: false });
    const aq = (sql: string, params: unknown[]) => adminPool.query(sql, params);
    for (const u of ['dl-alice', 'dl-bob', 'dl-outsider']) {
      const uid = resolveStubUserId(u);
      await aq('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
        uid,
        'stub:' + u,
        u,
      ]);
    }
    const wsL = randomUUID();
    const wsV = randomUUID();
    await aq(WS_SQL, [wsL, 'ListWS', 'itl-' + wsL.slice(0, 8)]);
    await aq(MEM_SQL, [wsL, resolveStubUserId('dl-alice')]);
    await aq(WS_SQL, [wsV, 'VictimWS', 'itv-' + wsV.slice(0, 8)]);
    await aq(MEM_SQL, [wsV, resolveStubUserId('dl-bob')]);
    const number = { format: 'plain' };
    const fetch = checkingFetch({ ZetaCount: number, Zulu: number, HiddenNum: number });
    const env = {
      API_PORT: '0',
      DATABASE_URL: urlForDb(appBase, testDb),
      DATABASE_ADMIN_URL: urlForDb(adminBase, testDb),
    };
    const running = runServer({
      env,
      signals,
      stdout: {
        write: (s: string) => {
          out.push(s);
        },
      },
      stderr: {
        write: (s: string) => {
          errs.push(s);
        },
      },
      stopLimitMs: 2_000,
    });
    done = running;
    for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
    assert.ok(url !== '');
    const call = async (m: string, pth: string, subj?: string, b?: unknown) => {
      const headers: Record<string, string> = {};
      if (subj !== undefined) headers['authorization'] = 'Bearer stub:' + subj;
      if (b !== undefined) headers['content-type'] = 'application/json';
      const payload =
        b !== undefined && m !== 'GET' && m !== 'HEAD' ? JSON.stringify(b) : undefined;
      const init = { method: m, headers, ...(payload === undefined ? {} : { body: payload }) };
      const res = await fetch(url + pth, init);
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: res.status, text, json };
    };
    const codeOf = (j: unknown) => (j as { error?: { code?: string } }).error?.code ?? '';
    const props1 = [
      { name: 'Name', type: 'title', position: 0 },
      { name: 'ZetaCount', type: 'number', position: 1 },
      { name: 'Done', type: 'checkbox', position: 2 },
    ];
    const props2 = [
      { name: 'Name', type: 'title', position: 0 },
      { name: 'Zulu', type: 'number', position: 1 },
      { name: 'Active', type: 'checkbox', position: 2 },
    ];
    const empty = await call('GET', dbP(wsL), 'dl-alice');
    assert.equal(empty.status, 200, empty.text);
    assert.deepEqual(empty.json, { databases: [] });
    const cv = await call('POST', dbP(wsV), 'dl-bob', {
      title: 'VictimSecretTitle ' + randomBytes(4).toString('hex'),
      properties: [p('Name', 'title'), p('HiddenNum', 'number')],
    });
    assert.equal(cv.status, 201, cv.text);
    const dV = cv.json as DbShape;
    const c1 = await call('POST', dbP(wsL), 'dl-alice', {
      title: 'ListDB1 ' + randomBytes(3).toString('hex'),
      properties: [p('Name', 'title'), p('ZetaCount', 'number'), p('Done', 'checkbox')],
    });
    assert.equal(c1.status, 201, c1.text);
    const d1 = c1.json as DbShape;
    const c2 = await call('POST', dbP(wsL), 'dl-alice', {
      title: 'ListDB2 ' + randomBytes(3).toString('hex'),
      properties: [p('Name', 'title'), p('Zulu', 'number'), p('Active', 'checkbox')],
    });
    assert.equal(c2.status, 201, c2.text);
    const d2 = c2.json as DbShape;
    assert.notEqual(d1.id, d2.id);
    assert.notEqual(d1.dataSourceId, d2.dataSourceId);
    assert.deepEqual(d1.properties, props1);
    assert.deepEqual(d2.properties, props2);
    const r = await call('GET', dbP(wsL), 'dl-alice');
    assert.equal(r.status, 200, r.text);
    const parsed = r.json as { databases: DbShape[] };
    assert.deepEqual(Object.keys(parsed), ['databases']);
    assert.ok(Array.isArray(parsed.databases));
    assert.equal(parsed.databases.length, 2);
    assert.deepEqual(parsed.databases.map((d) => d.id).sort(), [d1.id, d2.id].sort());
    assert.equal(r.text.includes(dV.title), false);
    assert.equal(r.text.includes(dV.dataSourceId), false);
    const pairs: Array<[DbShape, PropShape[]]> = [
      [d1, props1],
      [d2, props2],
    ];
    for (const [expected, expProps] of pairs) {
      const got = parsed.databases.find((d) => d.id === expected.id);
      assert.ok(got !== undefined);
      assert.deepEqual(Object.keys(got), ['id', 'dataSourceId', 'title', 'properties']);
      assert.equal(got.dataSourceId, expected.dataSourceId);
      assert.equal(got.title, expected.title);
      assert.deepEqual(got.properties, expProps);
      for (const pr of got.properties)
        assert.deepEqual(Object.keys(pr), ['name', 'type', 'position']);
    }
    const rAgain = await call('GET', dbP(wsL), 'dl-alice');
    assert.equal(rAgain.status, 200);
    assert.deepEqual(rAgain.json, parsed);

    const lSecrets = [d1.title, d2.title, d1.id, d2.id, d1.dataSourceId, d2.dataSourceId];
    const o1 = await call('GET', dbP(wsL), 'dl-outsider');
    assert.equal(o1.status, 404, o1.text);
    assert.equal(codeOf(o1.json), 'workspace_not_found');
    for (const s of lSecrets) assert.equal(o1.text.includes(s), false);
    const o2 = await call('GET', dbP(wsV), 'dl-outsider');
    assert.equal(o2.status, 404);
    assert.equal(codeOf(o2.json), 'workspace_not_found');
    for (const s of [dV.title, dV.id, dV.dataSourceId]) assert.equal(o2.text.includes(s), false);
    const bOnL = await call('GET', dbP(wsL), 'dl-bob');
    assert.equal(bOnL.status, 404);
    for (const s of [d1.title, d2.title, d1.id, d2.id]) assert.equal(bOnL.text.includes(s), false);
    const aOnV = await call('GET', dbP(wsV), 'dl-alice');
    assert.equal(aOnV.status, 404);
    for (const s of [dV.title, dV.id, dV.dataSourceId]) assert.equal(aOnV.text.includes(s), false);
    const noWs = await call('GET', dbP(randomUUID()), 'dl-alice');
    assert.equal(noWs.status, 404);
    assert.equal(noWs.text, o1.text);
    const un = await call('GET', dbP(wsL));
    assert.equal(un.status, 401, un.text);
    assert.equal(codeOf(un.json), 'invalid_token');
    for (const s of lSecrets) assert.equal(un.text.includes(s), false);
    const unV = await call('GET', dbP(wsV));
    assert.equal(unV.status, 401);
    assert.equal(unV.text.includes(dV.title), false);
    const after = await call('GET', dbP(wsL), 'dl-alice');
    assert.equal(after.status, 200);
    assert.deepEqual(after.json, parsed);

    signals.emit('SIGTERM');
    assert.equal(await bounded(running, 15_000), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    if (done !== undefined) {
      if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
      await bounded(done, 15_000).catch(() => undefined);
    }
    await Promise.allSettled([appPool.end(), adminPool.end()]);
    try {
      if (createdDb) {
        await maint.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [testDb],
        );
        const deadline = Date.now() + 5_000;
        let remaining = -1;
        while (remaining !== 0 && Date.now() < deadline) {
          remaining = await countSql(maint, CNT + 'pg_stat_activity WHERE datname = $1', [testDb]);
          if (remaining !== 0) await new Promise((r) => setTimeout(r, 25));
        }
        await maint.query('DROP DATABASE IF EXISTS "' + testDb + '"');
        assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
        assert.equal(
          await countSql(maint, CNT + 'pg_stat_activity WHERE datname = $1', [testDb]),
          0,
        );
      }
    } finally {
      await maint.end();
    }
  }
});

test(
  'expanded property types and filter sort matrix over Postgres RLS',
  { timeout: 180_000 },
  async () => {
    const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
    const appBase = process.env['DATABASE_URL'] ?? '';
    assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
    const testDb = 'notnote_api_exp_it_' + randomBytes(6).toString('hex');
    const urlForDb = (base: string, db: string) =>
      Object.assign(new URL(base), { pathname: `/${db}` }).href;
    const maint = new Pool({ connectionString: adminBase, max: 1 });
    const adminPool = new Pool({ connectionString: urlForDb(adminBase, testDb), max: 4 });
    const appPool = new Pool({ connectionString: urlForDb(appBase, testDb), max: 2 });
    const poolErrors: Error[] = [];
    for (const pl of [maint, adminPool, appPool]) pl.on('error', (e: Error) => poolErrors.push(e));
    const signals = new EventEmitter();
    let done: Promise<number> | undefined;
    let createdDb = false;
    const out: string[] = [];
    const errs: string[] = [];
    const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          pr,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
            timer.unref();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    try {
      await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
      createdDb = true;
      const applied = await applyMigrations(adminPool);
      assert.ok(applied.includes('0001') && applied.includes('0002'), '0001 and 0002 applied');
      const aq = (sql: string, params: unknown[]) => adminPool.query(sql, params);
      for (const u of ['ex-alice', 'ex-outsider']) {
        const uid = resolveStubUserId(u);
        await aq('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
          uid,
          'stub:' + u,
          u,
        ]);
      }
      const wsM = randomUUID();
      await aq(WS_SQL, [wsM, 'ExpandWS', 'itx-' + wsM.slice(0, 8)]);
      await aq(MEM_SQL, [wsM, resolveStubUserId('ex-alice')]);
      const env = {
        API_PORT: '0',
        DATABASE_URL: urlForDb(appBase, testDb),
        DATABASE_ADMIN_URL: urlForDb(adminBase, testDb),
      };
      const running = runServer({
        env,
        signals,
        stdout: {
          write: (s: string) => {
            out.push(s);
          },
        },
        stderr: {
          write: (s: string) => {
            errs.push(s);
          },
        },
        stopLimitMs: 2_000,
      });
      done = running;
      for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
        await new Promise((r) => setTimeout(r, 25));
      const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
      assert.ok(url !== '');
      const call = async (m: string, pth: string, subj: string, b?: unknown) => {
        const headers: Record<string, string> = { authorization: 'Bearer stub:' + subj };
        if (b !== undefined) headers['content-type'] = 'application/json';
        const payload = b !== undefined && m !== 'GET' ? JSON.stringify(b) : undefined;
        const init = { method: m, headers, ...(payload === undefined ? {} : { body: payload }) };
        const res = await fetch(url + pth, init);
        const text = await res.text();
        const json: unknown = text === '' ? undefined : JSON.parse(text);
        return { status: res.status, text, json };
      };
      const codeOf = (j: unknown) => (j as { error?: { code?: string } }).error?.code ?? '';
      const allProps = [
        p('Name', 'title'),
        p('Notes', 'text'),
        p('Score', 'number'),
        p('Done', 'checkbox'),
        p('Color', 'select'),
        p('Tags', 'multi_select'),
        p('Stage', 'status'),
        p('Due', 'date'),
        p('Site', 'url'),
        p('Contact', 'email'),
        p('Phone', 'phone'),
      ];
      const cd = await call('POST', dbP(wsM), 'ex-alice', {
        title: 'Expanded',
        properties: allProps,
      });
      assert.equal(cd.status, 201, cd.text);
      const dsId = (cd.json as { dataSourceId: string }).dataSourceId;
      assert.deepEqual(
        (cd.json as { properties: Array<{ position: number }> }).properties.map((x) => x.position),
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      );
      const rpM = rp(wsM, dsId);
      const baseVals = {
        Done: true,
        Site: 'https://example.com/item',
        Contact: 'person@example.com',
        Phone: '+62 811 12345',
      };
      const inputs: Array<Record<string, unknown>> = [
        {
          ...baseVals,
          Name: 'RowA',
          Notes: '100%',
          Score: 2,
          Color: 'red',
          Tags: [],
          Stage: 'Todo',
          Due: '2028-02-29',
        },
        {
          ...baseVals,
          Name: 'RowB',
          Notes: '1000',
          Score: 10,
          Color: 'blue',
          Tags: ['a'],
          Stage: 'Doing',
          Due: '2026-05-01',
        },
        {
          ...baseVals,
          Name: 'RowC',
          Notes: 'plain',
          Score: 30,
          Color: 'red',
          Tags: ['a', 'b'],
          Stage: 'Done',
          Due: '2026-12-31',
        },
        { Name: 'RowD', Notes: 'other' },
      ];
      const rowIds: string[] = [];
      for (const [i, values] of inputs.entries()) {
        const ar = await call('POST', rpM, 'ex-alice', { values });
        assert.equal(ar.status, 201, ar.text);
        const row = ar.json as RowDto;
        assert.deepEqual(row.values, values);
        rowIds.push(row.id);
        const saved = (await aq('SELECT values FROM rows WHERE id = $1', [row.id])).rows[0]
          ?.values as Record<string, unknown>;
        assert.deepEqual(saved, values);
        assert.equal(saved['Name'], inputs[i]?.['Name']);
      }
      const rowCountSql = CNT + 'rows WHERE workspace_id = $1';
      const pageCountSql = CNT + "pages WHERE workspace_id = $1 AND kind = 'database_row'";
      const rowsBeforeBad = await countSql(adminPool, rowCountSql, [wsM]);
      const pagesBeforeBad = await countSql(adminPool, pageCountSql, [wsM]);
      assert.equal(rowsBeforeBad, 4);
      const badInserts: Array<Record<string, unknown>> = [
        { ...baseVals, Name: 'Bad1', Site: 'javascript:alert(1)' },
        { ...baseVals, Name: 'Bad2', Due: '2026-02-30' },
        { ...baseVals, Name: 'Bad3', Contact: 'bad@@x' },
        { ...baseVals, Name: 'Bad4', Tags: ['dup', 'dup'] },
        { ...baseVals, Name: 'Bad5', Color: '   ' },
      ];
      for (const values of badInserts) {
        const r = await call('POST', rpM, 'ex-alice', { values });
        assert.equal(r.status, 400, r.text);
        assert.equal(codeOf(r.json), 'invalid_body');
      }
      assert.equal(await countSql(adminPool, rowCountSql, [wsM]), rowsBeforeBad);
      assert.equal(await countSql(adminPool, pageCountSql, [wsM]), pagesBeforeBad);

      const getRows = async (search: string) => {
        const r = await call('GET', rpM + search, 'ex-alice');
        assert.equal(r.status, 200, r.text);
        return rowsOf(r.json);
      };
      const scoresOf = (rs: RowDto[]) => rs.map((r) => r.values['Score']);
      const qGte5 = new URLSearchParams({
        filterProp: 'Score',
        op: 'gte',
        value: '5',
        sortProp: 'Score',
        order: 'asc',
      }).toString();
      const gte5 = await getRows('?' + qGte5);
      assert.deepEqual(scoresOf(gte5), [10, 30]);
      for (const r of gte5) assert.equal(typeof r.values['Score'], 'number');

      const qGte2 = new URLSearchParams({
        filterProp: 'Score',
        op: 'gte',
        value: '2',
        sortProp: 'Score',
        order: 'asc',
      }).toString();
      assert.deepEqual(scoresOf(await getRows('?' + qGte2)), [2, 10, 30]);
      const qSortDesc = new URLSearchParams({ sortProp: 'Score', order: 'desc' }).toString();
      assert.deepEqual(scoresOf(await getRows('?' + qSortDesc)), [30, 10, 2, undefined]);
      const qSortAscNoFilter = new URLSearchParams({ sortProp: 'Score', order: 'asc' }).toString();
      assert.deepEqual(scoresOf(await getRows('?' + qSortAscNoFilter)), [2, 10, 30, undefined]);

      const pctRows = await getRows(
        '?filterProp=Notes&op=contains&value=' + encodeURIComponent('100%'),
      );
      assert.deepEqual(
        pctRows.map((r) => r.values['Notes']),
        ['100%'],
      );
      assert.equal(pctRows[0]?.id, rowIds[0]);

      const stageEq = await getRows('?filterProp=Stage&op=eq&value=' + encodeURIComponent('Todo'));
      assert.deepEqual(
        stageEq.map((r) => r.values['Stage']),
        ['Todo'],
      );
      assert.equal(stageEq[0]?.id, rowIds[0]);

      const stageBad = await call(
        'GET',
        rpM + '?filterProp=Stage&op=contains&value=To',
        'ex-alice',
      );
      assert.equal(stageBad.status, 400, stageBad.text);
      assert.equal(codeOf(stageBad.json), 'invalid_query');

      const tagsEmpty = await getRows('?filterProp=Tags&op=is_empty');
      assert.deepEqual(tagsEmpty.map((r) => r.id).sort(), [rowIds[0], rowIds[3]].sort());
      const tagsNotEmpty = await getRows('?filterProp=Tags&op=is_not_empty');
      assert.deepEqual(tagsNotEmpty.map((r) => r.id).sort(), [rowIds[1], rowIds[2]].sort());

      const literalInj = await getRows(
        '?filterProp=Notes&op=contains&value=' + encodeURIComponent("x' OR '1'='1"),
      );
      assert.deepEqual(literalInj, []);

      const outsider = await call('GET', rpM + '?' + qGte5, 'ex-outsider');
      assert.ok(outsider.status < 200 || outsider.status >= 300);
      assert.equal(outsider.status, 404);
      for (const id of rowIds) assert.equal(outsider.text.includes(id), false);

      signals.emit('SIGTERM');
      assert.equal(await bounded(running, 15_000), 0);
      done = undefined;
      assert.deepEqual(errs, []);
      assert.deepEqual(poolErrors, []);
    } finally {
      if (done !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        await bounded(done, 15_000).catch(() => undefined);
      }
      await Promise.allSettled([appPool.end(), adminPool.end()]);
      try {
        if (createdDb) {
          await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
        }
      } finally {
        assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
        assert.equal(
          await countSql(maint, CNT + 'pg_stat_activity WHERE datname = $1', [testDb]),
          0,
        );
        await maint.end();
      }
    }
  },
);

test('database views CRUD over Postgres RLS', { timeout: 180_000 }, async () => {
  type ViewShape = {
    id: string;
    dataSourceId: string;
    name: string;
    config: {
      filters: Array<{ prop: string; op: string; value?: string }>;
      sorts: Array<{ prop: string; order: string }>;
    };
    position: number;
  };
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_views_it_' + randomBytes(6).toString('hex');
  const urlForDb = (base: string, db: string) =>
    Object.assign(new URL(base), { pathname: `/${db}` }).href;
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: urlForDb(adminBase, testDb), max: 4 });
  const appPool = new Pool({ connectionString: urlForDb(appBase, testDb), max: 2 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool, appPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pr,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    const applied = await applyMigrations(adminPool);
    assert.ok(applied.includes('0001') && applied.includes('0002'), '0001 and 0002 applied');
    const roleRes = await appPool.query(
      'SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    assert.deepEqual(roleRes.rows[0], { u: 'notnote_app', rolsuper: false, rolbypassrls: false });
    const aq = (sql: string, params: unknown[]) => adminPool.query(sql, params);
    for (const u of ['vw-alice', 'vw-outsider']) {
      const uid = resolveStubUserId(u);
      await aq('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
        uid,
        'stub:' + u,
        u,
      ]);
    }
    const ws = randomUUID();
    await aq(WS_SQL, [ws, 'ViewsWS', 'itv-' + ws.slice(0, 8)]);
    await aq(MEM_SQL, [ws, resolveStubUserId('vw-alice')]);
    const env = {
      API_PORT: '0',
      DATABASE_URL: urlForDb(appBase, testDb),
      DATABASE_ADMIN_URL: urlForDb(adminBase, testDb),
    };
    const running = runServer({
      env,
      signals,
      stdout: {
        write: (s: string) => {
          out.push(s);
        },
      },
      stderr: {
        write: (s: string) => {
          errs.push(s);
        },
      },
      stopLimitMs: 2_000,
    });
    done = running;
    for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
    assert.ok(url !== '');
    const call = async (m: string, pth: string, subj?: string, b?: unknown) => {
      const headers: Record<string, string> = {};
      if (subj !== undefined) headers['authorization'] = 'Bearer stub:' + subj;
      if (b !== undefined) headers['content-type'] = 'application/json';
      const payload =
        b !== undefined && m !== 'GET' && m !== 'HEAD' ? JSON.stringify(b) : undefined;
      const init = { method: m, headers, ...(payload === undefined ? {} : { body: payload }) };
      const res = await fetch(url + pth, init);
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: res.status, text, json };
    };
    const codeOf = (j: unknown) => (j as { error?: { code?: string } }).error?.code ?? '';
    const vp = (ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}/views`;
    const vpOne = (ds: string, v: string) => `${vp(ds)}/${v}`;
    const props = [
      p('Name', 'title'),
      p('Notes', 'text'),
      p('Score', 'number'),
      p('Done', 'checkbox'),
    ];
    const cA = await call('POST', dbP(ws), 'vw-alice', { title: 'ViewsDB1', properties: props });
    assert.equal(cA.status, 201, cA.text);
    const dsA = (cA.json as { dataSourceId: string }).dataSourceId;
    const cB = await call('POST', dbP(ws), 'vw-alice', { title: 'ViewsDB2', properties: props });
    assert.equal(cB.status, 201, cB.text);
    const dsB = (cB.json as { dataSourceId: string }).dataSourceId;
    assert.notEqual(dsA, dsB);

    const cfg1 = {
      filters: [
        { prop: 'Score', op: 'gte', value: '5' },
        { prop: 'Done', op: 'eq', value: 'true' },
      ],
      sorts: [{ prop: 'Name', order: 'asc' }],
    };
    const p1 = await call('POST', vp(dsA), 'vw-alice', { name: '  Active  ', config: cfg1 });
    assert.equal(p1.status, 201, p1.text);
    const v1 = p1.json as ViewShape;
    assert.equal(v1.position, 0);
    assert.equal(v1.name, 'Active');
    assert.equal(v1.dataSourceId, dsA);
    assert.deepEqual(v1.config, { ...cfg1, ...TABLE });
    const p2 = await call('POST', vp(dsA), 'vw-alice', { name: 'Second' });
    assert.equal(p2.status, 201, p2.text);
    const v2 = p2.json as ViewShape;
    assert.equal(v2.position, 1);
    assert.deepEqual(v2.config, { filters: [], sorts: [], ...TABLE });

    const list1 = await call('GET', vp(dsA), 'vw-alice');
    assert.equal(list1.status, 200, list1.text);
    const listed1 = (list1.json as { views: ViewShape[] }).views;
    assert.deepEqual(
      listed1.map((v) => v.id),
      [v1.id, v2.id],
    );
    assert.deepEqual(
      listed1.map((v) => v.position),
      [0, 1],
    );

    const uKeep = await call('PUT', vpOne(dsA, v1.id), 'vw-alice', { name: 'Renamed active' });
    assert.equal(uKeep.status, 200, uKeep.text);
    const vuKeep = uKeep.json as ViewShape;
    assert.equal(vuKeep.name, 'Renamed active');
    assert.deepEqual(vuKeep.config, { ...cfg1, ...TABLE });
    assert.equal(vuKeep.position, 0);
    assert.deepEqual(
      (await aq('SELECT config FROM views WHERE id = $1', [v1.id])).rows[0]?.config,
      cfg1,
    );

    const cfg2 = {
      filters: [{ prop: 'Notes', op: 'contains', value: 'keep' }],
      sorts: [{ prop: 'Score', order: 'desc' }],
    };
    const uRepl = await call('PUT', vpOne(dsA, v1.id), 'vw-alice', {
      name: 'Renamed active',
      config: cfg2,
    });
    assert.equal(uRepl.status, 200, uRepl.text);
    assert.deepEqual((uRepl.json as ViewShape).config, { ...cfg2, ...TABLE });
    const savedCfg = (await aq('SELECT config FROM views WHERE id = $1', [v1.id])).rows[0]
      ?.config as ViewShape['config'];
    assert.deepEqual(savedCfg, cfg2);
    assert.ok(Array.isArray(savedCfg.filters) && Array.isArray(savedCfg.sorts));
    assert.deepEqual(savedCfg.filters, [{ prop: 'Notes', op: 'contains', value: 'keep' }]);
    assert.deepEqual(savedCfg.sorts, [{ prop: 'Score', order: 'desc' }]);

    const dupPost = await call('POST', vp(dsA), 'vw-alice', { name: ' Renamed active ' });
    assert.equal(dupPost.status, 409, dupPost.text);
    assert.equal(codeOf(dupPost.json), 'view_name_conflict');
    const dupPut = await call('PUT', vpOne(dsA, v2.id), 'vw-alice', { name: 'Renamed active' });
    assert.equal(dupPut.status, 409, dupPut.text);
    assert.equal(codeOf(dupPut.json), 'view_name_conflict');
    assert.equal(
      (await aq('SELECT name FROM views WHERE id = $1', [v2.id])).rows[0]?.name,
      'Second',
    );

    const listB = await call('GET', vp(dsB), 'vw-alice');
    assert.equal(listB.status, 200, listB.text);
    assert.deepEqual(listB.json, { views: [] });
    const crossPut = await call('PUT', vpOne(dsB, v1.id), 'vw-alice', { name: 'Cross DS hijack' });
    assert.equal(crossPut.status, 404, crossPut.text);
    assert.equal(codeOf(crossPut.json), 'view_not_found');
    const afterCross = (await aq('SELECT name, data_source_id FROM views WHERE id = $1', [v1.id]))
      .rows[0];
    assert.equal(afterCross?.name, 'Renamed active');
    assert.equal(afterCross?.data_source_id, dsA);
    const crossDel = await call('DELETE', vpOne(dsB, v1.id), 'vw-alice');
    assert.equal(crossDel.status, 404, crossDel.text);
    assert.equal(codeOf(crossDel.json), 'view_not_found');
    assert.equal(
      (await aq('SELECT count(*)::int AS n FROM views WHERE id = $1', [v1.id])).rows[0]?.n,
      1,
    );

    const nonMemGet = await call('GET', vp(dsA), 'vw-outsider');
    assert.equal(nonMemGet.status, 404, nonMemGet.text);
    assert.equal(codeOf(nonMemGet.json), 'workspace_not_found');
    assert.equal(nonMemGet.text.includes(v1.id), false);
    const nonMemPost = await call('POST', vp(dsA), 'vw-outsider', { name: 'Outsider view' });
    assert.equal(nonMemPost.status, 404, nonMemPost.text);
    assert.equal(codeOf(nonMemPost.json), 'workspace_not_found');

    const del = await call('DELETE', vpOne(dsA, v2.id), 'vw-alice');
    assert.equal(del.status, 204, del.text);
    assert.equal(del.text, '');
    const goneCnt = await aq('SELECT count(*)::int AS n FROM views WHERE id = $1', [v2.id]);
    assert.equal(goneCnt.rows[0]?.n, 0);
    const afterDelList = await call('GET', vp(dsA), 'vw-alice');
    assert.equal(afterDelList.status, 200);
    assert.equal((afterDelList.json as { views: ViewShape[] }).views.length, 1);

    const raceName = 'Race view ' + randomBytes(4).toString('hex');
    const raceResults = await Promise.all([
      call('POST', vp(dsA), 'vw-alice', { name: raceName }),
      call('POST', vp(dsA), 'vw-alice', { name: raceName }),
    ]);
    const statuses = raceResults.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 409], raceResults.map((r) => r.text).join(' | '));
    const conflictRes = raceResults.find((r) => r.status === 409);
    assert.ok(conflictRes !== undefined);
    assert.equal(codeOf(conflictRes.json), 'view_name_conflict');
    const raceCount = await aq(
      'SELECT count(*)::int AS n FROM views WHERE workspace_id = $1 AND data_source_id = $2 AND name = $3',
      [ws, dsA, raceName],
    );
    assert.equal(raceCount.rows[0]?.n, 1);
    const positions = (
      await aq(
        'SELECT position FROM views WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY position ASC',
        [ws, dsA],
      )
    ).rows.map((r) => Number(r.position));
    assert.deepEqual(positions, [0, 1]);

    const countViewsA = async (): Promise<number> =>
      Number(
        (
          await aq(
            'SELECT count(*)::int AS n FROM views WHERE workspace_id = $1 AND data_source_id = $2',
            [ws, dsA],
          )
        ).rows[0]?.n,
      );
    const rawCall = async (m: string, pth: string, rawBody: string) => {
      const res = await fetch(url + pth, {
        method: m,
        headers: { authorization: 'Bearer stub:vw-alice', 'content-type': 'application/json' },
        body: rawBody,
      });
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: res.status, text, json };
    };
    const beforeBadCount = await countViewsA();
    const badPostBodies = [
      '{"name":"Bad NUL","config":{"filters":[{"prop":"Notes","op":"contains","value":"bad\\u0000value"}]}}',
      '{"name":"Bad high surrogate","config":{"filters":[{"prop":"Notes","op":"contains","value":"bad\\ud800"}]}}',
      '{"name":"Bad low surrogate","config":{"filters":[{"prop":"Notes","op":"eq","value":"\\udc00tail"}]}}',
    ];
    for (const rawBody of badPostBodies) {
      const r = await rawCall('POST', vp(dsA), rawBody);
      assert.equal(r.status, 400, r.text);
      assert.equal(codeOf(r.json), 'invalid_body');
    }
    const badJsValues = ['js\0nul', 'js\ud800lone', 'js\udc00lone'];
    for (const [i, value] of badJsValues.entries()) {
      const r = await call('POST', vp(dsA), 'vw-alice', {
        name: 'JS invalid ' + i,
        config: { filters: [{ prop: 'Notes', op: 'contains', value }] },
      });
      assert.equal(r.status, 400, r.text);
      assert.equal(codeOf(r.json), 'invalid_body');
    }
    const badPut = await rawCall(
      'PUT',
      vpOne(dsA, v1.id),
      '{"name":"Must not persist","config":{"filters":[{"prop":"Notes","op":"contains","value":"bad\\ud800"}]}}',
    );
    assert.equal(badPut.status, 400, badPut.text);
    assert.equal(codeOf(badPut.json), 'invalid_body');
    assert.equal(await countViewsA(), beforeBadCount);
    const afterBadPutRow = (await aq('SELECT name, config FROM views WHERE id = $1', [v1.id]))
      .rows[0];
    assert.equal(afterBadPutRow?.name, 'Renamed active');
    assert.deepEqual(afterBadPutRow?.config, cfg2);

    const emojiValue = 'valid emoji \u{1F600} ok';
    const emojiPost = await call('POST', vp(dsA), 'vw-alice', {
      name: 'Emoji config view',
      config: { filters: [{ prop: 'Notes', op: 'contains', value: emojiValue }] },
    });
    assert.equal(emojiPost.status, 201, emojiPost.text);
    const emojiView = emojiPost.json as ViewShape;
    assert.deepEqual(emojiView.config.filters, [
      { prop: 'Notes', op: 'contains', value: emojiValue },
    ]);
    const emojiSaved = (await aq('SELECT config FROM views WHERE id = $1', [emojiView.id])).rows[0]
      ?.config as ViewShape['config'];
    assert.equal(emojiSaved.filters[0]?.value, emojiValue);
    const emojiDel = await call('DELETE', vpOne(dsA, emojiView.id), 'vw-alice');
    assert.equal(emojiDel.status, 204, emojiDel.text);

    const legacyConfig1 = { filters: [], sorts: [], meta: 1 };
    const legacyConfig2 = { filters: [{ prop: 'Notes', op: 'eq', value: 42 }], meta: 'keep-me' };
    const insLegacy1 = await aq(
      'INSERT INTO views (workspace_id, data_source_id, name, config, position) VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING id',
      [ws, dsA, 'Legacy one', JSON.stringify(legacyConfig1), 50],
    );
    const legacyId1 = String(insLegacy1.rows[0]?.id).toLowerCase();
    const insLegacy2 = await aq(
      'INSERT INTO views (workspace_id, data_source_id, name, config, position) VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING id',
      [ws, dsA, 'Legacy two', JSON.stringify(legacyConfig2), 51],
    );
    const legacyId2 = String(insLegacy2.rows[0]?.id).toLowerCase();

    const uLeg1 = await call('PUT', vpOne(dsA, legacyId1), 'vw-alice', {
      name: 'Legacy one renamed',
    });
    assert.equal(uLeg1.status, 200, uLeg1.text);
    assert.deepEqual((uLeg1.json as { config: unknown }).config, { ...legacyConfig1, ...TABLE });
    assert.deepEqual(
      (await aq('SELECT config FROM views WHERE id = $1', [legacyId1])).rows[0]?.config,
      legacyConfig1,
    );

    const uLeg2 = await call('PUT', vpOne(dsA, legacyId2), 'vw-alice', {
      name: 'Legacy two renamed',
    });
    assert.equal(uLeg2.status, 200, uLeg2.text);
    assert.deepEqual((uLeg2.json as { config: unknown }).config, { ...legacyConfig2, ...TABLE });
    assert.deepEqual(
      (await aq('SELECT config FROM views WHERE id = $1', [legacyId2])).rows[0]?.config,
      legacyConfig2,
    );
    const listWithLegacy = await call('GET', vp(dsA), 'vw-alice');
    assert.equal(listWithLegacy.status, 200, listWithLegacy.text);
    const listedLegacy = (listWithLegacy.json as { views: Array<{ id: string; config: unknown }> })
      .views;
    assert.deepEqual(listedLegacy.find((v) => v.id === legacyId1)?.config, {
      ...legacyConfig1,
      ...TABLE,
    });
    assert.deepEqual(listedLegacy.find((v) => v.id === legacyId2)?.config, {
      ...legacyConfig2,
      ...TABLE,
    });

    const rawLargeNumberConfig =
      '{"filters":[{"prop":"Score","op":"gt","value":123456789012345678901234567890}],"sorts":[],"huge":1e400}';
    const insLarge = await aq(
      'INSERT INTO views (workspace_id, data_source_id, name, config, position) VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING id',
      [ws, dsA, 'Large number view', rawLargeNumberConfig, 52],
    );
    const largeId = String(insLarge.rows[0]?.id).toLowerCase();
    const beforeLargeRaw = (
      await aq('SELECT config::text AS raw FROM views WHERE id = $1', [largeId])
    ).rows[0]?.raw as string;
    const jsParsedLarge = JSON.parse(beforeLargeRaw) as {
      huge: number;
      filters: Array<{ value: number }>;
    };
    assert.equal(jsParsedLarge.huge, Infinity);
    assert.equal(jsParsedLarge.filters[0]?.value, 1.2345678901234568e29);
    const buggyReserializedRaw = (
      await aq('SELECT $1::jsonb::text AS raw', [JSON.stringify(jsParsedLarge)])
    ).rows[0]?.raw as string;
    assert.notEqual(beforeLargeRaw, buggyReserializedRaw);

    const uLarge = await call('PUT', vpOne(dsA, largeId), 'vw-alice', {
      name: 'Large number renamed',
    });
    assert.equal(uLarge.status, 200, uLarge.text);
    assert.equal((uLarge.json as ViewShape).name, 'Large number renamed');
    assert.ok(uLarge.text.includes('123456789012345678901234567890'), uLarge.text);
    assert.equal(uLarge.text.includes('1.2345678901234568e+29'), false, uLarge.text);
    const afterLarge = (
      await aq(
        "SELECT config::text AS raw, config = $2::jsonb AS unchanged, (($3::jsonb -> 'config') - 'layout')::text AS http_raw, (($3::jsonb -> 'config') - 'layout') = config AS http_unchanged FROM views WHERE id = $1",
        [largeId, rawLargeNumberConfig, uLarge.text],
      )
    ).rows[0];
    assert.equal(afterLarge?.unchanged, true);
    assert.equal(afterLarge?.raw, beforeLargeRaw);
    assert.notEqual(afterLarge?.raw, buggyReserializedRaw);
    assert.equal(afterLarge?.http_unchanged, true, uLarge.text);
    assert.equal(afterLarge?.http_raw, beforeLargeRaw, uLarge.text);
    assert.deepEqual((uLarge.json as { config: unknown }).config, {
      ...(JSON.parse(beforeLargeRaw) as object),
      ...TABLE,
    });
    const listLarge = await call('GET', vp(dsA), 'vw-alice');
    assert.equal(listLarge.status, 200, listLarge.text);
    assert.ok(listLarge.text.includes('123456789012345678901234567890'), listLarge.text);
    const listedLarge = (
      listLarge.json as { views: Array<{ id: string; config: unknown }> }
    ).views.find((v) => v.id === largeId);
    assert.ok(listedLarge !== undefined);
    assert.deepEqual(listedLarge.config, (uLarge.json as { config: unknown }).config);

    signals.emit('SIGTERM');
    assert.equal(await bounded(running, 15_000), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    if (done !== undefined) {
      if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
      await bounded(done, 15_000).catch(() => undefined);
    }
    await Promise.allSettled([appPool.end(), adminPool.end()]);
    try {
      if (createdDb) {
        await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
      }
    } finally {
      assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
      assert.equal(await countSql(maint, CNT + 'pg_stat_activity WHERE datname = $1', [testDb]), 0);
      await maint.end();
    }
  }
});

test('database row update and delete over Postgres RLS', { timeout: 120_000 }, async () => {
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_rowmut_it_' + randomBytes(6).toString('hex');
  const urlForDb = (base: string, db: string) =>
    Object.assign(new URL(base), { pathname: '/' + db }).href;
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: urlForDb(adminBase, testDb), max: 4 });
  const appPool = new Pool({ connectionString: urlForDb(appBase, testDb), max: 2 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool, appPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pr,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
    const aq = (sql: string, params: unknown[]) => adminPool.query(sql, params);
    for (const u of ['rm-alice', 'rm-outsider']) {
      const uid = resolveStubUserId(u);
      await aq('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
        uid,
        'stub:' + u,
        u,
      ]);
    }
    const ws = randomUUID();
    await aq(WS_SQL, [ws, 'RowMutWS', 'itrm-' + ws.slice(0, 8)]);
    await aq(MEM_SQL, [ws, resolveStubUserId('rm-alice')]);
    const env = {
      API_PORT: '0',
      DATABASE_URL: urlForDb(appBase, testDb),
      DATABASE_ADMIN_URL: urlForDb(adminBase, testDb),
    };
    const running = runServer({
      env,
      signals,
      stdout: {
        write: (s: string) => {
          out.push(s);
        },
      },
      stderr: {
        write: (s: string) => {
          errs.push(s);
        },
      },
      stopLimitMs: 2_000,
    });
    done = running;
    for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
    assert.ok(url !== '', 'server should listen on ephemeral port');
    const call = async (m: string, pth: string, subj?: string, b?: unknown) => {
      const headers: Record<string, string> = {};
      if (subj !== undefined) headers['authorization'] = 'Bearer stub:' + subj;
      if (b !== undefined) headers['content-type'] = 'application/json';
      const payload =
        b !== undefined && m !== 'GET' && m !== 'HEAD' ? JSON.stringify(b) : undefined;
      const init = { method: m, headers, ...(payload === undefined ? {} : { body: payload }) };
      const res = await fetch(url + pth, init);
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: res.status, headers: res.headers, text, json };
    };
    const codeOf = (j: unknown) => (j as { error?: { code?: string } }).error?.code ?? '';
    const props = [p('Name', 'title'), p('Score', 'number'), p('Stage', 'select')];
    const itemPath = (ds: string, id: string) => `${rp(ws, ds)}/${id}`;
    const sqlRowValues = async (id: string) =>
      (await aq('SELECT values FROM rows WHERE id = $1', [id])).rows[0]?.values as
        Record<string, unknown> | undefined;
    const sqlPageTitle = async (id: string) =>
      (await aq('SELECT title FROM pages WHERE id = $1', [id])).rows[0]?.title;
    const countRowsById = (id: string) => countSql(adminPool, CNT + 'rows WHERE id = $1', [id]);
    const countPagesById = (id: string) => countSql(adminPool, CNT + 'pages WHERE id = $1', [id]);

    const c1 = await call('POST', dbP(ws), 'rm-alice', { title: 'Tasks A', properties: props });
    assert.equal(c1.status, 201, c1.text);
    const ds1 = (c1.json as { dataSourceId: string }).dataSourceId;
    const c2 = await call('POST', dbP(ws), 'rm-alice', { title: 'Tasks B', properties: props });
    assert.equal(c2.status, 201, c2.text);
    const ds2 = (c2.json as { dataSourceId: string }).dataSourceId;
    assert.notEqual(ds1, ds2);

    const ar1 = await call('POST', rp(ws, ds1), 'rm-alice', {
      values: { Name: 'First', Score: 10, Stage: 'Todo' },
    });
    assert.equal(ar1.status, 201, ar1.text);
    const row1 = ar1.json as RowDto;
    const ar2 = await call('POST', rp(ws, ds1), 'rm-alice', {
      values: { Name: 'Second', Score: 20, Stage: 'Todo' },
    });
    assert.equal(ar2.status, 201, ar2.text);
    const row2 = ar2.json as RowDto;

    const u1 = await call('PATCH', itemPath(ds1, row1.id), 'rm-alice', { values: { Score: 50 } });
    assert.equal(u1.status, 200, u1.text);
    const u1Dto = u1.json as RowDto;
    assert.deepEqual(u1Dto.values, { Name: 'First', Score: 50, Stage: 'Todo' });
    assert.equal(u1Dto.id, row1.id);
    assert.equal(u1Dto.pageId.toLowerCase(), row1.pageId.toLowerCase());
    assert.deepEqual(await sqlRowValues(row1.id), {
      Name: 'First',
      Score: 50,
      Stage: 'Todo',
    });
    assert.equal(await sqlPageTitle(row1.pageId), 'First');

    const u2 = await call('PATCH', itemPath(ds1, row1.id), 'rm-alice', {
      values: { Name: 'New title' },
    });
    assert.equal(u2.status, 200, u2.text);
    assert.deepEqual((u2.json as RowDto).values, { Name: 'New title', Score: 50, Stage: 'Todo' });
    assert.equal(await sqlPageTitle(row1.pageId), 'New title');
    assert.deepEqual(await sqlRowValues(row1.id), {
      Name: 'New title',
      Score: 50,
      Stage: 'Todo',
    });

    const badPatch = await call('PATCH', itemPath(ds1, row1.id), 'rm-alice', {
      values: { Score: 'bad' },
    });
    assert.equal(badPatch.status, 400, badPatch.text);
    assert.equal(codeOf(badPatch.json), 'invalid_body');
    assert.deepEqual(await sqlRowValues(row1.id), {
      Name: 'New title',
      Score: 50,
      Stage: 'Todo',
    });
    assert.equal(await sqlPageTitle(row1.pageId), 'New title');

    const crossPatch = await call('PATCH', itemPath(ds2, row1.id), 'rm-alice', {
      values: { Score: 77 },
    });
    assert.equal(crossPatch.status, 404, crossPatch.text);
    assert.equal(codeOf(crossPatch.json), 'row_not_found');
    const crossDel = await call('DELETE', itemPath(ds2, row1.id), 'rm-alice');
    assert.equal(crossDel.status, 404, crossDel.text);
    assert.equal(codeOf(crossDel.json), 'row_not_found');
    assert.equal(await countRowsById(row1.id), 1);
    assert.equal(await countPagesById(row1.pageId), 1);

    const nonMemGet = await call('GET', rp(ws, ds1), 'rm-outsider');
    const nonMemPatch = await call('PATCH', itemPath(ds1, row1.id), 'rm-outsider', {
      values: { Score: 1 },
    });
    const nonMemDel = await call('DELETE', itemPath(ds1, row1.id), 'rm-outsider');
    assert.equal(nonMemPatch.status, nonMemGet.status);
    assert.equal(nonMemDel.status, nonMemGet.status);
    assert.equal(nonMemPatch.status, 404);
    assert.equal(nonMemDel.status, 404);

    const noAuthPatch = await call('PATCH', itemPath(ds1, row1.id), undefined, {
      values: { Score: 1 },
    });
    const noAuthDel = await call('DELETE', itemPath(ds1, row1.id));
    assert.equal(noAuthPatch.status, 401);
    assert.equal(noAuthDel.status, 401);
    const badIdPatch = await call('PATCH', itemPath(ds1, 'not-uuid'), 'rm-alice', {
      values: { Score: 1 },
    });
    const badIdDel = await call('DELETE', itemPath(ds1, 'not-uuid'), 'rm-alice');
    assert.equal(badIdPatch.status, 400);
    assert.equal(badIdDel.status, 400);
    const postItem = await call('POST', itemPath(ds1, row1.id), 'rm-alice', {
      values: { Score: 1 },
    });
    assert.equal(postItem.status, 405);
    assert.equal(postItem.headers.get('allow'), 'GET, PATCH, DELETE');

    const firstPair = await Promise.all([
      call('PATCH', itemPath(ds1, row2.id), 'rm-alice', { values: { Score: 99 } }),
      call('PATCH', itemPath(ds1, row2.id), 'rm-alice', { values: { Stage: 'Doing' } }),
    ]);
    assert.deepEqual(
      firstPair.map((r) => r.status),
      [200, 200],
      firstPair.map((r) => r.text).join(' | '),
    );
    assert.deepEqual(await sqlRowValues(row2.id), {
      Name: 'Second',
      Score: 99,
      Stage: 'Doing',
    });

    for (let round = 1; round <= 10; round += 1) {
      const pair = await Promise.all([
        call('PATCH', itemPath(ds1, row2.id), 'rm-alice', {
          values: { Score: 1000 + round },
        }),
        call('PATCH', itemPath(ds1, row2.id), 'rm-alice', {
          values: { Stage: 'Stage ' + String(round) },
        }),
      ]);
      assert.deepEqual(
        pair.map((r) => r.status),
        [200, 200],
        pair.map((r) => r.text).join(' | '),
      );
      assert.deepEqual(await sqlRowValues(row2.id), {
        Name: 'Second',
        Score: 1000 + round,
        Stage: 'Stage ' + String(round),
      });
    }

    const del1 = await call('DELETE', itemPath(ds1, row1.id), 'rm-alice');
    assert.equal(del1.status, 204, del1.text);
    assert.equal(del1.text, '');
    assert.equal(await countRowsById(row1.id), 0);
    assert.equal(await countPagesById(row1.pageId), 0);
    const afterDelPatch = await call('PATCH', itemPath(ds1, row1.id), 'rm-alice', {
      values: { Score: 5 },
    });
    assert.equal(afterDelPatch.status, 404);
    assert.equal(codeOf(afterDelPatch.json), 'row_not_found');
    const afterDelDelete = await call('DELETE', itemPath(ds1, row1.id), 'rm-alice');
    assert.equal(afterDelDelete.status, 404);
    assert.equal(codeOf(afterDelDelete.json), 'row_not_found');
    const listAfterDel = await call('GET', rp(ws, ds1), 'rm-alice');
    assert.equal(listAfterDel.status, 200);
    assert.deepEqual(
      rowsOf(listAfterDel.json).map((r) => r.id),
      [row2.id],
    );

    const childRes = await call('POST', `/v1/workspaces/${ws}/pages`, 'rm-alice', {
      title: 'Child under row2',
      parentId: row2.pageId,
    });
    assert.equal(childRes.status, 201, childRes.text);
    const childId = String((childRes.json as { id: string }).id);

    const nonLeafDel = await call('DELETE', itemPath(ds1, row2.id), 'rm-alice');
    assert.ok(nonLeafDel.status >= 400 && nonLeafDel.status < 500, nonLeafDel.text);
    assert.equal(nonLeafDel.status, 409);
    assert.equal(codeOf(nonLeafDel.json), 'page_has_children');
    assert.equal(nonLeafDel.text.includes('23503'), false);
    assert.equal(await countRowsById(row2.id), 1);
    assert.equal(await countPagesById(row2.pageId), 1);
    assert.equal(await countPagesById(childId), 1);
    assert.equal(
      await countSql(adminPool, CNT + 'page_ancestors WHERE ancestor_id = $1', [row2.pageId]),
      1,
    );

    const delChild = await call('DELETE', `/v1/pages/${childId}`, 'rm-alice');
    assert.equal(delChild.status, 204, delChild.text);
    assert.equal(
      await countSql(adminPool, CNT + 'page_ancestors WHERE ancestor_id = $1', [row2.pageId]),
      0,
    );
    const leafDelRow2 = await call('DELETE', itemPath(ds1, row2.id), 'rm-alice');
    assert.equal(leafDelRow2.status, 204, leafDelRow2.text);
    assert.equal(await countRowsById(row2.id), 0);
    assert.equal(await countPagesById(row2.pageId), 0);

    signals.emit('SIGTERM');
    assert.equal(await bounded(running, 15_000), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    try {
      if (done !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        assert.equal(await bounded(done, 15_000), 0);
      }
    } finally {
      try {
        await Promise.all([appPool.end(), adminPool.end()]);
      } finally {
        try {
          if (createdDb) {
            await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
          }
          assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
          assert.equal(
            await countSql(maint, CNT + 'pg_stat_activity WHERE datname = $1', [testDb]),
            0,
          );
        } finally {
          await maint.end();
        }
      }
    }
  }
});

test(
  'listDatabases returns all supported property types over Postgres RLS',
  { timeout: 120_000 },
  async () => {
    type PropShape = { name: string; type: string; position: number };
    type DbShape = { id: string; dataSourceId: string; title: string; properties: PropShape[] };
    const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
    const appBase = process.env['DATABASE_URL'] ?? '';
    assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
    const testDb = 'notnote_api_alltypes_it_' + randomBytes(6).toString('hex');
    const urlForDb = (base: string, db: string) =>
      Object.assign(new URL(base), { pathname: `/${db}` }).href;
    const maint = new Pool({ connectionString: adminBase, max: 1 });
    const adminPool = new Pool({ connectionString: urlForDb(adminBase, testDb), max: 4 });
    const appPool = new Pool({ connectionString: urlForDb(appBase, testDb), max: 2 });
    const poolErrors: Error[] = [];
    for (const pl of [maint, adminPool, appPool]) pl.on('error', (e: Error) => poolErrors.push(e));
    const signals = new EventEmitter();
    let done: Promise<number> | undefined;
    let createdDb = false;
    const out: string[] = [];
    const errs: string[] = [];
    const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          pr,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
            timer.unref();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    try {
      await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
      createdDb = true;
      assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
      const roleRes = await appPool.query(
        'SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
      );
      assert.deepEqual(roleRes.rows[0], { u: 'notnote_app', rolsuper: false, rolbypassrls: false });
      const aq = (sql: string, params: unknown[]) => adminPool.query(sql, params);
      const uid = resolveStubUserId('types-alice');
      await aq('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
        uid,
        'stub:types-alice',
        'types-alice',
      ]);
      const ws = randomUUID();
      await aq(WS_SQL, [ws, 'TypesWS', 'itp-' + ws.slice(0, 8)]);
      await aq(MEM_SQL, [ws, uid]);
      const env = {
        API_PORT: '0',
        DATABASE_URL: urlForDb(appBase, testDb),
        DATABASE_ADMIN_URL: urlForDb(adminBase, testDb),
      };
      const running = runServer({
        env,
        signals,
        stdout: {
          write: (s: string) => {
            out.push(s);
          },
        },
        stderr: {
          write: (s: string) => {
            errs.push(s);
          },
        },
        stopLimitMs: 2_000,
      });
      done = running;
      for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
        await new Promise((r) => setTimeout(r, 25));
      const logText = out.join('');
      const marker = 'Listening on http://';
      const markerAt = logText.indexOf(marker);
      const url =
        markerAt === -1
          ? ''
          : (logText
              .slice(markerAt + 'Listening on '.length)
              .split('\n')[0]
              ?.trim() ?? '');
      assert.ok(url.startsWith('http://'), 'server listening URL not found: ' + logText);
      const call = async (m: string, pth: string, subj?: string, b?: unknown) => {
        const headers: Record<string, string> = {};
        if (subj !== undefined) headers['authorization'] = 'Bearer stub:' + subj;
        if (b !== undefined) headers['content-type'] = 'application/json';
        const payload = b !== undefined && m !== 'GET' ? JSON.stringify(b) : undefined;
        const init = { method: m, headers, ...(payload === undefined ? {} : { body: payload }) };
        const res = await fetch(url + pth, init);
        const text = await res.text();
        const json: unknown = text === '' ? undefined : JSON.parse(text);
        return { status: res.status, text, json };
      };
      const allProps = [
        p('Name', 'title'),
        p('Notes', 'text'),
        p('Score', 'number'),
        p('Done', 'checkbox'),
        p('Color', 'select'),
        p('Tags', 'multi_select'),
        p('Stage', 'status'),
        p('Due', 'date'),
        p('Site', 'url'),
        p('Contact', 'email'),
        p('Phone', 'phone'),
        p('Created', 'created_time'),
        p('Edited', 'last_edited_time'),
      ];
      assert.deepEqual(
        [...allProps.map((x) => x.type), 'relation', 'rollup', 'formula'].sort(),
        [...DATABASE_PROPERTY_TYPES].sort(),
      );
      const cd = await call('POST', dbP(ws), 'types-alice', {
        title: 'AllEleven',
        properties: allProps,
      });
      assert.equal(cd.status, 201, cd.text);
      const created = cd.json as DbShape;
      const expectedProps: PropShape[] = allProps.map((prop, position) => ({
        name: prop.name,
        type: prop.type,
        position,
        config: ['select', 'multi_select', 'status'].includes(prop.type)
          ? { options: [] }
          : prop.type === 'number'
            ? { format: 'plain' }
            : {},
      }));
      assert.deepEqual(created.properties, expectedProps);
      const listed = await call('GET', dbP(ws), 'types-alice');
      assert.equal(listed.status, 200, listed.text);
      const parsed = listed.json as { databases: DbShape[] };
      assert.deepEqual(Object.keys(parsed), ['databases']);
      assert.equal(parsed.databases.length, 1);
      const got = parsed.databases.find((d) => d.id === created.id);
      assert.ok(got !== undefined);
      assert.deepEqual(Object.keys(got), ['id', 'dataSourceId', 'title', 'properties']);
      assert.equal(got.dataSourceId, created.dataSourceId);
      assert.equal(got.title, 'AllEleven');
      assert.equal(got.properties.length, 13);
      assert.deepEqual(got.properties, expectedProps);
      assert.deepEqual(got.properties, created.properties);
      for (const pr of got.properties)
        assert.deepEqual(Object.keys(pr), ['name', 'type', 'position', 'config']);
      const propCountSql =
        'SELECT count(*)::int AS c FROM properties WHERE workspace_id = $1 AND data_source_id = $2';
      assert.equal(await countSql(adminPool, propCountSql, [ws, got.dataSourceId]), 13);
      assert.equal(await countSql(appPool, CNT + 'properties', []), 0);
      const rlsCount = await withWorkspaceTransaction(appPool, ws, async (client) => {
        const r = await client.query(propCountSql, [ws, got.dataSourceId]);
        return Number(r.rows[0]?.c);
      });
      assert.equal(rlsCount, 13);

      signals.emit('SIGTERM');
      assert.equal(await bounded(running, 15_000), 0);
      done = undefined;
      assert.deepEqual(errs, []);
      assert.deepEqual(poolErrors, []);
    } finally {
      try {
        if (done !== undefined) {
          if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
          assert.equal(await bounded(done, 15_000), 0);
        }
      } finally {
        try {
          await Promise.all([appPool.end(), adminPool.end()]);
        } finally {
          try {
            if (createdDb) {
              await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
            }
            assert.equal(
              await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]),
              0,
            );
            assert.equal(
              await countSql(maint, CNT + 'pg_stat_activity WHERE datname = $1', [testDb]),
              0,
            );
          } finally {
            await maint.end();
          }
        }
      }
    }
  },
);

import { createPostgresDatabaseRowsStore } from '../dist/index.js';
import type { DatabaseRowsStore } from '../dist/index.js';
import { CONFIG_CASES, CONFIG_FILTERS, CONFIG_PROPS } from '../test/property-config-cases.ts';
import { CONFIG_ROWS, applyCase, configState } from '../test/property-config-cases.ts';

/**
 * `fetch` for an older test that compares columns in several places. It asserts the exact config of
 * every column, `{}` unless `configs` names it, and then leaves the configs out of the answer.
 */
function checkingFetch(configs: Readonly<Record<string, object>>): typeof fetch {
  const check = (answer: unknown): unknown => {
    if (Array.isArray(answer)) return answer.map(check);
    if (typeof answer !== 'object' || answer === null) return answer;
    const { config, ...column } = answer as { name: string; config?: unknown };
    if (Object.keys(column).join() !== 'name,type,position')
      return Object.fromEntries(Object.entries(answer).map(([key, item]) => [key, check(item)]));
    assert.deepEqual(config, configs[column.name] ?? {}, 'config of ' + column.name);
    return column;
  };
  return async (...args) => {
    const res = await fetch(...args);
    const text = await res.text();
    return new Response(text === '' ? null : JSON.stringify(check(JSON.parse(text))), res);
  };
}

test('column settings over Postgres RLS', { timeout: 120_000 }, async (t) => {
  await withAccessServer(async ({ ws, uid, adminPool, appPool, call, duringLock }) => {
    const store = createPostgresDatabaseRowsStore({ pool: appPool }) as Required<DatabaseRowsStore>;
    const configsOf = async (ds: string, who: AccessUser = 'owner') =>
      Object.fromEntries(
        (await store.listDataSourceProperties(uid[who], ws, ds)).map((c) => [c.name, c.config]),
      ) as Record<string, unknown>;
    const srcP = (ds: string) => '/v1/workspaces/' + ws + '/data-sources/' + ds;
    const setConfig = (ds: string, name: string, body: unknown, who: AccessUser = 'owner') =>
      call(who, 'PUT', srcP(ds) + '/properties/' + name + '/config', body);
    const made = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
      const r = await call('owner', 'POST', path, body);
      assert.equal(r.status, 201, r.text);
      return r.json as Record<string, unknown>;
    };
    const plain = (...names: string[]) => ({
      options: names.map((name) => ({ name, color: 'default' })),
    });
    const namesIn = (config: unknown) =>
      (config as ReturnType<typeof plain>).options.map(({ name }) => name);
    /** Everything that a config change may write, with the stored JSON as text. */
    const stateOf = async (ds: string) => {
      const part = (columns: string, table: string) =>
        `SELECT '${table}' AS kind, id, ${columns}::text AS json FROM ${table} WHERE data_source_id = $1`;
      const parts = [
        part("name || ' ' || position AS label, config", 'properties'),
        part('page_id::text AS label, values', 'rows'),
        part('name AS label, config', 'views'),
      ];
      const sql = parts.join(' UNION ALL ') + ' ORDER BY kind, id';
      return (await adminPool.query<{ id: string; json: string }>(sql, [ds])).rows;
    };
    const sorts = [{ prop: 'Stage', order: 'asc' }];
    const seed = async (title: string) => {
      const db = await made(dbP(ws), { title, properties: CONFIG_PROPS });
      const ds = String(db['dataSourceId']);
      const rows: string[] = [];
      for (const values of CONFIG_ROWS)
        rows.push(String((await made(rp(ws, ds), { values }))['id']));
      const config = { filters: CONFIG_FILTERS, sorts };
      const view = await made(srcP(ds) + '/views', { name: 'V', config });
      return { id: String(db['id']), ds, rows, view: view['id'] };
    };
    const forget = (ds: string) =>
      adminPool.query("UPDATE properties SET config = '{}' WHERE data_source_id = $1", [ds]);
    const merge = (rowId: string | undefined, json: string) =>
      adminPool.query('UPDATE rows SET values = values || $2::jsonb WHERE id = $1', [rowId, json]);

    await t.test('runs the cases of the in-memory store', async () => {
      const { id, ds, rows, view } = await seed('Cases');
      const other = await seed('Other');
      const otherBefore = await stateOf(other.ds);
      const digits = '123456789012345678901234567890.5';
      await merge(rows[1], `{"N": ${digits}}`);
      const expected = configState();
      Object.assign(expected.rows[1] ?? {}, { N: Number(digits) });
      assert.deepEqual(await configsOf(ds), expected.configs);
      for (const change of CONFIG_CASES) {
        const { title, status, result } = change;
        const before = await stateOf(ds);
        const r = await setConfig(ds, change.column, change.body);
        assert.equal(r.status, status, title + r.text);
        const after = await stateOf(ds);
        if (status !== 200) {
          assert.equal(r.code, result, title);
          assert.deepEqual(after, before, title + ' must not write');
          continue;
        }
        applyCase(expected, change);
        const stored = new Map<unknown, unknown>(after.map((s) => [s.id, JSON.parse(s.json)]));
        const values = rows.map((rowId) => stored.get(rowId));
        assert.deepEqual(values, expected.rows, title);
        assert.deepEqual(stored.get(view), { filters: expected.filters, sorts }, title);
        assert.deepEqual(await configsOf(ds), expected.configs, title);
      }
      // Numbers that JavaScript cannot hold survive the rewrite of their row.
      assert.ok((await stateOf(ds)).some(({ json }) => json.includes(digits)));
      assert.deepEqual(await stateOf(other.ds), otherBefore);
      const listed = (await store.listDatabases(uid.owner, ws)).find((db) => db.id === id);
      assert.deepEqual(await store.getDatabase(uid.owner, ws, id), listed);
      const shown = listed?.properties.map((c) => [c.name, c.config] as const) ?? [];
      assert.deepEqual(Object.fromEntries(shown), expected.configs);
      const added = { name: 'New', type: 'status', config: plain('later', 'now') };
      await made(srcP(ds) + '/properties', added);
      assert.deepEqual((await configsOf(ds))['New'], added.config);
    });

    await t.test('reads the options of an old database from visible rows', async () => {
      const { id, ds, rows } = await seed('Old');
      await forget(ds);
      await merge(rows[1], '{"Stage": 5, "Tags": [1, "B", ["x2"], null]}');
      await merge(rows[3], '{"Stage": "secret", "Tags": {"x3": 1}, "config": ""}');
      await adminPool.query(
        "INSERT INTO grants (workspace_id, page_id, user_id, level) SELECT $1, page_id, $2, 'none' FROM rows WHERE id = $3",
        [ws, uid.guest, rows[3]],
      );
      const untouched = await stateOf(ds);
      const unstored = {
        T: {},
        Stage: plain('late', 'open', 'secret'),
        Tags: plain('B', 'x', 'y', 'z'),
        N: { format: 'plain' },
        config: plain('open'),
      };
      assert.deepEqual(await configsOf(ds), unstored);
      const shown = { ...unstored, Stage: plain('late', 'open') };
      assert.deepEqual(await configsOf(ds, 'guest'), shown);
      for (const who of ['owner', 'guest'] as const)
        for (const answer of [
          await store.listDatabases(uid[who], ws),
          await store.getDatabase(uid[who], ws, id),
        ])
          assert.equal(JSON.stringify(answer).includes('secret'), who === 'owner');
      // For the guest, the hidden name is like one that nobody uses, so no answer tells that it exists.
      const change = (from: string) => ({
        ...plain('late', 'new'),
        renames: [{ from, to: 'new' }],
      });
      for (const [who, body, code] of [
        ['guest', change('secret'), 'invalid_body'],
        ['guest', change('nobody'), 'invalid_body'],
        ['guest', plain('late'), 'option_in_use'],
        ['owner', plain('late', 'open'), 'option_in_use'],
      ] as const)
        assert.equal((await setConfig(ds, 'Stage', body, who)).code, code);
      assert.deepEqual(await stateOf(ds), untouched, 'reading and refusing must not write');
      // The first new value also stores the old options that the writer can see, before itself.
      const values = { Stage: 'a first', Tags: ['z', 'A'] };
      const edited = await call('guest', 'PATCH', rp(ws, ds) + '/' + rows[0], { values });
      assert.equal(edited.status, 200, edited.text);
      assert.deepEqual(await configsOf(ds), {
        ...unstored,
        Stage: plain('late', 'open', 'a first'),
        Tags: plain('B', 'x', 'y', 'z', 'A'),
      });
      // The guest's change of an unstored column succeeds, and the hidden row keeps its value.
      await forget(ds);
      const changed = await setConfig(ds, 'Stage', change('a first'), 'guest');
      assert.equal(changed.status, 200, changed.text);
      const hidden = await call('owner', 'GET', rp(ws, ds) + '/' + rows[3]);
      assert.equal((hidden.json as RowDto).values['Stage'], 'secret');
    });

    // Two rows add the same option at the same time and one adds another. No update may be lost.
    for (const stored of [true, false])
      await t.test(`adds options once, stored before: ${String(stored)}`, async () => {
        const { ds, rows } = await seed('Busy');
        if (!stored) await forget(ds);
        const threeWait = async (): Promise<void> => {
          const waiting =
            "SELECT count(*)::int AS c FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
          for (let i = 0; i < 200; i += 1) {
            if ((await countSql(adminPool, waiting, [])) === 3) return;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          assert.fail('all writers must wait for the column');
        };
        const replies = await duringLock(
          ['SELECT id FROM properties WHERE data_source_id = $1 FOR UPDATE', [ds]],
          () => {
            // A row without a new option does not wait.
            const known = made(rp(ws, ds), { values: { T: 'no option' } });
            const add = (method: string, path: string, body: unknown) =>
              known.then(() => call('owner', method, path, body));
            return [
              add('POST', rp(ws, ds), { values: { Stage: 'both' } }),
              add('PATCH', rp(ws, ds) + '/' + rows[3], { values: { Stage: 'both' } }),
              add('POST', srcP(ds) + '/bulk-rows', { items: [{ values: { Stage: 'third' } }] }),
              // The config change waits for the writers, so it finds their options in use.
              threeWait().then(() => setConfig(ds, 'Stage', plain('open', 'done', 'late'))),
            ];
          },
          async () => undefined,
        );
        assert.deepEqual(
          replies.map(({ status }) => status),
          [201, 200, 201, 409],
        );
        const names = namesIn((await configsOf(ds))['Stage']);
        const first = stored ? ['open', 'done', 'late'] : ['done', 'late', 'open'];
        assert.deepEqual(names.slice(0, 3), first);
        assert.deepEqual(names.slice(3).sort(), ['both', 'third']);
      });

    await t.test('a failure in the last write undoes everything before it', async () => {
      const { ds } = await seed('Failing');
      const before = await stateOf(ds);
      await adminPool.query(
        "CREATE FUNCTION fail_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$",
      );
      const renames = [{ from: 'open', to: 'closed' }];
      const change = { ...plain('closed', 'done'), renames, removeFromRows: true };
      const write = () => setConfig(ds, 'Stage', change);
      for (const [event, table, request] of [
        ['UPDATE', 'properties', write],
        ['UPDATE', 'views', write],
        ['INSERT', 'rows', () => call('owner', 'POST', rp(ws, ds), { values: { Stage: 'new' } })],
      ] as const) {
        await adminPool.query(
          `CREATE TRIGGER fail_write BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION fail_write()`,
        );
        const { status, code } = await request();
        assert.deepEqual([status, code], [500, 'internal_error'], table);
        await adminPool.query(`DROP TRIGGER fail_write ON ${table}`);
        assert.deepEqual(await stateOf(ds), before, table);
      }
      assert.equal((await write()).status, 200);
    });

    await t.test('all writers at once leave no value without its option', async () => {
      const { ds, rows } = await seed('Storm');
      const names = CONFIG_PROPS.map(({ name }) => name);
      for (let round = 0; round < 15; round += 1) {
        const values = (writer: string) => ({ Stage: writer + round, Tags: ['x', writer + round] });
        const items = rows.map((rowId) => ({ rowId, values: values('all') }));
        const results = await Promise.all([
          call('owner', 'POST', rp(ws, ds), { values: values('add') }),
          call('owner', 'PATCH', rp(ws, ds) + '/' + rows[0], { values: values('edit') }),
          call('owner', 'POST', srcP(ds) + '/bulk-rows/update', { items }),
          call('owner', 'PUT', srcP(ds) + '/properties-order', { names: names.reverse() }),
          setConfig(ds, 'Stage', { ...plain('open'), removeFromRows: true }),
          setConfig(ds, 'Tags', { ...plain('y', 'x'), removeFromRows: true }),
        ]);
        for (const r of results) assert.ok(r.status < 300, r.text);
        const configs = await configsOf(ds);
        const listed = rowsOf((await call('owner', 'GET', rp(ws, ds))).json);
        for (const prop of ['Stage', 'Tags']) {
          const options = namesIn(configs[prop]);
          assert.equal(new Set(options).size, options.length);
          for (const used of listed.flatMap((row) => row.values[prop] ?? []))
            assert.ok(options.includes(String(used)), String(used));
        }
      }
    });
  });
});

test('database property column add over Postgres RLS', { timeout: 120_000 }, async () => {
  const fetch = checkingFetch({ Score: { format: 'plain' }, Status: { options: [] } });
  type PropShape = { name: string; type: string; position: number };
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_propadd_it_' + randomBytes(6).toString('hex');
  const urlForDb = (base: string, db: string) =>
    Object.assign(new URL(base), { pathname: `/${db}` }).href;
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: urlForDb(adminBase, testDb), max: 4 });
  const appPool = new Pool({ connectionString: urlForDb(appBase, testDb), max: 2 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool, appPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pr,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
    const roleRes = await appPool.query(
      'SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    assert.deepEqual(roleRes.rows[0], { u: 'notnote_app', rolsuper: false, rolbypassrls: false });
    const aq = (sql: string, params: unknown[]) => adminPool.query(sql, params);
    for (const subj of ['pa-alice', 'pa-bob']) {
      const uid = resolveStubUserId(subj);
      await aq('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
        uid,
        'stub:' + subj,
        subj,
      ]);
    }
    const wsA = randomUUID();
    const wsB = randomUUID();
    await aq(WS_SQL, [wsA, 'PropWsA', 'itpa-' + wsA.slice(0, 8)]);
    await aq(WS_SQL, [wsB, 'PropWsB', 'itpb-' + wsB.slice(0, 8)]);
    await aq(MEM_SQL, [wsA, resolveStubUserId('pa-alice')]);
    await aq(MEM_SQL, [wsB, resolveStubUserId('pa-bob')]);
    const env = {
      API_PORT: '0',
      DATABASE_URL: urlForDb(appBase, testDb),
      DATABASE_ADMIN_URL: urlForDb(adminBase, testDb),
    };
    const running = runServer({
      env,
      signals,
      stdout: {
        write: (s: string) => {
          out.push(s);
        },
      },
      stderr: {
        write: (s: string) => {
          errs.push(s);
        },
      },
      stopLimitMs: 2_000,
    });
    done = running;
    for (let i = 0; i < 200 && out.join('').indexOf('Listening on http://') === -1; i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const logText = out.join('');
    const marker = 'Listening on http://';
    const markerAt = logText.indexOf(marker);
    const url =
      markerAt === -1
        ? ''
        : (logText
            .slice(markerAt + 'Listening on '.length)
            .split('\n')[0]
            ?.trim() ?? '');
    assert.ok(url.startsWith('http://'), 'server listening URL not found: ' + logText);
    const call = async (m: string, pth: string, subj?: string, b?: unknown) => {
      const headers: Record<string, string> = {};
      if (subj !== undefined) headers['authorization'] = 'Bearer stub:' + subj;
      if (b !== undefined) headers['content-type'] = 'application/json';
      const payload = b !== undefined && m !== 'GET' ? JSON.stringify(b) : undefined;
      const init = { method: m, headers, ...(payload === undefined ? {} : { body: payload }) };
      const res = await fetch(url + pth, init);
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: res.status, text, json };
    };
    const codeOf = (j: unknown) => (j as { error?: { code?: string } }).error?.code ?? '';
    const pp = (ds: string) => `/v1/workspaces/${wsA}/data-sources/${ds}/properties`;

    const cd = await call('POST', dbP(wsA), 'pa-alice', {
      title: 'PropTasks',
      properties: [p('Name', 'title'), p('Score', 'number')],
    });
    assert.equal(cd.status, 201, cd.text);
    const ds = (cd.json as { dataSourceId: string }).dataSourceId;
    const propCountSql =
      'SELECT count(*)::int AS c FROM properties WHERE workspace_id = $1 AND data_source_id = $2';
    const origPositions = await adminPool.query(
      'SELECT array_agg(position ORDER BY position) AS positions FROM properties WHERE workspace_id = $1 AND data_source_id = $2',
      [wsA, ds],
    );
    assert.deepEqual(origPositions.rows[0]?.positions, [0, 1]);

    const row1 = await call('POST', rp(wsA, ds), 'pa-alice', {
      values: { Name: 'Row 1', Score: 10 },
    });
    assert.equal(row1.status, 201, row1.text);
    const row2 = await call('POST', rp(wsA, ds), 'pa-alice', {
      values: { Name: 'Row 2', Score: 20 },
    });
    assert.equal(row2.status, 201, row2.text);

    const addStatus = await call('POST', pp(ds), 'pa-alice', { name: 'Status', type: 'status' });
    assert.equal(addStatus.status, 201, addStatus.text);
    assert.deepEqual(addStatus.json, { name: 'Status', type: 'status', position: 2 });
    assert.deepEqual(Object.keys(addStatus.json as PropShape).sort(), ['name', 'position', 'type']);
    const sqlStatus = await adminPool.query(
      "SELECT type, position, config FROM properties WHERE workspace_id = $1 AND data_source_id = $2 AND name = 'Status'",
      [wsA, ds],
    );
    assert.equal(sqlStatus.rows.length, 1);
    assert.equal(sqlStatus.rows[0]?.type, 'status');
    assert.equal(sqlStatus.rows[0]?.position, 2);
    assert.deepEqual(sqlStatus.rows[0]?.config, {});

    const rlsProps = await withWorkspaceTransaction(appPool, wsA, async (client) => {
      const r = await client.query(
        "SELECT position FROM properties WHERE workspace_id = $1 AND data_source_id = $2 AND name = 'Status'",
        [wsA, ds],
      );
      return r.rows.map((x) => Number(x.position));
    });
    assert.deepEqual(rlsProps, [2]);

    const listedRows = await call('GET', rp(wsA, ds), 'pa-alice');
    assert.equal(listedRows.status, 200, listedRows.text);
    const gotRows = rowsOf(listedRows.json);
    assert.equal(gotRows.length, 2);
    const valuesById = new Map(gotRows.map((r) => [r.id, r.values]));
    assert.deepEqual(valuesById.get((row1.json as RowDto).id), { Name: 'Row 1', Score: 10 });
    assert.deepEqual(valuesById.get((row2.json as RowDto).id), { Name: 'Row 2', Score: 20 });
    const isEmpty = await call('GET', `${rp(wsA, ds)}?filterProp=Status&op=is_empty`, 'pa-alice');
    assert.equal(isEmpty.status, 200, isEmpty.text);
    assert.equal(rowsOf(isEmpty.json).length, 2);

    const dupSeq = await call('POST', pp(ds), 'pa-alice', { name: 'Status', type: 'status' });
    assert.equal(dupSeq.status, 409, dupSeq.text);
    assert.equal(codeOf(dupSeq.json), 'property_name_conflict');
    const statusCountSql =
      'SELECT count(*)::int AS c FROM properties WHERE workspace_id = $1 AND data_source_id = $2 AND name = $3';
    assert.equal(await countSql(adminPool, statusCountSql, [wsA, ds, 'Status']), 1);

    const raceSame = await Promise.all([
      call('POST', pp(ds), 'pa-alice', { name: 'RaceProp', type: 'text' }),
      call('POST', pp(ds), 'pa-alice', { name: 'RaceProp', type: 'text' }),
    ]);
    assert.deepEqual(raceSame.map((r) => r.status).sort(), [201, 409]);
    const conflictRes = raceSame.find((r) => r.status === 409);
    assert.ok(conflictRes !== undefined);
    assert.equal(codeOf(conflictRes.json), 'property_name_conflict');
    assert.equal(await countSql(adminPool, statusCountSql, [wsA, ds, 'RaceProp']), 1);

    const preMaxRes = await adminPool.query(
      'SELECT COALESCE(max(position), -1)::int AS m FROM properties WHERE workspace_id = $1 AND data_source_id = $2',
      [wsA, ds],
    );
    const prevMax = Number(preMaxRes.rows[0]?.m);
    const concurrentNames = ['C1', 'C2', 'C3', 'C4'];
    const concurrentTypes = ['url', 'email', 'phone', 'text'];
    const fourAdds = await Promise.all(
      concurrentNames.map((name, i) =>
        call('POST', pp(ds), 'pa-alice', { name, type: concurrentTypes[i] }),
      ),
    );
    for (const r of fourAdds) {
      assert.equal(r.status, 201, r.text);
      assert.deepEqual(Object.keys(r.json as PropShape).sort(), ['name', 'position', 'type']);
    }
    const aggPos = await adminPool.query(
      'SELECT array_agg(position ORDER BY position) AS positions FROM properties WHERE workspace_id = $1 AND data_source_id = $2 AND name = ANY($3::text[])',
      [wsA, ds, concurrentNames],
    );
    const expectedConsec = [prevMax + 1, prevMax + 2, prevMax + 3, prevMax + 4];
    assert.deepEqual(aggPos.rows[0]?.positions, expectedConsec);
    assert.equal(new Set(aggPos.rows[0]?.positions as number[]).size, 4);

    const countBeforeTitle = await countSql(adminPool, propCountSql, [wsA, ds]);
    const secondTitle = await call('POST', pp(ds), 'pa-alice', {
      name: 'SecondTitle',
      type: 'title',
    });
    assert.equal(secondTitle.status, 400, secondTitle.text);
    assert.equal(codeOf(secondTitle.json), 'invalid_body');
    assert.equal(await countSql(adminPool, propCountSql, [wsA, ds]), countBeforeTitle);
    assert.equal(await countSql(adminPool, statusCountSql, [wsA, ds, 'SecondTitle']), 0);
    const allPos = await adminPool.query(
      'SELECT array_agg(position ORDER BY position) AS positions FROM properties WHERE workspace_id = $1 AND data_source_id = $2',
      [wsA, ds],
    );
    assert.deepEqual(
      allPos.rows[0]?.positions,
      Array.from({ length: countBeforeTitle }, (_, i) => i),
    );

    const nonMember = await call('POST', pp(ds), 'pa-bob', { name: 'Intruder', type: 'text' });
    assert.equal(nonMember.status, 404, nonMember.text);
    assert.equal(codeOf(nonMember.json), 'workspace_not_found');
    assert.equal(await countSql(adminPool, statusCountSql, [wsA, ds, 'Intruder']), 0);
    const crossWsDs = await call(
      'POST',
      `/v1/workspaces/${wsB}/data-sources/${ds}/properties`,
      'pa-bob',
      { name: 'CrossWsProp', type: 'text' },
    );
    assert.equal(crossWsDs.status, 404, crossWsDs.text);
    assert.equal(await countSql(adminPool, statusCountSql, [wsA, ds, 'CrossWsProp']), 0);

    signals.emit('SIGTERM');
    assert.equal(await bounded(running, 15_000), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    try {
      if (done !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        assert.equal(await bounded(done, 15_000), 0);
      }
    } finally {
      try {
        await Promise.all([appPool, adminPool].map((pl) => pl.end()));
      } finally {
        try {
          if (createdDb) {
            await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
          }
          assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
          assert.equal(
            await countSql(maint, CNT + 'pg_stat_activity WHERE datname = $1', [testDb]),
            0,
          );
        } finally {
          await maint.end();
        }
      }
    }
  }
});

test('database detail get and rename over Postgres RLS', { timeout: 120_000 }, async () => {
  type DbShape = {
    id: string;
    dataSourceId: string;
    title: string;
    properties: { name: string; type: string; position: number }[];
  };
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_dbdetail_it_' + randomBytes(6).toString('hex');
  const urlForDb = (base: string, db: string) =>
    Object.assign(new URL(base), { pathname: `/${db}` }).href;
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: urlForDb(adminBase, testDb), max: 4 });
  const appPool = new Pool({ connectionString: urlForDb(appBase, testDb), max: 2 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool, appPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pr,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
    const roleRes = await appPool.query(
      'SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    assert.deepEqual(roleRes.rows[0], { u: 'notnote_app', rolsuper: false, rolbypassrls: false });
    const aq = (sql: string, params: unknown[]) => adminPool.query(sql, params);
    for (const subj of ['alice', 'bob', 'carol']) {
      const uid = resolveStubUserId(subj);
      await aq('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
        uid,
        'stub:' + subj,
        subj,
      ]);
    }
    const wsA = randomUUID();
    const wsB = randomUUID();
    await aq(WS_SQL, [wsA, 'DetailWsA', 'itdba-' + wsA.slice(0, 8)]);
    await aq(WS_SQL, [wsB, 'DetailWsB', 'itdbb-' + wsB.slice(0, 8)]);
    await aq(MEM_SQL, [wsA, resolveStubUserId('alice')]);
    await aq(MEM_SQL, [wsB, resolveStubUserId('bob')]);

    const env = {
      API_PORT: '0',
      DATABASE_URL: urlForDb(appBase, testDb),
      DATABASE_ADMIN_URL: urlForDb(adminBase, testDb),
    };
    const running = runServer({
      env,
      signals,
      stdout: {
        write: (s: string) => {
          out.push(s);
        },
      },
      stderr: {
        write: (s: string) => {
          errs.push(s);
        },
      },
      stopLimitMs: 2_000,
    });
    done = running;
    for (let i = 0; i < 200 && out.join('').indexOf('Listening on http://') === -1; i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const logText = out.join('');
    const marker = 'Listening on http://';
    const markerAt = logText.indexOf(marker);
    const url =
      markerAt === -1
        ? ''
        : (logText
            .slice(markerAt + 'Listening on '.length)
            .split('\n')[0]
            ?.trim() ?? '');
    assert.ok(url.startsWith('http://'), 'server listening URL not found: ' + logText);
    const call = async (m: string, pth: string, subj?: string, b?: unknown) => {
      const headers: Record<string, string> = {};
      if (subj !== undefined) headers['authorization'] = 'Bearer stub:' + subj;
      if (b !== undefined) headers['content-type'] = 'application/json';
      const payload = b !== undefined && m !== 'GET' ? JSON.stringify(b) : undefined;
      const init = { method: m, headers, ...(payload === undefined ? {} : { body: payload }) };
      const res = await fetch(url + pth, init);
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: res.status, text, json };
    };
    const codeOf = (j: unknown) => (j as { error?: { code?: string } }).error?.code ?? '';
    const dbItem = (ws: string, id: string) => `${dbP(ws)}/${id}`;

    const cd = await call('POST', dbP(wsA), 'alice', {
      title: 'Launch plan',
      properties: [p('Name', 'title'), p('Notes', 'text')],
    });
    assert.equal(cd.status, 201, cd.text);
    const created = cd.json as DbShape;
    const databaseId = created.id;
    const ds = created.dataSourceId;

    const addRow = await call('POST', rp(wsA, ds), 'alice', {
      values: { Name: 'Row one', Notes: 'Persisted cell' },
    });
    assert.equal(addRow.status, 201, addRow.text);

    const dbRowSql =
      'SELECT title, created_at, updated_at FROM databases WHERE workspace_id = $1 AND id = $2';
    const readDbRow = async () => {
      const r = await aq(dbRowSql, [wsA, databaseId]);
      assert.equal(r.rows.length, 1);
      return r.rows[0] as { title: string; created_at: Date; updated_at: Date };
    };
    const propCountSql =
      'SELECT count(*)::int AS c FROM properties WHERE workspace_id = $1 AND data_source_id = $2';
    const propsBefore = await countSql(adminPool, propCountSql, [wsA, ds]);
    assert.equal(propsBefore, 2);

    const listRes = await call('GET', dbP(wsA), 'alice');
    assert.equal(listRes.status, 200, listRes.text);
    const listDbs = (listRes.json as { databases: DbShape[] }).databases;
    const listItem = listDbs.find((d) => d.id === databaseId);
    assert.ok(listItem !== undefined);

    const singleGet = await call('GET', dbItem(wsA, databaseId), 'alice');
    assert.equal(singleGet.status, 200, singleGet.text);
    assert.deepEqual(singleGet.json, listItem);
    assert.deepEqual(Object.keys(singleGet.json as DbShape).sort(), [
      'dataSourceId',
      'id',
      'properties',
      'title',
    ]);
    assert.equal(await countSql(appPool, CNT + 'databases', []), 0);

    const beforeRow = await readDbRow();
    await new Promise((resolve) => setTimeout(resolve, 25));
    const patched = await call('PATCH', dbItem(wsA, databaseId), 'alice', {
      title: 'Launch plan v2',
    });
    assert.equal(patched.status, 200, patched.text);
    const patchedDto = patched.json as DbShape;
    assert.equal(patchedDto.title, 'Launch plan v2');
    assert.equal(patchedDto.id, databaseId);
    assert.equal(patchedDto.dataSourceId, ds);
    assert.deepEqual(patchedDto.properties, listItem.properties);
    const afterRenameRow = await readDbRow();
    assert.equal(afterRenameRow.title, 'Launch plan v2');
    assert.ok(
      new Date(afterRenameRow.updated_at).getTime() > new Date(beforeRow.updated_at).getTime(),
    );
    assert.equal(
      new Date(afterRenameRow.created_at).getTime(),
      new Date(beforeRow.created_at).getTime(),
    );
    assert.equal(await countSql(adminPool, propCountSql, [wsA, ds]), propsBefore);

    const listAfterRename = await call('GET', dbP(wsA), 'alice');
    assert.equal(listAfterRename.status, 200, listAfterRename.text);
    const renamedListItem = (listAfterRename.json as { databases: DbShape[] }).databases.find(
      (d) => d.id === databaseId,
    );
    assert.ok(renamedListItem !== undefined);
    assert.equal(renamedListItem.title, 'Launch plan v2');
    assert.deepEqual(renamedListItem, patchedDto);

    const racePatch = await Promise.all([
      call('PATCH', dbItem(wsA, databaseId), 'alice', { title: 'First' }),
      call('PATCH', dbItem(wsA, databaseId), 'alice', { title: 'Second' }),
    ]);
    for (const r of racePatch) assert.equal(r.status, 200, r.text);
    const rowAfterRace = await readDbRow();
    assert.ok(['First', 'Second'].includes(rowAfterRace.title));
    const latestGet = await call('GET', dbItem(wsA, databaseId), 'alice');
    assert.equal(latestGet.status, 200, latestGet.text);
    assert.equal((latestGet.json as DbShape).title, rowAfterRace.title);

    const titleBeforeInvalid = rowAfterRace.title;
    for (const badBody of [
      { title: '' },
      { title: '   ' },
      { title: 'x'.repeat(1000) },
      { title: 'Ok', extra: 1 },
      {},
    ]) {
      const bad = await call('PATCH', dbItem(wsA, databaseId), 'alice', badBody);
      assert.equal(bad.status, 400, bad.text);
      assert.equal(codeOf(bad.json), 'invalid_body');
    }
    assert.equal((await readDbRow()).title, titleBeforeInvalid);

    const crossGetB = await call('GET', dbItem(wsB, databaseId), 'bob');
    assert.equal(crossGetB.status, 404, crossGetB.text);
    assert.equal(codeOf(crossGetB.json), 'database_not_found');
    const crossPatchB = await call('PATCH', dbItem(wsB, databaseId), 'bob', {
      title: 'CrossWsSteal',
    });
    assert.equal(crossPatchB.status, 404, crossPatchB.text);
    assert.equal(codeOf(crossPatchB.json), 'database_not_found');
    for (const r of [crossGetB, crossPatchB]) {
      assert.equal(r.text.includes(titleBeforeInvalid), false);
      assert.equal(r.text.includes(ds), false);
    }
    assert.equal((await readDbRow()).title, titleBeforeInvalid);

    const nonMemberList = await call('GET', dbP(wsA), 'carol');
    assert.equal(nonMemberList.status, 404);
    assert.equal(codeOf(nonMemberList.json), 'workspace_not_found');
    const nonMemberGet = await call('GET', dbItem(wsA, databaseId), 'carol');
    const nonMemberPatch = await call('PATCH', dbItem(wsA, databaseId), 'carol', {
      title: 'NonMem',
    });
    for (const r of [nonMemberGet, nonMemberPatch]) {
      assert.equal(r.status, nonMemberList.status);
      assert.equal(codeOf(r.json), codeOf(nonMemberList.json));
    }
    assert.equal((await readDbRow()).title, titleBeforeInvalid);

    signals.emit('SIGTERM');
    assert.equal(await bounded(running, 15_000), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    try {
      if (done !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        assert.equal(await bounded(done, 15_000), 0);
      }
    } finally {
      try {
        await Promise.all([appPool, adminPool].map((pl) => pl.end()));
      } finally {
        try {
          if (createdDb) {
            await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
          }
          assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
          assert.equal(
            await countSql(maint, CNT + 'pg_stat_activity WHERE datname = $1', [testDb]),
            0,
          );
        } finally {
          await maint.end();
        }
      }
    }
  }
});

test('bulk row creation atomicity over Postgres RLS', { timeout: 120_000 }, async () => {
  type BulkDbShape = { id: string; dataSourceId: string };
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_bulkrows_it_' + randomBytes(6).toString('hex');
  const urlForDb = (base: string, db: string) =>
    Object.assign(new URL(base), { pathname: '/' + db }).href;
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: urlForDb(adminBase, testDb), max: 4 });
  const appPool = new Pool({ connectionString: urlForDb(appBase, testDb), max: 2 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool, appPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pr,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
    const roleRes = await appPool.query(
      'SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    assert.deepEqual(roleRes.rows[0], { u: 'notnote_app', rolsuper: false, rolbypassrls: false });
    const aq = (sql: string, params: unknown[]) => adminPool.query(sql, params);
    for (const subj of ['alice', 'bob', 'carol']) {
      const uid = resolveStubUserId(subj);
      await aq('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
        uid,
        'stub:' + subj,
        subj,
      ]);
    }
    const wsA = randomUUID();
    const wsB = randomUUID();
    await aq(WS_SQL, [wsA, 'BulkWsA', 'itbrwa-' + wsA.slice(0, 8)]);
    await aq(WS_SQL, [wsB, 'BulkWsB', 'itbrwb-' + wsB.slice(0, 8)]);
    await aq(MEM_SQL, [wsA, resolveStubUserId('alice')]);
    await aq(MEM_SQL, [wsB, resolveStubUserId('bob')]);

    const env = {
      API_PORT: '0',
      DATABASE_URL: urlForDb(appBase, testDb),
      DATABASE_ADMIN_URL: urlForDb(adminBase, testDb),
    };
    const running = runServer({
      env,
      signals,
      stdout: {
        write: (s: string) => {
          out.push(s);
        },
      },
      stderr: {
        write: (s: string) => {
          errs.push(s);
        },
      },
      stopLimitMs: 2_000,
    });
    done = running;
    for (let i = 0; i < 200 && out.join('').indexOf('Listening on http://') === -1; i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const logText = out.join('');
    const marker = 'Listening on http://';
    const markerAt = logText.indexOf(marker);
    const url =
      markerAt === -1
        ? ''
        : (logText
            .slice(markerAt + 'Listening on '.length)
            .split('\n')[0]
            ?.trim() ?? '');
    assert.ok(url.startsWith('http://'), 'server listening URL not found: ' + logText);
    const call = async (m: string, pth: string, subj?: string, b?: unknown) => {
      const headers: Record<string, string> = {};
      if (subj !== undefined) headers['authorization'] = 'Bearer stub:' + subj;
      if (b !== undefined) headers['content-type'] = 'application/json';
      const payload = b !== undefined && m !== 'GET' ? JSON.stringify(b) : undefined;
      const init = { method: m, headers, ...(payload === undefined ? {} : { body: payload }) };
      const res = await fetch(url + pth, init);
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: res.status, headers: res.headers, text, json };
    };
    const codeOf = (j: unknown) => (j as { error?: { code?: string } }).error?.code ?? '';
    const bulkPath = (ws: string, dsId: string) =>
      '/v1/workspaces/' + ws + '/data-sources/' + dsId + '/bulk-rows';

    const props = [p('Name', 'title'), p('Score', 'number')];
    const cdA = await call('POST', dbP(wsA), 'alice', { title: 'Bulk tasks', properties: props });
    assert.equal(cdA.status, 201, cdA.text);
    const ds = (cdA.json as BulkDbShape).dataSourceId;
    const cdB = await call('POST', dbP(wsB), 'bob', { title: 'Other ws tasks', properties: props });
    assert.equal(cdB.status, 201, cdB.text);
    const dsB = (cdB.json as BulkDbShape).dataSourceId;

    assert.equal(await countSql(appPool, CNT + 'rows', []), 0);
    const rowsCountSql =
      'SELECT count(*)::int AS c FROM rows WHERE workspace_id=$1 AND data_source_id=$2';
    const pagesCountSql =
      "SELECT count(*)::int AS c FROM pages WHERE workspace_id=$1 AND kind='database_row'";
    const joinCountSql =
      "SELECT count(*)::int AS c FROM rows r JOIN pages p ON p.workspace_id=r.workspace_id AND p.id=r.page_id WHERE r.workspace_id=$1 AND r.data_source_id=$2 AND p.kind='database_row' AND p.title = (r.values->>'Name')";
    const rowCount = () => countSql(adminPool, rowsCountSql, [wsA, ds]);
    const pageCount = () => countSql(adminPool, pagesCountSql, [wsA]);
    const joinCount = () => countSql(adminPool, joinCountSql, [wsA, ds]);

    const baseRows = await rowCount();
    const basePages = await pageCount();
    const baseJoin = await joinCount();
    assert.deepEqual([baseRows, basePages, baseJoin], [0, 0, 0]);

    const fiveItems = Array.from({ length: 5 }, (_, i) => ({
      values: { Name: 'Bulk ' + i, Score: 10 + i },
    }));
    const ok5 = await call('POST', bulkPath(wsA, ds), 'alice', { items: fiveItems });
    assert.equal(ok5.status, 201, ok5.text);
    assert.deepEqual(Object.keys(ok5.json as object), ['rows']);
    const created5 = rowsOf(ok5.json);
    assert.equal(created5.length, 5);
    assert.equal(new Set(created5.map((r) => r.id)).size, 5);
    assert.equal(new Set(created5.map((r) => r.pageId)).size, 5);
    for (let i = 0; i < fiveItems.length; i += 1) {
      const item = created5[i];
      assert.ok(item !== undefined);
      assert.deepEqual(item.values, fiveItems[i]?.values);
      assert.deepEqual(Object.keys(item).sort(), ['id', 'pageId', 'values']);
      assert.ok(item.id !== '' && item.pageId !== '');
      const savedRow = await aq('SELECT page_id, values FROM rows WHERE id = $1', [item.id]);
      assert.equal(savedRow.rows[0]?.page_id, item.pageId);
      assert.deepEqual(savedRow.rows[0]?.values, item.values);
      const savedPage = await aq('SELECT title, kind FROM pages WHERE id = $1', [item.pageId]);
      assert.deepEqual(savedPage.rows[0], { title: 'Bulk ' + i, kind: 'database_row' });
    }
    assert.equal(await rowCount(), baseRows + 5);
    assert.equal(await pageCount(), basePages + 5);
    assert.equal(await joinCount(), baseJoin + 5);

    const beforeFailRows = await rowCount();
    const beforeFailPages = await pageCount();
    const failTypeBatch = [
      { values: { Name: 'Valid 1', Score: 101 } },
      { values: { Name: 'Valid 2', Score: 102 } },
      { values: { Name: 'Valid 3', Score: 103 } },
      { values: { Name: 'Bad 4', Score: 'not-a-number' } },
      { values: { Name: 'Valid 5', Score: 105 } },
      { values: { Name: 'Valid 6', Score: 106 } },
    ];
    const badType = await call('POST', bulkPath(wsA, ds), 'alice', { items: failTypeBatch });
    assert.equal(badType.status, 400, badType.text);
    assert.equal(codeOf(badType.json), 'invalid_body');
    assert.equal(await rowCount(), beforeFailRows);
    assert.equal(await pageCount(), beforeFailPages);

    const failUnknownBatch = [
      { values: { Name: 'Valid a', Score: 201 } },
      { values: { Name: 'Valid b', Score: 202 } },
      { values: { Name: 'Valid c', Score: 203 } },
      { values: { Name: 'Valid d', Score: 204 } },
      { values: { Name: 'Bad last', Score: 205, UnknownProp: 'x' } },
    ];
    const badUnknown = await call('POST', bulkPath(wsA, ds), 'alice', {
      items: failUnknownBatch,
    });
    assert.equal(badUnknown.status, 400, badUnknown.text);
    assert.equal(codeOf(badUnknown.json), 'invalid_body');
    assert.equal(await rowCount(), beforeFailRows);
    assert.equal(await pageCount(), beforeFailPages);

    const nonMember = await call('POST', bulkPath(wsA, ds), 'carol', {
      items: [{ values: { Name: 'outsider', Score: 1 } }],
    });
    assert.equal(nonMember.status, 404);
    assert.equal(codeOf(nonMember.json), 'workspace_not_found');
    const unauth = await call('POST', bulkPath(wsA, ds), undefined, {
      items: [{ values: { Name: 'noauth', Score: 1 } }],
    });
    assert.equal(unauth.status, 401);
    const wrongMethod = await call('GET', bulkPath(wsA, ds), 'alice');
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'POST');
    assert.equal(await rowCount(), beforeFailRows);
    assert.equal(await pageCount(), beforeFailPages);

    const batchA = Array.from({ length: 10 }, (_, i) => ({
      values: { Name: 'ParA ' + i, Score: 1000 + i },
    }));
    const batchB = Array.from({ length: 10 }, (_, i) => ({
      values: { Name: 'ParB ' + i, Score: 2000 + i },
    }));
    const [pa, pb] = await Promise.all([
      call('POST', bulkPath(wsA, ds), 'alice', { items: batchA }),
      call('POST', bulkPath(wsA, ds), 'alice', { items: batchB }),
    ]);
    assert.equal(pa.status, 201, pa.text);
    assert.equal(pb.status, 201, pb.text);
    const rowsA = rowsOf(pa.json);
    const rowsB = rowsOf(pb.json);
    assert.equal(rowsA.length, 10);
    assert.equal(rowsB.length, 10);
    for (let i = 0; i < 10; i += 1) {
      assert.deepEqual(rowsA[i]?.values, batchA[i]?.values);
      assert.deepEqual(rowsB[i]?.values, batchB[i]?.values);
    }
    assert.equal(await rowCount(), beforeFailRows + 20);
    assert.equal(await pageCount(), beforeFailPages + 20);

    const crossDs = await call('POST', bulkPath(wsA, dsB), 'alice', {
      items: [{ values: { Name: 'cross', Score: 1 } }],
    });
    assert.equal(crossDs.status, 404, crossDs.text);
    assert.equal(codeOf(crossDs.json), 'data_source_not_found');
    const missingDs = await call('POST', bulkPath(wsA, randomUUID()), 'alice', {
      items: [{ values: { Name: 'missing', Score: 1 } }],
    });
    assert.equal(missingDs.status, 404, missingDs.text);
    assert.equal(codeOf(missingDs.json), 'data_source_not_found');
    assert.equal(await rowCount(), beforeFailRows + 20);
    assert.equal(await pageCount(), beforeFailPages + 20);
    assert.equal(await countSql(adminPool, rowsCountSql, [wsB, dsB]), 0);

    signals.emit('SIGTERM');
    assert.equal(await bounded(running, 15_000), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    try {
      if (done !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        assert.equal(await bounded(done, 15_000), 0);
      }
    } finally {
      try {
        await Promise.all([appPool, adminPool].map((pl) => pl.end()));
      } finally {
        try {
          if (createdDb) {
            await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
          }
          assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
          assert.equal(
            await countSql(maint, CNT + 'pg_stat_activity WHERE datname = $1', [testDb]),
            0,
          );
        } finally {
          await maint.end();
        }
      }
    }
  }
});

test('get single database row over Postgres RLS', { timeout: 120_000 }, async () => {
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_rowget_it_' + randomBytes(6).toString('hex');
  const urlForDb = (base: string, db: string) =>
    Object.assign(new URL(base), { pathname: `/${db}` }).href;
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: urlForDb(adminBase, testDb), max: 4 });
  const appPool = new Pool({ connectionString: urlForDb(appBase, testDb), max: 2 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool, appPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pr,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
    const roleRes = await appPool.query(
      'SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    assert.deepEqual(roleRes.rows[0], { u: 'notnote_app', rolsuper: false, rolbypassrls: false });
    const aq = (sql: string, params: unknown[]) => adminPool.query(sql, params);
    for (const subj of ['rg-alice', 'rg-bob']) {
      const uid = resolveStubUserId(subj);
      await aq('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
        uid,
        'stub:' + subj,
        subj,
      ]);
    }
    const wsA = randomUUID();
    const wsB = randomUUID();
    await aq(WS_SQL, [wsA, 'RowGetWsA', 'itrga-' + wsA.slice(0, 8)]);
    await aq(WS_SQL, [wsB, 'RowGetWsB', 'itrgb-' + wsB.slice(0, 8)]);
    await aq(MEM_SQL, [wsA, resolveStubUserId('rg-alice')]);
    await aq(MEM_SQL, [wsB, resolveStubUserId('rg-bob')]);

    const running = runServer({
      env: {
        API_PORT: '0',
        DATABASE_URL: urlForDb(appBase, testDb),
        DATABASE_ADMIN_URL: urlForDb(adminBase, testDb),
      },
      signals,
      stdout: {
        write: (s: string) => {
          out.push(s);
        },
      },
      stderr: {
        write: (s: string) => {
          errs.push(s);
        },
      },
      stopLimitMs: 2_000,
    });
    done = running;
    for (let i = 0; i < 200 && out.join('').indexOf('Listening on http://') === -1; i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const logText = out.join('');
    const marker = 'Listening on http://';
    const markerAt = logText.indexOf(marker);
    const url =
      markerAt === -1
        ? ''
        : (logText
            .slice(markerAt + 'Listening on '.length)
            .split('\n')[0]
            ?.trim() ?? '');
    assert.ok(url.startsWith('http://'), 'server listening URL not found: ' + logText);
    const call = async (m: string, pth: string, subj?: string, b?: unknown) => {
      const headers: Record<string, string> = {};
      if (subj !== undefined) headers['authorization'] = 'Bearer stub:' + subj;
      if (b !== undefined) headers['content-type'] = 'application/json';
      const payload = b !== undefined && m !== 'GET' ? JSON.stringify(b) : undefined;
      const init = { method: m, headers, ...(payload === undefined ? {} : { body: payload }) };
      const res = await fetch(url + pth, init);
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: res.status, headers: res.headers, text, json };
    };
    const codeOf = (j: unknown) => (j as { error?: { code?: string } }).error?.code ?? '';
    const itemPath = (dsId: string, rowId: string) => rp(wsA, dsId) + '/' + rowId;

    const props = [
      p('Name', 'title'),
      p('Notes', 'text'),
      p('Score', 'number'),
      p('Done', 'checkbox'),
    ];
    const dbARes = await call('POST', dbP(wsA), 'rg-alice', {
      title: 'Get DB A',
      properties: props,
    });
    assert.equal(dbARes.status, 201, dbARes.text);
    const dsA = (dbARes.json as { dataSourceId: string }).dataSourceId;
    const dbBRes = await call('POST', dbP(wsA), 'rg-alice', {
      title: 'Get DB B',
      properties: props,
    });
    assert.equal(dbBRes.status, 201, dbBRes.text);
    const dsB = (dbBRes.json as { dataSourceId: string }).dataSourceId;
    assert.notEqual(dsA, dsB);

    const firstInput = {
      values: { Name: 'First row', Notes: 'FIRST_ROW_SECRET_MARKER', Score: 11, Done: true },
    };
    const secondInput = {
      values: { Name: 'Second row', Notes: 'second notes', Score: 22, Done: false },
    };
    const addFirst = await call('POST', rp(wsA, dsA), 'rg-alice', firstInput);
    assert.equal(addFirst.status, 201, addFirst.text);
    const createdFirst = addFirst.json as RowDto;
    const addSecond = await call('POST', rp(wsA, dsA), 'rg-alice', secondInput);
    assert.equal(addSecond.status, 201, addSecond.text);
    const createdSecond = addSecond.json as RowDto;
    assert.notEqual(createdFirst.id, createdSecond.id);
    const addOtherDs = await call('POST', rp(wsA, dsB), 'rg-alice', {
      values: { Name: 'Other DS row', Notes: 'other ds', Score: 33, Done: true },
    });
    assert.equal(addOtherDs.status, 201, addOtherDs.text);

    const gotFirst = await call('GET', itemPath(dsA, createdFirst.id), 'rg-alice');
    assert.equal(gotFirst.status, 200, gotFirst.text);
    const body = gotFirst.json as RowDto;
    assert.deepEqual(Object.keys(body).sort(), ['id', 'pageId', 'values']);
    assert.equal(body.id, createdFirst.id);
    assert.equal(body.pageId, createdFirst.pageId);
    assert.deepEqual(body.values, createdFirst.values);
    assert.deepEqual(body, createdFirst);
    const gotSecond = await call('GET', itemPath(dsA, createdSecond.id), 'rg-alice');
    assert.equal(gotSecond.status, 200, gotSecond.text);
    assert.deepEqual((gotSecond.json as RowDto).values, secondInput.values);

    const savedValues = (await aq('SELECT values FROM rows WHERE id = $1', [createdFirst.id]))
      .rows[0]?.values;
    assert.deepEqual(savedValues, body.values);
    const sqlSame = await aq('SELECT (values = $2::jsonb) AS same FROM rows WHERE id = $1', [
      createdFirst.id,
      JSON.stringify(body.values),
    ]);
    assert.equal(sqlSame.rows[0]?.same, true);

    const rowsBeforeNegatives = await countSql(adminPool, CNT + 'rows', []);
    assert.equal(rowsBeforeNegatives, 3);
    const crossDs = await call('GET', itemPath(dsB, createdFirst.id), 'rg-alice');
    assert.equal(crossDs.status, 404, crossDs.text);
    assert.equal(codeOf(crossDs.json), 'row_not_found');
    assert.equal(crossDs.text.includes(createdFirst.id), false);
    assert.equal(crossDs.text.includes('FIRST_ROW_SECRET_MARKER'), false);

    const missing = await call('GET', itemPath(dsA, randomUUID()), 'rg-alice');
    assert.equal(missing.status, 404, missing.text);
    assert.equal(codeOf(missing.json), 'row_not_found');

    const crossWsCaller = await call('GET', itemPath(dsA, createdFirst.id), 'rg-bob');
    assert.equal(crossWsCaller.status, 404, crossWsCaller.text);
    assert.equal(codeOf(crossWsCaller.json), 'workspace_not_found');
    assert.equal(crossWsCaller.text.includes(createdFirst.id), false);
    assert.equal(crossWsCaller.text.includes(createdFirst.pageId), false);
    assert.equal(crossWsCaller.text.includes('FIRST_ROW_SECRET_MARKER'), false);
    assert.equal(await countSql(adminPool, CNT + 'rows', []), rowsBeforeNegatives);

    signals.emit('SIGTERM');
    assert.equal(await bounded(running, 15_000), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    try {
      if (done !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        assert.equal(await bounded(done, 15_000), 0);
      }
    } finally {
      try {
        await Promise.all([appPool, adminPool].map((pl) => pl.end()));
      } finally {
        try {
          if (createdDb) {
            await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
          }
          assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
          assert.equal(
            await countSql(maint, CNT + 'pg_stat_activity WHERE datname = $1', [testDb]),
            0,
          );
        } finally {
          await maint.end();
        }
      }
    }
  }
});

test('get single database view over Postgres RLS', { timeout: 120_000 }, async () => {
  type ViewShape = {
    id: string;
    dataSourceId: string;
    name: string;
    config: unknown;
    position: number;
  };
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_viewget_it_' + randomBytes(6).toString('hex');
  const urlForDb = (base: string, db: string) =>
    Object.assign(new URL(base), { pathname: `/${db}` }).href;
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: urlForDb(adminBase, testDb), max: 4 });
  const appPool = new Pool({ connectionString: urlForDb(appBase, testDb), max: 2 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool, appPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pr,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
    const roleRes = await appPool.query(
      'SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    assert.deepEqual(roleRes.rows[0], { u: 'notnote_app', rolsuper: false, rolbypassrls: false });
    const aq = (sql: string, params: unknown[]) => adminPool.query(sql, params);
    for (const subj of ['vg-alice', 'vg-bob']) {
      const uid = resolveStubUserId(subj);
      await aq('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
        uid,
        'stub:' + subj,
        subj,
      ]);
    }
    const ws = randomUUID();
    await aq(WS_SQL, [ws, 'ViewGetWs', 'itvg-' + ws.slice(0, 8)]);
    await aq(MEM_SQL, [ws, resolveStubUserId('vg-alice')]);

    const running = runServer({
      env: {
        API_PORT: '0',
        DATABASE_URL: urlForDb(appBase, testDb),
        DATABASE_ADMIN_URL: urlForDb(adminBase, testDb),
      },
      signals,
      stdout: {
        write: (s: string) => {
          out.push(s);
        },
      },
      stderr: {
        write: (s: string) => {
          errs.push(s);
        },
      },
      stopLimitMs: 2_000,
    });
    done = running;
    for (let i = 0; i < 200 && out.join('').indexOf('Listening on http://') === -1; i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const logText = out.join('');
    const marker = 'Listening on http://';
    const markerAt = logText.indexOf(marker);
    const url =
      markerAt === -1
        ? ''
        : (logText
            .slice(markerAt + 'Listening on '.length)
            .split('\n')[0]
            ?.trim() ?? '');
    assert.ok(url.startsWith('http://'), 'server listening URL not found: ' + logText);
    const call = async (m: string, pth: string, subj?: string, b?: unknown) => {
      const headers: Record<string, string> = {};
      if (subj !== undefined) headers['authorization'] = 'Bearer stub:' + subj;
      if (b !== undefined) headers['content-type'] = 'application/json';
      const payload = b !== undefined && m !== 'GET' ? JSON.stringify(b) : undefined;
      const init = { method: m, headers, ...(payload === undefined ? {} : { body: payload }) };
      const res = await fetch(url + pth, init);
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: res.status, headers: res.headers, text, json };
    };
    const codeOf = (j: unknown) => (j as { error?: { code?: string } }).error?.code ?? '';
    const vp = (dsId: string) => `/v1/workspaces/${ws}/data-sources/${dsId}/views`;
    const vpOne = (dsId: string, viewId: string) => `${vp(dsId)}/${viewId}`;

    const props = [
      p('Name', 'title'),
      p('Notes', 'text'),
      p('Score', 'number'),
      p('Done', 'checkbox'),
    ];
    const dbA = await call('POST', dbP(ws), 'vg-alice', { title: 'View DB A', properties: props });
    assert.equal(dbA.status, 201, dbA.text);
    const dsA = (dbA.json as { dataSourceId: string }).dataSourceId;
    const dbB = await call('POST', dbP(ws), 'vg-alice', { title: 'View DB B', properties: props });
    assert.equal(dbB.status, 201, dbB.text);
    const dsB = (dbB.json as { dataSourceId: string }).dataSourceId;
    assert.notEqual(dsA, dsB);

    const cfg = {
      filters: [
        { prop: 'Score', op: 'gte', value: '5' },
        { prop: 'Done', op: 'eq', value: 'true' },
      ],
      sorts: [{ prop: 'Name', order: 'desc' }],
    };
    const createdRes = await call('POST', vp(dsA), 'vg-alice', {
      name: '  High score  ',
      config: cfg,
    });
    assert.equal(createdRes.status, 201, createdRes.text);
    const createdBody = createdRes.json;
    const created = createdBody as ViewShape;
    assert.equal(created.name, 'High score');

    const got = await call('GET', vpOne(dsA, created.id), 'vg-alice');
    assert.equal(got.status, 200, got.text);
    assert.deepEqual(Object.keys(got.json as object).sort(), [
      'config',
      'dataSourceId',
      'id',
      'name',
      'position',
    ]);
    assert.deepEqual(got.json, createdBody);
    assert.deepEqual((got.json as ViewShape).config, { ...cfg, ...TABLE });
    assert.equal((got.json as ViewShape).dataSourceId, dsA);
    assert.equal((got.json as ViewShape).position, 0);
    const savedCfg = (await aq('SELECT config FROM views WHERE id = $1', [created.id])).rows[0]
      ?.config;
    assert.deepEqual(savedCfg, cfg);

    const crossDs = await call('GET', vpOne(dsB, created.id), 'vg-alice');
    assert.equal(crossDs.status, 404, crossDs.text);
    assert.equal(codeOf(crossDs.json), 'view_not_found');
    assert.equal(crossDs.text.includes(created.id), false);
    assert.equal(crossDs.text.includes('High score'), false);
    assert.equal(
      Number(
        (await aq('SELECT count(*)::int AS c FROM views WHERE id = $1', [created.id])).rows[0]?.c,
      ),
      1,
    );
    const dsAStill = await call('GET', vpOne(dsA, created.id), 'vg-alice');
    assert.equal(dsAStill.status, 200, dsAStill.text);
    assert.deepEqual(dsAStill.json, created);

    const missing = await call('GET', vpOne(dsA, randomUUID()), 'vg-alice');
    assert.equal(missing.status, 404, missing.text);
    assert.equal(codeOf(missing.json), 'view_not_found');

    const nonMember = await call('GET', vpOne(dsA, created.id), 'vg-bob');
    assert.equal(nonMember.status, 404, nonMember.text);
    assert.equal(codeOf(nonMember.json), 'workspace_not_found');

    signals.emit('SIGTERM');
    assert.equal(await bounded(running, 15_000), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    try {
      if (done !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        assert.equal(await bounded(done, 15_000), 0);
      }
    } finally {
      try {
        await Promise.all([appPool, adminPool].map((pl) => pl.end()));
      } finally {
        try {
          if (createdDb) {
            await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
          }
          assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
          assert.equal(
            await countSql(maint, CNT + 'pg_stat_activity WHERE datname = $1', [testDb]),
            0,
          );
        } finally {
          await maint.end();
        }
      }
    }
  }
});

test('data source properties list over Postgres RLS', { timeout: 120_000 }, async () => {
  type PropShape = { name: string; type: string; position: number };
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_dsplist_it_' + randomBytes(6).toString('hex');
  const urlForDb = (base: string, db: string) =>
    Object.assign(new URL(base), { pathname: `/${db}` }).href;
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: urlForDb(adminBase, testDb), max: 4 });
  const appPool = new Pool({ connectionString: urlForDb(appBase, testDb), max: 2 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool, appPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pr,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
    const roleRes = await appPool.query(
      'SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    assert.deepEqual(roleRes.rows[0], { u: 'notnote_app', rolsuper: false, rolbypassrls: false });
    const aq = (sql: string, params: unknown[]) => adminPool.query(sql, params);
    for (const subj of ['dpl-alice', 'dpl-bob']) {
      const uid = resolveStubUserId(subj);
      await aq('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
        uid,
        'stub:' + subj,
        subj,
      ]);
    }
    const options = { options: [] };
    const fetch = checkingFetch({ Score: { format: 'plain' }, Stage: options, Workflow: options });
    const wsA = randomUUID();
    const wsB = randomUUID();
    for (const [ws, label] of [
      [wsA, 'A'],
      [wsB, 'B'],
    ] as const) {
      await aq(WS_SQL, [ws, 'DplWs' + label, 'itdpl' + label.toLowerCase() + '-' + ws.slice(0, 8)]);
    }
    await aq(MEM_SQL, [wsA, resolveStubUserId('dpl-alice')]);
    await aq(MEM_SQL, [wsB, resolveStubUserId('dpl-alice')]);
    await aq(MEM_SQL, [wsB, resolveStubUserId('dpl-bob')]);

    const running = runServer({
      env: {
        API_PORT: '0',
        DATABASE_URL: urlForDb(appBase, testDb),
        DATABASE_ADMIN_URL: urlForDb(adminBase, testDb),
      },
      signals,
      stdout: {
        write: (s: string) => {
          out.push(s);
        },
      },
      stderr: {
        write: (s: string) => {
          errs.push(s);
        },
      },
      stopLimitMs: 2_000,
    });
    done = running;
    for (let i = 0; i < 200 && out.join('').indexOf('Listening on http://') === -1; i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const logText = out.join('');
    const marker = 'Listening on http://';
    const markerAt = logText.indexOf(marker);
    const url =
      markerAt === -1
        ? ''
        : (logText
            .slice(markerAt + 'Listening on '.length)
            .split('\n')[0]
            ?.trim() ?? '');
    assert.ok(url.startsWith('http://'), 'server listening URL not found: ' + logText);
    const call = async (m: string, pth: string, subj?: string, b?: unknown) => {
      const headers: Record<string, string> = {};
      if (subj !== undefined) headers['authorization'] = 'Bearer stub:' + subj;
      if (b !== undefined) headers['content-type'] = 'application/json';
      const payload = b !== undefined && m !== 'GET' ? JSON.stringify(b) : undefined;
      const init = { method: m, headers, ...(payload === undefined ? {} : { body: payload }) };
      const res = await fetch(url + pth, init);
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: res.status, headers: res.headers, text, json };
    };
    const codeOf = (j: unknown) => (j as { error?: { code?: string } }).error?.code ?? '';
    const propUrl = (wsId: string, dsId: string) =>
      `/v1/workspaces/${wsId}/data-sources/${dsId}/properties`;
    const sqlRows = async (wsId: string, dsId: string): Promise<PropShape[]> => {
      const r = await adminPool.query<PropShape>(
        'SELECT name, type, position FROM properties WHERE workspace_id=$1 AND data_source_id=$2 ORDER BY position ASC',
        [wsId, dsId],
      );
      return r.rows.map((row) => ({ name: row.name, type: row.type, position: row.position }));
    };

    const dbA = await call('POST', dbP(wsA), 'dpl-alice', {
      title: 'PropList DB A',
      properties: [
        p('Name', 'title'),
        p('Notes', 'text'),
        p('Score', 'number'),
        p('Stage', 'select'),
        p('Due', 'date'),
      ],
    });
    assert.equal(dbA.status, 201, dbA.text);
    const dsA = (dbA.json as { dataSourceId: string }).dataSourceId;
    const dbB = await call('POST', dbP(wsB), 'dpl-bob', {
      title: 'PropList DB B',
      properties: [p('Name', 'title')],
    });
    assert.equal(dbB.status, 201, dbB.text);
    const dsB = (dbB.json as { dataSourceId: string }).dataSourceId;

    const got1 = await call('GET', propUrl(wsA, dsA), 'dpl-alice');
    assert.equal(got1.status, 200, got1.text);
    assert.deepEqual(Object.keys(got1.json as object), ['properties']);
    const list1 = (got1.json as { properties: PropShape[] }).properties;
    assert.equal(list1.length, 5);
    assert.deepEqual(
      list1.map((item) => item.type),
      ['title', 'text', 'number', 'select', 'date'],
    );
    assert.deepEqual(
      list1.map((item) => item.position),
      [0, 1, 2, 3, 4],
    );
    for (const item of list1) {
      assert.deepEqual(Object.keys(item).sort(), ['name', 'position', 'type']);
    }
    assert.deepEqual(list1, await sqlRows(wsA, dsA));

    assert.equal(await countSql(appPool, CNT + 'properties', []), 0);

    const totalPropsBefore = await countSql(adminPool, CNT + 'properties', []);
    const wsAPropsBefore = await countSql(adminPool, CNT + 'properties WHERE workspace_id = $1', [
      wsA,
    ]);
    for (const subj of ['dpl-alice', 'dpl-bob']) {
      const cross = await call('GET', propUrl(wsB, dsA), subj);
      assert.equal(cross.status, 404, cross.text);
      assert.equal(codeOf(cross.json), 'data_source_not_found');
      assert.equal(cross.text.includes('Stage'), false);
      assert.equal(cross.text.includes(dsA), false);
    }
    const nonMember = await call('GET', propUrl(wsA, dsA), 'dpl-bob');
    assert.equal(nonMember.status, 404, nonMember.text);
    assert.equal(codeOf(nonMember.json), 'workspace_not_found');
    const nonMemberPost = await call('POST', propUrl(wsA, dsA), 'dpl-bob', p('X', 'text'));
    assert.equal(nonMemberPost.status, nonMember.status);
    assert.equal(await countSql(adminPool, CNT + 'properties', []), totalPropsBefore);
    assert.equal(
      await countSql(adminPool, CNT + 'properties WHERE workspace_id = $1', [wsA]),
      wsAPropsBefore,
    );

    const added = await call('POST', propUrl(wsA, dsA), 'dpl-alice', p('Workflow', 'status'));
    assert.equal(added.status, 201, added.text);
    assert.deepEqual(added.json, { name: 'Workflow', type: 'status', position: 5 });

    const got2 = await call('GET', propUrl(wsA, dsA), 'dpl-alice');
    assert.equal(got2.status, 200, got2.text);
    const list2 = (got2.json as { properties: PropShape[] }).properties;
    assert.equal(list2.length, list1.length + 1);
    assert.deepEqual(
      list2.map((item) => item.type),
      ['title', 'text', 'number', 'select', 'date', 'status'],
    );
    assert.deepEqual(list2, await sqlRows(wsA, dsA));
    assert.notEqual(dsA, dsB);

    signals.emit('SIGTERM');
    assert.equal(await bounded(running, 15_000), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    try {
      if (done !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        assert.equal(await bounded(done, 15_000), 0);
      }
    } finally {
      try {
        await Promise.all([appPool, adminPool].map((pl) => pl.end()));
      } finally {
        try {
          if (createdDb) {
            await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
          }
          assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
          assert.equal(
            await countSql(maint, CNT + 'pg_stat_activity WHERE datname = $1', [testDb]),
            0,
          );
        } finally {
          await maint.end();
        }
      }
    }
  }
});

test('duplicate database view over Postgres RLS', { timeout: 120_000 }, async () => {
  type ViewShape = {
    id: string;
    dataSourceId: string;
    name: string;
    config: unknown;
    position: number;
  };
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_vdup_it_' + randomBytes(6).toString('hex');
  const urlForDb = (base: string, db: string) =>
    Object.assign(new URL(base), { pathname: `/${db}` }).href;
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: urlForDb(adminBase, testDb), max: 4 });
  const appPool = new Pool({ connectionString: urlForDb(appBase, testDb), max: 2 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool, appPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pr,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
    const roleRes = await appPool.query(
      'SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    assert.deepEqual(roleRes.rows[0], { u: 'notnote_app', rolsuper: false, rolbypassrls: false });
    const aq = (sql: string, params: unknown[]) => adminPool.query(sql, params);
    for (const subj of ['vdup-alice', 'vdup-bob']) {
      const uid = resolveStubUserId(subj);
      await aq('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
        uid,
        'stub:' + subj,
        subj,
      ]);
    }
    const wsA = randomUUID();
    const wsB = randomUUID();
    await aq(WS_SQL, [wsA, 'VdupWsA', 'itvda-' + wsA.slice(0, 8)]);
    await aq(WS_SQL, [wsB, 'VdupWsB', 'itvdb-' + wsB.slice(0, 8)]);
    const aliceId = resolveStubUserId('vdup-alice');
    await aq(MEM_SQL, [wsA, aliceId]);
    await aq(MEM_SQL, [wsB, aliceId]);

    const running = runServer({
      env: {
        API_PORT: '0',
        DATABASE_URL: urlForDb(appBase, testDb),
        DATABASE_ADMIN_URL: urlForDb(adminBase, testDb),
      },
      signals,
      stdout: {
        write: (s: string) => {
          out.push(s);
        },
      },
      stderr: {
        write: (s: string) => {
          errs.push(s);
        },
      },
      stopLimitMs: 2_000,
    });
    done = running;
    for (let i = 0; i < 200 && out.join('').indexOf('Listening on http://') === -1; i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const logText = out.join('');
    const marker = 'Listening on http://';
    const markerAt = logText.indexOf(marker);
    const url =
      markerAt === -1
        ? ''
        : (logText
            .slice(markerAt + 'Listening on '.length)
            .split('\n')[0]
            ?.trim() ?? '');
    assert.ok(url.startsWith('http://'), 'server listening URL not found: ' + logText);
    const call = async (m: string, pth: string, subj?: string, b?: unknown) => {
      const headers: Record<string, string> = {};
      if (subj !== undefined) headers['authorization'] = 'Bearer stub:' + subj;
      if (b !== undefined) headers['content-type'] = 'application/json';
      const payload = b !== undefined && m !== 'GET' ? JSON.stringify(b) : undefined;
      const init = { method: m, headers, ...(payload === undefined ? {} : { body: payload }) };
      const res = await fetch(url + pth, init);
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: res.status, headers: res.headers, text, json };
    };
    const codeOf = (j: unknown) => (j as { error?: { code?: string } }).error?.code ?? '';
    const vp = (wsId: string, dsId: string) => `/v1/workspaces/${wsId}/data-sources/${dsId}/views`;
    const dupUrl = (wsId: string, dsId: string, viewId: string) =>
      `${vp(wsId, dsId)}/${viewId}/duplicate`;
    const dsViewCountSql = CNT + 'views WHERE workspace_id = $1 AND data_source_id = $2';
    const dsViewCount = (wsId: string, dsId: string) =>
      countSql(adminPool, dsViewCountSql, [wsId, dsId]);
    const sqlConfigText = async (wsId: string, viewId: string): Promise<string> => {
      const r = await adminPool.query<{ t: string }>(
        'SELECT config::text AS t FROM views WHERE workspace_id = $1 AND id = $2',
        [wsId, viewId],
      );
      return String(r.rows[0]?.t ?? '');
    };
    const assertSameJsonb = async (srcId: string, copyId: string, wsId: string) => {
      const srcText = await sqlConfigText(wsId, srcId);
      assert.notEqual(srcText, '');
      const copyText = await sqlConfigText(wsId, copyId);
      assert.equal(copyText, srcText);
      const eqRes = await adminPool.query<{ same: boolean }>(
        'SELECT (config = $1::jsonb) AS same FROM views WHERE workspace_id = $2 AND id = $3',
        [srcText, wsId, copyId],
      );
      assert.equal(eqRes.rows[0]?.same, true);
    };

    const props = [
      p('Name', 'title'),
      p('Notes', 'text'),
      p('Score', 'number'),
      p('Done', 'checkbox'),
    ];
    const dbA = await call('POST', dbP(wsA), 'vdup-alice', {
      title: 'Vdup DB A',
      properties: props,
    });
    assert.equal(dbA.status, 201, dbA.text);
    const dsA = (dbA.json as { dataSourceId: string }).dataSourceId;
    const dbB = await call('POST', dbP(wsA), 'vdup-alice', {
      title: 'Vdup DB B',
      properties: props,
    });
    assert.equal(dbB.status, 201, dbB.text);
    const dsB = (dbB.json as { dataSourceId: string }).dataSourceId;
    const dbW2 = await call('POST', dbP(wsB), 'vdup-alice', {
      title: 'Vdup WS B DB',
      properties: props,
    });
    assert.equal(dbW2.status, 201, dbW2.text);
    const dsB2 = (dbW2.json as { dataSourceId: string }).dataSourceId;
    assert.notEqual(dsA, dsB);

    const bOwnRes = await call('POST', vp(wsA, dsB), 'vdup-alice', { name: 'Existing in B' });
    assert.equal(bOwnRes.status, 201, bOwnRes.text);

    const cfg = {
      filters: [
        { prop: 'Score', op: 'gte', value: '5' },
        { prop: 'Done', op: 'eq', value: 'true' },
      ],
      sorts: [{ prop: 'Name', order: 'desc' }],
    };
    const createdRes = await call('POST', vp(wsA, dsA), 'vdup-alice', {
      name: 'Source view',
      config: cfg,
    });
    assert.equal(createdRes.status, 201, createdRes.text);
    const source = createdRes.json as ViewShape;
    assert.equal(source.position, 0);
    assert.equal(source.name, 'Source view');

    const c1Res = await call('POST', dupUrl(wsA, dsA, source.id), 'vdup-alice', {
      name: 'Copy one',
    });
    assert.equal(c1Res.status, 201, c1Res.text);
    const copy1 = c1Res.json as ViewShape;
    assert.deepEqual(Object.keys(copy1).sort(), [
      'config',
      'dataSourceId',
      'id',
      'name',
      'position',
    ]);
    assert.notEqual(copy1.id, source.id);
    assert.equal(copy1.dataSourceId, dsA);
    assert.equal(copy1.name, 'Copy one');
    assert.equal(copy1.position, 1);
    assert.deepEqual(copy1.config, { ...cfg, ...TABLE });

    const c2Res = await call('POST', dupUrl(wsA, dsA, source.id), 'vdup-alice', {
      name: 'Copy two',
    });
    assert.equal(c2Res.status, 201, c2Res.text);
    const copy2 = c2Res.json as ViewShape;
    assert.notEqual(copy2.id, source.id);
    assert.notEqual(copy2.id, copy1.id);
    assert.equal(copy2.name, 'Copy two');
    assert.equal(copy2.position, 2);
    assert.deepEqual(copy2.config, { ...cfg, ...TABLE });

    const listRes = await call('GET', vp(wsA, dsA), 'vdup-alice');
    assert.equal(listRes.status, 200, listRes.text);
    const listed = (listRes.json as { views: ViewShape[] }).views;
    assert.deepEqual(
      listed.map((v) => [v.id, v.name, v.position]),
      [
        [source.id, 'Source view', 0],
        [copy1.id, 'Copy one', 1],
        [copy2.id, 'Copy two', 2],
      ],
    );
    await assertSameJsonb(source.id, copy1.id, wsA);
    await assertSameJsonb(source.id, copy2.id, wsA);

    const rlsRows = await withWorkspaceTransaction(appPool, wsA, (cl) =>
      cl.query<{ id: string; t: string }>(
        'SELECT id, config::text AS t FROM views WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY position ASC',
        [wsA, dsA],
      ),
    );
    assert.equal(rlsRows.rows.length, 3);
    assert.equal(String(rlsRows.rows[1]?.t ?? ''), String(rlsRows.rows[0]?.t ?? ''));
    assert.equal(await countSql(appPool, CNT + 'views', []), 0);

    const rawSrcRes = await call('POST', vp(wsA, dsA), 'vdup-alice', { name: 'Raw source' });
    assert.equal(rawSrcRes.status, 201, rawSrcRes.text);
    const rawSrc = rawSrcRes.json as ViewShape;
    assert.equal(rawSrc.position, 3);
    const bigIntLiteral = '1' + '0'.repeat(40);
    const rawJson =
      '{"filters":[{"op":"gt","prop":"Score","value":123456789012345678901234567890}],' +
      '"meta":{"big":' +
      bigIntLiteral +
      '},"sorts":[]}';
    const updRaw = await withWorkspaceTransaction(appPool, wsA, (cl) =>
      cl.query('UPDATE views SET config = $1::jsonb WHERE workspace_id = $2 AND id = $3', [
        rawJson,
        wsA,
        rawSrc.id,
      ]),
    );
    assert.equal(updRaw.rowCount, 1);
    const rawCopyRes = await call('POST', dupUrl(wsA, dsA, rawSrc.id), 'vdup-alice', {
      name: 'Raw copy',
    });
    assert.equal(rawCopyRes.status, 201, rawCopyRes.text);
    const rawCopy = rawCopyRes.json as ViewShape;
    assert.equal(rawCopy.position, 4);
    await assertSameJsonb(rawSrc.id, rawCopy.id, wsA);
    const rawCopyText = await sqlConfigText(wsA, rawCopy.id);
    assert.ok(rawCopyText.includes('123456789012345678901234567890'), rawCopyText);
    assert.ok(rawCopyText.includes(bigIntLiteral), rawCopyText);
    assert.ok(rawCopyRes.text.includes('123456789012345678901234567890'), rawCopyRes.text);
    assert.ok(rawCopyRes.text.includes(bigIntLiteral), rawCopyRes.text);

    const countBeforeConflicts = await dsViewCount(wsA, dsA);
    for (const badName of [source.name, '  Source view  ', 'Copy one']) {
      const conflict = await call('POST', dupUrl(wsA, dsA, source.id), 'vdup-alice', {
        name: badName,
      });
      assert.equal(conflict.status, 409, conflict.text);
      assert.equal(codeOf(conflict.json), 'view_name_conflict');
      assert.equal(await dsViewCount(wsA, dsA), countBeforeConflicts);
    }

    const crossDs = await call('POST', dupUrl(wsA, dsB, source.id), 'vdup-alice', {
      name: 'Cross DS copy',
    });
    assert.equal(crossDs.status, 404, crossDs.text);
    assert.equal(codeOf(crossDs.json), 'view_not_found');
    assert.equal(crossDs.text.includes('Source view'), false);
    assert.equal(await dsViewCount(wsA, dsB), 1);
    assert.equal(await dsViewCount(wsA, dsA), countBeforeConflicts);

    const wsBBefore = await dsViewCount(wsB, dsB2);
    const crossWs = await call('POST', dupUrl(wsB, dsB2, source.id), 'vdup-alice', {
      name: 'Cross WS copy',
    });
    assert.equal(crossWs.status, 404, crossWs.text);
    assert.equal(codeOf(crossWs.json), 'view_not_found');
    assert.equal(await dsViewCount(wsB, dsB2), wsBBefore);

    const missing = await call('POST', dupUrl(wsA, dsA, randomUUID()), 'vdup-alice', {
      name: 'Missing source',
    });
    assert.equal(missing.status, 404, missing.text);
    assert.equal(codeOf(missing.json), 'view_not_found');

    const nonMember = await call('POST', dupUrl(wsA, dsA, source.id), 'vdup-bob', {
      name: 'Non-member copy',
    });
    assert.equal(nonMember.status, 404, nonMember.text);
    assert.equal(codeOf(nonMember.json), 'workspace_not_found');

    for (const badBody of [{}, { name: '', config: {} }, { name: 'x', extra: 1 }]) {
      const bad = await call('POST', dupUrl(wsA, dsA, source.id), 'vdup-alice', badBody);
      assert.equal(bad.status, 400, bad.text);
      assert.equal(codeOf(bad.json), 'invalid_body');
    }
    const wrongMethod = await call('GET', dupUrl(wsA, dsA, source.id), 'vdup-alice');
    assert.equal(wrongMethod.status, 405, wrongMethod.text);
    assert.equal(wrongMethod.headers.get('allow'), 'POST');
    const noAuth = await call('POST', dupUrl(wsA, dsA, source.id), undefined, { name: 'No auth' });
    assert.equal(noAuth.status, 401, noAuth.text);

    assert.equal(await dsViewCount(wsA, dsA), countBeforeConflicts);
    assert.equal(await dsViewCount(wsA, dsB), 1);
    assert.equal(await dsViewCount(wsB, dsB2), wsBBefore);

    const raceName = 'Race dup ' + randomBytes(4).toString('hex');
    const raceResults = await Promise.all([
      call('POST', dupUrl(wsA, dsA, source.id), 'vdup-alice', { name: raceName }),
      call('POST', dupUrl(wsA, dsA, source.id), 'vdup-alice', { name: raceName }),
    ]);
    const raceStatuses = raceResults.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(raceStatuses, [201, 409], raceResults.map((r) => r.text).join(' | '));
    assert.equal(
      await countSql(adminPool, dsViewCountSql + ' AND name = $3', [wsA, dsA, raceName]),
      1,
    );
    assert.equal(await dsViewCount(wsA, dsA), countBeforeConflicts + 1);
    assert.deepEqual(errs, []);

    signals.emit('SIGTERM');
    assert.equal(await bounded(running, 15_000), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    try {
      if (done !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        assert.equal(await bounded(done, 15_000), 0);
      }
    } finally {
      try {
        await Promise.all([appPool, adminPool].map((pl) => pl.end()));
      } finally {
        try {
          if (createdDb) {
            await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
          }
          assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
          assert.equal(
            await countSql(maint, CNT + 'pg_stat_activity WHERE datname = $1', [testDb]),
            0,
          );
        } finally {
          await maint.end();
        }
      }
    }
  }
});

test('database view reorder over Postgres RLS', { timeout: 120_000 }, async () => {
  type ViewShape = {
    id: string;
    dataSourceId: string;
    name: string;
    config: unknown;
    position: number;
  };
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_vorder_it_' + randomBytes(6).toString('hex');
  const urlForDb = (base: string, db: string) =>
    Object.assign(new URL(base), { pathname: `/${db}` }).href;
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: urlForDb(adminBase, testDb), max: 4 });
  const appPool = new Pool({ connectionString: urlForDb(appBase, testDb), max: 2 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool, appPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pr,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
    const roleRes = await appPool.query(
      'SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    assert.deepEqual(roleRes.rows[0], { u: 'notnote_app', rolsuper: false, rolbypassrls: false });
    const aq = (sql: string, params: unknown[]) => adminPool.query(sql, params);
    for (const subj of ['vorder-alice', 'vorder-bob']) {
      const uid = resolveStubUserId(subj);
      await aq('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
        uid,
        'stub:' + subj,
        subj,
      ]);
    }
    const ws = randomUUID();
    await aq(WS_SQL, [ws, 'VorderWS', 'itvo-' + ws.slice(0, 8)]);
    await aq(MEM_SQL, [ws, resolveStubUserId('vorder-alice')]);

    const running = runServer({
      env: {
        API_PORT: '0',
        DATABASE_URL: urlForDb(appBase, testDb),
        DATABASE_ADMIN_URL: urlForDb(adminBase, testDb),
      },
      signals,
      stdout: {
        write: (s: string) => {
          out.push(s);
        },
      },
      stderr: {
        write: (s: string) => {
          errs.push(s);
        },
      },
      stopLimitMs: 2_000,
    });
    done = running;
    for (let i = 0; i < 200 && out.join('').indexOf('Listening on http://') === -1; i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const logText = out.join('');
    const marker = 'Listening on http://';
    const markerAt = logText.indexOf(marker);
    const url =
      markerAt === -1
        ? ''
        : (logText
            .slice(markerAt + 'Listening on '.length)
            .split('\n')[0]
            ?.trim() ?? '');
    assert.ok(url.startsWith('http://'), 'server listening URL not found: ' + logText);
    const call = async (m: string, pth: string, subj?: string, b?: unknown) => {
      const headers: Record<string, string> = {};
      if (subj !== undefined) headers['authorization'] = 'Bearer stub:' + subj;
      if (b !== undefined) headers['content-type'] = 'application/json';
      const payload = b !== undefined && m !== 'GET' ? JSON.stringify(b) : undefined;
      const init = { method: m, headers, ...(payload === undefined ? {} : { body: payload }) };
      const res = await fetch(url + pth, init);
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: res.status, headers: res.headers, text, json };
    };
    const codeOf = (j: unknown) => (j as { error?: { code?: string } }).error?.code ?? '';
    const vp = (dsId: string) => `/v1/workspaces/${ws}/data-sources/${dsId}/views`;
    const orderP = (dsId: string) => `/v1/workspaces/${ws}/data-sources/${dsId}/views-order`;
    const props = [
      p('Name', 'title'),
      p('Notes', 'text'),
      p('Score', 'number'),
      p('Done', 'checkbox'),
    ];
    const createView = async (dsId: string, name: string, config?: unknown): Promise<ViewShape> => {
      const r = await call('POST', vp(dsId), 'vorder-alice', {
        name,
        ...(config === undefined ? {} : { config }),
      });
      assert.equal(r.status, 201, r.text);
      return r.json as ViewShape;
    };
    const positionPairs = async (dsId: string): Promise<unknown> => {
      const r = await adminPool.query<{ pairs: unknown }>(
        'SELECT jsonb_agg(jsonb_build_array(name, position) ORDER BY position ASC, name ASC) AS pairs FROM views WHERE workspace_id = $1 AND data_source_id = $2',
        [ws, dsId],
      );
      return r.rows[0]?.pairs;
    };
    const configText = async (viewId: string): Promise<string> => {
      const r = await adminPool.query<{ t: string }>(
        'SELECT config::text AS t FROM views WHERE workspace_id = $1 AND id = $2',
        [ws, viewId],
      );
      return String(r.rows[0]?.t ?? '');
    };

    const db1 = await call('POST', dbP(ws), 'vorder-alice', {
      title: 'Vorder DB 1',
      properties: props,
    });
    assert.equal(db1.status, 201, db1.text);
    const ds1 = (db1.json as { dataSourceId: string }).dataSourceId;
    const db2 = await call('POST', dbP(ws), 'vorder-alice', {
      title: 'Vorder DB 2',
      properties: props,
    });
    assert.equal(db2.status, 201, db2.text);
    const ds2 = (db2.json as { dataSourceId: string }).dataSourceId;
    assert.notEqual(ds1, ds2);

    const cfg = {
      filters: [
        { prop: 'Score', op: 'gte', value: '5' },
        { prop: 'Done', op: 'eq', value: 'true' },
      ],
      sorts: [{ prop: 'Name', order: 'desc' }],
    };
    const a = await createView(ds1, 'A', cfg);
    const b = await createView(ds1, 'B');
    const c = await createView(ds1, 'C');
    const d = await createView(ds1, 'D');
    const e = await createView(ds2, 'E');
    const aConfigBefore = await configText(a.id);
    assert.ok(aConfigBefore.includes('"filters"'), aConfigBefore);

    const list0 = await call('GET', vp(ds1), 'vorder-alice');
    assert.equal(list0.status, 200, list0.text);
    assert.deepEqual(
      (list0.json as { views: ViewShape[] }).views.map((v) => [v.name, v.position]),
      [
        ['A', 0],
        ['B', 1],
        ['C', 2],
        ['D', 3],
      ],
    );

    const reversed = await call('PUT', orderP(ds1), 'vorder-alice', {
      viewIds: [d.id, c.id, b.id, a.id],
    });
    assert.equal(reversed.status, 200, reversed.text);
    const reversedViews = (reversed.json as { views: ViewShape[] }).views;
    assert.deepEqual(
      reversedViews.map((v) => v.name),
      ['D', 'C', 'B', 'A'],
    );
    assert.deepEqual(
      reversedViews.map((v) => v.position),
      [0, 1, 2, 3],
    );
    assert.equal(reversedViews[3]?.id, a.id);
    assert.deepEqual(reversedViews[3]?.config, { ...cfg, ...TABLE });
    const listAfter = await call('GET', vp(ds1), 'vorder-alice');
    assert.equal(listAfter.status, 200, listAfter.text);
    assert.deepEqual(listAfter.json, reversed.json);
    const sqlOrder = await adminPool.query<{ name: string; position: number }>(
      'SELECT name, position FROM views WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY position ASC',
      [ws, ds1],
    );
    assert.deepEqual(
      sqlOrder.rows.map((r) => [r.name, r.position]),
      [
        ['D', 0],
        ['C', 1],
        ['B', 2],
        ['A', 3],
      ],
    );
    assert.equal(await configText(a.id), aConfigBefore);
    const rlsOrder = await withWorkspaceTransaction(appPool, ws, (cl) =>
      cl.query<{ name: string; position: number }>(
        'SELECT name, position FROM views WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY position ASC',
        [ws, ds1],
      ),
    );
    assert.deepEqual(
      rlsOrder.rows.map((r) => [r.name, r.position]),
      [
        ['D', 0],
        ['C', 1],
        ['B', 2],
        ['A', 3],
      ],
    );

    const pairsBeforeFail = await positionPairs(ds1);
    const failed = await call('PUT', orderP(ds1), 'vorder-alice', {
      viewIds: [a.id, b.id, c.id],
    });
    assert.equal(failed.status, 400, failed.text);
    assert.equal(codeOf(failed.json), 'invalid_body');
    assert.deepEqual(await positionPairs(ds1), pairsBeforeFail);

    const pairs1Before = await positionPairs(ds1);
    const pairs2Before = await positionPairs(ds2);
    const foreign = await call('PUT', orderP(ds1), 'vorder-alice', {
      viewIds: [a.id, b.id, c.id, e.id],
    });
    assert.equal(foreign.status, 400, foreign.text);
    assert.equal(codeOf(foreign.json), 'invalid_body');
    assert.deepEqual(await positionPairs(ds1), pairs1Before);
    assert.deepEqual(await positionPairs(ds2), pairs2Before);

    const perm1 = [b.id, a.id, d.id, c.id];
    const perm2 = [c.id, d.id, a.id, b.id];
    const [r1, r2] = await Promise.all([
      call('PUT', orderP(ds1), 'vorder-alice', { viewIds: perm1 }),
      call('PUT', orderP(ds1), 'vorder-alice', { viewIds: perm2 }),
    ]);
    assert.equal(r1.status, 200, r1.text);
    assert.equal(r2.status, 200, r2.text);
    const views1 = (r1.json as { views: ViewShape[] }).views;
    const views2 = (r2.json as { views: ViewShape[] }).views;
    assert.deepEqual(
      views1.map((v) => v.id),
      perm1,
    );
    assert.deepEqual(
      views1.map((v) => v.position),
      [0, 1, 2, 3],
    );
    assert.deepEqual(
      views2.map((v) => v.id),
      perm2,
    );
    assert.deepEqual(
      views2.map((v) => v.position),
      [0, 1, 2, 3],
    );
    const distinct = await adminPool.query<{ c: number; mn: number; mx: number }>(
      'SELECT count(DISTINCT position)::int AS c, min(position)::int AS mn, max(position)::int AS mx FROM views WHERE workspace_id = $1 AND data_source_id = $2',
      [ws, ds1],
    );
    assert.deepEqual(distinct.rows[0], { c: 4, mn: 0, mx: 3 });
    const finalOrder = await adminPool.query<{ id: string }>(
      'SELECT id FROM views WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY position ASC',
      [ws, ds1],
    );
    const finalIds = finalOrder.rows.map((r) => r.id);
    assert.ok(
      JSON.stringify(finalIds) === JSON.stringify(perm1) ||
        JSON.stringify(finalIds) === JSON.stringify(perm2),
      'final order must be one requested permutation: ' + JSON.stringify(finalIds),
    );

    const nonMember = await call('PUT', orderP(ds1), 'vorder-bob', { viewIds: perm1 });
    assert.equal(nonMember.status, 404, nonMember.text);
    assert.equal(codeOf(nonMember.json), 'workspace_not_found');
    const noAuth = await call('PUT', orderP(ds1), undefined, { viewIds: perm1 });
    assert.equal(noAuth.status, 401, noAuth.text);
    assert.equal(await countSql(appPool, CNT + 'views', []), 0);
    assert.deepEqual(errs, []);

    signals.emit('SIGTERM');
    assert.equal(await bounded(running, 15_000), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    try {
      if (done !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        assert.equal(await bounded(done, 15_000), 0);
      }
    } finally {
      try {
        await Promise.all([appPool, adminPool].map((pl) => pl.end()));
      } finally {
        try {
          if (createdDb) {
            await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
          }
          assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
          assert.equal(
            await countSql(maint, CNT + 'pg_stat_activity WHERE datname = $1', [testDb]),
            0,
          );
        } finally {
          await maint.end();
        }
      }
    }
  }
});

test('property column reorder over Postgres RLS', { timeout: 120_000 }, async () => {
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_porder_it_' + randomBytes(6).toString('hex');
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: withDb(adminBase, testDb), max: 4 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pr,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
    for (const subj of ['porder-alice', 'porder-bob'])
      await adminPool.query(
        'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)',
        [resolveStubUserId(subj), 'stub:' + subj, subj],
      );
    const ws = randomUUID();
    await adminPool.query(WS_SQL, [ws, 'PorderWS', 'itpo-' + ws.slice(0, 8)]);
    await adminPool.query(MEM_SQL, [ws, resolveStubUserId('porder-alice')]);

    done = runServer({
      env: {
        API_PORT: '0',
        DATABASE_URL: withDb(appBase, testDb),
        DATABASE_ADMIN_URL: withDb(adminBase, testDb),
      },
      signals,
      stdout: { write: (s: string) => out.push(s) },
      stderr: { write: (s: string) => errs.push(s) },
      stopLimitMs: 2_000,
    });
    for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
    assert.ok(url !== '', 'server listening URL not found');
    const call = async (method: string, path: string, body?: unknown, subj = 'porder-alice') => {
      const res = await fetch(url + path, {
        method,
        headers: { authorization: 'Bearer stub:' + subj, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, text, json: JSON.parse(text) as unknown };
    };
    const propsP = (ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}/properties`;
    const reorder = (ds: string, names: string[], subj?: string) =>
      call('PUT', propsP(ds) + '-order', { names }, subj);
    const createDb = async (title: string): Promise<string> => {
      const properties = [p('T', 'title'), p('B', 'text'), p('N', 'number'), p('C', 'checkbox')];
      const r = await call('POST', dbP(ws), { title, properties });
      assert.equal(r.status, 201, r.text);
      return (r.json as { dataSourceId: string }).dataSourceId;
    };
    const selectAll = async (sql: string, ds: string) =>
      (await adminPool.query<Record<string, unknown>>(sql, [ws, ds])).rows;
    const positions = async (ds: string) =>
      (
        await selectAll(
          'SELECT name, position FROM properties WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY position ASC, name ASC',
          ds,
        )
      ).map((r) => [r['name'], r['position']]);
    const untouched = async (ds: string) => ({
      properties: await selectAll(
        'SELECT id, name, type, config::text AS config, created_at FROM properties WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY id',
        ds,
      ),
      rows: await selectAll(
        'SELECT id, page_id, values::text AS values, updated_at FROM rows WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY id',
        ds,
      ),
      views: await selectAll(
        'SELECT id, name, config::text AS config, position, updated_at FROM views WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY id',
        ds,
      ),
    });
    const indexed = (names: string[]) => names.map((name, position) => [name, position]);

    const ds1 = await createDb('Porder 1');
    const ds2 = await createDb('Porder 2');
    for (const ds of [ds1, ds2]) {
      const row = await call('POST', rp(ws, ds), mkVal('one', 'text', 7, true));
      assert.equal(row.status, 201, row.text);
    }
    const view = await call('POST', `/v1/workspaces/${ws}/data-sources/${ds1}/views`, {
      name: 'V',
      config: { filters: [], sorts: [{ prop: 'N', order: 'desc' }] },
    });
    assert.equal(view.status, 201, view.text);
    await adminPool.query(
      'UPDATE properties SET config = $3::jsonb WHERE workspace_id = $1 AND data_source_id = $2 AND name = $4',
      [ws, ds1, '{"format":"percent","precision":2}', 'N'],
    );
    const before1 = await untouched(ds1);
    const before2 = await untouched(ds2);
    assert.equal(before1.properties.length, 4);
    assert.equal(before1.rows.length, 1);
    assert.equal(before1.views.length, 1);

    const order = ['C', 'N', 'T', 'B'];
    const ok = await reorder(ds1, order);
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(ok.json, {
      properties: [
        { name: 'C', type: 'checkbox', position: 0, config: {} },
        { name: 'N', type: 'number', position: 1, config: { format: 'percent' } },
        { name: 'T', type: 'title', position: 2, config: {} },
        { name: 'B', type: 'text', position: 3, config: {} },
      ],
    });
    const listed = await call('GET', propsP(ds1));
    assert.equal(listed.text, ok.text);
    assert.deepEqual(await positions(ds1), indexed(order));
    assert.deepEqual(await untouched(ds1), before1);

    for (const names of [
      ['T', 'B', 'N'],
      ['T', 'B', 'N', 'X'],
      ['T', 'B', 'N', 'N'],
      ['T', 'B', 'N', 'c'],
    ]) {
      const bad = await reorder(ds1, names);
      assert.equal(bad.status, 400, bad.text);
      assert.equal((bad.json as { error: { code: string } }).error.code, 'invalid_body');
      assert.deepEqual(await positions(ds1), indexed(order));
    }
    const stranger = await reorder(ds1, ['T', 'B', 'N', 'C'], 'porder-bob');
    assert.equal(stranger.status, 404, stranger.text);
    assert.deepEqual(await positions(ds1), indexed(order));

    const perm1 = ['B', 'T', 'C', 'N'];
    const perm2 = ['N', 'C', 'B', 'T'];
    const raced = await Promise.all([reorder(ds1, perm1), reorder(ds1, perm2)]);
    assert.deepEqual(
      raced.map((r) => r.status),
      [200, 200],
    );
    const final = await positions(ds1);
    assert.deepEqual(
      final.map(([, position]) => position),
      [0, 1, 2, 3],
    );
    const finalNames = final.map(([name]) => name).join();
    assert.ok([perm1.join(), perm2.join()].includes(finalNames), finalNames);

    assert.deepEqual(await untouched(ds1), before1);
    assert.deepEqual(await untouched(ds2), before2);
    assert.deepEqual(await positions(ds2), indexed(['T', 'B', 'N', 'C']));
    assert.deepEqual(errs, []);

    signals.emit('SIGTERM');
    assert.equal(await bounded(done, 15_000), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    try {
      if (done !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        assert.equal(await bounded(done, 15_000), 0);
      }
    } finally {
      try {
        await adminPool.end();
      } finally {
        try {
          if (createdDb) await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
          assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
        } finally {
          await maint.end();
        }
      }
    }
  }
});

test('database row paging over Postgres RLS', { timeout: 120_000 }, async () => {
  type Page = { rows: RowDto[]; nextOffset?: number | null };
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_paging_it_' + randomBytes(6).toString('hex');
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: withDb(adminBase, testDb), max: 4 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pr,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
    for (const subj of ['paging-alice', 'paging-bob'])
      await adminPool.query(
        'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)',
        [resolveStubUserId(subj), 'stub:' + subj, subj],
      );
    const ws = randomUUID();
    await adminPool.query(WS_SQL, [ws, 'PagingWS', 'itpg-' + ws.slice(0, 8)]);
    await adminPool.query(MEM_SQL, [ws, resolveStubUserId('paging-alice')]);

    done = runServer({
      env: {
        API_PORT: '0',
        DATABASE_URL: withDb(appBase, testDb),
        DATABASE_ADMIN_URL: withDb(adminBase, testDb),
      },
      signals,
      stdout: { write: (s: string) => out.push(s) },
      stderr: { write: (s: string) => errs.push(s) },
      stopLimitMs: 2_000,
    });
    for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
    assert.ok(url !== '', 'server listening URL not found');
    const call = async (method: string, path: string, body?: unknown, subj = 'paging-alice') => {
      const res = await fetch(url + path, {
        method,
        headers: { authorization: 'Bearer stub:' + subj, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, text, json: JSON.parse(text) as unknown };
    };
    const createDb = async (title: string): Promise<string> => {
      const properties = [p('T', 'title'), p('B', 'text'), p('N', 'number'), p('C', 'checkbox')];
      const r = await call('POST', dbP(ws), { title, properties });
      assert.equal(r.status, 201, r.text);
      return (r.json as { dataSourceId: string }).dataSourceId;
    };
    const addRows = async (ds: string, items: unknown[]) => {
      const r = await call('POST', `/v1/workspaces/${ws}/data-sources/${ds}/bulk-rows`, { items });
      assert.equal(r.status, 201, r.text);
    };
    const list = async (ds: string, params: Record<string, string>): Promise<Page> => {
      const r = await call('GET', rp(ws, ds) + '?' + new URLSearchParams(params).toString());
      assert.equal(r.status, 200, r.text);
      return r.json as Page;
    };
    const follow = async (ds: string, params: Record<string, string>, limit: number) => {
      const rows: RowDto[] = [];
      let offset: number | null = 0;
      while (offset !== null) {
        const page: Page = await list(ds, {
          ...params,
          limit: String(limit),
          offset: String(offset),
        });
        assert.deepEqual(Object.keys(page).sort(), ['nextOffset', 'rows']);
        rows.push(...page.rows);
        const next: number | null | undefined = page.nextOffset;
        assert.ok(next !== undefined);
        if (next !== null) {
          assert.equal(next, offset + limit);
          assert.equal(page.rows.length, limit);
        }
        offset = next;
      }
      return rows;
    };

    const ds = await createDb('Paging');
    const other = await createDb('Other');
    await addRows(ds, [
      mkVal('a', 'x', 2, true),
      mkVal('b', 'x', 1, true),
      mkVal('c', 'y', 2, false),
      mkVal('d', 'x', 2, true),
      mkVal('e', 'y', 1, true),
      mkVal('f', 'x', 10, false),
      mkVal('g', 'x', 1, true),
      mkVal('h', 'y', 2, true),
      { values: { T: 'i' } },
    ]);
    await addRows(other, [mkVal('foreign', 'x', 2, true)]);

    const queries: [Record<string, string>, number][] = [
      [{}, 9],
      [{ sortProp: 'N', order: 'asc' }, 9],
      [{ sortProp: 'N', order: 'desc' }, 9],
      [{ sortProp: 'B', order: 'asc' }, 9],
      [{ sortProp: 'B', order: 'desc' }, 9],
      [{ filterProp: 'C', op: 'eq', value: 'true', sortProp: 'N', order: 'desc' }, 6],
    ];
    for (const [params, total] of queries) {
      const unpaged = await list(ds, params);
      assert.deepEqual(Object.keys(unpaged), ['rows']);
      assert.equal(unpaged.rows.length, total);
      assert.equal(new Set(unpaged.rows.map((r) => r.id)).size, total);
      for (const limit of [1, 2, 3, total, 200])
        assert.deepEqual(await follow(ds, params, limit), unpaged.rows);
    }
    assert.deepEqual(await list(ds, { limit: '3', offset: '9' }), { rows: [], nextOffset: null });

    const big = await createDb('Big');
    for (let start = 0; start < 205; start += 50)
      await addRows(
        big,
        Array.from({ length: Math.min(50, 205 - start) }, (_, i) =>
          mkVal('r' + String(start + i), 'x', (start + i) % 4, true),
        ),
      );
    const sorted = { sortProp: 'N', order: 'asc' };
    const capped = await list(big, sorted);
    assert.equal(capped.rows.length, 200);
    const everything = await follow(big, sorted, 200);
    assert.equal(everything.length, 205);
    assert.equal(new Set(everything.map((r) => r.id)).size, 205);
    assert.deepEqual(everything.slice(0, 200), capped.rows);

    for (const query of ['limit=0', 'limit=201', 'limit=', 'offset=-1', 'offset=1000001']) {
      const bad = await call('GET', rp(ws, ds) + '?' + query);
      assert.equal(bad.status, 400, bad.text);
      assert.equal((bad.json as { error: { code: string } }).error.code, 'invalid_query');
    }
    const stranger = await call('GET', rp(ws, ds) + '?limit=1', undefined, 'paging-bob');
    assert.equal(stranger.status, 404, stranger.text);
    assert.deepEqual(errs, []);

    signals.emit('SIGTERM');
    assert.equal(await bounded(done, 15_000), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    try {
      if (done !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        assert.equal(await bounded(done, 15_000), 0);
      }
    } finally {
      try {
        await adminPool.end();
      } finally {
        try {
          if (createdDb) await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
          assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
        } finally {
          await maint.end();
        }
      }
    }
  }
});

test('saved view rows over Postgres RLS', { timeout: 120_000 }, async () => {
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_viewrows_it_' + randomBytes(6).toString('hex');
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: withDb(adminBase, testDb), max: 4 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pr,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
    for (const subj of ['viewrows-alice', 'viewrows-bob'])
      await adminPool.query(
        'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)',
        [resolveStubUserId(subj), 'stub:' + subj, subj],
      );
    const ws = randomUUID();
    await adminPool.query(WS_SQL, [ws, 'ViewRowsWS', 'itvr-' + ws.slice(0, 8)]);
    await adminPool.query(MEM_SQL, [ws, resolveStubUserId('viewrows-alice')]);

    done = runServer({
      env: {
        API_PORT: '0',
        DATABASE_URL: withDb(appBase, testDb),
        DATABASE_ADMIN_URL: withDb(adminBase, testDb),
      },
      signals,
      stdout: { write: (s: string) => out.push(s) },
      stderr: { write: (s: string) => errs.push(s) },
      stopLimitMs: 2_000,
    });
    for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
    assert.ok(url !== '', 'server listening URL not found');
    const call = async (method: string, path: string, body?: unknown, subj = 'viewrows-alice') => {
      const res = await fetch(url + path, {
        method,
        headers: { authorization: 'Bearer stub:' + subj, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, text, json: JSON.parse(text) as unknown };
    };
    const dsP = (ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}`;
    const createDb = async (title: string): Promise<string> => {
      const properties = [
        p('T', 'title'),
        p('B', 'text'),
        p('N', 'number'),
        p('C', 'checkbox'),
        p('M', 'multi_select'),
      ];
      const r = await call('POST', dbP(ws), { title, properties });
      assert.equal(r.status, 201, r.text);
      return (r.json as { dataSourceId: string }).dataSourceId;
    };
    const addRows = async (ds: string, items: unknown[]) => {
      const r = await call('POST', dsP(ds) + '/bulk-rows', { items });
      assert.equal(r.status, 201, r.text);
    };
    const createView = async (ds: string, name: string, config?: unknown): Promise<string> => {
      const r = await call('POST', dsP(ds) + '/views', { name, ...(config ? { config } : {}) });
      assert.equal(r.status, 201, r.text);
      return (r.json as { id: string }).id;
    };
    const viewRowsP = (ds: string, view: string) => `${dsP(ds)}/views/${view}/rows`;
    const readRows = async (ds: string, view: string): Promise<RowDto[]> => {
      const r = await call('GET', viewRowsP(ds, view));
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(Object.keys(r.json as object), ['rows']);
      return rowsOf(r.json);
    };
    const titles = async (ds: string, view: string): Promise<unknown[]> =>
      (await readRows(ds, view)).map((row) => row.values['T']);
    const expectCode = async (path: string, status: number, code: string, subj?: string) => {
      const r = await call('GET', path, undefined, subj);
      assert.equal(r.status, status, r.text);
      assert.equal((r.json as { error: { code: string } }).error.code, code);
    };

    const ds = await createDb('Rows');
    const other = await createDb('Other');
    await addRows(ds, [
      mkVal('a', 'x', 2, true),
      mkVal('b', 'y', 10, true),
      mkVal('c', 'x', 2, false),
      mkVal('d', 'x', 9, true),
      { values: { T: 'e', B: 'x', C: true } },
      mkVal('f', 'x', 10, true),
      mkVal('g', 'x', 2, true),
    ]);
    await addRows(other, [mkVal('foreign', 'x', 2, true)]);

    const filters = [
      { prop: 'B', op: 'eq', value: 'x' },
      { prop: 'C', op: 'eq', value: 'true' },
    ];
    const byNumberThenTitle = (number: string, title: string) => [
      { prop: 'N', order: number },
      { prop: 'T', order: title },
    ];
    const asc = await createView(ds, 'asc', { filters, sorts: byNumberThenTitle('asc', 'desc') });
    assert.deepEqual(await titles(ds, asc), ['g', 'a', 'd', 'f', 'e']);
    const desc = await createView(ds, 'desc', { filters, sorts: byNumberThenTitle('desc', 'asc') });
    assert.deepEqual(await titles(ds, desc), ['f', 'd', 'a', 'g', 'e']);
    const range = await createView(ds, 'range', {
      filters: [
        { prop: 'N', op: 'gte', value: '9' },
        { prop: 'N', op: 'lte', value: '10' },
      ],
      sorts: byNumberThenTitle('asc', 'asc'),
    });
    assert.deepEqual(await titles(ds, range), ['d', 'b', 'f']);
    const noNumber = await createView(ds, 'no number', {
      filters: [{ prop: 'N', op: 'is_empty' }],
    });
    assert.deepEqual(await titles(ds, noNumber), ['e']);

    const empty = await createView(ds, 'empty');
    const plain = await call('GET', rp(ws, ds));
    assert.equal(plain.status, 200, plain.text);
    const emptyRows = await readRows(ds, empty);
    assert.equal(emptyRows.length, 7);
    assert.deepEqual(emptyRows, rowsOf(plain.json));

    const setConfig = (config: unknown) =>
      adminPool.query('UPDATE views SET config = $2::jsonb WHERE id = $1', [
        empty,
        JSON.stringify(config),
      ]);
    await setConfig({});
    assert.deepEqual(await readRows(ds, empty), emptyRows);
    for (const config of [
      { filters: [...filters, { prop: 'Gone', op: 'eq', value: 'x' }], sorts: [] },
      { filters: [{ prop: 'N', op: 'contains', value: '1' }], sorts: [] },
      { filters: [{ prop: 'N', op: 'gt', value: 'abc' }], sorts: [] },
      { filters: [], sorts: [{ prop: 'Gone', order: 'asc' }] },
      { filters: [], sorts: [{ prop: 'M', order: 'asc' }] },
    ]) {
      await setConfig(config);
      await expectCode(viewRowsP(ds, empty), 400, 'invalid_query');
    }
    await adminPool.query(
      "UPDATE properties SET type = 'multi_select' WHERE data_source_id = $1 AND name = 'N'",
      [ds],
    );
    await expectCode(viewRowsP(ds, asc), 400, 'invalid_query');

    await expectCode(viewRowsP(ds, desc) + '?limit=1', 400, 'invalid_query');
    await expectCode(viewRowsP(other, desc), 404, 'view_not_found');
    await expectCode(viewRowsP(ds, desc), 404, 'workspace_not_found', 'viewrows-bob');
    assert.deepEqual(errs, []);

    signals.emit('SIGTERM');
    assert.equal(await bounded(done, 15_000), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    try {
      if (done !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        assert.equal(await bounded(done, 15_000), 0);
      }
    } finally {
      try {
        await adminPool.end();
      } finally {
        try {
          if (createdDb) await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
          assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
        } finally {
          await maint.end();
        }
      }
    }
  }
});

test('saved view row paging over Postgres RLS', { timeout: 120_000 }, async () => {
  type Page = { rows: RowDto[]; nextOffset?: number | null };
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_viewpaging_it_' + randomBytes(6).toString('hex');
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: withDb(adminBase, testDb), max: 4 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pr,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
    for (const subj of ['viewpaging-alice', 'viewpaging-bob'])
      await adminPool.query(
        'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)',
        [resolveStubUserId(subj), 'stub:' + subj, subj],
      );
    const ws = randomUUID();
    await adminPool.query(WS_SQL, [ws, 'ViewPagingWS', 'itvp-' + ws.slice(0, 8)]);
    await adminPool.query(MEM_SQL, [ws, resolveStubUserId('viewpaging-alice')]);

    done = runServer({
      env: {
        API_PORT: '0',
        DATABASE_URL: withDb(appBase, testDb),
        DATABASE_ADMIN_URL: withDb(adminBase, testDb),
      },
      signals,
      stdout: { write: (s: string) => out.push(s) },
      stderr: { write: (s: string) => errs.push(s) },
      stopLimitMs: 2_000,
    });
    for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
    assert.ok(url !== '', 'server listening URL not found');
    const call = async (
      method: string,
      path: string,
      body?: unknown,
      subj = 'viewpaging-alice',
    ) => {
      const res = await fetch(url + path, {
        method,
        headers: { authorization: 'Bearer stub:' + subj, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, text, json: JSON.parse(text) as unknown };
    };
    const createDb = async (title: string): Promise<string> => {
      const properties = [p('T', 'title'), p('B', 'text'), p('N', 'number'), p('C', 'checkbox')];
      const r = await call('POST', dbP(ws), { title, properties });
      assert.equal(r.status, 201, r.text);
      return (r.json as { dataSourceId: string }).dataSourceId;
    };
    const addRows = async (ds: string, items: unknown[]) => {
      const r = await call('POST', `/v1/workspaces/${ws}/data-sources/${ds}/bulk-rows`, { items });
      assert.equal(r.status, 201, r.text);
    };
    const createView = async (ds: string, name: string, config: unknown): Promise<string> => {
      const views = `/v1/workspaces/${ws}/data-sources/${ds}/views`;
      const r = await call('POST', views, { name, config });
      assert.equal(r.status, 201, r.text);
      return `${views}/${(r.json as { id: string }).id}/rows`;
    };
    const read = async (path: string): Promise<Page> => {
      const r = await call('GET', path);
      assert.equal(r.status, 200, r.text);
      return r.json as Page;
    };
    const follow = async (path: string, limit: number): Promise<RowDto[]> => {
      const rows: RowDto[] = [];
      let offset: number | null = 0;
      while (offset !== null) {
        const page: Page = await read(`${path}?limit=${limit}&offset=${offset}`);
        assert.deepEqual(Object.keys(page).sort(), ['nextOffset', 'rows']);
        rows.push(...page.rows);
        const next: number | null | undefined = page.nextOffset;
        assert.ok(next !== undefined);
        if (next !== null) {
          assert.equal(next, offset + limit);
          assert.equal(page.rows.length, limit);
        }
        offset = next;
      }
      return rows;
    };

    const ds = await createDb('View paging');
    const other = await createDb('Other');
    await addRows(ds, [
      mkVal('same', 'x', 2, true),
      mkVal('same', 'x', 2, true),
      mkVal('no', 'y', 2, true),
      mkVal('same', 'x', 2, true),
      mkVal('same', 'x', 2, true),
      mkVal('no', 'x', 2, false),
      mkVal('same', 'x', 2, true),
      mkVal('same', 'x', 2, true),
      mkVal('same', 'x', 2, true),
      mkVal('first', 'x', 1, true),
      { values: { T: 'last', B: 'x', C: true } },
    ]);
    await addRows(other, [mkVal('same', 'x', 2, true)]);
    const filters = [
      { prop: 'B', op: 'eq', value: 'x' },
      { prop: 'C', op: 'eq', value: 'true' },
    ];
    const sorts = [
      { prop: 'N', order: 'asc' },
      { prop: 'T', order: 'desc' },
    ];
    const both = await createView(ds, 'two filters and two sorts', { filters, sorts });
    const onlySorts = await createView(ds, 'two sorts', { filters: [], sorts });
    const neither = await createView(ds, 'empty', { filters: [], sorts: [] });
    for (const [path, total] of [
      [both, 9],
      [onlySorts, 11],
      [neither, 11],
    ] as const) {
      const unpaged = await read(path);
      assert.deepEqual(Object.keys(unpaged), ['rows']);
      assert.equal(unpaged.rows.length, total);
      assert.equal(new Set(unpaged.rows.map((row) => row.id)).size, total);
      for (const limit of [1, 2, 3, total - 1, total, 200])
        assert.deepEqual(await follow(path, limit), unpaged.rows);
      const pastEnd = await read(`${path}?limit=3&offset=${total}`);
      assert.deepEqual(pastEnd, { rows: [], nextOffset: null });
    }
    const matching = (await read(both)).rows;
    assert.deepEqual(
      matching.map((row) => row.values['T']),
      ['first', ...Array.from({ length: 7 }, () => 'same'), 'last'],
    );
    const tied = matching.slice(1, 8).map((row) => row.id);
    assert.deepEqual(tied, [...tied].sort());

    const big = await createDb('Big');
    for (let start = 0; start < 205; start += 50)
      await addRows(
        big,
        Array.from({ length: Math.min(50, 205 - start) }, () => mkVal('r', 'x', 1, true)),
      );
    const bigView = await createView(big, 'big', { filters, sorts });
    const capped = await read(bigView);
    assert.equal(capped.rows.length, 200);
    const everything = await follow(bigView, 200);
    assert.equal(everything.length, 205);
    assert.equal(new Set(everything.map((row) => row.id)).size, 205);
    assert.deepEqual(everything.slice(0, 200), capped.rows);
    const defaults = await read(bigView + '?offset=3');
    assert.deepEqual(defaults, { rows: everything.slice(3, 203), nextOffset: 203 });

    for (const query of ['limit=0', 'limit=201', 'limit=', 'offset=-1', 'limit=1&sortProp=T']) {
      const bad = await call('GET', both + '?' + query);
      assert.equal(bad.status, 400, bad.text);
      assert.equal((bad.json as { error: { code: string } }).error.code, 'invalid_query');
    }
    const stranger = await call('GET', both + '?limit=1', undefined, 'viewpaging-bob');
    assert.equal(stranger.status, 404, stranger.text);
    assert.deepEqual(errs, []);

    signals.emit('SIGTERM');
    assert.equal(await bounded(done, 15_000), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    try {
      if (done !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        assert.equal(await bounded(done, 15_000), 0);
      }
    } finally {
      try {
        await adminPool.end();
      } finally {
        try {
          if (createdDb) await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
          assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
        } finally {
          await maint.end();
        }
      }
    }
  }
});

test('sorting by all single-value types over Postgres RLS', { timeout: 120_000 }, async () => {
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_sort_it_' + randomBytes(6).toString('hex');
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: withDb(adminBase, testDb), max: 4 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  let done: Promise<number> | undefined;
  let createdDb = false;
  const out: string[] = [];
  const errs: string[] = [];
  const bounded = async <T>(pr: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pr,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('shutdown timed out')), ms);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
    for (const subj of ['sorting-alice'])
      await adminPool.query(
        'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)',
        [resolveStubUserId(subj), 'stub:' + subj, subj],
      );
    const ws = randomUUID();
    await adminPool.query(WS_SQL, [ws, 'SortingWS', 'itso-' + ws.slice(0, 8)]);
    await adminPool.query(MEM_SQL, [ws, resolveStubUserId('sorting-alice')]);

    done = runServer({
      env: {
        API_PORT: '0',
        DATABASE_URL: withDb(appBase, testDb),
        DATABASE_ADMIN_URL: withDb(adminBase, testDb),
      },
      signals,
      stdout: { write: (s: string) => out.push(s) },
      stderr: { write: (s: string) => errs.push(s) },
      stopLimitMs: 2_000,
    });
    for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
    assert.ok(url !== '', 'server listening URL not found');
    const call = async (method: string, path: string, body?: unknown, subj = 'sorting-alice') => {
      const res = await fetch(url + path, {
        method,
        headers: { authorization: 'Bearer stub:' + subj, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, text, json: JSON.parse(text) as unknown };
    };
    const createDb = async (type: string): Promise<string> => {
      const properties =
        type === 'title'
          ? [p('V', 'title'), p('Key', 'text')]
          : [p('Name', 'title'), p('Key', 'text'), p('V', type)];
      const r = await call('POST', dbP(ws), { title: type, properties });
      assert.equal(r.status, 201, r.text);
      return (r.json as { dataSourceId: string }).dataSourceId;
    };
    const readRows = async (path: string): Promise<RowDto[]> => {
      const r = await call('GET', path);
      assert.equal(r.status, 200, r.text);
      return rowsOf(r.json);
    };

    for (const { type, rows, expected } of SORT_CASES) {
      const ds = await createDb(type);
      const items = rows.map(({ key, value, raw }) => ({
        values: { Key: key, ...(value === undefined || raw === true ? {} : { V: value }) },
      }));
      const added = await call('POST', `/v1/workspaces/${ws}/data-sources/${ds}/bulk-rows`, {
        items,
      });
      assert.equal(added.status, 201, added.text);
      const ids = new Map<string, string>();
      for (const row of await readRows(rp(ws, ds))) ids.set(String(row.values['Key']), row.id);
      assert.equal(ids.size, rows.length);
      for (const { key, value, raw } of rows) {
        if (raw !== true) continue;
        const stored = await adminPool.query(
          'UPDATE rows SET values = $2::jsonb WHERE id = $1 RETURNING values',
          [ids.get(key), JSON.stringify({ Key: key, V: value })],
        );
        assert.deepEqual(stored.rows, [{ values: { Key: key, V: value } }]);
      }
      for (const order of ['asc', 'desc'] as const) {
        const want = expected[order].flatMap((group) =>
          group.map((key) => ids.get(key) ?? assert.fail('no row ' + key)).sort(),
        );
        assert.equal(want.length, rows.length);
        const label = type + ' ' + order;
        const listed = await readRows(rp(ws, ds) + '?sortProp=V&order=' + order);
        assert.deepEqual(
          listed.map((row) => row.id),
          want,
          label,
        );
        const paged: RowDto[] = [];
        for (let offset = 0; offset < want.length; offset += 3)
          paged.push(
            ...(await readRows(
              `${rp(ws, ds)}?sortProp=V&order=${order}&limit=3&offset=${String(offset)}`,
            )),
          );
        assert.deepEqual(paged, listed, label);
        const views = `/v1/workspaces/${ws}/data-sources/${ds}/views`;
        const config = { sorts: [{ prop: 'V', order }] };
        const view = await call('POST', views, { name: order, config });
        assert.equal(view.status, 201, view.text);
        const viewId = (view.json as { id: string }).id;
        assert.deepEqual(await readRows(`${views}/${viewId}/rows`), listed, label);
      }
    }

    const tags = await createDb('multi_select');
    const refused = await call('GET', rp(ws, tags) + '?sortProp=V');
    assert.equal(refused.status, 400, refused.text);
    assert.equal((refused.json as { error: { code: string } }).error.code, 'invalid_query');
    const config = { sorts: [{ prop: 'V', order: 'asc' }] };
    const refusedView = await call('POST', `/v1/workspaces/${ws}/data-sources/${tags}/views`, {
      name: 'tags',
      config,
    });
    assert.equal(refusedView.status, 400, refusedView.text);
    assert.equal((refusedView.json as { error: { code: string } }).error.code, 'invalid_body');
    assert.deepEqual(errs, []);

    signals.emit('SIGTERM');
    assert.equal(await bounded(done, 15_000), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    try {
      if (done !== undefined) {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
        assert.equal(await bounded(done, 15_000), 0);
      }
    } finally {
      try {
        await adminPool.end();
      } finally {
        try {
          if (createdDb) await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
          assert.equal(await countSql(maint, CNT + 'pg_database WHERE datname = $1', [testDb]), 0);
        } finally {
          await maint.end();
        }
      }
    }
  }
});

test('database access levels over Postgres RLS', { timeout: 120_000 }, async () => {
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_acc_it_' + randomBytes(6).toString('hex');
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: withDb(adminBase, testDb), max: 2 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  const out: string[] = [];
  const errs: string[] = [];
  let done: Promise<number> | undefined;
  const bounded = async (running: Promise<number>): Promise<number> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('shutdown timed out')), 15_000);
    });
    try {
      return await Promise.race([running, late]);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    await applyMigrations(adminPool);
    const uid = {
      owner: resolveStubUserId('acc-owner'),
      denied: resolveStubUserId('acc-denied'),
      reader: resolveStubUserId('acc-reader'),
      editor: resolveStubUserId('acc-editor'),
    };
    type Who = keyof typeof uid;
    const ws = randomUUID();
    await adminPool.query(WS_SQL, [ws, 'AccessWS', 'itacc-' + ws.slice(0, 8)]);
    for (const [name, id] of Object.entries(uid)) {
      await adminPool.query(
        'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)',
        [id, 'stub:acc-' + name, name],
      );
      await adminPool.query(MEM_SQL, [ws, id]);
    }
    const running = runServer({
      env: {
        API_PORT: '0',
        DATABASE_URL: withDb(appBase, testDb),
        DATABASE_ADMIN_URL: withDb(adminBase, testDb),
      },
      signals,
      stdout: { write: (s: string) => void out.push(s) },
      stderr: { write: (s: string) => void errs.push(s) },
      stopLimitMs: 2_000,
    });
    done = running;
    for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
    assert.ok(url !== '');
    const call = async (who: Who, method: string, path: string, body?: unknown) => {
      const headers: Record<string, string> = { authorization: 'Bearer stub:acc-' + who };
      if (body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(url + path, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: res.status, text, json };
    };

    const root = '/v1/workspaces/' + ws;
    const props = [p('Name', 'title'), p('Points', 'number')];
    const made = await call('owner', 'POST', dbP(ws), { title: 'Payroll', properties: props });
    assert.equal(made.status, 201, made.text);
    const { id: db, dataSourceId: ds } = made.json as { id: string; dataSourceId: string };
    const open = await call('owner', 'POST', dbP(ws), { title: 'Open', properties: props });
    assert.equal(open.status, 201, open.text);
    const src = root + '/data-sources/' + ds;
    const added = await call('owner', 'POST', src + '/rows', {
      values: { Name: 'Secret salary', Points: 1 },
    });
    assert.equal(added.status, 201, added.text);
    const row = added.json as RowDto;
    const viewRes = await call('owner', 'POST', src + '/views', { name: 'Main' });
    assert.equal(viewRes.status, 201, viewRes.text);
    const view = (viewRes.json as { id: string }).id;
    const grants = root + '/databases/' + db + '/grants';
    for (const [who, level] of [
      ['denied', 'none'],
      ['reader', 'read'],
      ['editor', 'edit'],
    ] as const) {
      const put = await call('owner', 'PUT', grants + '/' + uid[who], { level });
      assert.equal(put.status, 200, put.text);
    }

    const state = async () => ({
      rows: (await adminPool.query('SELECT id, values FROM rows ORDER BY id')).rows,
      pages: (await adminPool.query('SELECT id, title, parent_id FROM pages ORDER BY id')).rows,
      databases: (await adminPool.query('SELECT id, title FROM databases ORDER BY id')).rows,
      views: (await adminPool.query('SELECT id, name, position FROM views ORDER BY id')).rows,
      properties: (await adminPool.query('SELECT id, name, position FROM properties ORDER BY id'))
        .rows,
      grants: (await adminPool.query('SELECT id, page_id, level FROM grants ORDER BY id')).rows,
      updates: (await adminPool.query('SELECT page_id, seq FROM doc_updates')).rows,
    });
    const before = await state();
    const update = { update: Buffer.from([0, 0]).toString('base64') };
    const reads: ReadonlyArray<readonly [string, string]> = [
      ['database', root + '/databases/' + db],
      ['rows', src + '/rows'],
      ['row page', src + '/rows?limit=1'],
      ['row', src + '/rows/' + row.id],
      ['views', src + '/views'],
      ['view', src + '/views/' + view],
      ['view rows', src + '/views/' + view + '/rows'],
      ['properties', src + '/properties'],
      ['page updates', root + '/pages/' + row.pageId + '/updates'],
    ];
    const edits: ReadonlyArray<readonly [string, string, string, unknown]> = [
      ['order views', 'PUT', src + '/views-order', { viewIds: [view] }],
      ['order properties', 'PUT', src + '/properties-order', { names: ['Points', 'Name'] }],
      ['rename database', 'PATCH', root + '/databases/' + db, { title: 'Mine' }],
      ['add row', 'POST', src + '/rows', { values: { Name: 'x' } }],
      ['bulk rows', 'POST', src + '/bulk-rows', { items: [{ values: { Name: 'x' } }] }],
      ['update row', 'PATCH', src + '/rows/' + row.id, { values: { Name: 'x' } }],
      ['delete row', 'DELETE', src + '/rows/' + row.id, undefined],
      ['add view', 'POST', src + '/views', { name: 'x' }],
      ['duplicate view', 'POST', src + '/views/' + view + '/duplicate', { name: 'copy' }],
      ['update view', 'PUT', src + '/views/' + view, { name: 'renamed' }],
      ['delete view', 'DELETE', src + '/views/' + view, undefined],
      ['add property', 'POST', src + '/properties', { name: 'x', type: 'text' }],
      ['delete property', 'DELETE', src + '/properties/x', undefined],
      ['rename property', 'PATCH', src + '/properties/Points', { name: 'Score' }],
      ['append page update', 'POST', root + '/pages/' + row.pageId + '/updates', update],
      ['rename row page', 'PATCH', '/v1/pages/' + row.pageId, { title: 'x' }],
    ];
    const manages: ReadonlyArray<readonly [string, string, string, unknown]> = [
      ['raise own grant', 'PUT', grants + '/' + uid.denied, { level: 'manage' }],
      ['list grants', 'GET', grants, undefined],
      ['revoke grant', 'DELETE', grants + '/' + uid.denied, undefined],
      ['delete row page', 'DELETE', '/v1/pages/' + row.pageId, undefined],
      [
        'share row page',
        'PUT',
        root + '/pages/' + row.pageId + '/grants/' + uid.denied,
        { level: 'manage' },
      ],
    ];

    // Collect every mismatch first, so one run shows the whole picture.
    const wrong: string[] = [];
    const expectStatus = async (
      who: Who,
      [name, method, path, body]: readonly [string, string, string, unknown],
      allowed: readonly number[],
    ) => {
      const res = await call(who, method, path, body);
      if (!allowed.includes(res.status)) wrong.push(who + ' ' + name + ': ' + String(res.status));
      if (who === 'denied' && res.text.includes('Secret salary')) wrong.push(name + ' leaks');
    };
    for (const [name, path] of reads) {
      await expectStatus('denied', [name, 'GET', path, undefined], [404]);
      await expectStatus('reader', [name, 'GET', path, undefined], [200]);
      await expectStatus('editor', [name, 'GET', path, undefined], [200]);
    }
    for (const item of [...edits, ...manages]) {
      await expectStatus('denied', item, item[2].includes(row.pageId) ? [403, 404] : [404]);
      await expectStatus('reader', item, [403]);
    }
    for (const item of manages) await expectStatus('editor', item, [403]);
    for (const [who, names] of [
      ['denied', ['Open']],
      ['reader', ['Open', 'Payroll']],
    ] as const) {
      const listed = await call(who, 'GET', dbP(ws));
      const titles = (listed.json as { databases: Array<{ title: string }> }).databases
        .map((d) => d.title)
        .sort();
      if (titles.join() !== names.join()) wrong.push(who + ' lists databases: ' + titles.join());
    }
    const pagesOf = async (who: Who) =>
      (await call(who, 'GET', root + '/pages')).json as Array<{ id: string }>;
    if ((await pagesOf('denied')).length !== 0) wrong.push('denied lists row pages');
    if ((await pagesOf('reader')).length !== 1) wrong.push('reader misses row pages');
    assert.deepEqual(wrong, []);
    assert.deepEqual(await state(), before, 'denied requests must not write');

    // A denied database looks exactly like a missing one.
    const missing = await call('denied', 'GET', root + '/databases/' + randomUUID());
    const hidden = await call('denied', 'GET', root + '/databases/' + db);
    assert.deepEqual([hidden.status, hidden.text], [missing.status, missing.text]);
    const noSource = root + '/data-sources/' + randomUUID() + '/rows';
    const missingRows = await call('denied', 'GET', noSource);
    const hiddenRows = await call('denied', 'GET', src + '/rows');
    assert.deepEqual([hiddenRows.status, hiddenRows.text], [missingRows.status, missingRows.text]);

    // The grant on the row page itself is nearer than the database grant.
    const share = root + '/pages/' + row.pageId + '/grants/' + uid.denied;
    assert.equal((await call('owner', 'PUT', share, { level: 'read' })).status, 200);
    const updates = root + '/pages/' + row.pageId + '/updates';
    assert.equal((await call('denied', 'GET', updates)).status, 200);
    assert.equal((await call('denied', 'POST', updates, update)).status, 403);
    assert.equal((await pagesOf('denied')).length, 1);
    assert.equal((await call('denied', 'GET', src + '/rows')).status, 404);
    assert.equal((await call('owner', 'DELETE', share)).status, 204);

    // A grant on the database never opens a row page below a page that is denied.
    const pageRes = await call('owner', 'POST', root + '/pages', { title: 'Folder' });
    assert.equal(pageRes.status, 201, pageRes.text);
    const folder = (pageRes.json as { id: string }).id;
    const move = (parentId: string | null) =>
      call('owner', 'PATCH', '/v1/pages/' + row.pageId, { parentId });
    assert.equal((await move(folder)).status, 200);
    const folderGrant = root + '/pages/' + folder + '/grants/' + uid.denied;
    assert.equal((await call('owner', 'PUT', folderGrant, { level: 'none' })).status, 200);
    const own = grants + '/' + uid.denied;
    assert.equal((await call('owner', 'DELETE', own)).status, 204);
    assert.equal((await call('denied', 'PUT', own, { level: 'manage' })).status, 200);
    assert.equal((await call('denied', 'GET', updates)).status, 404);
    assert.equal((await call('denied', 'POST', updates, update)).status, 404);
    assert.equal((await pagesOf('denied')).length, 0);
    assert.equal((await call('denied', 'DELETE', '/v1/pages/' + row.pageId)).status, 403);

    // A revocation that is still committing wins over a grant change that is already waiting.
    for (const method of ['PUT', 'DELETE']) {
      assert.equal((await call('owner', 'PUT', own, { level: 'manage' })).status, 200);
      const owner = await adminPool.connect();
      try {
        await owner.query('BEGIN');
        await owner.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [ws]);
        await owner.query(
          "UPDATE grants SET level = 'none' WHERE database_id = $1 AND user_id = $2",
          [db, uid.denied],
        );
        const late = call(
          'denied',
          method,
          own,
          method === 'PUT' ? { level: 'manage' } : undefined,
        );
        const waiting =
          "SELECT count(*)::int AS c FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'";
        let blocked = 0;
        for (let i = 0; i < 200 && blocked === 0; i += 1) {
          await new Promise((r) => setTimeout(r, 25));
          blocked = await countSql(maint, waiting, [testDb]);
        }
        assert.equal(blocked, 1, 'the late request must wait for the lock');
        await owner.query('COMMIT');
        assert.equal((await late).status, 404, method + ' after a revocation');
      } finally {
        owner.release();
      }
      assert.equal((await call('denied', 'GET', src + '/rows')).status, 404);
    }
    assert.equal((await move(null)).status, 200);

    // An editor can use every edit route, and removing a grant restores the member default.
    for (const [name, method, path, body] of edits) {
      if (name === 'delete row' || name === 'delete view') continue;
      if (name === 'append page update') continue;
      const res = await call('editor', method, path, body);
      if (res.status < 200 || res.status > 299)
        wrong.push('editor ' + name + ': ' + String(res.status) + ' ' + res.text);
    }
    assert.equal((await call('editor', 'DELETE', src + '/views/' + view)).status, 204);
    assert.equal((await call('editor', 'DELETE', src + '/rows/' + row.id)).status, 204);
    assert.equal((await call('owner', 'DELETE', grants + '/' + uid.denied)).status, 204);
    assert.equal((await call('denied', 'GET', src + '/rows')).status, 200);
    assert.equal((await call('denied', 'GET', grants)).status, 200);
    assert.deepEqual(wrong, []);

    signals.emit('SIGTERM');
    assert.equal(await bounded(running), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    if (done !== undefined) {
      signals.emit('SIGTERM');
      await bounded(done);
    }
    await adminPool.end();
    await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
    await maint.end();
  }
});

test('database property rename over Postgres RLS', { timeout: 120_000 }, async () => {
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_prename_it_' + randomBytes(6).toString('hex');
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: withDb(adminBase, testDb), max: 4 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  const out: string[] = [];
  const errs: string[] = [];
  let done: Promise<number> | undefined;
  const bounded = async <T>(running: Promise<T>, label = 'shutdown'): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' timed out')), 15_000);
    });
    try {
      return await Promise.race([running, late]);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
    for (const subj of ['prename-alice', 'prename-bob'])
      await adminPool.query(
        'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)',
        [resolveStubUserId(subj), 'stub:' + subj, subj],
      );
    const ws = randomUUID();
    await adminPool.query(WS_SQL, [ws, 'PrenameWS', 'itpr-' + ws.slice(0, 8)]);
    await adminPool.query(MEM_SQL, [ws, resolveStubUserId('prename-alice')]);
    const running = runServer({
      env: {
        API_PORT: '0',
        DATABASE_URL: withDb(appBase, testDb),
        DATABASE_ADMIN_URL: withDb(adminBase, testDb),
      },
      signals,
      stdout: { write: (s: string) => void out.push(s) },
      stderr: { write: (s: string) => void errs.push(s) },
      stopLimitMs: 2_000,
    });
    done = running;
    for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
    assert.ok(url !== '', 'server listening URL not found');
    const fetch = checkingFetch({ N: { format: 'plain' }, Taken: { options: [] } });
    const call = async (method: string, path: string, body?: unknown, subj = 'prename-alice') => {
      const res = await fetch(url + path, {
        method,
        headers: { authorization: 'Bearer stub:' + subj, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: res.status, text, json };
    };
    const codeOf = (r: { json: unknown }) =>
      (r.json as { error?: { code?: string } }).error?.code ?? '';
    const srcP = (ds: string) => '/v1/workspaces/' + ws + '/data-sources/' + ds;
    const rename = (ds: string, from: string, body: unknown, subj?: string) =>
      call('PATCH', srcP(ds) + '/properties/' + encodeURIComponent(from), body, subj);
    const made = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
      const r = await call('POST', path, body);
      assert.equal(r.status, 201, r.text);
      return r.json as Record<string, unknown>;
    };

    const seed = async (title: string) => {
      const properties = [
        p('T', 'title'),
        p(RENAME_START, 'text'),
        p('N', 'number'),
        p('Taken', 'select'),
      ];
      const ds = String((await made(dbP(ws), { title, properties }))['dataSourceId']);
      const rows: string[] = [];
      for (const values of [
        { T: 'one', [RENAME_START]: 'b', N: 1 },
        { T: 'two', [RENAME_START]: 'a', N: 2 },
        { T: 'three', N: 3 },
      ])
        rows.push(String((await made(rp(ws, ds), { values }))['id']));
      const views: string[] = [];
      for (const [name, prop] of [
        ['Uses it', RENAME_START],
        ['Uses it last', RENAME_START],
        ['Does not', 'T'],
      ])
        views.push(
          String(
            (
              await made(srcP(ds) + '/views', {
                name,
                config: {
                  filters: [
                    { prop: 'N', op: 'gt', value: '0' },
                    { prop, op: 'is_not_empty' },
                    { prop, op: 'neq', value: RENAME_START },
                  ],
                  sorts: [
                    { prop, order: 'asc' },
                    { prop: 'N', order: 'desc' },
                  ],
                },
              })
            )['id'],
          ),
        );
      return { ds, rows, views };
    };
    const one = await seed('Rename 1');
    const two = await seed('Rename 2');
    const three = await seed('Rename 3');
    const { ds } = one;
    // Numbers that JavaScript cannot hold must survive the rewrite of the row.
    await adminPool.query(
      `UPDATE rows SET values = values || '{"N": 123456789012345678901234567890.5}' WHERE id = $1`,
      [one.rows[2]],
    );

    type State = Record<'properties' | 'rows' | 'views' | 'pages', Array<Record<string, unknown>>>;
    const stateOf = async (source: string): Promise<State> => {
      const read = async (sql: string) =>
        (await adminPool.query<Record<string, unknown>>(sql, [ws, source])).rows;
      const own = ' WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY id';
      return {
        properties: await read(
          'SELECT id, name, type, position, config, updated_at FROM properties' + own,
        ),
        rows: await read('SELECT id, page_id, values::text AS json, updated_at FROM rows' + own),
        views: await read(
          'SELECT id, name, position, config::text AS json, updated_at FROM views' + own,
        ),
        pages: await read(
          'SELECT id, title, updated_at FROM pages WHERE workspace_id = $1 AND id IN (SELECT page_id FROM rows WHERE data_source_id = $2) ORDER BY id',
        ),
      };
    };
    /** Undoes the rename in the text of the state, so everything else can be compared as it is. */
    const withName = (state: State, from: string, name: string) => {
      const [a, b] = [JSON.stringify(from), JSON.stringify(name)];
      const plain = ({ updated_at, json, ...rest }: Record<string, unknown>) => {
        assert.ok(updated_at instanceof Date);
        if (typeof json !== 'string') return rest;
        const text = json.replaceAll(a + ':', b + ':').replaceAll('"prop": ' + a, '"prop": ' + b);
        // `jsonb` orders keys by length, so compare the numbers as text and the rest parsed.
        return { ...rest, json: JSON.parse(text) as unknown, digits: text.match(/[0-9.]{20,}/) };
      };
      return {
        properties: state.properties.map((r) => plain(r.name === from ? { ...r, name } : r)),
        rows: state.rows.map(plain),
        views: state.views.map(plain),
        pages: state.pages,
      };
    };

    // The same cases as the in-memory store, each one against the complete stored state.
    const otherBefore = await stateOf(two.ds);
    let current = RENAME_START;
    for (const { from, body, status, result } of RENAME_CASES) {
      const label = JSON.stringify([from, body]);
      const before = await stateOf(ds);
      const r = await rename(ds, from, body);
      assert.equal(r.status, status, label + r.text);
      const after = await stateOf(ds);
      if (status !== 200) assert.equal(codeOf(r), result, label);
      else assert.deepEqual(r.json, { name: result, type: 'text', position: 1 }, label);
      if (status !== 200 || result === current) {
        assert.deepEqual(after, before, label + ' must not write');
        continue;
      }
      assert.deepEqual(withName(after, result, result), withName(before, current, result), label);
      const texts = [...after.rows, ...after.views].map((x) => String(x['json'])).join();
      assert.ok(!texts.includes(JSON.stringify(current) + ':'), label);
      assert.ok(!texts.includes('"prop": ' + JSON.stringify(current)), label);
      current = result;
    }
    assert.ok(
      (await stateOf(ds)).rows.some((r) =>
        String(r['json']).includes('123456789012345678901234567890.5'),
      ),
    );
    const listed = await call('GET', srcP(ds) + '/views/' + one.views[0] + '/rows');
    assert.deepEqual(
      rowsOf(listed.json).map((r) => r.values),
      [
        { T: 'two', N: 2, [current]: 'a' },
        { T: 'one', N: 1, [current]: 'b' },
      ],
    );

    // The title column is renamed like any other, and the pages of its rows keep their titles.
    const titled = await stateOf(ds);
    assert.deepEqual(titled.pages.map((page) => page['title']).sort(), ['one', 'three', 'two']);
    const heading = await rename(ds, 'T', { name: 'Heading' });
    assert.deepEqual(heading.json, { name: 'Heading', type: 'title', position: 0 }, heading.text);
    const retitled = await stateOf(ds);
    assert.deepEqual(retitled.pages, titled.pages);
    assert.deepEqual(withName(retitled, 'Heading', 'Heading'), withName(titled, 'T', 'Heading'));
    assert.ok(retitled.rows.every((r) => String(r['json']).includes('"Heading": ')));
    assert.equal((await rename(ds, 'Heading', { name: 'T' })).status, 200);
    assert.deepEqual((await stateOf(ds)).pages, titled.pages);

    const settled = await stateOf(ds);
    const stranger = await rename(ds, current, { name: 'New' }, 'prename-bob');
    assert.deepEqual([stranger.status, codeOf(stranger)], [404, 'workspace_not_found']);
    assert.deepEqual(await stateOf(ds), settled);

    // The views are written last, so a failure there must undo the column and the rows.
    await adminPool.query(
      "CREATE FUNCTION fail_view() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$",
    );
    await adminPool.query(
      'CREATE TRIGGER fail_view BEFORE UPDATE ON views FOR EACH ROW EXECUTE FUNCTION fail_view()',
    );
    const failed = await rename(ds, current, { name: 'New' });
    assert.deepEqual([failed.status, codeOf(failed)], [500, 'internal_error']);
    await adminPool.query('DROP TRIGGER fail_view ON views');
    assert.deepEqual(await stateOf(ds), settled);

    const waitFor = async (count: number, label: string) => {
      const waiting =
        "SELECT count(*)::int AS c FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'";
      let blocked = 0;
      for (let i = 0; i < 200 && blocked !== count; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        blocked = await countSql(maint, waiting, [testDb]);
      }
      assert.equal(blocked, count, label);
    };
    /** Holds one stored record, so the request that has to write it stops in the middle. */
    const holding = async <T>(
      table: 'rows' | 'views',
      id: string | undefined,
      run: () => Promise<T>,
    ) => {
      const holder = await adminPool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM ' + table + ' WHERE id = $1 FOR UPDATE', [id]);
        return await run();
      } finally {
        await holder.query('COMMIT');
        holder.release();
      }
    };
    const rowP = (index: number) => rp(ws, ds) + '/' + one.rows[index];
    const statuses = async (requests: ReadonlyArray<ReturnType<typeof call>>) =>
      (await Promise.all(requests)).map((r) => [r.status, r.status < 300 ? '' : codeOf(r)]);

    // A rename that runs: every writer waits for it and then sees only the new name.
    const old = { values: { [current]: 'late' } };
    const oldSort = { filters: [], sorts: [{ prop: current, order: 'asc' }] };
    const fresh = { values: { T: 'fresh' } };
    const during = await holding('views', one.views[1], async () => {
      const renaming = rename(ds, current, { name: 'Mid' });
      await waitFor(1, 'the rename must wait for the view');
      const elsewhere = [
        call('POST', rp(ws, three.ds), fresh),
        call('POST', srcP(three.ds) + '/bulk-rows', { items: [fresh] }),
      ];
      assert.deepEqual(await bounded(statuses(elsewhere), 'new rows of another data source'), [
        [201, ''],
        [201, ''],
      ]);
      const writers = [
        call('PATCH', rowP(0), old),
        call('POST', rp(ws, ds), old),
        call('POST', srcP(ds) + '/bulk-rows', { items: [old] }),
        call('POST', srcP(ds) + '/views', { name: 'Late', config: oldSort }),
        call('PUT', srcP(ds) + '/views/' + one.views[2], { name: 'Late', config: oldSort }),
        call('PATCH', rowP(1), { values: { T: 'edited' } }),
        call('POST', rp(ws, ds), fresh),
      ];
      await waitFor(1 + writers.length, 'every writer must wait for the rename');
      return { renaming, writers };
    });
    assert.equal((await during.renaming).status, 200);
    assert.deepEqual(await statuses(during.writers), [
      ...Array.from({ length: 5 }, () => [400, 'invalid_body']),
      [200, ''],
      [201, ''],
    ]);
    const edited = await call('GET', rowP(1));
    assert.deepEqual((edited.json as RowDto).values, { T: 'edited', N: 2, Mid: 'a' });

    // An edit that runs: the rename waits for it, other row writers do not.
    const before = await holding('rows', one.rows[0], async () => {
      const editing = call('PATCH', rowP(0), { values: { Mid: 'kept' } });
      await waitFor(1, 'the edit must wait for its row');
      const others = await statuses([
        call('PATCH', rowP(1), { values: { N: 5 } }),
        call('POST', rp(ws, ds), fresh),
        call('POST', srcP(ds) + '/bulk-rows', { items: [fresh] }),
      ]);
      assert.deepEqual(others, [
        [200, ''],
        [201, ''],
        [201, ''],
      ]);
      const renaming = rename(ds, 'Mid', { name: 'End' });
      await waitFor(2, 'the rename must wait for the edit');
      // The rename holds only the workspace now, which must not stop new rows.
      const added = [
        call('POST', rp(ws, ds), fresh),
        call('POST', srcP(ds) + '/bulk-rows', { items: [fresh] }),
      ];
      assert.deepEqual(await bounded(statuses(added), 'new rows next to a waiting rename'), [
        [201, ''],
        [201, ''],
      ]);
      return { editing, renaming };
    });
    assert.deepEqual(await statuses([before.editing, before.renaming]), [
      [200, ''],
      [200, ''],
    ]);
    const kept = await call('GET', rowP(0));
    assert.deepEqual((kept.json as RowDto).values, { T: 'one', N: 1, End: 'kept' });

    // All writers at once: no deadlock, no server error, and never a value under an old name.
    let name = 'End';
    for (let round = 0; round < 15; round += 1) {
      const next = 'Round ' + String(round);
      const values = { T: 'r', [name]: 'v' };
      const extra = await made(rp(ws, ds), fresh);
      const results = await Promise.all([
        call('POST', rp(ws, ds), { values }),
        call('PATCH', rowP(0), { values: { [name]: 'v' } }),
        rename(ds, name, { name: next }),
        call('PATCH', rowP(1), { values }),
        call('POST', srcP(ds) + '/bulk-rows', { items: [{ values }, { values }] }),
        call('DELETE', rp(ws, ds) + '/' + String(extra['id'])),
        call('PUT', srcP(ds) + '/properties-order', { names: ['T', name, 'N', 'Taken'] }),
        call('PUT', srcP(ds) + '/views/' + one.views[2], {
          name: 'Busy',
          config: { filters: [], sorts: [{ prop: name, order: 'asc' }] },
        }),
      ]);
      for (const r of results) assert.ok(r.status < 300 || codeOf(r) === 'invalid_body', r.text);
      assert.equal(results[2]?.status, 200, results[2]?.text);
      name = next;
      const stale = await adminPool.query(
        "SELECT key FROM rows, jsonb_object_keys(values) AS key WHERE data_source_id = $1 AND key NOT IN ('T', 'N', $2)",
        [ds, name],
      );
      assert.deepEqual(stale.rows, []);
      const views = await call('GET', srcP(ds) + '/views');
      const props = [...views.text.matchAll(/"prop": ?"([^"]*)"/g)].map((m) => m[1]);
      assert.deepEqual(
        props.filter((prop) => prop !== 'N' && prop !== 'T' && prop !== name),
        [],
      );
    }
    assert.deepEqual(await stateOf(two.ds), otherBefore);

    signals.emit('SIGTERM');
    assert.equal(await bounded(running), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    if (done !== undefined) {
      signals.emit('SIGTERM');
      await bounded(done);
    }
    await adminPool.end();
    await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
    await maint.end();
  }
});

test('database property delete over Postgres RLS', { timeout: 120_000 }, async () => {
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_pdelete_it_' + randomBytes(6).toString('hex');
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: withDb(adminBase, testDb), max: 4 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  const out: string[] = [];
  const errs: string[] = [];
  let done: Promise<number> | undefined;
  const bounded = async <T>(running: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('shutdown timed out')), 15_000);
    });
    try {
      return await Promise.race([running, late]);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
    for (const subj of ['pdelete-alice', 'pdelete-bob'])
      await adminPool.query(
        'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)',
        [resolveStubUserId(subj), 'stub:' + subj, subj],
      );
    const ws = randomUUID();
    await adminPool.query(WS_SQL, [ws, 'PdeleteWS', 'itpd-' + ws.slice(0, 8)]);
    await adminPool.query(MEM_SQL, [ws, resolveStubUserId('pdelete-alice')]);
    const running = runServer({
      env: {
        API_PORT: '0',
        DATABASE_URL: withDb(appBase, testDb),
        DATABASE_ADMIN_URL: withDb(adminBase, testDb),
      },
      signals,
      stdout: { write: (s: string) => void out.push(s) },
      stderr: { write: (s: string) => void errs.push(s) },
      stopLimitMs: 2_000,
    });
    done = running;
    for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
    assert.ok(url !== '', 'server listening URL not found');
    const call = async (method: string, path: string, body?: unknown, subj = 'pdelete-alice') => {
      const res = await fetch(url + path, {
        method,
        headers: { authorization: 'Bearer stub:' + subj, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      return { status: res.status, text, json };
    };
    const codeOf = (r: { json: unknown }) =>
      (r.json as { error?: { code?: string } } | undefined)?.error?.code ?? '';
    const answer = async (request: ReturnType<typeof call>) => {
      const r = await request;
      return [r.status, codeOf(r)];
    };
    const srcP = (ds: string) => '/v1/workspaces/' + ws + '/data-sources/' + ds;
    const remove = (ds: string, name: string, subj?: string) =>
      call('DELETE', srcP(ds) + '/properties/' + encodeURIComponent(name), undefined, subj);
    const made = async (path: string, body: unknown, key = 'id'): Promise<string> => {
      const r = await call('POST', path, body);
      assert.equal(r.status, 201, r.text);
      return String((r.json as Record<string, unknown>)[key]);
    };
    const seed = async (title: string) => {
      const ds = await made(dbP(ws), { title, properties: DELETE_PROPS }, 'dataSourceId');
      const rows: string[] = [];
      for (const values of DELETE_ROWS) rows.push(await made(rp(ws, ds), { values }));
      const views: string[] = [];
      for (const view of DELETE_VIEWS) views.push(await made(srcP(ds) + '/views', view));
      return { ds, rows, views };
    };
    const { ds, rows, views } = await seed('Delete 1');
    const { ds: other } = await seed('Delete 2');
    // Views of another data source that use the same names must not block a deletion here.
    const sortBy = (prop: string) => ({ filters: [], sorts: [{ prop, order: 'asc' }] });
    for (const name of ['a/b %2F', 'First', 'Last'])
      await made(srcP(other) + '/views', { name: 'Sort ' + name, config: sortBy(name) });
    const stateOf = async (source: string) => {
      const read = async (sql: string) =>
        (await adminPool.query<Record<string, unknown>>(sql, [ws, source])).rows;
      const own = ' WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY ';
      return {
        properties: await read(
          'SELECT id, name, type, position, config, updated_at FROM properties' + own + 'position',
        ),
        rows: await read(
          'SELECT id, page_id, values::text AS json, updated_at FROM rows' + own + 'id',
        ),
        views: await read(
          'SELECT id, name, position, config::text AS json, updated_at FROM views' + own + 'id',
        ),
        pages: await read(
          'SELECT id, title, updated_at FROM pages WHERE workspace_id = $1 AND id IN (SELECT page_id FROM rows WHERE data_source_id = $2) ORDER BY id',
        ),
      };
    };
    type State = Awaited<ReturnType<typeof stateOf>>;
    /** The state without `name`, computed by Postgres for the values so that all digits are kept. */
    const without = async (state: State, name: string) => {
      const left = state.properties.filter((prop) => prop['name'] !== name);
      const stripped = [];
      for (const { id, page_id, json } of state.rows) {
        const res = await adminPool.query<{ json: string }>(
          'SELECT ($1::jsonb - $2::text)::text AS json',
          [json, name],
        );
        stripped.push({ id, page_id, json: res.rows[0]?.json });
      }
      return {
        properties: left.map(({ id, type, name: n }, position) => ({
          id,
          type,
          name: n,
          position,
        })),
        rows: stripped,
        views: state.views,
        pages: state.pages,
      };
    };
    const comparable = (state: State) => ({
      properties: state.properties.map(({ id, type, name, position }) => ({
        id,
        type,
        name,
        position,
      })),
      rows: state.rows.map(({ id, page_id, json }) => ({ id, page_id, json })),
      views: state.views,
      pages: state.pages,
    });

    const start = await stateOf(ds);
    const otherBefore = await stateOf(other);
    assert.deepEqual(await answer(remove(ds, 'First', 'pdelete-bob')), [
      404,
      'workspace_not_found',
    ]);
    assert.deepEqual(await stateOf(ds), start);

    // The positions are written last, so a failure there must undo the column and the rows.
    await adminPool.query(
      "CREATE FUNCTION fail_position() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$",
    );
    await adminPool.query(
      'CREATE TRIGGER fail_position BEFORE UPDATE ON properties FOR EACH ROW EXECUTE FUNCTION fail_position()',
    );
    assert.deepEqual(await answer(remove(ds, 'First')), [500, 'internal_error']);
    await adminPool.query('DROP TRIGGER fail_position ON properties');
    assert.deepEqual(await stateOf(ds), start);

    // The same cases as the in-memory store, each one against the complete stored state.
    for (const { name, status, result } of DELETE_CASES) {
      const before = await stateOf(ds);
      const r = await remove(ds, name);
      assert.equal(r.status, status, name + r.text);
      const after = await stateOf(ds);
      if (typeof result === 'string') {
        assert.equal(codeOf(r), result, name);
        assert.deepEqual(after, before, name + ' must not write');
        continue;
      }
      assert.equal(r.text, '', name);
      assert.deepEqual(
        after.properties.map((prop) => prop['name']),
        result,
      );
      assert.deepEqual(comparable(after), await without(before, name), name);
    }
    assert.deepEqual(await stateOf(other), otherBefore);

    // Numbers that JavaScript cannot hold must survive the rewrite of the row.
    const digits = '123456789012345678901234567890.5';
    const otherView = (await stateOf(other)).views.find((view) => view['name'] === 'Sort First');
    assert.equal(
      (await call('DELETE', srcP(other) + '/views/' + String(otherView?.['id']))).status,
      204,
    );
    await adminPool.query(
      `UPDATE rows SET values = values || '{"a/b %2F": ${digits}}' WHERE data_source_id = $1`,
      [other],
    );
    assert.equal((await remove(other, 'First')).status, 204);
    assert.ok((await stateOf(other)).rows.every((r) => String(r['json']).includes(digits)));

    // A new column with an old name starts empty, also with another type.
    const addColumn = (name: string, type: string) =>
      made(srcP(ds) + '/properties', { name, type });
    const holders = async (name: string) =>
      countSql(adminPool, CNT + 'rows WHERE data_source_id = $1 AND values ? $2', [ds, name]);
    for (const type of ['number', 'text']) {
      await addColumn('First', type);
      assert.equal(await holders('First'), 0, type);
      const value = type === 'number' ? 7 : 'seven';
      const edit = await call('PATCH', rp(ws, ds) + '/' + rows[0], { values: { First: value } });
      assert.equal(edit.status, 200, edit.text);
      assert.equal((await remove(ds, 'First')).status, 204);
    }

    const waitFor = async (count: number, label: string) => {
      const waiting =
        "SELECT count(*)::int AS c FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'";
      let blocked = 0;
      for (let i = 0; i < 200 && blocked !== count; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        blocked = await countSql(maint, waiting, [testDb]);
      }
      assert.equal(blocked, count, label);
    };
    /** Holds one stored record, so the request that has to lock it stops in the middle. */
    const holding = async <T>(
      table: 'rows' | 'data_sources',
      id: string | undefined,
      run: () => Promise<T>,
    ) => {
      const holder = await adminPool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM ' + table + ' WHERE id = $1 FOR UPDATE', [id]);
        return await run();
      } finally {
        await holder.query('COMMIT');
        holder.release();
      }
    };
    const rowP = (index: number) => rp(ws, ds) + '/' + rows[index];
    const late = { values: { Busy: 'late' } };
    const lateView = { name: 'Late', config: sortBy('Busy') };

    // A deletion that runs: every writer waits for it and then no longer knows the column.
    await addColumn('Busy', 'text');
    assert.equal((await call('PATCH', rowP(0), late)).status, 200);
    const during = await holding('rows', rows[0], async () => {
      const deleting = remove(ds, 'Busy');
      await waitFor(1, 'the deletion must wait for the row');
      const writers = [
        call('POST', srcP(ds) + '/views', lateView),
        call('PUT', srcP(ds) + '/views/' + views[1], lateView),
        call('PATCH', rowP(1), late),
        call('POST', rp(ws, ds), late),
        call('POST', srcP(ds) + '/bulk-rows', { items: [late] }),
        call('PATCH', rowP(0), { values: { T: 'edited' } }),
      ];
      await waitFor(1 + writers.length, 'every writer must wait for the deletion');
      return { deleting, writers };
    });
    assert.deepEqual(await answer(during.deleting), [204, '']);
    assert.deepEqual(await Promise.all(during.writers.map(answer)), [
      ...Array.from({ length: 5 }, () => [400, 'invalid_body']),
      [200, ''],
    ]);
    assert.equal(await holders('Busy'), 0);

    // An edit that runs: the deletion waits for it and then deletes its value too.
    await addColumn('Busy', 'text');
    const edited = await holding('rows', rows[0], async () => {
      const editing = call('PATCH', rowP(0), late);
      await waitFor(1, 'the edit must wait for its row');
      const deleting = remove(ds, 'Busy');
      await waitFor(2, 'the deletion must wait for the edit');
      return [editing, deleting];
    });
    assert.deepEqual(await Promise.all(edited.map(answer)), [
      [200, ''],
      [204, ''],
    ]);
    assert.equal(await holders('Busy'), 0);

    // A view that is created while the deletion waits for it prevents the deletion.
    await addColumn('Busy', 'text');
    const saved = await holding('data_sources', ds, async () => {
      const creating = call('POST', srcP(ds) + '/views', lateView);
      await waitFor(1, 'the new view must wait for its data source');
      const deleting = remove(ds, 'Busy');
      await waitFor(2, 'the deletion must wait for the new view');
      return [creating, deleting];
    });
    assert.deepEqual(await Promise.all(saved.map(answer)), [
      [201, ''],
      [409, 'property_in_use'],
    ]);
    const lateId = (await stateOf(ds)).views.find((view) => view['name'] === 'Late')?.['id'];
    assert.equal((await call('DELETE', srcP(ds) + '/views/' + String(lateId))).status, 204);

    // All writers at once: no deadlock, no server error, and never a value or view left behind.
    for (let round = 0; round < 15; round += 1) {
      const [view, deleted, ...writes] = await Promise.all([
        call('POST', srcP(ds) + '/views', lateView),
        remove(ds, 'Busy'),
        call('POST', rp(ws, ds), late),
        call('PATCH', rowP(0), late),
        call('POST', srcP(ds) + '/bulk-rows', { items: [late, late] }),
        call('PUT', srcP(ds) + '/properties-order', {
          names: ['Busy', 'T', 'Filtered', 'Sorted'],
        }),
      ]);
      for (const r of writes) assert.ok(r.status < 300 || codeOf(r) === 'invalid_body', r.text);
      if (view.status === 201) {
        assert.deepEqual([deleted.status, codeOf(deleted)], [409, 'property_in_use']);
        const id = (view.json as { id: string }).id;
        assert.equal((await call('DELETE', srcP(ds) + '/views/' + id)).status, 204);
        assert.equal((await remove(ds, 'Busy')).status, 204);
      } else {
        assert.deepEqual([view.status, codeOf(view)], [400, 'invalid_body']);
        assert.equal(deleted.status, 204, deleted.text);
      }
      assert.equal(await holders('Busy'), 0);
      const { properties, views: left } = await stateOf(ds);
      assert.deepEqual(
        properties.map((prop) => prop['position']),
        [0, 1, 2],
      );
      assert.ok(left.every((item) => !String(item['json']).includes('Busy')));
      await addColumn('Busy', 'text');
    }

    signals.emit('SIGTERM');
    assert.equal(await bounded(running), 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    if (done !== undefined) {
      signals.emit('SIGTERM');
      await bounded(done);
    }
    await adminPool.end();
    await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
    await maint.end();
  }
});

test('access to single row pages over Postgres RLS', { timeout: 180_000 }, async (t) => {
  await withAccessServer(async ({ ws, uid, adminPool, pages, call, duringLock }) => {
    const root = '/v1/workspaces/' + ws;
    const made = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
      const r = await call('owner', 'POST', path, body);
      assert.equal(r.status, 201, r.text);
      return r.json as Record<string, unknown>;
    };
    const props = [p('Name', 'title'), p('Points', 'number'), p('Extra', 'text')];
    const database = await made(dbP(ws), { title: 'Team', properties: props });
    const src = root + '/data-sources/' + String(database['dataSourceId']);
    const pageGrant = (pageId: unknown) =>
      root + '/pages/' + String(pageId) + '/grants/' + uid.guest;
    const databaseGrant = root + '/databases/' + String(database['id']) + '/grants/' + uid.guest;
    const grant = async (path: string, level: string) =>
      assert.equal((await call('owner', 'PUT', path, { level })).status, 200);
    const folder = (await made(root + '/pages', { title: 'Folder' }))['id'];

    // Points 0..11: every third row is hidden by its own grant, every third one by its folder.
    const rows: RowDto[] = [];
    for (let i = 0; i < 12; i += 1) {
      const kind = ['open', 'denied', 'nested'][i % 3];
      const values = { Name: kind + ' ' + String(i), Points: i, Extra: 'e' + String(i) };
      const row = (await made(src + '/rows', { values })) as RowDto;
      rows.push(row);
      if (kind === 'denied') await grant(pageGrant(row.pageId), 'none');
      if (kind !== 'nested') continue;
      const moved = await call('owner', 'PATCH', '/v1/pages/' + row.pageId, { parentId: folder });
      assert.equal(moved.status, 200, moved.text);
    }
    await grant(pageGrant(folder), 'none');
    const view = (
      await made(src + '/views', {
        name: 'By points',
        config: {
          filters: [{ prop: 'Points', op: 'gte', value: '1' }],
          sorts: [{ prop: 'Points', order: 'desc' }],
        },
      })
    )['id'];
    const viewRows = src + '/views/' + String(view) + '/rows';
    const at = (index: number): RowDto => {
      const row = rows[index];
      assert.ok(row);
      return row;
    };
    const rowPath = (index: number) => src + '/rows/' + at(index).id;
    const points = (r: AccessReply) => rowsOf(r.json).map((row) => row.values['Points']);

    await t.test('lists, views and pages contain no trace of hidden rows', async () => {
      const list = await call('guest', 'GET', src + '/rows');
      assert.deepEqual(points(list).sort(), [0, 3, 6, 9]);
      assert.deepEqual(points(await call('guest', 'GET', viewRows)), [9, 6, 3]);
      assert.equal(rowsOf((await call('owner', 'GET', src + '/rows')).json).length, 12);
      const sorted = src + '/rows?sortProp=Points&order=asc&limit=2&offset=';
      for (const [path, expected, nextOffset] of [
        [sorted + '0', [0, 3], 2],
        [sorted + '2', [6, 9], null],
        [viewRows + '?limit=2', [9, 6], 2],
        [viewRows + '?limit=2&offset=2', [3], null],
        [src + '/rows?filterProp=Name&op=contains&value=denied&limit=1', [], null],
        [src + '/rows?filterProp=Points&op=eq&value=2', [], undefined],
      ] as const) {
        const r = await call('guest', 'GET', path);
        assert.deepEqual(points(r), expected, path);
        assert.equal((r.json as { nextOffset?: number | null }).nextOffset, nextOffset, path);
      }
      for (const path of ['/rows', '/rows?limit=200', '/views/' + String(view) + '/rows']) {
        const { text } = await call('guest', 'GET', src + path);
        for (const row of rows.filter((_, i) => i % 3 !== 0))
          for (const secret of [row.id, row.pageId, String(row.values['Name'])])
            assert.ok(!text.includes(secret), path);
      }
    });

    await t.test('a hidden row looks exactly like a missing one', async () => {
      const before = (await adminPool.query('SELECT id, values FROM rows ORDER BY id')).rows;
      const missing = src + '/rows/' + randomUUID();
      for (const index of [1, 2])
        for (const [method, body] of [
          ['GET', undefined],
          ['PATCH', { values: { Points: 5 } }],
          ['PATCH', { nonsense: true }],
          ['DELETE', undefined],
        ] as const) {
          const hidden = await call('guest', method, rowPath(index), body);
          const absent = await call('guest', method, missing, body);
          assert.deepEqual([hidden.status, hidden.code], [404, 'row_not_found'], method);
          assert.equal(hidden.text, absent.text);
        }
      const after = (await adminPool.query('SELECT id, values FROM rows ORDER BY id')).rows;
      assert.deepEqual(after, before);
    });

    await t.test('read and comment show a row but do not let it be changed', async () => {
      for (const level of ['read', 'comment']) {
        await grant(pageGrant(at(0).pageId), level);
        assert.equal((await call('guest', 'GET', rowPath(0))).status, 200);
        assert.ok(points(await call('guest', 'GET', src + '/rows')).includes(0));
        for (const [method, body] of [
          ['PATCH', { values: { Points: 5 } }],
          ['PATCH', { nonsense: true }],
          ['DELETE', undefined],
        ] as const) {
          const r = await call('guest', method, rowPath(0), body);
          assert.deepEqual([r.status, r.code], [403, 'forbidden'], level + method);
        }
      }
      await grant(pageGrant(at(0).pageId), 'edit');
      const edited = await call('guest', 'PATCH', rowPath(0), { values: { Extra: 'mine' } });
      assert.equal(edited.status, 200, edited.text);
      // The grant on the row page is nearer than the one on the folder above it.
      await grant(pageGrant(at(2).pageId), 'edit');
      assert.equal((await call('guest', 'GET', rowPath(2))).status, 200);
      assert.equal((await call('owner', 'DELETE', pageGrant(at(2).pageId))).status, 204);
      assert.equal((await call('guest', 'GET', rowPath(2))).status, 404);
    });

    await t.test('a grant on a row page does not open its database', async () => {
      await grant(databaseGrant, 'none');
      for (const path of ['/rows', '/rows/' + at(0).id, '/views/' + String(view) + '/rows']) {
        const r = await call('guest', 'GET', src + path);
        assert.deepEqual([r.status, r.code], [404, 'data_source_not_found'], path);
      }
      await grant(databaseGrant, 'read');
      assert.equal((await call('guest', 'PATCH', rowPath(0), { values: {} })).status, 403);
      assert.equal((await call('owner', 'DELETE', databaseGrant)).status, 204);
    });

    await t.test('column changes reach hidden rows without mentioning them', async () => {
      const renamed = await call('guest', 'PATCH', src + '/properties/Extra', { name: 'More' });
      assert.deepEqual(renamed.json, { name: 'More', type: 'text', position: 2, config: {} });
      const hidden = await call('owner', 'GET', rowPath(1));
      assert.equal((hidden.json as RowDto).values['More'], 'e1');
      const conflict = await call('guest', 'PATCH', src + '/properties/More', { name: 'Points' });
      assert.deepEqual([conflict.status, conflict.code], [409, 'property_name_conflict']);
      const used = await call('guest', 'DELETE', src + '/properties/Points');
      assert.deepEqual([used.status, used.code], [409, 'property_in_use']);
      const deleted = await call('guest', 'DELETE', src + '/properties/More');
      assert.deepEqual([deleted.status, deleted.text], [204, '']);
      const cleaned = await call('owner', 'GET', rowPath(1));
      assert.deepEqual((cleaned.json as RowDto).values, { Name: 'denied 1', Points: 1 });
      for (const { text } of [conflict, used])
        for (const row of rows) assert.ok(!text.includes(row.id) && !text.includes('denied'));
    });

    await t.test('a change that waits sees a revocation committed in the meantime', async () => {
      const deny = (index: number) => (holder: PoolClient) =>
        holder.query(
          "INSERT INTO grants (workspace_id, page_id, user_id, level) VALUES ($1, $2, $3, 'none')",
          [ws, at(index).pageId, uid.guest],
        );
      const [edit] = await duringLock(
        ['SELECT id FROM rows WHERE id = $1 FOR UPDATE', [at(3).id]],
        () => [call('guest', 'PATCH', rowPath(3), { values: { Points: 99 } })],
        deny(3),
      );
      assert.deepEqual([edit?.status, edit?.code], [404, 'row_not_found']);
      const [removal] = await duringLock(
        ['SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [ws]],
        () => [call('guest', 'DELETE', rowPath(6))],
        deny(6),
      );
      assert.deepEqual([removal?.status, removal?.code], [404, 'row_not_found']);
      const kept = await call('owner', 'GET', rowPath(3));
      assert.equal((kept.json as RowDto).values['Points'], 3);
      assert.equal((await call('owner', 'GET', rowPath(6))).status, 200);

      // The grant on the row page stays, but the database is closed while the edit waits.
      await grant(pageGrant(at(9).pageId), 'edit');
      const [closed] = await duringLock(
        ['SELECT id FROM rows WHERE id = $1 FOR UPDATE', [at(9).id]],
        () => [call('guest', 'PATCH', rowPath(9), { values: { Points: 99 } })],
        (holder) =>
          holder.query(
            "INSERT INTO grants (workspace_id, database_id, user_id, level) VALUES ($1, $2, $3, 'none')",
            [ws, database['id'], uid.guest],
          ),
      );
      assert.deepEqual([closed?.status, closed?.code], [404, 'data_source_not_found']);
      assert.equal((await call('owner', 'DELETE', databaseGrant)).status, 204);
    });

    await t.test('the filter agrees with the page rule on random trees', async () => {
      let seed = 11;
      const next = (n: number): number => {
        seed = (seed * 48_271) % 2_147_483_647;
        return seed % n;
      };
      const levels = ['none', 'none', 'read', 'edit', 'manage'];
      let [hidden, shown] = [0, 0];
      for (let round = 0; round < 8; round += 1) {
        const sources: { db: string; ds: string }[] = [];
        for (const title of ['A', 'B', 'C']) {
          const body = { title, properties: [p('Name', 'title')] };
          const { id, dataSourceId } = await made(dbP(ws), body);
          sources.push({ db: String(id), ds: String(dataSourceId) });
        }
        const tree: { id: string; ds: string | null }[] = [];
        for (let i = 0; i < 40; i += 1) {
          const source = next(3) === 0 ? undefined : sources[next(3)];
          const parent = next(3) === 0 ? undefined : tree[next(Math.max(tree.length, 1))];
          const id = randomUUID();
          await adminPool.query(
            'INSERT INTO pages (workspace_id, id, parent_id, kind) VALUES ($1, $2, $3, $4)',
            [ws, id, parent?.id ?? null, source === undefined ? 'page' : 'database_row'],
          );
          if (source !== undefined)
            await adminPool.query(
              'INSERT INTO rows (workspace_id, data_source_id, page_id) VALUES ($1, $2, $3)',
              [ws, source.ds, id],
            );
          tree.push({ id, ds: source?.ds ?? null });
          if (next(3) === 0)
            await adminPool.query(
              'INSERT INTO grants (workspace_id, page_id, user_id, level) VALUES ($1, $2, $3, $4)',
              [ws, id, uid.guest, levels[next(levels.length)]],
            );
        }
        // One database is always closed, so rows can also be hidden through a row page above them.
        for (const [index, level] of [
          [0, 'none'],
          [1, levels[2 + next(3)]],
        ] as const)
          await adminPool.query(
            'INSERT INTO grants (workspace_id, database_id, user_id, level) VALUES ($1, $2, $3, $4)',
            [ws, sources[index]?.db, uid.guest, level],
          );
        for (const { ds } of sources.slice(1)) {
          const expected: string[] = [];
          for (const node of tree.filter((n) => n.ds === ds)) {
            const level = await pages.pageAccessLevel?.(uid.guest, ws, node.id);
            if (level === 'none') hidden += 1;
            else expected.push(node.id);
          }
          shown += expected.length;
          const listed = rowsOf((await call('guest', 'GET', rp(ws, ds))).json);
          assert.deepEqual(listed.map((r) => r.pageId).sort(), expected.sort());
          for (const row of listed)
            assert.equal((await call('guest', 'GET', rp(ws, ds) + '/' + row.id)).status, 200);
        }
      }
      assert.ok(hidden > 20 && shown > 20, 'both outcomes must occur: ' + [hidden, shown].join());
    });
  });
});

test(
  'titles of rows and row pages stay equal over Postgres RLS',
  { timeout: 120_000 },
  async (t) => {
    await withAccessServer(async ({ ws, uid, adminPool, call, duringLock }) => {
      const properties = [p('Name', 'title'), p('Big', 'number')];
      const created = await call('owner', 'POST', dbP(ws), { title: 'Titles', properties });
      const { dataSourceId: ds } = created.json as { dataSourceId: string };
      const added = await call('owner', 'POST', rp(ws, ds), { values: { Name: 'first' } });
      const row = added.json as RowDto;
      const big = '123456789012345678901234567890.5';
      await adminPool.query(`UPDATE rows SET values = values || '{"Big": ${big}}' WHERE id = $1`, [
        row.id,
      ]);
      const pagePath = '/v1/pages/' + row.pageId;
      const rowPath = rp(ws, ds) + '/' + row.id;
      const stored = async (key = 'Name') => {
        const sql =
          'SELECT p.title, r.values ->> $2 AS name, r.values ? $2 AS has, r.values::text AS json FROM rows r JOIN pages p ON p.id = r.page_id WHERE r.id = $1';
        const found = (await adminPool.query(sql, [row.id, key])).rows[0];
        return { titles: [found?.title, found?.name, found?.has], json: String(found?.json) };
      };

      await t.test('renaming the page renames the row and the other way round', async () => {
        assert.equal((await call('guest', 'PATCH', pagePath, { title: 'second' })).status, 200);
        const second = await stored();
        assert.deepEqual(second.titles, ['second', 'second', true]);
        // JavaScript cannot hold this number, so the row was not rewritten there.
        assert.ok(second.json.includes(big));
        const edited = await call('guest', 'PATCH', rowPath, { values: { Name: 'third' } });
        assert.equal(edited.status, 200);
        assert.deepEqual((await stored()).titles, ['third', 'third', true]);
        assert.equal((await call('guest', 'PATCH', pagePath, { title: '' })).status, 200);
        assert.deepEqual((await stored()).titles, ['', null, false]);
        assert.equal((await call('guest', 'PATCH', pagePath, { title: '\ud800' })).status, 400);
        assert.equal(
          (await call('guest', 'PATCH', pagePath, { title: 'x'.repeat(501) })).status,
          400,
        );
        const column = rp(ws, ds).replace(/rows$/, 'properties/Name');
        assert.equal((await call('owner', 'PATCH', column, { name: "It's" })).status, 200);
        assert.equal((await call('guest', 'PATCH', pagePath, { title: 'fourth' })).status, 200);
        assert.deepEqual((await stored("It's")).titles, ['fourth', 'fourth', true]);
      });

      await t.test('a move keeps a title that changes meanwhile', async () => {
        const made = await call('owner', 'POST', '/v1/workspaces/' + ws + '/pages', { title: 'F' });
        const folder = (made.json as { id: string }).id;
        const [moved] = await duringLock(
          ['UPDATE pages SET title = $2 WHERE id = $1', [row.pageId, 'meanwhile']],
          () => [call('owner', 'PATCH', pagePath, { parentId: folder })],
          (holder) =>
            holder.query(
              'UPDATE rows SET values = values || jsonb_build_object($2::text, $3::text) WHERE id = $1',
              [row.id, "It's", 'meanwhile'],
            ),
        );
        assert.equal(moved?.status, 200, moved?.text);
        assert.equal((moved?.json as { title: string }).title, 'meanwhile');
        assert.deepEqual((await stored("It's")).titles, ['meanwhile', 'meanwhile', true]);
        assert.equal((await call('owner', 'PATCH', pagePath, { parentId: null })).status, 200);
      });

      await t.test(
        'a grant on the row page does not write into a restricted database',
        async () => {
          const base = '/v1/workspaces/' + ws;
          const { id: db } = created.json as { id: string };
          const onPage = base + '/pages/' + row.pageId + '/grants/' + uid.guest;
          const onDatabase = base + '/databases/' + db + '/grants/' + uid.guest;
          assert.equal((await call('owner', 'PUT', onPage, { level: 'manage' })).status, 200);
          const before = await stored("It's");
          for (const level of ['none', 'read', 'comment']) {
            assert.equal((await call('owner', 'PUT', onDatabase, { level })).status, 200);
            const renamed = await call('guest', 'PATCH', pagePath, { title: 'not allowed' });
            assert.equal(renamed.status, 403, level + ' ' + renamed.text);
            // Deleting the page deletes the row with it.
            const deleted = await call('guest', 'DELETE', pagePath);
            assert.equal(deleted.status, 403, level + ' ' + deleted.text);
            assert.deepEqual(await stored("It's"), before);
          }
          assert.equal((await call('owner', 'PUT', onDatabase, { level: 'edit' })).status, 200);
          assert.equal((await call('guest', 'PATCH', pagePath, { title: 'allowed' })).status, 200);
          assert.deepEqual((await stored("It's")).titles, ['allowed', 'allowed', true]);
          for (const path of [onPage, onDatabase])
            assert.equal((await call('owner', 'DELETE', path)).status, 204);

          // The level from a parent page also counts for a row page, so a move there can cost `manage`.
          const made = await call('owner', 'POST', base + '/pages', { title: 'Edit only' });
          const folder = (made.json as { id: string }).id;
          const onFolder = base + '/pages/' + folder + '/grants/' + uid.guest;
          assert.equal((await call('owner', 'PUT', onFolder, { level: 'edit' })).status, 200);
          assert.equal((await call('owner', 'PUT', onDatabase, { level: 'manage' })).status, 200);
          const refused = await call('guest', 'PATCH', pagePath, { parentId: folder });
          assert.equal(refused.status, 409, refused.text);
          for (const path of [onFolder, onDatabase])
            assert.equal((await call('owner', 'DELETE', path)).status, 204);
        },
      );

      await t.test('simultaneous changes of both end with one title', async () => {
        const both = await duringLock(
          ['SELECT id FROM rows WHERE id = $1 FOR UPDATE', [row.id]],
          () => [
            call('owner', 'PATCH', pagePath, { title: 'page side' }),
            call('guest', 'PATCH', rowPath, { values: { "It's": 'row side' } }),
          ],
          async () => undefined,
        );
        assert.deepEqual(
          both.map((r) => r.status),
          [200, 200],
        );
        for (let round = 0; round < 15; round += 1) {
          const results = await Promise.all([
            call('owner', 'PATCH', pagePath, { title: 'page ' + String(round) }),
            call('guest', 'PATCH', rowPath, { values: { "It's": 'row ' + String(round) } }),
            call('guest', 'PATCH', pagePath, { title: 'other ' + String(round) }),
          ]);
          assert.deepEqual(
            results.map((r) => r.status),
            [200, 200, 200],
          );
          const [title, name] = (await stored("It's")).titles;
          assert.equal(title, name);
        }
      });
    });
  },
);

test(
  'a denied folder with many rows stays cheap over Postgres RLS',
  { timeout: 120_000 },
  async () => {
    await withAccessServer(async ({ ws, uid, adminPool, appPool, call }) => {
      const created = await call('owner', 'POST', dbP(ws), {
        title: 'Many',
        properties: [p('Name', 'title')],
      });
      const { dataSourceId: ds } = created.json as { dataSourceId: string };
      const made = await call('owner', 'POST', '/v1/workspaces/' + ws + '/pages', { title: 'F' });
      const folder = (made.json as { id: string }).id;
      await adminPool.query(
        "WITH p AS (INSERT INTO pages (workspace_id, title, kind, parent_id) SELECT $1, 'r', 'database_row', $2 FROM generate_series(1, 3000) RETURNING id) INSERT INTO rows (workspace_id, data_source_id, page_id, values) SELECT $1, $3, id, '{}' FROM p",
        [ws, folder, ds],
      );
      const grant = '/v1/workspaces/' + ws + '/pages/' + folder + '/grants/' + uid.guest;
      assert.equal((await call('owner', 'PUT', grant, { level: 'none' })).status, 200);
      // Only with statistics does the planner know that nearly all pages share one parent.
      await adminPool.query('ANALYZE');
      const { sql, params } = buildListRowsSql(ws, ds, {}, uid.guest);
      const plan = await withWorkspaceTransaction(appPool, ws, async (client) => {
        await client.query(DATA_SOURCE_ID_SQL, [ws, ds, uid.guest]);
        const explained = await client.query<{ 'QUERY PLAN': string }>(
          'EXPLAIN (ANALYZE, TIMING OFF) ' + sql,
          [...params],
        );
        return explained.rows.map((line) => line['QUERY PLAN']).join('\n');
      });
      // Reading all pages once per denied page would make the cost quadratic.
      assert.doesNotMatch(plan, /Seq Scan on pages/);
      assert.deepEqual((await call('guest', 'GET', rp(ws, ds))).json, { rows: [] });
    });
  },
);

test('row query over Postgres RLS', { timeout: 120_000 }, async (t) => {
  await withAccessServer(async ({ ws, uid, adminPool, call }) => {
    type Page = { rows: RowDto[]; nextOffset: number | null };
    const root = '/v1/workspaces/' + ws;
    const created = await call('owner', 'POST', dbP(ws), {
      title: 'Query',
      properties: QUERY_PROPS,
    });
    assert.equal(created.status, 201, created.text);
    const { id: db, dataSourceId: ds } = created.json as { id: string; dataSourceId: string };
    const src = root + '/data-sources/' + ds;
    const added = await call('owner', 'POST', src + '/bulk-rows', {
      items: QUERY_ROWS.map((values) => ({ values })),
    });
    assert.equal(added.status, 201, added.text);
    const rows = rowsOf(added.json);
    const query = (who: AccessUser, body: unknown) => call(who, 'POST', src + '/rows/query', body);
    const readAll = async (page: (offset: number) => Promise<unknown>): Promise<Page[]> => {
      const pages: Page[] = [];
      for (let offset: number | null = 0; offset !== null;) {
        const result = (await page(offset)) as Page;
        pages.push(result);
        offset = result.nextOffset;
      }
      return pages;
    };
    const ok = async (reply: Promise<AccessReply>): Promise<unknown> => {
      const r = await reply;
      assert.equal(r.status, 200, r.text);
      return r.json;
    };
    const namesOf = (pages: readonly Page[]) =>
      pages.flatMap((page) => page.rows.map((row) => String(row.values['Name'])));
    const saveView = async (name: string, config: unknown): Promise<string> => {
      const saved = await call('owner', 'POST', src + '/views', { name, config });
      assert.equal(saved.status, 201, saved.text);
      return (saved.json as { id: string }).id;
    };

    await t.test('equals a saved view page by page, also in the in-memory store', async () => {
      // The same IDs, because they decide the order of equal rows.
      const ids = [db, ds, ...rows.flatMap((row) => [row.pageId, row.id])];
      const memory = createInMemoryDatabaseRowsStore({
        createId: () => ids.shift() ?? randomUUID(),
      });
      await memory.createDatabase(uid.owner, ws, {
        title: 'Query',
        properties: QUERY_PROPS.map((prop) => ({ ...prop })),
      });
      for (const values of QUERY_ROWS) await memory.addRow(uid.owner, ws, ds, values);
      for (const { title, config, matches } of QUERY_CASES) {
        const view = await saveView(title, config);
        const kept = await memory.createView?.(uid.owner, ws, ds, { name: title, config });
        assert.ok(kept);
        const { filters, sorts } = kept.config;
        for (const limit of [1, 2, 200]) {
          const queried = await readAll((offset) =>
            ok(query('owner', { ...config, limit, offset })),
          );
          const others = [
            await readAll((offset) =>
              ok(
                call(
                  'owner',
                  'GET',
                  src + '/views/' + view + '/rows?limit=' + limit + '&offset=' + offset,
                ),
              ),
            ),
            await readAll(async (offset) =>
              memory.queryRows?.(uid.owner, ws, ds, { filters, sorts, page: { limit, offset } }),
            ),
            await readAll(async (offset) =>
              memory.listViewRows?.(uid.owner, ws, ds, kept.id, { limit, offset }),
            ),
          ];
          for (const other of others) assert.deepEqual(queried, other, title);
          assert.equal(namesOf(queried).sort().join(''), matches, title);
        }
      }
    });

    // Four rows with the same score, so only the row ID decides where their pages are cut.
    const tied = {
      filters: [
        { prop: 'Score', op: 'gte', value: '3' },
        { prop: 'Score', op: 'lte', value: '7' },
      ],
      sorts: [{ prop: 'Score', order: 'asc' }],
    };
    const byId = (names: string) =>
      rows
        .filter((row) => names.includes(String(row.values['Name'])))
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((row) => String(row.values['Name']));

    await t.test('pages over equal sort values without gaps or repeats', async () => {
      const pages = await readAll((offset) => ok(query('owner', { ...tied, limit: 2, offset })));
      assert.deepEqual(namesOf(pages), [...byId('aceh'), 'd']);
      assert.deepEqual(
        pages.map((page) => [page.rows.length, page.nextOffset]),
        [
          [2, 2],
          [2, 4],
          [1, null],
        ],
      );
    });

    await t.test('a row page with the level none leaves no trace', async () => {
      const hidden = rows.filter((row) => ['c', 'h', 'i'].includes(String(row.values['Name'])));
      const pageGrant = (row: RowDto) => root + '/pages/' + row.pageId + '/grants/' + uid.guest;
      for (const row of hidden)
        assert.equal((await call('owner', 'PUT', pageGrant(row), { level: 'none' })).status, 200);
      const databaseGrant = root + '/databases/' + db + '/grants/' + uid.guest;
      assert.equal((await call('owner', 'PUT', databaseGrant, { level: 'read' })).status, 200);
      const state = async () =>
        (
          await adminPool.query(
            "SELECT 'row' AS kind, id, xmin::text FROM rows UNION ALL SELECT 'view', id, xmin::text FROM views UNION ALL SELECT 'page', id, xmin::text FROM pages ORDER BY kind, id",
          )
        ).rows;
      const before = await state();

      const pages = await readAll((offset) => ok(query('guest', { ...tied, limit: 1, offset })));
      assert.deepEqual(namesOf(pages), [...byId('ae'), 'd']);
      assert.deepEqual(
        pages.map((page) => page.nextOffset),
        [1, 2, null],
      );
      const all = await query('guest', {});
      assert.equal(rowsOf(all.json).length, rows.length - hidden.length);
      const only = await query('guest', { filters: [{ prop: 'Name', op: 'eq', value: 'c' }] });
      const nothing = await query('guest', { filters: [{ prop: 'Name', op: 'eq', value: 'zz' }] });
      assert.deepEqual([only.status, only.text], [200, nothing.text]);
      const invalid = await query('guest', { sorts: [{ prop: 'Gone', order: 'asc' }] });
      assert.deepEqual([invalid.status, invalid.code], [400, 'invalid_body']);
      for (const { text } of [all, only, invalid])
        for (const row of hidden) assert.ok(!text.includes(row.id) && !text.includes(row.pageId));
      assert.deepEqual(await state(), before, 'a query must not write');

      assert.equal((await call('owner', 'PUT', databaseGrant, { level: 'none' })).status, 200);
      const closed = await query('guest', tied);
      assert.deepEqual([closed.status, closed.code], [404, 'data_source_not_found']);
      assert.equal(closed.text, (await call('guest', 'GET', src + '/rows')).text);
      assert.equal((await call('owner', 'DELETE', databaseGrant)).status, 204);
    });

    await t.test('a non-member gets the answer of the rows endpoint', async () => {
      await adminPool.query('DELETE FROM memberships WHERE workspace_id = $1 AND user_id = $2', [
        ws,
        uid.guest,
      ]);
      const listed = await call('guest', 'GET', src + '/rows');
      for (const body of [{}, tied, { sorts: [{ prop: 'Gone', order: 'asc' }] }]) {
        const r = await query('guest', body);
        assert.deepEqual([r.status, r.code], [404, 'workspace_not_found']);
        assert.equal(r.text, listed.text);
      }
    });
  });
});

test('row count over Postgres RLS', { timeout: 120_000 }, async (t) => {
  await withAccessServer(async ({ ws, uid, adminPool, call }) => {
    const root = '/v1/workspaces/' + ws;
    const made = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
      const r = await call('owner', 'POST', path, body);
      assert.equal(r.status, 201, r.text);
      return r.json as Record<string, unknown>;
    };
    const created = await made(dbP(ws), { title: 'Count', properties: QUERY_PROPS });
    const { id: db, dataSourceId: ds } = created as { id: string; dataSourceId: string };
    const src = root + '/data-sources/' + ds;
    const items = QUERY_ROWS.map((values) => ({ values }));
    const rows = rowsOf(await made(src + '/bulk-rows', { items }));
    // Another data source with the same rows, which must never be counted.
    const other = await made(dbP(ws), { title: 'Other', properties: QUERY_PROPS });
    await made(root + '/data-sources/' + String(other['dataSourceId']) + '/bulk-rows', { items });

    const memory = createInMemoryDatabaseRowsStore();
    const kept = await memory.createDatabase(uid.owner, ws, {
      title: 'Count',
      properties: QUERY_PROPS.map((prop) => ({ ...prop })),
    });
    for (const values of QUERY_ROWS) await memory.addRow(uid.owner, ws, kept.dataSourceId, values);

    const count = (who: AccessUser, body: unknown) => call(who, 'POST', src + '/rows/count', body);
    const countView = (who: AccessUser, view: string) =>
      call(who, 'GET', src + '/views/' + view + '/rows/count');
    const collected = async (who: AccessUser, filters: unknown): Promise<string> => {
      const names: string[] = [];
      for (let offset: number | null = 0; offset !== null;) {
        const r = await call(who, 'POST', src + '/rows/query', { filters, limit: 2, offset });
        assert.equal(r.status, 200, r.text);
        names.push(...rowsOf(r.json).map((row) => String(row.values['Name'])));
        offset = (r.json as { nextOffset: number | null }).nextOffset;
      }
      return names.sort().join('');
    };
    const pageGrant = (pageId: string) => root + '/pages/' + pageId + '/grants/' + uid.guest;
    const databaseGrant = root + '/databases/' + db + '/grants/' + uid.guest;
    const put = async (path: string, level: string) =>
      assert.equal((await call('owner', 'PUT', path, { level })).status, 200);
    const pageOf = (name: string): string => {
      const row = rows.find((r) => r.values['Name'] === name);
      assert.ok(row);
      return row.pageId;
    };
    // `c` is hidden by its own grant and `a` by its folder; `h` is in the folder but opened again.
    const folder = String((await made(root + '/pages', { title: 'F' }))['id']);
    for (const name of ['a', 'h'])
      assert.equal(
        (await call('owner', 'PATCH', '/v1/pages/' + pageOf(name), { parentId: folder })).status,
        200,
      );
    await put(pageGrant(folder), 'none');
    await put(pageGrant(pageOf('c')), 'none');
    await put(pageGrant(pageOf('h')), 'read');
    const visible = (names: string) => names.replace(/[ac]/g, '');

    const cases = new Map(
      QUERY_CASES.map(({ config, matches }) => [JSON.stringify(config.filters ?? []), matches]),
    );

    await t.test('equals the rows of all pages for 12 filter combinations', async () => {
      assert.equal(cases.size, 12);
      let fewer = 0;
      for (const [json, matches] of cases) {
        const filters = JSON.parse(json) as DatabaseViewFilterDto[];
        const view = String(
          (await made(src + '/views', { name: randomUUID(), config: { filters } }))['id'],
        );
        for (const [who, expected] of [
          ['owner', matches],
          ['guest', visible(matches)],
        ] as const) {
          assert.equal(await collected(who, filters), expected, who + ' ' + json);
          for (const r of [await count(who, { filters }), await countView(who, view)])
            assert.deepEqual([r.status, r.json], [200, { count: expected.length }], who + json);
        }
        if (visible(matches) !== matches) fewer += 1;
        const inMemory = await memory.countRows?.(uid.owner, ws, kept.dataSourceId, { filters });
        assert.equal(inMemory, matches.length, json);
      }
      assert.ok(fewer >= 6, 'hidden rows must matter in many cases: ' + String(fewer));
    });

    await t.test('a hidden row is counted like a row that does not exist', async () => {
      const named = (value: string) => ({ filters: [{ prop: 'Name', op: 'eq', value }] });
      for (const name of ['a', 'c']) {
        const hidden = await count('guest', named(name));
        assert.deepEqual([hidden.status, hidden.text], [200, '{"count":0}']);
        assert.equal(hidden.text, (await count('guest', named('zz'))).text);
        assert.deepEqual((await count('owner', named(name))).json, { count: 1 });
      }
      assert.deepEqual((await count('guest', named('h'))).json, { count: 1 });
    });

    await t.test('has the errors of the row routes', async () => {
      const stale = String((await made(src + '/views', { name: 'Stale' }))['id']);
      await adminPool.query(
        'UPDATE views SET config = \'{"filters": [{"prop": "Gone", "op": "is_empty"}]}\' WHERE id = $1',
        [stale],
      );
      const viewRows = src + '/views/' + stale + '/rows';
      const invalid = await countView('guest', stale);
      assert.deepEqual([invalid.status, invalid.code], [400, 'invalid_query']);
      assert.equal(invalid.text, (await call('guest', 'GET', viewRows)).text);
      const unknown = await count('guest', { filters: [{ prop: 'Gone', op: 'is_empty' }] });
      assert.deepEqual([unknown.status, unknown.code], [400, 'invalid_body']);

      await put(databaseGrant, 'read');
      assert.deepEqual((await count('guest', {})).json, { count: rows.length - 2 });
      await put(databaseGrant, 'none');
      const listed = async () => (await call('guest', 'GET', src + '/rows')).text;
      for (const r of [await count('guest', {}), await countView('guest', stale)]) {
        assert.deepEqual([r.status, r.code], [404, 'data_source_not_found']);
        assert.equal(r.text, await listed());
      }
      await adminPool.query('DELETE FROM memberships WHERE workspace_id = $1 AND user_id = $2', [
        ws,
        uid.guest,
      ]);
      for (const r of [await count('guest', {}), await countView('guest', stale)]) {
        assert.deepEqual([r.status, r.code], [404, 'workspace_not_found']);
        assert.equal(r.text, await listed());
      }
    });
  });
});

test('bulk row changes over Postgres RLS', { timeout: 180_000 }, async (t) => {
  await withAccessServer(async ({ ws, uid, adminPool, call, duringLock }) => {
    const root = '/v1/workspaces/' + ws;
    const made = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
      const r = await call('owner', 'POST', path, body);
      assert.equal(r.status, 201, r.text);
      return r.json as Record<string, unknown>;
    };
    const props = [p('Name', 'title'), p('Points', 'number')];
    const { dataSourceId } = await made(dbP(ws), { title: 'Bulk', properties: props });
    const src = root + '/data-sources/' + String(dataSourceId);
    const add = async (count: number): Promise<RowDto[]> => {
      const items = Array.from({ length: count }, (_, i) => ({
        values: { Name: 'n' + String(i), Points: i },
      }));
      return rowsOf(await made(src + '/bulk-rows', { items }));
    };
    const update = (who: AccessUser, rows: readonly RowDto[], values: object) =>
      call(who, 'POST', src + '/bulk-rows/update', {
        items: rows.map((row) => ({ rowId: row.id, values })),
      });
    const remove = (who: AccessUser, rows: readonly RowDto[]) =>
      call(who, 'POST', src + '/bulk-rows/delete', { rowIds: rows.map((row) => row.id) });
    const state = async () =>
      (
        await adminPool.query(
          "SELECT 'row' AS kind, id, xmin::text FROM rows UNION ALL SELECT 'page', id, xmin::text FROM pages ORDER BY kind, id",
        )
      ).rows;
    const failed = (r: AccessReply, status: number, code: string, index?: number) => {
      const error = (r.json as { error: { index?: number } }).error;
      assert.deepEqual([r.status, r.code, error.index], [status, code, index], r.text);
    };
    const statuses = (replies: readonly AccessReply[]) => replies.map((r) => r.status);
    const pageGrant = (row: RowDto) => root + '/pages/' + row.pageId + '/grants/' + uid.guest;
    const grant = async (row: RowDto, level: string) =>
      assert.equal((await call('owner', 'PUT', pageGrant(row), { level })).status, 200);
    const missing: RowDto = { id: randomUUID(), pageId: randomUUID(), values: {} };

    await t.test('null removes a value, for one row and in bulk', async () => {
      const rows = await add(3);
      const cleared = await update('owner', rows, { Points: null });
      assert.equal(cleared.status, 200, cleared.text);
      assert.deepEqual(
        rowsOf(cleared.json).map((row) => row.values),
        rows.map((row) => ({ Name: row.values['Name'] })),
      );
      const [first] = rows;
      assert.ok(first);
      const path = src + '/rows/' + first.id;
      const set = await call('owner', 'PATCH', path, { values: { Points: 7 } });
      assert.equal(set.status, 200, set.text);
      const one = await call('owner', 'PATCH', path, { values: { Points: null } });
      assert.deepEqual((one.json as RowDto).values, { Name: first.values['Name'] });
      failed(await update('owner', rows, { Name: null }), 400, 'invalid_body', 0);
      assert.equal((await remove('owner', rows)).status, 204);
    });

    await t.test('updates 50 rows and their titles, then deletes them', async () => {
      const [kept] = await add(1);
      assert.ok(kept);
      const rows = (await add(50)).reverse();
      const items = rows.map((row, i) => ({
        rowId: row.id,
        values: i % 2 === 0 ? { Name: 'new ' + String(i) } : { Points: -i },
      }));
      const r = await call('guest', 'POST', src + '/bulk-rows/update', { items });
      assert.equal(r.status, 200, r.text);
      const expected = rows.map((row, i) => ({
        ...row,
        values: { ...row.values, ...items[i]?.values },
      }));
      assert.deepEqual(rowsOf(r.json), expected);
      const stored = await adminPool.query<{ id: string; name: string; title: string }>(
        "SELECT r.id, r.values ->> 'Name' AS name, p.title FROM rows r JOIN pages p ON p.id = r.page_id WHERE r.id = ANY($1::uuid[]) ORDER BY array_position($1::uuid[], r.id)",
        [rows.map((row) => row.id)],
      );
      assert.deepEqual(
        stored.rows,
        expected.map(({ id, values: { Name: name } }) => ({ id, name, title: name })),
      );
      const deleted = await remove('guest', rows);
      assert.deepEqual([deleted.status, deleted.text], [204, '']);
      const left = await adminPool.query('SELECT id FROM pages WHERE id = ANY($1::uuid[])', [
        [kept, ...rows].map((row) => row.pageId),
      ]);
      assert.deepEqual(left.rows, [{ id: kept.pageId }]);
      assert.deepEqual(rowsOf((await call('owner', 'GET', src + '/rows')).json), [kept]);
    });

    await t.test(
      'changes nothing when one row fails, and hides rows like missing ones',
      async () => {
        const [a, b, hidden, readOnly] = await add(4);
        assert.ok(a && b && hidden && readOnly);
        await grant(hidden, 'none');
        await grant(readOnly, 'read');
        const before = await state();
        const good = { Points: 7 };
        const late = [
          { rowId: a.id, values: good },
          { rowId: b.id, values: { Points: 'text' } },
        ];
        failed(
          await call('guest', 'POST', src + '/bulk-rows/update', { items: late }),
          400,
          'invalid_body',
          1,
        );
        for (const send of [
          (rows: RowDto[]) => update('guest', rows, good),
          (rows: RowDto[]) => update('guest', rows, { Gone: 1 }),
          (rows: RowDto[]) => remove('guest', rows),
        ]) {
          const [unseen, absent] = [await send([hidden, a, b]), await send([missing, a, b])];
          failed(unseen, 404, 'row_not_found', 0);
          assert.equal(unseen.text, absent.text);
        }
        for (const send of [
          await update('guest', [a, b, hidden], good),
          await remove('guest', [a, b, hidden]),
        ])
          failed(send, 404, 'row_not_found', 2);
        failed(await update('guest', [a, readOnly, hidden], good), 403, 'forbidden', 1);
        failed(await remove('guest', [a, readOnly, hidden]), 403, 'forbidden', 1);
        assert.deepEqual(await state(), before);
        assert.equal((await update('owner', [a, hidden, readOnly], good)).status, 200);
        assert.equal((await remove('owner', [a, b, hidden, readOnly])).status, 204);
      },
    );

    await t.test('deletes a row with child pages only after its children', async () => {
      const [a, parent, child] = await add(3);
      assert.ok(a && parent && child);
      const nested = await made(root + '/pages', { title: 'Nested', parentId: parent.pageId });
      const before = await state();
      failed(await remove('owner', [a, parent]), 409, 'page_has_children', 1);
      failed(await remove('owner', [child, parent]), 409, 'page_has_children', 1);
      assert.deepEqual(await state(), before);
      assert.equal(
        (await call('owner', 'DELETE', '/v1/pages/' + String(nested['id']))).status,
        204,
      );
      const move = { parentId: parent.pageId };
      assert.equal((await call('owner', 'PATCH', '/v1/pages/' + child.pageId, move)).status, 200);
      failed(await remove('owner', [a, parent, child]), 409, 'page_has_children', 1);
      assert.equal((await remove('owner', [child, parent, a])).status, 204);
    });

    await t.test('overlapping requests in opposite order all finish', async () => {
      const rows = await add(20);
      const reversed = [...rows].reverse();
      const middle = rows[10];
      assert.ok(middle);
      const waited = await duringLock(
        ['SELECT id FROM rows WHERE id = $1 FOR UPDATE', [middle.id]],
        () => [
          update('owner', rows, { Name: 'first' }),
          update('guest', reversed, { Name: 'second' }),
          call('guest', 'PATCH', src + '/rows/' + middle.id, { values: { Points: 1 } }),
        ],
        async () => undefined,
      );
      assert.deepEqual(statuses(waited), [200, 200, 200]);
      for (let round = 0; round < 15; round += 1) {
        const replies = await Promise.all([
          update('owner', rows, { Name: 'a' + String(round) }),
          update('guest', reversed, { Name: 'b' + String(round) }),
          call('owner', 'PATCH', src + '/rows/' + middle.id, { values: { Name: 'c' } }),
          update('guest', reversed.slice(5), { Points: round }),
        ]);
        assert.deepEqual(statuses(replies), [200, 200, 200, 200]);
      }
      const names = rowsOf((await call('owner', 'GET', src + '/rows')).json)
        .filter((row) => rows.some(({ id }) => id === row.id && id !== middle.id))
        .map((row) => row.values['Name']);
      assert.equal(new Set(names).size, 1, 'one request must win for all of its rows');

      const mixed = await Promise.all([
        remove('owner', rows),
        remove('guest', reversed),
        update('guest', reversed, { Points: 0 }),
      ]);
      assert.deepEqual(statuses(mixed.slice(0, 2)).sort(), [204, 404]);
      assert.ok([200, 404].includes(mixed[2]?.status ?? 0), mixed[2]?.text);
    });

    await t.test('an update and the deletion of one of its row pages both finish', async () => {
      const [low, high] = (await add(2)).sort((a, b) => (a.id < b.id ? -1 : 1));
      assert.ok(low && high);
      const replies = await duringLock(
        ['SELECT id FROM rows WHERE id = $1 FOR UPDATE', [high.id]],
        () => [
          update('owner', [high, low], { Name: 'late' }),
          // Starts when the update already holds the lower row and waits for the higher one.
          new Promise((resolve) => setTimeout(resolve, 500)).then(() =>
            call('owner', 'DELETE', '/v1/pages/' + low.pageId),
          ),
        ],
        async () => undefined,
      );
      assert.deepEqual(statuses(replies), [200, 204]);
    });

    await t.test('sees a revocation that is committed during the wait', async () => {
      const [a, b] = await add(2);
      assert.ok(a && b);
      const deny = (row: RowDto) => (holder: PoolClient) =>
        holder.query(
          "INSERT INTO grants (workspace_id, page_id, user_id, level) VALUES ($1, $2, $3, 'none')",
          [ws, row.pageId, uid.guest],
        );
      const [edit] = await duringLock(
        ['SELECT id FROM rows WHERE id = $1 FOR UPDATE', [a.id]],
        () => [update('guest', [a, b], { Points: 9 })],
        deny(b),
      );
      assert.ok(edit);
      failed(edit, 404, 'row_not_found', 1);
      const [removal] = await duringLock(
        ['SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [ws]],
        () => [remove('guest', [a, b])],
        deny(a),
      );
      assert.ok(removal);
      failed(removal, 404, 'row_not_found', 0);
    });

    await t.test('a non-member gets the answer of the rows endpoint', async () => {
      await adminPool.query('DELETE FROM memberships WHERE workspace_id = $1 AND user_id = $2', [
        ws,
        uid.guest,
      ]);
      const before = await state();
      const listed = await call('guest', 'GET', src + '/rows');
      const rows = rowsOf((await call('owner', 'GET', src + '/rows')).json);
      for (const r of [await update('guest', rows, { Points: 9 }), await remove('guest', rows)]) {
        failed(r, 404, 'workspace_not_found');
        assert.equal(r.text, listed.text);
      }
      assert.deepEqual(await state(), before);
    });
  });
});

test('row duplicate over Postgres RLS', { timeout: 120_000 }, async (t) => {
  await withAccessServer(async ({ ws, uid, adminPool, call, duringLock }) => {
    const root = '/v1/workspaces/' + ws;
    const made = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
      const r = await call('owner', 'POST', path, body);
      assert.equal(r.status, 201, r.text);
      return r.json as Record<string, unknown>;
    };
    const created = await made(dbP(ws), { title: 'Copy', properties: COPY_PROPS });
    const ds = String(created['dataSourceId']);
    const src = root + '/data-sources/' + ds;
    const add = async (values: unknown) => (await made(src + '/rows', { values })) as RowDto;
    const copyPath = (rowId: string) => src + '/rows/' + rowId + '/duplicate';
    const copy = (who: AccessUser, rowId: string, body?: unknown) =>
      call(who, 'POST', copyPath(rowId), body);
    const copied = (r: AccessReply | undefined): RowDto => {
      assert.equal(r?.status, 201, r?.text);
      return r?.json as RowDto;
    };
    const stored = async (rowId: string) =>
      (
        await adminPool.query(
          'SELECT r.id, r.page_id AS "pageId", r.values, p.title, p.kind, p.parent_id FROM rows r JOIN pages p ON p.id = r.page_id WHERE r.id = $1',
          [rowId],
        )
      ).rows[0];
    const state = async () =>
      (
        await adminPool.query(
          "SELECT 'row' AS kind, id, xmin::text FROM rows UNION ALL SELECT 'page', id, xmin::text FROM pages ORDER BY kind, id",
        )
      ).rows;
    const grantPath = (pageId: string) => root + '/pages/' + pageId + '/grants/' + uid.guest;
    const grant = async (pageId: string, level: string) =>
      assert.equal((await call('owner', 'PUT', grantPath(pageId), { level })).status, 200);
    /** Waits until one request of this database waits for a lock. */
    const oneWaits = async (): Promise<void> => {
      const waiting =
        "SELECT count(*)::int AS c FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
      for (let i = 0; i < 200; i += 1) {
        if ((await countSql(adminPool, waiting, [])) === 1) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.fail('the first request must wait for the lock');
    };

    await t.test('copies all types, but no content, child pages, or parent page', async () => {
      const original = await add(COPY_VALUES);
      const folder = String((await made(root + '/pages', { title: 'Folder' }))['id']);
      const move = await call('owner', 'PATCH', '/v1/pages/' + original.pageId, {
        parentId: folder,
      });
      assert.equal(move.status, 200, move.text);
      await made(root + '/pages', { title: 'Child', parentId: original.pageId });
      await made(root + '/pages/' + original.pageId + '/updates', { update: 'AAA=' });
      await grant(original.pageId, 'read');
      const before = await stored(original.id);

      for (const body of [undefined, {}]) {
        const row = copied(await copy('guest', original.id, body));
        assert.notEqual(row.id, original.id);
        assert.notEqual(row.pageId, original.pageId);
        assert.deepEqual(row.values, { ...COPY_VALUES, Name: 'Plan (copy)' });
        assert.deepEqual(await stored(row.id), {
          ...row,
          title: 'Plan (copy)',
          kind: 'database_row',
          parent_id: null,
        });
        for (const of of [
          'pages WHERE parent_id = $1',
          'doc_updates WHERE page_id = $1',
          'grants WHERE page_id = $1',
        ]) {
          assert.equal(await countSql(adminPool, CNT + of, [row.pageId]), 0, of);
          assert.equal(await countSql(adminPool, CNT + of, [original.pageId]), 1, of);
        }
      }
      assert.deepEqual(await stored(original.id), before);
    });

    await t.test('gives the titles of the in-memory store', async () => {
      for (const [label, title, expected] of COPY_TITLES) {
        const row = copied(await copy('owner', (await add({ Name: title })).id));
        const { values, title: pageTitle } = await stored(row.id);
        assert.deepEqual([values, pageTitle], [{ Name: expected }, expected], label);
      }
      const untitled = copied(await copy('owner', (await add({ Score: 1 })).id));
      assert.deepEqual([untitled.values, (await stored(untitled.id)).title], [{ Score: 1 }, '']);
    });

    await t.test('refuses stored values that are no longer valid', async () => {
      const row = await add({});
      for (const [prop, value] of COPY_INVALID) {
        await adminPool.query('UPDATE rows SET values = $2::jsonb WHERE id = $1', [
          row.id,
          JSON.stringify({ ...COPY_VALUES, [prop]: value }),
        ]);
        const before = await state();
        const r = await copy('owner', row.id);
        assert.deepEqual([r.status, r.code], [400, 'invalid_body'], prop);
        assert.deepEqual(await state(), before, prop);
      }
    });

    await t.test('a hidden row looks exactly like a missing one', async () => {
      const row = await add({ Name: 'secret' });
      await grant(row.pageId, 'none');
      const before = await state();
      for (const body of [undefined, { nonsense: true }]) {
        const hidden = await copy('guest', row.id, body);
        assert.deepEqual([hidden.status, hidden.code], [404, 'row_not_found']);
        assert.equal(hidden.text, (await copy('guest', randomUUID(), body)).text);
      }
      assert.deepEqual(await state(), before);
      copied(await copy('owner', row.id));

      // The level is read after the locks, so a revocation during the wait applies.
      const open = await add({ Name: 'open' });
      const [late] = await duringLock(
        ['SELECT id FROM data_sources WHERE id = $1 FOR UPDATE', [ds]],
        () => [copy('guest', open.id)],
        (holder) =>
          holder.query(
            "INSERT INTO grants (workspace_id, page_id, user_id, level) VALUES ($1, $2, $3, 'none')",
            [ws, open.pageId, uid.guest],
          ),
      );
      assert.deepEqual([late?.status, late?.code], [404, 'row_not_found']);
    });

    await t.test('a rename of a column at the same time never leaves the old name', async () => {
      const row = await add({ Name: 'r', Notes: 'kept' });
      const rename = (from: string, name: string) =>
        call('owner', 'PATCH', src + '/properties/' + from, { name });

      // The rename holds the columns and waits for the row, so the copy waits for the rename.
      const [first, after] = await duringLock(
        ['SELECT id FROM rows WHERE id = $1 FOR UPDATE', [row.id]],
        () => [rename('Notes', 'Memo'), oneWaits().then(() => copy('guest', row.id))],
        async () => undefined,
      );
      assert.equal(first?.status, 200, first?.text);
      const second = copied(after);
      assert.deepEqual(second.values, { Name: 'r (copy)', Memo: 'kept' });

      // The copy has read the columns and waits before it writes, so the rename waits for the copy.
      const [before, last] = await duringLock(
        ['LOCK TABLE rows IN SHARE MODE', []],
        () => [copy('guest', row.id), oneWaits().then(() => rename('Memo', 'Text'))],
        async () => undefined,
      );
      assert.equal(last?.status, 200, last?.text);
      const third = copied(before);
      assert.deepEqual(third.values, { Name: 'r (copy)', Memo: 'kept' });
      for (const { id } of [second, third])
        assert.deepEqual((await stored(id)).values, { Name: 'r (copy)', Text: 'kept' });
      assert.equal((await rename('Text', 'Notes')).status, 200);
    });

    await t.test('writes no page when the row cannot be written', async () => {
      const row = await add(COPY_VALUES);
      const before = await state();
      await adminPool.query(
        "CREATE FUNCTION fail_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$",
      );
      await adminPool.query(
        'CREATE TRIGGER fail_row BEFORE INSERT ON rows FOR EACH ROW EXECUTE FUNCTION fail_row()',
      );
      const failed = await copy('owner', row.id);
      assert.deepEqual([failed.status, failed.code], [500, 'internal_error']);
      assert.ok(!failed.text.includes('injected'));
      await adminPool.query('DROP TRIGGER fail_row ON rows');
      assert.deepEqual(await state(), before);
      copied(await copy('owner', row.id));
    });

    await t.test('a non-member gets the answer of the rows endpoint', async () => {
      const row = await add({ Name: 'x' });
      await adminPool.query('DELETE FROM memberships WHERE workspace_id = $1 AND user_id = $2', [
        ws,
        uid.guest,
      ]);
      const before = await state();
      const r = await copy('guest', row.id);
      assert.deepEqual([r.status, r.code], [404, 'workspace_not_found']);
      assert.equal(r.text, (await call('guest', 'GET', src + '/rows')).text);
      assert.deepEqual(await state(), before);
    });
  });
});

test('row times over Postgres RLS', { timeout: 120_000 }, async (t) => {
  await withAccessServer(async ({ ws, uid, adminPool, appPool, call }) => {
    // A day that is not read as UTC would move every border. `appPool` connects like the server.
    for (const pool of [adminPool, appPool])
      assert.deepEqual((await pool.query('SHOW timezone')).rows, [{ TimeZone: 'Asia/Jakarta' }]);
    const ok = async (method: string, path: string, body?: unknown) => {
      const r = await call('owner', method, path, body);
      assert.ok(r.status < 300, `${method} ${path} ${r.text}`);
      return r.json;
    };
    const made = await ok('POST', dbP(ws), { title: 'Times', properties: TIME_PROPS });
    const src =
      '/v1/workspaces/' + ws + '/data-sources/' + (made as { dataSourceId: string }).dataSourceId;
    const add = async (values: object) => (await ok('POST', src + '/rows', { values })) as RowDto;
    const get = async (row: RowDto) => (await ok('GET', src + '/rows/' + row.id)) as RowDto;
    const stored = async (id: string) =>
      (await adminPool.query('SELECT values, created_at, updated_at FROM rows WHERE id = $1', [id]))
        .rows[0] as { values: object; created_at: Date; updated_at: Date };
    const setTimes = (id: string, created: string, edited: string) =>
      adminPool.query('UPDATE rows SET created_at = $2, updated_at = $3 WHERE id = $1', [
        id,
        created,
        edited,
      ]);
    const rows = new Map<string, RowDto>();
    for (const { Name, Created, Edited } of TIME_ROWS) {
      const row = await add({ Name });
      // Postgres stores microseconds. The last one of a day still belongs to it, and is not shown.
      const micros = (time: string) => (Name === 'b' ? time.replace('.999Z', '.999999Z') : time);
      await setTimes(row.id, micros(Created), micros(Edited));
      rows.set(Name, { ...row, values: { Name, Created, Edited } });
    }
    const namesOf = (list: RowDto[]) => list.map((row) => String(row.values['Name']));
    const view = async (name: string, config: object) => {
      const saved = await ok('POST', src + '/views', { name, config });
      return `${src}/views/${(saved as { id: string }).id}/rows`;
    };

    await t.test('every endpoint answers the times and none stores them', async () => {
      const expected = [...rows.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
      const all = await view('all', {});
      assert.deepEqual(rowsOf(await ok('GET', src + '/rows')), expected);
      assert.deepEqual(rowsOf(await ok('GET', all)), expected);
      assert.deepEqual(rowsOf(await ok('POST', src + '/rows/query', {})), expected);
      for (const row of expected) {
        assert.deepEqual(await get(row), row);
        assert.deepEqual((await stored(row.id)).values, { Name: row.values['Name'] });
      }
    });

    await t.test('filters whole days in UTC at their borders', async () => {
      for (const { prop, op, value, matches } of TIME_FILTERS) {
        const label = [prop, op, value].join(' ');
        const filters = [{ prop, op, value }];
        const path = await view(label, { filters });
        const params = new URLSearchParams({ filterProp: prop, op, value }).toString();
        for (const json of [
          await ok('GET', src + '/rows?' + params),
          await ok('POST', src + '/rows/query', { filters }),
          await ok('GET', path),
        ])
          assert.equal(namesOf(rowsOf(json)).sort().join(''), matches, label);
        for (const json of [
          await ok('POST', src + '/rows/count', { filters }),
          await ok('GET', path + '/count'),
        ])
          assert.deepEqual(json, { count: matches.length }, label);
      }
      for (const filter of TIME_BAD_FILTERS) {
        const r = await call('owner', 'POST', src + '/rows/query', { filters: [filter] });
        assert.deepEqual([r.status, r.code], [400, 'invalid_body'], JSON.stringify(filter));
      }
    });

    await t.test('sorts with paging, and breaks ties by the row ID', async () => {
      const id = (name: string) => rows.get(name)?.id ?? '';
      for (const { prop, order, groups } of TIME_SORTS) {
        const expected = groups.flatMap((g) => [...g].sort((a, b) => (id(a) < id(b) ? -1 : 1)));
        const path = await view(prop + order, { sorts: [{ prop, order }] });
        for (const start of [path + '?', `${src}/rows?sortProp=${prop}&order=${order}&`]) {
          const read: string[] = [];
          for (const offset of [0, 2, 4])
            read.push(...namesOf(rowsOf(await ok('GET', `${start}limit=2&offset=${offset}`))));
          assert.deepEqual(read, expected, start);
        }
      }
    });

    await t.test('an edit changes only the edit time, a copy gets its own', async () => {
      const old = '2020-01-01T00:00:00.000Z';
      const row = await add({ Name: 'edit', Kind: 'x' });
      assert.equal(row.values['Created'], row.values['Edited']);
      const reset = () => setTimes(row.id, old, old);
      const edited = async (label: string) => {
        const { created_at: created, updated_at: updated } = await stored(row.id);
        const { values } = await get(row);
        const shown = [created.toISOString(), updated.toISOString()];
        assert.deepEqual([values['Created'], values['Edited']], shown, label);
        assert.equal(values['Created'], old, label);
        await reset();
        return Date.now() - updated.getTime() < 60_000;
      };
      await reset();
      const item = { rowId: row.id, values: { Name: 'edit' } };
      for (const [method, path, body, changes] of [
        ['PATCH', src + '/rows/' + row.id, { values: { Name: 'edit' } }, true],
        ['POST', src + '/bulk-rows/update', { items: [item] }, true],
        ['PATCH', '/v1/pages/' + row.pageId, { title: 'renamed' }, true],
        ['PATCH', src + '/properties/Kind', { name: 'Type' }, true],
        ['POST', src + '/properties', { name: 'Other', type: 'last_edited_time' }, false],
        ['PATCH', src + '/properties/Other', { name: 'Again' }, false],
        ['DELETE', src + '/properties/Again', undefined, false],
        ['PATCH', '/v1/pages/' + row.pageId, { icon: '\u{1F600}' }, false],
        [
          'POST',
          `/v1/workspaces/${ws}/pages/${row.pageId}/updates`,
          { update: Buffer.from([0, 0]).toString('base64') },
          false,
        ],
      ] as const) {
        const label = [method, path, JSON.stringify(body)].join(' ');
        await ok(method, path, body);
        assert.equal(await edited(label), changes, label);
      }
      const copy = (await ok('POST', `${src}/rows/${row.id}/duplicate`)) as RowDto;
      assert.ok(String(copy.values['Created']) > '2026');
      assert.equal(copy.values['Created'], copy.values['Edited']);
      assert.deepEqual((await stored(copy.id)).values, { Name: 'renamed (copy)', Type: 'x' });
      assert.equal((await get(row)).values['Edited'], old);
    });

    await t.test('refuses a time in every write and hides hidden rows', async () => {
      const row = await add({ Name: 'kept' });
      const before = await stored(row.id);
      const total = await countSql(adminPool, CNT + 'pages WHERE workspace_id = $1', [ws]);
      for (const value of ['2026-03-01T00:00:00.000Z', null]) {
        const values = { Edited: value };
        for (const [method, path, body] of [
          ['POST', '/rows', { values }],
          ['POST', '/bulk-rows', { items: [{ values: {} }, { values }] }],
          ['PATCH', '/rows/' + row.id, { values }],
          ['POST', '/bulk-rows/update', { items: [{ rowId: row.id, values }] }],
        ] as const) {
          const r = await call('owner', method, src + path, body);
          assert.deepEqual([r.status, r.code], [400, 'invalid_body'], path);
          assert.match(r.text, /Read-only column: Edited/);
        }
      }
      assert.deepEqual(await stored(row.id), before);
      assert.equal(await countSql(adminPool, CNT + 'pages WHERE workspace_id = $1', [ws]), total);

      await adminPool.query(
        "INSERT INTO grants (workspace_id, page_id, user_id, level) VALUES ($1, $2, $3, 'none')",
        [ws, rows.get('a')?.pageId, uid.guest],
      );
      const filters = [{ prop: 'Created', op: 'eq', value: '2026-03-01' }];
      const found = await call('guest', 'POST', src + '/rows/query', { filters });
      assert.deepEqual(namesOf(rowsOf(found.json)).sort(), ['b', 'e']);
      const count = await call('guest', 'POST', src + '/rows/count', { filters });
      assert.deepEqual(count.json, { count: 2 });
      const sorts = [{ prop: 'Edited', order: 'desc' }];
      const path = await view('guest', { filters, sorts });
      const list = '/rows?filterProp=Created&op=eq&value=2026-03-01&sortProp=Edited&order=desc';
      for (const url of [path, src + list]) {
        const visible = await call('guest', 'GET', url);
        assert.deepEqual(rowsOf(visible.json), [rows.get('b'), rows.get('e')], url);
      }
      const shown = await call('guest', 'GET', src + '/rows/' + rows.get('b')?.id);
      assert.deepEqual(shown.json, rows.get('b'));
      const hidden = await call('guest', 'GET', src + '/rows/' + rows.get('a')?.id);
      assert.deepEqual([hidden.status, hidden.code], [404, 'row_not_found']);
    });
  }, 'Asia/Jakarta');
});

test('text and option filters over Postgres RLS', { timeout: 120_000 }, async () => {
  await withAccessServer(async ({ ws, adminPool, call }) => {
    const made = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
      const r = await call('owner', 'POST', path, body);
      assert.equal(r.status, 201, r.text);
      return r.json as Record<string, unknown>;
    };
    for (const { type, rows, filters: cases } of FILTER_CASES) {
      const properties =
        type === 'title'
          ? [p('V', 'title'), p('Key', 'text')]
          : [p('Name', 'title'), p('Key', 'text'), p('V', type)];
      const { dataSourceId } = await made(dbP(ws), { title: type, properties });
      const src = '/v1/workspaces/' + ws + '/data-sources/' + String(dataSourceId);
      const items = rows.map(({ key, value, raw }) => ({
        values: { Key: key, ...(value === undefined || raw === true ? {} : { V: value }) },
      }));
      const added = rowsOf(await made(src + '/bulk-rows', { items }));
      for (const [i, { key, value, raw }] of rows.entries()) {
        if (raw !== true) continue;
        const stored = await adminPool.query(
          'UPDATE rows SET values = $2::jsonb WHERE id = $1 RETURNING values',
          [added[i]?.id, JSON.stringify({ Key: key, V: value })],
        );
        assert.deepEqual(stored.rows, [{ values: { Key: key, V: value } }]);
      }
      for (const [i, { op, value, matches }] of cases.entries()) {
        const label = [type, op, value].join(' ');
        const filters = [{ prop: 'V', op, value }];
        const view = await made(src + '/views', { name: 'v' + String(i), config: { filters } });
        assert.deepEqual(view['config'], { filters, sorts: [], ...TABLE }, label);
        const viewPath = src + '/views/' + String(view['id']) + '/rows';
        const params = new URLSearchParams({ filterProp: 'V', op, value }).toString();
        for (const r of [
          await call('owner', 'GET', src + '/rows?' + params),
          await call('owner', 'POST', src + '/rows/query', { filters }),
          await call('owner', 'GET', viewPath),
        ]) {
          assert.equal(r.status, 200, label + r.text);
          const found = rowsOf(r.json).map((row) => String(row.values['Key']));
          assert.deepEqual(found.sort(), [...matches].sort(), label);
        }
        for (const r of [
          await call('owner', 'POST', src + '/rows/count', { filters }),
          await call('owner', 'GET', viewPath + '/count'),
        ])
          assert.deepEqual([r.status, r.json], [200, { count: matches.length }], label);
      }
    }
  });
});

test('view layouts over Postgres RLS', { timeout: 120_000 }, async (t) => {
  await withAccessServer(async ({ ws, uid, adminPool, call, duringLock }) => {
    const ok = async (method: string, path: string, body?: unknown, status = 200) => {
      const r = await call('owner', method, path, body);
      assert.equal(r.status, status, r.text);
      return r.json;
    };
    const get = (path: string) => ok('GET', path);
    const remove = (path: string) => ok('DELETE', path, undefined, 204);
    const made = async (path: string, body: unknown) =>
      (await ok('POST', path, body, 201)) as Record<string, unknown>;
    const created = await made(dbP(ws), { title: 'Layouts', properties: LAYOUT_PROPS });
    const src = '/v1/workspaces/' + ws + '/data-sources/' + String(created['dataSourceId']);
    const views = src + '/views';
    const configOf = (view: unknown) => (view as { config: Record<string, unknown> }).config;
    const create = async (name: string, config?: unknown) => {
      const view = await made(views, { name, config });
      return { path: views + '/' + String(view['id']), id: String(view['id']), view };
    };
    const layoutOf = async (path: string) => configOf(await get(path))['layout'];
    const put = async (path: string, body: unknown) => configOf(await ok('PUT', path, body));
    const stored = async (id: string) =>
      (await adminPool.query('SELECT config FROM views WHERE id = $1', [id])).rows[0]?.config;
    const store = (id: string, layout: string) =>
      adminPool.query(
        "UPDATE views SET config = jsonb_set(config, '{layout}', $2::jsonb) WHERE id = $1",
        [id, layout],
      );
    const column = (name: string) => src + '/properties/' + name;
    const rename = (from: string, name: string) => ok('PATCH', column(from), { name });
    const refused = async (method: string, path: string, body?: unknown) => {
      const r = await call('owner', method, path, body);
      return [r.status, r.code];
    };
    const plain = await create('Plain');
    const board = await create('Board', { layout: FULL_BOARD });

    await t.test('creates views with every valid layout and no other', async () => {
      assert.deepEqual(configOf(plain.view), { filters: [], sorts: [], ...TABLE });
      assert.deepEqual(await stored(plain.id), { filters: [], sorts: [] });
      for (const [i, layout] of VALID_LAYOUTS.entries()) {
        const view = await create('valid ' + String(i), { layout });
        assert.deepEqual(configOf(view.view), { filters: [], sorts: [], layout });
        assert.deepEqual(await get(view.path), view.view);
        await remove(view.path);
      }
      const before = await get(views);
      for (const [layout] of INVALID_LAYOUTS) {
        const body = { name: 'Bad', config: { layout } };
        const label = JSON.stringify(layout);
        assert.deepEqual(await refused('POST', views, body), [400, 'invalid_body'], label);
        assert.deepEqual(await refused('PUT', board.path, body), [400, 'invalid_body'], label);
      }
      assert.deepEqual(await get(views), before);
    });

    await t.test('keeps the layout in an update without one, and in a duplicate', async () => {
      const filters = [{ prop: 'Notes', op: 'eq', value: 'x' }];
      assert.deepEqual((await put(board.path, { name: 'Named' }))['layout'], FULL_BOARD);
      const config = { filters, sorts: [], layout: FULL_BOARD };
      assert.deepEqual(await put(board.path, { name: 'Board', config: { filters } }), config);
      const copy = await made(board.path + '/duplicate', { name: 'Copy' });
      assert.deepEqual([configOf(copy), await stored(String(copy['id']))], [config, config]);
      assert.deepEqual(await put(board.path, { name: 'Board', config: {} }), {
        ...config,
        filters: [],
      });
      const copyPath = views + '/' + String(copy['id']);
      const list = { layout: { type: 'list' } };
      assert.deepEqual((await put(copyPath, { name: 'Copy', config: list }))['layout'], {
        type: 'list',
      });
      assert.deepEqual(await layoutOf(board.path), FULL_BOARD);
      await remove(copyPath);
    });

    await t.test('returns the same rows for every layout', async () => {
      for (const Stage of ['a', 'b'])
        await made(src + '/rows', { values: { T: Stage, Stage, Notes: 'n' } });
      const expected = await get(plain.path + '/rows');
      assert.equal(rowsOf(expected).length, 2);
      assert.deepEqual(await get(board.path + '/rows'), expected);
      assert.deepEqual(await get(board.path + '/rows/count'), { count: 2 });
    });

    await t.test('leaves invalid stored parts out of every answer', async () => {
      const view = await create('Stored');
      for (const [layout, answer] of INVALID_LAYOUTS) {
        const label = JSON.stringify(layout);
        await store(view.id, label);
        assert.deepEqual(await layoutOf(view.path), answer, label);
        const { views: all } = (await get(views)) as { views: Array<{ id: string }> };
        assert.deepEqual(configOf(all.find((v) => v.id === view.id))['layout'], answer, label);
        assert.deepEqual((await put(view.path, { name: 'Stored' }))['layout'], answer, label);
        const copy = await made(view.path + '/duplicate', { name: 'Stored copy' });
        assert.deepEqual(configOf(copy)['layout'], answer, label);
        assert.deepEqual((await stored(String(copy['id']))).layout, layout, label);
        await remove(views + '/' + copy['id']);
        assert.equal(rowsOf(await get(view.path + '/rows')).length, 2, label);
        await rename('Notes', 'Memo');
        await rename('Memo', 'Notes');
        assert.deepEqual(await layoutOf(view.path), answer, label);
      }
      // A deletion must also cope with parts of the wrong type.
      for (const [i, layout] of [
        '{"type":"table","hidden":"Extra","widths":["Extra"]}',
        '{"type":"table","hidden":["Extra",7],"widths":"Extra"}',
        '["Extra"]',
      ].entries()) {
        await made(src + '/properties', { name: 'Extra', type: 'text' });
        await store(view.id, layout);
        const label = String(i);
        await remove(column('Extra'));
        assert.equal(((await layoutOf(view.path)) as { type: string }).type, 'table', label);
      }
      await remove(view.path);
    });

    await t.test('a rename changes groupBy, hidden and widths, or nothing', async () => {
      await adminPool.query(
        "CREATE FUNCTION fail_view() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$",
      );
      await adminPool.query(
        'CREATE TRIGGER fail_view BEFORE UPDATE ON views FOR EACH ROW EXECUTE FUNCTION fail_view()',
      );
      const before = await get(src + '/properties');
      const failed = await refused('PATCH', column('Stage'), { name: 'Phase' });
      assert.deepEqual(failed, [500, 'internal_error']);
      await adminPool.query('DROP TRIGGER fail_view ON views');
      assert.deepEqual(await get(src + '/properties'), before);
      assert.deepEqual(await layoutOf(board.path), FULL_BOARD);

      // A board that is saved during the rename waits and then may not use the old name.
      const late = { name: 'Late', config: { layout: { type: 'board', groupBy: 'Stage' } } };
      const [saved] = await duringLock(
        ['SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [ws]],
        () => [call('owner', 'POST', views, late)],
        async (holder) => {
          await holder.query("UPDATE properties SET name = 'Phase' WHERE name = 'Stage'");
        },
      );
      assert.deepEqual([saved?.status, saved?.code], [400, 'invalid_body']);
      await adminPool.query("UPDATE properties SET name = 'Stage' WHERE name = 'Phase'");

      await rename('Stage', 'Phase');
      assert.deepEqual(await layoutOf(board.path), RENAMED_BOARD);
      assert.deepEqual((await stored(board.id)).layout, RENAMED_BOARD);
      assert.deepEqual(await stored(plain.id), { filters: [], sorts: [] });
    });

    await t.test('a deletion is refused for a board and silent for other columns', async () => {
      assert.deepEqual(await refused('DELETE', column('Phase')), [409, 'property_in_use']);
      await remove(column('Notes'));
      const widths = { T: 1000, Phase: 60 };
      const left = { ...RENAMED_BOARD, hidden: ['Phase'], widths };
      assert.deepEqual((await stored(board.id)).layout, left);
      assert.deepEqual(await layoutOf(board.path), left);

      const layout = { type: 'table', hidden: ['Phase'], widths };
      await put(board.path, { name: 'Board', config: { layout } });
      await remove(column('Phase'));
      const last = { type: 'table', hidden: [], widths: { T: 1000 } };
      assert.deepEqual((await stored(board.id)).layout, last);
    });

    await t.test('needs edit on the database, like every change of a view', async () => {
      const grant = dbP(ws) + '/' + String(created['id']) + '/grants/' + uid.guest;
      const body = { name: 'Guest', config: { layout: { type: 'list' } } };
      for (const [level, read, write] of [
        ['read', 200, 403],
        ['none', 404, 404],
      ] as const) {
        await ok('PUT', grant, { level });
        assert.equal((await call('guest', 'GET', board.path)).status, read);
        assert.equal((await call('guest', 'PUT', board.path, body)).status, write);
      }
    });
  });
});

test('relations over Postgres RLS', { timeout: 180_000 }, async (t) => {
  await withAccessServer(async ({ ws, uid, adminPool, appPool, call, duringLock }) => {
    const ok = async (who: AccessUser, method: string, path: string, body?: unknown) => {
      const r = await call(who, method, path, body);
      assert.ok(r.status < 300, `${method} ${path} ${r.text}`);
      return r.json;
    };
    const refused = async (who: AccessUser, method: string, path: string, body?: unknown) => {
      const r = await call(who, method, path, body);
      return [r.status, r.code];
    };
    const database = async (workspace: string, title: string) => {
      const body = { title, properties: [p('Name', 'title'), p('Kind', 'select')] };
      const made = (await ok('owner', 'POST', dbP(workspace), body)) as Record<string, string>;
      const ds = String(made['dataSourceId']);
      const src = `/v1/workspaces/${workspace}/data-sources/${ds}`;
      return { id: String(made['id']), ds, src, grants: `${dbP(workspace)}/${made['id']}/grants/` };
    };
    type Source = Awaited<ReturnType<typeof database>>;
    const relate = (from: Source, name: string, dataSourceId: string, limit?: string) =>
      ok('owner', 'POST', from.src + '/properties', {
        name,
        type: 'relation',
        config: { dataSourceId, ...(limit === undefined ? {} : { limit }) },
      });
    const add = async (to: Source, values: object) =>
      (await ok('owner', 'POST', to.src + '/rows', { values })) as RowDto;
    const pathOf = (from: Source, row: RowDto) => `${from.src}/rows/${row.id}`;
    const get = async (from: Source, row: RowDto, who: AccessUser = 'owner') =>
      (await ok(who, 'GET', pathOf(from, row))) as RowDto;
    const patch = async (from: Source, row: RowDto, values: object, who: AccessUser = 'owner') =>
      (await ok(who, 'PATCH', pathOf(from, row), { values })) as RowDto;
    const value = (rows: readonly RowDto[], hiddenCount = 0) => ({
      items: rows.map((row) => ({ rowId: row.id, title: row.values['Name'] ?? '' })),
      hiddenCount,
    });
    const idsOf = (rows: readonly RowDto[]) => rows.map((row) => row.id);
    const stored = async (row: RowDto) =>
      (
        await adminPool.query(
          'SELECT target_row_id AS id, position FROM relations WHERE source_row_id = $1 ORDER BY property_id, position',
          [row.id],
        )
      ).rows.map(({ id, position }) => [id, position]);
    const pageGrant = (pageId: unknown) =>
      `/v1/workspaces/${ws}/pages/${String(pageId)}/grants/${uid.guest}`;

    const projects = await database(ws, 'Projects');
    const tasks = await database(ws, 'Tasks');
    await relate(projects, 'Tasks', tasks.ds);
    const [x, y, z] = [
      await add(tasks, { Name: 'x' }),
      await add(tasks, { Name: 'y' }),
      await add(tasks, { Name: 'z' }),
    ];
    const task = new Map([x, y, z].map((row) => [String(row.values['Name']), row]));

    await t.test('links two databases and answers alike everywhere', async () => {
      const rows: RowDto[] = [];
      for (const { name, tasks: names } of RELATION_ROWS) {
        const targets = names.flatMap((n) => task.get(n) ?? []);
        const row = await add(projects, { Name: name, Tasks: idsOf(targets) });
        assert.deepEqual(row.values, { Name: name, Tasks: value(targets) });
        assert.deepEqual(await get(projects, row), row);
        rows.push(row);
      }
      const names = (json: unknown) => rowsOf(json).map((row) => String(row.values['Name']));
      for (const { op, matches, ...rest } of RELATION_FILTERS) {
        const id = 'task' in rest ? (task.get(rest.task)?.id ?? '') : '';
        const filters = [{ prop: 'Tasks', op, value: id }];
        const body = { name: `${op} ${id}`, config: { filters } };
        const view = (await ok('owner', 'POST', projects.src + '/views', body)) as { id: string };
        const viewRows = `${projects.src}/views/${view.id}/rows`;
        const params = new URLSearchParams({ filterProp: 'Tasks', op, value: id }).toString();
        for (const json of [
          await ok('owner', 'GET', `${projects.src}/rows?${params}`),
          await ok('owner', 'POST', projects.src + '/rows/query', { filters }),
          await ok('owner', 'GET', viewRows),
        ]) {
          assert.equal(names(json).sort().join(''), matches, op);
          for (const row of rowsOf(json))
            assert.deepEqual(
              row,
              rows.find((r) => r.id === row.id),
            );
        }
        assert.deepEqual(await ok('owner', 'GET', viewRows + '/count'), { count: matches.length });
        await ok('owner', 'DELETE', `${projects.src}/views/${view.id}`);
      }
      for (const filter of RELATION_BAD_FILTERS) {
        const query = new URLSearchParams({ filterProp: filter.prop, ...filter }).toString();
        const bad = await refused('owner', 'GET', `${projects.src}/rows?${query}`);
        assert.deepEqual(bad, [400, 'invalid_query'], query);
      }
      const sort = projects.src + '/rows?sortProp=Tasks';
      assert.deepEqual(await refused('owner', 'GET', sort), [400, 'invalid_query']);
      for (const row of rows) await ok('owner', 'DELETE', pathOf(projects, row));
    });

    await t.test('refuses other values and targets and writes nothing', async () => {
      const row = await add(projects, { Name: 'a', Tasks: [x.id] });
      for (const Tasks of badLinks(y.id, row.id)) {
        const values = { Name: 'new', Tasks };
        const label = JSON.stringify(Tasks);
        for (const [method, path, body] of [
          ['POST', '/rows', { values }],
          ['POST', '/bulk-rows', { items: [{ values: {} }, { values }] }],
          ['PATCH', '/rows/' + row.id, { values }],
          ['POST', '/bulk-rows/update', { items: [{ rowId: row.id, values }] }],
        ] as const) {
          const r = await refused('owner', method, projects.src + path, body);
          assert.deepEqual(r, [400, 'invalid_body'], `${path} ${label}`);
        }
      }
      const listed = rowsOf(await ok('owner', 'GET', projects.src + '/rows'));
      assert.deepEqual(listed, [row]);

      // A failure after the links were written must take them back.
      await adminPool.query(
        "CREATE FUNCTION fail_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$",
      );
      await adminPool.query(
        'CREATE TRIGGER fail_row BEFORE UPDATE ON rows FOR EACH ROW EXECUTE FUNCTION fail_row()',
      );
      const failed = await refused('owner', 'PATCH', pathOf(projects, row), {
        values: { Tasks: [y.id] },
      });
      assert.deepEqual(failed, [500, 'internal_error']);
      await adminPool.query('DROP TRIGGER fail_row ON rows');
      assert.deepEqual(await get(projects, row), row);
      await ok('owner', 'DELETE', pathOf(projects, row));
    });

    await t.test('links a database to itself, also a row to itself', async () => {
      await relate(tasks, 'Next', tasks.ds, 'one');
      assert.deepEqual((await patch(tasks, x, { Next: [y.id] })).values['Next'], value([y]));
      assert.deepEqual((await patch(tasks, y, { Next: [y.id] })).values['Next'], value([y]));
      const two = { values: { Next: [x.id, y.id] } };
      const refusal = await refused('owner', 'PATCH', pathOf(tasks, x), two);
      assert.deepEqual(refusal, [400, 'invalid_body']);
      assert.deepEqual((await patch(tasks, y, { Next: null })).values['Next'], value([]));
    });

    await t.test('hides targets by page, trash, and database, and keeps their links', async () => {
      const row = await add(projects, { Name: 'p', Tasks: idsOf([x, y, z]) });
      const folder = (await ok('owner', 'POST', `/v1/workspaces/${ws}/pages`, {
        title: 'Folder',
      })) as { id: string };
      await ok('owner', 'PATCH', '/v1/pages/' + z.pageId, { parentId: folder.id });
      await ok('owner', 'PUT', pageGrant(x.pageId), { level: 'none' });
      const shown = async (who: AccessUser) => (await get(projects, row, who)).values['Tasks'];
      assert.deepEqual(await shown('guest'), value([y, z], 1));
      await ok('owner', 'PUT', pageGrant(folder.id), { level: 'none' });
      assert.deepEqual(await shown('guest'), value([y], 2));
      assert.deepEqual(await shown('owner'), value([x, y, z]));

      const filtered = async (op: string, id = '') =>
        ok('guest', 'POST', projects.src + '/rows/count', {
          filters: [{ prop: 'Tasks', op, value: id }],
        });
      assert.deepEqual(await filtered('contains', x.id), { count: 0 });
      assert.deepEqual(await filtered('contains', y.id), { count: 1 });
      assert.deepEqual(await filtered('is_empty'), { count: 0 });

      // A hidden row is refused exactly like one that does not exist.
      const replies = [];
      for (const id of [x.id, randomUUID()])
        replies.push(
          await call('guest', 'PATCH', pathOf(projects, row), { values: { Tasks: [id] } }),
        );
      assert.deepEqual(replies[0], replies[1]);
      assert.equal(replies[0]?.status, 400);

      const w = await add(tasks, { Name: 'w' });
      const changed = await patch(projects, row, { Tasks: [w.id, y.id] }, 'guest');
      assert.deepEqual(changed.values['Tasks'], value([w, y], 2));
      assert.deepEqual(await stored(row), [
        [x.id, 0],
        [w.id, 1],
        [z.id, 2],
        [y.id, 3],
      ]);
      const cleared = await patch(projects, row, { Tasks: null }, 'guest');
      assert.deepEqual(cleared.values['Tasks'], value([], 2));
      assert.deepEqual(await shown('owner'), value([x, z]));
      const copy = (await ok('guest', 'POST', pathOf(projects, row) + '/duplicate')) as RowDto;
      assert.deepEqual(copy.values['Tasks'], value([], 2));
      assert.deepEqual(await stored(copy), await stored(row));

      await relate(projects, 'Main', tasks.ds, 'one');
      await patch(projects, row, { Main: [x.id] });
      const main = { values: { Main: [y.id] } };
      const full = await refused('guest', 'PATCH', pathOf(projects, row), main);
      assert.deepEqual(full, [400, 'invalid_body']);

      await ok('owner', 'POST', `/v1/pages/${folder.id}/trash`);
      assert.deepEqual(await shown('owner'), value([x], 1));
      await ok('owner', 'POST', `/v1/pages/${folder.id}/restore`);
      assert.deepEqual(await shown('owner'), value([x, z]));

      await patch(projects, row, { Tasks: idsOf([y]) });
      await ok('owner', 'PUT', tasks.grants + uid.guest, { level: 'none' });
      // A grant on the page does not open a row of a closed database.
      await ok('owner', 'PUT', pageGrant(y.pageId), { level: 'manage' });
      assert.deepEqual(await shown('guest'), value([], 1));
      assert.deepEqual(await filtered('contains', y.id), { count: 0 });
      const more = { name: 'More', type: 'relation', config: { dataSourceId: tasks.ds } };
      const missing = [404, 'data_source_not_found'];
      const properties = projects.src + '/properties';
      assert.deepEqual(await refused('guest', 'POST', properties, more), missing);
      await ok('owner', 'DELETE', tasks.grants + uid.guest);
      for (const pageId of [x.pageId, y.pageId, folder.id])
        await ok('owner', 'DELETE', pageGrant(pageId));
      for (const gone of [row, copy]) await ok('owner', 'DELETE', pathOf(projects, gone));
      await ok('owner', 'DELETE', projects.src + '/properties/Main');
    });

    await t.test('never links to another workspace', async () => {
      const other = randomUUID();
      await adminPool.query(WS_SQL, [other, 'Other', 'other-' + other.slice(0, 8)]);
      await adminPool.query(MEM_SQL, [other, uid.owner]);
      const foreign = await database(other, 'Foreign');
      const secret = await add(foreign, { Name: 'secret' });
      const body = { name: 'Out', type: 'relation', config: { dataSourceId: foreign.ds } };
      const out = await refused('owner', 'POST', projects.src + '/properties', body);
      assert.deepEqual(out, [404, 'data_source_not_found']);
      const create = { title: 'D', properties: [p('Name', 'title'), body] };
      const made = await refused('owner', 'POST', dbP(ws), create);
      assert.deepEqual(made, [404, 'data_source_not_found']);
      const values = { Tasks: [secret.id] };
      const link = await refused('owner', 'POST', projects.src + '/rows', { values });
      assert.deepEqual(link, [400, 'invalid_body']);
      const contains = [{ prop: 'Tasks', op: 'contains', value: secret.id }];
      const count = await ok('owner', 'POST', projects.src + '/rows/count', { filters: contains });
      assert.deepEqual(count, { count: 0 });
    });

    await t.test('reads 200 rows with 20 links each in one additional query', async () => {
      const targets = await database(ws, 'Many targets');
      const sources = await database(ws, 'Many sources');
      await relate(sources, 'Links', targets.ds);
      const items = Array.from({ length: 20 }, (_, i) => ({ values: { Name: 't' + String(i) } }));
      const linked = rowsOf(await ok('owner', 'POST', targets.src + '/bulk-rows', { items }));
      const row = { values: { Links: idsOf(linked) } };
      for (let i = 0; i < 4; i += 1)
        await ok('owner', 'POST', sources.src + '/bulk-rows', { items: Array(50).fill(row) });
      const queries: string[] = [];
      const pool = {
        connect: async () => {
          const client = await appPool.connect();
          return {
            query: (sql: string, params?: unknown[]) => {
              queries.push(sql);
              return client.query(sql, params);
            },
            release: () => client.release(),
          };
        },
      } as unknown as Pool;
      const store = createPostgresDatabaseRowsStore({ pool });
      const { rows } = await store.listRows(uid.owner, ws, sources.ds, {});
      assert.equal(rows.length, 200);
      for (const { values } of rows) assert.deepEqual(values['Links'], value(linked));
      const withRelation = queries.length;
      await store.listRows(uid.owner, ws, targets.ds, {});
      assert.equal(withRelation - (queries.length - withRelation), 1);
    });

    await t.test('locks linked rows in ascending order, so nothing deadlocks', async () => {
      await relate(tasks, 'Links', tasks.ds);
      const made = [await add(tasks, { Name: 'm' }), await add(tasks, { Name: 'n' })];
      const [low, high] = made.sort((a, b) => (a.id < b.id ? -1 : 1));
      assert.ok(low && high);
      const lock = 'SELECT id FROM rows WHERE id = $1 FOR UPDATE';
      const link = (from: RowDto, to: RowDto) =>
        call('owner', 'PATCH', pathOf(tasks, from), { values: { Links: [to.id] } });
      const both = await duringLock(
        [lock, [low.id]],
        () => [link(low, high), link(high, low)],
        async (holder) => {
          // Fails if one of the two holds the higher row while it waits for the lower one.
          await holder.query(lock + ' NOWAIT', [high.id]);
          // A column change writes the rows of the linked database in any order, so it has to wait.
          const change = 'SELECT id FROM workspaces WHERE id = $1 FOR NO KEY UPDATE NOWAIT';
          await assert.rejects(adminPool.query(change, [ws]), pgCode('55P03'));
        },
      );
      assert.deepEqual(
        both.map((r) => r.status),
        [200, 200],
      );
      assert.deepEqual((await get(tasks, low)).values['Links'], value([high]));
      assert.deepEqual((await get(tasks, high)).values['Links'], value([low]));

      // Links, bulk changes, column changes of the linked database, copies, and deletions together.
      const source = await add(projects, { Name: 's' });
      const pair = [low, high].map((row) => ({ rowId: row.id, values: { Kind: 'k' } }));
      for (let i = 0; i < 15; i += 1) {
        const extra = await add(tasks, { Name: 'extra', Links: idsOf([low, high]) });
        const name = i % 2 === 0 ? 'Sort' : 'Kind';
        const old = i % 2 === 0 ? 'Kind' : 'Sort';
        const items = [...pair].reverse().map((item) => ({ ...item, values: { [old]: 'k' } }));
        const replies = await Promise.all([
          link(low, high),
          link(high, low),
          call('owner', 'PATCH', pathOf(projects, source), {
            values: { Tasks: idsOf([high, extra, low]) },
          }),
          call('owner', 'POST', tasks.src + '/bulk-rows/update', { items }),
          call('owner', 'PATCH', `${tasks.src}/properties/${old}`, { name }),
          call('owner', 'POST', pathOf(tasks, extra) + '/duplicate'),
          call('owner', 'DELETE', pathOf(tasks, extra)),
        ]);
        for (const r of replies) assert.ok(r.status < 500, r.text);
        assert.deepEqual([replies[0]?.status, replies[1]?.status], [200, 200]);
        const left = await stored(source);
        assert.ok(!left.some(([id]) => id === extra.id));
      }
      if ((await call('owner', 'GET', tasks.src + '/rows?sortProp=Kind')).status !== 200)
        await ok('owner', 'PATCH', tasks.src + '/properties/Sort', { name: 'Kind' });

      const gone = await add(tasks, { Name: 'gone' });
      const [late] = await duringLock(
        [lock, [gone.id]],
        () => [link(low, gone)],
        async (holder) => {
          await holder.query('DELETE FROM pages WHERE id = $1', [gone.pageId]);
        },
      );
      assert.deepEqual([late?.status, late?.code], [400, 'invalid_body']);
      assert.deepEqual((await get(tasks, low)).values['Links'], value([high]));
    });

    await t.test('a deletion removes the links and nothing else', async () => {
      const edited = { name: 'Edited', type: 'last_edited_time' };
      await ok('owner', 'POST', projects.src + '/properties', edited);
      const row = await add(projects, { Name: 'p', Tasks: idsOf([z, x, y]) });
      await ok('owner', 'DELETE', pathOf(tasks, x));
      const expected = { ...row, values: { ...row.values, Tasks: value([z, y]) } };
      assert.deepEqual(await get(projects, row), expected);
      await ok('owner', 'PATCH', projects.src + '/properties/Tasks', { name: 'Work' });
      const { Tasks: links, ...rest } = expected.values;
      assert.deepEqual((await get(projects, row)).values, { ...rest, Work: links });

      await relate(projects, 'Extra', tasks.ds);
      const { values: before } = await patch(projects, row, { Extra: [y.id] });
      await ok('owner', 'DELETE', projects.src + '/properties/Extra');
      const { Extra: extra, ...others } = before;
      assert.deepEqual(extra, value([y]));
      assert.deepEqual((await get(projects, row)).values, others);
      assert.equal((await stored(row)).length, 2);

      // No route deletes a database yet, so this is what the foreign keys do.
      await adminPool.query(
        'DELETE FROM pages WHERE id IN (SELECT page_id FROM rows WHERE data_source_id = $1)',
        [tasks.ds],
      );
      await adminPool.query('DELETE FROM databases WHERE id = $1', [tasks.id]);
      const left = await get(projects, row);
      assert.deepEqual(left, { ...row, values: { ...others, Work: value([]) } });
      const values = { Work: [z.id] };
      const late = await refused('owner', 'PATCH', pathOf(projects, row), { values });
      assert.deepEqual(late, [400, 'invalid_body']);
    });
  });
});

test('rollups over Postgres RLS', { timeout: 180_000 }, async (t) => {
  await withAccessServer(async ({ ws, uid, adminPool, serverQueries, call, duringLock }) => {
    const ok = async (who: AccessUser, method: string, path: string, body?: unknown) => {
      const r = await call(who, method, path, body);
      assert.ok(r.status < 300, `${method} ${path} ${r.text}`);
      return r.json;
    };
    const refused = async (who: AccessUser, method: string, path: string, body?: unknown) => {
      const r = await call(who, method, path, body);
      return [r.status, r.code];
    };
    const database = async (title: string, properties: readonly object[]) => {
      const body = { title, properties };
      const made = (await ok('owner', 'POST', dbP(ws), body)) as Record<string, string>;
      const ds = String(made['dataSourceId']);
      const src = `/v1/workspaces/${ws}/data-sources/${ds}`;
      return { ds, src, grant: `${dbP(ws)}/${made['id']}/grants/${uid.guest}` };
    };
    const rollup = (property: string, name: string, relation = 'Links') => ({
      relation,
      property,
      function: name,
    });
    const column = (name: string, type: string, config: object) => ({ name, type, config });
    const number = (value: number) => ({ type: 'number', value });
    const add = async (src: string, values: object) =>
      (await ok('owner', 'POST', src + '/rows', { values })) as RowDto;

    const invoices = await database('Invoices', ROLLUP_TARGET_PROPS);
    const customers = await database('Customers', [
      column('Sum', 'rollup', rollup('Amount', 'sum')),
      p('Name', 'title'),
      column('Links', 'relation', { dataSourceId: invoices.ds }),
    ]);
    const columns = customers.src + '/properties';
    const targetColumns = invoices.src + '/properties';
    const valuesOf = async (row: RowDto, who: AccessUser = 'owner') =>
      ((await ok(who, 'GET', `${customers.src}/rows/${row.id}`)) as RowDto).values;
    const configOf = async (name: string) =>
      (
        (await ok('owner', 'GET', columns)) as { properties: { name: string; config: object }[] }
      ).properties.find((prop) => prop.name === name)?.config;
    const targets: RowDto[] = [];
    for (const values of ROLLUP_TARGETS) targets.push(await add(invoices.src, values));
    const [x, y, z] = targets;
    assert.ok(x && y && z);

    await t.test('computes every function for no, one, and several links', async () => {
      const names = ROLLUP_CASES.map(([name, property]) => `${name} ${property}`);
      for (const [name, property] of ROLLUP_CASES) {
        const body = column(`${name} ${property}`, 'rollup', rollup(property, name));
        const added = (await ok('owner', 'POST', columns, body)) as { config: object };
        assert.deepEqual(added.config, body.config);
      }
      const made: RowDto[] = [];
      for (const [index, links] of [[], [x], [y, x, z]].entries()) {
        const row = await add(customers.src, { Links: links.map((link) => link.id) });
        for (const [i, name] of names.entries())
          assert.deepEqual(row.values[name], ROLLUP_CASES[i]?.[index + 2], name);
        assert.deepEqual(await valuesOf(row), row.values);
        made.push(row);
      }
      const all = [...made].sort((a, b) => (a.id < b.id ? -1 : 1));
      const view = (await ok('owner', 'POST', customers.src + '/views', { name: 'V' })) as RowDto;
      for (const json of [
        await ok('owner', 'GET', customers.src + '/rows'),
        await ok('owner', 'POST', customers.src + '/rows/query', {}),
        await ok('owner', 'GET', `${customers.src}/views/${view.id}/rows`),
      ])
        assert.deepEqual(rowsOf(json), all);

      const path = `${customers.src}/rows/${made[0]?.id}`;
      const patched = (await ok('owner', 'PATCH', path, { values: { Links: [x.id] } })) as RowDto;
      assert.deepEqual(patched.values['Sum'], number(0.1));
      const copy = (await ok('owner', 'POST', path + '/duplicate')) as RowDto;
      assert.deepEqual(copy.values['Sum'], number(0.1));
      const last = await ok('owner', 'PUT', columns + '/Sum/config', rollup('Made', 'max'));
      assert.deepEqual((last as { config: object }).config, rollup('Made', 'max'));
      const time = { type: 'date', value: x.values['Made'] };
      assert.deepEqual((await valuesOf(patched))['Sum'], time);
      await ok('owner', 'POST', targetColumns, p('Edited', 'last_edited_time'));
      const target = `${invoices.src}/rows/${x.id}`;
      const edited = (await ok('owner', 'PATCH', target, { values: { Name: 'x' } })) as RowDto;
      assert.notEqual(edited.values['Edited'], edited.values['Made']);
      await ok('owner', 'PUT', columns + '/Sum/config', rollup('Edited', 'max'));
      const lastEdit = { type: 'date', value: edited.values['Edited'] };
      assert.deepEqual((await valuesOf(patched))['Sum'], lastEdit);
      await ok('owner', 'PUT', columns + '/Sum/config', rollup('Amount', 'sum'));
      await ok('owner', 'DELETE', targetColumns + '/Edited');
      for (const name of names)
        await ok('owner', 'DELETE', `${columns}/${encodeURIComponent(name)}`);

      // Postgres keeps digits that a JavaScript number does not have.
      const big = ['9007199254740993', '-9007199254740992'];
      const ids: string[] = [];
      for (const digits of big) {
        const row = await add(invoices.src, {});
        const set =
          'UPDATE rows SET values = jsonb_build_object($2::text, $3::numeric) WHERE id = $1';
        await adminPool.query(set, [row.id, 'Amount', digits]);
        ids.push(row.id);
      }
      assert.deepEqual((await add(customers.src, { Links: ids })).values['Sum'], number(1));
      for (const id of ids) await ok('owner', 'DELETE', `${invoices.src}/rows/${id}`);
    });

    await t.test('refuses other configs, values, filters, and sorts', async () => {
      const back = column('Back', 'relation', { dataSourceId: customers.ds });
      await ok('owner', 'POST', targetColumns, back);
      const total = column('Total', 'rollup', rollup('Name', 'count', 'Back'));
      await ok('owner', 'POST', targetColumns, total);
      const invalid = [400, 'invalid_body'];
      for (const config of ROLLUP_BAD_CONFIGS) {
        const body = { name: 'R', type: 'rollup', config };
        const label = JSON.stringify(config);
        assert.deepEqual(await refused('owner', 'POST', columns, body), invalid, label);
        // Without a body, the request is refused before the store.
        if (!Object.hasOwn(Object(config), 'relation')) continue;
        const change = await refused('owner', 'PUT', columns + '/Sum/config', config);
        assert.deepEqual(change, invalid, label);
      }
      for (const name of ['Total', 'Back']) await ok('owner', 'DELETE', `${targetColumns}/${name}`);
      assert.deepEqual(await configOf('Sum'), rollup('Amount', 'sum'));

      const row = await add(customers.src, { Links: [x.id] });
      for (const Sum of [null, 5, number(5)]) {
        const values = { Name: 'new', Sum };
        for (const [method, path, body] of [
          ['POST', '/rows', { values }],
          ['POST', '/bulk-rows', { items: [{ values }] }],
          ['PATCH', '/rows/' + row.id, { values }],
          ['POST', '/bulk-rows/update', { items: [{ rowId: row.id, values }] }],
        ] as const)
          assert.deepEqual(await refused('owner', method, customers.src + path, body), invalid);
      }
      assert.deepEqual(await valuesOf(row), row.values);
      for (const query of [
        'filterProp=Sum&op=eq&value=1',
        'filterProp=Sum&op=is_empty',
        'sortProp=Sum',
      ]) {
        const r = await refused('owner', 'GET', `${customers.src}/rows?${query}`);
        assert.deepEqual(r, [400, 'invalid_query'], query);
      }
      const filters = [{ prop: 'Sum', op: 'eq', value: '1' }];
      const sorts = [{ prop: 'Sum', order: 'asc' }];
      const views = customers.src + '/views';
      const view = (await ok('owner', 'POST', views, { name: 'Plain' })) as RowDto;
      for (const [method, path, body] of [
        ['POST', customers.src + '/rows/query', { filters }],
        ['POST', customers.src + '/rows/query', { sorts }],
        ['POST', customers.src + '/rows/count', { filters }],
        ['POST', views, { name: 'F', config: { filters } }],
        ['POST', views, { name: 'S', config: { sorts } }],
        ['PUT', `${views}/${view.id}`, { name: 'Plain', config: { filters } }],
      ] as const) {
        const r = await refused('owner', method, path, body);
        assert.deepEqual(r, [400, 'invalid_query'], `${method} ${path} ${JSON.stringify(body)}`);
      }
      await ok('owner', 'DELETE', `${views}/${view.id}`);
    });

    await t.test('counts only rows that the caller may see', async () => {
      const count = column('Count', 'rollup', rollup('Name', 'count'));
      await ok('owner', 'POST', columns, count);
      const row = await add(customers.src, { Links: [x.id, y.id, z.id] });
      const seen = async (who: AccessUser) => {
        const { Sum, Count } = await valuesOf(row, who);
        return [Sum, Count];
      };
      const all = [number(0.3), number(3)];
      assert.deepEqual(await seen('guest'), all);
      const page = `/v1/workspaces/${ws}/pages/${String(x.pageId)}/grants/${uid.guest}`;
      await ok('owner', 'PUT', page, { level: 'none' });
      assert.deepEqual(await seen('guest'), [number(0.2), number(2)]);
      const listed = rowsOf(await ok('guest', 'GET', customers.src + '/rows'));
      assert.deepEqual(listed.find(({ id }) => id === row.id)?.values['Sum'], number(0.2));
      await ok('owner', 'DELETE', page);

      const folder = (await ok('owner', 'POST', `/v1/workspaces/${ws}/pages`, {
        title: 'Folder',
      })) as RowDto;
      await ok('owner', 'PATCH', '/v1/pages/' + String(y.pageId), { parentId: folder.id });
      await ok('owner', 'POST', `/v1/pages/${folder.id}/trash`);
      assert.deepEqual(await seen('owner'), [number(0.1), number(2)]);
      await ok('owner', 'POST', `/v1/pages/${folder.id}/restore`);

      await ok('owner', 'PUT', invoices.grant, { level: 'none' });
      assert.deepEqual(await seen('guest'), [number(0), number(0)]);
      assert.deepEqual(await seen('owner'), all);
      for (const property of ['Amount', 'Nope']) {
        const body = column('G', 'rollup', rollup(property, 'count'));
        const r = await refused('guest', 'POST', columns, body);
        assert.deepEqual(r, [404, 'data_source_not_found']);
      }
      await ok('owner', 'DELETE', invoices.grant);
      await ok('owner', 'DELETE', columns + '/Count');
    });

    await t.test('follows renames in one transaction and refuses deletions', async () => {
      const row = await add(customers.src, { Links: [x.id, y.id] });
      // The same name in another data source is another column.
      await ok('owner', 'POST', columns, p('Amount', 'number'));
      await ok('owner', 'PATCH', columns + '/Amount', { name: 'Own' });
      assert.deepEqual(await configOf('Sum'), rollup('Amount', 'sum'));

      await adminPool.query(
        "CREATE FUNCTION fail_rename() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$",
      );
      await adminPool.query(
        "CREATE TRIGGER fail_rename BEFORE UPDATE ON properties FOR EACH ROW WHEN (NEW.name = 'Total') EXECUTE FUNCTION fail_rename()",
      );
      const failed = await refused('owner', 'PATCH', targetColumns + '/Amount', { name: 'Total' });
      assert.deepEqual(failed, [500, 'internal_error']);
      await adminPool.query('DROP TRIGGER fail_rename ON properties');
      assert.deepEqual(await configOf('Sum'), rollup('Amount', 'sum'));

      await ok('owner', 'PATCH', targetColumns + '/Amount', { name: 'Total' });
      await ok('owner', 'PATCH', columns + '/Links', { name: 'Invoices' });
      assert.deepEqual(await configOf('Sum'), rollup('Total', 'sum', 'Invoices'));
      assert.deepEqual((await valuesOf(row))['Sum'], number(0.3));
      for (const path of [targetColumns + '/Total', columns + '/Invoices'])
        assert.deepEqual(await refused('owner', 'DELETE', path), [409, 'property_in_use']);

      // A new rollup waits for a rename that is not finished, and then does not find the old name.
      const late = { title: 'Late', properties: [] as object[] };
      late.properties = [
        p('Name', 'title'),
        column('Links', 'relation', { dataSourceId: invoices.ds }),
        column('R', 'rollup', rollup('Total', 'sum')),
      ];
      const replies = await duringLock(
        ['SELECT id FROM workspaces WHERE id = $1 FOR NO KEY UPDATE', [ws]],
        () => [
          call('owner', 'POST', dbP(ws), late),
          call('owner', 'POST', columns, column('R', 'rollup', rollup('Total', 'sum', 'Invoices'))),
        ],
        (holder) =>
          holder.query(
            "UPDATE properties SET name = 'Amount' WHERE data_source_id = $1 AND name = 'Total'",
            [invoices.ds],
          ),
      );
      for (const r of replies) assert.deepEqual([r.status, r.code], [400, 'invalid_body']);

      // That rename went around the API, so the config names a column that does not exist.
      assert.equal((await valuesOf(row))['Sum'], null);
      const undo =
        "UPDATE properties SET name = 'Total' WHERE data_source_id = $1 AND name = 'Amount'";
      await adminPool.query(undo, [invoices.ds]);
      await ok('owner', 'PATCH', targetColumns + '/Total', { name: 'Amount' });
      await ok('owner', 'PATCH', columns + '/Invoices', { name: 'Links' });
      assert.deepEqual(await configOf('Sum'), rollup('Amount', 'sum'));
      assert.deepEqual((await valuesOf(row))['Sum'], number(0.3));
    });

    await t.test('answers null for a stored config that is not valid any more', async () => {
      const row = await add(customers.src, { Links: [x.id] });
      const good = rollup('Amount', 'sum');
      const set = async (name: string, config: unknown) =>
        adminPool.query(
          'UPDATE properties SET config = $3::jsonb WHERE data_source_id = $1 AND name = $2',
          [customers.ds, name, JSON.stringify(config)],
        );
      for (const config of [
        {},
        { relation: 5, property: ['Amount'], function: null },
        { ...good, function: 'median' },
        { ...good, limit: 'one' },
        { ...good, relation: 'Name' },
        { ...good, relation: 'Nope' },
        { ...good, property: 'Nope' },
        { ...good, property: 'Name' },
      ]) {
        await set('Sum', config);
        const label = JSON.stringify(config);
        assert.equal((await valuesOf(row))['Sum'], null, label);
        const rows = rowsOf(await ok('owner', 'GET', customers.src + '/rows'));
        assert.ok(rows.length > 0 && rows.every(({ values }) => values['Sum'] === null), label);
        await ok('owner', 'GET', columns);
      }
      await set('Sum', good);
      for (const config of [{}, { dataSourceId: 'x' }, { dataSourceId: randomUUID() }]) {
        await set('Links', config);
        assert.equal((await valuesOf(row))['Sum'], null);
      }
      await set('Links', { dataSourceId: invoices.ds });
      assert.deepEqual(await valuesOf(row), row.values);
    });

    await t.test('reads 200 rows with 20 links each in one additional query', async () => {
      const sources = await database('Many', [
        p('Name', 'title'),
        column('Links', 'relation', { dataSourceId: invoices.ds }),
      ]);
      const items = Array.from({ length: 20 }, () => ({ values: { Amount: 0.1 } }));
      const linked = rowsOf(await ok('owner', 'POST', invoices.src + '/bulk-rows', { items }));
      const row = { values: { Links: linked.map(({ id }) => id) } };
      for (let i = 0; i < 4; i += 1)
        await ok('owner', 'POST', sources.src + '/bulk-rows', { items: Array(50).fill(row) });
      const read = async () => {
        const before = serverQueries.length;
        const rows = rowsOf(await ok('owner', 'GET', sources.src + '/rows'));
        assert.equal(rows.length, 200);
        return { rows, queries: serverQueries.slice(before) };
      };
      const plain = await read();
      for (const name of ['sum', 'count', 'average'])
        await ok('owner', 'POST', sources.src + '/properties', {
          ...column(name, 'rollup', rollup('Amount', name)),
        });
      const { rows, queries } = await read();
      for (const { values } of rows)
        assert.deepEqual(
          [values['sum'], values['count'], values['average']],
          [number(2), number(20), number(0.1)],
        );
      // Three columns still cost one query together, counted on the pool of the running server.
      assert.ok(plain.queries.length > 0 && !plain.queries.includes(ROLLUPS_SQL));
      assert.equal(queries.length - plain.queries.length, 1);
      assert.equal(queries.filter((sql) => sql === ROLLUPS_SQL).length, 1);
    });
  });
});

test('formula columns over Postgres RLS', { timeout: 180_000 }, async (t) => {
  // The time zone of the session must not change any date.
  await withAccessServer(async ({ ws, uid, adminPool, serverQueries, call, duringLock }) => {
    const ok = async (method: string, path: string, body?: unknown, who: AccessUser = 'owner') => {
      const r = await call(who, method, path, body);
      assert.ok(r.status < 300, `${method} ${path} ${r.text}`);
      return r.json;
    };
    const refused = async (method: string, path: string, body?: unknown) => {
      const r = await call('owner', method, path, body);
      return [r.status, r.code];
    };
    const invalid = [400, 'invalid_body'];
    const formula = (name: string, expression: string) => ({
      name,
      type: 'formula',
      config: { expression },
    });
    const database = async (title: string, properties: readonly object[]) => {
      const made = (await ok('POST', dbP(ws), { title, properties })) as Record<string, string>;
      const ds = String(made['dataSourceId']);
      return { id: String(made['id']), ds, src: `/v1/workspaces/${ws}/data-sources/${ds}` };
    };
    const { ds, src } = await database('Orders', FORMULA_PROPS);
    const columns = src + '/properties';
    const columnPath = (name: string) => `${columns}/${encodeURIComponent(name)}`;
    const add = async (values: object) => (await ok('POST', src + '/rows', { values })) as RowDto;
    const valuesOf = async ({ id }: RowDto) =>
      ((await ok('GET', `${src}/rows/${id}`)) as RowDto).values;
    const configOf = async (name: string) =>
      (
        (await ok('GET', columns)) as { properties: { name: string; config: object }[] }
      ).properties.find((prop) => prop.name === name)?.config;
    const setConfig = (name: string, config: unknown) =>
      adminPool.query(
        'UPDATE properties SET config = $3::jsonb WHERE data_source_id = $1 AND name = $2',
        [ds, name, JSON.stringify(config)],
      );

    await t.test('computes every type of column and stores no value', async () => {
      for (const [index, [expression]] of FORMULA_CASES.entries()) {
        const body = formula('F' + String(index), expression);
        const added = (await ok('POST', columns, body)) as { config: object };
        assert.deepEqual(added.config, body.config);
      }
      const [full, empty] = [await add(FORMULA_ROW), await add({})];
      for (const [index, [expression, ofFull, ofEmpty]] of FORMULA_CASES.entries()) {
        const name = 'F' + String(index);
        assert.deepEqual(full.values[name], ofFull, expression);
        assert.deepEqual(empty.values[name], ofEmpty, expression);
        await ok('DELETE', columnPath(name));
      }
      const stored = await adminPool.query<{ values: object }>(
        'SELECT values FROM rows WHERE id = $1',
        [full.id],
      );
      assert.deepEqual(stored.rows[0]?.values, FORMULA_ROW);
    });

    await t.test('has the same value in every route with rows, with one more query', async () => {
      const plain = await database('Plain', [p('Name', 'title'), p('Price', 'number')]);
      const rows = plain.src + '/rows';
      const create = { values: { Price: 2 } };
      const first = (await ok('POST', rows, create)) as RowDto;
      const count = async () => {
        const before = serverQueries.length;
        await ok('GET', rows);
        return serverQueries.slice(before);
      };
      const without = await count();
      const Double = { type: 'number', value: 4 };
      await ok('POST', plain.src + '/properties', formula('Double', 'prop("Price") * 2'));
      await ok('POST', plain.src + '/properties', formula('Now', 'now()'));
      const queries = await count();
      assert.ok(!without.includes(FORMULAS_SQL));
      assert.equal(queries.length, without.length + 1);
      assert.equal(queries.filter((sql) => sql === FORMULAS_SQL).length, 1);

      const row = `${rows}/${first.id}`;
      const view = (await ok('POST', plain.src + '/views', { name: 'V' })) as RowDto;
      const items = [create, create];
      const bulk = plain.src + '/bulk-rows';
      const patch = { rowId: first.id, ...create };
      const single = [
        await ok('POST', rows, create),
        await ok('GET', row),
        await ok('PATCH', row, create),
        await ok('POST', row + '/duplicate'),
      ] as RowDto[];
      for (const { values } of single) assert.deepEqual(values['Double'], Double);
      for (const json of [
        await ok('POST', bulk, { items }),
        await ok('POST', bulk + '/update', { items: [patch] }),
        await ok('GET', rows),
        await ok('GET', rows + '?limit=2'),
        await ok('POST', rows + '/query', {}),
        await ok('GET', `${plain.src}/views/${view.id}/rows`),
        await ok('GET', `${plain.src}/views/${view.id}/rows?limit=2`),
      ]) {
        const found = rowsOf(json);
        assert.ok(found.length > 0);
        for (const { values } of found) assert.deepEqual(values['Double'], Double);
        assert.equal(new Set(found.map(({ values }) => JSON.stringify(values['Now']))).size, 1);
      }

      // Hidden rows stay hidden, and a reader sees the values.
      const grant = `${dbP(ws)}/${plain.id}/grants/${uid.guest}`;
      await ok('PUT', grant, { level: 'read' });
      const hide = `/v1/workspaces/${ws}/pages/${String(first.pageId)}/grants/${uid.guest}`;
      await ok('PUT', hide, { level: 'none' });
      const seen = rowsOf(await ok('GET', rows, undefined, 'guest'));
      assert.ok(seen.length > 0 && seen.every(({ id }) => id !== first.id));
      assert.deepEqual(seen[0]?.values['Double'], Double);
      const body = formula('G', '1');
      assert.equal((await call('guest', 'POST', plain.src + '/properties', body)).status, 403);
      await ok('PUT', grant, { level: 'none' });
      assert.equal((await call('guest', 'GET', rows)).code, 'data_source_not_found');
    });

    await t.test('refuses other configs, values, filters, and sorts', async () => {
      const link = { name: 'Links', type: 'relation', config: { dataSourceId: ds } };
      await ok('POST', columns, link);
      const rollup = { relation: 'Links', property: 'Price', function: 'sum' };
      await ok('POST', columns, { name: 'Sum', type: 'rollup', config: rollup });
      await ok('POST', columns, formula('Good', '1'));
      for (const config of FORMULA_BAD_SHAPES) {
        const label = JSON.stringify(config);
        const body = { name: 'R', type: 'formula', config };
        assert.deepEqual(await refused('POST', columns, body), invalid, label);
        // Without an object as the body, the request is refused before the store.
        if (!Object.hasOwn(Object(config), 'expression')) continue;
        const change = await refused('PUT', columnPath('Good') + '/config', config);
        assert.deepEqual(change, invalid, label);
      }
      for (const [expression, expected] of FORMULA_BAD_EXPRESSIONS) {
        const label = expression.slice(0, 40);
        for (const r of [
          await call('owner', 'POST', columns, formula('R', expression)),
          await call('owner', 'PUT', columnPath('Good') + '/config', { expression }),
        ]) {
          assert.deepEqual([r.status, r.code], invalid, label);
          const { error } = r.json as {
            error: { message: string; issues: { position: number; message: string }[] };
          };
          assert.deepEqual(
            error.issues.map((issue) => issue.position),
            expected.map(([position]) => position),
            label,
          );
          for (const [index, [, message]] of expected.entries())
            assert.ok(error.issues[index]?.message.includes(message), r.text);
          assert.ok(error.message.includes(`position ${String(expected[0][0])}: `), r.text);
        }
        const properties = [p('Name', 'title'), formula('R', expression)];
        const created = await refused('POST', dbP(ws), { title: 'N', properties });
        assert.deepEqual(created, invalid, label);
      }
      assert.deepEqual(await configOf('Good'), { expression: '1' });

      const row = await add({});
      for (const Good of [null, 1, { type: 'number', value: 1 }]) {
        const values = { Name: 'new', Good };
        for (const [method, path, body] of [
          ['POST', '/rows', { values }],
          ['POST', '/bulk-rows', { items: [{ values }] }],
          ['PATCH', '/rows/' + row.id, { values }],
          ['POST', '/bulk-rows/update', { items: [{ rowId: row.id, values }] }],
        ] as const)
          assert.deepEqual(await refused(method, src + path, body), invalid);
      }
      assert.deepEqual(await valuesOf(row), row.values);
      const filters = [{ prop: 'Good', op: 'eq', value: '1' }];
      const sorts = [{ prop: 'Good', order: 'asc' }];
      for (const [method, path, body] of [
        ['GET', '/rows?filterProp=Good&op=eq&value=1', undefined],
        ['GET', '/rows?filterProp=Good&op=is_empty', undefined],
        ['GET', '/rows?sortProp=Good', undefined],
        ['POST', '/rows/query', { filters }],
        ['POST', '/rows/query', { sorts }],
        ['POST', '/rows/count', { filters }],
        ['POST', '/views', { name: 'F', config: { filters } }],
        ['POST', '/views', { name: 'S', config: { sorts } }],
      ] as const)
        assert.deepEqual(await refused(method, src + path, body), [400, 'invalid_query'], path);
      const count = { relation: 'Links', property: 'Good', function: 'count' };
      const over = { name: 'Over', type: 'rollup', config: count };
      assert.deepEqual(await refused('POST', columns, over), invalid);
      for (const name of ['Good', 'Sum', 'Links']) await ok('DELETE', columnPath(name));
    });

    await t.test('follows renames in one transaction and refuses deletions', async () => {
      const other = await database('Other', [...FORMULA_PROPS, formula('F', 'prop("Price")')]);
      await ok('POST', columns, formula('F', FORMULA_RENAME_START));
      await ok('POST', columns, formula('Same', 'prop("Name")'));
      const row = await add(FORMULA_ROW);

      await adminPool.query(
        "CREATE FUNCTION fail_rename() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$",
      );
      await adminPool.query(
        "CREATE TRIGGER fail_rename BEFORE UPDATE ON properties FOR EACH ROW WHEN (NEW.name = 'Total') EXECUTE FUNCTION fail_rename()",
      );
      const failed = await refused('PATCH', columnPath('Price'), { name: 'Total' });
      assert.deepEqual(failed, [500, 'internal_error']);
      await adminPool.query('DROP TRIGGER fail_rename ON properties');
      assert.deepEqual(await configOf('F'), { expression: FORMULA_RENAME_START });

      let name = 'Price';
      for (const [next, expression] of FORMULA_RENAMES) {
        await ok('PATCH', columnPath(name), { name: next });
        assert.deepEqual(await configOf('F'), { expression });
        assert.deepEqual((await valuesOf(row))['F'], row.values['F']);
        const deleted = await refused('DELETE', columnPath(next));
        assert.deepEqual(deleted, [409, 'property_in_use']);
        name = next;
      }
      assert.deepEqual(await configOf('Same'), { expression: 'prop("Name")' });
      const left = (await ok('GET', other.src + '/properties')) as {
        properties: { name: string; config: object }[];
      };
      const same = left.properties.find((prop) => prop.name === 'F');
      assert.deepEqual(same?.config, { expression: 'prop("Price")' });

      const long = 'prop("Price") + '.repeat(600) + '1';
      await ok('POST', columns, formula('Long', long));
      const tooLong = await refused('PATCH', columnPath('Price'), { name: 'x'.repeat(100) });
      assert.deepEqual(tooLong, invalid);
      assert.deepEqual(await configOf('F'), { expression: FORMULA_RENAME_START });
      await ok('DELETE', columnPath('Long'));

      // A new formula waits for a rename that is not finished, and then does not find the old name.
      const replies = await duringLock(
        ['SELECT id FROM workspaces WHERE id = $1 FOR NO KEY UPDATE', [ws]],
        () => [
          call('owner', 'POST', columns, formula('Late', 'prop("Mail")')),
          call('owner', 'PUT', columnPath('Same') + '/config', { expression: 'prop("Mail")' }),
        ],
        (holder) =>
          holder.query(
            "UPDATE properties SET name = 'Post' WHERE data_source_id = $1 AND name = 'Mail'",
            [ds],
          ),
      );
      for (const r of replies) assert.deepEqual([r.status, r.code], invalid);

      const options = [{ name: 'new', color: 'blue' }];
      const renames = [{ from: 'k', to: 'new' }];
      await ok('PUT', columnPath('Same') + '/config', { expression: 'prop("Kind") == "new"' });
      await ok('PUT', columnPath('Kind') + '/config', { options, renames });
      assert.deepEqual((await valuesOf(row))['Same'], { type: 'checkbox', value: true });
      await ok('DELETE', columnPath('Same'));
      await ok('DELETE', columnPath('Kind'));
      await ok('DELETE', columnPath('F'));
    });

    await t.test('has error values and never fails for what is stored', async () => {
      await ok('POST', columns, formula('F', '1'));
      const row = await add({ Price: 1 });
      const rows = src + '/rows';
      for (const config of FORMULA_STALE_CONFIGS) {
        await setConfig('F', config);
        const label = JSON.stringify(config);
        const F = { type: 'error', code: 'invalid_formula' };
        assert.deepEqual((await valuesOf(row))['F'], F, label);
        const found = rowsOf(await ok('GET', rows));
        assert.ok(
          found.length > 0 && found.every(({ values }) => isDeepStrictEqual(values['F'], F)),
        );
        await ok('GET', columns);
        await ok('PATCH', `${rows}/${row.id}`, { values: { Price: 1 } });
        await ok('PATCH', columnPath('Price'), { name: 'Cost' });
        await ok('PATCH', columnPath('Cost'), { name: 'Price' });
      }
      const set = 'UPDATE rows SET values = $2::jsonb WHERE id = $1';
      await setConfig('F', { expression: 'prop("Price") * 2' });
      for (const [price, code] of [
        ['"five"', 'invalid_value'],
        ['1e400', 'number_out_of_range'],
      ] as const) {
        await adminPool.query(set, [row.id, `{"Price": ${price}}`]);
        assert.deepEqual((await valuesOf(row))['F'], { type: 'error', code });
      }
      // A formula that only names itself can still be deleted.
      await setConfig('F', { expression: 'prop("F")' });
      await ok('DELETE', columnPath('F'));
    });
  }, 'Asia/Jakarta');
});

test('relative date filters over Postgres RLS', { timeout: 180_000 }, async (t) => {
  const clock = { time: '2001-02-03T04:05:06.789Z', reads: 0 };
  const now = (): Date => {
    clock.reads += 1;
    return new Date(clock.time);
  };
  // The time zone of the session must not change what a day is.
  await withAccessServer(
    async ({ ws, uid, adminPool, appPool, call }) => {
      assert.deepEqual((await appPool.query('SHOW timezone')).rows, [{ TimeZone: 'Asia/Jakarta' }]);
      const ok = async (method: string, path: string, body?: unknown) => {
        const r = await call('owner', method, path, body);
        assert.ok(r.status < 300, `${method} ${path} ${r.text}`);
        return r.json;
      };
      const made = await ok('POST', dbP(ws), { title: 'Relative', properties: RELATIVE_PROPS });
      const ds = (made as { dataSourceId: string }).dataSourceId;
      const src = `/v1/workspaces/${ws}/data-sources/${ds}`;
      for (let start = 0; start < RELATIVE_ROWS.length; start += 50) {
        const items = RELATIVE_ROWS.slice(start, start + 50).map(({ Name, Day }) => ({
          values: { Name, ...(Day === undefined ? {} : { Day }) },
        }));
        await ok('POST', src + '/bulk-rows', { items });
      }
      // Postgres stores microseconds, and the last one of a day still belongs to it.
      for (const { Name, Created, Edited } of RELATIVE_ROWS)
        await adminPool.query(
          "UPDATE rows SET created_at = $3, updated_at = $4 WHERE data_source_id = $1 AND values ->> 'Name' = $2",
          [ds, Name, Created, Edited.replace('.999Z', '.999999Z')],
        );
      const namesOf = (json: unknown) =>
        rowsOf(json)
          .map((row) => String(row.values['Name']))
          .sort();
      // Saved once, on a day that none of the cases is about.
      const cases: { filter: (typeof RELATIVE_FILTERS)[number]; label: string; view: string }[] =
        [];
      for (const filter of RELATIVE_FILTERS) {
        const label = Object.values(filter).join(' ');
        const body = { name: label, config: { filters: [filter] } };
        const { id } = (await ok('POST', src + '/views', body)) as { id: string };
        cases.push({ filter, label, view: `${src}/views/${id}` });
      }

      for (const at of RELATIVE_CLOCKS)
        await t.test(`selects the days of every range on ${at.title}`, async () => {
          clock.time = at.now;
          for (const { filter, label, view } of cases) {
            const matches = relativeMatches(at, filter);
            const filters = [filter];
            const params = new URLSearchParams({ filterProp: filter.prop, ...filter }).toString();
            for (const json of [
              await ok('GET', `${src}/rows?${params}`),
              await ok('POST', src + '/rows/query', { filters }),
              await ok('GET', view + '/rows'),
            ])
              assert.deepEqual(namesOf(json), matches, label);
            for (const json of [
              await ok('POST', src + '/rows/count', { filters }),
              await ok('GET', view + '/rows/count'),
            ])
              assert.deepEqual(json, { count: matches.length }, label);
          }
        });

      await t.test('stores the relative date and not a day', async () => {
        const stored = await adminPool.query<{ name: string; config: { filters: unknown } }>(
          'SELECT name, config FROM views WHERE data_source_id = $1',
          [ds],
        );
        assert.equal(stored.rows.length, cases.length);
        for (const { filter, label } of cases) {
          const found = stored.rows.find((row) => row.name === label);
          assert.deepEqual(found?.config.filters, [filter]);
        }
      });

      await t.test('reads the clock once for a page and hides hidden rows', async () => {
        const [at] = RELATIVE_CLOCKS;
        clock.time = at.now;
        const found = cases.find(({ label }) => label === 'Day within this_month');
        assert.ok(found);
        const matches = relativeMatches(at, found.filter);
        assert.ok(matches.length > 4);
        const read: string[] = [];
        for (let offset: number | null = 0; offset !== null;) {
          clock.reads = 0;
          const path: string = `${found.view}/rows?limit=2&offset=${String(offset)}`;
          const json = (await ok('GET', path)) as { nextOffset: number | null };
          assert.equal(clock.reads, 1);
          read.push(...namesOf(json));
          offset = json.nextOffset;
        }
        assert.deepEqual(read.sort(), matches);

        await adminPool.query(
          "INSERT INTO grants (workspace_id, page_id, user_id, level) SELECT workspace_id, page_id, $2, 'none' FROM rows WHERE data_source_id = $1 AND values ->> 'Name' = $3",
          [ds, uid.guest, matches[0]],
        );
        const visible = matches.slice(1);
        const rows = await call('guest', 'GET', found.view + '/rows');
        assert.deepEqual(namesOf(rows.json), visible);
        const count = await call('guest', 'GET', found.view + '/rows/count');
        assert.deepEqual(count.json, { count: visible.length });
      });

      await t.test('refuses every other value and column', async () => {
        for (const filter of RELATIVE_BAD_FILTERS) {
          const label = JSON.stringify(filter);
          const params = new URLSearchParams({ filterProp: filter.prop, ...filter }).toString();
          const listed = await call('owner', 'GET', `${src}/rows?${params}`);
          assert.deepEqual([listed.status, listed.code], [400, 'invalid_query'], label);
          for (const path of ['/rows/query', '/rows/count']) {
            const r = await call('owner', 'POST', src + path, { filters: [filter] });
            assert.deepEqual([r.status, r.code], [400, 'invalid_body'], label);
          }
        }
      });
    },
    'Asia/Jakarta',
    now,
  );
});

test(
  'database CSV export works on Postgres RLS and in-memory stores',
  { timeout: 180_000 },
  async (t) => {
    const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
    const appBase = process.env['DATABASE_URL'] ?? '';
    assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
    const testDb = 'notnote_csv_it_' + randomBytes(6).toString('hex');
    const maint = new Pool({ connectionString: adminBase, max: 1 });
    const adminPool = new Pool({ connectionString: withDb(adminBase, testDb), max: 4 });
    const poolErrors: Error[] = [];
    for (const pool of [maint, adminPool])
      pool.on('error', (error: Error) => poolErrors.push(error));
    const pgSignals = new EventEmitter();
    const memSignals = new EventEmitter();
    const rlsQueries: string[] = [];
    const running: { sig: EventEmitter; done: Promise<number>; errs: string[] }[] = [];
    let createdDb = false;

    type CsvReply = {
      status: number;
      headers: Headers;
      bytes: Uint8Array;
      text: string;
      json: unknown;
    };
    type Seed = {
      wsA: string;
      wsB: string;
      dbId: string;
      dsA: string;
      dsB: string;
      srcA: string;
      srcB: string;
    };

    const request = async (
      base: string,
      user: string,
      method: string,
      path: string,
      body?: unknown,
    ): Promise<CsvReply> => {
      const headers: Record<string, string> = { authorization: 'Bearer stub:csv-' + user };
      if (body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(base + path, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const bytes = new Uint8Array(await res.arrayBuffer());
      const text = new TextDecoder().decode(bytes);
      const json =
        text !== '' && (res.headers.get('content-type') ?? '').includes('application/json')
          ? JSON.parse(text)
          : undefined;
      return { status: res.status, headers: res.headers, bytes, text, json };
    };

    const parseCsv = (text: string): string[][] => {
      const out: string[][] = [];
      let row: string[] = [];
      let field = '';
      let quoted = false;
      let i = 0;
      while (i < text.length) {
        const ch = text.charAt(i);
        if (quoted) {
          if (ch === '"') {
            if (text.charAt(i + 1) === '"') {
              field += '"';
              i += 2;
              continue;
            }
            quoted = false;
            i += 1;
            continue;
          }
          field += ch;
          i += 1;
          continue;
        }
        if (ch === '"' && field === '') {
          quoted = true;
          i += 1;
          continue;
        }
        if (ch === ',') {
          row.push(field);
          field = '';
          i += 1;
          continue;
        }
        if (ch === '\r' && text.charAt(i + 1) === '\n') {
          row.push(field);
          out.push(row);
          row = [];
          field = '';
          i += 2;
          continue;
        }
        if (ch === '\n' || ch === '\r') throw new Error('Bare line break outside quotes');
        field += ch;
        i += 1;
      }
      if (quoted || row.length !== 0 || field !== '') throw new Error('Missing final CRLF');
      return out;
    };

    const csvNames = (text: string): string[] => {
      const rows = parseCsv(text);
      const at = (rows[0] ?? []).indexOf('Name');
      assert.ok(at >= 0);
      return rows.slice(1).map((row) => row[at] ?? '');
    };
    const csvNamesFromJson = (json: unknown): string[] =>
      (json as { rows: { values: Record<string, unknown> }[] }).rows.map((row) =>
        typeof row.values['Name'] === 'string' ? row.values['Name'] : '',
      );

    const waitUrl = async (out: string[]): Promise<string> => {
      for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
        await new Promise((r) => setTimeout(r, 25));
      const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
      assert.ok(url !== '', 'server listening URL not found');
      return url;
    };

    const seedServer = async (base: string): Promise<Seed> => {
      const suffix = randomBytes(4).toString('hex');
      const makeWs = async (user: string, label: string) => {
        const r = await request(base, user, 'POST', '/v1/workspaces', {
          name: label,
          slug: label.toLowerCase().replaceAll(' ', '-') + '-' + suffix,
        });
        assert.equal(r.status, 201, r.text);
        return (r.json as { id: string }).id;
      };
      const wsA = await makeWs('alice', 'CSV WS A');
      const wsB = await makeWs('bob', 'CSV WS B');
      const bobId = resolveStubUserId('csv-bob');
      const addedMember = await request(base, 'alice', 'POST', `/v1/workspaces/${wsA}/members`, {
        userId: bobId,
      });
      assert.ok(addedMember.status === 201 || addedMember.status === 200, addedMember.text);

      const db = await request(base, 'alice', 'POST', `/v1/workspaces/${wsA}/databases`, {
        title: 'Café "Timur"/\nData',
        properties: [
          { name: 'Notes', type: 'text' },
          { name: 'Name', type: 'title' },
          { name: 'Qty', type: 'number' },
          { name: 'Done', type: 'checkbox' },
          { name: 'Tag', type: 'select' },
          { name: 'Tags', type: 'multi_select' },
          { name: 'Stage', type: 'status' },
          { name: 'Due', type: 'date' },
          { name: 'Link', type: 'url' },
          { name: 'Mail', type: 'email' },
          { name: 'Tel', type: 'phone' },
        ],
      });
      assert.equal(db.status, 201, db.text);
      const { id: dbId, dataSourceId: dsA } = db.json as { id: string; dataSourceId: string };
      const srcA = `/v1/workspaces/${wsA}/data-sources/${dsA}`;
      const rows = [
        {
          Name: 'Alpha',
          Notes: 'say "hi",\r\nline',
          Qty: 10,
          Done: true,
          Tag: '=Urgent',
          Tags: ['red', 'blue'],
          Stage: 'Doing',
          Due: '2026-03-01',
          Link: 'https://example.com/a',
          Mail: 'a@example.com',
          Tel: '+62 812 3456 7890',
        },
        {
          Name: 'Beta',
          Notes: '=SUM(A1)',
          Qty: 2,
          Done: false,
          Tag: 'Normal',
          Tags: ['x'],
          Stage: 'Todo',
          Due: '2026-03-02',
          Link: 'https://example.com/b',
          Mail: 'b@example.com',
          Tel: '08123456789',
        },
        {
          Name: 'Gamma',
          Qty: -5,
          Done: true,
          Tag: '@Tag',
          Tags: [],
          Stage: 'Doing',
          Link: 'https://example.com/c',
          Mail: 'c@example.com',
          Tel: '08123456780',
        },
        {
          Name: 'Delta',
          Qty: 0.1,
          Done: false,
          Tag: '-dash',
          Tags: ['=x'],
          Stage: 'Done',
          Due: '2026-03-04',
          Link: 'https://example.com/d',
          Mail: 'd@example.com',
          Tel: '08123456781',
        },
      ];
      for (const values of rows) {
        const added = await request(base, 'alice', 'POST', srcA + '/rows', { values });
        assert.equal(added.status, 201, added.text);
      }
      const dbB = await request(base, 'bob', 'POST', `/v1/workspaces/${wsB}/databases`, {
        title: 'Other Tenant Table',
        properties: [{ name: 'Name', type: 'title' }],
      });
      assert.equal(dbB.status, 201, dbB.text);
      const dsB = (dbB.json as { dataSourceId: string }).dataSourceId;
      const srcB = `/v1/workspaces/${wsB}/data-sources/${dsB}`;
      const rowB = await request(base, 'bob', 'POST', srcB + '/rows', {
        values: { Name: 'Bob Row' },
      });
      assert.equal(rowB.status, 201, rowB.text);
      return { wsA, wsB, dbId, dsA, dsB, srcA, srcB };
    };

    const verifyContract = async (base: string, seed: Seed): Promise<string> => {
      const csvPath = seed.srcA + '/rows.csv';
      const query = 'sortProp=Name&order=asc';
      const first = await request(base, 'alice', 'GET', `${csvPath}?${query}`);
      assert.equal(first.status, 200, first.text);
      assert.equal(first.headers.get('content-type'), 'text/csv; charset=utf-8');
      assert.equal(first.headers.get('x-truncated'), 'false');
      const cd = first.headers.get('content-disposition') ?? '';
      assert.ok(cd.startsWith('attachment; filename="'));
      assert.match(cd, /^[\x20-\x7e]+$/);
      const encodedName = cd.split(`filename*=UTF-8''`)[1] ?? '';
      assert.equal(decodeURIComponent(encodedName), 'Café TimurData.csv');
      const repeat = await request(base, 'alice', 'GET', `${csvPath}?${query}`);
      assert.equal(Buffer.compare(Buffer.from(first.bytes), Buffer.from(repeat.bytes)), 0);

      const records = parseCsv(first.text);
      const header = records[0] ?? [];
      assert.deepEqual(header, [
        'Name',
        'Notes',
        'Qty',
        'Done',
        'Tag',
        'Tags',
        'Stage',
        'Due',
        'Link',
        'Mail',
        'Tel',
      ]);
      assert.deepEqual(csvNames(first.text), ['Alpha', 'Beta', 'Delta', 'Gamma']);
      assert.equal(records.length, 5);
      const byName = new Map(records.slice(1).map((row) => [row[0] ?? '', row]));
      const alpha = byName.get('Alpha') ?? [];
      const beta = byName.get('Beta') ?? [];
      const gamma = byName.get('Gamma') ?? [];
      assert.equal(alpha[1], 'say "hi",\r\nline');
      assert.equal(alpha[3], 'TRUE');
      assert.equal(alpha[4], "'=Urgent");
      assert.equal(alpha[5], 'red, blue');
      assert.equal(alpha[10], "'+62 812 3456 7890");
      assert.equal(beta[1], "'=SUM(A1)");
      assert.equal(beta[3], 'FALSE');
      assert.equal(gamma[2], '-5');
      assert.equal(gamma[1], '');

      const unescaped = await request(base, 'alice', 'GET', `${csvPath}?${query}&escape=none`);
      const unescapedByName = new Map(
        parseCsv(unescaped.text)
          .slice(1)
          .map((row) => [row[0] ?? '', row]),
      );
      assert.equal((unescapedByName.get('Beta') ?? [])[1], '=SUM(A1)');
      assert.equal((unescapedByName.get('Alpha') ?? [])[4], '=Urgent');

      for (const qs of [
        'filterProp=Qty&op=gte&value=2&sortProp=Qty&order=desc',
        'filterProp=Stage&op=eq&value=Doing&sortProp=Name&order=desc',
        'filterProp=Done&op=eq&value=false&sortProp=Name&order=asc',
        'sortProp=Qty&order=desc',
      ]) {
        const listed = await request(base, 'alice', 'GET', `${seed.srcA}/rows?${qs}`);
        const exported = await request(base, 'alice', 'GET', `${csvPath}?${qs}`);
        assert.equal(exported.status, 200);
        const listNames = (listed.json as { rows: { values: Record<string, unknown> }[] }).rows.map(
          (row) => row.values['Name'],
        );
        assert.deepEqual(csvNames(exported.text), listNames, qs);
      }

      for (const qs of [
        'filterProp=Qty&op=contains&value=1',
        'sortProp=Tags',
        'filterProp=Qty&op=eq&value=abc',
        'order=sideways',
        'filterProp=Name',
      ]) {
        const listed = await request(base, 'alice', 'GET', `${seed.srcA}/rows?${qs}`);
        const exported = await request(base, 'alice', 'GET', `${csvPath}?${qs}`);
        assert.equal(exported.status, 400);
        assert.equal(exported.status, listed.status);
        assert.equal(exported.text, listed.text);
        assert.equal(exported.headers.get('content-disposition'), null);
        assert.equal(exported.headers.get('x-truncated'), null);
      }

      const pages: [string, number, string][] = [
        ['limit=2', 2, 'true'],
        ['limit=2&offset=2', 2, 'false'],
        ['limit=2&offset=4', 0, 'false'],
        ['offset=3', 1, 'false'],
        ['limit=50000', 4, 'false'],
      ];
      const sortedNames = ['Alpha', 'Beta', 'Delta', 'Gamma'];
      for (const [suffix, count, truncated] of pages) {
        const page = await request(
          base,
          'alice',
          'GET',
          `${csvPath}?sortProp=Name&order=asc&${suffix}`,
        );
        assert.equal(page.status, 200);
        assert.equal(page.headers.get('x-truncated'), truncated);
        const params = new URLSearchParams(suffix);
        const start = Number(params.get('offset') ?? '0');
        assert.deepEqual(csvNames(page.text), sortedNames.slice(start, start + count));
      }
      for (const bad of ['limit=0', 'limit=50001', 'limit=1.5', 'offset=-1', 'offset=1000001']) {
        const badPage = await request(base, 'alice', 'GET', `${csvPath}?${bad}`);
        assert.equal(badPage.status, 400);
        assert.equal((badPage.json as { error: { code: string } }).error.code, 'invalid_query');
      }

      const list = await request(base, 'alice', 'GET', seed.srcA + '/rows');
      assert.equal(list.status, 200);
      assert.match(list.headers.get('content-type') ?? '', /application\/json/);
      const rowId = (list.json as { rows: { id: string }[] }).rows[0]?.id ?? '';
      const item = await request(base, 'alice', 'GET', `${seed.srcA}/rows/${rowId}`);
      assert.equal(item.status, 200);
      assert.match(item.headers.get('content-type') ?? '', /application\/json/);
      const wrongMethod = await request(base, 'alice', 'POST', csvPath, {});
      assert.equal(wrongMethod.status, 405);
      assert.equal(wrongMethod.headers.get('allow'), 'GET');
      const queryRoute = await request(base, 'alice', 'POST', `${seed.srcA}/rows/query`, {});
      assert.equal(queryRoute.status, 200);
      return first.text;
    };

    try {
      await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
      createdDb = true;
      await applyMigrations(adminPool);
      const pgOut: string[] = [];
      const pgErrs: string[] = [];
      const pgEnv = {
        API_PORT: '0',
        DATABASE_URL: withDb(appBase, testDb),
        DATABASE_ADMIN_URL: withDb(adminBase, testDb),
      };
      const pgServerDone = runServer({
        env: pgEnv,
        signals: pgSignals,
        stdout: { write: (s: string) => void pgOut.push(s) },
        stderr: { write: (s: string) => void pgErrs.push(s) },
        stopLimitMs: 2_000,
        createPool: (config) => {
          const pool = new Pool(config);
          if (config.connectionString !== pgEnv.DATABASE_URL) return pool;
          return pool.on('connect', (client) => {
            client.query = new Proxy(client.query, {
              apply: (query, self, args: unknown[]) => {
                rlsQueries.push(String(args[0]));
                return Reflect.apply(query, self, args);
              },
            });
          });
        },
      });
      running.push({ sig: pgSignals, done: pgServerDone, errs: pgErrs });
      const pgUrl = await waitUrl(pgOut);

      const memOut: string[] = [];
      const memErrs: string[] = [];
      const memServerDone = runServer({
        env: { API_PORT: '0' },
        signals: memSignals,
        stdout: { write: (s: string) => void memOut.push(s) },
        stderr: { write: (s: string) => void memErrs.push(s) },
        stopLimitMs: 2_000,
      });
      running.push({ sig: memSignals, done: memServerDone, errs: memErrs });
      const memUrl = await waitUrl(memOut);

      const pgSeed = await seedServer(pgUrl);
      const memSeed = await seedServer(memUrl);

      await t.test('Postgres CSV HTTP contract', async () => {
        await verifyContract(pgUrl, pgSeed);
      });
      await t.test('in-memory CSV HTTP contract', async () => {
        await verifyContract(memUrl, memSeed);
      });
      await t.test('Postgres and in-memory CSV bytes are identical for the same rows', async () => {
        const a = await request(
          pgUrl,
          'alice',
          'GET',
          pgSeed.srcA + '/rows.csv?sortProp=Name&order=asc',
        );
        const b = await request(
          memUrl,
          'alice',
          'GET',
          memSeed.srcA + '/rows.csv?sortProp=Name&order=asc',
        );
        assert.equal(Buffer.compare(Buffer.from(a.bytes), Buffer.from(b.bytes)), 0);
      });

      await t.test(
        'access refusal matches list rows on both stores without title leaks',
        async () => {
          const bobId = resolveStubUserId('csv-bob');
          for (const [base, seed] of [
            [pgUrl, pgSeed],
            [memUrl, memSeed],
          ] as const) {
            const missingRoot = `/v1/workspaces/${seed.wsA}/data-sources/00000000-0000-4000-8000-000000000099`;
            const pairs: [string, string, string, number, string][] = [
              ['carol', seed.srcA + '/rows.csv', seed.srcA + '/rows', 404, 'workspace_not_found'],
              [
                'alice',
                missingRoot + '/rows.csv',
                missingRoot + '/rows',
                404,
                'data_source_not_found',
              ],
              [
                'alice',
                `/v1/workspaces/${seed.wsA}/data-sources/${seed.dsB}/rows.csv`,
                `/v1/workspaces/${seed.wsA}/data-sources/${seed.dsB}/rows`,
                404,
                'data_source_not_found',
              ],
              [
                'alice',
                `/v1/workspaces/${seed.wsB}/data-sources/${seed.dsA}/rows.csv`,
                `/v1/workspaces/${seed.wsB}/data-sources/${seed.dsA}/rows`,
                404,
                'workspace_not_found',
              ],
            ];
            for (const [tokenUser, csvPath, listPath, status, code] of pairs) {
              const csv = await request(base, tokenUser, 'GET', csvPath);
              const list = await request(base, tokenUser, 'GET', listPath);
              assert.equal(csv.status, status, csvPath);
              assert.equal(csv.status, list.status, csvPath);
              assert.equal(csv.text, list.text, csvPath);
              assert.equal((csv.json as { error: { code: string } }).error.code, code);
              assert.equal(csv.headers.get('content-disposition'), null);
              assert.equal(csv.headers.get('x-truncated'), null);
            }

            const granted = await request(
              base,
              'alice',
              'PUT',
              `/v1/workspaces/${seed.wsA}/databases/${seed.dbId}/grants/${bobId}`,
              { level: 'none' },
            );
            assert.equal(granted.status, 200, granted.text);
            rlsQueries.length = 0;
            const denied = await request(
              base,
              'bob',
              'GET',
              seed.srcA + '/rows.csv?sortProp=Name&order=asc',
            );
            const listed = await request(
              base,
              'bob',
              'GET',
              seed.srcA + '/rows?sortProp=Name&order=asc',
            );
            assert.equal(denied.status, 404);
            assert.equal(denied.status, listed.status);
            assert.equal(denied.text, listed.text);
            assert.equal(denied.headers.get('content-disposition'), null);
            for (const value of denied.headers.values())
              assert.equal(value.includes('Timur'), false);
            assert.equal(
              rlsQueries.some((q) => q.includes('SELECT d.title FROM data_sources')),
              false,
              'title SQL must not run before access is allowed',
            );
            assert.equal(
              rlsQueries.some((q) => q.startsWith('SELECT r.id, r.page_id, r.values FROM rows r')),
              false,
              'row SQL must not run before access is allowed',
            );

            const readGrant = await request(
              base,
              'alice',
              'PUT',
              `/v1/workspaces/${seed.wsA}/databases/${seed.dbId}/grants/${bobId}`,
              { level: 'read' },
            );
            assert.equal(readGrant.status, 200);
            const allowed = await request(base, 'bob', 'GET', seed.srcA + '/rows.csv');
            assert.equal(allowed.status, 200);
            assert.equal(allowed.headers.get('x-truncated'), 'false');
          }
        },
      );

      await t.test(
        'Postgres row grants and trashed subtrees match row listing and restore',
        async () => {
          const bobId = resolveStubUserId('csv-bob');
          const listed = await request(
            pgUrl,
            'alice',
            'GET',
            pgSeed.srcA + '/rows?sortProp=Name&order=asc',
          );
          const rows = (
            listed.json as {
              rows: { id: string; pageId: string; values: Record<string, unknown> }[];
            }
          ).rows;
          const alphaRow = rows.find((row) => row.values['Name'] === 'Alpha');
          const gammaRow = rows.find((row) => row.values['Name'] === 'Gamma');
          assert.ok(alphaRow && gammaRow);

          const pageGrants = `/v1/workspaces/${pgSeed.wsA}/pages/${alphaRow.pageId}/grants/${bobId}`;
          const denyPage = await request(pgUrl, 'alice', 'PUT', pageGrants, { level: 'none' });
          assert.equal(denyPage.status, 200, denyPage.text);
          const bobCsv = await request(
            pgUrl,
            'bob',
            'GET',
            pgSeed.srcA + '/rows.csv?sortProp=Name&order=asc',
          );
          const bobList = await request(
            pgUrl,
            'bob',
            'GET',
            pgSeed.srcA + '/rows?sortProp=Name&order=asc',
          );
          assert.equal(bobCsv.status, 200);
          assert.deepEqual(csvNames(bobCsv.text), csvNamesFromJson(bobList.json));
          assert.equal(csvNames(bobCsv.text).includes('Alpha'), false);
          const clearPageGrant = await request(pgUrl, 'alice', 'DELETE', pageGrants);
          assert.equal(clearPageGrant.status, 204);

          const parent = await request(
            pgUrl,
            'alice',
            'POST',
            `/v1/workspaces/${pgSeed.wsA}/pages`,
            {
              title: 'CSV Parent',
            },
          );
          assert.equal(parent.status, 201, parent.text);
          const parentId = (parent.json as { id: string }).id;
          for (const row of [alphaRow, gammaRow]) {
            const moved = await request(pgUrl, 'alice', 'PATCH', `/v1/pages/${row.pageId}`, {
              parentId,
            });
            assert.equal(moved.status, 200, moved.text);
          }
          const trashed = await request(pgUrl, 'alice', 'POST', `/v1/pages/${parentId}/trash`);
          assert.equal(trashed.status, 204, trashed.text);
          const duringCsv = await request(
            pgUrl,
            'alice',
            'GET',
            pgSeed.srcA + '/rows.csv?sortProp=Name&order=asc',
          );
          const duringList = await request(
            pgUrl,
            'alice',
            'GET',
            pgSeed.srcA + '/rows?sortProp=Name&order=asc',
          );
          assert.equal(duringCsv.status, duringList.status);
          assert.equal(duringCsv.status, 200);
          assert.deepEqual(csvNames(duringCsv.text), csvNamesFromJson(duringList.json));
          assert.deepEqual(csvNames(duringCsv.text), ['Beta', 'Delta']);

          const restored = await request(pgUrl, 'alice', 'POST', `/v1/pages/${parentId}/restore`);
          assert.equal(restored.status, 200, restored.text);
          const afterCsv = await request(
            pgUrl,
            'alice',
            'GET',
            pgSeed.srcA + '/rows.csv?sortProp=Name&order=asc',
          );
          assert.deepEqual(csvNames(afterCsv.text), ['Alpha', 'Beta', 'Delta', 'Gamma']);
        },
      );

      await t.test(
        'Postgres exports beyond 200 rows with one row SELECT and pages past 200',
        async () => {
          const bigDb = await request(
            pgUrl,
            'alice',
            'POST',
            `/v1/workspaces/${pgSeed.wsA}/databases`,
            {
              title: 'Big CSV Table',
              properties: [
                { name: 'Name', type: 'title' },
                { name: 'N', type: 'number' },
              ],
            },
          );
          assert.equal(bigDb.status, 201);
          const bigDs = (bigDb.json as { dataSourceId: string }).dataSourceId;
          const bigSrc = `/v1/workspaces/${pgSeed.wsA}/data-sources/${bigDs}`;
          for (let start = 0; start < 205; start += 50) {
            const items = Array.from({ length: Math.min(50, 205 - start) }, (_, k) => ({
              values: { Name: `Row ${String(start + k).padStart(4, '0')}`, N: start + k },
            }));
            const added = await request(pgUrl, 'alice', 'POST', bigSrc + '/bulk-rows', { items });
            assert.equal(added.status, 201, added.text);
          }

          rlsQueries.length = 0;
          const capped = await request(pgUrl, 'alice', 'GET', bigSrc + '/rows.csv?limit=201');
          assert.equal(capped.status, 200);
          assert.equal(capped.headers.get('x-truncated'), 'true');
          assert.equal(parseCsv(capped.text).length, 202);
          const rowSelects = rlsQueries.filter((q) =>
            q.startsWith('SELECT r.id, r.page_id, r.values FROM rows r'),
          );
          assert.equal(rowSelects.length, 1, 'CSV export must issue one row SELECT');

          const defaults = await request(pgUrl, 'alice', 'GET', bigSrc + '/rows.csv');
          assert.equal(parseCsv(defaults.text).length, 206);
          assert.equal(defaults.headers.get('x-truncated'), 'false');
          const last = await request(
            pgUrl,
            'alice',
            'GET',
            bigSrc + '/rows.csv?limit=5&offset=204',
          );
          assert.equal(parseCsv(last.text).length, 2);
          assert.equal(last.headers.get('x-truncated'), 'false');
          const mid = await request(pgUrl, 'alice', 'GET', bigSrc + '/rows.csv?limit=5&offset=199');
          assert.equal(parseCsv(mid.text).length, 6);
          assert.equal(mid.headers.get('x-truncated'), 'true');
          const end = await request(pgUrl, 'alice', 'GET', bigSrc + '/rows.csv?limit=5&offset=200');
          assert.equal(parseCsv(end.text).length, 6);
          assert.equal(end.headers.get('x-truncated'), 'false');
        },
      );

      pgSignals.emit('SIGTERM');
      assert.equal(await pgServerDone, 0);
      memSignals.emit('SIGTERM');
      assert.equal(await memServerDone, 0);
      assert.deepEqual(pgErrs, []);
      assert.deepEqual(memErrs, []);
      assert.deepEqual(poolErrors, []);
    } finally {
      for (const entry of running) entry.sig.emit('SIGTERM');
      for (const entry of running) await entry.done.catch(() => undefined);
      await adminPool.end();
      if (createdDb) await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
      await maint.end();
    }
  },
);
