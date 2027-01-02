import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import test from 'node:test';
import { applyMigrations } from '@notnote/db-engine';
import { Pool } from 'pg';
import {
  createApiServer,
  createPostgresPageUpdatesStore,
  createPostgresWorkspacePageStore,
  resolveStubUserId,
  runServer,
  type Environment,
} from '../dist/index.js';
import { SELECT_PAGE_UPDATES_SQL } from '../dist/postgres-page-updates-store.js';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(
      `${name} must be set to a local Postgres connection URL (see infra/docker/README.md)`,
    );
  }
  return value;
}

function withDatabaseName(baseUrl: string, databaseName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

async function listenOnLoopback(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Server did not bind a TCP address');
  }
  return `http://127.0.0.1:${address.port}`;
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

async function requestRaw(
  baseUrl: string,
  token: string | undefined,
  method: string,
  path: string,
  rawBody?: string,
) {
  const headers: Record<string, string> = {};
  if (token !== undefined) {
    headers['authorization'] = token;
  }
  if (rawBody !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(rawBody === undefined ? {} : { body: rawBody }),
  });
  const text = await response.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: response.status, headers: response.headers, text, json };
}

async function requestJson(
  baseUrl: string,
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
) {
  return requestRaw(
    baseUrl,
    token,
    method,
    path,
    body === undefined ? undefined : JSON.stringify(body),
  );
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function assertErrorEnvelope(value: unknown): { code: string; message: string } {
  const body = asRecord(value);
  const error = asRecord(body['error']);
  assert.equal(typeof error['code'], 'string');
  assert.equal(typeof error['message'], 'string');
  return { code: error['code'] as string, message: error['message'] as string };
}

function assertAppendShape(value: unknown): { seq: string; createdAt: string } {
  const obj = asRecord(value);
  assert.deepEqual(Object.keys(obj).sort(), ['createdAt', 'seq']);
  assert.equal(typeof obj['seq'], 'string');
  assert.equal(typeof obj['createdAt'], 'string');
  const createdAt = obj['createdAt'] as string;
  assert.equal(new Date(createdAt).toISOString(), createdAt);
  return { seq: obj['seq'] as string, createdAt };
}

function assertReplayShape(value: unknown): {
  updates: { seq: string; update: string; createdAt: string }[];
  nextAfterSeq: string;
} {
  const obj = asRecord(value);
  assert.deepEqual(Object.keys(obj).sort(), ['nextAfterSeq', 'updates']);
  assert.equal(typeof obj['nextAfterSeq'], 'string');
  assert.ok(Array.isArray(obj['updates']));
  const updates = (obj['updates'] as unknown[]).map((entry) => {
    const item = asRecord(entry);
    assert.deepEqual(Object.keys(item).sort(), ['createdAt', 'seq', 'update']);
    assert.equal(typeof item['seq'], 'string');
    assert.equal(typeof item['update'], 'string');
    assert.equal(typeof item['createdAt'], 'string');
    return {
      seq: item['seq'] as string,
      update: item['update'] as string,
      createdAt: item['createdAt'] as string,
    };
  });
  return { updates, nextAfterSeq: obj['nextAfterSeq'] as string };
}

async function seedUser(pool: Pool, id: string, subject: string, name: string): Promise<void> {
  await pool.query('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
    id,
    subject,
    name,
  ]);
}

async function seedWorkspace(
  pool: Pool,
  workspaceId: string,
  name: string,
  slug: string,
  memberIds: readonly string[],
): Promise<void> {
  await pool.query('INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3)', [
    workspaceId,
    name,
    slug,
  ]);
  for (const userId of memberIds) {
    await pool.query('INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)', [
      workspaceId,
      userId,
    ]);
  }
}

async function seedPage(
  pool: Pool,
  workspaceId: string,
  pageId: string,
  title: string,
): Promise<void> {
  await pool.query(
    "INSERT INTO pages (workspace_id, id, title, kind) VALUES ($1, $2, $3, 'page')",
    [workspaceId, pageId, title],
  );
}

async function countDocRows(pool: Pool, workspaceId: string, pageId: string): Promise<number> {
  const result = await pool.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM doc_updates WHERE workspace_id = $1 AND page_id = $2',
    [workspaceId, pageId],
  );
  return result.rows[0]?.count ?? -1;
}

