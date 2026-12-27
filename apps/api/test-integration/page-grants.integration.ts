import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import test from 'node:test';
import { applyMigrations, withWorkspaceTransaction } from '@notnote/db-engine';
import type { AccessLevel } from '@notnote/permissions';
import { Pool, type PoolClient } from 'pg';
import {
  createApiServer,
  createPostgresWorkspacePageStore,
  effectivePageAccess,
  isPageListVisible,
  runServer,
  type GrantsByPageId,
} from '../dist/index.js';

const UPSERT_LITERAL =
  'INSERT INTO grants (workspace_id, page_id, user_id, level) VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, page_id, user_id) WHERE page_id IS NOT NULL AND user_id IS NOT NULL DO UPDATE SET level = EXCLUDED.level, updated_at = now() RETURNING level';

interface PageDtoShape {
  id: string;
  title: string;
  parentId: string | null;
  kind: string;
}

interface PageRowDb {
  id: string;
  parent_id: string | null;
  title?: string;
}

interface GrantRowDb {
  page_id: string | null;
  user_id?: string;
  level: string;
  workspace_id?: string;
}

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

function tokenFor(uuid: string): string {
  return `Bearer stub:${uuid}`;
}

function pagesPath(workspaceId: string): string {
  return `/v1/workspaces/${workspaceId}/pages`;
}

