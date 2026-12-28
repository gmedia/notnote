import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import test from 'node:test';
import { applyMigrations, withWorkspaceTransaction } from '@notnote/db-engine';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import {
  createApiServer,
  createPostgresSyntheticImportService,
  createPostgresWorkspacePageStore,
  resolveStubUserId,
  runServer,
  type Environment,
  type SignalSource,
} from '../dist/index.js';
import {
  INSERT_MEMBER_IF_ABSENT_SQL,
  RESET_APP_ROLE_SQL,
  SET_APP_ROLE_SQL,
} from '../dist/postgres-store.js';

const ALICE_UUID = 'fb197f7b-e3bd-8f8a-a050-9efd778686b4';
const CORS_ORIGIN = 'http://web.local.test';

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

interface PageShape {
  id: string;
  title: string;
  parentId: string | null;
  kind: string;
}

interface WorkspaceShape {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
}

function tokenFor(raw: string): string {
  return `Bearer stub:${raw}`;
}

async function requestJson(
  baseUrl: string,
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const headers: Record<string, string> = { ...extraHeaders };
  if (token !== undefined) {
    headers['authorization'] = token;
  }
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: response.status, headers: response.headers, text, json };
}

function assertPageShape(value: unknown): PageShape {
  assert.ok(typeof value === 'object' && value !== null);
  const keys = Object.keys(value).sort();
  assert.deepEqual(keys, ['id', 'kind', 'parentId', 'title']);
  const page = value as PageShape;
  assert.equal(typeof page.id, 'string');
  assert.equal(typeof page.title, 'string');
  assert.ok(page.parentId === null || typeof page.parentId === 'string');
  assert.ok(page.kind === 'page' || page.kind === 'database_row');
  return page;
}