async function countFor(pool: Pool, sql: string, params: readonly unknown[] = []): Promise<number> {
  const result = await pool.query<{ count: number }>(sql, [...params]);
  return result.rows[0]?.count ?? -1;
}

async function waitForZeroBackends(maintenancePool: Pool, databaseName: string): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const count = await countFor(
      maintenancePool,
      'SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = $1',
      [databaseName],
    );
    if (count === 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for temporary database backends to close');
}

class TextOutput {
  text = '';
  write(chunk: string): void {
    this.text += chunk;
  }
}

async function waitForListening(out: TextOutput, timeoutMs = 15_000): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const match = /Listening on (http:\/\/[^\s]+)/.exec(out.text);
    if (match?.[1] !== undefined) {
      return match[1];
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for runServer to print Listening URL');
}

function updatesPath(workspaceId: string, pageId: string): string {
  return `/v1/workspaces/${workspaceId}/pages/${pageId}/updates`;
}

function tokenFor(raw: string): string {
  return `Bearer stub:${raw}`;
}

test(
  'page Yjs update log append and replay API over migrated Postgres with RLS',
  { timeout: 180_000 },
  async (t) => {
    const baseAppUrl = requireEnv('DATABASE_URL');
    const baseAdminUrl = requireEnv('DATABASE_ADMIN_URL');

    const testDb = `notnote_api_upd_it_${randomBytes(6).toString('hex')}`;
    assert.match(testDb, /^notnote_api_upd_it_[0-9a-f]{12}$/);

    const maintenancePool = new Pool({ connectionString: baseAdminUrl, max: 1 });
    const poolErrors: Error[] = [];
    maintenancePool.on('error', (err: Error) => poolErrors.push(err));

    let adminPool: Pool | undefined;
    let appPool: Pool | undefined;
    const httpServers: Server[] = [];
    const runningSignals: { signals: EventEmitter; done: Promise<number> }[] = [];
    let createdDb = false;
    let bodyFailed = false;

    try {
      await maintenancePool.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
      createdDb = true;

      const adminTestUrl = withDatabaseName(baseAdminUrl, testDb);
      const appTestUrl = withDatabaseName(baseAppUrl, testDb);
      adminPool = new Pool({ connectionString: adminTestUrl, max: 2 });
      appPool = new Pool({ connectionString: appTestUrl, max: 12 });
      adminPool.on('error', (err: Error) => poolErrors.push(err));
      appPool.on('error', (err: Error) => poolErrors.push(err));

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
      const ledger = await adminPool.query<{ version: string }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      );
      assert.deepEqual(
        ledger.rows.map((row) => row.version),
        ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010'],
      );

      const roleCheck = await appPool.query<{
        current_user: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
        can_select: boolean;
        can_insert_seq: boolean;
      }>(
        "SELECT current_user, r.rolsuper, r.rolbypassrls, has_table_privilege(current_user, 'public.doc_updates', 'SELECT') AS can_select, has_column_privilege(current_user, 'public.doc_updates', 'seq', 'INSERT') AS can_insert_seq FROM pg_roles r WHERE r.rolname = current_user",
      );
      const roleRow = roleCheck.rows[0];
      assert.ok(roleRow !== undefined);
      assert.equal(roleRow.current_user, 'notnote_app');
      assert.equal(roleRow.rolsuper, false);
      assert.equal(roleRow.rolbypassrls, false);
      assert.equal(roleRow.can_select, true);
      assert.equal(roleRow.can_insert_seq, false);

      const baselineTables = (
        await adminPool.query<{ tablename: string }>(
          'SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename',
          ['public'],
        )
      ).rows.map((row) => row.tablename);
      const baselineTriggers = await countFor(
        adminPool,
        'SELECT count(*)::int AS count FROM pg_trigger WHERE NOT tgisinternal',
      );

      const aliceUuid = resolveStubUserId('alice');
      const bobUuid = resolveStubUserId('bob');
      await seedUser(adminPool, aliceUuid, `stub:${aliceUuid}`, 'Alice');
      await seedUser(adminPool, bobUuid, `stub:${bobUuid}`, 'Bob');

      const wsA = randomUUID();
      const wsB = randomUUID();
      await seedWorkspace(adminPool, wsA, 'Tenant A', `ws-a-${testDb.slice(-6)}`, [aliceUuid]);
      await seedWorkspace(adminPool, wsB, 'Tenant B', `ws-b-${testDb.slice(-6)}`, [bobUuid]);

      const pageA = randomUUID();
      const pageAEmpty = randomUUID();
      const pageBin = randomUUID();
      const pageAcl = randomUUID();
      const pageB = randomUUID();
      const pageConc = randomUUID();
      const pageConcEight = randomUUID();
      await seedPage(adminPool, wsA, pageA, 'Page A');
      await seedPage(adminPool, wsA, pageAEmpty, 'Page A Empty');
      await seedPage(adminPool, wsA, pageBin, 'Page Bin');
      await seedPage(adminPool, wsA, pageAcl, 'Page Acl');
      await seedPage(adminPool, wsB, pageB, 'Page B');
      await seedPage(adminPool, wsA, pageConc, 'Page Concurrent');
      await seedPage(adminPool, wsA, pageConcEight, 'Page Concurrent Eight');

      const store = createPostgresWorkspacePageStore({ pool: appPool, adminPool });
      const pageUpdatesStore = createPostgresPageUpdatesStore({ pool: appPool });
      const server1 = createApiServer({ store, pageUpdatesStore });
      httpServers.push(server1);
      const baseUrl = await listenOnLoopback(server1);

      const aliceToken = tokenFor('alice');
      const bobToken = tokenFor('bob');

      await t.test(
        'two separate requests allocate string seq 1 and 2 and replay honors cursors and limits',
        async () => {
          const p1 = await requestJson(baseUrl, aliceToken, 'POST', updatesPath(wsA, pageA), {
            update: Buffer.from('update-one').toString('base64'),
          });
          assert.equal(p1.status, 201);
          assert.equal(p1.headers.get('content-type'), 'application/json');
          assert.equal(p1.headers.get('cache-control'), 'no-store');
          const b1 = assertAppendShape(p1.json);
          assert.equal(b1.seq, '1');

          const p2 = await requestJson(baseUrl, aliceToken, 'POST', updatesPath(wsA, pageA), {
            update: Buffer.from('update-two').toString('base64'),
          });
          assert.equal(p2.status, 201);
          const b2 = assertAppendShape(p2.json);
          assert.equal(b2.seq, '2');
          assert.notEqual(b1.createdAt, '');

          const all = await requestJson(baseUrl, aliceToken, 'GET', updatesPath(wsA, pageA));
          assert.equal(all.status, 200);
          const allBody = assertReplayShape(all.json);
          assert.deepEqual(
            allBody.updates.map((item) => item.seq),
            ['1', '2'],
          );
          assert.deepEqual(
            allBody.updates.map((item) => item.update),
            [
              Buffer.from('update-one').toString('base64'),
              Buffer.from('update-two').toString('base64'),
            ],
          );
          assert.equal(allBody.nextAfterSeq, '2');

          const after1 = assertReplayShape(
            (await requestJson(baseUrl, aliceToken, 'GET', `${updatesPath(wsA, pageA)}?afterSeq=1`))
              .json,
          );
          assert.deepEqual(
            after1.updates.map((item) => item.seq),
            ['2'],
          );
          assert.equal(after1.nextAfterSeq, '2');

          const firstLimit = assertReplayShape(
            (await requestJson(baseUrl, aliceToken, 'GET', `${updatesPath(wsA, pageA)}?limit=1`))
              .json,
          );
          assert.deepEqual(
            firstLimit.updates.map((item) => item.seq),
            ['1'],
          );
          assert.equal(firstLimit.nextAfterSeq, '1');
          const nextLimit = assertReplayShape(
            (
              await requestJson(
                baseUrl,
                aliceToken,
                'GET',
                `${updatesPath(wsA, pageA)}?afterSeq=${firstLimit.nextAfterSeq}&limit=1`,
              )
            ).json,
          );
          assert.deepEqual(
            nextLimit.updates.map((item) => item.seq),
            ['2'],
          );
          assert.equal(nextLimit.nextAfterSeq, '2');

          const maxLimit = await requestJson(
            baseUrl,
            aliceToken,
            'GET',
            `${updatesPath(wsA, pageA)}?limit=2000`,
          );
          assert.equal(maxLimit.status, 200);

          const emptyDefault = await requestJson(
            baseUrl,
            aliceToken,
            'GET',
            updatesPath(wsA, pageAEmpty),
          );
          assert.equal(emptyDefault.status, 200);
          assert.deepEqual(JSON.parse(emptyDefault.text), { updates: [], nextAfterSeq: '0' });
          const emptyAfter5 = await requestJson(
            baseUrl,
            aliceToken,
            'GET',
            `${updatesPath(wsA, pageAEmpty)}?afterSeq=5`,
          );
          assert.deepEqual(JSON.parse(emptyAfter5.text), { updates: [], nextAfterSeq: '5' });
          assert.equal(await countDocRows(adminPool as Pool, wsA, pageA), 2);
        },
      );

      await t.test(
        'binary round-trip, duplicates, 1 MiB boundary pass and 400s write zero rows',
        async () => {
          const allBytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
          const oneMiB = Buffer.alloc(1_048_576, 0x7f);
          const first = await requestJson(baseUrl, aliceToken, 'POST', updatesPath(wsA, pageBin), {
            update: allBytes.toString('base64'),
          });
          const second = await requestJson(baseUrl, aliceToken, 'POST', updatesPath(wsA, pageBin), {
            update: allBytes.toString('base64'),
          });
          const third = await requestRaw(
            baseUrl,
            aliceToken,
            'POST',
            updatesPath(wsA, pageBin),
            JSON.stringify({
              update: oneMiB.toString('base64'),
              seq: '12345',
              workspaceId: wsB,
            }),
          );
          assert.equal(first.status, 201);
          assert.equal(second.status, 201);
          assert.equal(third.status, 201);
          assert.equal(assertAppendShape(first.json).seq, '1');
          assert.equal(assertAppendShape(second.json).seq, '2');
          assert.equal(assertAppendShape(third.json).seq, '3');

          const replay = assertReplayShape(
            (await requestJson(baseUrl, aliceToken, 'GET', `${updatesPath(wsA, pageBin)}?limit=10`))
              .json,
          );
          assert.equal(replay.updates.length, 3);
          assert.equal(replay.nextAfterSeq, '3');
          assert.equal(replay.updates[0]?.update, allBytes.toString('base64'));
          assert.equal(replay.updates[1]?.update, allBytes.toString('base64'));
          assert.equal(replay.updates[2]?.update, oneMiB.toString('base64'));
          const roundTripBytes = Buffer.from(replay.updates[2]?.update ?? '', 'base64');
          assert.equal(roundTripBytes.equals(oneMiB), true);
          assert.equal(replay.updates[2]?.update, oneMiB.toString('base64'));

          const rowsBefore = await countDocRows(adminPool as Pool, wsA, pageBin);
          assert.equal(rowsBefore, 3);

          const badBodies: unknown[] = [
            { update: Buffer.alloc(1_048_577, 1).toString('base64') },
            { update: Buffer.alloc(1_048_576 + 1024, 1).toString('base64') },
            { update: 'AB==' },
            { update: '!!!!' },
            { update: '' },
            {},
            { update: 42 },
          ];
          for (const body of badBodies) {
            const res = await requestJson(
              baseUrl,
              aliceToken,
              'POST',
              updatesPath(wsA, pageBin),
              body,
            );
            assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body).slice(0, 40)}`);
            assert.notEqual(res.status, 413);
            assertErrorEnvelope(res.json);
          }

          const badQueries = [
            'afterSeq=-1',
            'afterSeq=abc',
            'limit=0',
            'limit=2001',
            'afterSeq=',
            'limit=',
          ];
          for (const query of badQueries) {
            const res = await requestJson(
              baseUrl,
              aliceToken,
              'GET',
              `${updatesPath(wsA, pageBin)}?${query}`,
            );
            assert.equal(res.status, 400, `expected 400 for ${query}`);
            assert.equal(assertErrorEnvelope(res.json).code, 'invalid_query');
          }

          const overPagesLimit = await requestJson(
            baseUrl,
            aliceToken,
            'POST',
            `/v1/workspaces/${wsA}/pages`,
            { title: 'x'.repeat(1_048_576) },
          );
          assert.equal(overPagesLimit.status, 413);
          assert.equal(assertErrorEnvelope(overPagesLimit.json).code, 'payload_too_large');

          assert.equal(await countDocRows(adminPool as Pool, wsA, pageBin), rowsBefore);
        },
      );

      await t.test(
        'non-member, cross-workspace, and unauthenticated requests are denied with zero leaks',
        async () => {
          const victimBytes = Buffer.from('VICTIM-SECRET-PAGE-UPDATE-445566', 'utf8');
          const b64Victim = victimBytes.toString('base64');
          const bobBytes = Buffer.from('BOB-OWN-PAGE-MARKER-998877', 'utf8');
          const b64Bob = bobBytes.toString('base64');

          const seedAlice = await requestJson(
            baseUrl,
            aliceToken,
            'POST',
            updatesPath(wsA, pageAcl),
            {
              update: b64Victim,
            },
          );
          assert.equal(seedAlice.status, 201);
          const seedBob = await requestJson(baseUrl, bobToken, 'POST', updatesPath(wsB, pageB), {
            update: b64Bob,
          });
          assert.equal(seedBob.status, 201);

          const aliceCountBefore = await countDocRows(adminPool as Pool, wsA, pageAcl);
          const bobCountBefore = await countDocRows(adminPool as Pool, wsB, pageB);

          for (const method of ['GET', 'POST']) {
            const body = method === 'POST' ? { update: b64Victim } : undefined;
            const nonMember = await requestJson(
              baseUrl,
              bobToken,
              method,
              updatesPath(wsA, pageAcl),
              body,
            );
            assert.equal(nonMember.status, 404);
            assert.equal(assertErrorEnvelope(nonMember.json).code, 'workspace_not_found');
            assert.equal(nonMember.text.includes(b64Victim), false);
            assert.equal(nonMember.text.includes('VICTIM-SECRET'), false);

            const wrongWorkspacePage = await requestJson(
              baseUrl,
              aliceToken,
              method,
              updatesPath(wsA, pageB),
              body,
            );
            assert.equal(wrongWorkspacePage.status, 404);
            assert.equal(assertErrorEnvelope(wrongWorkspacePage.json).code, 'page_not_found');
            assert.equal(wrongWorkspacePage.text.includes(b64Bob), false);

            const aliceOnWsB = await requestJson(
              baseUrl,
              aliceToken,
              method,
              updatesPath(wsB, pageB),
              body,
            );
            assert.equal(aliceOnWsB.status, 404);
            assert.equal(assertErrorEnvelope(aliceOnWsB.json).code, 'workspace_not_found');
            assert.equal(aliceOnWsB.text.includes(b64Bob), false);

            const noAuth = await requestJson(
              baseUrl,
              undefined,
              method,
              updatesPath(wsA, pageAcl),
              body,
            );
            assert.equal(noAuth.status, 401);
            assert.equal(assertErrorEnvelope(noAuth.json).code, 'invalid_token');

            const badAuth = await requestJson(
              baseUrl,
              'Bearer garbage-token',
              method,
              updatesPath(wsA, pageAcl),
              body,
            );
            assert.equal(badAuth.status, 401);
          }

          assert.equal(await countDocRows(adminPool as Pool, wsA, pageAcl), aliceCountBefore);
          assert.equal(await countDocRows(adminPool as Pool, wsB, pageB), bobCountBefore);
          assert.equal(await countDocRows(adminPool as Pool, wsA, pageB), 0);

          const aliceView = assertReplayShape(
            (await requestJson(baseUrl, aliceToken, 'GET', updatesPath(wsA, pageAcl))).json,
          );
          assert.equal(aliceView.updates.length, 1);
          assert.equal(aliceView.updates[0]?.update, b64Victim);

          const bobOwnPost = await requestJson(baseUrl, bobToken, 'POST', updatesPath(wsB, pageB), {
            update: bobBytes.toString('base64'),
          });
          assert.equal(bobOwnPost.status, 201);
          assert.equal(assertAppendShape(bobOwnPost.json).seq, '2');
          const bobOwnGet = await requestJson(baseUrl, bobToken, 'GET', updatesPath(wsB, pageB));
          assert.equal(bobOwnGet.status, 200);
          assert.equal(assertReplayShape(bobOwnGet.json).updates.length, 2);
        },
      );

      await t.test(
        'concurrent single-row HTTP inserts allocate distinct sequential seq with no 22000 or 23505',
        async () => {
          const expected = new Map<string, string>();
          const path = updatesPath(wsA, pageConc);

          const pairs: [Buffer, Buffer][] = [
            [Buffer.from('conc-a-1'), Buffer.from('conc-b-1')],
            [Buffer.from('conc-a-2'), Buffer.from('conc-b-2')],
          ];
          for (const [index, pair] of pairs.entries()) {
            const [r1, r2] = await Promise.all([
              requestJson(baseUrl, aliceToken, 'POST', path, {
                update: pair[0].toString('base64'),
              }),
              requestJson(baseUrl, aliceToken, 'POST', path, {
                update: pair[1].toString('base64'),
              }),
            ]);
            assert.equal(r1.status, 201);
            assert.equal(r2.status, 201);
            const s1 = assertAppendShape(r1.json).seq;
            const s2 = assertAppendShape(r2.json).seq;
            assert.notEqual(s1, s2);
            assert.deepEqual(
              [Number(s1), Number(s2)].sort((a, b) => a - b),
              [index * 2 + 1, index * 2 + 2],
            );
            assert.equal(Math.abs(Number(s1) - Number(s2)), 1);
            expected.set(s1, pair[0].toString('base64'));
            expected.set(s2, pair[1].toString('base64'));
          }

          const replay = assertReplayShape(
            (await requestJson(baseUrl, aliceToken, 'GET', `${path}?afterSeq=0&limit=100`)).json,
          );
          assert.deepEqual(
            replay.updates.map((item) => item.seq),
            ['1', '2', '3', '4'],
          );
          for (const item of replay.updates) {
            assert.equal(expected.get(item.seq), item.update);
          }
          assert.equal(await countDocRows(adminPool as Pool, wsA, pageConc), 4);

          const eightPath = updatesPath(wsA, pageConcEight);
          const eightResults = await Promise.all(
            Array.from({ length: 8 }, (_, index) =>
              requestJson(baseUrl, aliceToken, 'POST', eightPath, {
                update: Buffer.from(`eight-${index}`).toString('base64'),
              }),
            ),
          );
          for (const res of eightResults) {
            assert.equal(res.status, 201);
          }
          const seqs = eightResults
            .map((res) => assertAppendShape(res.json).seq)
            .map((s) => Number(s))
            .sort((a, b) => a - b);
          assert.deepEqual(
            seqs,
            Array.from({ length: 8 }, (_, index) => index + 1),
          );
          assert.equal(await countDocRows(adminPool as Pool, wsA, pageConcEight), 8);
        },
      );

      await t.test(
        'runServer with DATABASE_URL uses Postgres RLS pool and persists into doc_updates',
        async () => {
          const signals = new EventEmitter();
          const stdout = new TextOutput();
          const stderr = new TextOutput();
          const env: Environment = {
            API_HOST: '127.0.0.1',
            API_PORT: '0',
            DATABASE_URL: appTestUrl,
            DATABASE_ADMIN_URL: adminTestUrl,
          };
          const done = runServer({ env, signals, stdout, stderr });
          void done.catch(() => undefined);
          const tracked = { signals, done };
          runningSignals.push(tracked);

          const runUrl = await waitForListening(stdout);
          const wsRes = await requestJson(runUrl, aliceToken, 'POST', '/v1/workspaces', {
            name: 'Run WS',
            slug: `run-ws-${randomUUID().slice(0, 8)}`,
          });
          assert.equal(wsRes.status, 201);
          const wsRunId = asRecord(wsRes.json)['id'];
          assert.equal(typeof wsRunId, 'string');
          const wsId = wsRunId as string;

          const pageRes = await requestJson(
            runUrl,
            aliceToken,
            'POST',
            `/v1/workspaces/${wsId}/pages`,
            { title: 'Run page' },
          );
          assert.equal(pageRes.status, 201);
          const pageRunId = asRecord(pageRes.json)['id'];
          assert.equal(typeof pageRunId, 'string');
          const pageId = pageRunId as string;

          const path = updatesPath(wsId, pageId);
          const bytes1 = Buffer.from('persisted-in-postgres-1', 'utf8');
          const bytes2 = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
          const r1 = await requestJson(runUrl, aliceToken, 'POST', path, {
            update: bytes1.toString('base64'),
          });
          const r2 = await requestJson(runUrl, aliceToken, 'POST', path, {
            update: bytes2.toString('base64'),
          });
          assert.equal(r1.status, 201);
          assert.equal(r2.status, 201);
          assert.equal(assertAppendShape(r1.json).seq, '1');
          assert.equal(assertAppendShape(r2.json).seq, '2');

          const replay = assertReplayShape(
            (await requestJson(runUrl, aliceToken, 'GET', path)).json,
          );
          assert.deepEqual(
            replay.updates.map((item) => item.update),
            [bytes1.toString('base64'), bytes2.toString('base64')],
          );
          assert.equal(replay.nextAfterSeq, '2');

          const direct = await (adminPool as Pool).query<{
            seq: string;
            update: Buffer;
          }>(
            'SELECT seq::text AS seq, update FROM doc_updates WHERE workspace_id = $1 AND page_id = $2 ORDER BY seq ASC',
            [wsId, pageId],
          );
          assert.equal(direct.rows.length, 2);
          assert.equal(direct.rows[0]?.seq, '1');
          assert.equal(direct.rows[1]?.seq, '2');
          const firstDbUpdate = direct.rows[0]?.update;
          const secondDbUpdate = direct.rows[1]?.update;
          assert.ok(firstDbUpdate !== undefined && secondDbUpdate !== undefined);
          assert.equal(Buffer.from(firstDbUpdate).toString('base64'), bytes1.toString('base64'));
          assert.equal(Buffer.from(secondDbUpdate).toString('base64'), bytes2.toString('base64'));

          signals.emit('SIGTERM');
          assert.equal(await done, 0);
          runningSignals.splice(runningSignals.indexOf(tracked), 1);
          assert.equal(stderr.text, '');
          await assert.rejects(fetch(`${runUrl}/v1/health`));
        },
      );

      await t.test(
        'runtime left migrations, tables, triggers, and forced RLS untouched (no API DDL)',
        async () => {
          const afterTables = (
            await (adminPool as Pool).query<{ tablename: string }>(
              'SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename',
              ['public'],
            )
          ).rows.map((row) => row.tablename);
          assert.deepEqual(afterTables, baselineTables);
          assert.equal(
            await countFor(
              adminPool as Pool,
              'SELECT count(*)::int AS count FROM pg_trigger WHERE NOT tgisinternal',
            ),
            baselineTriggers,
          );
          const forcedRls = await countFor(
            adminPool as Pool,
            "SELECT count(*)::int AS count FROM pg_class WHERE relname = 'doc_updates' AND relrowsecurity AND relforcerowsecurity",
          );
          assert.equal(forcedRls, 1);
          assert.deepEqual(poolErrors, []);
        },
      );
    } catch (error) {
      bodyFailed = true;
      throw error;
    } finally {
      const cleanupErrors: unknown[] = [];
      for (const item of runningSignals.splice(0)) {
        try {
          item.signals.emit('SIGTERM');
        } catch (error) {
          cleanupErrors.push(error);
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            item.done.catch((error: unknown) => {
              cleanupErrors.push(error);
            }),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 10_000);
            }),
          ]);
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        }
      }
      for (const srv of httpServers.splice(0)) {
        try {
          await closeHttpServer(srv);
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      for (const pool of [appPool, adminPool]) {
        if (pool !== undefined) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              pool.end().catch((error: unknown) => {
                cleanupErrors.push(error);
              }),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, 5_000);
              }),
            ]);
          } finally {
            if (timer !== undefined) {
              clearTimeout(timer);
            }
          }
        }
      }
      try {
        if (createdDb) {
          try {
            await waitForZeroBackends(maintenancePool, testDb);
          } catch {
            // DROP DATABASE ... WITH (FORCE) below still terminates leftover backends.
          }
          try {
            await maintenancePool.query(`DROP DATABASE IF EXISTS "${testDb}" WITH (FORCE)`);
            assert.equal(
              await countFor(
                maintenancePool,
                'SELECT count(*)::int AS count FROM pg_database WHERE datname = $1',
                [testDb],
              ),
              0,
              'temporary test database must be dropped',
            );
          } catch (error) {
            cleanupErrors.push(error);
          }
        }
      } finally {
        try {
          await maintenancePool.end();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (!bodyFailed && cleanupErrors.length > 0) {
        throw new AggregateError(cleanupErrors, 'Integration cleanup failed');
      }
    }
  },
);

test(
  'a replay stops at 8 MiB of updates and says that more follow',
  { timeout: 180_000 },
  async () => {
    const adminUrl = requireEnv('DATABASE_ADMIN_URL');
    const testDb = `notnote_api_upd_it_${randomBytes(6).toString('hex')}`;
    const maintenancePool = new Pool({ connectionString: adminUrl, max: 1 });
    const pools: Pool[] = [];
    const poolErrors: Error[] = [];
    let server: Server | undefined;
    try {
      await maintenancePool.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
      const openPool = (url: string): Pool => {
        const pool = new Pool({ connectionString: withDatabaseName(url, testDb), max: 2 });
        // Dropping the database can cut a connection that is still closing.
        pool.on('error', (error: Error) => poolErrors.push(error));
        pools.push(pool);
        return pool;
      };
      const adminPool = openPool(adminUrl);
      const pool = openPool(requireEnv('DATABASE_URL'));
      await applyMigrations(adminPool);
      const alice = resolveStubUserId('alice');
      const [ws, large, small, huge] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await seedUser(adminPool, alice, 'stub:alice', 'Alice');
      await seedWorkspace(adminPool, ws, 'Large', 'large-replies', [alice]);
      for (const pageId of [large, small, huge]) await seedPage(adminPool, ws, pageId, 'Page');
      const append = (pageId: string, update: Buffer) =>
        adminPool.query(
          'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3)',
          [ws, pageId, update],
        );
      const rows = Array.from({ length: 10 }, () => randomBytes(1_048_576));
      for (const row of rows) await append(large, row);
      for (let index = 0; index < 5; index += 1) await append(small, Buffer.from([index]));
      // Live sync has its own limit, so a row can be larger than an update of this API.
      await append(huge, randomBytes(9 * 1_048_576));
      await append(huge, Buffer.from('after'));

      const pageUpdatesStore = createPostgresPageUpdatesStore({ pool });
      const store = createPostgresWorkspacePageStore({ pool, adminPool });
      server = createApiServer({ store, pageUpdatesStore });
      const baseUrl = await listenOnLoopback(server);
      const get = (pageId: string, query: string) =>
        requestJson(baseUrl, tokenFor('alice'), 'GET', `${updatesPath(ws, pageId)}?${query}`);
      const read = async (pageId: string, query: string) => {
        const res = await get(pageId, `partial=true&${query}`);
        assert.equal(res.status, 200);
        const { hasMore, ...rest } = asRecord(res.json);
        return { hasMore, ...assertReplayShape(rest) };
      };

      const collected: string[] = [];
      let afterSeq = '0';
      let requests = 0;
      for (let hasMore: unknown = true; hasMore === true; requests += 1) {
        const reply = await read(large, `afterSeq=${afterSeq}`);
        collected.push(...reply.updates.map(({ update }) => update));
        afterSeq = reply.nextAfterSeq;
        hasMore = reply.hasMore;
      }
      assert.equal(requests, 2);
      assert.deepEqual(
        collected,
        rows.map((row) => row.toString('base64')),
      );

      const refused = await get(large, 'limit=500');
      assert.equal(refused.status, 413);
      assert.equal(assertErrorEnvelope(refused.json).code, 'payload_too_large');
      assert.equal(assertReplayShape((await get(large, 'limit=8')).json).updates.length, 8);
      assert.equal(assertReplayShape((await get(large, 'afterSeq=5')).json).updates.length, 5);

      const summary = async (pageId: string, query: string) => {
        const { updates, nextAfterSeq, hasMore } = await read(pageId, query);
        return [updates.length, nextAfterSeq, hasMore];
      };
      assert.deepEqual(await summary(small, 'limit=4'), [4, '4', true]);
      assert.deepEqual(await summary(small, 'limit=5'), [5, '5', false]);
      assert.deepEqual(await summary(small, 'afterSeq=9223372036854775807&limit=1'), [
        0,
        '9223372036854775807',
        false,
      ]);
      assert.deepEqual(await summary(huge, ''), [1, '1', true]);
      assert.deepEqual(await summary(huge, 'afterSeq=1'), [1, '2', false]);

      const sent = await adminPool.query(SELECT_PAGE_UPDATES_SQL, [ws, large, '0', 500]);
      assert.equal(sent.rows.length, 8, 'the database itself must apply the budget');
      assert.deepEqual(poolErrors, []);
    } finally {
      if (server !== undefined) await closeHttpServer(server);
      for (const pool of pools) await pool.end();
      await maintenancePool.query(`DROP DATABASE IF EXISTS "${testDb}" WITH (FORCE)`);
      await maintenancePool.end();
    }
  },
);
