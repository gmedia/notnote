import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import test from 'node:test';
import { applyMigrations, withWorkspaceTransaction } from '@notnote/db-engine';
import { Pool } from 'pg';
import {
  createApiServer,
  createPostgresDatabaseRowsStore,
  createPostgresWorkspacePageStore,
  resolveStubUserId,
  runServer,
  type CreatedDatabaseDto,
  type DatabaseRowDto,
  type Environment,
  type ListRowsResult,
} from '../dist/index.js';

interface HttpResult {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly json: unknown;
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

class TextOutput {
  text = '';
  write(chunk: string): void {
    this.text += chunk;
  }
}

async function waitForListening(
  out: TextOutput,
  errOut: TextOutput,
  done: Promise<number>,
  timeoutMs = 10_000,
): Promise<string> {
  let settled = false;
  void done.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const match = /Listening on (http:\/\/[^\s]+)/.exec(out.text);
    if (match?.[1] !== undefined) {
      return match[1];
    }
    if (settled) {
      throw new Error(`runServer exited before listening; stderr=${errOut.text}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `Timed out waiting for runServer Listening URL; stdout=${out.text} stderr=${errOut.text}`,
  );
}

async function requestRaw(
  baseUrl: string,
  token: string | undefined,
  method: string,
  path: string,
  rawBody?: string,
): Promise<HttpResult> {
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

function requestJson(
  baseUrl: string,
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<HttpResult> {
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

function assertCreatedDatabase(value: unknown): CreatedDatabaseDto {
  const obj = asRecord(value);
  assert.deepEqual(Object.keys(obj).sort(), ['dataSourceId', 'id', 'properties', 'title']);
  assert.equal(typeof obj['id'], 'string');
  assert.equal(typeof obj['dataSourceId'], 'string');
  assert.equal(typeof obj['title'], 'string');
  assert.ok(Array.isArray(obj['properties']));
  const props = (obj['properties'] as unknown[]).map((entry) => {
    const p = asRecord(entry);
    assert.deepEqual(Object.keys(p).sort(), ['name', 'position', 'type']);
    assert.equal(typeof p['name'], 'string');
    assert.equal(typeof p['position'], 'number');
    assert.equal(typeof p['type'], 'string');
    return {
      name: p['name'] as string,
      type: p['type'] as CreatedDatabaseDto['properties'][number]['type'],
      position: p['position'] as number,
    };
  });
  return {
    id: obj['id'] as string,
    dataSourceId: obj['dataSourceId'] as string,
    title: obj['title'] as string,
    properties: props,
  };
}

function assertRowDto(value: unknown): DatabaseRowDto {
  const obj = asRecord(value);
  assert.deepEqual(Object.keys(obj).sort(), ['id', 'pageId', 'values']);
  assert.equal(typeof obj['id'], 'string');
  assert.equal(typeof obj['pageId'], 'string');
  assert.notEqual(obj['id'], obj['pageId']);
  const values = asRecord(obj['values']);
  return {
    id: obj['id'] as string,
    pageId: obj['pageId'] as string,
    values,
  };
}

function assertListResult(value: unknown): ListRowsResult {
  const obj = asRecord(value);
  assert.deepEqual(Object.keys(obj), ['rows']);
  assert.ok(Array.isArray(obj['rows']));
  return { rows: (obj['rows'] as unknown[]).map((r) => assertRowDto(r)) };
}

function databasesPath(workspaceId: string): string {
  return `/v1/workspaces/${workspaceId}/databases`;
}

function rowsPath(workspaceId: string, dataSourceId: string): string {
  return `/v1/workspaces/${workspaceId}/data-sources/${dataSourceId}/rows`;
}

function tokenFor(userId: string): string {
  return `Bearer stub:${userId}`;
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

test(
  'database and row CRUD API with typed validation over migrated Postgres under RLS',
  { timeout: 180_000 },
  async (t) => {
    const baseAppUrl = requireEnv('DATABASE_URL');
    const baseAdminUrl = requireEnv('DATABASE_ADMIN_URL');

    const testDb = `notnote_api_db_it_${randomBytes(6).toString('hex')}`;
    assert.match(testDb, /^notnote_api_db_it_[0-9a-f]{12}$/);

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
      appPool = new Pool({ connectionString: appTestUrl, max: 16 });
      adminPool.on('error', (err: Error) => poolErrors.push(err));
      appPool.on('error', (err: Error) => poolErrors.push(err));

      const applied = await applyMigrations(adminPool);
      assert.deepEqual(applied, ['0001', '0002']);
      const ledger = await adminPool.query<{ version: string }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      );
      assert.deepEqual(
        ledger.rows.map((row) => row.version),
        ['0001', '0002'],
      );

      const admin = adminPool;
      const app = appPool;

      const roleCheck = await app.query<{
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
        await admin.query<{ tablename: string }>(
          'SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename',
          ['public'],
        )
      ).rows.map((row) => row.tablename);

      const uA = randomUUID();
      const uB = randomUUID();
      const uAB = randomUUID();
      const uC = randomUUID();
      for (const [id, label] of [
        [uA, 'Alice'],
        [uB, 'Bob'],
        [uAB, 'Both'],
        [uC, 'Charlie'],
      ] as const) {
        await admin.query(
          'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)',
          [id, `stub:${id}`, label],
        );
        assert.equal(resolveStubUserId(id), id);
      }

      const wsA = randomUUID();
      const wsB = randomUUID();
      await admin.query('INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3)', [
        wsA,
        'Tenant A',
        `ws-a-${testDb.slice(-6)}`,
      ]);
      await admin.query('INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3)', [
        wsB,
        'Tenant B',
        `ws-b-${testDb.slice(-6)}`,
      ]);
      for (const [ws, uid] of [
        [wsA, uA],
        [wsA, uAB],
        [wsB, uB],
        [wsB, uAB],
      ] as const) {
        await admin.query('INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)', [
          ws,
          uid,
        ]);
      }

      const tokenA = tokenFor(uA);
      const tokenB = tokenFor(uB);
      const tokenBoth = tokenFor(uAB);
      const tokenC = tokenFor(uC);

      const store = createPostgresWorkspacePageStore({ pool: app, adminPool: admin });
      const databaseRowsStore = createPostgresDatabaseRowsStore({ pool: app });
      const injectedServer = createApiServer({ store, databaseRowsStore });
      httpServers.push(injectedServer);
      const injectedUrl = await listenOnLoopback(injectedServer);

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
      runningSignals.push({ signals, done });
      const runUrl = await waitForListening(stdout, stderr, done);
      assert.notEqual(injectedUrl, runUrl);

      await t.test(
        'schema migrations and forced RLS are enabled on all five target tables',
        async () => {
          for (const table of ['databases', 'data_sources', 'properties', 'pages', 'rows']) {
            const rls = await admin.query<{
              relrowsecurity: boolean;
              relforcerowsecurity: boolean;
            }>(
              'SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1 AND relnamespace = $2::regnamespace',
              [table, 'public'],
            );
            assert.deepEqual(rls.rows, [{ relrowsecurity: true, relforcerowsecurity: true }]);
          }
        },
      );

      await t.test(
        'HTTP create database and add rows persist across all five tables under RLS with FK and WITH CHECK passing',
        async () => {
          const createRes = await requestJson(runUrl, tokenA, 'POST', databasesPath(wsA), {
            title: 'Inventory DB',
            properties: [
              { name: 'Qty', type: 'number' },
              { name: 'Item', type: 'title' },
              { name: 'Note', type: 'text' },
              { name: 'Done', type: 'checkbox' },
            ],
          });
          assert.equal(createRes.status, 201, createRes.text);
          assert.equal(createRes.headers.get('content-type'), 'application/json');
          assert.equal(createRes.headers.get('cache-control'), 'no-store');
          const db = assertCreatedDatabase(createRes.json);
          assert.equal(db.title, 'Inventory DB');
          assert.deepEqual(
            db.properties.map((p) => [p.name, p.type, p.position]),
            [
              ['Qty', 'number', 0],
              ['Item', 'title', 1],
              ['Note', 'text', 2],
              ['Done', 'checkbox', 3],
            ],
          );

          const inputs: Record<string, unknown>[] = [
            { Item: 'Row ten', Qty: 10, Note: 'a%_b', Done: true },
            { Item: 'Row two', Qty: 2, Note: 'plain', Done: false },
            { Note: 'omitted title', Done: false },
          ];
          const rows: DatabaseRowDto[] = [];
          for (const values of inputs) {
            const r = await requestJson(runUrl, tokenA, 'POST', rowsPath(wsA, db.dataSourceId), {
              values,
            });
            assert.equal(r.status, 201, r.text);
            const dto = assertRowDto(r.json);
            assert.deepEqual(dto.values, values);
            rows.push(dto);
          }

          const dbRead = await admin.query<{ title: string; workspace_id: string }>(
            'SELECT title, workspace_id FROM databases WHERE id = $1 AND workspace_id = $2',
            [db.id, wsA],
          );
          assert.deepEqual(dbRead.rows, [{ title: 'Inventory DB', workspace_id: wsA }]);

          const dsRead = await admin.query<{
            title: string;
            database_id: string;
            workspace_id: string;
          }>(
            'SELECT title, database_id, workspace_id FROM data_sources WHERE id = $1 AND workspace_id = $2',
            [db.dataSourceId, wsA],
          );
          assert.deepEqual(dsRead.rows, [
            { title: 'Inventory DB', database_id: db.id, workspace_id: wsA },
          ]);

          const propsRead = await admin.query<{
            name: string;
            type: string;
            position: number;
            config: unknown;
          }>(
            'SELECT name, type, position, config FROM properties WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY position ASC',
            [wsA, db.dataSourceId],
          );
          assert.equal(propsRead.rows.length, 4);
          assert.deepEqual(
            propsRead.rows.map((p) => [p.name, p.type, p.position]),
            [
              ['Qty', 'number', 0],
              ['Item', 'title', 1],
              ['Note', 'text', 2],
              ['Done', 'checkbox', 3],
            ],
          );
          for (const p of propsRead.rows) {
            assert.deepEqual(p.config, {});
          }

          const pagesRead = await admin.query<{
            id: string;
            title: string;
            kind: string;
            parent_id: string | null;
          }>(
            'SELECT id, title, kind, parent_id FROM pages WHERE workspace_id = $1 AND id = ANY($2::uuid[])',
            [wsA, rows.map((r) => r.pageId)],
          );
          assert.equal(pagesRead.rows.length, 3);
          const pageById = new Map(pagesRead.rows.map((p) => [p.id, p]));
          const expectedTitles = ['Row ten', 'Row two', ''];
          for (let i = 0; i < rows.length; i += 1) {
            const row = rows[i]!;
            assert.notEqual(row.id, row.pageId);
            const page = pageById.get(row.pageId);
            assert.ok(page !== undefined);
            assert.equal(page.title, expectedTitles[i]);
            assert.equal(page.kind, 'database_row');
            assert.equal(page.parent_id, null);
          }

          const dbRowsRead = await admin.query<{
            id: string;
            page_id: string;
            values: unknown;
            data_source_id: string;
          }>(
            'SELECT id, page_id, values, data_source_id FROM rows WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY created_at ASC',
            [wsA, db.dataSourceId],
          );
          assert.equal(dbRowsRead.rows.length, 3);
          for (const dbRow of dbRowsRead.rows) {
            assert.equal(dbRow.data_source_id, db.dataSourceId);
            assert.ok(pageById.has(dbRow.page_id));
          }

          const pagesViaHttp = await requestJson(
            injectedUrl,
            tokenA,
            'GET',
            `/v1/workspaces/${wsA}/pages`,
          );
          assert.equal(pagesViaHttp.status, 200, pagesViaHttp.text);
          assert.ok(Array.isArray(pagesViaHttp.json));
          const rowKindPages = (pagesViaHttp.json as Record<string, unknown>[]).filter(
            (p) => p['kind'] === 'database_row',
          );
          assert.ok(rowKindPages.length >= 3);

          const rlsRead = await withWorkspaceTransaction(app, wsA, async (client) => {
            const guc = await client.query<{ guc: string }>(
              "SELECT current_setting('app.workspace_id', true) AS guc",
            );
            assert.equal(guc.rows[0]?.guc, wsA);
            const sel = await client.query<{ id: string }>(
              'SELECT id FROM rows WHERE workspace_id = $1 AND data_source_id = $2',
              [wsA, db.dataSourceId],
            );
            return sel.rows.length;
          });
          assert.equal(rlsRead, 3);

          const client = await app.connect();
          try {
            const beforeGuc = await client.query<{ guc: string | null }>(
              "SELECT current_setting('app.workspace_id', true) AS guc",
            );
            assert.ok(beforeGuc.rows[0]?.guc === '' || beforeGuc.rows[0]?.guc === null);
            const outsideRls = await client.query<{ id: string }>(
              'SELECT id FROM rows WHERE data_source_id = $1',
              [db.dataSourceId],
            );
            assert.equal(outsideRls.rows.length, 0);
            const outsideDbs = await client.query('SELECT id FROM databases');
            assert.equal(outsideDbs.rows.length, 0);

            await client.query('BEGIN');
            await client.query("SELECT set_config('app.workspace_id', $1, true)", [wsA]);
            const inside = await client.query('SELECT id FROM rows WHERE data_source_id = $1', [
              db.dataSourceId,
            ]);
            assert.equal(inside.rows.length, 3);
            await client.query('COMMIT');

            const afterGuc = await client.query<{ guc: string | null }>(
              "SELECT current_setting('app.workspace_id', true) AS guc",
            );
            assert.ok(afterGuc.rows[0]?.guc === '' || afterGuc.rows[0]?.guc === null);
          } finally {
            client.release();
          }
        },
      );

      await t.test(
        'RLS WITH CHECK and composite FK violations actively reject with 42501 and 23503',
        async () => {
          const dbBRes = await requestJson(runUrl, tokenB, 'POST', databasesPath(wsB), {
            title: 'Tenant B DB',
            properties: [{ name: 'T', type: 'title' }],
          });
          assert.equal(dbBRes.status, 201, dbBRes.text);
          const dbB = assertCreatedDatabase(dbBRes.json);

          await assert.rejects(
            withWorkspaceTransaction(app, wsA, (client) =>
              client.query(
                'INSERT INTO databases (workspace_id, title) VALUES ($1, $2) RETURNING id',
                [wsB, 'cross-workspace-db-attack'],
              ),
            ),
            { code: '42501' },
          );
          assert.equal(
            await countFor(admin, 'SELECT count(*)::int AS count FROM databases WHERE title = $1', [
              'cross-workspace-db-attack',
            ]),
            0,
          );

          await assert.rejects(
            withWorkspaceTransaction(app, wsA, (client) =>
              client.query(
                'INSERT INTO data_sources (workspace_id, database_id, title) VALUES ($1, $2, $3)',
                [wsA, dbB.id, 'fk-violation-ds'],
              ),
            ),
            { code: '23503' },
          );
          assert.equal(
            await countFor(
              admin,
              'SELECT count(*)::int AS count FROM data_sources WHERE title = $1',
              ['fk-violation-ds'],
            ),
            0,
          );

          await assert.rejects(
            withWorkspaceTransaction(app, wsA, (client) =>
              client.query(
                'INSERT INTO properties (workspace_id, data_source_id, name, type, position, config) VALUES ($1, $2, $3, $4, $5, $6::jsonb)',
                [wsB, dbB.dataSourceId, 'P', 'text', 0, '{}'],
              ),
            ),
            { code: '42501' },
          );
        },
      );

      await t.test(
        'numeric gt returns 10 and not 2 on real Postgres; lt and eq numeric also correct',
        async () => {
          const createRes = await requestJson(runUrl, tokenA, 'POST', databasesPath(wsA), {
            title: 'Numbers',
            properties: [
              { name: 'Label', type: 'title' },
              { name: 'N', type: 'number' },
            ],
          });
          assert.equal(createRes.status, 201, createRes.text);
          const db = assertCreatedDatabase(createRes.json);

          for (const values of [
            { Label: 'ten', N: 10 },
            { Label: 'two', N: 2 },
            { Label: 'two-point-five', N: 2.5 },
            { Label: 'none' },
          ]) {
            const r = await requestJson(runUrl, tokenA, 'POST', rowsPath(wsA, db.dataSourceId), {
              values,
            });
            assert.equal(r.status, 201, r.text);
          }

          const gt = await requestJson(
            runUrl,
            tokenA,
            'GET',
            `${rowsPath(wsA, db.dataSourceId)}?filterProp=N&op=gt&value=2`,
          );
          assert.equal(gt.status, 200, gt.text);
          const gtRows = assertListResult(gt.json).rows;
          assert.equal(gtRows.length, 2);
          assert.deepEqual(
            gtRows.map((r) => r.values['N']).sort((a, b) => Number(a) - Number(b)),
            [2.5, 10],
          );

          const onlyNumericTenDb = await requestJson(runUrl, tokenA, 'POST', databasesPath(wsA), {
            title: 'Only two and ten',
            properties: [
              { name: 'N', type: 'number' },
              { name: 'Title', type: 'title' },
            ],
          });
          const twoTenDb = assertCreatedDatabase(onlyNumericTenDb.json);
          for (const n of [2, 10]) {
            const r = await requestJson(
              runUrl,
              tokenA,
              'POST',
              rowsPath(wsA, twoTenDb.dataSourceId),
              { values: { N: n } },
            );
            assert.equal(r.status, 201);
          }
          const gt2 = await requestJson(
            runUrl,
            tokenA,
            'GET',
            `${rowsPath(wsA, twoTenDb.dataSourceId)}?filterProp=N&op=gt&value=2`,
          );
          assert.equal(gt2.status, 200);
          assert.deepEqual(
            assertListResult(gt2.json).rows.map((r) => r.values['N']),
            [10],
          );

          const lt = await requestJson(
            runUrl,
            tokenA,
            'GET',
            `${rowsPath(wsA, db.dataSourceId)}?filterProp=N&op=lt&value=10`,
          );
          assert.deepEqual(
            assertListResult(lt.json)
              .rows.map((r) => r.values['N'])
              .sort((a, b) => Number(a) - Number(b)),
            [2, 2.5],
          );

          const eq = await requestJson(
            runUrl,
            tokenA,
            'GET',
            `${rowsPath(wsA, db.dataSourceId)}?filterProp=N&op=eq&value=10`,
          );
          assert.deepEqual(
            assertListResult(eq.json).rows.map((r) => r.values['N']),
            [10],
          );
        },
      );

      await t.test(
        'literal %_ contains, quote-safe eq, empty value= presence, checkbox eq, and 400-not-500 query errors on real PG',
        async () => {
          const createRes = await requestJson(runUrl, tokenA, 'POST', databasesPath(wsA), {
            title: 'Text and Bool',
            properties: [
              { name: 'Title', type: 'title' },
              { name: 'Body', type: 'text' },
              { name: 'Done', type: 'checkbox' },
              { name: 'N', type: 'number' },
            ],
          });
          const db = assertCreatedDatabase(createRes.json);
          const ds = db.dataSourceId;
          for (const values of [
            { Title: 'alpha', Body: 'a%_b', Done: true, N: 5 },
            { Title: 'Beta', Body: 'a%_b_extra', Done: false, N: 7 },
            { Title: 'gamma', Body: 'axxb', Done: true },
            { Title: 'quote', Body: "O'Reilly", Done: false },
            { Title: 'pct', Body: '%_', Done: true },
            { Title: 'empty-body', Body: '', Done: false },
            { Title: 'missing-body', Done: true },
          ]) {
            const r = await requestJson(runUrl, tokenA, 'POST', rowsPath(wsA, ds), { values });
            assert.equal(r.status, 201, r.text);
          }

          const list = async (
            qs: string,
          ): Promise<{ status: number; rows: DatabaseRowDto[]; res: HttpResult }> => {
            const res = await requestJson(runUrl, tokenA, 'GET', `${rowsPath(wsA, ds)}?${qs}`);
            if (res.status !== 200) return { status: res.status, rows: [], res };
            return { status: res.status, rows: assertListResult(res.json).rows, res };
          };

          const literal = await list(
            `filterProp=Body&op=contains&value=${encodeURIComponent('%_')}`,
          );
          assert.equal(literal.status, 200);
          assert.deepEqual(literal.rows.map((r) => r.values['Body']).sort(), [
            '%_',
            'a%_b',
            'a%_b_extra',
          ]);

          const ci = await list('filterProp=Title&op=contains&value=ALP');
          assert.deepEqual(
            ci.rows.map((r) => r.values['Title']),
            ['alpha'],
          );

          const quote = await list(`filterProp=Body&op=eq&value=${encodeURIComponent("O'Reilly")}`);
          assert.deepEqual(
            quote.rows.map((r) => r.values['Title']),
            ['quote'],
          );

          const emptyEq = await list('filterProp=Body&op=eq&value=');
          assert.deepEqual(
            emptyEq.rows.map((r) => r.values['Title']),
            ['empty-body'],
          );

          const emptyContains = await list('filterProp=Body&op=contains&value=');
          assert.equal(emptyContains.rows.length, 6);
          assert.ok(!emptyContains.rows.some((r) => r.values['Title'] === 'missing-body'));

          const boolTrue = await list('filterProp=Done&op=eq&value=true');
          assert.equal(boolTrue.rows.length, 4);
          assert.ok(boolTrue.rows.every((r) => r.values['Done'] === true));

          const boolFalse = await list('filterProp=Done&op=eq&value=false');
          assert.equal(boolFalse.rows.length, 3);
          assert.ok(boolFalse.rows.every((r) => r.values['Done'] === false));

          const badQueries: [string, string][] = [
            ['filterProp=missing&op=eq&value=x', 'invalid_query'],
            ['filterProp=Body&op=gt&value=x', 'invalid_query'],
            ['filterProp=N&op=contains&value=1', 'invalid_query'],
            ['filterProp=N&op=gt&value=abc', 'invalid_query'],
            ['filterProp=N&op=gt&value=', 'invalid_query'],
            ['filterProp=N&op=gt&value=1e999', 'invalid_query'],
            ['filterProp=N&op=gt', 'invalid_query'],
            ['filterProp=N&value=2', 'invalid_query'],
            ['filterProp=Done&op=eq&value=TRUE', 'invalid_query'],
            ['sortProp=N', 'invalid_query'],
            ['sortProp=Done', 'invalid_query'],
            ['order=sideways', 'invalid_query'],
            ['filterProp=Body&op=contains&value=a%00b', 'invalid_query'],
            ['op=eq&value=x', 'invalid_query'],
          ];
          for (const [qs, code] of badQueries) {
            const res = await requestJson(runUrl, tokenA, 'GET', `${rowsPath(wsA, ds)}?${qs}`);
            assert.equal(res.status, 400, `${qs}: ${res.text}`);
            assert.equal(assertErrorEnvelope(res.json).code, code, qs);
          }

          const after = await list('filterProp=N&op=gt&value=4');
          assert.equal(after.status, 200);
          assert.deepEqual(
            after.rows.map((r) => r.values['N']).sort((a, b) => Number(a) - Number(b)),
            [5, 7],
          );
        },
      );

      await t.test(
        'sort-only ($3), filter+sort ($5), and filter-only ($4) prepared statements order correctly with r.id ASC ties and 200 cap',
        async () => {
          const createRes = await requestJson(runUrl, tokenA, 'POST', databasesPath(wsA), {
            title: 'Sorting',
            properties: [
              { name: 'Title', type: 'title' },
              { name: 'Body', type: 'text' },
              { name: 'Done', type: 'checkbox' },
            ],
          });
          const db = assertCreatedDatabase(createRes.json);
          const ds = db.dataSourceId;
          const byTitle = new Map<string, DatabaseRowDto>();
          for (const values of [
            { Title: 'r1', Body: 'banana', Done: true },
            { Title: 'r2', Body: 'apple', Done: false },
            { Title: 'r3', Body: 'apple', Done: true },
            { Title: 'r4', Body: 'cherry', Done: true },
            { Title: 'r5', Done: false },
          ]) {
            const r = await requestJson(runUrl, tokenA, 'POST', rowsPath(wsA, ds), { values });
            assert.equal(r.status, 201, r.text);
            const dto = assertRowDto(r.json);
            byTitle.set(String(values['Title']), dto);
          }
          const appleTieIds = [byTitle.get('r2')!.id, byTitle.get('r3')!.id].sort();

          for (let run = 0; run < 2; run += 1) {
            const asc = await requestJson(
              runUrl,
              tokenA,
              'GET',
              `${rowsPath(wsA, ds)}?sortProp=Body&order=asc`,
            );
            assert.equal(asc.status, 200, asc.text);
            assert.deepEqual(
              assertListResult(asc.json).rows.map((r) => r.id),
              [
                appleTieIds[0],
                appleTieIds[1],
                byTitle.get('r1')!.id,
                byTitle.get('r4')!.id,
                byTitle.get('r5')!.id,
              ],
            );

            const desc = await requestJson(
              runUrl,
              tokenA,
              'GET',
              `${rowsPath(wsA, ds)}?sortProp=Body&order=desc`,
            );
            assert.equal(desc.status, 200, desc.text);
            assert.deepEqual(
              assertListResult(desc.json).rows.map((r) => r.id),
              [
                byTitle.get('r5')!.id,
                byTitle.get('r4')!.id,
                byTitle.get('r1')!.id,
                appleTieIds[0],
                appleTieIds[1],
              ],
            );
          }

          const filterSort = await requestJson(
            runUrl,
            tokenA,
            'GET',
            `${rowsPath(wsA, ds)}?filterProp=Done&op=eq&value=true&sortProp=Body&order=desc`,
          );
          assert.equal(filterSort.status, 200, filterSort.text);
          assert.deepEqual(
            assertListResult(filterSort.json).rows.map((r) => r.values['Title']),
            ['r4', 'r1', 'r3'],
          );

          const filterOnly = await requestJson(
            runUrl,
            tokenA,
            'GET',
            `${rowsPath(wsA, ds)}?filterProp=Done&op=eq&value=false`,
          );
          assert.equal(filterOnly.status, 200, filterOnly.text);
          const fIds = assertListResult(filterOnly.json).rows.map((r) => r.id);
          assert.equal(fIds.length, 2);
          assert.deepEqual(fIds, [...fIds].sort());

          const capDbRes = await requestJson(runUrl, tokenA, 'POST', databasesPath(wsA), {
            title: 'Cap',
            properties: [
              { name: 'T', type: 'title' },
              { name: 'Label', type: 'text' },
            ],
          });
          const capDb = assertCreatedDatabase(capDbRes.json);
          const reverseLabels = Array.from(
            { length: 205 },
            (_, i) => `row${String(204 - i).padStart(3, '0')}`,
          );
          for (let offset = 0; offset < reverseLabels.length; offset += 17) {
            const batch = reverseLabels.slice(offset, offset + 17).map((label) =>
              requestJson(runUrl, tokenA, 'POST', rowsPath(wsA, capDb.dataSourceId), {
                values: { Label: label },
              }),
            );
            const results = await Promise.all(batch);
            for (const r of results) assert.equal(r.status, 201, r.text);
          }

          const capAsc = await requestJson(
            runUrl,
            tokenA,
            'GET',
            `${rowsPath(wsA, capDb.dataSourceId)}?sortProp=Label&order=asc`,
          );
          assert.equal(capAsc.status, 200);
          const ascLabels = assertListResult(capAsc.json).rows.map((r) => r.values['Label']);
          assert.equal(ascLabels.length, 200);
          assert.equal(ascLabels[0], 'row000');
          assert.equal(ascLabels[199], 'row199');

          const capDesc = await requestJson(
            runUrl,
            tokenA,
            'GET',
            `${rowsPath(wsA, capDb.dataSourceId)}?sortProp=Label&order=desc`,
          );
          const descLabels = assertListResult(capDesc.json).rows.map((r) => r.values['Label']);
          assert.equal(descLabels.length, 200);
          assert.equal(descLabels[0], 'row204');
          assert.equal(descLabels[199], 'row005');
        },
      );

      await t.test(
        'existing empty data source returns 200 {rows: []} while nonexistent or cross-workspace DS returns 404',
        async () => {
          const createRes = await requestJson(runUrl, tokenA, 'POST', databasesPath(wsA), {
            title: 'Empty DS',
            properties: [{ name: 'T', type: 'title' }],
          });
          const db = assertCreatedDatabase(createRes.json);
          const empty = await requestJson(runUrl, tokenA, 'GET', rowsPath(wsA, db.dataSourceId));
          assert.equal(empty.status, 200);
          assert.deepEqual(empty.json, { rows: [] });

          const nonexistent = randomUUID();
          const getMissing = await requestJson(runUrl, tokenA, 'GET', rowsPath(wsA, nonexistent));
          assert.equal(getMissing.status, 404);
          assert.equal(assertErrorEnvelope(getMissing.json).code, 'data_source_not_found');
          const postMissing = await requestJson(
            runUrl,
            tokenA,
            'POST',
            rowsPath(wsA, nonexistent),
            { values: { T: 'x' } },
          );
          assert.equal(postMissing.status, 404);
          assert.equal(assertErrorEnvelope(postMissing.json).code, 'data_source_not_found');
        },
      );

      await t.test(
        'cross-workspace, member-of-both, and non-member requests never leak rows or write to victim workspace; 401 without token',
        async () => {
          const markerA = `WS_A_ONLY_MARKER_${randomBytes(4).toString('hex')}`;
          const markerB = `WS_B_ONLY_MARKER_${randomBytes(4).toString('hex')}`;

          const dbARes = await requestJson(runUrl, tokenA, 'POST', databasesPath(wsA), {
            title: 'A Secret',
            properties: [{ name: 'Title', type: 'title' }],
          });
          const dbA = assertCreatedDatabase(dbARes.json);
          const dbBRes = await requestJson(runUrl, tokenB, 'POST', databasesPath(wsB), {
            title: 'B Secret',
            properties: [{ name: 'Title', type: 'title' }],
          });
          const dbB = assertCreatedDatabase(dbBRes.json);

          for (let i = 0; i < 3; i += 1) {
            const ra = await requestJson(runUrl, tokenA, 'POST', rowsPath(wsA, dbA.dataSourceId), {
              values: { Title: `${markerA}_${i}` },
            });
            assert.equal(ra.status, 201);
            const rb = await requestJson(runUrl, tokenB, 'POST', rowsPath(wsB, dbB.dataSourceId), {
              values: { Title: `${markerB}_${i}` },
            });
            assert.equal(rb.status, 201);
          }

          const countRowsIn = async (ws: string): Promise<number> =>
            countFor(admin, 'SELECT count(*)::int AS count FROM rows WHERE workspace_id = $1', [
              ws,
            ]);
          const countDbsIn = async (ws: string): Promise<number> =>
            countFor(
              admin,
              'SELECT count(*)::int AS count FROM databases WHERE workspace_id = $1',
              [ws],
            );

          const wsARowsBefore = await countRowsIn(wsA);
          const wsBDbRowsBefore = await countRowsIn(wsB);
          const wsADbsBefore = await countDbsIn(wsA);

          const nonMemberGet = await requestJson(
            runUrl,
            tokenB,
            'GET',
            rowsPath(wsA, dbA.dataSourceId),
          );
          assert.equal(nonMemberGet.status, 404);
          assert.equal(assertErrorEnvelope(nonMemberGet.json).code, 'workspace_not_found');
          assert.ok(!nonMemberGet.text.includes(markerA));

          const nonMemberPostRow = await requestJson(
            runUrl,
            tokenB,
            'POST',
            rowsPath(wsA, dbA.dataSourceId),
            { values: { Title: 'evil' } },
          );
          assert.equal(nonMemberPostRow.status, 404);
          assert.ok(!nonMemberPostRow.text.includes(markerA));

          const nonMemberPostDb = await requestJson(runUrl, tokenB, 'POST', databasesPath(wsA), {
            title: 'evil db',
            properties: [{ name: 'Title', type: 'title' }],
          });
          assert.equal(nonMemberPostDb.status, 404);

          assert.equal(await countRowsIn(wsA), wsARowsBefore);
          assert.equal(await countDbsIn(wsA), wsADbsBefore);

          const aOnB = await requestJson(runUrl, tokenA, 'GET', rowsPath(wsB, dbB.dataSourceId));
          assert.equal(aOnB.status, 404);
          assert.ok(!aOnB.text.includes(markerB));

          const bothMismatchGet = await requestJson(
            runUrl,
            tokenBoth,
            'GET',
            rowsPath(wsA, dbB.dataSourceId),
          );
          assert.equal(bothMismatchGet.status, 404);
          assert.equal(assertErrorEnvelope(bothMismatchGet.json).code, 'data_source_not_found');
          assert.ok(!bothMismatchGet.text.includes(markerB));

          const bothMismatchPost = await requestJson(
            runUrl,
            tokenBoth,
            'POST',
            rowsPath(wsA, dbB.dataSourceId),
            { values: { Title: 'should not insert' } },
          );
          assert.equal(bothMismatchPost.status, 404);
          assert.equal(await countRowsIn(wsB), wsBDbRowsBefore);

          const positiveB = await requestJson(
            runUrl,
            tokenB,
            'GET',
            rowsPath(wsB, dbB.dataSourceId),
          );
          assert.equal(positiveB.status, 200);
          assert.ok(positiveB.text.includes(markerB));
          assert.equal(assertListResult(positiveB.json).rows.length, 3);

          const positiveA = await requestJson(
            runUrl,
            tokenA,
            'GET',
            rowsPath(wsA, dbA.dataSourceId),
          );
          assert.equal(positiveA.status, 200);
          assert.ok(positiveA.text.includes(markerA));
          assert.ok(!positiveA.text.includes(markerB));

          const rlsWsBOnDsA = await withWorkspaceTransaction(app, wsB, async (client) => {
            const r = await client.query(
              'SELECT r.id FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2',
              [wsA, dbA.dataSourceId],
            );
            return r.rows.length;
          });
          assert.equal(rlsWsBOnDsA, 0);

          for (const p of [
            { method: 'GET', path: rowsPath(wsA, dbA.dataSourceId) },
            { method: 'POST', path: rowsPath(wsA, dbA.dataSourceId), body: { values: {} } },
            {
              method: 'POST',
              path: databasesPath(wsA),
              body: { title: 'c', properties: [{ name: 'T', type: 'title' }] },
            },
          ] as const) {
            const cRes = await requestJson(runUrl, tokenC, p.method, p.path, p.body);
            assert.equal(cRes.status, 404, `${p.method} ${p.path}: ${cRes.text}`);
            assert.ok(!cRes.text.includes(markerA));

            const noTok = await requestJson(runUrl, undefined, p.method, p.path, p.body);
            assert.equal(noTok.status, 401);
            assert.equal(noTok.headers.get('www-authenticate'), 'Bearer');
            assert.equal(assertErrorEnvelope(noTok.json).code, 'invalid_token');

            const badTok = await requestJson(runUrl, 'Bearer wrong', p.method, p.path, p.body);
            assert.equal(badTok.status, 401);
            assert.equal(assertErrorEnvelope(badTok.json).code, 'invalid_token');
          }

          assert.equal(await countRowsIn(wsA), wsARowsBefore);
          assert.equal(await countDbsIn(wsA), wsADbsBefore);
        },
      );

      await t.test(
        'createApiServer with explicit createPostgresDatabaseRowsStore option works on real RLS pool',
        async () => {
          const createRes = await requestJson(injectedUrl, tokenA, 'POST', databasesPath(wsA), {
            title: 'Injected Store DB',
            properties: [
              { name: 'T', type: 'title' },
              { name: 'N', type: 'number' },
              { name: 'S', type: 'text' },
            ],
          });
          assert.equal(createRes.status, 201, createRes.text);
          const db = assertCreatedDatabase(createRes.json);
          for (const values of [
            { T: 'first', N: 2, S: 'x%_y' },
            { T: 'second', N: 10, S: 'xyz' },
          ]) {
            const r = await requestJson(
              injectedUrl,
              tokenA,
              'POST',
              rowsPath(wsA, db.dataSourceId),
              { values },
            );
            assert.equal(r.status, 201, r.text);
            assertRowDto(r.json);
          }

          const gt = await requestJson(
            injectedUrl,
            tokenA,
            'GET',
            `${rowsPath(wsA, db.dataSourceId)}?filterProp=N&op=gt&value=2`,
          );
          assert.equal(gt.status, 200, gt.text);
          assert.deepEqual(
            assertListResult(gt.json).rows.map((r) => r.values['N']),
            [10],
          );

          const lit = await requestJson(
            injectedUrl,
            tokenA,
            'GET',
            `${rowsPath(wsA, db.dataSourceId)}?filterProp=S&op=contains&value=${encodeURIComponent('%_')}`,
          );
          assert.equal(lit.status, 200);
          assert.deepEqual(
            assertListResult(lit.json).rows.map((r) => r.values['S']),
            ['x%_y'],
          );

          const denied = await requestJson(
            injectedUrl,
            tokenC,
            'GET',
            rowsPath(wsA, db.dataSourceId),
          );
          assert.equal(denied.status, 404);
          assert.equal(assertErrorEnvelope(denied.json).code, 'workspace_not_found');
        },
      );

      await t.test('API created zero DDL tables and produced zero pool errors', async () => {
        const afterTables = (
          await admin.query<{ tablename: string }>(
            'SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename',
            ['public'],
          )
        ).rows.map((row) => row.tablename);
        assert.deepEqual(afterTables, baselineTables);
        assert.deepEqual(poolErrors, []);
      });
    } catch (error) {
      bodyFailed = true;
      throw error;
    } finally {
      const cleanupErrors: unknown[] = [];
      for (const item of runningSignals.splice(0)) {
        try {
          item.signals.emit('SIGTERM');
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const code = await Promise.race([
              item.done,
              new Promise<number>((resolve) => {
                timer = setTimeout(() => resolve(-999), 10_000);
              }),
            ]);
            assert.equal(code, 0, 'runServer must exit 0 on SIGTERM');
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        } catch (error) {
          cleanupErrors.push(error);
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
            if (timer !== undefined) clearTimeout(timer);
          }
        }
      }
      try {
        if (createdDb) {
          try {
            await waitForZeroBackends(maintenancePool, testDb);
            assert.equal(
              await countFor(
                maintenancePool,
                'SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = $1',
                [testDb],
              ),
              0,
              'all test database backends must drain to 0 before drop',
            );
          } catch (error) {
            cleanupErrors.push(error);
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