async function insertUser(pool: Pool, id: string, subject: string, name: string): Promise<void> {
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

function assertGraphAcyclic(parentById: ReadonlyMap<string, string | null>, label: string): void {
  for (const [startId] of parentById) {
    const seen = new Set<string>();
    let current = parentById.get(startId) ?? null;
    while (current !== null) {
      assert.equal(seen.has(current), false, `${label}: cycle reached ${current}`);
      seen.add(current);
      current = parentById.get(current) ?? null;
    }
  }
}

test(
  'workspace and page REST API over migrated Postgres with RLS',
  { timeout: 180_000 },
  async (t) => {
    const baseAppUrl = requireEnv('DATABASE_URL');
    const baseAdminUrl = requireEnv('DATABASE_ADMIN_URL');

    const testDb = `notnote_api_it_${randomBytes(6).toString('hex')}`;
    assert.match(testDb, /^notnote_api_it_[0-9a-f]{12}$/);

    const maintenancePool = new Pool({ connectionString: baseAdminUrl, max: 1 });
    const poolErrors: Error[] = [];
    maintenancePool.on('error', (err: Error) => poolErrors.push(err));

    let adminPool: Pool | undefined;
    let appPool: Pool | undefined;
    let singlePool: Pool | undefined;
    const extraPools: Pool[] = [];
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
      appPool = new Pool({ connectionString: appTestUrl, max: 4 });
      adminPool.on('error', (err: Error) => poolErrors.push(err));
      appPool.on('error', (err: Error) => poolErrors.push(err));

      const applied = await applyMigrations(adminPool);
      assert.ok(applied.includes('0001'), '0001 schema migration applied');

      const uA = randomUUID();
      const uB = randomUUID();
      await insertUser(adminPool, uA, `stub:${uA}`, 'User A');
      await insertUser(adminPool, uB, `stub:${uB}`, 'User B');
      await insertUser(adminPool, ALICE_UUID, 'stub:alice', 'Alice Mapped');
      assert.equal(resolveStubUserId('alice'), ALICE_UUID);

      const w0Id = randomUUID();
      const w2Id = randomUUID();
      await seedWorkspace(adminPool, w0Id, 'Seeded W0', `seed-w0-${w0Id.slice(0, 8)}`, [uA]);

      const expectedTableRows = await adminPool.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
      );
      const expectedTables = expectedTableRows.rows.map((row) => row.tablename);
      const expectedTriggerRows = await adminPool.query<{ count: string }>(
        'SELECT count(*)::int AS count FROM pg_trigger WHERE NOT tgisinternal',
      );
      const expectedTriggers = Number(expectedTriggerRows.rows[0]?.count);
      const expectedMigrationRows = await adminPool.query<{ version: string }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      );
      const expectedVersions = expectedMigrationRows.rows.map((row) => row.version);
      assert.deepEqual(expectedVersions, [...applied].sort());

      const assertExactSchemaV0Objects = async () => {
        const tables = await adminPool!.query<{ tablename: string }>(
          "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
        );
        assert.deepEqual(
          tables.rows.map((row) => row.tablename),
          expectedTables,
          'only baseline migrated tables exist (zero API-created tables)',
        );
        const triggers = await adminPool!.query<{ count: string }>(
          'SELECT count(*)::int AS count FROM pg_trigger WHERE NOT tgisinternal',
        );
        assert.equal(
          Number(triggers.rows[0]?.count),
          expectedTriggers,
          'zero API-created triggers',
        );
        const migrations = await adminPool!.query<{ version: string }>(
          'SELECT version FROM schema_migrations ORDER BY version',
        );
        assert.deepEqual(
          migrations.rows.map((row) => row.version),
          expectedVersions,
        );
      };
      await assertExactSchemaV0Objects();

      await t.test(
        'runtime role is notnote_app with NOBYPASSRLS and least privileges',
        async () => {
          const role = await appPool!.query<{
            current_user: string;
            rolsuper: boolean;
            rolbypassrls: boolean;
          }>(
            'SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
          );
          assert.equal(role.rows[0]?.current_user, 'notnote_app');
          assert.equal(role.rows[0]?.rolsuper, false);
          assert.equal(role.rows[0]?.rolbypassrls, false);

          const owners = await appPool!.query<{ tablename: string; tableowner: string }>(
            "SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('workspaces', 'pages')",
          );
          assert.equal(owners.rows.length, 2);
          for (const row of owners.rows) {
            assert.notEqual(row.tableowner, 'notnote_app');
          }

          const privs = await appPool!.query<{
            users_insert: boolean;
            ws_select: boolean;
            ws_insert: boolean;
            pages_update: boolean;
            pages_delete: boolean;
          }>(
            "SELECT has_table_privilege(current_user, 'users', 'INSERT') AS users_insert, has_table_privilege(current_user, 'workspaces', 'SELECT') AS ws_select, has_table_privilege(current_user, 'workspaces', 'INSERT') AS ws_insert, has_table_privilege(current_user, 'pages', 'UPDATE') AS pages_update, has_table_privilege(current_user, 'pages', 'DELETE') AS pages_delete",
          );
          assert.deepEqual(privs.rows[0], {
            users_insert: false,
            ws_select: true,
            ws_insert: true,
            pages_update: true,
            pages_delete: true,
          });
        },
      );

      await seedWorkspace(adminPool, w2Id, 'Seeded W2', `seed-w2-${w2Id.slice(0, 8)}`, [uA]);

      const seededW2PageId = randomUUID();
      const seededW2DeleteId = randomUUID();
      await adminPool.query(
        "INSERT INTO pages (workspace_id, id, title, parent_id, kind) VALUES ($1, $2, 'W2-trigger-root', NULL, 'page'), ($1, $3, 'W2-trigger-leaf', NULL, 'page')",
        [w2Id, seededW2PageId, seededW2DeleteId],
      );

      const mainStore = createPostgresWorkspacePageStore({
        pool: appPool,
        adminPool,
      });
      const server = createApiServer({ store: mainStore, corsOrigin: CORS_ORIGIN });
      httpServers.push(server);
      const baseUrl = await listenOnLoopback(server);

      const tokenA = tokenFor(uA);
      const tokenB = tokenFor(uB);
      const tokenAlice = tokenFor('alice');

      let wsAId = '';
      let wsBId = '';

      await t.test(
        'stub auth enforcement, UUID mapping, and automatic user bootstrap',
        async () => {
          const pagesBefore = await countFor(
            adminPool!,
            'SELECT count(*)::int AS count FROM pages',
          );
          const protectedCalls = [
            { method: 'GET', path: '/v1/workspaces' },
            {
              method: 'POST',
              path: '/v1/workspaces',
              body: { name: 'Bad', slug: `bad-${randomUUID()}` },
            },
            { method: 'GET', path: `/v1/workspaces/${w0Id}/pages` },
            { method: 'POST', path: `/v1/workspaces/${w0Id}/pages`, body: { title: 'Bad' } },
            { method: 'PATCH', path: `/v1/pages/${randomUUID()}`, body: { title: 'Bad' } },
            { method: 'DELETE', path: `/v1/pages/${randomUUID()}` },
          ];
          for (const call of protectedCalls) {
            for (const badToken of [
              undefined,
              'Bearer plain-no-prefix',
              'Basic abc',
              'Bearer STUB:x',
            ]) {
              const res = await requestJson(baseUrl, badToken, call.method, call.path, call.body);
              assert.equal(res.status, 401);
              assert.equal(res.headers.get('www-authenticate'), 'Bearer');
              assert.equal((res.json as { error: { code: string } }).error.code, 'invalid_token');
            }
          }
          assert.equal(
            await countFor(adminPool!, 'SELECT count(*)::int AS count FROM pages'),
            pagesBefore,
          );

          const aliceSlug = `alice-ws-${randomBytes(4).toString('hex')}`;
          const aliceWs = await requestJson(baseUrl, tokenAlice, 'POST', '/v1/workspaces', {
            name: 'Alice Space',
            slug: aliceSlug,
          });
          assert.equal(aliceWs.status, 201);
          const aliceWsId = (aliceWs.json as WorkspaceShape).id;
          assert.equal(
            await countFor(
              adminPool!,
              'SELECT count(*)::int AS count FROM memberships WHERE workspace_id = $1 AND user_id = $2',
              [aliceWsId, ALICE_UUID],
            ),
            1,
          );

          const untouchedSubject = `never-created-${randomBytes(6).toString('hex')}`;
          const untouchedList = await requestJson(
            baseUrl,
            tokenFor(untouchedSubject),
            'GET',
            '/v1/workspaces',
          );
          assert.equal(untouchedList.status, 200);
          assert.deepEqual(untouchedList.json, []);
          assert.equal(
            await countFor(
              adminPool!,
              'SELECT count(*)::int AS count FROM users WHERE oidc_subject = $1',
              [`stub:${resolveStubUserId(untouchedSubject)}`],
            ),
            0,
            'GET /v1/workspaces never inserts users rows',
          );

          const bootstrapSubject = `bootstrap-${randomBytes(6).toString('hex')}`;
          const bootstrapUserId = resolveStubUserId(bootstrapSubject);
          const boot1 = await requestJson(
            baseUrl,
            tokenFor(bootstrapSubject),
            'POST',
            '/v1/workspaces',
            { name: 'Bootstrapped Space 1', slug: `boot1-${randomBytes(4).toString('hex')}` },
          );
          assert.equal(boot1.status, 201);
          const bootWs1Id = (boot1.json as WorkspaceShape).id;
          const boot2 = await requestJson(
            baseUrl,
            tokenFor(bootstrapSubject),
            'POST',
            '/v1/workspaces',
            { name: 'Bootstrapped Space 2', slug: `boot2-${randomBytes(4).toString('hex')}` },
          );
          assert.equal(boot2.status, 201, 'repeated provisioning is idempotent');
          assert.equal(
            await countFor(
              adminPool!,
              'SELECT count(*)::int AS count FROM users WHERE id = $1 AND oidc_subject = $2',
              [bootstrapUserId, `stub:${bootstrapUserId}`],
            ),
            1,
          );
          assert.equal(
            await countFor(
              adminPool!,
              'SELECT count(*)::int AS count FROM memberships WHERE user_id = $1 AND workspace_id = ANY($2::uuid[])',
              [bootstrapUserId, [bootWs1Id, (boot2.json as WorkspaceShape).id]],
            ),
            2,
          );

          const wsA = await requestJson(baseUrl, tokenA, 'POST', '/v1/workspaces', {
            name: 'Alpha Team',
            slug: `alpha-${randomBytes(4).toString('hex')}`,
          });
          assert.equal(wsA.status, 201);
          wsAId = (wsA.json as WorkspaceShape).id;

          const wsB = await requestJson(baseUrl, tokenB, 'POST', '/v1/workspaces', {
            name: 'Beta Team',
            slug: `beta-${randomBytes(4).toString('hex')}`,
          });
          assert.equal(wsB.status, 201);
          wsBId = (wsB.json as WorkspaceShape).id;
        },
      );

      await t.test(
        'admin discovery lists all caller memberships including out-of-band seeds without probing',
        async () => {
          const initial = await requestJson(baseUrl, tokenA, 'GET', '/v1/workspaces');
          assert.equal(initial.status, 200);
          const ids = (initial.json as WorkspaceShape[]).map((w) => w.id);
          assert.ok(ids.includes(wsAId), 'contains HTTP-created workspace');
          assert.ok(ids.includes(w0Id), 'contains admin-seeded W0 workspace');
          assert.ok(
            ids.includes(w2Id),
            'contains admin-seeded W2 workspace without prior workspace probing',
          );
          assert.ok(!ids.includes(wsBId), 'never includes another member workspace');

          const bList = await requestJson(baseUrl, tokenB, 'GET', '/v1/workspaces');
          assert.deepEqual(
            (bList.json as WorkspaceShape[]).map((w) => w.id),
            [wsBId],
          );
        },
      );

      await t.test(
        'cold restart and second instance mutate seeded pages by id without warm-up or API_WORKSPACE_IDS',
        async () => {
          const coldPool = new Pool({ connectionString: appTestUrl, max: 3 });
          const coldAdminPool = new Pool({ connectionString: adminTestUrl, max: 2 });
          extraPools.push(coldPool, coldAdminPool);
          coldAdminPool.on('error', (err: Error) => poolErrors.push(err));
          const coldServer = createApiServer({
            store: createPostgresWorkspacePageStore({ pool: coldPool, adminPool: coldAdminPool }),
            corsOrigin: CORS_ORIGIN,
          });
          httpServers.push(coldServer);
          const coldUrl = await listenOnLoopback(coldServer);

          const listed = await requestJson(coldUrl, tokenA, 'GET', '/v1/workspaces');
          assert.equal(listed.status, 200);
          const coldIds = (listed.json as WorkspaceShape[]).map((w) => w.id);
          for (const expected of [w0Id, w2Id, wsAId]) {
            assert.ok(coldIds.includes(expected), `cold server lists ${expected}`);
          }
          assert.ok(!coldIds.includes(wsBId));

          const patched = await requestJson(
            coldUrl,
            tokenA,
            'PATCH',
            `/v1/pages/${seededW2PageId}`,
            {
              title: 'Cold-patched-on-instance-2',
            },
          );
          assert.equal(patched.status, 200);
          assert.equal(assertPageShape(patched.json).title, 'Cold-patched-on-instance-2');
          assert.equal(assertPageShape(patched.json).parentId, null);

          const coldDelete = await requestJson(
            coldUrl,
            tokenA,
            'DELETE',
            `/v1/pages/${seededW2DeleteId}`,
          );
          assert.equal(coldDelete.status, 204);
          assert.equal(
            await countFor(adminPool!, 'SELECT count(*)::int AS count FROM pages WHERE id = $1', [
              seededW2DeleteId,
            ]),
            0,
          );

          const beforeVictim = await adminPool!.query(
            'SELECT id, title, parent_id FROM pages WHERE id = $1',
            [seededW2PageId],
          );
          assert.equal(
            (
              await requestJson(coldUrl, tokenB, 'PATCH', `/v1/pages/${seededW2PageId}`, {
                title: 'attacker-overwrite',
              })
            ).status,
            404,
          );
          assert.equal(
            (await requestJson(coldUrl, tokenB, 'DELETE', `/v1/pages/${seededW2PageId}`)).status,
            404,
          );
          const afterVictim = await adminPool!.query(
            'SELECT id, title, parent_id FROM pages WHERE id = $1',
            [seededW2PageId],
          );
          assert.deepEqual(afterVictim.rows, beforeVictim.rows);

          const createdOnCold = await requestJson(coldUrl, tokenA, 'POST', '/v1/workspaces', {
            name: 'Created on cold instance',
            slug: `cold-${randomBytes(4).toString('hex')}`,
          });
          assert.equal(createdOnCold.status, 201);
          const mainInstanceSees = await requestJson(baseUrl, tokenA, 'GET', '/v1/workspaces');
          assert.ok(
            (mainInstanceSees.json as WorkspaceShape[])
              .map((w) => w.id)
              .includes((createdOnCold.json as WorkspaceShape).id),
            'instance 1 immediately sees workspace created by instance 2',
          );
        },
      );

      await t.test(
        'tenant RLS, role privileges, and schema v0 object set stay untouched at runtime',
        async () => {
          const rls = await appPool!.query<{
            tablename: string;
            relrowsecurity: boolean;
            relforcerowsecurity: boolean;
          }>(
            "SELECT c.relname AS tablename, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname IN ('workspaces', 'pages', 'memberships') ORDER BY c.relname",
          );
          assert.equal(rls.rows.length, 3);
          for (const row of rls.rows) {
            assert.equal(row.relrowsecurity, true);
            assert.equal(row.relforcerowsecurity, true);
          }

          const bareClient = await appPool!.connect();
          try {
            await bareClient.query('BEGIN');
            const hidden = await bareClient.query<{ count: string }>(
              'SELECT count(*)::int AS count FROM pages',
            );
            assert.equal(Number(hidden.rows[0]?.count), 0);
          } finally {
            await bareClient.query('ROLLBACK');
            bareClient.release();
          }

          await assertExactSchemaV0Objects();
        },
      );

      await t.test(
        'CRUD persists across fresh server instances and cascades leaf blocks',
        async () => {
          const root = await requestJson(
            baseUrl,
            tokenA,
            'POST',
            `/v1/workspaces/${wsAId}/pages`,
            { title: 'A-root-distinct' },
            { origin: CORS_ORIGIN },
          );
          assert.equal(root.status, 201);
          const rootId = assertPageShape(root.json).id;
          assert.equal(root.headers.get('access-control-allow-origin'), CORS_ORIGIN);

          const child = await requestJson(
            baseUrl,
            tokenA,
            'POST',
            `/v1/workspaces/${wsAId}/pages`,
            {
              title: 'A-child',
              parentId: rootId,
            },
          );
          assert.equal(child.status, 201);
          const childId = assertPageShape(child.json).id;

          const leaf = await requestJson(baseUrl, tokenA, 'POST', `/v1/workspaces/${wsAId}/pages`, {
            title: 'A-leaf',
            parentId: childId,
          });
          assert.equal(leaf.status, 201);
          const leafId = assertPageShape(leaf.json).id;

          const target = await requestJson(
            baseUrl,
            tokenA,
            'POST',
            `/v1/workspaces/${wsAId}/pages`,
            {
              title: 'A-target',
              parentId: null,
            },
          );
          const targetId = assertPageShape(target.json).id;

          const renamed = await requestJson(baseUrl, tokenA, 'PATCH', `/v1/pages/${leafId}`, {
            title: 'A-leaf-renamed',
          });
          assert.equal(renamed.status, 200);
          assert.equal(assertPageShape(renamed.json).parentId, childId);

          const moved = await requestJson(baseUrl, tokenA, 'PATCH', `/v1/pages/${leafId}`, {
            parentId: targetId,
          });
          assert.equal(moved.status, 200);
          assert.equal(assertPageShape(moved.json).title, 'A-leaf-renamed');

          const combined = await requestJson(baseUrl, tokenA, 'PATCH', `/v1/pages/${leafId}`, {
            title: 'A-leaf-combined',
            parentId: rootId,
          });
          assert.deepEqual(
            (({ id, title, parentId, kind }) => ({ id, title, parentId, kind }))(
              combined.json as PageShape,
            ),
            { id: leafId, title: 'A-leaf-combined', parentId: rootId, kind: 'page' },
          );

          const toRoot = await requestJson(baseUrl, tokenA, 'PATCH', `/v1/pages/${leafId}`, {
            parentId: null,
          });
          assert.equal(assertPageShape(toRoot.json).parentId, null);

          const secondServer = createApiServer({
            store: createPostgresWorkspacePageStore({
              pool: appPool!,
              adminPool: adminPool!,
            }),
          });
          const secondUrl = await listenOnLoopback(secondServer);
          try {
            const persisted = await requestJson(
              secondUrl,
              tokenA,
              'GET',
              `/v1/workspaces/${wsAId}/pages`,
            );
            assert.equal(persisted.status, 200);
            const pages = (persisted.json as unknown[]).map(assertPageShape);
            const leafRow = pages.find((p) => p.id === leafId);
            assert.deepEqual(leafRow, {
              id: leafId,
              title: 'A-leaf-combined',
              parentId: null,
              kind: 'page',
            });
          } finally {
            await closeHttpServer(secondServer);
          }

          await withWorkspaceTransaction(appPool!, wsAId, async (client: PoolClient) => {
            await client.query(
              "INSERT INTO blocks (workspace_id, page_id, type, position, content) VALUES ($1, $2, 'paragraph', 0, '{}'::jsonb)",
              [wsAId, leafId],
            );
          });
          assert.equal(
            await countFor(
              adminPool!,
              'SELECT count(*)::int AS count FROM blocks WHERE page_id = $1',
              [leafId],
            ),
            1,
          );

          const nonLeafDelete = await requestJson(baseUrl, tokenA, 'DELETE', `/v1/pages/${rootId}`);
          assert.equal(nonLeafDelete.status, 409);
          assert.equal(
            (nonLeafDelete.json as { error: { code: string } }).error.code,
            'page_has_children',
          );

          const leafDelete = await requestJson(baseUrl, tokenA, 'DELETE', `/v1/pages/${leafId}`);
          assert.equal(leafDelete.status, 204);
          assert.equal(leafDelete.text, '');
          assert.equal(
            await countFor(adminPool!, 'SELECT count(*)::int AS count FROM pages WHERE id = $1', [
              leafId,
            ]),
            0,
          );
          assert.equal(
            await countFor(
              adminPool!,
              'SELECT count(*)::int AS count FROM blocks WHERE page_id = $1',
              [leafId],
            ),
            0,
          );
        },
      );

      await t.test(
        'cycles, cross-workspace parents, slug conflicts, and tenant isolation',
        async () => {
          const bTitle = `BOB-VICTIM-DISTINCTIVE-${randomBytes(4).toString('hex')}`;
          const bPage = await requestJson(
            baseUrl,
            tokenB,
            'POST',
            `/v1/workspaces/${wsBId}/pages`,
            {
              title: bTitle,
            },
          );
          assert.equal(bPage.status, 201);
          const bPageId = assertPageShape(bPage.json).id;

          const p1 = await requestJson(baseUrl, tokenA, 'POST', `/v1/workspaces/${wsAId}/pages`, {
            title: 'cycle-p1',
          });
          const p1Id = assertPageShape(p1.json).id;
          const p2 = await requestJson(baseUrl, tokenA, 'POST', `/v1/workspaces/${wsAId}/pages`, {
            title: 'cycle-p2',
            parentId: p1Id,
          });
          const p2Id = assertPageShape(p2.json).id;

          const selfCycle = await requestJson(baseUrl, tokenA, 'PATCH', `/v1/pages/${p1Id}`, {
            parentId: p1Id,
          });
          assert.equal(selfCycle.status, 409);
          assert.equal((selfCycle.json as { error: { code: string } }).error.code, 'page_cycle');

          const indirectCycle = await requestJson(baseUrl, tokenA, 'PATCH', `/v1/pages/${p1Id}`, {
            parentId: p2Id,
          });
          assert.equal(indirectCycle.status, 409);
          assert.equal(
            (indirectCycle.json as { error: { code: string } }).error.code,
            'page_cycle',
          );

          const crossPost = await requestJson(
            baseUrl,
            tokenA,
            'POST',
            `/v1/workspaces/${wsAId}/pages`,
            {
              title: 'cross-parent',
              parentId: bPageId,
            },
          );
          assert.equal(crossPost.status, 400);
          assert.equal(
            (crossPost.json as { error: { code: string } }).error.code,
            'invalid_parent',
          );

          const crossPatch = await requestJson(baseUrl, tokenA, 'PATCH', `/v1/pages/${p2Id}`, {
            parentId: bPageId,
          });
          assert.equal(crossPatch.status, 400);
          assert.equal(
            (crossPatch.json as { error: { code: string } }).error.code,
            'invalid_parent',
          );

          const bWorkspace = await requestJson(baseUrl, tokenB, 'GET', '/v1/workspaces');
          const bSlug = (bWorkspace.json as WorkspaceShape[]).find((w) => w.id === wsBId)?.slug;
          assert.ok(bSlug);
          const dupSlug = await requestJson(baseUrl, tokenA, 'POST', '/v1/workspaces', {
            name: 'Duplicate',
            slug: bSlug,
          });
          assert.equal(dupSlug.status, 409);
          assert.equal(
            (dupSlug.json as { error: { code: string } }).error.code,
            'workspace_slug_conflict',
          );

          const beforeRows = await adminPool!.query(
            'SELECT id, title, parent_id, kind FROM pages WHERE workspace_id = $1 ORDER BY id',
            [wsBId],
          );
          const beforeCount = await countFor(
            adminPool!,
            'SELECT count(*)::int AS count FROM pages WHERE workspace_id = $1',
            [wsBId],
          );

          const attacks = [
            await requestJson(baseUrl, tokenA, 'GET', `/v1/workspaces/${wsBId}/pages`),
            await requestJson(baseUrl, tokenA, 'POST', `/v1/workspaces/${wsBId}/pages`, {
              title: 'intrude',
            }),
            await requestJson(baseUrl, tokenA, 'PATCH', `/v1/pages/${bPageId}`, {
              title: 'compromised',
            }),
            await requestJson(baseUrl, tokenA, 'PATCH', `/v1/pages/${bPageId}`, { parentId: null }),
            await requestJson(baseUrl, tokenA, 'DELETE', `/v1/pages/${bPageId}`),
          ];
          for (const attack of attacks) {
            assert.equal(attack.status, 404);
            assert.ok(!attack.text.includes(bTitle));
          }

          const afterRows = await adminPool!.query(
            'SELECT id, title, parent_id, kind FROM pages WHERE workspace_id = $1 ORDER BY id',
            [wsBId],
          );
          assert.deepEqual(afterRows.rows, beforeRows.rows);
          assert.equal(
            await countFor(
              adminPool!,
              'SELECT count(*)::int AS count FROM pages WHERE workspace_id = $1',
              [wsBId],
            ),
            beforeCount,
          );
          assert.equal(
            await countFor(
              adminPool!,
              'SELECT count(*)::int AS count FROM page_ancestors pa WHERE NOT EXISTS (SELECT 1 FROM pages p WHERE p.workspace_id = pa.workspace_id AND p.id = pa.page_id) OR NOT EXISTS (SELECT 1 FROM pages p WHERE p.workspace_id = pa.workspace_id AND p.id = pa.ancestor_id)',
            ),
            0,
          );
        },
      );

      await t.test(
        'page_ancestors closure matches parent_id walk after subtree moves',
        async () => {
          const wsC = await requestJson(baseUrl, tokenA, 'POST', '/v1/workspaces', {
            name: 'Closure C',
            slug: `closure-${randomBytes(4).toString('hex')}`,
          });
          const wsCId = (wsC.json as WorkspaceShape).id;

          const root1 = assertPageShape(
            (
              await requestJson(baseUrl, tokenA, 'POST', `/v1/workspaces/${wsCId}/pages`, {
                title: 'R1',
              })
            ).json,
          ).id;
          const mid = assertPageShape(
            (
              await requestJson(baseUrl, tokenA, 'POST', `/v1/workspaces/${wsCId}/pages`, {
                title: 'Mid',
                parentId: root1,
              })
            ).json,
          ).id;
          const leaf1 = assertPageShape(
            (
              await requestJson(baseUrl, tokenA, 'POST', `/v1/workspaces/${wsCId}/pages`, {
                title: 'Leaf1',
                parentId: mid,
              })
            ).json,
          ).id;
          const root2 = assertPageShape(
            (
              await requestJson(baseUrl, tokenA, 'POST', `/v1/workspaces/${wsCId}/pages`, {
                title: 'R2',
              })
            ).json,
          ).id;

          const move = await requestJson(baseUrl, tokenA, 'PATCH', `/v1/pages/${mid}`, {
            parentId: root2,
          });
          assert.equal(move.status, 200);

          const closure = await withWorkspaceTransaction(
            appPool!,
            wsCId,
            async (client: PoolClient) => {
              const pages = await client.query<{ id: string; parent_id: string | null }>(
                'SELECT id, parent_id FROM pages WHERE workspace_id = $1',
                [wsCId],
              );
              const anc = await client.query<{
                page_id: string;
                ancestor_id: string;
                depth: number;
              }>(
                'SELECT page_id, ancestor_id, depth FROM page_ancestors WHERE workspace_id = $1 ORDER BY page_id, depth ASC',
                [wsCId],
              );
              return { pages: pages.rows, anc: anc.rows };
            },
          );

          const parentById = new Map(closure.pages.map((p) => [p.id, p.parent_id]));
          assertGraphAcyclic(parentById, 'closure tree');
          for (const pageId of parentById.keys()) {
            const expected: [string, number][] = [];
            let cur = parentById.get(pageId) ?? null;
            let depth = 1;
            while (cur !== null) {
              expected.push([cur, depth]);
              cur = parentById.get(cur) ?? null;
              depth += 1;
            }
            const actual = closure.anc
              .filter((row) => row.page_id === pageId)
              .map((row) => [row.ancestor_id, row.depth] as [string, number]);
            assert.deepEqual(actual, expected);
          }
          assert.ok(closure.pages.some((p) => p.id === leaf1));
          assert.ok(closure.pages.some((p) => p.id === mid));
          assert.ok(closure.pages.some((p) => p.id === root1));
          assert.ok(closure.pages.some((p) => p.id === root2));
        },
      );

      await t.test(
        'session GUC resets on reused backend and pages stay hidden without GUC',
        async () => {
          singlePool = new Pool({ connectionString: appTestUrl, max: 1 });
          singlePool.on('error', (err: Error) => poolErrors.push(err));
          const store = createPostgresWorkspacePageStore({
            pool: singlePool,
            adminPool: adminPool!,
          });

          await store.listPages(uA, wsAId);
          const pids = new Set<number>();
          await withWorkspaceTransaction(singlePool, wsAId, async (client: PoolClient) => {
            const res = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
            pids.add(Number(res.rows[0]?.pid));
          });
          await store.listPages(uB, wsBId);
          await withWorkspaceTransaction(singlePool, wsBId, async (client: PoolClient) => {
            const res = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
            pids.add(Number(res.rows[0]?.pid));
          });
          assert.equal(pids.size, 1, 'max:1 pool reused a single backend session');

          const client = await singlePool.connect();
          try {
            await client.query('BEGIN');
            const setting = await client.query<{ pid: number; guc: string | null }>(
              "SELECT pg_backend_pid() AS pid, current_setting('app.workspace_id', true) AS guc",
            );
            assert.ok(pids.has(Number(setting.rows[0]?.pid)));
            assert.ok(setting.rows[0]?.guc === null || setting.rows[0]?.guc === '');
            assert.equal(
              Number(
                (await client.query<{ count: string }>('SELECT count(*) FROM pages')).rows[0]
                  ?.count,
              ),
              0,
            );
          } finally {
            await client.query('ROLLBACK').catch(() => undefined);
            client.release();
          }
          await singlePool.end();
          singlePool = undefined;
        },
      );

      await t.test(
        'concurrent mixed-workspace traffic and opposite moves never cross or cycle',
        async () => {
          const concA = (await requestJson(baseUrl, tokenA, 'POST', '/v1/workspaces', {
            name: 'Conc A',
            slug: `conc-a-${randomBytes(4).toString('hex')}`,
          })) as { json: WorkspaceShape };
          const concB = (await requestJson(baseUrl, tokenB, 'POST', '/v1/workspaces', {
            name: 'Conc B',
            slug: `conc-b-${randomBytes(4).toString('hex')}`,
          })) as { json: WorkspaceShape };

          const concWsA = concA.json.id;
          const concWsB = concB.json.id;
          for (let i = 0; i < 5; i += 1) {
            await requestJson(baseUrl, tokenA, 'POST', `/v1/workspaces/${concWsA}/pages`, {
              title: `PREFIX-A-${i}`,
            });
            await requestJson(baseUrl, tokenB, 'POST', `/v1/workspaces/${concWsB}/pages`, {
              title: `PREFIX-B-${i}`,
            });
          }

          const mixedReads = await Promise.all(
            Array.from({ length: 24 }, (_, index) =>
              index % 2 === 0
                ? requestJson(baseUrl, tokenA, 'GET', `/v1/workspaces/${concWsA}/pages`)
                : requestJson(baseUrl, tokenB, 'GET', `/v1/workspaces/${concWsB}/pages`),
            ),
          );
          mixedReads.forEach((res, index) => {
            assert.equal(res.status, 200);
            const pages = (res.json as unknown[]).map(assertPageShape);
            assert.equal(pages.length, 5);
            const prefix = index % 2 === 0 ? 'PREFIX-A-' : 'PREFIX-B-';
            for (const page of pages) {
              assert.ok(page.title.startsWith(prefix));
            }
          });

          const creates = await Promise.all(
            Array.from({ length: 24 }, (_, index) =>
              index % 2 === 0
                ? requestJson(baseUrl, tokenA, 'POST', `/v1/workspaces/${concWsA}/pages`, {
                    title: `PREFIX-A-new-${index}`,
                  })
                : requestJson(baseUrl, tokenB, 'POST', `/v1/workspaces/${concWsB}/pages`, {
                    title: `PREFIX-B-new-${index}`,
                  }),
            ),
          );
          for (const created of creates) {
            assert.equal(created.status, 201);
          }
          const listA = (
            await requestJson(baseUrl, tokenA, 'GET', `/v1/workspaces/${concWsA}/pages`)
          ).json as PageShape[];
          const listB = (
            await requestJson(baseUrl, tokenB, 'GET', `/v1/workspaces/${concWsB}/pages`)
          ).json as PageShape[];
          assert.equal(listA.length, 17);
          assert.equal(listB.length, 17);
          assert.ok(listA.every((p) => p.title.startsWith('PREFIX-A-')));
          assert.ok(listB.every((p) => p.title.startsWith('PREFIX-B-')));

          for (let round = 0; round < 4; round += 1) {
            const p = assertPageShape(
              (
                await requestJson(baseUrl, tokenA, 'POST', `/v1/workspaces/${concWsA}/pages`, {
                  title: `race-p-${round}`,
                })
              ).json,
            );
            const q = assertPageShape(
              (
                await requestJson(baseUrl, tokenA, 'POST', `/v1/workspaces/${concWsA}/pages`, {
                  title: `race-q-${round}`,
                })
              ).json,
            );
            const [r1, r2] = await Promise.all([
              requestJson(baseUrl, tokenA, 'PATCH', `/v1/pages/${p.id}`, { parentId: q.id }),
              requestJson(baseUrl, tokenA, 'PATCH', `/v1/pages/${q.id}`, { parentId: p.id }),
            ]);
            assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
            const conflict = r1.status === 409 ? r1 : r2;
            assert.equal((conflict.json as { error: { code: string } }).error.code, 'page_cycle');

            const parentById = await withWorkspaceTransaction(
              appPool!,
              concWsA,
              async (client: PoolClient) => {
                const res = await client.query<{ id: string; parent_id: string | null }>(
                  'SELECT id, parent_id FROM pages WHERE workspace_id = $1',
                  [concWsA],
                );
                return new Map(res.rows.map((row) => [row.id, row.parent_id]));
              },
            );
            assertGraphAcyclic(parentById, 'concurrent race');
          }
        },
      );

      await t.test(
        'CORS preflight and env-configured runServer Postgres pool with clean SIGTERM',
        async () => {
          const preflight = await requestJson(
            baseUrl,
            undefined,
            'OPTIONS',
            '/v1/workspaces',
            undefined,
            {
              origin: CORS_ORIGIN,
              'access-control-request-method': 'POST',
            },
          );
          assert.equal(preflight.status, 204);
          assert.equal(preflight.headers.get('access-control-allow-origin'), CORS_ORIGIN);
          assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, POST');

          const runSignals = new EventEmitter();
          let outText = '';
          let errText = '';
          const runDone = runServer({
            env: {
              API_HOST: '127.0.0.1',
              API_PORT: '0',
              DATABASE_URL: appTestUrl,
              DATABASE_ADMIN_URL: adminTestUrl,
              API_CORS_ORIGIN: CORS_ORIGIN,
            } satisfies Environment,
            signals: runSignals as unknown as SignalSource,
            stdout: { write: (text: string) => void (outText += text) },
            stderr: { write: (text: string) => void (errText += text) },
          });
          void runDone.catch(() => undefined);
          runningSignals.push({ signals: runSignals, done: runDone });

          let runUrl = '';
          for (let i = 0; i < 100; i += 1) {
            const match = /Listening on (http:\/\/[^\s]+)/.exec(outText);
            if (match?.[1]) {
              runUrl = match[1];
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          assert.ok(runUrl !== '', `runServer did not start; stderr length ${errText.length}`);

          const created = await requestJson(runUrl, tokenA, 'POST', '/v1/workspaces', {
            name: 'Env Pool WS',
            slug: `env-pool-${randomBytes(4).toString('hex')}`,
          });
          assert.equal(created.status, 201);
          const envWsId = (created.json as WorkspaceShape).id;

          const list = await requestJson(runUrl, tokenA, 'GET', '/v1/workspaces');
          const listIds = (list.json as WorkspaceShape[]).map((w) => w.id);
          assert.ok(listIds.includes(envWsId));
          assert.ok(listIds.includes(w0Id));
          assert.ok(listIds.includes(w2Id));
          assert.ok(listIds.includes(wsAId));
          assert.ok(!listIds.includes(wsBId));

          const page = await requestJson(
            runUrl,
            tokenA,
            'POST',
            `/v1/workspaces/${envWsId}/pages`,
            {
              title: 'Env page',
            },
          );
          assert.equal(page.status, 201);
          const pageId = assertPageShape(page.json).id;
          const patched = await requestJson(runUrl, tokenA, 'PATCH', `/v1/pages/${pageId}`, {
            title: 'Env page renamed',
          });
          assert.equal(patched.status, 200);
          assert.equal(errText, '');

          runSignals.emit('SIGTERM');
          assert.equal(await runDone, 0);
          assert.equal(errText, '');
          assert.ok(!outText.includes('PostgreSQL pool error'));
        },
      );

      await t.test(
        'SIGTERM bounds runServer pool shutdown with an outstanding query on a locked row',
        async () => {
          const lockClient = await adminPool!.connect();
          const runSignals = new EventEmitter();
          let outText = '';
          let errText = '';
          let runDone: Promise<number> | undefined;
          try {
            await lockClient.query('BEGIN');
            await lockClient.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [w0Id]);

            runDone = runServer({
              env: {
                API_HOST: '127.0.0.1',
                API_PORT: '0',
                DATABASE_URL: appTestUrl,
                DATABASE_ADMIN_URL: adminTestUrl,
              } satisfies Environment,
              signals: runSignals as unknown as SignalSource,
              stdout: { write: (text: string) => void (outText += text) },
              stderr: { write: (text: string) => void (errText += text) },
              stopLimitMs: 300,
            });
            void runDone.catch(() => undefined);
            runningSignals.push({ signals: runSignals, done: runDone });

            let runUrl = '';
            for (let i = 0; i < 100; i += 1) {
              const match = /Listening on (http:\/\/[^\s]+)/.exec(outText);
              if (match?.[1]) {
                runUrl = match[1];
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            assert.ok(runUrl !== '', 'runServer for hung query test did not start');

            const blockedRequest = requestJson(
              runUrl,
              tokenA,
              'POST',
              `/v1/workspaces/${w0Id}/pages`,
              { title: 'Blocked on workspace lock' },
            ).catch(() => undefined);

            let lockWaiters = 0;
            for (let i = 0; i < 100; i += 1) {
              lockWaiters = await countFor(
                maintenancePool,
                "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock' AND state = 'active'",
                [testDb],
              );
              if (lockWaiters > 0) {
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            assert.ok(lockWaiters > 0, 'expected an outstanding query waiting on the row lock');

            const startedAt = performance.now();
            runSignals.emit('SIGTERM');
            const code = await runDone;
            const elapsedMs = performance.now() - startedAt;
            await blockedRequest;

            assert.equal(code, 1);
            assert.ok(elapsedMs < 5_000, `SIGTERM took too long: ${elapsedMs} ms`);
            assert.ok(
              errText.includes('PostgreSQL pool close timed out\n'),
              `unexpected stderr: ${errText}`,
            );
            assert.ok(!errText.includes(appTestUrl), 'stderr must not leak the connection URL');
          } finally {
            try {
              await lockClient.query('ROLLBACK');
            } catch {
              // best effort release of the workspace row lock
            }
            lockClient.release();
            runSignals.emit('SIGTERM');
          }
        },
      );

      await t.test('synthetic Notion import and fidelity report over RLS', async () => {
        const ownerSubject = `f5-owner-${randomUUID()}`;
        const outsiderSubject = `f5-outsider-${randomUUID()}`;
        const ownerUserId = resolveStubUserId(ownerSubject);
        const outsiderUserId = resolveStubUserId(outsiderSubject);
        await insertUser(adminPool!, ownerUserId, `stub:${ownerSubject}`, 'F5 Owner');
        await insertUser(adminPool!, outsiderUserId, `stub:${outsiderSubject}`, 'F5 Outsider');
        const importWsId = randomUUID();
        await seedWorkspace(
          adminPool!,
          importWsId,
          'F5 Import WS',
          `f5-${importWsId.slice(0, 8)}`,
          [ownerUserId],
        );

        const importServer = createApiServer({
          store: mainStore,
          syntheticImportService: createPostgresSyntheticImportService({ pool: appPool! }),
        });
        httpServers.push(importServer);
        const importBaseUrl = await listenOnLoopback(importServer);
        const importPath = `/v1/workspaces/${importWsId}/imports/synthetic`;

        const countPages = async (): Promise<number> => {
          const result = await adminPool!.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM pages WHERE workspace_id=$1',
            [importWsId],
          );
          return result.rows[0]?.n ?? -1;
        };

        const pagesBeforeOwner = await countPages();
        const created = await requestJson(
          importBaseUrl,
          tokenFor(ownerSubject),
          'POST',
          importPath,
          { fixtureId: 'phase1-sample' },
        );
        assert.equal(created.status, 201);
        assert.ok(typeof created.json === 'object' && created.json !== null);
        assert.deepEqual(Object.keys(created.json).sort(), [
          'metrics',
          'pageIds',
          'report',
          'unmigratable',
        ]);
        const body = created.json as {
          pageIds: string[];
          report: Record<string, unknown>;
          metrics: Record<string, unknown>;
          unmigratable: string[];
        };
        assert.equal(body.pageIds.length, 1);
        const pageId = body.pageIds[0]!;
        assert.match(pageId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        assert.deepEqual(Object.keys(body.report).sort(), [
          'blocksNative',
          'blocksPlaceholder',
          'blocksTotal',
          'generatedAt',
          'linksResolved',
          'linksTotal',
          'pagesImported',
          'pagesTotal',
          'relationsTotal',
          'relationsValid',
          'unsupported',
        ]);
        const { generatedAt, ...reportCounts } = body.report;
        assert.equal(typeof generatedAt, 'string');
        assert.equal(new Date(generatedAt as string).toISOString(), generatedAt);
        assert.deepEqual(reportCounts, {
          pagesTotal: 1,
          pagesImported: 1,
          blocksTotal: 10,
          blocksNative: 8,
          blocksPlaceholder: 2,
          linksTotal: 1,
          linksResolved: 1,
          relationsTotal: 0,
          relationsValid: 0,
          unsupported: ['callout', 'to_do'],
        });
        assert.deepEqual(body.metrics, {
          pageCoverage: 1,
          nativeBlockCoverage: 0.8,
          placeholderRate: 0.2,
          linkResolution: 1,
          relationIntegrity: 1,
        });
        assert.deepEqual(body.unmigratable, [
          'page history',
          'permissions',
          'backlinks',
          'notifications',
        ]);
        assert.equal(await countPages(), pagesBeforeOwner + 1);

        const blockRows = await adminPool!.query<{ type: string }>(
          'SELECT type FROM blocks WHERE workspace_id=$1 AND page_id=$2 ORDER BY position ASC',
          [importWsId, pageId],
        );
        assert.deepEqual(
          blockRows.rows.map((row) => row.type),
          [
            'paragraph',
            'heading1',
            'heading2',
            'bulleted_list_item',
            'bulleted_list_item',
            'numbered_list_item',
            'quote',
            'code',
            'unsupported',
            'unsupported',
          ],
        );
        const pageRows = await adminPool!.query<{ title: string; kind: string }>(
          'SELECT title, kind FROM pages WHERE workspace_id=$1 AND id=$2',
          [importWsId, pageId],
        );
        assert.equal(pageRows.rows.length, 1);
        assert.equal(pageRows.rows[0]?.title, 'Synthetic launch plan');
        assert.equal(pageRows.rows[0]?.kind, 'page');

        const pagesBeforeNonMember = await countPages();
        const denied = await requestJson(
          importBaseUrl,
          tokenFor(outsiderSubject),
          'POST',
          importPath,
          { fixtureId: 'phase1-sample' },
        );
        assert.equal(denied.status, 404);
        assert.deepEqual(denied.json, {
          error: { code: 'workspace_not_found', message: 'Workspace not found' },
        });
        assert.equal(await countPages(), pagesBeforeNonMember);
        const blockCountAfterDeny = await adminPool!.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM blocks WHERE workspace_id=$1',
          [importWsId],
        );
        assert.equal(blockCountAfterDeny.rows[0]?.n, 10);

        const badFixture = await requestJson(
          importBaseUrl,
          tokenFor(ownerSubject),
          'POST',
          importPath,
          { fixtureId: 'real-export' },
        );
        assert.equal(badFixture.status, 400);
        assert.equal(await countPages(), pagesBeforeNonMember);
      });

      await t.test(
        'workspace page title search applies ACL visibility, kind filter and validation over RLS',
        async () => {
          const subjectA = `search-a-${randomUUID()}`;
          const subjectB = `search-b-${randomUUID()}`;
          const subjectC = `search-c-${randomUUID()}`;
          const userA = resolveStubUserId(subjectA);
          const userB = resolveStubUserId(subjectB);
          const userC = resolveStubUserId(subjectC);
          await insertUser(adminPool!, userA, `stub:${subjectA}`, 'Search User A');
          await insertUser(adminPool!, userB, `stub:${subjectB}`, 'Search User B');
          await insertUser(adminPool!, userC, `stub:${subjectC}`, 'Search User C');
          const searchWsId = randomUUID();
          await seedWorkspace(
            adminPool!,
            searchWsId,
            'Search IT WS',
            `search-${searchWsId.slice(0, 8)}`,
            [userA, userB],
          );
          const tokA = tokenFor(subjectA);
          const tokB = tokenFor(subjectB);
          const tokC = tokenFor(subjectC);
          const searchBase = `/v1/workspaces/${searchWsId}/search`;
          const pagesBase = `/v1/workspaces/${searchWsId}/pages`;
          const errCodeOf = (body: unknown) => (body as { error: { code: string } }).error.code;

          const createAsA = async (title: string, parentId?: string): Promise<PageShape> => {
            const res = await requestJson(baseUrl, tokA, 'POST', pagesBase, {
              title,
              ...(parentId === undefined ? {} : { parentId }),
            });
            assert.equal(res.status, 201);
            return assertPageShape(res.json);
          };

          const pub = await createAsA('SearchablePublicAlpha');
          const secretParent = await createAsA('ConfidentialHiddenBeta');
          const secretChild = await createAsA('ConfidentialChildGamma', secretParent.id);
          const dbRowTitle = 'ConfidentialCompanionRowDelta';
          const dbRowId = randomUUID();
          await adminPool!.query(
            "INSERT INTO pages (workspace_id, id, title, parent_id, kind) VALUES ($1, $2, $3, NULL, 'database_row')",
            [searchWsId, dbRowId, dbRowTitle],
          );

          const putNone = await requestJson(
            baseUrl,
            tokA,
            'PUT',
            `/v1/workspaces/${searchWsId}/pages/${secretParent.id}/grants/${userB}`,
            { level: 'none' },
          );
          assert.equal(putNone.status, 200);

          const bList = await requestJson(baseUrl, tokB, 'GET', pagesBase);
          assert.equal(bList.status, 200);
          const bListIds = (bList.json as PageShape[]).map((p) => p.id);
          assert.ok(bListIds.includes(pub.id));
          assert.ok(!bListIds.includes(secretParent.id));
          assert.ok(!bListIds.includes(secretChild.id));

          const bSearch = await requestJson(baseUrl, tokB, 'GET', `${searchBase}?q=Confidential`);
          assert.equal(bSearch.status, 200);
          assert.deepEqual(Object.keys(bSearch.json as object), ['pages']);
          const bPages = (bSearch.json as { pages: PageShape[] }).pages;
          assert.ok(Array.isArray(bPages));
          assert.deepEqual(bPages, []);
          assert.ok(!bSearch.text.includes('ConfidentialHiddenBeta'));
          assert.ok(!bSearch.text.includes('ConfidentialChildGamma'));
          assert.ok(!JSON.stringify(bSearch.json).includes('ConfidentialHiddenBeta'));
          assert.ok(!JSON.stringify(bSearch.json).includes('ConfidentialChildGamma'));

          const aSearch = await requestJson(baseUrl, tokA, 'GET', `${searchBase}?q=Confidential`);
          assert.equal(aSearch.status, 200);
          const aPages = (aSearch.json as { pages: PageShape[] }).pages;
          assert.ok(Array.isArray(aPages));
          for (const p of aPages) assertPageShape(p);
          const aIds = aPages.map((p) => p.id);
          assert.ok(aIds.includes(secretParent.id));
          assert.ok(aIds.includes(secretChild.id));
          assert.ok(!aIds.includes(dbRowId));
          assert.ok(!JSON.stringify(aSearch.json).includes(dbRowTitle));

          const bPub = await requestJson(baseUrl, tokB, 'GET', `${searchBase}?q=searchablepublic`);
          assert.equal(bPub.status, 200);
          const bPubPages = (bPub.json as { pages: PageShape[] }).pages;
          assert.deepEqual(
            bPubPages.map((p) => p.id),
            [pub.id],
          );
          for (const p of bPubPages) assertPageShape(p);

          const cNonMember = await requestJson(
            baseUrl,
            tokC,
            'GET',
            `${searchBase}?q=Confidential`,
          );
          assert.equal(cNonMember.status, 404);
          assert.equal(errCodeOf(cNonMember.json), 'workspace_not_found');
          assert.ok(!cNonMember.text.includes('ConfidentialHiddenBeta'));
          assert.ok(!cNonMember.text.includes('ConfidentialChildGamma'));

          const missingQ = await requestJson(baseUrl, tokA, 'GET', searchBase);
          assert.equal(missingQ.status, 400);
          assert.equal(errCodeOf(missingQ.json), 'invalid_query');

          const blankQ = await requestJson(baseUrl, tokB, 'GET', `${searchBase}?q=%20%20`);
          assert.equal(blankQ.status, 400);
          assert.equal(errCodeOf(blankQ.json), 'invalid_query');

          const badWs = await requestJson(
            baseUrl,
            tokA,
            'GET',
            '/v1/workspaces/not-a-uuid/search?q=Confidential',
          );
          assert.equal(badWs.status, 400);
          assert.equal(errCodeOf(badWs.json), 'invalid_workspace_id');

          const noAuth = await requestJson(
            baseUrl,
            undefined,
            'GET',
            `${searchBase}?q=Confidential`,
          );
          assert.equal(noAuth.status, 401);

          const postOnSearch = await requestJson(
            baseUrl,
            tokA,
            'POST',
            `${searchBase}?q=Confidential`,
            { title: 'x' },
          );
          assert.equal(postOnSearch.status, 405);
          assert.equal(postOnSearch.headers.get('allow'), 'GET');

          const aPagesList = await requestJson(baseUrl, tokA, 'GET', pagesBase);
          assert.equal(aPagesList.status, 200);
          assert.ok(Array.isArray(aPagesList.json));
          for (const p of aPagesList.json as PageShape[]) assertPageShape(p);
        },
      );

      await t.test(
        'workspace members list and idempotent add over RLS provision users safely',
        async () => {
          const userA = randomUUID();
          const userB = randomUUID();
          const userC = randomUUID();
          const userD = randomUUID();
          const userE = randomUUID();
          await insertUser(adminPool!, userA, `stub:${userA}`, 'Members User A');
          await insertUser(adminPool!, userC, `stub:${userC}`, 'Members User C');
          const membersWsId = randomUUID();
          await seedWorkspace(
            adminPool!,
            membersWsId,
            'Members IT WS',
            `members-${membersWsId.slice(0, 8)}`,
            [userA],
          );
          const tokA = tokenFor(userA);
          const tokB = tokenFor(userB);
          const tokC = tokenFor(userC);
          const membersPath = `/v1/workspaces/${membersWsId}/members`;
          const pagesPath = `/v1/workspaces/${membersWsId}/pages`;
          const errCode = (body: unknown) => (body as { error: { code: string } }).error.code;
          const countUsers = (id: string) =>
            countFor(adminPool!, 'SELECT count(*)::int AS count FROM users WHERE id = $1', [id]);
          const countMembership = (id: string) =>
            countFor(
              adminPool!,
              'SELECT count(*)::int AS count FROM memberships WHERE workspace_id = $1 AND user_id = $2',
              [membersWsId, id],
            );

          assert.equal(resolveStubUserId(userA), userA);
          assert.equal(resolveStubUserId(userB), userB);
          assert.equal(await countUsers(userB), 0);
          assert.equal(await countUsers(userD), 0);

          const initialList = await requestJson(baseUrl, tokA, 'GET', membersPath);
          assert.equal(initialList.status, 200);
          assert.deepEqual(Object.keys(initialList.json as object), ['members']);
          const initialMembers = (initialList.json as { members: Record<string, unknown>[] })
            .members;
          assert.equal(initialMembers.length, 1);
          const firstMember = initialMembers[0];
          assert.ok(firstMember !== undefined);
          assert.deepEqual(Object.keys(firstMember).sort(), ['createdAt', 'userId']);
          assert.equal(firstMember['userId'], userA);
          assert.equal(
            new Date(String(firstMember['createdAt'])).toISOString(),
            firstMember['createdAt'],
          );

          const createdPage = await requestJson(baseUrl, tokA, 'POST', pagesPath, {
            title: 'Member-visible page',
          });
          assert.equal(createdPage.status, 201);

          const addedB = await requestJson(baseUrl, tokA, 'POST', membersPath, { userId: userB });
          assert.equal(addedB.status, 201);
          const bBody = addedB.json as { userId: string; created: boolean; createdAt: string };
          assert.deepEqual(Object.keys(bBody).sort(), ['created', 'createdAt', 'userId']);
          assert.equal(bBody.userId, userB);
          assert.equal(bBody.created, true);
          assert.equal(new Date(bBody.createdAt).toISOString(), bBody.createdAt);
          assert.equal(await countUsers(userB), 1);
          assert.equal(await countMembership(userB), 1);
          const userBRow = await adminPool!.query<{ oidc_subject: string; display_name: string }>(
            'SELECT oidc_subject, display_name FROM users WHERE id = $1',
            [userB],
          );
          assert.equal(userBRow.rows[0]?.oidc_subject, `stub:${userB}`);
          assert.equal(userBRow.rows[0]?.display_name, userB);

          const repeatB = await requestJson(baseUrl, tokA, 'POST', membersPath, {
            userId: userB.toUpperCase(),
          });
          assert.equal(repeatB.status, 200);
          assert.deepEqual(repeatB.json, {
            userId: userB,
            created: false,
            createdAt: bBody.createdAt,
          });
          assert.equal(await countMembership(userB), 1);
          assert.equal(await countUsers(userB), 1);

          const afterBList = await requestJson(baseUrl, tokA, 'GET', membersPath);
          assert.equal(afterBList.status, 200);
          const afterBMembers = (afterBList.json as { members: Record<string, unknown>[] }).members;
          assert.equal(afterBMembers.length, 2);
          assert.deepEqual(
            afterBMembers.map((m) => m['userId']),
            [userA, userB],
          );
          for (const item of afterBMembers) {
            assert.deepEqual(Object.keys(item).sort(), ['createdAt', 'userId']);
          }

          const bPages = await requestJson(baseUrl, tokB, 'GET', pagesPath);
          assert.equal(bPages.status, 200);
          assert.ok(
            (bPages.json as PageShape[]).some((p) => p.title === 'Member-visible page'),
            'added member B can list workspace pages',
          );
          assert.equal((await requestJson(baseUrl, tokB, 'GET', membersPath)).status, 200);

          const nonMemberPost = await requestJson(baseUrl, tokC, 'POST', membersPath, {
            userId: userD,
          });
          assert.equal(nonMemberPost.status, 404);
          assert.equal(errCode(nonMemberPost.json), 'workspace_not_found');
          assert.equal(
            await countUsers(userD),
            0,
            'non-member caller must never provision target user in users',
          );
          assert.equal(await countMembership(userD), 0);

          const nonMemberGet = await requestJson(baseUrl, tokC, 'GET', membersPath);
          assert.equal(nonMemberGet.status, 404);
          assert.equal(errCode(nonMemberGet.json), 'workspace_not_found');
          assert.ok(!nonMemberGet.text.includes(userB));

          for (const badBody of [{ userId: 'bad' }, {}, { userId: userE, extra: 1 }]) {
            const badRes = await requestJson(baseUrl, tokA, 'POST', membersPath, badBody);
            assert.equal(badRes.status, 400);
            assert.equal(errCode(badRes.json), 'invalid_body');
          }
          assert.equal(await countUsers(userE), 0);

          const badWs = await requestJson(
            baseUrl,
            tokA,
            'GET',
            '/v1/workspaces/not-a-uuid/members',
          );
          assert.equal(badWs.status, 400);
          assert.equal(errCode(badWs.json), 'invalid_workspace_id');

          const noAuthGet = await requestJson(baseUrl, undefined, 'GET', membersPath);
          assert.equal(noAuthGet.status, 401);
          const noAuthPost = await requestJson(baseUrl, undefined, 'POST', membersPath, {
            userId: userE,
          });
          assert.equal(noAuthPost.status, 401);

          const putRes = await requestJson(baseUrl, tokA, 'PUT', membersPath, { userId: userE });
          assert.equal(putRes.status, 405);
          assert.equal(putRes.headers.get('allow'), 'GET, POST');

          const [race1, race2] = await Promise.all([
            requestJson(baseUrl, tokA, 'POST', membersPath, { userId: userE }),
            requestJson(baseUrl, tokA, 'POST', membersPath, { userId: userE }),
          ]);
          assert.deepEqual(
            [race1.status, race2.status].sort((x, y) => x - y),
            [200, 201],
            `expected one 201 and one 200, got ${race1.status} and ${race2.status}`,
          );
          assert.ok(race1.status < 500 && race2.status < 500);
          const eBodies = [race1.json, race2.json] as {
            userId: string;
            created: boolean;
            createdAt: string;
          }[];
          assert.deepEqual(eBodies.map((b) => b.created).sort(), [false, true]);
          assert.equal(eBodies[0]?.userId, userE);
          assert.equal(eBodies[1]?.userId, userE);
          assert.equal(eBodies[0]?.createdAt, eBodies[1]?.createdAt);
          assert.equal(await countUsers(userE), 1);
          assert.equal(await countMembership(userE), 1);

          const finalList = await requestJson(baseUrl, tokA, 'GET', membersPath);
          assert.equal(finalList.status, 200);
          const finalIds = (finalList.json as { members: { userId: string }[] }).members.map(
            (m) => m.userId,
          );
          assert.equal(finalIds.length, 3);
          assert.ok(finalIds.includes(userA));
          assert.ok(finalIds.includes(userB));
          assert.ok(finalIds.includes(userE));
          assert.ok(!finalIds.includes(userC));
          assert.ok(!finalIds.includes(userD));
        },
      );

      await t.test(
        'addMember rolls back user provisioning atomically on membership write failure',
        async () => {
          const caller = randomUUID();
          const outsider = randomUUID();
          const sqlFailTarget = randomUUID();
          const throwTarget = randomUUID();
          const outsiderTarget = randomUUID();
          const healthyTarget = randomUUID();
          await insertUser(adminPool!, caller, `stub:${caller}`, 'Atomic Caller');
          await insertUser(adminPool!, outsider, `stub:${outsider}`, 'Atomic Outsider');
          const atomicWsId = randomUUID();
          await seedWorkspace(
            adminPool!,
            atomicWsId,
            'Atomic Members WS',
            `atomic-${atomicWsId.slice(0, 8)}`,
            [caller],
          );
          const userCount = (id: string) =>
            countFor(adminPool!, 'SELECT count(*)::int AS count FROM users WHERE id = $1', [id]);
          const membershipCount = (id: string) =>
            countFor(
              adminPool!,
              'SELECT count(*)::int AS count FROM memberships WHERE workspace_id = $1 AND user_id = $2',
              [atomicWsId, id],
            );

          assert.equal(await userCount(sqlFailTarget), 0);
          assert.equal(await userCount(throwTarget), 0);

          const makeFaultyAdminPool = (targetId: string, mode: 'sql-error' | 'throw'): Pool =>
            ({
              connect: async () => {
                const client = await adminPool!.connect();
                return new Proxy(client, {
                  get: (target, prop, receiver) => {
                    if (prop === 'query') {
                      return async (sql: string, params?: unknown[]) => {
                        if (sql === INSERT_MEMBER_IF_ABSENT_SQL) {
                          await client.query(RESET_APP_ROLE_SQL);
                          const staged = await client.query<{ n: number }>(
                            'SELECT count(*)::int AS n FROM users WHERE id = $1',
                            [targetId],
                          );
                          assert.equal(
                            Number(staged.rows[0]?.n),
                            1,
                            'target users row must exist uncommitted inside the transaction before membership insert',
                          );
                          await client.query(SET_APP_ROLE_SQL);
                          if (mode === 'sql-error') {
                            return client.query(INSERT_MEMBER_IF_ABSENT_SQL, [
                              randomUUID(),
                              targetId,
                            ]);
                          }
                          throw new Error('injected membership write failure after provisioning');
                        }
                        if (params === undefined) return target.query(sql);
                        return target.query(sql, params);
                      };
                    }
                    const value: unknown = Reflect.get(target, prop, receiver);
                    return typeof value === 'function' ? value.bind(target) : value;
                  },
                }) as PoolClient;
              },
            }) as unknown as Pool;

          const sqlFailStore = createPostgresWorkspacePageStore({
            pool: appPool!,
            adminPool: makeFaultyAdminPool(sqlFailTarget, 'sql-error'),
          });
          await assert.rejects(
            sqlFailStore.addMember!(caller, atomicWsId, sqlFailTarget),
            (err: unknown) => {
              assert.ok(
                err !== null && typeof err === 'object' && 'code' in err && err.code === '42501',
                `expected real Postgres RLS violation 42501, got ${String(err)}`,
              );
              return true;
            },
          );
          assert.equal(
            await userCount(sqlFailTarget),
            0,
            'users row provisioned before failed membership INSERT must be rolled back (42501 RLS)',
          );
          assert.equal(await membershipCount(sqlFailTarget), 0);

          const throwStore = createPostgresWorkspacePageStore({
            pool: appPool!,
            adminPool: makeFaultyAdminPool(throwTarget, 'throw'),
          });
          await assert.rejects(
            throwStore.addMember!(caller, atomicWsId, throwTarget),
            /injected membership write failure after provisioning/,
          );
          assert.equal(
            await userCount(throwTarget),
            0,
            'users row provisioned before thrown membership write error must be rolled back',
          );
          assert.equal(await membershipCount(throwTarget), 0);

          const cleanStore = createPostgresWorkspacePageStore({
            pool: appPool!,
            adminPool: adminPool!,
          });
          await assert.rejects(
            cleanStore.addMember!(outsider, atomicWsId, outsiderTarget),
            (err: unknown) => {
              assert.ok(
                err !== null &&
                  typeof err === 'object' &&
                  'code' in err &&
                  err.code === 'workspace_not_found',
              );
              return true;
            },
          );
          assert.equal(await userCount(outsiderTarget), 0);
          assert.equal(await membershipCount(outsiderTarget), 0);

          for (let i = 0; i < 6; i += 1) {
            const pooled = await adminPool!.query<{
              current_user: string;
              session_user: string;
              ws: string | null;
            }>(
              "SELECT current_user, session_user, current_setting('app.workspace_id', true) AS ws",
            );
            assert.equal(pooled.rows[0]?.current_user, pooled.rows[0]?.session_user);
            assert.ok(pooled.rows[0]?.ws === '' || pooled.rows[0]?.ws === null);
          }

          const healthy = await cleanStore.addMember!(caller, atomicWsId, healthyTarget);
          assert.equal(healthy.created, true);
          assert.equal(healthy.userId, healthyTarget);
          assert.equal(await userCount(healthyTarget), 1);
          assert.equal(await membershipCount(healthyTarget), 1);
        },
      );

      await t.test(
        'runtime left schema v0 ledger and object set untouched with no API DDL artifacts',
        async () => {
          await assertExactSchemaV0Objects();
          const rlsStillForced = await adminPool!.query<{ count: string }>(
            "SELECT count(*)::int AS count FROM pg_class WHERE relname IN ('workspaces', 'pages', 'memberships') AND relrowsecurity AND relforcerowsecurity",
          );
          assert.equal(Number(rlsStillForced.rows[0]?.count), 3);
        },
      );

      assert.deepEqual(poolErrors, []);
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
      for (const pool of [singlePool, ...extraPools.splice(0), appPool, adminPool]) {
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
