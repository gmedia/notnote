import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { applyMigrations } from '@notnote/db-engine';
import { Pool } from 'pg';
import {
  resolveStubUserId,
  runServer,
  type Environment,
  type SignalSource,
} from '../dist/index.js';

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

async function requestJson(
  baseUrl: string,
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
) {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers['authorization'] = token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: response.status, headers: response.headers, text, json };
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
    if (count === 0) return;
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
    if (match?.[1] !== undefined) return match[1];
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for runServer to print Listening URL');
}

function versionsPath(workspaceId: string, pageId: string): string {
  return `/v1/workspaces/${workspaceId}/pages/${pageId}/versions`;
}

function tokenFor(raw: string): string {
  return `Bearer stub:${raw}`;
}

test(
  'page version history over migrated Postgres with RLS, dedupe and page grants',
  { timeout: 180_000 },
  async () => {
    const baseAppUrl = requireEnv('DATABASE_URL');
    const baseAdminUrl = requireEnv('DATABASE_ADMIN_URL');
    const testDb = `notnote_api_versions_it_${randomBytes(6).toString('hex')}`;
    assert.match(testDb, /^notnote_api_versions_it_[0-9a-f]{12}$/);
    const adminTestUrl = withDatabaseName(baseAdminUrl, testDb);
    const appTestUrl = withDatabaseName(baseAppUrl, testDb);

    const maintenancePool = new Pool({ connectionString: baseAdminUrl, max: 1 });
    const poolErrors: Error[] = [];
    maintenancePool.on('error', (error: Error) => poolErrors.push(error));
    let adminPool: Pool | undefined;
    let appPool: Pool | undefined;
    let createdDb = false;
    let bodyFailed = false;
    const signals = new EventEmitter();
    let runDone: Promise<number> | undefined;
    const stderr = new TextOutput();

    try {
      await maintenancePool.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
      createdDb = true;
      adminPool = new Pool({ connectionString: adminTestUrl, max: 4 });
      appPool = new Pool({ connectionString: appTestUrl, max: 4 });
      adminPool.on('error', (error: Error) => poolErrors.push(error));
      appPool.on('error', (error: Error) => poolErrors.push(error));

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
        can_insert: boolean;
        can_update: boolean;
        can_delete: boolean;
      }>(
        "SELECT current_user, r.rolsuper, r.rolbypassrls, has_table_privilege(current_user, 'public.page_versions', 'SELECT') AS can_select, has_table_privilege(current_user, 'public.page_versions', 'INSERT') AS can_insert, has_table_privilege(current_user, 'public.page_versions', 'UPDATE') AS can_update, has_table_privilege(current_user, 'public.page_versions', 'DELETE') AS can_delete FROM pg_roles r WHERE r.rolname = current_user",
      );
      assert.deepEqual(roleCheck.rows[0], {
        current_user: 'notnote_app',
        rolsuper: false,
        rolbypassrls: false,
        can_select: true,
        can_insert: true,
        can_update: false,
        can_delete: false,
      });
      const forcedRls = await countFor(
        adminPool,
        "SELECT count(*)::int AS count FROM pg_class WHERE relname = 'page_versions' AND relrowsecurity AND relforcerowsecurity",
      );
      assert.equal(forcedRls, 1);

      const out = new TextOutput();
      const env: Environment = {
        API_HOST: '127.0.0.1',
        API_PORT: '0',
        DATABASE_URL: appTestUrl,
        DATABASE_ADMIN_URL: adminTestUrl,
      };
      runDone = runServer({
        env,
        signals: signals as unknown as SignalSource,
        stdout: out,
        stderr,
      });
      void runDone.catch(() => undefined);
      const baseUrl = await waitForListening(out);

      const aliceToken = tokenFor('alice');
      const bobToken = tokenFor('bob');
      const alice = resolveStubUserId('alice');
      const bob = resolveStubUserId('bob');

      const wsRes = await requestJson(baseUrl, aliceToken, 'POST', '/v1/workspaces', {
        name: 'Versions IT',
        slug: `versions-it-${randomBytes(4).toString('hex')}`,
      });
      assert.equal(wsRes.status, 201);
      const wsId = asRecord(wsRes.json)['id'];
      assert.equal(typeof wsId, 'string');
      const ws = wsId as string;
      const pageRes = await requestJson(baseUrl, aliceToken, 'POST', `/v1/workspaces/${ws}/pages`, {
        title: 'Versioned page',
      });
      assert.equal(pageRes.status, 201);
      const pageIdValue = asRecord(pageRes.json)['id'];
      assert.equal(typeof pageIdValue, 'string');
      const pageId = pageIdValue as string;
      const path = versionsPath(ws, pageId);

      const bytes1 = Buffer.from([0x00, 0x01, 0x02, 0xff]);
      const bytes2 = Buffer.from('version-two-snapshot-bytes');
      const b64One = bytes1.toString('base64');
      const b64Two = bytes2.toString('base64');

      const create1 = await requestJson(baseUrl, aliceToken, 'POST', path, { snapshot: b64One });
      assert.equal(create1.status, 201);
      assert.equal(create1.headers.get('cache-control'), 'no-store');
      const v1 = asRecord(create1.json);
      assert.deepEqual(Object.keys(v1).sort(), [
        'byteSize',
        'createdAt',
        'createdBy',
        'id',
        'version',
      ]);
      assert.equal(v1['version'], '1');
      assert.equal(v1['byteSize'], bytes1.length);
      assert.equal(v1['createdBy'], alice);
      const v1Id = v1['id'];
      assert.equal(typeof v1Id, 'string');

      const create2 = await requestJson(baseUrl, aliceToken, 'POST', path, { snapshot: b64Two });
      assert.equal(create2.status, 201);
      const v2 = asRecord(create2.json);
      assert.equal(v2['version'], '2');
      assert.equal(v2['byteSize'], bytes2.length);
      assert.equal(v2['createdBy'], alice);
      const v2Id = v2['id'];
      assert.equal(typeof v2Id, 'string');

      const stored = await adminPool.query<{
        id: string;
        version: string;
        snapshot: Buffer;
        sha256: string;
        created_by: string | null;
        created_at: Date;
      }>(
        'SELECT id, version::text AS version, snapshot, sha256, created_by, created_at FROM page_versions WHERE workspace_id = $1 AND page_id = $2 ORDER BY version ASC',
        [ws, pageId],
      );
      assert.equal(stored.rows.length, 2);
      assert.equal(stored.rows[0]?.version, '1');
      assert.equal(stored.rows[1]?.version, '2');
      assert.ok(Buffer.from(stored.rows[0]?.snapshot ?? Buffer.alloc(0)).equals(bytes1));
      assert.ok(Buffer.from(stored.rows[1]?.snapshot ?? Buffer.alloc(0)).equals(bytes2));
      assert.equal(stored.rows[0]?.sha256, createHash('sha256').update(bytes1).digest('hex'));
      assert.equal(stored.rows[1]?.sha256, createHash('sha256').update(bytes2).digest('hex'));
      assert.equal(stored.rows[0]?.created_by?.toLowerCase(), alice);
      assert.equal(stored.rows[1]?.created_by?.toLowerCase(), alice);
      assert.ok(stored.rows[0]?.created_at instanceof Date);
      assert.ok(stored.rows[1]?.created_at instanceof Date);
      assert.ok(
        (stored.rows[0]?.created_at.getTime() ?? 0) <= (stored.rows[1]?.created_at.getTime() ?? 0),
      );

      const dedupe = await requestJson(baseUrl, aliceToken, 'POST', path, { snapshot: b64Two });
      assert.equal(dedupe.status, 200);
      assert.equal(dedupe.headers.get('cache-control'), 'no-store');
      assert.deepEqual(asRecord(dedupe.json), v2);
      assert.equal(
        await countFor(
          adminPool,
          'SELECT count(*)::int AS count FROM page_versions WHERE workspace_id = $1 AND page_id = $2',
          [ws, pageId],
        ),
        2,
      );

      const listed = await requestJson(baseUrl, aliceToken, 'GET', path);
      assert.equal(listed.status, 200);
      assert.equal(listed.headers.get('cache-control'), 'no-store');
      const listBody = asRecord(listed.json);
      assert.deepEqual(Object.keys(listBody).sort(), ['hasMore', 'versions']);
      assert.equal(listBody['hasMore'], false);
      const versions = (listBody['versions'] as unknown[]).map(asRecord);
      assert.deepEqual(
        versions.map((item) => item['version']),
        ['2', '1'],
      );
      assert.deepEqual(
        versions.map((item) => item['id']),
        [v2Id, v1Id],
      );
      assert.equal(listed.text.includes(b64Two), false, 'list must not include snapshots');
      assert.equal(listed.text.includes(b64One), false, 'list must not include snapshots');

      const limited = asRecord(
        (await requestJson(baseUrl, aliceToken, 'GET', `${path}?limit=1`)).json,
      );
      assert.equal(limited['hasMore'], true);
      assert.deepEqual(
        (limited['versions'] as unknown[]).map((item) => asRecord(item)['version']),
        ['2'],
      );
      const badLimit = await requestJson(baseUrl, aliceToken, 'GET', `${path}?limit=201`);
      assert.equal(badLimit.status, 400);
      assert.equal(assertErrorEnvelope(badLimit.json).code, 'invalid_query');

      const got = await requestJson(baseUrl, aliceToken, 'GET', `${path}/${String(v1Id)}`);
      assert.equal(got.status, 200);
      assert.equal(got.headers.get('cache-control'), 'no-store');
      const gotBody = asRecord(got.json);
      assert.equal(gotBody['id'], v1Id);
      assert.equal(gotBody['version'], '1');
      assert.equal(gotBody['snapshot'], b64One);
      assert.equal(gotBody['byteSize'], bytes1.length);
      assert.equal(gotBody['createdBy'], alice);

      const missingVersion = await requestJson(
        baseUrl,
        aliceToken,
        'GET',
        `${path}/${randomUUID()}`,
      );
      assert.equal(missingVersion.status, 404);
      assert.equal(assertErrorEnvelope(missingVersion.json).code, 'page_version_not_found');

      const noAuth = await requestJson(baseUrl, undefined, 'GET', path);
      assert.equal(noAuth.status, 401);
      assert.equal(assertErrorEnvelope(noAuth.json).code, 'invalid_token');

      // Bob is not a member yet and must not learn anything about tenant A's versions.
      for (const [method, target, body] of [
        ['GET', path, undefined],
        ['GET', `${path}/${String(v1Id)}`, undefined],
        ['POST', path, { snapshot: Buffer.from('bob-attempt').toString('base64') }],
      ] as const) {
        const res = await requestJson(baseUrl, bobToken, method, target, body);
        assert.equal(res.status, 404);
        assert.equal(assertErrorEnvelope(res.json).code, 'workspace_not_found');
        assert.equal(res.text.includes(b64One), false);
        assert.equal(res.text.includes('bob-attempt'), false);
      }

      // Provision Bob by letting him create his own workspace, then add him to tenant A.
      const bobWs = await requestJson(baseUrl, bobToken, 'POST', '/v1/workspaces', {
        name: 'Bob WS',
        slug: `bob-ws-${randomBytes(4).toString('hex')}`,
      });
      assert.equal(bobWs.status, 201);
      const addBob = await requestJson(
        baseUrl,
        aliceToken,
        'POST',
        `/v1/workspaces/${ws}/members`,
        { userId: bob },
      );
      assert.equal(addBob.status, 201);

      const grantRead = await requestJson(
        baseUrl,
        aliceToken,
        'PUT',
        `/v1/workspaces/${ws}/pages/${pageId}/grants/${bob}`,
        { level: 'read' },
      );
      assert.equal(grantRead.status, 200);

      const bobList = await requestJson(baseUrl, bobToken, 'GET', path);
      assert.equal(bobList.status, 200);
      assert.equal(asRecord(bobList.json)['hasMore'], false);
      assert.deepEqual(
        (asRecord(bobList.json)['versions'] as unknown[]).map((item) => asRecord(item)['version']),
        ['2', '1'],
      );
      const bobGet = await requestJson(baseUrl, bobToken, 'GET', `${path}/${String(v1Id)}`);
      assert.equal(bobGet.status, 200);
      assert.equal(asRecord(bobGet.json)['snapshot'], b64One);
      const bobCreateDenied = await requestJson(baseUrl, bobToken, 'POST', path, {
        snapshot: Buffer.from('bob-read-attempt').toString('base64'),
      });
      assert.equal(bobCreateDenied.status, 403);
      assert.deepEqual(bobCreateDenied.json, { error: 'forbidden' });
      assert.equal(bobCreateDenied.text.includes(b64One), false);
      assert.equal(
        await countFor(
          adminPool,
          'SELECT count(*)::int AS count FROM page_versions WHERE workspace_id = $1 AND page_id = $2',
          [ws, pageId],
        ),
        2,
      );

      const grantEdit = await requestJson(
        baseUrl,
        aliceToken,
        'PUT',
        `/v1/workspaces/${ws}/pages/${pageId}/grants/${bob}`,
        { level: 'edit' },
      );
      assert.equal(grantEdit.status, 200);
      const bytes3 = Buffer.from('bob-edit-snapshot');
      const bobCreate = await requestJson(baseUrl, bobToken, 'POST', path, {
        snapshot: bytes3.toString('base64'),
      });
      assert.equal(bobCreate.status, 201);
      const v3 = asRecord(bobCreate.json);
      assert.equal(v3['version'], '3');
      assert.equal(v3['createdBy'], bob);
      const bobRow = await adminPool.query<{ created_by: string | null; snapshot: Buffer }>(
        'SELECT created_by, snapshot FROM page_versions WHERE workspace_id = $1 AND page_id = $2 AND version = 3',
        [ws, pageId],
      );
      assert.equal(bobRow.rows.length, 1);
      assert.equal(bobRow.rows[0]?.created_by?.toLowerCase(), bob);
      assert.ok(Buffer.from(bobRow.rows[0]?.snapshot ?? Buffer.alloc(0)).equals(bytes3));
      assert.equal(
        await countFor(
          adminPool,
          'SELECT count(*)::int AS count FROM page_versions WHERE workspace_id = $1 AND page_id = $2',
          [ws, pageId],
        ),
        3,
      );

      // RLS fails closed without the workspace GUC and shows only the selected tenant with it.
      assert.equal(await countFor(appPool, 'SELECT count(*)::int AS count FROM page_versions'), 0);
      const rlsClient = await appPool.connect();
      try {
        await rlsClient.query('BEGIN');
        await rlsClient.query("SELECT set_config('app.workspace_id', $1, true)", [ws]);
        const ownCount = await rlsClient.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM page_versions',
        );
        assert.equal(ownCount.rows[0]?.count, 3);
        await rlsClient.query('ROLLBACK');
        await rlsClient.query('BEGIN');
        await rlsClient.query("SELECT set_config('app.workspace_id', $1, true)", [randomUUID()]);
        const otherCount = await rlsClient.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM page_versions',
        );
        assert.equal(otherCount.rows[0]?.count, 0);
        await rlsClient.query('ROLLBACK');
      } finally {
        rlsClient.release();
      }

      // Deleting the page cascades its versions.
      await adminPool.query('DELETE FROM pages WHERE workspace_id = $1 AND id = $2', [ws, pageId]);
      assert.equal(
        await countFor(
          adminPool,
          'SELECT count(*)::int AS count FROM page_versions WHERE workspace_id = $1 AND page_id = $2',
          [ws, pageId],
        ),
        0,
      );

      signals.emit('SIGTERM');
      assert.equal(await runDone, 0);
      runDone = undefined;
      assert.equal(stderr.text, '');
      assert.deepEqual(poolErrors, []);
    } catch (error) {
      bodyFailed = true;
      throw error;
    } finally {
      const cleanupErrors: unknown[] = [];
      if (runDone !== undefined) {
        try {
          signals.emit('SIGTERM');
        } catch (error) {
          cleanupErrors.push(error);
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            runDone.catch((error: unknown) => {
              cleanupErrors.push(error);
            }),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 10_000);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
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
            if (timer !== undefined) clearTimeout(timer);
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
