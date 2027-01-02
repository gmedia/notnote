/**
 * Shared helpers and self-contained suite bodies for `database-rows.integration.ts`.
 * Extracted verbatim so `database-rows.integration.ts` stays below 400 KB; every test is
 * still registered by name in `database-rows.integration.ts`.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { TestContext } from 'node:test';
import { applyMigrations, withWorkspaceTransaction } from '@notnote/db-engine';
import { Pool } from 'pg';
import {
  CSV_ABSENT_MARKER,
  DATABASE_PROPERTY_TYPES,
  resolveStubUserId,
  runServer,
} from '../dist/index.js';
import { MEM_SQL, WS_SQL, countSql, withDb } from './access-server.ts';

export const CNT = 'SELECT count(*)::int AS c FROM ';

export const p = (name: string, type: string) => ({ name, type });

export const mkVal = (t: string, b: string, n: number, c: boolean) => ({
  values: { T: t, B: b, N: n, C: c },
});

/** What the answer of a view without a stored layout adds to its config. */
export const TABLE = { layout: { type: 'table' } };

export type RowDto = { id: string; pageId: string; values: Record<string, unknown> };

export const rowsOf = (j: unknown): RowDto[] => (j as { rows: RowDto[] }).rows;

export const dbP = (ws: string) => '/v1/workspaces/' + ws + '/databases';

export const rp = (ws: string, ds: string) =>
  '/v1/workspaces/' + ws + '/data-sources/' + ds + '/rows';

export const pgCode = (want: string) => (e: unknown) => (e as { code?: string }).code === want;

export function checkingFetch(configs: Readonly<Record<string, object>>): typeof fetch {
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

export async function expandedPropertyMatrixSuite(): Promise<void> {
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

    const stageBad = await call('GET', rpM + '?filterProp=Stage&op=contains&value=To', 'ex-alice');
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
      assert.equal(await countSql(maint, CNT + 'pg_stat_activity WHERE datname = $1', [testDb]), 0);
      await maint.end();
    }
  }
}

export async function listDatabasesTypesSuite(): Promise<void> {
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
}

export async function getSingleRowSuite(): Promise<void> {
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
}

