import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import test from 'node:test';
import {
  applyMigrations,
  auditWorkspaceClosure,
  withWorkspaceTransaction,
} from '@notnote/db-engine';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import {
  createApiServer,
  createInMemoryWorkspacePageStore,
  createPostgresPageUpdatesStore,
  createPostgresSyntheticImportService,
  createPostgresWorkspacePageStore,
  resolveStubUserId,
  runServer,
  type Environment,
  type SignalSource,
} from '../dist/index.js';
import {
  runDuplicateAccessAndTrashCases,
  runDuplicateLimitAndBodyCases,
  runDuplicateSubtreeCases,
  type DupAssert,
  type DupCall,
  type DupUsers,
} from '../test/page-duplicate-cases.ts';
import {
  bulkMoveHttpCases,
  type BulkMoveCaseEnv,
  type BulkMoveCaseReply,
} from '../test/bulk-move-cases.ts';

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
  assert.deepEqual(keys, ['cover', 'icon', 'id', 'kind', 'parentId', 'title']);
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
              icon: null,
              cover: null,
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
        'workspace page content search stores text, requires edit, and respects ACL and updated_at',
        async () => {
          const subjectA = `content-search-a-${randomUUID()}`;
          const subjectB = `content-search-b-${randomUUID()}`;
          const subjectC = `content-search-c-${randomUUID()}`;
          const userA = resolveStubUserId(subjectA);
          const userB = resolveStubUserId(subjectB);
          const userC = resolveStubUserId(subjectC);
          await insertUser(adminPool!, userA, `stub:${subjectA}`, 'Content Search A');
          await insertUser(adminPool!, userB, `stub:${subjectB}`, 'Content Search B');
          await insertUser(adminPool!, userC, `stub:${subjectC}`, 'Content Search C');
          const ws = randomUUID();
          await seedWorkspace(
            adminPool!,
            ws,
            'Content Search IT WS',
            `content-search-${ws.slice(0, 8)}`,
            [userA, userB],
          );
          const tokA = tokenFor(subjectA);
          const tokB = tokenFor(subjectB);
          const tokC = tokenFor(subjectC);
          const pagesBase = `/v1/workspaces/${ws}/pages`;
          const searchBase = `/v1/workspaces/${ws}/search`;
          const searchTextUrl = (id: string) => `${pagesBase}/${id}/search-text`;
          const errCodeOf = (body: unknown) => (body as { error: { code: string } }).error.code;
          const createAsA = async (title: string): Promise<string> => {
            const res = await requestJson(baseUrl, tokA, 'POST', pagesBase, { title });
            assert.equal(res.status, 201);
            return assertPageShape(res.json).id;
          };

          const pub = await createAsA('ContentSearchPublicTitle');
          const secret = await createAsA('ContentSearchSecretTitle');
          const trashed = await createAsA('ContentSearchTrashedTitle');
          const none = await requestJson(
            baseUrl,
            tokA,
            'PUT',
            `/v1/workspaces/${ws}/pages/${secret}/grants/${userB}`,
            { level: 'none' },
          );
          assert.equal(none.status, 200);

          const before = await adminPool!.query<{ updated_at: Date | string }>(
            'SELECT updated_at FROM pages WHERE workspace_id = $1 AND id = $2',
            [ws, pub],
          );
          const bodyText = `${'Intro '.repeat(40)}ZebraUnicorn marker in body${' Outro'.repeat(40)}`;
          const set = await requestJson(baseUrl, tokA, 'PUT', searchTextUrl(pub), {
            text: bodyText,
          });
          assert.equal(set.status, 204);
          assert.equal(set.text, '');
          const stored = await adminPool!.query<{
            search_text: string;
            updated_at: Date | string;
          }>('SELECT search_text, updated_at FROM pages WHERE workspace_id = $1 AND id = $2', [
            ws,
            pub,
          ]);
          assert.equal(stored.rows[0]?.search_text, bodyText);
          assert.equal(
            new Date(String(stored.rows[0]?.updated_at)).getTime(),
            new Date(String(before.rows[0]?.updated_at)).getTime(),
            'storing derived search text must not change updated_at',
          );

          const found = await requestJson(
            baseUrl,
            tokA,
            'GET',
            `${searchBase}?q=${encodeURIComponent('  ZEBRAUNICORN  ')}`,
          );
          assert.equal(found.status, 200);
          const hits = (found.json as { pages: Record<string, unknown>[] }).pages;
          assert.equal(hits.length, 1);
          const hit = hits[0];
          assert.ok(hit !== undefined);
          assert.equal(hit['id'], pub);
          assert.equal(typeof hit['snippet'], 'string');
          const snippet = String(hit['snippet']);
          assert.ok(snippet.length <= 160);
          assert.ok(snippet.includes('ZebraUnicorn'));
          assert.deepEqual(Object.keys(hit).sort(), [
            'cover',
            'icon',
            'id',
            'kind',
            'parentId',
            'snippet',
            'title',
          ]);
          assert.equal('search_text' in hit, false);

          const titleHit = await requestJson(
            baseUrl,
            tokA,
            'GET',
            `${searchBase}?q=ContentSearchPublicTitle`,
          );
          assert.equal(titleHit.status, 200);
          const titlePages = (titleHit.json as { pages: PageShape[] }).pages;
          assert.equal(titlePages.length, 1);
          assertPageShape(titlePages[0]);

          const secretMarker = `SecretZebraMarker${randomUUID()}`;
          assert.equal(
            (await requestJson(baseUrl, tokA, 'PUT', searchTextUrl(secret), { text: secretMarker }))
              .status,
            204,
          );
          const bSecret = await requestJson(
            baseUrl,
            tokB,
            'GET',
            `${searchBase}?q=${encodeURIComponent(secretMarker)}`,
          );
          assert.equal(bSecret.status, 200);
          assert.deepEqual((bSecret.json as { pages: unknown[] }).pages, []);
          assert.ok(!bSecret.text.includes(secretMarker));
          assert.ok(!bSecret.text.includes(secret));
          const aSecret = await requestJson(
            baseUrl,
            tokA,
            'GET',
            `${searchBase}?q=${encodeURIComponent(secretMarker)}`,
          );
          assert.equal(aSecret.status, 200);
          assert.equal((aSecret.json as { pages: { id: string }[] }).pages[0]?.id, secret);

          const bNone = await requestJson(baseUrl, tokB, 'PUT', searchTextUrl(secret), {
            text: 'nope',
          });
          assert.equal(bNone.status, 404);
          assert.equal(errCodeOf(bNone.json), 'page_not_found');
          for (const level of ['read', 'comment']) {
            const grant = await requestJson(
              baseUrl,
              tokA,
              'PUT',
              `/v1/workspaces/${ws}/pages/${pub}/grants/${userB}`,
              { level },
            );
            assert.equal(grant.status, 200);
            const refused = await requestJson(baseUrl, tokB, 'PUT', searchTextUrl(pub), {
              text: 'nope',
            });
            assert.equal(refused.status, 403);
            assert.deepEqual(refused.json, { error: 'forbidden' });
          }
          const nonMember = await requestJson(baseUrl, tokC, 'PUT', searchTextUrl(pub), {
            text: 'nope',
          });
          assert.equal(nonMember.status, 404);
          assert.equal(errCodeOf(nonMember.json), 'workspace_not_found');
          const missing = await requestJson(baseUrl, tokA, 'PUT', searchTextUrl(randomUUID()), {
            text: 'nope',
          });
          assert.equal(missing.status, 404);
          assert.equal(errCodeOf(missing.json), 'page_not_found');
          const trashedRes = await requestJson(baseUrl, tokA, 'POST', `/v1/pages/${trashed}/trash`);
          assert.equal(trashedRes.status, 204);
          const trashedSet = await requestJson(baseUrl, tokA, 'PUT', searchTextUrl(trashed), {
            text: 'nope',
          });
          assert.equal(trashedSet.status, 404);
          assert.equal(errCodeOf(trashedSet.json), 'page_not_found');

          const badType = await requestJson(baseUrl, tokA, 'PUT', searchTextUrl(pub), { text: 5 });
          assert.equal(badType.status, 400);
          assert.equal(errCodeOf(badType.json), 'invalid_body');
          const tooLong = await requestJson(baseUrl, tokA, 'PUT', searchTextUrl(pub), {
            text: 'x'.repeat(100_001),
          });
          assert.equal(tooLong.status, 400);
          assert.equal(errCodeOf(tooLong.json), 'invalid_body');
          const wrongMethod = await requestJson(baseUrl, tokA, 'GET', searchTextUrl(pub));
          assert.equal(wrongMethod.status, 405);
          assert.equal(wrongMethod.headers.get('allow'), 'PUT');

          assert.equal(
            (await requestJson(baseUrl, tokA, 'PUT', searchTextUrl(pub), { text: '' })).status,
            204,
          );
          const cleared = await requestJson(baseUrl, tokA, 'GET', `${searchBase}?q=zebraunicorn`);
          assert.deepEqual((cleared.json as { pages: unknown[] }).pages, []);

          const dbRow = randomUUID();
          await adminPool!.query(
            "INSERT INTO pages (workspace_id, id, title, parent_id, kind) VALUES ($1, $2, 'ContentRowCompanion', NULL, 'database_row')",
            [ws, dbRow],
          );
          const rowSet = await requestJson(baseUrl, tokA, 'PUT', searchTextUrl(dbRow), {
            text: 'RowOnlyZebra',
          });
          assert.equal(rowSet.status, 204);
          const rowSearch = await requestJson(baseUrl, tokA, 'GET', `${searchBase}?q=RowOnlyZebra`);
          assert.equal(rowSearch.status, 200);
          assert.deepEqual((rowSearch.json as { pages: unknown[] }).pages, []);

          const list = await requestJson(baseUrl, tokA, 'GET', pagesBase);
          assert.equal(list.status, 200);
          for (const p of list.json as PageShape[]) assertPageShape(p);
        },
      );

      await t.test(
        'search keeps JS toLowerCase parity for tricky Unicode and SQL lower() prefilter is unsafe',
        async () => {
          const subject = `unicode-search-${randomUUID()}`;
          const user = resolveStubUserId(subject);
          await insertUser(adminPool!, user, `stub:${subject}`, 'Unicode Search');
          const ws = randomUUID();
          await seedWorkspace(
            adminPool!,
            ws,
            'Unicode Search IT WS',
            `unicode-search-${ws.slice(0, 8)}`,
            [user],
          );
          const tok = tokenFor(subject);
          const pagesBase = `/v1/workspaces/${ws}/pages`;
          const searchBase = `/v1/workspaces/${ws}/search`;
          const create = async (title: string): Promise<string> => {
            const res = await requestJson(baseUrl, tok, 'POST', pagesBase, { title });
            assert.equal(res.status, 201);
            return assertPageShape(res.json).id;
          };
          const titles = [
            '100% Roadmap',
            'under_score',
            '\u0130stanbul',
            'Stra\u00dfe',
            'STRASSE',
            'Smile \u{1F600} Emoji',
            '\u039f\u03a3',
          ];
          for (const title of titles) await create(title);
          const contentOnly = await create('TrickyBody');
          const contentText =
            '100% under_score \u0130stanbul Stra\u00dfe STRASSE \u{1F600} \u039f\u03a3';
          const setContent = await requestJson(
            baseUrl,
            tok,
            'PUT',
            `${pagesBase}/${contentOnly}/search-text`,
            { text: contentText },
          );
          assert.equal(setContent.status, 204);

          const rows = (
            await adminPool!.query<{ id: string; title: string; search_text: string }>(
              "SELECT id, title, search_text FROM pages WHERE workspace_id = $1 AND kind = 'page' AND trash_root_id IS NULL ORDER BY created_at ASC, id ASC",
              [ws],
            )
          ).rows;
          const jsMatches = (needle: string): string[] =>
            rows
              .filter(
                (row) =>
                  row.title.toLowerCase().includes(needle) ||
                  row.search_text.toLowerCase().includes(needle),
              )
              .map((row) => row.id);
          const sqlPrefilterMatches = async (needle: string): Promise<Set<string>> => {
            const result = await adminPool!.query<{ id: string }>(
              "SELECT id FROM pages WHERE workspace_id = $1 AND kind = 'page' AND trash_root_id IS NULL AND (strpos(lower(title), $2) > 0 OR strpos(lower(search_text), $2) > 0)",
              [ws, needle],
            );
            return new Set(result.rows.map((row) => row.id));
          };

          const queries = [
            '%',
            '_',
            '100%',
            'under_score',
            'istanbul',
            '\u0130',
            '\u0130STANBUL',
            '\u0130stanbul',
            '\u00df',
            '\u1e9e',
            'SS',
            'strasse',
            'STRASSE',
            '\u{1F600}',
            'emoji',
            '\u039f\u03a3',
            '\u039f\u03a3'.toLowerCase(),
            'nothing-matches',
          ];
          let sqlDroppedJsMatch = false;
          for (const query of queries) {
            const needle = query.trim().toLowerCase();
            const expected = jsMatches(needle);
            const response = await requestJson(
              baseUrl,
              tok,
              'GET',
              `${searchBase}?q=${encodeURIComponent(query)}`,
            );
            assert.equal(response.status, 200);
            const actual = (response.json as { pages: { id: string }[] }).pages.map((p) => p.id);
            assert.deepEqual(actual, expected, `query ${JSON.stringify(query)}`);
            const sqlIds = await sqlPrefilterMatches(needle);
            if (expected.some((id) => !sqlIds.has(id))) sqlDroppedJsMatch = true;
          }
          assert.equal(
            sqlDroppedJsMatch,
            true,
            'SQL lower() prefilter drops rows JS toLowerCase() keeps; do not use it as a prefilter',
          );
          const dotted = '\u0130'.toLowerCase();
          const dottedExpected = jsMatches(dotted);
          assert.ok(dottedExpected.length > 0);
          const dottedSql = await sqlPrefilterMatches(dotted);
          assert.ok(dottedExpected.some((id) => !dottedSql.has(id)));
          const finalSigma = '\u039f\u03a3'.toLowerCase();
          const sigmaExpected = jsMatches(finalSigma);
          assert.ok(sigmaExpected.length > 0);
          const sigmaSql = await sqlPrefilterMatches(finalSigma);
          assert.ok(sigmaExpected.some((id) => !sigmaSql.has(id)));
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

test('page breadcrumbs ACL and ordering over Postgres RLS', { timeout: 120_000 }, async () => {
  const baseAppUrl = requireEnv('DATABASE_URL');
  const baseAdminUrl = requireEnv('DATABASE_ADMIN_URL');
  const testDb = `notnote_api_bc_it_${randomBytes(6).toString('hex')}`;
  assert.match(testDb, /^notnote_api_bc_it_[0-9a-f]{12}$/);
  const adminTestUrl = withDatabaseName(baseAdminUrl, testDb);
  const appTestUrl = withDatabaseName(baseAppUrl, testDb);

  const maintenancePool = new Pool({ connectionString: baseAdminUrl, max: 1 });
  const adminPool = new Pool({ connectionString: adminTestUrl, max: 4 });
  const poolErrors: Error[] = [];
  for (const p of [maintenancePool, adminPool]) {
    p.on('error', (err: Error) => poolErrors.push(err));
  }

  const signals = new EventEmitter();
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const stdout = {
    write: (chunk: string) => {
      outChunks.push(chunk);
    },
  };
  const stderr = {
    write: (chunk: string) => {
      errChunks.push(chunk);
    },
  };
  let createdDb = false;
  let bodyFailed = false;
  let srvDone: Promise<number> | undefined;

  try {
    await maintenancePool.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
    createdDb = true;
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

    srvDone = runServer({
      env: {
        API_HOST: '127.0.0.1',
        API_PORT: '0',
        DATABASE_URL: appTestUrl,
        DATABASE_ADMIN_URL: adminTestUrl,
      },
      signals,
      stdout,
      stderr,
      stopLimitMs: 2_000,
    });

    let baseUrl = '';
    for (let i = 0; i < 200 && baseUrl === ''; i += 1) {
      const line = outChunks
        .join('')
        .split('\n')
        .find((l) => l.startsWith('Listening on http://'));
      baseUrl = line === undefined ? '' : line.slice('Listening on '.length).trim();
      if (baseUrl === '') await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.notEqual(baseUrl, '', 'runServer must print Listening URL');

    const uA = randomUUID();
    const uB = randomUUID();
    const uX = randomUUID();
    await insertUser(adminPool, uA, `stub:${uA}`, 'Breadcrumb User A');
    await insertUser(adminPool, uB, `stub:${uB}`, 'Breadcrumb User B');
    await insertUser(adminPool, uX, `stub:${uX}`, 'Breadcrumb Outsider X');

    const wsA = randomUUID();
    const wsB = randomUUID();
    await seedWorkspace(adminPool, wsA, 'Breadcrumbs WS A', `bc-a-${wsA.slice(0, 8)}`, [uA, uB]);
    await seedWorkspace(adminPool, wsB, 'Breadcrumbs WS B', `bc-b-${wsB.slice(0, 8)}`, [uX]);

    const tokenA = tokenFor(uA);
    const tokenB = tokenFor(uB);
    const tokenX = tokenFor(uX);
    const crumbUrl = (ws: string, pageId: string) =>
      `/v1/workspaces/${ws}/pages/${pageId}/breadcrumbs`;
    const errCodeOf = (body: unknown) => (body as { error: { code: string } }).error.code;

    const createAs = async (token: string, ws: string, title: string, parentId?: string) => {
      const res = await requestJson(baseUrl, token, 'POST', `/v1/workspaces/${ws}/pages`, {
        title,
        ...(parentId === undefined ? {} : { parentId }),
      });
      assert.equal(res.status, 201, res.text);
      return assertPageShape(res.json);
    };

    const getBreadcrumbs = async (token: string | undefined, ws: string, pageId: string) =>
      requestJson(baseUrl, token, 'GET', crumbUrl(ws, pageId));

    const assertBreadcrumbList = (
      res: Awaited<ReturnType<typeof requestJson>>,
      expectedIds: string[],
    ) => {
      assert.equal(res.status, 200, res.text);
      assert.deepEqual(Object.keys(res.json as object), ['ancestors']);
      const items = (res.json as { ancestors: unknown[] }).ancestors;
      assert.ok(Array.isArray(items));
      const parsed = items.map((item) => assertPageShape(item));
      assert.deepEqual(
        parsed.map((p) => p.id),
        expectedIds,
      );
      for (const p of parsed) {
        assert.equal(p.id, p.id.toLowerCase());
        assert.ok(p.kind === 'page' || p.kind === 'database_row');
      }
      return parsed;
    };

    const rootTitle = 'BreadcrumbRootAlpha';
    const childTitle = 'BreadcrumbChildBeta';
    const grandTitle = 'BreadcrumbGrandGamma';
    const root = await createAs(tokenA, wsA, rootTitle);
    const child = await createAs(tokenA, wsA, childTitle, root.id);
    const grandchild = await createAs(tokenA, wsA, grandTitle, child.id);

    const ancCountRes = await adminPool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM page_ancestors WHERE workspace_id=$1 AND page_id=$2',
      [wsA, grandchild.id],
    );
    assert.ok((ancCountRes.rows[0]?.n ?? 0) >= 2, 'grandchild has proper ancestor rows');
    assert.equal(ancCountRes.rows[0]?.n, 2);
    const ancRows = await adminPool.query<{ ancestor_id: string; depth: number }>(
      'SELECT ancestor_id, depth FROM page_ancestors WHERE workspace_id=$1 AND page_id=$2 ORDER BY depth ASC',
      [wsA, grandchild.id],
    );
    assert.deepEqual(
      ancRows.rows.map((r) => ({
        id: String(r.ancestor_id).toLowerCase(),
        depth: Number(r.depth),
      })),
      [
        { id: child.id, depth: 1 },
        { id: root.id, depth: 2 },
      ],
    );

    const gRes = await getBreadcrumbs(tokenA, wsA, grandchild.id);
    const gItems = assertBreadcrumbList(gRes, [root.id, child.id]);
    assert.deepEqual(
      gItems.map((p) => p.title),
      [rootTitle, childTitle],
    );
    assert.equal(gItems[0]?.parentId, null);
    assert.equal(gItems[1]?.parentId, root.id);

    const rootCrumb = await getBreadcrumbs(tokenA, wsA, root.id);
    assertBreadcrumbList(rootCrumb, []);
    assert.deepEqual(rootCrumb.json, { ancestors: [] });
    assertBreadcrumbList(await getBreadcrumbs(tokenA, wsA, child.id), [root.id]);

    const root2Title = 'BreadcrumbRootTwo';
    const root2 = await createAs(tokenA, wsA, root2Title);
    const root2Child = await createAs(tokenA, wsA, 'BreadcrumbRootTwoChild', root2.id);

    const moveRes = await requestJson(baseUrl, tokenA, 'PATCH', `/v1/pages/${grandchild.id}`, {
      parentId: root2.id,
    });
    assert.equal(moveRes.status, 200, moveRes.text);
    const movedCrumb = assertBreadcrumbList(await getBreadcrumbs(tokenA, wsA, grandchild.id), [
      root2.id,
    ]);
    assert.deepEqual(
      movedCrumb.map((p) => p.title),
      [root2Title],
    );

    const movedAnc = await adminPool.query<{ ancestor_id: string }>(
      'SELECT ancestor_id FROM page_ancestors WHERE workspace_id=$1 AND page_id=$2',
      [wsA, grandchild.id],
    );
    assert.deepEqual(
      movedAnc.rows.map((r) => String(r.ancestor_id).toLowerCase()),
      [root2.id],
      'old page_ancestors rows replaced by new root closure',
    );
    assertBreadcrumbList(await getBreadcrumbs(tokenA, wsA, child.id), [root.id]);

    const moveBack = await requestJson(baseUrl, tokenA, 'PATCH', `/v1/pages/${grandchild.id}`, {
      parentId: child.id,
    });
    assert.equal(moveBack.status, 200, moveBack.text);
    assertBreadcrumbList(await getBreadcrumbs(tokenA, wsA, grandchild.id), [root.id, child.id]);

    const upsertGrantSql =
      "INSERT INTO grants (workspace_id, page_id, user_id, level) VALUES ($1, $2, $3, 'none') ON CONFLICT (workspace_id, page_id, user_id) WHERE page_id IS NOT NULL AND user_id IS NOT NULL DO UPDATE SET level = EXCLUDED.level, updated_at = now()";
    await adminPool.query(upsertGrantSql, [wsA, root.id, uA]);

    const aListRes = await requestJson(baseUrl, tokenA, 'GET', `/v1/workspaces/${wsA}/pages`);
    assert.equal(aListRes.status, 200);
    const aListIds = new Set((aListRes.json as PageShape[]).map((p) => p.id));
    assert.ok(!aListIds.has(root.id), 'listPages hides none-granted root for A');
    assert.ok(!aListIds.has(child.id), 'listPages hides child in none subtree for A');
    assert.ok(!aListIds.has(grandchild.id), 'listPages hides grandchild in none subtree for A');
    assert.ok(aListIds.has(root2Child.id));

    for (const hiddenId of [root.id, child.id, grandchild.id]) {
      const res = await getBreadcrumbs(tokenA, wsA, hiddenId);
      assert.equal(res.status, 404, res.text);
      assert.equal(errCodeOf(res.json), 'page_not_found');
      assert.ok(!res.text.includes(rootTitle), 'hidden root title must not leak');
      assert.ok(!res.text.includes(childTitle), 'hidden child title must not leak');
      assert.ok(!res.text.includes(grandTitle), 'hidden grandchild title must not leak');
    }

    const visibleForA = assertBreadcrumbList(await getBreadcrumbs(tokenA, wsA, root2Child.id), [
      root2.id,
    ]);
    for (const item of visibleForA) assert.ok(aListIds.has(item.id));
    assert.ok(!(await getBreadcrumbs(tokenA, wsA, root2.id)).text.includes(rootTitle));

    const bGrand = assertBreadcrumbList(await getBreadcrumbs(tokenB, wsA, grandchild.id), [
      root.id,
      child.id,
    ]);
    assert.deepEqual(
      bGrand.map((p) => p.title),
      [rootTitle, childTitle],
    );

    const crossMember = await getBreadcrumbs(tokenX, wsA, grandchild.id);
    assert.equal(crossMember.status, 404);
    assert.equal(errCodeOf(crossMember.json), 'workspace_not_found');
    assert.ok(!crossMember.text.includes(rootTitle));

    const crossTenantTarget = await getBreadcrumbs(tokenX, wsB, grandchild.id);
    assert.equal(crossTenantTarget.status, 404);
    assert.equal(errCodeOf(crossTenantTarget.json), 'page_not_found');
    assert.ok(!crossTenantTarget.text.includes(rootTitle));

    const noAuth = await getBreadcrumbs(undefined, wsA, grandchild.id);
    assert.equal(noAuth.status, 401);
    assert.equal(errCodeOf(noAuth.json), 'invalid_token');

    const badWs = await getBreadcrumbs(tokenB, 'not-a-uuid', grandchild.id);
    assert.equal(badWs.status, 400);
    assert.equal(errCodeOf(badWs.json), 'invalid_workspace_id');

    const badPage = await getBreadcrumbs(tokenB, wsA, 'not-a-uuid');
    assert.equal(badPage.status, 400);
    assert.equal(errCodeOf(badPage.json), 'invalid_page_id');

    const postMethod = await requestJson(baseUrl, tokenB, 'POST', crumbUrl(wsA, grandchild.id), {});
    assert.equal(postMethod.status, 405);
    assert.equal(postMethod.headers.get('allow'), 'GET');

    assert.deepEqual(poolErrors, []);
    assert.equal(errChunks.join(''), '');
  } catch (error) {
    bodyFailed = true;
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];
    if (srvDone !== undefined) {
      try {
        if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
      } catch (error) {
        cleanupErrors.push(error);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const code = await Promise.race([
          srvDone,
          new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), 10_000);
          }),
        ]);
        assert.equal(code, 0);
      } catch (error) {
        cleanupErrors.push(error);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    try {
      await adminPool.end();
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      if (createdDb) {
        await maintenancePool.query(`DROP DATABASE IF EXISTS "${testDb}" WITH (FORCE)`);
        assert.equal(
          await countFor(
            maintenancePool,
            'SELECT count(*)::int AS count FROM pg_database WHERE datname = $1',
            [testDb],
          ),
          0,
          'temporary breadcrumbs test database must be dropped',
        );
      }
    } catch (error) {
      cleanupErrors.push(error);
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
});

test('workspace detail and rename over Postgres RLS', { timeout: 120_000 }, async () => {
  const baseAppUrl = requireEnv('DATABASE_URL');
  const baseAdminUrl = requireEnv('DATABASE_ADMIN_URL');
  const testDb = `notnote_api_wd_it_${randomBytes(6).toString('hex')}`;
  assert.match(testDb, /^notnote_api_wd_it_[0-9a-f]{12}$/);
  const adminTestUrl = withDatabaseName(baseAdminUrl, testDb);
  const appTestUrl = withDatabaseName(baseAppUrl, testDb);

  const maintenancePool = new Pool({ connectionString: baseAdminUrl, max: 1 });
  const adminPool = new Pool({ connectionString: adminTestUrl, max: 2 });
  const poolErrors: Error[] = [];
  for (const p of [maintenancePool, adminPool]) {
    p.on('error', (err: Error) => poolErrors.push(err));
  }

  const signals = new EventEmitter();
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  let createdDb = false;
  let srvDone: Promise<number> | undefined;

  try {
    await maintenancePool.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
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

    srvDone = runServer({
      env: {
        API_HOST: '127.0.0.1',
        API_PORT: '0',
        DATABASE_URL: appTestUrl,
        DATABASE_ADMIN_URL: adminTestUrl,
      },
      signals,
      stdout: { write: (chunk: string) => outChunks.push(chunk) },
      stderr: { write: (chunk: string) => errChunks.push(chunk) },
      stopLimitMs: 2_000,
    });

    let baseUrl = '';
    for (let i = 0; i < 200 && baseUrl === ''; i += 1) {
      const line = outChunks
        .join('')
        .split('\n')
        .find((l) => l.startsWith('Listening on http://'));
      baseUrl = line === undefined ? '' : line.slice('Listening on '.length).trim();
      if (baseUrl === '') await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.notEqual(baseUrl, '', 'runServer must print Listening URL');

    const tokenA = tokenFor(randomUUID());
    const tokenB = tokenFor(randomUUID());
    const createAs = async (token: string, name: string, slug: string) => {
      const res = await requestJson(baseUrl, token, 'POST', '/v1/workspaces', { name, slug });
      assert.equal(res.status, 201, res.text);
      return res.json as WorkspaceShape;
    };
    const listItem = async (token: string, id: string) => {
      const res = await requestJson(baseUrl, token, 'GET', '/v1/workspaces');
      assert.equal(res.status, 200, res.text);
      return (res.json as WorkspaceShape[]).find((item) => item.id === id);
    };
    const allRows = async () => {
      const res = await adminPool.query<{ id: string; name: string; slug: string; upd: string }>(
        'SELECT id, name, slug, updated_at::text AS upd FROM workspaces ORDER BY slug',
      );
      return res.rows;
    };
    const errCodeOf = (body: unknown) => (body as { error: { code: string } }).error.code;

    const wsA = await createAs(tokenA, 'Detail A', 'detail-a');
    const wsB = await createAs(tokenB, 'Detail B', 'detail-b');
    const pathA = `/v1/workspaces/${wsA.id}`;
    const created = await allRows();

    const detail = await requestJson(baseUrl, tokenA, 'GET', pathA);
    assert.equal(detail.status, 200, detail.text);
    assert.deepEqual(detail.json, wsA);
    assert.deepEqual(detail.json, await listItem(tokenA, wsA.id));

    const renamed = await requestJson(baseUrl, tokenA, 'PATCH', pathA, { name: '  Renamed A  ' });
    assert.equal(renamed.status, 200, renamed.text);
    assert.deepEqual(renamed.json, { ...wsA, name: 'Renamed A' });
    assert.deepEqual(await listItem(tokenA, wsA.id), renamed.json);
    const row = await adminPool.query<{ name: string; slug: string }>(
      'SELECT name, slug FROM workspaces WHERE id = $1',
      [wsA.id],
    );
    assert.deepEqual(row.rows, [{ name: 'Renamed A', slug: 'detail-a' }]);

    const settled = await allRows();
    assert.notEqual(settled[0]?.upd, created[0]?.upd, 'rename bumps updated_at');
    assert.deepEqual(settled[1], created[1], 'other workspace is untouched');

    for (const body of [
      { name: 'ok', slug: 'hijack' },
      { name: '   ' },
      { name: 'x'.repeat(500) },
      {},
    ]) {
      const invalid = await requestJson(baseUrl, tokenA, 'PATCH', pathA, body);
      assert.equal(invalid.status, 400, invalid.text);
      assert.equal(errCodeOf(invalid.json), 'invalid_body');
    }
    assert.deepEqual(await allRows(), settled, 'invalid bodies change zero rows');

    const tokenOutsider = tokenFor(randomUUID());
    for (const token of [tokenB, tokenOutsider]) {
      const pages = await requestJson(baseUrl, token, 'GET', `${pathA}/pages`);
      assert.equal(pages.status, 404, pages.text);
      assert.equal(errCodeOf(pages.json), 'workspace_not_found');
      for (const denied of [
        await requestJson(baseUrl, token, 'GET', pathA),
        await requestJson(baseUrl, token, 'PATCH', pathA, { name: 'Hijacked' }),
      ]) {
        assert.equal(denied.status, pages.status, denied.text);
        assert.deepEqual(denied.json, pages.json);
      }
    }
    assert.deepEqual(await allRows(), settled, 'denied callers change zero rows');
    assert.deepEqual(await listItem(tokenB, wsB.id), wsB);

    const missing = await requestJson(baseUrl, tokenA, 'GET', `/v1/workspaces/${randomUUID()}`);
    assert.equal(missing.status, 404, missing.text);
    assert.equal(errCodeOf(missing.json), 'workspace_not_found');

    assert.deepEqual(poolErrors, []);
    assert.equal(errChunks.join(''), '');
  } finally {
    try {
      if (srvDone !== undefined) {
        signals.emit('SIGTERM');
        assert.equal(await srvDone, 0);
      }
    } finally {
      try {
        await adminPool.end();
        if (createdDb) {
          await maintenancePool.query(`DROP DATABASE IF EXISTS "${testDb}" WITH (FORCE)`);
        }
      } finally {
        await maintenancePool.end();
      }
    }
  }
});

test('workspace members over Postgres RLS', { timeout: 120_000 }, async () => {
  const baseAppUrl = requireEnv('DATABASE_URL');
  const baseAdminUrl = requireEnv('DATABASE_ADMIN_URL');
  const testDb = `notnote_api_wm_it_${randomBytes(6).toString('hex')}`;
  assert.match(testDb, /^notnote_api_wm_it_[0-9a-f]{12}$/);
  const adminTestUrl = withDatabaseName(baseAdminUrl, testDb);
  const appTestUrl = withDatabaseName(baseAppUrl, testDb);

  const maintenancePool = new Pool({ connectionString: baseAdminUrl, max: 1 });
  const adminPool = new Pool({ connectionString: adminTestUrl, max: 2 });
  const poolErrors: Error[] = [];
  for (const p of [maintenancePool, adminPool]) {
    p.on('error', (err: Error) => poolErrors.push(err));
  }

  const signals = new EventEmitter();
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  let createdDb = false;
  let srvDone: Promise<number> | undefined;

  try {
    await maintenancePool.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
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

    srvDone = runServer({
      env: {
        API_HOST: '127.0.0.1',
        API_PORT: '0',
        DATABASE_URL: appTestUrl,
        DATABASE_ADMIN_URL: adminTestUrl,
      },
      signals,
      stdout: { write: (chunk: string) => outChunks.push(chunk) },
      stderr: { write: (chunk: string) => errChunks.push(chunk) },
      stopLimitMs: 2_000,
    });

    let baseUrl = '';
    for (let i = 0; i < 200 && baseUrl === ''; i += 1) {
      const line = outChunks
        .join('')
        .split('\n')
        .find((l) => l.startsWith('Listening on http://'));
      baseUrl = line === undefined ? '' : line.slice('Listening on '.length).trim();
      if (baseUrl === '') await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.notEqual(baseUrl, '', 'runServer must print Listening URL');

    interface MemberShape {
      userId: string;
      displayName: string;
      createdAt: string;
    }
    const call = (user: string, method: string, path: string, body?: unknown) =>
      requestJson(baseUrl, tokenFor(user), method, path, body);
    const ok = async (user: string, method: string, path: string, body?: unknown) => {
      const res = await call(user, method, path, body);
      assert.ok(res.status === 200 || res.status === 201, `${method} ${path}: ${res.text}`);
      return res.json;
    };
    const errCodeOf = (body: unknown) => (body as { error: { code: string } }).error.code;
    const listMembers = async (user: string, wsId: string) => {
      const json = await ok(user, 'GET', `/v1/workspaces/${wsId}/members`);
      assert.deepEqual(Object.keys(json as object), ['members']);
      return (json as { members: MemberShape[] }).members;
    };
    const snapshot = async () => {
      const users = await adminPool.query('SELECT * FROM users ORDER BY id');
      const memberships = await adminPool.query(
        'SELECT * FROM memberships ORDER BY workspace_id, user_id',
      );
      return { users: users.rows, memberships: memberships.rows };
    };

    const owner = randomUUID();
    const stranger = randomUUID();
    const carol = randomUUID();
    const racer = randomUUID();
    const returning = randomUUID();
    const ghost = randomUUID();
    const wsA = (
      (await ok(owner, 'POST', '/v1/workspaces', { name: 'A', slug: 'mem-a' })) as {
        id: string;
      }
    ).id;
    const wsB = (
      (await ok(stranger, 'POST', '/v1/workspaces', { name: 'B', slug: 'mem-b' })) as {
        id: string;
      }
    ).id;
    const base = `/v1/workspaces/${wsA}`;
    const membersA = `${base}/members`;
    await adminPool.query(
      'INSERT INTO users (id, oidc_subject, display_name, email) VALUES ($1, $2, $3, $4)',
      [carol, 'secret-subject-carol', 'Carol', 'carol@secret.test'],
    );
    await insertUser(adminPool, racer, `stub:${racer}`, 'Racer');
    await insertUser(adminPool, returning, `stub:${returning}`, 'Returning');

    const openPage = (await ok(owner, 'POST', `${base}/pages`, { title: 'Open' })) as PageShape;
    const hiddenPage = (await ok(owner, 'POST', `${base}/pages`, { title: 'Hidden' })) as PageShape;
    const createDb = async (title: string) =>
      (await ok(owner, 'POST', `${base}/databases`, {
        title,
        properties: [{ name: 'Name', type: 'title' }],
      })) as { id: string; dataSourceId: string };
    const openDb = await createDb('Open DB');
    const hiddenDb = await createDb('Hidden DB');
    const dbIdsFor = async (user: string) =>
      ((await ok(user, 'GET', `${base}/databases`)) as { databases: { id: string }[] }).databases
        .map((db) => db.id)
        .sort();

    // List, and callers who are not members.
    const [creator, ...others] = await listMembers(owner, wsA);
    assert.deepEqual(others, []);
    assert.deepEqual(Object.keys(creator ?? {}), ['userId', 'displayName', 'createdAt']);
    assert.equal(creator?.userId, owner);
    assert.equal(creator?.displayName, owner);

    const before = await snapshot();
    const noAccess = await call(stranger, 'GET', membersA);
    assert.equal(noAccess.status, 404, noAccess.text);
    assert.equal(errCodeOf(noAccess.json), 'workspace_not_found');
    for (const path of [membersA, `/v1/workspaces/${randomUUID()}/members`]) {
      for (const body of [{ userId: carol }, { userId: owner }, { userId: ghost }, {}]) {
        const denied = await call(stranger, 'POST', path, body);
        assert.equal(denied.status, 404, denied.text);
        assert.deepEqual(denied.json, noAccess.json, 'nothing about the target is revealed');
      }
    }
    const crossTenant = await call(owner, 'POST', `/v1/workspaces/${wsB}/members`, {
      userId: owner,
    });
    assert.equal(crossTenant.status, 404, crossTenant.text);
    assert.deepEqual(crossTenant.json, noAccess.json);

    // Unknown users and invalid bodies write nothing.
    const unknown = await call(owner, 'POST', membersA, { userId: ghost });
    assert.equal(unknown.status, 404, unknown.text);
    assert.equal(errCodeOf(unknown.json), 'user_not_found');
    for (const body of [{}, { userId: 'x' }, { userId: carol, role: 'owner' }]) {
      const invalid = await call(owner, 'POST', membersA, body);
      assert.equal(invalid.status, 400, invalid.text);
      assert.equal(errCodeOf(invalid.json), 'invalid_body');
    }
    assert.deepEqual(await snapshot(), before, 'users and memberships are unchanged');

    // Add and repeat.
    const added = await call(owner, 'POST', membersA, { userId: carol });
    assert.equal(added.status, 201, added.text);
    const carolMember = added.json as MemberShape;
    assert.deepEqual(Object.keys(carolMember), ['userId', 'displayName', 'createdAt']);
    assert.equal(carolMember.userId, carol);
    assert.equal(carolMember.displayName, 'Carol');
    assert.equal(new Date(carolMember.createdAt).toISOString(), carolMember.createdAt);
    for (const [caller, userId] of [
      [owner, carol.toUpperCase()],
      [carol, carol],
    ] as const) {
      const repeat = await call(caller, 'POST', membersA, { userId });
      assert.equal(repeat.status, 200, repeat.text);
      assert.deepEqual(repeat.json, carolMember);
    }
    assert.deepEqual(await listMembers(carol, wsA), [creator, carolMember]);
    const listedText = (await call(owner, 'GET', membersA)).text;
    assert.ok(!listedText.includes('secret'), 'oidc_subject and email are never returned');

    // Two concurrent adds. An uncommitted insert of the same row holds both until its rollback,
    // so they are certain to overlap.
    const holder = await adminPool.connect();
    let race: ReturnType<typeof call>[] = [];
    try {
      await holder.query('BEGIN');
      await holder.query('INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)', [
        wsA,
        racer,
      ]);
      race = [1, 2].map(() => call(owner, 'POST', membersA, { userId: racer }));
      let waiting = 0;
      for (let i = 0; i < 200 && waiting < 2; i += 1) {
        waiting = await countFor(
          maintenancePool,
          "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock' AND state = 'active'",
          [testDb],
        );
        if (waiting < 2) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(waiting, 2, 'both adds wait for the same membership row');
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const raced = await Promise.all(race);
    assert.deepEqual(raced.map((res) => res.status).sort(), [200, 201]);
    assert.deepEqual(raced[0]?.json, raced[1]?.json);
    assert.equal((await listMembers(owner, wsA)).filter((m) => m.userId === racer).length, 1);

    // A new member has `manage` on pages and databases without grants.
    const carolPages = (await ok(carol, 'GET', `${base}/pages`)) as PageShape[];
    assert.deepEqual(
      carolPages.map((p) => p.id),
      [openPage.id, hiddenPage.id],
    );
    await ok(carol, 'GET', `${base}/pages/${openPage.id}/grants`);
    await ok(carol, 'PATCH', `/v1/pages/${openPage.id}`, { title: 'Edited by Carol' });
    assert.deepEqual(await dbIdsFor(carol), [openDb.id, hiddenDb.id].sort());
    await ok(carol, 'GET', `${base}/databases/${openDb.id}/grants`);
    await ok(carol, 'POST', `${base}/data-sources/${openDb.dataSourceId}/rows`, {
      values: { Name: 'Row by Carol' },
    });

    // Grants that were left behind for a user apply again when the user is added.
    await adminPool.query(
      "INSERT INTO grants (workspace_id, page_id, database_id, user_id, level) VALUES ($1, $2, NULL, $4, 'none'), ($1, NULL, $3, $4, 'none')",
      [wsA, hiddenPage.id, hiddenDb.id, returning],
    );
    assert.equal((await call(returning, 'GET', `${base}/pages`)).status, 404);
    assert.equal((await call(owner, 'POST', membersA, { userId: returning })).status, 201);
    const returningPages = (await ok(returning, 'GET', `${base}/pages`)) as PageShape[];
    const returningIds = returningPages.map((p) => p.id);
    assert.ok(returningIds.includes(openPage.id));
    assert.ok(!returningIds.includes(hiddenPage.id), 'a leftover none grant hides the page');
    const hiddenUpdates = await call(returning, 'GET', `${base}/pages/${hiddenPage.id}/updates`);
    assert.equal(hiddenUpdates.status, 404, hiddenUpdates.text);
    assert.equal(errCodeOf(hiddenUpdates.json), 'page_not_found');
    assert.deepEqual(await dbIdsFor(returning), [openDb.id]);
    const hiddenDatabase = await call(returning, 'GET', `${base}/databases/${hiddenDb.id}`);
    assert.equal(hiddenDatabase.status, 404, hiddenDatabase.text);
    assert.equal(errCodeOf(hiddenDatabase.json), 'database_not_found');

    // A restricted member cannot add a second account that would start with `manage`.
    const secondAccount = randomUUID();
    await insertUser(adminPool, secondAccount, `stub:${secondAccount}`, 'Second');
    const restrictedState = await snapshot();
    for (const kind of ['pages/' + openPage.id, 'databases/' + openDb.id]) {
      const grantPath = `${base}/${kind}/grants/${racer}`;
      await ok(owner, 'PUT', grantPath, { level: 'none' });
      for (const userId of [secondAccount, carol, ghost]) {
        const refused = await call(racer, 'POST', membersA, { userId });
        assert.equal(refused.status, 403, refused.text);
        assert.deepEqual(refused.json, { error: 'forbidden' });
      }
      assert.equal((await call(owner, 'DELETE', grantPath)).status, 204);
    }
    assert.deepEqual(await snapshot(), restrictedState);
    assert.equal((await call(racer, 'POST', membersA, { userId: carol })).status, 200);

    // The workspace of the other tenant is unaffected.
    assert.deepEqual(
      (await listMembers(stranger, wsB)).map((m) => m.userId),
      [stranger],
    );
    const foreign = await call(carol, 'GET', `/v1/workspaces/${wsB}/members`);
    assert.equal(foreign.status, 404, foreign.text);
    assert.deepEqual(foreign.json, noAccess.json);

    // Order: created_at first, then user_id for equal times.
    await adminPool.query(
      "UPDATE memberships SET created_at = CASE WHEN user_id = $2 THEN timestamptz '2026-01-02' ELSE timestamptz '2026-01-01' END WHERE workspace_id = $1",
      [wsA, owner],
    );
    assert.deepEqual(
      (await listMembers(owner, wsA)).map((m) => m.userId),
      [...[carol, racer, returning].sort(), owner],
    );

    assert.deepEqual(poolErrors, []);
    assert.equal(errChunks.join(''), '');
  } finally {
    try {
      if (srvDone !== undefined) {
        signals.emit('SIGTERM');
        assert.equal(await srvDone, 0);
      }
    } finally {
      try {
        await adminPool.end();
        if (createdDb) {
          await maintenancePool.query(`DROP DATABASE IF EXISTS "${testDb}" WITH (FORCE)`);
        }
      } finally {
        await maintenancePool.end();
      }
    }
  }
});

test(
  'page duplicate over Postgres RLS copies subtrees and content atomically',
  { timeout: 300_000 },
  async (t) => {
    const baseAppUrl = requireEnv('DATABASE_URL');
    const baseAdminUrl = requireEnv('DATABASE_ADMIN_URL');
    const testDb = `notnote_api_dup_it_${randomBytes(6).toString('hex')}`;
    const maintenancePool = new Pool({ connectionString: baseAdminUrl, max: 1 });
    const poolErrors: Error[] = [];
    maintenancePool.on('error', (err: Error) => poolErrors.push(err));

    let admin: Pool | undefined;
    let app: Pool | undefined;
    let createdDb = false;
    let srvDone: Promise<number> | undefined;
    const signals = new EventEmitter();
    const outChunks: string[] = [];
    const errChunks: string[] = [];
    const httpServers: Server[] = [];

    const dupAssert: DupAssert = {
      eq: (actual, expected, label) => assert.deepEqual(actual, expected, label),
      ok: (value, label) => assert.ok(value, label),
    };
    const makeCall = (baseUrl: string): DupCall => {
      return async (user, method, path, body, rawBody) => {
        const payload =
          rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body);
        const res = await fetch(`${baseUrl}${path}`, {
          method,
          headers: {
            ...(user === '' ? {} : { authorization: `Bearer stub:${user}` }),
            ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(payload === undefined ? {} : { body: payload }),
        });
        const text = await res.text();
        return {
          status: res.status,
          json: text === '' ? undefined : (JSON.parse(text) as unknown),
          allow: res.headers.get('allow'),
        };
      };
    };
    const freshUsers = (): DupUsers => ({
      owner: randomUUID(),
      member: randomUUID(),
      outsider: randomUUID(),
    });

    try {
      await maintenancePool.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
      createdDb = true;
      const adminUrl = withDatabaseName(baseAdminUrl, testDb);
      const appUrl = withDatabaseName(baseAppUrl, testDb);
      admin = new Pool({ connectionString: adminUrl, max: 4 });
      app = new Pool({ connectionString: appUrl, max: 10 });
      admin.on('error', (err: Error) => poolErrors.push(err));
      app.on('error', (err: Error) => poolErrors.push(err));
      assert.deepEqual(await applyMigrations(admin), [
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

      srvDone = runServer({
        env: {
          API_HOST: '127.0.0.1',
          API_PORT: '0',
          DATABASE_URL: appUrl,
          DATABASE_ADMIN_URL: adminUrl,
        },
        signals,
        stdout: { write: (chunk: string) => void outChunks.push(chunk) },
        stderr: { write: (chunk: string) => void errChunks.push(chunk) },
        stopLimitMs: 2_000,
      });
      let runBase = '';
      for (let i = 0; i < 200 && runBase === ''; i += 1) {
        const line = outChunks
          .join('')
          .split('\n')
          .find((l) => l.startsWith('Listening on http://'));
        runBase = line === undefined ? '' : line.slice('Listening on '.length).trim();
        if (runBase === '') await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.notEqual(runBase, '', 'runServer must print Listening URL');

      const pgStore = createPostgresWorkspacePageStore({ pool: app, adminPool: admin });
      const pgUpdates = createPostgresPageUpdatesStore({ pool: app });
      const explicitServer = createApiServer({ store: pgStore, pageUpdatesStore: pgUpdates });
      const defaultUpdatesServer = createApiServer({ store: pgStore });
      httpServers.push(explicitServer, defaultUpdatesServer);
      const explicitBase = await listenOnLoopback(explicitServer);
      const defaultUpdatesBase = await listenOnLoopback(defaultUpdatesServer);

      await t.test(
        'shared subtree, unreadable children, limits and trash cases on runServer',
        async () => {
          const call = makeCall(runBase);
          await runDuplicateSubtreeCases(call, dupAssert, freshUsers());
          await runDuplicateAccessAndTrashCases(call, dupAssert, freshUsers());
          await runDuplicateLimitAndBodyCases(call, dupAssert, freshUsers());
        },
      );
      await t.test('shared cases with explicit Postgres stores on RLS pool', async () => {
        const call = makeCall(explicitBase);
        await runDuplicateSubtreeCases(call, dupAssert, freshUsers());
        await runDuplicateAccessAndTrashCases(call, dupAssert, freshUsers());
        await runDuplicateLimitAndBodyCases(call, dupAssert, freshUsers());
      });
      await t.test(
        'subtree story with default updates store wired to Postgres page store',
        async () => {
          await runDuplicateSubtreeCases(makeCall(defaultUpdatesBase), dupAssert, freshUsers());
        },
      );

      const newWorkspace = async (label: string) => {
        const owner = randomUUID();
        const res = await requestJson(runBase, tokenFor(owner), 'POST', '/v1/workspaces', {
          name: label,
          slug: `dup-it-${randomBytes(4).toString('hex')}`,
        });
        assert.equal(res.status, 201, res.text);
        return { ws: (res.json as WorkspaceShape).id, token: tokenFor(owner), owner };
      };
      const mustJson = async <T>(
        token: string,
        method: string,
        path: string,
        body?: unknown,
      ): Promise<T> => {
        const r = await requestJson(runBase, token, method, path, body);
        assert.ok(r.status >= 200 && r.status < 300, `${method} ${path}: ${r.status} ${r.text}`);
        return r.json as T;
      };

      await t.test(
        'content lands in doc_updates and original rows and updates never change',
        async () => {
          const { ws, token } = await newWorkspace('Doc WS');
          const p = await mustJson<PageShape>(token, 'POST', `/v1/workspaces/${ws}/pages`, {
            title: 'DocRoot',
            icon: '🎯',
            cover: 'https://example.com/doc.png',
          });
          const c = await mustJson<PageShape>(token, 'POST', `/v1/workspaces/${ws}/pages`, {
            title: 'DocKid',
            parentId: p.id,
          });
          const pBytes = [Buffer.from([1, 2, 3, 0]), Buffer.from('hello doc')];
          const cBytes = [Buffer.from([159, 146, 150])];
          for (const [pid, bufs] of [
            [p.id, pBytes],
            [c.id, cBytes],
          ] as const) {
            for (const b of bufs)
              await mustJson(token, 'POST', `/v1/workspaces/${ws}/pages/${pid}/updates`, {
                update: b.toString('base64'),
              });
          }
          const pagesBefore = await admin!.query(
            'SELECT id, updated_at FROM pages WHERE workspace_id = $1 AND id = ANY($2::uuid[]) ORDER BY id',
            [ws, [p.id, c.id]],
          );
          const updatesBefore = await admin!.query(
            'SELECT page_id, seq::text AS seq, update FROM doc_updates WHERE workspace_id = $1 ORDER BY page_id, seq',
            [ws],
          );

          const copy = await mustJson<PageShape & { copiedPageIds: string[]; skipped: number }>(
            token,
            'POST',
            `/v1/workspaces/${ws}/pages/${p.id}/duplicate`,
          );
          assert.equal(copy['skipped'], 0);
          assert.deepEqual(copy.copiedPageIds.length, 2);

          const pagesAfter = await admin!.query(
            'SELECT id, updated_at FROM pages WHERE workspace_id = $1 AND id = ANY($2::uuid[]) ORDER BY id',
            [ws, [p.id, c.id]],
          );
          assert.deepEqual(pagesAfter.rows, pagesBefore.rows, 'original updated_at unchanged');
          const updatesAfterOrig = await admin!.query(
            'SELECT page_id, seq::text AS seq, update FROM doc_updates WHERE workspace_id = $1 AND page_id = ANY($2::uuid[]) ORDER BY page_id, seq',
            [ws, [p.id, c.id]],
          );
          assert.deepEqual(
            updatesAfterOrig.rows,
            updatesBefore.rows,
            'original doc_updates unchanged',
          );

          const kidCopyId = (
            await admin!.query('SELECT id FROM pages WHERE workspace_id = $1 AND parent_id = $2', [
              ws,
              copy.id,
            ])
          ).rows[0].id as string;
          assert.ok(copy.copiedPageIds.includes(kidCopyId));
          const copiedRows = await admin!.query<{ page_id: string; update: Buffer }>(
            'SELECT page_id, update FROM doc_updates WHERE workspace_id = $1 AND page_id = ANY($2::uuid[]) ORDER BY page_id, seq',
            [ws, [copy.id, kidCopyId]],
          );
          const byPage = new Map<string, Buffer[]>();
          for (const r of copiedRows.rows) {
            const list = byPage.get(r.page_id) ?? [];
            list.push(Buffer.from(r.update));
            byPage.set(r.page_id, list);
          }
          assert.deepEqual(byPage.get(copy.id), pBytes);
          assert.deepEqual(byPage.get(kidCopyId), cBytes);
          const closure = await auditWorkspaceClosure(app!, ws);
          assert.ok(closure.isConsistent, JSON.stringify(closure));
        },
      );

      await t.test(
        'a real Postgres trigger failure on the second update of one child leaves it empty and counted in skipped',
        async () => {
          const { ws, token } = await newWorkspace('Trigger WS');
          const root = await mustJson<PageShape>(token, 'POST', `/v1/workspaces/${ws}/pages`, {
            title: 'TrigRoot',
          });
          const broken = await mustJson<PageShape>(token, 'POST', `/v1/workspaces/${ws}/pages`, {
            title: 'BrokenKid',
            parentId: root.id,
          });
          const fine = await mustJson<PageShape>(token, 'POST', `/v1/workspaces/${ws}/pages`, {
            title: 'FineKid',
            parentId: root.id,
          });
          for (const pid of [root.id, broken.id, fine.id]) {
            for (const text of ['first-chunk', 'second-chunk'])
              await mustJson(token, 'POST', `/v1/workspaces/${ws}/pages/${pid}/updates`, {
                update: Buffer.from(`${pid}:${text}`).toString('base64'),
              });
          }
          await admin!.query(`
          CREATE FUNCTION public.dup_fail_test() RETURNS trigger LANGUAGE plpgsql AS $fn$
          BEGIN
          IF EXISTS (SELECT 1 FROM public.pages WHERE workspace_id = NEW.workspace_id AND id = NEW.page_id AND title = 'BrokenKid')
             AND (SELECT count(*) FROM public.doc_updates WHERE workspace_id = NEW.workspace_id AND page_id = NEW.page_id) >= 1 THEN
            RAISE EXCEPTION 'injected second content update failure';
          END IF;
            RETURN NEW;
          END;
          $fn$;
          CREATE TRIGGER dup_fail_test BEFORE INSERT ON public.doc_updates FOR EACH ROW EXECUTE FUNCTION public.dup_fail_test();
        `);
          try {
            const res = await requestJson(
              runBase,
              token,
              'POST',
              `/v1/workspaces/${ws}/pages/${root.id}/duplicate`,
            );
            assert.equal(res.status, 201, res.text);
            const body = res.json as { id: string; copiedPageIds: string[]; skipped: number };
            assert.equal(
              body.copiedPageIds.length,
              3,
              'all three page rows created in one transaction',
            );
            assert.equal(body['skipped'], 1, 'one content failure reported in skipped');
            const kids = (
              await admin!.query<{ id: string; title: string }>(
                'SELECT id, title FROM pages WHERE workspace_id = $1 AND parent_id = $2',
                [ws, body.id],
              )
            ).rows;
            const brokenCopy = kids.find((k) => k.title === 'BrokenKid');
            const fineCopy = kids.find((k) => k.title === 'FineKid');
            assert.ok(brokenCopy !== undefined && fineCopy !== undefined);
            const countUpdates = async (pid: string) =>
              Number(
                (
                  await admin!.query(
                    'SELECT count(*)::int AS n FROM doc_updates WHERE workspace_id = $1 AND page_id = $2',
                    [ws, pid],
                  )
                ).rows[0].n,
              );
            assert.equal(
              await countUpdates(brokenCopy.id),
              0,
              'failed child left with no content after first insert rolled back',
            );
            assert.equal(await countUpdates(fineCopy.id), 2, 'other child kept full content');
            assert.equal(await countUpdates(body.id), 2, 'root kept full content');
            const closure = await auditWorkspaceClosure(app!, ws);
            assert.ok(closure.isConsistent, JSON.stringify(closure));
          } finally {
            await admin!.query(
              'DROP TRIGGER IF EXISTS dup_fail_test ON public.doc_updates; DROP FUNCTION IF EXISTS public.dup_fail_test();',
            );
          }
        },
      );

      await t.test('page rows are inserted in one transaction on real Postgres', async () => {
        const { ws, token } = await newWorkspace('Atomic WS');
        const root = await mustJson<PageShape>(token, 'POST', `/v1/workspaces/${ws}/pages`, {
          title: 'AtomicRoot',
        });
        await mustJson<PageShape>(token, 'POST', `/v1/workspaces/${ws}/pages`, {
          title: 'AtomicKid',
          parentId: root.id,
        });
        let arm = false;
        let inTx = false;
        let insertsInTx = 0;
        const flakyPool = {
          connect: async () => {
            const real = await app!.connect();
            return {
              query: (sql: string, params?: unknown[]) => {
                if (sql === 'BEGIN') {
                  inTx = true;
                  insertsInTx = 0;
                } else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
                  inTx = false;
                } else if (arm && inTx && sql.startsWith('INSERT INTO pages (workspace_id, id,')) {
                  insertsInTx += 1;
                  if (insertsInTx === 2) return Promise.reject(new Error('second insert fails'));
                }
                return params === undefined ? real.query(sql) : real.query(sql, params);
              },
              release: (destroy?: boolean | Error) => real.release(destroy),
            };
          },
        } as unknown as Pool;
        const flakyServer = createApiServer({
          store: createPostgresWorkspacePageStore({ pool: flakyPool, adminPool: admin! }),
          pageUpdatesStore: createPostgresPageUpdatesStore({ pool: app! }),
          onError: () => undefined,
        });
        httpServers.push(flakyServer);
        const flakyBase = await listenOnLoopback(flakyServer);
        const countPages = async () =>
          Number(
            (
              await admin!.query('SELECT count(*)::int AS n FROM pages WHERE workspace_id = $1', [
                ws,
              ])
            ).rows[0].n,
          );
        const before = await countPages();
        arm = true;
        const failed = await requestJson(
          flakyBase,
          token,
          'POST',
          `/v1/workspaces/${ws}/pages/${root.id}/duplicate`,
        );
        assert.equal(failed.status, 500, failed.text);
        assert.equal(await countPages(), before, 'failed batch left zero new page rows');
        arm = false;
        const ok = await requestJson(
          flakyBase,
          token,
          'POST',
          `/v1/workspaces/${ws}/pages/${root.id}/duplicate`,
        );
        assert.equal(ok.status, 201, ok.text);
        assert.equal(await countPages(), before + 2);
        const closure = await auditWorkspaceClosure(app!, ws);
        assert.ok(closure.isConsistent, JSON.stringify(closure));
      });

      assert.deepEqual(poolErrors, []);
      assert.equal(errChunks.join(''), '');
    } finally {
      try {
        if (srvDone !== undefined) {
          signals.emit('SIGTERM');
          assert.equal(await srvDone, 0);
        }
      } finally {
        for (const s of httpServers) {
          s.closeAllConnections();
          if (s.listening) await new Promise((resolve) => s.close(resolve));
        }
        try {
          if (app !== undefined) await app.end();
          if (admin !== undefined) await admin.end();
          if (createdDb) {
            await maintenancePool.query(`DROP DATABASE IF EXISTS "${testDb}" WITH (FORCE)`);
          }
        } finally {
          await maintenancePool.end();
        }
      }
    }
  },
);

test('bulk move pages over Postgres RLS and in-memory store', { timeout: 300_000 }, async (t) => {
  const baseAppUrl = requireEnv('DATABASE_URL');
  const baseAdminUrl = requireEnv('DATABASE_ADMIN_URL');
  const testDb = `notnote_api_bulk_it_${randomBytes(6).toString('hex')}`;
  const maintenancePool = new Pool({ connectionString: baseAdminUrl, max: 1 });
  const adminPool = new Pool({ connectionString: withDatabaseName(baseAdminUrl, testDb), max: 4 });
  const appPool = new Pool({ connectionString: withDatabaseName(baseAppUrl, testDb), max: 30 });
  const poolErrors: Error[] = [];
  for (const p of [maintenancePool, adminPool, appPool])
    p.on('error', (err: Error) => poolErrors.push(err));
  let createdDb = false;
  let server: Server | undefined;

  const makeCall =
    (origin: string): BulkMoveCaseEnv['call'] =>
    async (user, method, path, body, rawBody) => {
      const payload =
        rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body);
      const res = await fetch(`${origin}${path}`, {
        method,
        headers: {
          ...(user === null ? {} : { authorization: `Bearer stub:${user}` }),
          ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(payload === undefined ? {} : { body: payload }),
      });
      const text = await res.text();
      return {
        status: res.status,
        json: text === '' ? null : (JSON.parse(text) as unknown),
        allow: res.headers.get('allow'),
      };
    };

  try {
    await maintenancePool.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
    createdDb = true;
    const applied = await applyMigrations(adminPool);
    assert.ok(applied.includes('0001'), '0001 schema migration applied');

    const pgStore = createPostgresWorkspacePageStore({ pool: appPool, adminPool });
    server = createApiServer({ store: pgStore });
    const call = makeCall(await listenOnLoopback(server));

    const pgEnv: BulkMoveCaseEnv = {
      freshUser: () => randomUUID(),
      createWorkspace: async (memberIds) => {
        for (const uid of memberIds) {
          await adminPool.query(
            'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING',
            [uid, `stub:${uid}`, `Bulk ${uid.slice(0, 8)}`],
          );
        }
        const ws = randomUUID();
        const slug = `bulk-${ws.slice(0, 8)}-${randomBytes(2).toString('hex')}`;
        await seedWorkspace(adminPool, ws, 'Bulk WS', slug, memberIds);
        return ws;
      },
      createPage: (userId, ws, input) => pgStore.createPage(userId, ws, input),
      trash: (userId, pageId) => pgStore.trashPage!(userId, pageId),
      grant: async (actorId, ws, pageId, targetId, level) => {
        await pgStore.putPageGrant!(actorId, ws, pageId, targetId, level);
      },
      listPages: (userId, ws) => pgStore.listPages(userId, ws),
      call,
    };

    await t.test('shared bulk-move HTTP cases on Postgres store over RLS', async (t2) => {
      for (const [name, run] of bulkMoveHttpCases) await t2.test(name, () => run(pgEnv));
    });

    await t.test('in-memory and Postgres store bulkMovePages agree directly', async () => {
      const owner = randomUUID();
      const wsId = randomUUID();
      const destId = randomUUID();
      const aId = randomUUID();
      const seedPages = [
        { id: destId, workspaceId: wsId, title: 'D', kind: 'page' as const },
        { id: aId, workspaceId: wsId, title: 'A', kind: 'page' as const },
      ];
      const memStore = createInMemoryWorkspacePageStore({
        workspaces: [
          {
            id: wsId,
            name: 'Mem',
            slug: `m-${randomBytes(4).toString('hex')}`,
            memberIds: [owner],
          },
        ],
        pages: seedPages,
      });
      const pgWs = await pgEnv.createWorkspace([owner]);
      const pgDest = await pgStore.createPage(owner, pgWs, { title: 'D' });
      const pgA = await pgStore.createPage(owner, pgWs, { title: 'A' });

      const memFirst = await memStore.bulkMovePages!(owner, wsId, {
        pageIds: [aId, aId],
        parentId: destId,
      });
      const pgFirst = await pgStore.bulkMovePages!(owner, pgWs, {
        pageIds: [pgA.id, pgA.id],
        parentId: pgDest.id,
      });
      assert.deepEqual(memFirst, { moved: [aId], skipped: 0 });
      assert.deepEqual(pgFirst, { moved: [pgA.id], skipped: 0 });
      const memRepeat = await memStore.bulkMovePages!(owner, wsId, {
        pageIds: [aId],
        parentId: destId,
      });
      const pgRepeat = await pgStore.bulkMovePages!(owner, pgWs, {
        pageIds: [pgA.id],
        parentId: pgDest.id,
      });
      assert.deepEqual(memRepeat, { moved: [], skipped: 1 });
      assert.deepEqual(pgRepeat, memRepeat);
    });

    await t.test(
      'each moved page runs store updatePage, bumps only its updated_at, and matches single-move closure and fields',
      async () => {
        const owner = randomUUID();
        const ws = await pgEnv.createWorkspace([owner]);
        const r1 = await pgStore.createPage(owner, ws, { title: 'R1' });
        const dest = await pgStore.createPage(owner, ws, { title: 'Dest' });
        const p1 = await pgStore.createPage(owner, ws, {
          title: 'KeepTitle',
          parentId: r1.id,
          icon: '🌟',
          cover: 'https://example.com/bulk.png',
        });
        const kid = await pgStore.createPage(owner, ws, { title: 'Kid', parentId: p1.id });
        const p2 = await pgStore.createPage(owner, ws, { title: 'Two', parentId: r1.id });

        const ids = [p1.id, p2.id, kid.id];
        const readTimes = async () => {
          const r = await adminPool.query<{ id: string; updated_at: Date }>(
            'SELECT id, updated_at FROM pages WHERE workspace_id = $1 AND id = ANY($2::uuid[])',
            [ws, ids],
          );
          return new Map(r.rows.map((row) => [row.id.toLowerCase(), row.updated_at.getTime()]));
        };
        const beforeTimes = await readTimes();
        await new Promise((resolve) => setTimeout(resolve, 15));

        const savedUpdate = pgStore.updatePage;
        const updateArgs: unknown[] = [];
        pgStore.updatePage = async (u, id, patch) => {
          updateArgs.push([u, id, patch]);
          return savedUpdate.call(pgStore, u, id, patch);
        };
        let reply: BulkMoveCaseReply;
        try {
          reply = await call(owner, 'POST', `/v1/workspaces/${ws}/pages/bulk-move`, {
            pageIds: [p1.id, p2.id],
            parentId: dest.id,
          });
        } finally {
          pgStore.updatePage = savedUpdate;
        }
        assert.equal(reply.status, 200, JSON.stringify(reply.json));
        assert.deepEqual(reply.json, { moved: [p1.id, p2.id], skipped: 0 });
        assert.deepEqual(updateArgs, [
          [owner, p1.id, { parentId: dest.id }],
          [owner, p2.id, { parentId: dest.id }],
        ]);

        const afterTimes = await readTimes();
        assert.ok(afterTimes.get(p1.id)! > beforeTimes.get(p1.id)!, 'p1 updated_at bumped');
        assert.ok(afterTimes.get(p2.id)! > beforeTimes.get(p2.id)!, 'p2 updated_at bumped');
        assert.equal(afterTimes.get(kid.id), beforeTimes.get(kid.id), 'child timestamp untouched');

        const p1After = await adminPool.query(
          'SELECT title, icon, cover, parent_id FROM pages WHERE workspace_id = $1 AND id = $2',
          [ws, p1.id],
        );
        assert.deepEqual(p1After.rows[0], {
          title: 'KeepTitle',
          icon: '🌟',
          cover: 'https://example.com/bulk.png',
          parent_id: dest.id,
        });
        const p1Anc = await adminPool.query(
          'SELECT ancestor_id, depth FROM page_ancestors WHERE workspace_id = $1 AND page_id = $2 ORDER BY depth',
          [ws, p1.id],
        );
        assert.deepEqual(p1Anc.rows, [{ ancestor_id: dest.id, depth: 1 }]);
        const kidAnc = await adminPool.query(
          'SELECT ancestor_id, depth FROM page_ancestors WHERE workspace_id = $1 AND page_id = $2 ORDER BY depth',
          [ws, kid.id],
        );
        assert.deepEqual(kidAnc.rows, [
          { ancestor_id: p1.id, depth: 1 },
          { ancestor_id: dest.id, depth: 2 },
        ]);
        const closure = await auditWorkspaceClosure(appPool, ws);
        assert.ok(closure.isConsistent, JSON.stringify(closure));
      },
    );

    await t.test(
      'coordinated overlapping identical bulk moves report each page moved in only one response',
      async () => {
        const owner = randomUUID();
        const ws = await pgEnv.createWorkspace([owner]);
        const dest = await pgStore.createPage(owner, ws, { title: 'Dest' });
        const ids: string[] = [];
        for (let i = 0; i < 4; i += 1) {
          const p = await pgStore.createPage(owner, ws, { title: `Root ${i}` });
          ids.push(p.id);
        }

        const savedUpdate = pgStore.updatePage;
        let firstArrivals = 0;
        let totalUpdates = 0;
        let bothSawRootBeforeUpdates = true;
        let releaseBarrier!: () => void;
        const barrier = new Promise<void>((resolve) => {
          releaseBarrier = resolve;
        });
        let tail: Promise<void> = Promise.resolve();
        const serial = <T>(fn: () => Promise<T>): Promise<T> => {
          const next = tail.then(fn, fn);
          tail = next.then(
            () => undefined,
            () => undefined,
          );
          return next;
        };

        pgStore.updatePage = async (u, id, patch, updateOptions) => {
          totalUpdates += 1;
          if (id === ids[0]) {
            firstArrivals += 1;
            const stillRoot = await adminPool.query<{ n: string }>(
              'SELECT count(*)::text AS n FROM pages WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND parent_id IS NULL',
              [ws, ids],
            );
            if (Number(stillRoot.rows[0]?.n) !== ids.length) bothSawRootBeforeUpdates = false;
            if (firstArrivals === 2) releaseBarrier();
            await barrier;
          }
          return serial(() => savedUpdate.call(pgStore, u, id, patch, updateOptions));
        };

        const path = `/v1/workspaces/${ws}/pages/bulk-move`;
        let r1: BulkMoveCaseReply;
        let r2: BulkMoveCaseReply;
        try {
          [r1, r2] = await Promise.all([
            call(owner, 'POST', path, { pageIds: ids, parentId: dest.id }),
            call(owner, 'POST', path, { pageIds: ids, parentId: dest.id }),
          ]);
        } finally {
          pgStore.updatePage = savedUpdate;
        }

        assert.equal(r1.status, 200, JSON.stringify(r1.json));
        assert.equal(r2.status, 200, JSON.stringify(r2.json));
        assert.equal(firstArrivals, 2);
        assert.equal(totalUpdates, 8);
        assert.equal(bothSawRootBeforeUpdates, true);

        const b1 = r1.json as { moved: string[]; skipped: number };
        const b2 = r2.json as { moved: string[]; skipped: number };
        assert.deepEqual(Object.keys(b1).sort(), ['moved', 'skipped']);
        assert.deepEqual(Object.keys(b2).sort(), ['moved', 'skipped']);
        assert.equal(b1.moved.length + b1['skipped'], ids.length);
        assert.equal(b2.moved.length + b2['skipped'], ids.length);
        const allReportedMoved = [...b1.moved, ...b2.moved].sort();
        assert.deepEqual(allReportedMoved, [...ids].sort());
        assert.ok(b1.moved.length === ids.length || b2.moved.length === ids.length);

        const after = await adminPool.query<{ id: string; parent_id: string | null }>(
          'SELECT id, parent_id FROM pages WHERE workspace_id = $1 AND id = ANY($2::uuid[])',
          [ws, ids],
        );
        assert.equal(after.rows.length, ids.length);
        for (const row of after.rows) assert.equal(row.parent_id, dest.id);
        const closure = await auditWorkspaceClosure(appPool, ws);
        assert.ok(closure.isConsistent, JSON.stringify(closure));
      },
    );

    await t.test(
      'concurrent overlapping bulk moves and single moves never deadlock and closure stays exact',
      async () => {
        const owner = randomUUID();
        const ws = await pgEnv.createWorkspace([owner]);
        const t1 = await pgStore.createPage(owner, ws, { title: 'T1' });
        const t2 = await pgStore.createPage(owner, ws, { title: 'T2' });
        const leaves: string[] = [];
        for (let i = 0; i < 20; i += 1) {
          const parentId = i === 1 ? leaves[0]! : i === 6 ? leaves[5]! : null;
          const p = await pgStore.createPage(owner, ws, {
            title: `Leaf${i}`,
            parentId,
          });
          leaves.push(p.id);
        }

        const tasks: Promise<{ status: number; json: unknown }>[] = [];
        const targets = [t1.id, t2.id, null];
        for (let k = 0; k < 16; k += 1) {
          const pageIds = [0, 1, 2, 3, 4, 5].map((j) => leaves[(k * 3 + j) % leaves.length]!);
          const uniqueCount = new Set(pageIds).size;
          tasks.push(
            call(owner, 'POST', `/v1/workspaces/${ws}/pages/bulk-move`, {
              pageIds,
              parentId: targets[k % targets.length],
            }).then((r) => {
              if (r.status === 200) {
                const body = r.json as { moved: string[]; skipped: number };
                assert.equal(body.moved.length + body['skipped'], uniqueCount);
              }
              return { status: r.status, json: r.json };
            }),
          );
        }
        for (let k = 0; k < 4; k += 1) {
          tasks.push(
            call(owner, 'PATCH', `/v1/pages/${leaves[(k * 5 + 2) % leaves.length]}`, {
              parentId: k % 2 === 0 ? t1.id : t2.id,
            }).then((r) => ({ status: r.status, json: r.json })),
          );
        }
        const settled = await Promise.all(tasks);
        for (const r of settled) assert.equal(r.status, 200, JSON.stringify(r.json));

        const all = await adminPool.query<{ id: string; parent_id: string | null }>(
          'SELECT id, parent_id FROM pages WHERE workspace_id = $1',
          [ws],
        );
        const parents = new Map(
          all.rows.map((row) => [
            row.id.toLowerCase(),
            row.parent_id === null ? null : row.parent_id.toLowerCase(),
          ]),
        );
        assertGraphAcyclic(parents, 'concurrent bulk moves');
        const closure = await auditWorkspaceClosure(appPool, ws);
        assert.ok(closure.isConsistent, JSON.stringify(closure));
      },
    );

    assert.deepEqual(poolErrors, []);
  } finally {
    if (server !== undefined) await closeHttpServer(server);
    await appPool.end();
    await adminPool.end();
    if (createdDb) {
      await maintenancePool.query(`DROP DATABASE IF EXISTS "${testDb}" WITH (FORCE)`);
    }
    await maintenancePool.end();
  }
});