function grantPath(workspaceId: string, pageId: string, userId: string): string {
  return `/v1/workspaces/${workspaceId}/pages/${pageId}/grants/${userId}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function assertForbidden(value: unknown): void {
  assert.deepEqual(value, { error: 'forbidden' });
}

function assertErrorCode(value: unknown, expectedCode?: string): void {
  const body = asRecord(value);
  const error = asRecord(body['error']);
  assert.equal(typeof error['code'], 'string');
  if (expectedCode !== undefined) {
    assert.equal(error['code'], expectedCode);
  }
}

function assertPageListShape(value: unknown): PageDtoShape[] {
  assert.ok(Array.isArray(value));
  return (value as unknown[]).map((entry) => {
    const obj = asRecord(entry);
    assert.deepEqual(Object.keys(obj).sort(), ['id', 'kind', 'parentId', 'title']);
    assert.equal(typeof obj['id'], 'string');
    assert.equal(typeof obj['title'], 'string');
    assert.equal(obj['parentId'] === null || typeof obj['parentId'] === 'string', true);
    assert.equal(obj['kind'], 'page');
    return entry as PageDtoShape;
  });
}

function assertGrantShape(value: unknown): { pageId: string; userId: string; level: string } {
  const obj = asRecord(value);
  assert.deepEqual(Object.keys(obj).sort(), ['level', 'pageId', 'userId']);
  assert.equal(typeof obj['pageId'], 'string');
  assert.equal(typeof obj['userId'], 'string');
  assert.equal(typeof obj['level'], 'string');
  return obj as unknown as { pageId: string; userId: string; level: string };
}

async function seedUser(pool: Pool, id: string, name: string): Promise<void> {
  await pool.query('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
    id,
    `stub:${id}`,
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

async function allGrantsSnapshot(pool: Pool) {
  const res = await pool.query<{
    workspace_id: string;
    page_id: string | null;
    user_id: string | null;
    level: string;
  }>(
    'SELECT workspace_id, page_id, user_id, level FROM grants ORDER BY workspace_id, page_id, user_id',
  );
  return res.rows.map((row) => ({ ...row }));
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
  write(chunk: string): boolean {
    this.text += chunk;
    return true;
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

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for promise')), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function chainFromParentMap(
  parentById: ReadonlyMap<string, string | null>,
  pageId: string,
): string[] {
  const chain: string[] = [];
  const visited = new Set<string>();
  let current: string | null = pageId;
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    chain.push(current);
    current = parentById.get(current) ?? null;
  }
  return chain;
}

test(
  'explicit page grants API over migrated Postgres with RLS',
  { timeout: 180_000 },
  async (t) => {
    const baseAppUrl = requireEnv('DATABASE_URL');
    const baseAdminUrl = requireEnv('DATABASE_ADMIN_URL');

    const testDb = `notnote_api_grants_it_${randomBytes(6).toString('hex')}`;
    assert.match(testDb, /^notnote_api_grants_it_[0-9a-f]{12}$/);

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
      adminPool = new Pool({ connectionString: adminTestUrl, max: 4 });
      appPool = new Pool({ connectionString: appTestUrl, max: 12 });
      adminPool.on('error', (err: Error) => poolErrors.push(err));
      appPool.on('error', (err: Error) => poolErrors.push(err));

      const applied = await applyMigrations(adminPool);
      assert.ok(applied.includes('0001'), 'migration 0001 must be applied');
      const ledger = await adminPool.query<{ version: string }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      );
      assert.deepEqual(
        ledger.rows.map((row) => row.version),
        [...applied].sort(),
      );

      const roleCheck = await appPool.query<{
        current_user: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
      }>(
        'SELECT current_user, r.rolsuper, r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user',
      );
      const roleRow = roleCheck.rows[0];
      assert.ok(roleRow !== undefined);
      assert.equal(roleRow.current_user, 'notnote_app');
      assert.equal(roleRow.rolsuper, false);
      assert.equal(roleRow.rolbypassrls, false);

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
      const baselineLedger = ledger.rows.map((row) => row.version);

      const uM = randomUUID();
      const uB = randomUUID();
      const uB2 = randomUUID();
      const uC = randomUUID();
      await seedUser(adminPool, uM, 'Manager M');
      await seedUser(adminPool, uB, 'Member B');
      await seedUser(adminPool, uB2, 'Member B2');
      await seedUser(adminPool, uC, 'Outsider C');

      const wsA = randomUUID();
      const wsB = randomUUID();
      await seedWorkspace(adminPool, wsA, 'Grants Tenant A', `grants-a-${testDb.slice(-6)}`, [
        uM,
        uB,
        uB2,
      ]);
      await seedWorkspace(adminPool, wsB, 'Grants Tenant B', `grants-b-${testDb.slice(-6)}`, [uC]);

      const signals = new EventEmitter();
      const stdout = new TextOutput();
      const stderr = new TextOutput();
      const done = runServer({
        env: {
          API_HOST: '127.0.0.1',
          API_PORT: '0',
          DATABASE_URL: appTestUrl,
          DATABASE_ADMIN_URL: adminTestUrl,
        },
        signals,
        stdout,
        stderr,
      });
      runningSignals.push({ signals, done });
      const baseUrl = await waitForListening(stdout);
      const mTok = tokenFor(uM);
      const bTok = tokenFor(uB);
      const b2Tok = tokenFor(uB2);
      const cTok = tokenFor(uC);

      async function createPageHttp(
        token: string,
        workspaceId: string,
        title: string,
        parentId?: string | null,
      ): Promise<PageDtoShape> {
        const res = await requestJson(baseUrl, token, 'POST', pagesPath(workspaceId), {
          title,
          ...(parentId === undefined ? {} : { parentId }),
        });
        assert.equal(res.status, 201, res.text);
        const page = assertPageListShape([res.json])[0];
        assert.ok(page !== undefined);
        return page;
      }

      async function putGrantHttp(
        token: string,
        workspaceId: string,
        pageId: string,
        userId: string,
        level: AccessLevel,
      ) {
        return requestJson(baseUrl, token, 'PUT', grantPath(workspaceId, pageId, userId), {
          level,
        });
      }

      await t.test(
        'role, RLS baseline, and upsert twice via direct RLS SQL and HTTP PUT without 42P10',
        async () => {
          const leafA = await createPageHttp(mTok, wsA, 'Upsert target A');
          const leafB = await createPageHttp(mTok, wsA, 'Upsert target B');

          const r1 = await withWorkspaceTransaction(appPool as Pool, wsA, (c) =>
            c.query(UPSERT_LITERAL, [wsA, leafA.id, uB, 'read']),
          );
          assert.equal(r1.rows[0]?.level, 'read');
          const idRows1 = await adminPool!.query<{ id: string; level: string }>(
            'SELECT id, level FROM grants WHERE workspace_id = $1 AND page_id = $2 AND user_id = $3',
            [wsA, leafA.id, uB],
          );
          assert.equal(idRows1.rows.length, 1);

          const r2 = await withWorkspaceTransaction(appPool as Pool, wsA, (c) =>
            c.query(UPSERT_LITERAL, [wsA, leafA.id, uB, 'none']),
          );
          assert.equal(r2.rows[0]?.level, 'none');
          const idRows2 = await adminPool!.query<{ id: string; level: string }>(
            'SELECT id, level FROM grants WHERE workspace_id = $1 AND page_id = $2 AND user_id = $3',
            [wsA, leafA.id, uB],
          );
          assert.equal(idRows2.rows.length, 1);
          assert.equal(idRows2.rows[0]?.level, 'none');
          assert.equal(idRows2.rows[0]?.id, idRows1.rows[0]?.id);

          const h1 = await putGrantHttp(mTok, wsA, leafB.id, uB, 'read');
          assert.equal(h1.status, 200, h1.text);
          assert.deepEqual(assertGrantShape(h1.json), {
            pageId: leafB.id,
            userId: uB,
            level: 'read',
          });
          const h2 = await putGrantHttp(mTok, wsA, leafB.id, uB, 'edit');
          assert.equal(h2.status, 200, h2.text);
          assert.deepEqual(assertGrantShape(h2.json), {
            pageId: leafB.id,
            userId: uB,
            level: 'edit',
          });
          assert.equal(h2.headers.get('cache-control'), 'no-store');

          const countB = await countFor(
            adminPool as Pool,
            'SELECT count(*)::int AS count FROM grants WHERE workspace_id = $1 AND page_id = $2 AND user_id = $3',
            [wsA, leafB.id, uB],
          );
          assert.equal(countB, 1);
          const rowsB = await adminPool!.query<{ level: string; has_updated: boolean }>(
            'SELECT level, updated_at IS NOT NULL AS has_updated FROM grants WHERE workspace_id = $1 AND page_id = $2 AND user_id = $3',
            [wsA, leafB.id, uB],
          );
          assert.equal(rowsB.rows[0]?.level, 'edit');
          assert.equal(rowsB.rows[0]?.has_updated, true);

          // Table is non-empty in DB yet bare RLS client without app.workspace_id GUC sees zero rows.
          const bareClient: PoolClient = await (appPool as Pool).connect();
          try {
            await bareClient.query('BEGIN');
            const bareCount = await bareClient.query<{ count: number }>(
              'SELECT count(*)::int AS count FROM grants',
            );
            assert.equal(bareCount.rows[0]?.count, 0);
            await bareClient.query('ROLLBACK');
          } finally {
            bareClient.release();
          }
        },
      );

      await t.test(
        'none denial hides subtree from list and blocks PATCH/move/DELETE/POST-child with exact 403 body',
        async () => {
          const R = await createPageHttp(mTok, wsA, 'Flow7 Root R');
          const Cn = await createPageHttp(mTok, wsA, 'Flow7 Restricted C', R.id);
          const G = await createPageHttp(mTok, wsA, 'Flow7 Grandchild G', Cn.id);
          const L = await createPageHttp(mTok, wsA, 'Flow7 Leaf L', R.id);
          const S = await createPageHttp(mTok, wsA, 'Flow7 Sibling S');

          const beforePatch = await requestJson(baseUrl, bTok, 'PATCH', `/v1/pages/${G.id}`, {
            title: 'before-grant-ok',
          });
          assert.equal(beforePatch.status, 200);

          assert.equal((await putGrantHttp(mTok, wsA, Cn.id, uB, 'none')).status, 200);
          assert.equal((await putGrantHttp(mTok, wsA, L.id, uB, 'none')).status, 200);

          const bList = assertPageListShape(
            (await requestJson(baseUrl, bTok, 'GET', pagesPath(wsA))).json,
          );
          const bIds = bList.map((p) => p.id);
          assert.ok(bIds.includes(R.id));
          assert.ok(bIds.includes(S.id));
          for (const hidden of [Cn.id, G.id, L.id]) {
            assert.equal(bIds.includes(hidden), false, `list must hide ${hidden}`);
          }

          const beforeDeniedRows = await adminPool!.query<{
            id: string;
            title: string;
            parent_id: string | null;
          }>(
            'SELECT id, title, parent_id FROM pages WHERE workspace_id = $1 AND id = ANY($2::uuid[]) ORDER BY id',
            [wsA, [Cn.id, G.id, L.id]],
          );
          assert.equal(beforeDeniedRows.rows.length, 3);

          for (const pageId of [G.id, Cn.id, L.id]) {
            const patchRes = await requestJson(baseUrl, bTok, 'PATCH', `/v1/pages/${pageId}`, {
              title: 'hijacked',
            });
            assert.equal(patchRes.status, 403);
            assertForbidden(patchRes.json);
            assert.equal(patchRes.headers.get('content-type'), 'application/json');
            assert.equal(patchRes.headers.get('cache-control'), 'no-store');
          }

          const moveRes = await requestJson(baseUrl, bTok, 'PATCH', `/v1/pages/${G.id}`, {
            parentId: S.id,
          });
          assert.equal(moveRes.status, 403);
          assertForbidden(moveRes.json);
          const moveRootRes = await requestJson(baseUrl, bTok, 'PATCH', `/v1/pages/${G.id}`, {
            parentId: null,
          });
          assert.equal(moveRootRes.status, 403);

          for (const pageId of [G.id, L.id]) {
            const delRes = await requestJson(baseUrl, bTok, 'DELETE', `/v1/pages/${pageId}`);
            assert.equal(delRes.status, 403);
            assertForbidden(delRes.json);
          }

          const pagesCountBefore = await countFor(
            adminPool as Pool,
            'SELECT count(*)::int AS count FROM pages WHERE workspace_id = $1',
            [wsA],
          );
          const createUnder = await requestJson(baseUrl, bTok, 'POST', pagesPath(wsA), {
            title: 'forbidden child under none',
            parentId: Cn.id,
          });
          assert.equal(createUnder.status, 403);
          assertForbidden(createUnder.json);
          assert.equal(
            await countFor(
              adminPool as Pool,
              'SELECT count(*)::int AS count FROM pages WHERE workspace_id = $1',
              [wsA],
            ),
            pagesCountBefore,
          );

          const bRootCreate = await requestJson(baseUrl, bTok, 'POST', pagesPath(wsA), {
            title: 'B-new-root',
          });
          assert.equal(bRootCreate.status, 201);

          const afterDeniedRows = await adminPool!.query<{
            id: string;
            title: string;
            parent_id: string | null;
          }>(
            'SELECT id, title, parent_id FROM pages WHERE workspace_id = $1 AND id = ANY($2::uuid[]) ORDER BY id',
            [wsA, [Cn.id, G.id, L.id]],
          );
          assert.deepEqual(afterDeniedRows.rows, beforeDeniedRows.rows);

          // Other member uB2 without grants is unaffected by grants written for uB.
          const b2List = assertPageListShape(
            (await requestJson(baseUrl, b2Tok, 'GET', pagesPath(wsA))).json,
          ).map((p) => p.id);
          for (const visibleForB2 of [Cn.id, G.id, L.id]) {
            assert.ok(b2List.includes(visibleForB2));
          }
          assert.equal(
            (await requestJson(baseUrl, b2Tok, 'PATCH', `/v1/pages/${G.id}`, { title: 'b2-ok' }))
              .status,
            200,
          );
          const gAfterB2 = await adminPool!.query<{ title: string }>(
            'SELECT title FROM pages WHERE workspace_id = $1 AND id = $2',
            [wsA, G.id],
          );
          assert.equal(gAfterB2.rows[0]?.title, 'b2-ok');

          assert.equal(
            await countFor(
              adminPool as Pool,
              'SELECT count(*)::int AS count FROM grants WHERE workspace_id = $1 AND page_id = ANY($2::uuid[]) AND user_id = $3',
              [wsA, [G.id, L.id], uM],
            ),
            0,
          );
          const mList = assertPageListShape(
            (await requestJson(baseUrl, mTok, 'GET', pagesPath(wsA))).json,
          ).map((p) => p.id);
          for (const visibleForM of [Cn.id, G.id, L.id]) {
            assert.ok(mList.includes(visibleForM));
          }

          // Cache-free immediate recovery on next request after upgrading to edit.
          assert.equal((await putGrantHttp(mTok, wsA, Cn.id, uB, 'edit')).status, 200);
          const recovered = await requestJson(baseUrl, bTok, 'PATCH', `/v1/pages/${G.id}`, {
            title: 'recovered',
          });
          assert.equal(recovered.status, 200, recovered.text);
        },
      );

      await t.test(
        'grandchild nearest grant and list ancestor-hidden semantics match pure helpers on every page',
        async () => {
          const R2 = await createPageHttp(mTok, wsA, 'R2 root');
          const M2 = await createPageHttp(mTok, wsA, 'M2 mid', R2.id);
          const C2 = await createPageHttp(mTok, wsA, 'C2 none parent', M2.id);
          const G2 = await createPageHttp(mTok, wsA, 'G2 edit grandchild', C2.id);
          const H2 = await createPageHttp(mTok, wsA, 'H2 inheriting edit', G2.id);

          const R3 = await createPageHttp(mTok, wsA, 'R3 read root');
          const M3 = await createPageHttp(mTok, wsA, 'M3 read parent', R3.id);
          const C3 = await createPageHttp(mTok, wsA, 'C3 read child leaf', M3.id);

          const S2 = await createPageHttp(mTok, wsA, 'S2 open sibling root');

          assert.equal((await putGrantHttp(mTok, wsA, C2.id, uB, 'none')).status, 200);
          assert.equal((await putGrantHttp(mTok, wsA, G2.id, uB, 'edit')).status, 200);
          assert.equal((await putGrantHttp(mTok, wsA, M3.id, uB, 'read')).status, 200);

          const pureCheck = await withWorkspaceTransaction(
            appPool as Pool,
            wsA,
            async (client: PoolClient) => {
              const pagesRes = await client.query<PageRowDb>(
                'SELECT id, parent_id FROM pages WHERE workspace_id = $1',
                [wsA],
              );
              const grantsRes = await client.query<GrantRowDb>(
                'SELECT page_id, user_id, level FROM grants WHERE workspace_id = $1 AND user_id IS NOT NULL AND page_id IS NOT NULL',
                [wsA],
              );
              return { pages: pagesRes.rows, grants: grantsRes.rows };
            },
          );

          const parentById = new Map<string, string | null>();
          for (const row of pureCheck.pages) {
            parentById.set(
              String(row.id).toLowerCase(),
              row.parent_id === null ? null : String(row.parent_id).toLowerCase(),
            );
          }
          const byPage = new Map<string, Map<string, AccessLevel>>();
          for (const row of pureCheck.grants) {
            const pageKey = String(row.page_id).toLowerCase();
            const inner = byPage.get(pageKey) ?? new Map<string, AccessLevel>();
            inner.set(String(row.user_id), row.level as AccessLevel);
            byPage.set(pageKey, inner);
          }
          const grantsMap: GrantsByPageId = byPage;

          const chainFor = (id: string) => chainFromParentMap(parentById, id.toLowerCase());
          assert.equal(effectivePageAccess(grantsMap, chainFor(G2.id), uB, 'manage'), 'edit');
          assert.equal(effectivePageAccess(grantsMap, chainFor(H2.id), uB, 'manage'), 'edit');
          assert.equal(effectivePageAccess(grantsMap, chainFor(C2.id), uB, 'manage'), 'none');

          assert.equal(isPageListVisible(grantsMap, chainFor(C2.id), uB, 'manage'), false);
          assert.equal(isPageListVisible(grantsMap, chainFor(G2.id), uB, 'manage'), false);
          assert.equal(isPageListVisible(grantsMap, chainFor(H2.id), uB, 'manage'), false);
          assert.equal(isPageListVisible(grantsMap, chainFor(M2.id), uB, 'manage'), true);
          assert.equal(isPageListVisible(grantsMap, chainFor(R2.id), uB, 'manage'), true);
          assert.equal(isPageListVisible(grantsMap, chainFor(S2.id), uB, 'manage'), true);
          assert.equal(isPageListVisible(grantsMap, chainFor(R3.id), uB, 'manage'), true);
          assert.equal(isPageListVisible(grantsMap, chainFor(M3.id), uB, 'manage'), true);
          assert.equal(isPageListVisible(grantsMap, chainFor(C3.id), uB, 'manage'), true);

          const expectedVisibleIds = pureCheck.pages
            .map((row) => String(row.id).toLowerCase())
            .filter((id) => isPageListVisible(grantsMap, chainFor(id), uB, 'manage'));

          const listedB = assertPageListShape(
            (await requestJson(baseUrl, bTok, 'GET', pagesPath(wsA))).json,
          );
          const listedIds = listedB.map((p) => p.id);
          assert.deepEqual(new Set(listedIds), new Set(expectedVisibleIds));
          assert.equal(listedIds.length, expectedVisibleIds.length);
          for (const mustInclude of [R2.id, M2.id, S2.id, R3.id, M3.id, C3.id]) {
            assert.ok(listedIds.includes(mustInclude));
          }

          // Single-page PATCH works on G2 and H2 per nearest-explicit edit while list still omits them.
          assert.equal(
            (
              await requestJson(baseUrl, bTok, 'PATCH', `/v1/pages/${G2.id}`, {
                title: 'G2 edited',
              })
            ).status,
            200,
          );
          assert.equal(
            (
              await requestJson(baseUrl, bTok, 'PATCH', `/v1/pages/${H2.id}`, {
                title: 'H2 edited',
              })
            ).status,
            200,
          );
          const listAfterPatches = assertPageListShape(
            (await requestJson(baseUrl, bTok, 'GET', pagesPath(wsA))).json,
          ).map((p) => p.id);
          assert.ok(!listAfterPatches.includes(G2.id));
          assert.ok(!listAfterPatches.includes(H2.id));
          assert.equal(
            (await requestJson(baseUrl, bTok, 'DELETE', `/v1/pages/${H2.id}`)).status,
            403,
          );

          // read parent branch: list includes parent and child; PATCH and DELETE return 403 with unchanged DB rows.
          const titlesBefore = await adminPool!.query<{ id: string; title: string }>(
            'SELECT id, title FROM pages WHERE workspace_id = $1 AND id = ANY($2::uuid[])',
            [wsA, [M3.id, C3.id]],
          );
          assert.equal(
            (await requestJson(baseUrl, bTok, 'PATCH', `/v1/pages/${C3.id}`, { title: 'nope' }))
              .status,
            403,
          );
          assert.equal(
            (await requestJson(baseUrl, bTok, 'DELETE', `/v1/pages/${C3.id}`)).status,
            403,
          );
          assert.equal(
            (await requestJson(baseUrl, bTok, 'PATCH', `/v1/pages/${M3.id}`, { title: 'nope' }))
              .status,
            403,
          );
          const titlesAfter = await adminPool!.query<{ id: string; title: string }>(
            'SELECT id, title FROM pages WHERE workspace_id = $1 AND id = ANY($2::uuid[])',
            [wsA, [M3.id, C3.id]],
          );
          assert.deepEqual(titlesAfter.rows, titlesBefore.rows);
        },
      );

      await t.test(
        'PUT authorization, level validation, and non-member target rules on real Postgres',
        async () => {
          const pg = await createPageHttp(mTok, wsA, 'Put auth page Pg');
          assert.equal((await putGrantHttp(mTok, wsA, pg.id, uB, 'edit')).status, 200);

          const beforeGrants = await allGrantsSnapshot(adminPool as Pool);
          const bEditPut = await putGrantHttp(bTok, wsA, pg.id, uB2, 'read');
          assert.equal(bEditPut.status, 403);
          assertForbidden(bEditPut.json);
          assert.deepEqual(await allGrantsSnapshot(adminPool as Pool), beforeGrants);

          assert.equal((await putGrantHttp(mTok, wsA, pg.id, uB, 'manage')).status, 200);
          const bManagePut = await putGrantHttp(bTok, wsA, pg.id, uB2, 'comment');
          assert.equal(bManagePut.status, 200, bManagePut.text);
          assert.deepEqual(assertGrantShape(bManagePut.json), {
            pageId: pg.id,
            userId: uB2,
            level: 'comment',
          });
          // Immediate effect on target uB2 (comment cannot edit page).
          assert.equal(
            (await requestJson(baseUrl, b2Tok, 'PATCH', `/v1/pages/${pg.id}`, { title: 'x' }))
              .status,
            403,
          );

          const snapBeforeRejected = await allGrantsSnapshot(adminPool as Pool);

          const nonMemberCaller = await putGrantHttp(cTok, wsA, pg.id, uB, 'none');
          assert.equal(nonMemberCaller.status, 403);
          assertForbidden(nonMemberCaller.json);

          const badLevelManager = await requestJson(
            baseUrl,
            mTok,
            'PUT',
            grantPath(wsA, pg.id, uB),
            { level: 'owner' },
          );
          assert.equal(badLevelManager.status, 400);
          assertErrorCode(badLevelManager.json);

          const badLevelNonMember = await requestJson(
            baseUrl,
            cTok,
            'PUT',
            grantPath(wsA, pg.id, uB),
            { level: 'owner' },
          );
          assert.equal(badLevelNonMember.status, 400);

          const badToken = await requestRaw(
            baseUrl,
            'Bearer wrong',
            'PUT',
            grantPath(wsA, pg.id, uB),
            JSON.stringify({ level: 'read' }),
          );
          assert.equal(badToken.status, 401);
          assertErrorCode(badToken.json, 'invalid_token');

          // Target uC has a users row but is NOT a member of wsA: must 400 and write nothing.
          const wsBPageId = randomUUID();
          await adminPool!.query(
            "INSERT INTO pages (workspace_id, id, title, kind) VALUES ($1, $2, 'WS B Page', 'page')",
            [wsB, wsBPageId],
          );

          const nonMemberTargetC = await putGrantHttp(mTok, wsA, pg.id, uC, 'read');
          assert.equal(nonMemberTargetC.status, 400);
          assertErrorCode(nonMemberTargetC.json);
          assert.equal(
            await countFor(
              adminPool as Pool,
              'SELECT count(*)::int AS count FROM grants WHERE workspace_id = $1 AND user_id = $2',
              [wsA, uC],
            ),
            0,
          );

          // uC is a member of wsB with default manage on wsB page, targets uM (non-member of wsB) -> 400, zero wsB grants.
          const wsBNonMemberTarget = await putGrantHttp(cTok, wsB, wsBPageId, uM, 'edit');
          assert.equal(wsBNonMemberTarget.status, 400);
          assert.equal(
            await countFor(
              adminPool as Pool,
              'SELECT count(*)::int AS count FROM grants WHERE workspace_id = $1',
              [wsB],
            ),
            0,
          );

          const missingPage = await putGrantHttp(mTok, wsA, randomUUID(), uB, 'read');
          assert.equal(missingPage.status, 404);
          assertErrorCode(missingPage.json, 'page_not_found');

          const badTargetUuid = await requestJson(
            baseUrl,
            mTok,
            'PUT',
            grantPath(wsA, pg.id, 'not-a-uuid'),
            { level: 'read' },
          );
          assert.equal(badTargetUuid.status, 400);
          assertErrorCode(badTargetUuid.json);

          assert.deepEqual(await allGrantsSnapshot(adminPool as Pool), snapBeforeRejected);
        },
      );

      await t.test(
        'non-member cross-workspace invisible under RLS and bare store option enforces too',
        async () => {
          const secretTitle = `WSA-SECRET-TITLE-${randomBytes(4).toString('hex')}`;
          const rSecret = await createPageHttp(mTok, wsA, `${secretTitle}-root`);
          const lSecret = await createPageHttp(mTok, wsA, `${secretTitle}-leaf`, rSecret.id);

          const cGet = await requestJson(baseUrl, cTok, 'GET', pagesPath(wsA));
          assert.equal(cGet.status, 404);
          assertErrorCode(cGet.json, 'workspace_not_found');
          assert.equal(cGet.text.includes('WSA-SECRET-TITLE'), false);

          const cPost = await requestJson(baseUrl, cTok, 'POST', pagesPath(wsA), {
            title: 'intruder',
          });
          assert.equal(cPost.status, 404);
          assert.equal(cPost.text.includes('WSA-SECRET-TITLE'), false);

          const cPatch = await requestJson(baseUrl, cTok, 'PATCH', `/v1/pages/${lSecret.id}`, {
            title: 'stolen',
          });
          assert.equal(cPatch.status, 404);
          assertErrorCode(cPatch.json, 'page_not_found');

          const cDel = await requestJson(baseUrl, cTok, 'DELETE', `/v1/pages/${lSecret.id}`);
          assert.equal(cDel.status, 404);
          assertErrorCode(cDel.json, 'page_not_found');

          const wsARowsBefore = await adminPool!.query<{
            id: string;
            title: string;
            parent_id: string | null;
          }>(
            'SELECT id, title, parent_id FROM pages WHERE workspace_id = $1 AND id = ANY($2::uuid[]) ORDER BY id',
            [wsA, [rSecret.id, lSecret.id]],
          );
          assert.equal(wsARowsBefore.rows.length, 2);

          const wsBPage = await createPageHttp(cTok, wsB, 'WS B owned page');
          const cOwnList = assertPageListShape(
            (await requestJson(baseUrl, cTok, 'GET', pagesPath(wsB))).json,
          ).map((p) => p.id);
          assert.ok(cOwnList.includes(wsBPage.id));
          assert.ok(!cOwnList.includes(rSecret.id));
          assert.ok(!cOwnList.includes(lSecret.id));

          // Direct createPostgresWorkspacePageStore with enforcePageGrants: true + createApiServer.
          const directStore = createPostgresWorkspacePageStore({
            pool: appPool as Pool,
            adminPool: adminPool as Pool,
            enforcePageGrants: true,
          });
          const directServer = createApiServer({ store: directStore });
          httpServers.push(directServer);
          const directUrl = await listenOnLoopback(directServer);
          const directLeaf = await createPageHttp(mTok, wsA, 'Direct store none leaf');
          const directPut = await requestJson(
            directUrl,
            mTok,
            'PUT',
            grantPath(wsA, directLeaf.id, uB),
            { level: 'none' },
          );
          assert.equal(directPut.status, 200, directPut.text);
          const directList = assertPageListShape(
            (await requestJson(directUrl, bTok, 'GET', pagesPath(wsA))).json,
          ).map((p) => p.id);
          assert.ok(!directList.includes(directLeaf.id));
          assert.equal(
            (
              await requestJson(directUrl, bTok, 'PATCH', `/v1/pages/${directLeaf.id}`, {
                title: 'x',
              })
            ).status,
            403,
          );
          await closeHttpServer(directServer);
          httpServers.splice(httpServers.indexOf(directServer), 1);

          // RLS checks on appPool under wsB GUC.
          const wsBView = await withWorkspaceTransaction(appPool as Pool, wsB, (c) =>
            c.query<{ workspace_id: string }>('SELECT workspace_id FROM grants', []),
          );
          for (const row of wsBView.rows) {
            assert.notEqual(String(row.workspace_id).toLowerCase(), wsA);
            assert.equal(String(row.workspace_id).toLowerCase(), wsB);
          }

          await assert.rejects(
            withWorkspaceTransaction(appPool as Pool, wsB, (c) =>
              c.query(UPSERT_LITERAL, [wsA, rSecret.id, uC, 'edit']),
            ),
            (error: unknown) => {
              assert.equal(
                typeof error === 'object' && error !== null && 'code' in error
                  ? (error as { code: unknown }).code
                  : undefined,
                '42501',
              );
              return true;
            },
          );

          // wsA rows untouched and connection still usable after rollback.
          const wsARowsAfter = await adminPool!.query<{
            id: string;
            title: string;
            parent_id: string | null;
          }>(
            'SELECT id, title, parent_id FROM pages WHERE workspace_id = $1 AND id = ANY($2::uuid[]) ORDER BY id',
            [wsA, [rSecret.id, lSecret.id]],
          );
          assert.deepEqual(wsARowsAfter.rows, wsARowsBefore.rows);
          assert.equal(
            await countFor(
              adminPool as Pool,
              'SELECT count(*)::int AS count FROM grants WHERE workspace_id = $1 AND user_id = $2',
              [wsA, uC],
            ),
            0,
          );
        },
      );

      const afterTables = (
        await adminPool.query<{ tablename: string }>(
          'SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename',
          ['public'],
        )
      ).rows.map((row) => row.tablename);
      assert.deepEqual(afterTables, baselineTables);
      assert.equal(
        await countFor(
          adminPool,
          'SELECT count(*)::int AS count FROM pg_trigger WHERE NOT tgisinternal',
        ),
        baselineTriggers,
      );
      const afterLedger = (
        await adminPool.query<{ version: string }>(
          'SELECT version FROM schema_migrations ORDER BY version',
        )
      ).rows.map((row) => row.version);
      assert.deepEqual(afterLedger, baselineLedger);
      assert.deepEqual(poolErrors, []);

      signals.emit('SIGTERM');
      assert.equal(await withTimeout(done, 10_000), 0);
      const runningIdx = runningSignals.findIndex((item) => item.signals === signals);
      if (runningIdx !== -1) {
        runningSignals.splice(runningIdx, 1);
      }
      assert.equal(stderr.text, '');
      await assert.rejects(fetch(`${baseUrl}/v1/health`));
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