export async function csvImportSuite(t: TestContext): Promise<void> {
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_csvimp_it_' + randomBytes(6).toString('hex');
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: withDb(adminBase, testDb), max: 4 });
  const verifyPool = new Pool({ connectionString: withDb(appBase, testDb), max: 2 });
  const poolErrors: Error[] = [];
  for (const pool of [maint, adminPool, verifyPool])
    pool.on('error', (error: Error) => poolErrors.push(error));
  const rlsQueries: string[] = [];
  const running: { sig: EventEmitter; done: Promise<number>; errs: string[] }[] = [];
  let createdDb = false;
  type Reply = { status: number; text: string; json: unknown };
  type Seed = {
    wsA: string;
    wsB: string;
    bobId: string;
    secretDbId: string;
    secretDs: string;
    secretSrc: string;
    dsB: string;
  };
  const call = async (
    base: string,
    user: string,
    method: string,
    path: string,
    body?: string | Uint8Array,
    contentType = 'text/csv',
  ): Promise<Reply> => {
    const headers: Record<string, string> = { authorization: 'Bearer stub:csvimp-' + user };
    if (body !== undefined && contentType !== '') headers['content-type'] = contentType;
    const res = await fetch(base + path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: body as BodyInit }),
    });
    const text = await res.text();
    const json =
      text !== '' && (res.headers.get('content-type') ?? '').includes('application/json')
        ? JSON.parse(text)
        : undefined;
    return { status: res.status, text, json };
  };
  const jcall = (base: string, user: string, method: string, path: string, body?: unknown) =>
    call(
      base,
      user,
      method,
      path,
      body === undefined ? undefined : JSON.stringify(body),
      'application/json',
    );
  const waitUrl = async (out: string[]): Promise<string> => {
    for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
    assert.ok(url !== '', 'server listening URL not found');
    return url;
  };
  const PROPS =
    'Name:title Notes:text Qty:number Done:checkbox Tag:select Tags:multi_select Stage:status Due:date Link:url Mail:email Tel:phone'
      .split(' ')
      .map((item) => {
        const [name, type] = item.split(':');
        return { name, type };
      });
  const srcPath = (ws: string, ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}`;
  const makeDb = async (
    base: string,
    ws: string,
    title: string,
    props: unknown[],
    user = 'alice',
  ) => {
    const res = await jcall(base, user, 'POST', `/v1/workspaces/${ws}/databases`, {
      title,
      properties: props,
    });
    assert.equal(res.status, 201, res.text);
    const body = res.json as { id: string; dataSourceId: string };
    return { dbId: body.id, ds: body.dataSourceId, root: srcPath(ws, body.dataSourceId) };
  };
  const imp = (base: string, root: string, csv: string | Uint8Array, qs = '', ct = 'text/csv') =>
    call(base, 'alice', 'POST', root + '/rows.csv' + qs, csv, ct);
  const impAs = (base: string, user: string, root: string, csv: string) =>
    call(base, user, 'POST', root + '/rows.csv', csv);
  const getRows = (base: string, root: string) => jcall(base, 'alice', 'GET', root + '/rows');
  const valuesOf = async (base: string, root: string) =>
    (
      (await getRows(base, root)).json as {
        rows: { values: Record<string, unknown> }[];
      }
    ).rows.map((r) => r.values);
  const errCode = (r: Reply) => (r.json as { error: { code: string } }).error.code;
  const countRows = (ds: string) =>
    countSql(adminPool, CNT + 'rows WHERE data_source_id = $1', [ds]);
  const countRowPages = (ds: string) =>
    countSql(
      adminPool,
      'SELECT count(*)::int AS c FROM pages p JOIN rows r ON r.page_id = p.id AND r.workspace_id = p.workspace_id WHERE r.data_source_id = $1',
      [ds],
    );
  const seed = async (base: string): Promise<Seed> => {
    const suffix = randomBytes(4).toString('hex');
    const mkWs = async (user: string, name: string) => {
      const r = await jcall(base, user, 'POST', '/v1/workspaces', {
        name,
        slug: name.toLowerCase().replaceAll(' ', '-') + '-' + suffix,
      });
      assert.equal(r.status, 201, r.text);
      return (r.json as { id: string }).id;
    };
    const wsA = await mkWs('alice', 'CsvImp WS A');
    const wsB = await mkWs('bob', 'CsvImp WS B');
    const bobId = resolveStubUserId('csvimp-bob');
    const added = await jcall(base, 'alice', 'POST', `/v1/workspaces/${wsA}/members`, {
      userId: bobId,
    });
    assert.ok(added.status === 201 || added.status === 200, added.text);
    const secret = await makeDb(base, wsA, 'Secret DB', [
      { name: 'SecretTitle', type: 'title' },
      { name: 'SecretCol', type: 'number' },
    ]);
    const other = await makeDb(base, wsB, 'Other DB', [{ name: 'Name', type: 'title' }], 'bob');
    return {
      wsA,
      wsB,
      bobId,
      secretDbId: secret.dbId,
      secretDs: secret.ds,
      secretSrc: secret.root,
      dsB: other.ds,
    };
  };
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    createdDb = true;
    await applyMigrations(adminPool);
    const roleCheck = await verifyPool.query<{ u: string; su: boolean; br: boolean }>(
      'SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su, (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS br',
    );
    assert.deepEqual(roleCheck.rows[0], { u: 'notnote_app', su: false, br: false });
    const pgOut: string[] = [];
    const pgErrs: string[] = [];
    const pgSignals = new EventEmitter();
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
    const memSignals = new EventEmitter();
    const memServerDone = runServer({
      env: { API_PORT: '0' },
      signals: memSignals,
      stdout: { write: (s: string) => void memOut.push(s) },
      stderr: { write: (s: string) => void memErrs.push(s) },
      stopLimitMs: 2_000,
    });
    running.push({ sig: memSignals, done: memServerDone, errs: memErrs });
    const memUrl = await waitUrl(memOut);
    const pgSeed = await seed(pgUrl);
    const memSeed = await seed(memUrl);
    const stores = () =>
      [
        [pgUrl, pgSeed, 'pg'],
        [memUrl, memSeed, 'mem'],
      ] as const;

    await t.test(
      'export then import round trip restores all supported values on both stores',
      async () => {
        const row = (
          Name: string,
          Notes: string,
          Qty: number,
          Done: boolean,
          Tag: string,
          Tags: string[],
          Stage: string,
          Due: string,
          Link: string,
          Mail: string,
          Tel: string,
        ) => ({ Name, Notes, Qty, Done, Tag, Tags, Stage, Due, Link, Mail, Tel });
        const valuesList = [
          row(
            'Alpha, "quoted"',
            'first\nsecond\r\nthird',
            12.5,
            true,
            'Normal',
            ['red', 'blue'],
            'Doing',
            '2026-03-01',
            'https://example.com/a?x=1',
            'a@example.com',
            '0812 3456 7890',
          ),
          row(
            'Kopi Susu \u2615',
            '  outer spaces kept  ',
            -3.5,
            false,
            'Urgent',
            ['x, y', 'z'],
            'Todo',
            '2026-12-31',
            'https://example.com/b',
            'b@example.co.id',
            '0812 0000 1111',
          ),
          row(
            '=A1',
            '',
            0,
            false,
            '=Urgent',
            [],
            '=Todo',
            '2026-03-01',
            'https://example.com/formula',
            'formula@example.com',
            '+62 812 3456 7890',
          ),
          row(
            "'=A1",
            "'=SUM(A1)",
            2,
            true,
            "'=Urgent",
            ["'=red", "'plain"],
            "'=Todo",
            '2026-03-01',
            'https://example.com/literal',
            'literal@example.com',
            '0812 3456 7890',
          ),
          { Name: 'Sparse row', Notes: '', Tags: [] },
          { Name: 'Omitted props' },
          {
            Name: 'Marker and comma',
            Notes: CSV_ABSENT_MARKER,
            Tag: CSV_ABSENT_MARKER,
            Tags: ['a,b', CSV_ABSENT_MARKER],
            Stage: CSV_ABSENT_MARKER,
          },
        ];
        for (const [base, seedData, label] of stores()) {
          const src = await makeDb(base, seedData.wsA, 'RT Source ' + label, PROPS);
          const dst = await makeDb(base, seedData.wsA, 'RT Target ' + label, PROPS);
          for (const values of valuesList) {
            const added = await jcall(base, 'alice', 'POST', src.root + '/rows', { values });
            assert.equal(added.status, 201, added.text);
          }
          const exported = await call(
            base,
            'alice',
            'GET',
            src.root + '/rows.csv?sortProp=Name&order=asc',
          );
          assert.equal(exported.status, 200);
          const imported = await imp(base, dst.root, exported.text, '', 'text/csv; charset=utf-8');
          assert.equal(imported.status, 201, imported.text);
          assert.deepEqual(imported.json, {
            created: 7,
            failed: 0,
            skippedColumns: [],
            failures: [],
            warnings: [],
          });
          const sorted = (list: Record<string, unknown>[]) =>
            list.sort((a, b) => String(a['Name']).localeCompare(String(b['Name'])));
          assert.deepEqual(
            sorted(await valuesOf(base, dst.root)),
            sorted(await valuesOf(base, src.root)),
          );
          const reexported = await call(
            base,
            'alice',
            'GET',
            dst.root + '/rows.csv?sortProp=Name&order=asc',
          );
          assert.equal(reexported.text, exported.text);
          if (label === 'pg') {
            assert.equal(await countRows(dst.ds), 7);
            assert.equal(await countRowPages(dst.ds), 7);
            assert.equal(
              await countSql(
                adminPool,
                "SELECT count(*)::int AS c FROM rows r JOIN pages p ON p.id = r.page_id AND p.workspace_id = r.workspace_id WHERE r.data_source_id = $1 AND p.title = COALESCE(r.values->>'Name', '')",
                [dst.ds],
              ),
              7,
            );
          }
        }
      },
    );

    await t.test(
      'quoted empty cells, absent markers, and exact guard headers work on both stores',
      async () => {
        const props = [
          { name: 'Task', type: 'title' },
          { name: 'Notes', type: 'text' },
          { name: 'Tags', type: 'multi_select' },
          { name: "'=Col", type: 'text' },
          { name: '=Col', type: 'text' },
        ];
        const sorted = (list: Record<string, unknown>[]) =>
          list.sort((a, b) => String(a['Task']).localeCompare(String(b['Task'])));
        for (const [base, seedData] of stores()) {
          const src = await makeDb(base, seedData.wsA, 'Quoted DB ' + seedData.wsA, props);
          const dst = await makeDb(base, seedData.wsA, 'Quoted Dst ' + seedData.wsA, props);
          const imported = await imp(
            base,
            src.root,
            'Task,Notes,Tags,\'=Col\r\n"Quoted empty","","",literal\r\n' +
              'Absent,__notnote_absent__,__notnote_absent__,__notnote_absent__\r\n',
          );
          assert.equal(imported.status, 201, imported.text);
          assert.deepEqual(imported.json, {
            created: 2,
            failed: 0,
            skippedColumns: [],
            failures: [],
            warnings: [],
          });
          const values = sorted(await valuesOf(base, src.root));
          assert.deepEqual(values, [
            { Task: 'Absent' },
            { Task: 'Quoted empty', Notes: '', Tags: [], "'=Col": 'literal' },
          ]);
          const exported = await call(
            base,
            'alice',
            'GET',
            src.root + '/rows.csv?sortProp=Task&order=asc',
          );
          assert.equal(exported.status, 200);
          const reimported = await imp(base, dst.root, exported.text);
          assert.equal(reimported.status, 201, reimported.text);
          assert.deepEqual(reimported.json, {
            created: 2,
            failed: 0,
            skippedColumns: [],
            failures: [],
            warnings: [],
          });
          assert.deepEqual(sorted(await valuesOf(base, dst.root)), values);
        }
      },
    );

    await t.test(
      'mapping, partial failures, skippedColumns, and title fallback on both stores',
      async () => {
        for (const [base, seedData] of stores()) {
          const props = [
            { name: 'Task', type: 'title' },
            { name: 'Qty', type: 'number' },
            { name: 'Done', type: 'checkbox' },
            { name: 'Tags', type: 'multi_select' },
            { name: 'Due', type: 'date' },
          ];
          const db = await makeDb(base, seedData.wsA, 'Mapping DB ' + seedData.wsA, props);
          const r = await imp(
            base,
            db.root,
            ' title , Qty ,Done,Tags,Due,Mystery\r\n"A, one",12,yes,"x, y",2026-05-01,z\r\nBad,abc,TRUE,x,2026-05-02,z\r\n',
          );
          assert.equal(r.status, 201, r.text);
          assert.deepEqual(r.json, {
            created: 1,
            failed: 1,
            skippedColumns: ['Mystery'],
            failures: [{ row: 2, reason: 'Invalid number in column "Qty"' }],
            warnings: [],
          });
          assert.deepEqual(await valuesOf(base, db.root), [
            { Task: 'A, one', Qty: 12, Done: true, Tags: ['x', 'y'], Due: '2026-05-01' },
          ]);
          const detail = await jcall(
            base,
            'alice',
            'GET',
            `/v1/workspaces/${seedData.wsA}/databases/${db.dbId}`,
          );
          assert.deepEqual(
            (detail.json as { properties: { name: string }[] }).properties.map((p) => p.name),
            props.map((p) => p.name),
          );
          const fallback = await imp(base, db.root, 'Qty\n5\n');
          assert.equal(fallback.status, 201);
          assert.equal((fallback.json as { created: number }).created, 1);
          assert.equal((fallback.json as { warnings: string[] }).warnings.length, 1);
          const viaParam = await imp(base, db.root, 'Other\nNamed Title\n', '?titleColumn=Other');
          assert.equal(viaParam.status, 201);
          assert.deepEqual((viaParam.json as { warnings: string[] }).warnings, []);
          assert.deepEqual((viaParam.json as { skippedColumns: string[] }).skippedColumns, []);
          assert.deepEqual((await valuesOf(base, db.root)).map((v) => v['Task']).sort(), [
            'A, one',
            'Named Title',
            'Row 1',
          ]);
          const tooManyBad =
            'Task,Qty\n' + Array.from({ length: 105 }, (_, i) => `B${i},bad`).join('\n') + '\n';
          const capped = await imp(base, db.root, tooManyBad);
          assert.equal(capped.status, 200);
          const capBody = capped.json as { created: number; failed: number; failures: unknown[] };
          assert.equal(capBody.created, 0);
          assert.equal(capBody.failed, 105);
          assert.equal(capBody.failures.length, 100);
          const headerOnly = await imp(base, db.root, 'Task,Qty\r\n');
          assert.equal(headerOnly.status, 200);
          assert.deepEqual(headerOnly.json, {
            created: 0,
            failed: 0,
            skippedColumns: [],
            failures: [],
            warnings: [],
          });
          const interiorBlank = await imp(base, db.root, 'Task,Qty\n\nBad,abc\n');
          assert.equal(interiorBlank.status, 201, interiorBlank.text);
          assert.deepEqual((interiorBlank.json as { created: number; failed: number }).created, 1);
          assert.equal((interiorBlank.json as { failed: number }).failed, 1);
          assert.deepEqual(
            (interiorBlank.json as { failures: { row: number }[] }).failures.map((f) => f.row),
            [2],
          );
        }
      },
    );

    await t.test(
      'media type, byte and row limits, and RFC 4180 errors on both stores',
      async () => {
        for (const [base, seedData, label] of stores()) {
          const db = await makeDb(base, seedData.wsA, 'Limits DB ' + seedData.wsA, [
            { name: 'Name', type: 'title' },
          ]);
          for (const ct of ['application/json', 'text/plain', 'text/csv; charset=latin1']) {
            const badCt = await imp(base, db.root, 'Name\nA\n', '', ct);
            assert.equal(badCt.status, 415, badCt.text);
            assert.equal(errCode(badCt), 'unsupported_media_type');
          }
          assert.equal((await imp(base, db.root, 'Name\nA\n', '', '')).status, 415);
          const bom = await imp(
            base,
            db.root,
            Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Name\nBOM ok\n')]),
            '',
            'Text/Csv; Charset=UTF-8',
          );
          assert.equal(bom.status, 201, bom.text);
          const overBytes =
            'Name\n' + Buffer.alloc(5 * 1024 * 1024 + 16, 0x61).toString('utf8') + '\n';
          const big = await imp(base, db.root, overBytes);
          assert.equal(big.status, 413, 'byte limit must return 413');
          assert.equal(errCode(big), 'payload_too_large');
          const overRows =
            'Name\n' + Array.from({ length: 10_001 }, (_, i) => 'R' + i).join('\n') + '\n';
          const tooRows = await imp(base, db.root, overRows);
          assert.equal(tooRows.status, 413, tooRows.text);
          assert.equal(errCode(tooRows), 'too_many_rows');
          for (const [csv, line] of [
            ['Name\nGood\nBad"quote\n', 3],
            ['Name\n"Alpha" ,x\n', 2],
            ['Name\n"unclosed\nmore', 2],
          ] as const) {
            const bad = await imp(base, db.root, csv);
            assert.equal(bad.status, 400, bad.text);
            const err = (bad.json as { error: { code: string; line?: number; message: string } })
              .error;
            assert.equal(err.code, 'invalid_csv');
            assert.equal(err.line, line);
            assert.ok(err.message.includes('line ' + line));
          }
          if (label === 'mem') {
            assert.equal((await valuesOf(base, db.root)).length, 1);
          } else {
            assert.equal(await countRows(db.ds), 1);
            const tenK =
              'Name\n' + Array.from({ length: 10_000 }, (_, i) => 'Row ' + i).join('\n') + '\n';
            const exactRows = await imp(base, db.root, tenK);
            assert.equal(exactRows.status, 201, exactRows.text);
            assert.equal((exactRows.json as { created: number }).created, 10_000);
            assert.equal(await countRows(db.ds), 10_001);
          }
        }
      },
    );

    await t.test(
      'atomic=true inserts nothing on failure and batches past 50 rows on Postgres',
      async () => {
        for (const [base, seedData, label] of stores()) {
          const db = await makeDb(base, seedData.wsA, 'Atomic DB ' + seedData.wsA, [
            { name: 'Name', type: 'title' },
            { name: 'Qty', type: 'number' },
            { name: 'Tag', type: 'select' },
          ]);
          const res = await imp(
            base,
            db.root,
            'Name,Qty,Tag\nGood1,1,NewOpt\nBad,bad,OtherOpt\nGood2,3,NewOpt\n',
            '?atomic=true',
          );
          assert.equal(res.status, 400, res.text);
          const body = res.json as {
            created: number;
            failed: number;
            failures: { row: number; reason: string }[];
            skippedColumns: string[];
            warnings: string[];
          };
          assert.equal(body.created, 0);
          assert.equal(body.failed, 1);
          assert.deepEqual(
            body.failures.map((f) => f.row),
            [2],
          );
          assert.ok(typeof body.failures[0]?.reason === 'string');
          assert.ok(Array.isArray(body['skippedColumns']) && Array.isArray(body.warnings));
          assert.equal((await valuesOf(base, db.root)).length, 0);
          if (label === 'pg') {
            assert.equal(await countRows(db.ds), 0);
            assert.equal(await countRowPages(db.ds), 0);
            assert.equal(
              await countSql(
                adminPool,
                CNT + "properties WHERE data_source_id = $1 AND config->'options' <> '[]'::jsonb",
                [db.ds],
              ),
              0,
            );
          }
          const items = Array.from(
            { length: 120 },
            (_, i) => `B${String(i).padStart(3, '0')},${i},Opt${i % 3}`,
          );
          const bigBatch = await imp(
            base,
            db.root,
            'Name,Qty,Tag\n' + items.join('\n') + '\n',
            '?atomic=true',
          );
          assert.equal(bigBatch.status, 201, bigBatch.text);
          assert.equal((bigBatch.json as { created: number }).created, 120);
          if (label === 'pg') {
            assert.equal(await countRows(db.ds), 120);
            assert.equal(await countRowPages(db.ds), 120);
            assert.equal(
              await countSql(
                adminPool,
                "SELECT count(*)::int AS c FROM rows r JOIN pages p ON p.id = r.page_id AND p.workspace_id = r.workspace_id WHERE r.data_source_id = $1 AND p.title = r.values->>'Name'",
                [db.ds],
              ),
              120,
            );
          }
        }
      },
    );

    await t.test(
      'access refusals match POST row creation with zero column leaks on both stores',
      async () => {
        const csvBody = 'SecretCol,Mystery\n10,abc\nSecretTitle,nope\n';
        for (const [base, seedData, label] of stores()) {
          const grant = (level: string) =>
            jcall(
              base,
              'alice',
              'PUT',
              `/v1/workspaces/${seedData.wsA}/databases/${seedData.secretDbId}/grants/${seedData.bobId}`,
              { level },
            );
          for (const [level, status] of [
            ['read', 403],
            ['comment', 403],
            ['none', 404],
          ] as const) {
            assert.equal((await grant(level)).status, 200);
            if (label === 'pg' && level === 'none') rlsQueries.length = 0;
            const csvRes = await impAs(base, 'bob', seedData.secretSrc, csvBody);
            const rowRes = await jcall(base, 'bob', 'POST', seedData.secretSrc + '/rows', {
              values: { SecretTitle: 'x' },
            });
            assert.equal(csvRes.status, status, `${label} ${level}`);
            assert.equal(csvRes.status, rowRes.status);
            assert.equal(csvRes.text, rowRes.text);
            for (const secret of ['SecretCol', 'SecretTitle', 'Mystery'])
              assert.equal(csvRes.text.includes(secret), false);
            if (label === 'pg' && level === 'none') {
              assert.equal(
                rlsQueries.some((q) => q.startsWith('INSERT INTO rows')),
                false,
              );
              assert.equal(
                rlsQueries.some((q) => q.includes('SELECT name, type')),
                false,
              );
            }
          }
          const missingDs = `/v1/workspaces/${seedData.wsA}/data-sources/${randomUUID()}`;
          const pairs: [string, string, string][] = [
            [seedData.secretSrc, 'carol', seedData.secretSrc + '/rows'],
            [missingDs, 'alice', missingDs + '/rows'],
            [
              srcPath(seedData.wsA, seedData.dsB),
              'alice',
              srcPath(seedData.wsA, seedData.dsB) + '/rows',
            ],
            [
              srcPath(seedData.wsB, seedData.secretDs),
              'alice',
              srcPath(seedData.wsB, seedData.secretDs) + '/rows',
            ],
          ];
          for (const [csvRoot, user, rowPath] of pairs) {
            const csvRes = await impAs(base, user, csvRoot, csvBody);
            const rowRes = await jcall(base, user, 'POST', rowPath, { values: {} });
            assert.equal(csvRes.status, rowRes.status, csvRoot);
            assert.equal(csvRes.text, rowRes.text);
            assert.equal(csvRes.text.includes('SecretCol'), false);
          }
          assert.equal((await grant('edit')).status, 200);
          const editImport = await impAs(
            base,
            'bob',
            seedData.secretSrc,
            'SecretTitle,SecretCol\nBob row,7\n',
          );
          assert.equal(editImport.status, 201, editImport.text);
          assert.deepEqual(editImport.json, {
            created: 1,
            failed: 0,
            skippedColumns: [],
            failures: [],
            warnings: [],
          });
        }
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
    await Promise.all([adminPool.end(), verifyPool.end()]);
    if (createdDb) await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
    await maint.end();
  }
}

export async function databaseParentSuite(): Promise<void> {
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_dbparent_it_' + randomBytes(6).toString('hex');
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
    const aq = (sql: string, params: unknown[]) => adminPool.query(sql, params);
    const alice = resolveStubUserId('dbparent-alice');
    const bob = resolveStubUserId('dbparent-bob');
    for (const [id, name] of [
      [alice, 'dbparent-alice'],
      [bob, 'dbparent-bob'],
    ] as const) {
      await aq('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
        id,
        'stub:' + name,
        name,
      ]);
    }
    const ws = randomUUID();
    await aq(WS_SQL, [ws, 'ParentWS', 'itdp-' + ws.slice(0, 8)]);
    await aq(MEM_SQL, [ws, alice]);
    await aq(MEM_SQL, [ws, bob]);
    const env = {
      API_PORT: '0',
      DATABASE_URL: urlForDb(appBase, testDb),
      DATABASE_ADMIN_URL: urlForDb(adminBase, testDb),
    };
    const running = runServer({
      env,
      signals,
      stdout: { write: (s: string) => out.push(s) },
      stderr: { write: (s: string) => errs.push(s) },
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
    type Dto = { id: string; parentId?: string };
    type ListDto = { databases: Dto[] };
    const props = [p('Name', 'title')];
    const pageRes = await call('POST', `/v1/workspaces/${ws}/pages`, 'dbparent-alice', {
      title: 'Parent',
    });
    assert.equal(pageRes.status, 201, pageRes.text);
    const parent = (pageRes.json as { id: string }).id;
    const made = await call('POST', dbP(ws), 'dbparent-alice', {
      title: 'Placed',
      properties: props,
      parentId: parent,
    });
    assert.equal(made.status, 201, made.text);
    const placed = made.json as Dto;
    assert.equal(placed.parentId, parent);
    const got = await call('GET', `${dbP(ws)}/${placed.id}`, 'dbparent-alice');
    assert.equal(got.status, 200, got.text);
    assert.equal((got.json as Dto).parentId, parent);
    const listed = await call('GET', dbP(ws), 'dbparent-alice');
    assert.equal(listed.status, 200, listed.text);
    assert.equal(
      (listed.json as ListDto).databases.find((d) => d.id === placed.id)?.parentId,
      parent,
    );
    const duplicate = await call('POST', `${dbP(ws)}/${placed.id}/duplicate`, 'dbparent-alice', {});
    assert.equal(duplicate.status, 201, duplicate.text);
    assert.equal((duplicate.json as Dto).parentId, parent);

    const grant = await call(
      'PUT',
      `/v1/workspaces/${ws}/pages/${parent}/grants/${bob}`,
      'dbparent-alice',
      { level: 'none' },
    );
    assert.equal(grant.status, 200, grant.text);
    const bobCreate = await call('POST', dbP(ws), 'dbparent-bob', {
      title: 'No',
      properties: props,
      parentId: parent,
    });
    assert.equal(bobCreate.status, 403, bobCreate.text);
    assert.deepEqual(bobCreate.json, { error: 'forbidden' });
    const bobList = await call('GET', dbP(ws), 'dbparent-bob');
    assert.equal(bobList.status, 200, bobList.text);
    const bobRow = (bobList.json as ListDto).databases.find((d) => d.id === placed.id);
    assert.ok(bobRow !== undefined);
    assert.equal(Object.hasOwn(bobRow, 'parentId'), false);
    assert.ok(!bobList.text.includes(parent));
    const bobDuplicate = await call(
      'POST',
      `${dbP(ws)}/${placed.id}/duplicate`,
      'dbparent-bob',
      {},
    );
    assert.equal(bobDuplicate.status, 201, bobDuplicate.text);
    assert.equal(Object.hasOwn(bobDuplicate.json as object, 'parentId'), false);
    const dbGrant = await call(
      'PUT',
      `/v1/workspaces/${ws}/databases/${placed.id}/grants/${bob}`,
      'dbparent-alice',
      { level: 'none' },
    );
    assert.equal(dbGrant.status, 200, dbGrant.text);
    const bobHidden = await call('GET', dbP(ws), 'dbparent-bob');
    assert.equal(
      (bobHidden.json as ListDto).databases.some((d) => d.id === placed.id),
      false,
    );

    const trash = await call('POST', `/v1/pages/${parent}/trash`, 'dbparent-alice');
    assert.equal(trash.status, 204, trash.text);
    const afterTrash = await call('GET', `${dbP(ws)}/${placed.id}`, 'dbparent-alice');
    assert.equal(afterTrash.status, 200, afterTrash.text);
    assert.equal(Object.hasOwn(afterTrash.json as object, 'parentId'), false);
    const listAfterTrash = await call('GET', dbP(ws), 'dbparent-alice');
    assert.ok((listAfterTrash.json as ListDto).databases.some((d) => d.id === placed.id));
    const remove = await call('DELETE', `/v1/pages/${parent}?permanent=true`, 'dbparent-alice');
    assert.equal(remove.status, 204, remove.text);
    const stored = await aq(
      'SELECT parent_page_id FROM databases WHERE workspace_id = $1 AND id = $2',
      [ws, placed.id],
    );
    assert.deepEqual(stored.rows, [{ parent_page_id: null }]);
    const afterDelete = await call('GET', `${dbP(ws)}/${placed.id}`, 'dbparent-alice');
    assert.equal(afterDelete.status, 200, afterDelete.text);
    assert.equal(Object.hasOwn(afterDelete.json as object, 'parentId'), false);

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
}
