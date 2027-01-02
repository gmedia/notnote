import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import {
  applyMigrations,
  auditWorkspaceClosure,
  getPageSnapshotPointer,
  loadMigrations,
  readClosureDelta,
  readPageUpdatesByByteBudget,
  readPageUpdatesSince,
  rollbackMigrations,
  runMigrations,
  savePageSnapshotPointer,
  withWorkspaceTransaction,
} from '../dist/index.js';

const V0_TENANT_TABLES = [
  'memberships',
  'groups',
  'pages',
  'page_ancestors',
  'blocks',
  'databases',
  'data_sources',
  'properties',
  'rows',
  'relations',
  'views',
  'grants',
] as const;

const TENANT_TABLES = [
  ...V0_TENANT_TABLES,
  'doc_updates',
  'page_snapshots',
  'page_favorites',
  'comment_threads',
  'comments',
  'comment_notifications',
  'files',
  'file_deletions',
  'group_members',
  'page_versions',
] as const;

const V0_ALL_TABLES = ['schema_migrations', 'workspaces', 'users', ...V0_TENANT_TABLES]
  .slice()
  .sort();
const ALL_TABLES = ['schema_migrations', 'workspaces', 'users', 'api_tokens', ...TENANT_TABLES]
  .slice()
  .sort();

const EXPECTED_COUNTS: Record<(typeof TENANT_TABLES)[number], number> = {
  memberships: 1,
  groups: 1,
  databases: 1,
  data_sources: 1,
  pages: 4,
  page_ancestors: 1,
  blocks: 1,
  properties: 2,
  rows: 2,
  relations: 1,
  views: 1,
  grants: 2,
  doc_updates: 2,
  page_snapshots: 1,
  page_favorites: 1,
  comment_threads: 1,
  comments: 1,
  comment_notifications: 1,
  files: 1,
  file_deletions: 1,
  group_members: 1,
  page_versions: 1,
};

function requireEnv(name: string): string {
  const value = process.env[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(
      `${name} must be set in the environment (start local services with pnpm infra:up; documented variables live in .env.example and infra/docker/README.md)`,
    );
  }
  return value;
}

function withDatabaseName(baseUrl: string, databaseName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

function isPgErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

async function countRows(
  client: PoolClient | Pool,
  sql: string,
  params?: readonly unknown[],
): Promise<number> {
  const result = await client.query<{ count: number }>(sql, params ? [...params] : []);
  return result.rows[0]?.count ?? -1;
}

async function publicTableNames(pool: Pool): Promise<string[]> {
  const result = await pool.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
  );
  return result.rows.map((row) => row.tablename);
}

interface WorkspaceIds {
  readonly group: string;
  readonly database: string;
  readonly dataSource: string;
  readonly parentPage: string;
  readonly childPage: string;
  readonly rowPage1: string;
  readonly rowPage2: string;
  readonly block: string;
  readonly textProperty: string;
  readonly relProperty: string;
  readonly row1: string;
  readonly row2: string;
  readonly relation: string;
  readonly view: string;
  readonly userGrant: string;
  readonly groupGrant: string;
  readonly pageVersion: string;
}

function makeIds(): WorkspaceIds {
  return {
    group: randomUUID(),
    database: randomUUID(),
    dataSource: randomUUID(),
    parentPage: randomUUID(),
    childPage: randomUUID(),
    rowPage1: randomUUID(),
    rowPage2: randomUUID(),
    block: randomUUID(),
    textProperty: randomUUID(),
    relProperty: randomUUID(),
    row1: randomUUID(),
    row2: randomUUID(),
    relation: randomUUID(),
    view: randomUUID(),
    userGrant: randomUUID(),
    groupGrant: randomUUID(),
    pageVersion: randomUUID(),
  };
}

function pkLookup(
  ids: WorkspaceIds,
  ws: string,
  userId: string,
  firstUpdateSeq: string,
): ReadonlyArray<{ table: (typeof TENANT_TABLES)[number]; where: string; params: string[] }> {
  const byId = (
    table: (typeof V0_TENANT_TABLES)[number],
    id: string,
  ): { table: (typeof TENANT_TABLES)[number]; where: string; params: string[] } => ({
    table,
    where: 'workspace_id = $1 AND id = $2',
    params: [ws, id],
  });
  return [
    { table: 'memberships', where: 'workspace_id = $1 AND user_id = $2', params: [ws, userId] },
    byId('groups', ids.group),
    {
      table: 'group_members',
      where: 'workspace_id = $1 AND group_id = $2 AND user_id = $3',
      params: [ws, ids.group, userId],
    },
    byId('pages', ids.childPage),
    {
      table: 'page_ancestors',
      where: 'workspace_id = $1 AND page_id = $2 AND ancestor_id = $3',
      params: [ws, ids.childPage, ids.parentPage],
    },
    byId('blocks', ids.block),
    byId('databases', ids.database),
    byId('data_sources', ids.dataSource),
    byId('properties', ids.textProperty),
    byId('rows', ids.row1),
    byId('relations', ids.relation),
    byId('views', ids.view),
    byId('grants', ids.userGrant),
    {
      table: 'doc_updates',
      where: 'workspace_id = $1 AND page_id = $2 AND seq = $3',
      params: [ws, ids.childPage, firstUpdateSeq],
    },
    {
      table: 'page_snapshots',
      where: 'workspace_id = $1 AND page_id = $2',
      params: [ws, ids.childPage],
    },
    {
      table: 'page_favorites',
      where: 'workspace_id = $1 AND page_id = $2',
      params: [ws, ids.childPage],
    },
    {
      table: 'comment_threads',
      where: 'workspace_id = $1 AND page_id = $2',
      params: [ws, ids.childPage],
    },
    { table: 'comments', where: 'workspace_id = $1 AND author_id = $2', params: [ws, userId] },
    {
      table: 'comment_notifications',
      where: 'workspace_id = $1 AND user_id = $2',
      params: [ws, userId],
    },
    {
      table: 'files',
      where: 'workspace_id = $1 AND page_id = $2',
      params: [ws, ids.childPage],
    },
    { table: 'file_deletions', where: 'workspace_id = $1', params: [ws] },
    {
      table: 'page_versions',
      where: 'workspace_id = $1 AND id = $2',
      params: [ws, ids.pageVersion],
    },
  ];
}

async function seedWorkspaceDomainRows(
  pool: Pool,
  ws: string,
  userId: string,
  ids: WorkspaceIds,
): Promise<string> {
  return withWorkspaceTransaction(pool, ws, async (client) => {
    await client.query('INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)', [
      ws,
      userId,
    ]);
    await client.query('INSERT INTO groups (workspace_id, id, name) VALUES ($1, $2, $3)', [
      ws,
      ids.group,
      'editors',
    ]);
    await client.query(
      'INSERT INTO group_members (workspace_id, group_id, user_id) VALUES ($1, $2, $3)',
      [ws, ids.group, userId],
    );
    await client.query('INSERT INTO databases (workspace_id, id, title) VALUES ($1, $2, $3)', [
      ws,
      ids.database,
      'Tasks',
    ]);
    await client.query(
      'INSERT INTO data_sources (workspace_id, id, database_id, title) VALUES ($1, $2, $3, $4)',
      [ws, ids.dataSource, ids.database, 'Tasks source'],
    );
    await client.query(
      "INSERT INTO pages (workspace_id, id, title, kind) VALUES ($1, $2, 'Root', 'page'), ($1, $3, 'Child', 'page'), ($1, $4, 'Row 1', 'database_row'), ($1, $5, 'Row 2', 'database_row')",
      [ws, ids.parentPage, ids.childPage, ids.rowPage1, ids.rowPage2],
    );
    await client.query('UPDATE pages SET parent_id = $2 WHERE workspace_id = $1 AND id = $3', [
      ws,
      ids.parentPage,
      ids.childPage,
    ]);
    await client.query(
      'INSERT INTO page_ancestors (workspace_id, page_id, ancestor_id, depth) VALUES ($1, $2, $3, 1)',
      [ws, ids.childPage, ids.parentPage],
    );
    await client.query(
      'INSERT INTO blocks (workspace_id, id, page_id, type) VALUES ($1, $2, $3, $4)',
      [ws, ids.block, ids.childPage, 'paragraph'],
    );
    await client.query(
      'INSERT INTO properties (workspace_id, id, data_source_id, name, type) VALUES ($1, $2, $3, $4, $5), ($1, $6, $3, $7, $8)',
      [
        ws,
        ids.textProperty,
        ids.dataSource,
        'title_text',
        'text',
        ids.relProperty,
        'link_rel',
        'relation',
      ],
    );
    await client.query(
      'INSERT INTO rows (workspace_id, id, data_source_id, page_id) VALUES ($1, $2, $3, $4), ($1, $5, $3, $6)',
      [ws, ids.row1, ids.dataSource, ids.rowPage1, ids.row2, ids.rowPage2],
    );
    await client.query(
      'INSERT INTO relations (workspace_id, id, property_id, source_row_id, target_row_id) VALUES ($1, $2, $3, $4, $5)',
      [ws, ids.relation, ids.relProperty, ids.row1, ids.row2],
    );
    await client.query(
      'INSERT INTO views (workspace_id, id, data_source_id, name) VALUES ($1, $2, $3, $4)',
      [ws, ids.view, ids.dataSource, 'Default view'],
    );
    await client.query(
      'INSERT INTO grants (workspace_id, id, page_id, user_id, level) VALUES ($1, $2, $3, $4, $5)',
      [ws, ids.userGrant, ids.childPage, userId, 'none'],
    );
    await client.query(
      'INSERT INTO grants (workspace_id, id, database_id, group_id, level) VALUES ($1, $2, $3, $4, $5)',
      [ws, ids.groupGrant, ids.database, ids.group, 'edit'],
    );
    await client.query(
      'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3)',
      [ws, ids.childPage, Buffer.from([0x01, 0x02])],
    );
    await client.query(
      'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3)',
      [ws, ids.childPage, Buffer.from([0x03, 0x04])],
    );
    await client.query(
      'INSERT INTO page_snapshots (workspace_id, page_id, object_key, version, sha256) VALUES ($1, $2, $3, $4, $5)',
      [
        ws,
        ids.childPage,
        'snapshots/' + ws + '/' + ids.childPage + '/1',
        1,
        '0123456789abcdef'.repeat(4),
      ],
    );
    await client.query(
      'INSERT INTO page_favorites (workspace_id, user_id, page_id, position) VALUES ($1, $2, $3, 0)',
      [ws, userId, ids.childPage],
    );
    await client.query(
      'INSERT INTO comment_threads (workspace_id, page_id, position) VALUES ($1, $2, 1)',
      [ws, ids.childPage],
    );
    await client.query(
      "INSERT INTO comments (workspace_id, thread_id, position, author_id, body) SELECT $1, id, 1, $2, '[]'::jsonb FROM comment_threads",
      [ws, userId],
    );
    await client.query(
      "INSERT INTO comment_notifications (workspace_id, user_id, comment_id, kind) SELECT $1, $2, id, 'reply' FROM comments",
      [ws, userId],
    );
    const insertFile =
      'INSERT INTO files (workspace_id, id, page_id, uploaded_by, name) VALUES ($1, $2, $3, $4, $5)';
    const deletedFile = randomUUID();
    for (const fileId of [randomUUID(), deletedFile])
      await client.query(insertFile, [ws, fileId, ids.childPage, userId, 'a.txt']);
    await client.query('DELETE FROM files WHERE workspace_id = $1 AND id = $2', [ws, deletedFile]);
    await client.query(
      'INSERT INTO page_versions (workspace_id, page_id, id, version, snapshot, sha256, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [ws, ids.childPage, ids.pageVersion, 1, Buffer.from([0x05, 0x06]), 'ab'.repeat(32), userId],
    );
    const seqResult = await client.query<{ seq: string | null }>(
      'SELECT min(seq)::text AS seq FROM doc_updates WHERE workspace_id = $1 AND page_id = $2',
      [ws, ids.childPage],
    );
    const seqValue = seqResult.rows[0]?.seq;
    assert.ok(seqValue, 'seeded doc_updates seq must be present');
    return seqValue;
  });
}

async function assertContextIsolation(
  pool: Pool,
  ownWs: string,
  ownUser: string,
  otherWs: string,
  otherIds: WorkspaceIds,
  otherUser: string,
  otherFirstUpdateSeq: string,
): Promise<void> {
  await withWorkspaceTransaction(pool, ownWs, async (client) => {
    for (const table of TENANT_TABLES) {
      const total = await countRows(client, `SELECT count(*)::int AS count FROM ${table}`);
      assert.equal(total, EXPECTED_COUNTS[table], `visible count on ${table}`);
      const foreignCount = await countRows(
        client,
        `SELECT count(*)::int AS count FROM ${table} WHERE workspace_id = $1`,
        [otherWs],
      );
      assert.equal(foreignCount, 0, `foreign workspace_id filter on ${table}`);
    }
    for (const lookup of pkLookup(otherIds, otherWs, otherUser, otherFirstUpdateSeq)) {
      const leaked = await countRows(
        client,
        `SELECT count(*)::int AS count FROM ${lookup.table} WHERE ${lookup.where}`,
        lookup.params,
      );
      assert.equal(leaked, 0, `PK lookup leak into ${lookup.table}`);
    }

    const wsRows = await client.query<{ id: string }>('SELECT id FROM workspaces');
    assert.deepEqual(
      wsRows.rows.map((row) => row.id),
      [ownWs],
    );
    assert.equal(
      await countRows(client, 'SELECT count(*)::int AS count FROM workspaces WHERE id = $1', [
        otherWs,
      ]),
      0,
    );

    const userRows = await client.query<{ id: string }>('SELECT id FROM users');
    assert.deepEqual(
      userRows.rows.map((row) => row.id),
      [ownUser],
    );
    assert.equal(
      await countRows(client, 'SELECT count(*)::int AS count FROM users WHERE id = $1', [
        otherUser,
      ]),
      0,
    );
  });
}

const adminBaseUrl = requireEnv('DATABASE_ADMIN_URL');
const appBaseUrl = requireEnv('DATABASE_URL');

const poolErrors: Error[] = [];
function recordPoolError(error: Error): void {
  poolErrors.push(error);
}

const maintenancePool = new Pool({ connectionString: adminBaseUrl, max: 1 });
maintenancePool.on('error', recordPoolError);
const testDb = `notnote_it_${randomBytes(6).toString('hex')}`;
assert.match(testDb, /^notnote_it_[0-9a-f]{12}$/);

const adminTestUrl = withDatabaseName(adminBaseUrl, testDb);
const appTestUrl = withDatabaseName(appBaseUrl, testDb);

const openPools: Pool[] = [];
function trackPool(config: { connectionString: string; max: number }): Pool {
  const pool = new Pool(config);
  pool.on('error', recordPoolError);
  openPools.push(pool);
  return pool;
}
async function closeTrackedPool(pool: Pool): Promise<void> {
  const index = openPools.indexOf(pool);
  if (index >= 0) openPools.splice(index, 1);
  await pool.end();
}

async function waitForZeroBackends(pool: Pool, databaseName: string): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt++) {
    const result = await pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = $1',
      [databaseName],
    );
    if ((result.rows[0]?.count ?? -1) === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Backends still connected to temporary database ${databaseName}`);
}

async function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

test('schema v0 Postgres migration lifecycle and workspace RLS integration', async (t) => {
  let createdDb = false;
  try {
    await t.test(
      'preflights: notnote_app exists, admin can create DB, pristine DB created',
      async () => {
        const roles = await maintenancePool.query<{ rolname: string }>(
          "SELECT rolname FROM pg_roles WHERE rolname = 'notnote_app'",
        );
        assert.equal(roles.rows.length, 1, 'notnote_app role must exist; run pnpm infra:up');
        const adminRole = await maintenancePool.query<{
          rolsuper: boolean;
          rolcreatedb: boolean;
          role_name: string;
        }>(
          'SELECT rolsuper, rolcreatedb, current_user AS role_name FROM pg_roles WHERE rolname = current_user',
        );
        const row = adminRole.rows[0];
        assert.ok(row, 'admin role row missing');
        assert.ok(row.rolsuper || row.rolcreatedb, 'admin role needs CREATEDB or SUPERUSER');
        assert.notEqual(row.role_name, 'notnote_app');

        await maintenancePool.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
        createdDb = true;
      },
    );

    const adminPoolA = trackPool({ connectionString: adminTestUrl, max: 1 });
    const adminPoolB = trackPool({ connectionString: adminTestUrl, max: 1 });
    const appPool = trackPool({ connectionString: appTestUrl, max: 4 });

    await t.test('runtime DATABASE_URL role is non-superuser and NOBYPASSRLS', async () => {
      const role = await appPool.query<{
        role_name: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
      }>(
        'SELECT current_user AS role_name, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
      );
      assert.equal(role.rows[0]?.role_name, 'notnote_app');
      assert.equal(role.rows[0]?.rolsuper, false);
      assert.equal(role.rows[0]?.rolbypassrls, false);
    });

    await t.test(
      'migration lifecycle: clean down, concurrent up, idempotent up, full down, up again',
      async () => {
        assert.deepEqual(await publicTableNames(adminPoolA), []);
        assert.deepEqual(await rollbackMigrations(adminPoolA), []);
        assert.deepEqual(await publicTableNames(adminPoolA), []);

        await adminPoolA.query('CREATE TABLE workspaces (id integer)');
        await assert.rejects(
          applyMigrations(adminPoolA),
          (error: unknown) =>
            error instanceof Error && 'code' in error && error.code === 'migration_failed',
        );
        assert.equal(
          await countRows(adminPoolA, 'SELECT count(*)::int AS count FROM schema_migrations'),
          0,
        );
        await adminPoolA.query('DROP TABLE workspaces');
        assert.deepEqual(await publicTableNames(adminPoolA), ['schema_migrations']);

        const concurrentResults = await Promise.all([
          applyMigrations(adminPoolA),
          applyMigrations(adminPoolB),
        ]);
        const sortedResults = concurrentResults
          .map((r) => [...r])
          .sort((a, b) => a.length - b.length);
        assert.deepEqual(sortedResults, [
          [],
          ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010'],
        ]);
        assert.deepEqual(await publicTableNames(adminPoolA), ALL_TABLES);
        assert.equal(
          await countRows(adminPoolA, 'SELECT count(*)::int AS count FROM schema_migrations'),
          10,
        );

        await closeTrackedPool(adminPoolB);

        assert.deepEqual(await applyMigrations(adminPoolA), []);
        assert.equal(
          await countRows(adminPoolA, 'SELECT count(*)::int AS count FROM schema_migrations'),
          10,
        );
        assert.deepEqual(await runMigrations(adminPoolA, 'up'), []);

        assert.deepEqual(await runMigrations(adminPoolA, 'down'), [
          '0010',
          '0009',
          '0008',
          '0007',
          '0006',
          '0005',
          '0004',
          '0003',
          '0002',
          '0001',
        ]);
        assert.deepEqual(await publicTableNames(adminPoolA), []);
        const reg = await adminPoolA.query<{ reg: string | null }>(
          "SELECT to_regclass('public.schema_migrations') AS reg",
        );
        assert.equal(reg.rows[0]?.reg, null);
        assert.equal(
          await countRows(
            adminPoolA,
            "SELECT count(*)::int AS count FROM pg_indexes WHERE schemaname = 'public'",
          ),
          0,
        );
        assert.equal(
          await countRows(
            adminPoolA,
            "SELECT count(*)::int AS count FROM pg_sequences WHERE schemaname = 'public'",
          ),
          0,
        );

        assert.deepEqual(await applyMigrations(adminPoolA), [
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
        assert.deepEqual(await publicTableNames(adminPoolA), ALL_TABLES);
        assert.deepEqual(await applyMigrations(adminPoolA), []);
        const ledger = await adminPoolA.query<{ version: string }>(
          'SELECT version FROM schema_migrations ORDER BY version',
        );
        assert.deepEqual(
          ledger.rows.map((r) => r.version),
          ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010'],
        );
        assert.deepEqual(
          ledger.rows.map((r) => r.version),
          ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010'],
        );
      },
    );

    await t.test('table ownership and privileges prevent RLS bypass on runtime pool', async () => {
      const adminCurrent = await adminPoolA.query<{ role_name: string }>(
        'SELECT current_user AS role_name',
      );
      const adminUser = adminCurrent.rows[0]?.role_name ?? '';
      assert.notEqual(adminUser, 'notnote_app');

      const tables = await appPool.query<{ tablename: string; tableowner: string }>(
        "SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'public'",
      );
      for (const row of tables.rows) {
        if (row.tablename === 'schema_migrations') continue;
        assert.equal(row.tableowner, adminUser, `${row.tablename} owned by migration admin`);
        assert.notEqual(
          row.tableowner,
          'notnote_app',
          `${row.tablename} not owned by runtime role`,
        );
      }
      for (const table of ['workspaces', ...TENANT_TABLES, 'users']) {
        const granted = await appPool.query<{ ok: boolean }>(
          "SELECT has_table_privilege(current_user, $1::text, 'SELECT') AS ok",
          [`public.${table}`],
        );
        assert.equal(granted.rows[0]?.ok, true, `SELECT privilege on ${table}`);
      }
      const ledgerGranted = await appPool.query<{ ok: boolean }>(
        "SELECT has_table_privilege(current_user, 'public.schema_migrations', 'SELECT') AS ok",
      );
      assert.equal(ledgerGranted.rows[0]?.ok, false, 'no ledger SELECT privilege');
      const sequenceCount = await countRows(
        adminPoolA,
        "SELECT count(*)::int AS count FROM pg_sequences WHERE schemaname = 'public'",
      );
      assert.equal(sequenceCount, 0, 'per-page trigger allocation needs no global sequence');
    });

    await t.test('0002-only down leaves 0001 intact and 0002 up reapplies cleanly', async () => {
      const migrations = await loadMigrations();
      const m2 = migrations.find((m) => m.version === '0002');
      assert.ok(m2, '0002 migration pair must load');

      await adminPoolA.query('BEGIN');
      try {
        await adminPoolA.query("DELETE FROM schema_migrations WHERE version = '0002'");
        await adminPoolA.query(m2.downSql);
        await adminPoolA.query('COMMIT');
      } catch (error) {
        await adminPoolA.query('ROLLBACK');
        throw error;
      }

      assert.deepEqual(
        await publicTableNames(adminPoolA),
        [
          ...V0_ALL_TABLES,
          'page_favorites',
          'comment_threads',
          'comments',
          'comment_notifications',
          'files',
          'file_deletions',
          'group_members',
          'api_tokens',
          'page_versions',
        ].sort(),
      );
      const ledger = await adminPoolA.query<{ version: string }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      );
      assert.deepEqual(
        ledger.rows.map((r) => r.version),
        ['0001', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010'],
      );
      assert.equal(
        await countRows(
          adminPoolA,
          "SELECT count(*)::int AS count FROM pg_sequences WHERE schemaname = 'public'",
        ),
        0,
      );
      const fnsAfterDown = await adminPoolA.query<{
        alloc: boolean;
        guard: boolean;
        singleRow: boolean;
      }>(
        "SELECT to_regprocedure('public.assign_doc_update_seq()') IS NOT NULL AS alloc, to_regprocedure('public.prevent_doc_update_seq_update()') IS NOT NULL AS guard, to_regprocedure('public.reject_multi_row_doc_update()') IS NOT NULL AS \"singleRow\"",
      );
      assert.equal(fnsAfterDown.rows[0]?.alloc, false, '0002 down drops seq allocation function');
      assert.equal(fnsAfterDown.rows[0]?.guard, false, '0002 down drops seq update guard function');
      assert.equal(
        fnsAfterDown.rows[0]?.singleRow,
        false,
        '0002 down drops multi-row insert guard function',
      );

      assert.deepEqual(await applyMigrations(adminPoolA), ['0002']);
      assert.deepEqual(await publicTableNames(adminPoolA), ALL_TABLES);
      assert.equal(
        await countRows(adminPoolA, 'SELECT count(*)::int AS count FROM schema_migrations'),
        10,
      );
      const fnsAfterUp = await adminPoolA.query<{
        alloc: boolean;
        guard: boolean;
        singleRow: boolean;
      }>(
        "SELECT to_regprocedure('public.assign_doc_update_seq()') IS NOT NULL AS alloc, to_regprocedure('public.prevent_doc_update_seq_update()') IS NOT NULL AS guard, to_regprocedure('public.reject_multi_row_doc_update()') IS NOT NULL AS \"singleRow\"",
      );
      assert.equal(fnsAfterUp.rows[0]?.alloc, true, '0002 up recreates seq allocation function');
      assert.equal(fnsAfterUp.rows[0]?.guard, true, '0002 up recreates seq update guard function');
      assert.equal(
        fnsAfterUp.rows[0]?.singleRow,
        true,
        '0002 up recreates multi-row insert guard function',
      );
      const docPrivileges = await adminPoolA.query<{
        can_select: boolean;
        can_insert_table: boolean;
        can_update: boolean;
        can_delete: boolean;
        any_col_insert: boolean;
      }>(
        "SELECT has_table_privilege('notnote_app', 'public.doc_updates', 'SELECT') AS can_select, has_table_privilege('notnote_app', 'public.doc_updates', 'INSERT') AS can_insert_table, has_table_privilege('notnote_app', 'public.doc_updates', 'UPDATE') AS can_update, has_table_privilege('notnote_app', 'public.doc_updates', 'DELETE') AS can_delete, has_any_column_privilege('notnote_app', 'public.doc_updates', 'INSERT') AS any_col_insert",
      );
      assert.deepEqual(docPrivileges.rows[0], {
        can_select: true,
        can_insert_table: false,
        can_update: false,
        can_delete: false,
        any_col_insert: true,
      });
      const docColumnPrivileges = await adminPoolA.query<{
        ins_ws: boolean;
        ins_page: boolean;
        ins_upd: boolean;
        ins_created: boolean;
        ins_seq: boolean;
        sel_seq: boolean;
      }>(
        "SELECT has_column_privilege('notnote_app', 'public.doc_updates', 'workspace_id', 'INSERT') AS ins_ws, has_column_privilege('notnote_app', 'public.doc_updates', 'page_id', 'INSERT') AS ins_page, has_column_privilege('notnote_app', 'public.doc_updates', 'update', 'INSERT') AS ins_upd, has_column_privilege('notnote_app', 'public.doc_updates', 'created_at', 'INSERT') AS ins_created, has_column_privilege('notnote_app', 'public.doc_updates', 'seq', 'INSERT') AS ins_seq, has_column_privilege('notnote_app', 'public.doc_updates', 'seq', 'SELECT') AS sel_seq",
      );
      assert.deepEqual(docColumnPrivileges.rows[0], {
        ins_ws: true,
        ins_page: true,
        ins_upd: true,
        ins_created: true,
        ins_seq: false,
        sel_seq: true,
      });
      const insertColumns = await adminPoolA.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.column_privileges WHERE table_schema = 'public' AND table_name = 'doc_updates' AND grantee = 'notnote_app' AND privilege_type = 'INSERT'",
      );
      assert.deepEqual(insertColumns.rows.map((r) => r.column_name).sort(), [
        'created_at',
        'page_id',
        'update',
        'workspace_id',
      ]);
      const tableGrants = await adminPoolA.query<{ privilege_type: string }>(
        "SELECT privilege_type FROM information_schema.role_table_grants WHERE table_schema = 'public' AND table_name = 'doc_updates' AND grantee = 'notnote_app'",
      );
      assert.deepEqual(tableGrants.rows.map((r) => r.privilege_type).sort(), ['SELECT']);
      const snapPrivileges = await adminPoolA.query<{
        can_insert: boolean;
        can_update: boolean;
        can_delete: boolean;
      }>(
        "SELECT has_table_privilege('notnote_app', 'public.page_snapshots', 'INSERT') AS can_insert, has_table_privilege('notnote_app', 'public.page_snapshots', 'UPDATE') AS can_update, has_table_privilege('notnote_app', 'public.page_snapshots', 'DELETE') AS can_delete",
      );
      assert.deepEqual(snapPrivileges.rows[0], {
        can_insert: true,
        can_update: true,
        can_delete: true,
      });
      const ledgerPrivilege = await adminPoolA.query<{ ok: boolean }>(
        "SELECT has_table_privilege('notnote_app', 'public.schema_migrations', 'SELECT') AS ok",
      );
      assert.equal(ledgerPrivilege.rows[0]?.ok, false);
    });

    await t.test('0003 keeps existing pages without a rewrite and limits notnote_app', async () => {
      const m3 = (await loadMigrations()).find((m) => m.version === '0003');
      assert.ok(m3, '0003 migration pair must load');
      const [ws, otherWs, user, page, child] = [0, 1, 2, 3, 4].map(() => randomUUID());
      assert.ok(ws && otherWs && user && page && child);
      const insertPage =
        'INSERT INTO pages (workspace_id, id, title, parent_id) VALUES ($1, $2, $3, $4)';
      const node = async () =>
        (await adminPoolA.query("SELECT pg_relation_filenode('pages') AS node")).rows[0]?.node;
      for (const id of [ws, otherWs])
        await adminPoolA.query('INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3)', [
          id,
          'Upgrade',
          id,
        ]);
      await adminPoolA.query(
        'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1::uuid, $1::text, $1::text)',
        [user],
      );
      await adminPoolA.query('INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)', [
        ws,
        user,
      ]);

      await adminPoolA.query(m3.downSql);
      await adminPoolA.query("DELETE FROM schema_migrations WHERE version = '0003'");
      assert.ok(!(await publicTableNames(adminPoolA)).includes('page_favorites'));
      const grantsIndex = async () =>
        (
          await adminPoolA.query(
            "SELECT indexdef FROM pg_indexes WHERE indexname = 'grants_page_idx'",
          )
        ).rows;
      assert.deepEqual(await grantsIndex(), []);
      await adminPoolA.query(insertPage, [ws, page, 'Old', null]);
      await adminPoolA.query(insertPage, [ws, child, 'Old child', page]);
      const before = await node();
      assert.deepEqual(await applyMigrations(adminPoolA), ['0003']);
      assert.equal(await node(), before, 'the table is not rewritten');
      assert.deepEqual(await grantsIndex(), [
        {
          indexdef:
            'CREATE INDEX grants_page_idx ON public.grants USING btree (workspace_id, page_id) WHERE (page_id IS NOT NULL)',
        },
      ]);
      const kept = await adminPoolA.query(
        'SELECT title, icon, cover, trash_root_id, trashed_at, trashed_by FROM pages WHERE workspace_id = $1 ORDER BY title',
        [ws],
      );
      const empty = {
        icon: null,
        cover: null,
        trash_root_id: null,
        trashed_at: null,
        trashed_by: null,
      };
      assert.deepEqual(kept.rows, [
        { title: 'Old', ...empty },
        { title: 'Old child', ...empty },
      ]);

      const refused = async (code: string, sql: string, params: readonly unknown[]) =>
        assert.rejects(
          withWorkspaceTransaction(appPool, ws, (client) => client.query(sql, [...params])),
          (error: unknown) => isPgErrorCode(error, code),
          sql,
        );
      const set = (change: string) =>
        `UPDATE pages SET ${change} WHERE workspace_id = $1 AND id = $2`;
      await refused('23514', set('icon = $3'), [ws, page, 'x'.repeat(33)]);
      await refused('23514', set('cover = $3'), [ws, page, 'x'.repeat(2001)]);
      // An entry needs a time, and only an entry has one.
      await refused('23514', set('trash_root_id = id'), [ws, page]);
      await refused('23514', set('trashed_at = now()'), [ws, page]);
      await refused('23514', set('trash_root_id = $3, trashed_at = now()'), [ws, child, page]);
      await refused('23514', set('trashed_by = $3'), [ws, page, user]);
      await refused('23503', set('trash_root_id = $3'), [ws, child, randomUUID()]);

      const add =
        'INSERT INTO page_favorites (workspace_id, user_id, page_id, position) VALUES ($1, $2, $3, $4)';
      await refused('23514', add, [ws, user, page, -1]);
      await refused('42501', add, [otherWs, user, page, 0]);
      await refused('23503', add, [ws, randomUUID(), page, 0]);
      await withWorkspaceTransaction(appPool, ws, (client) =>
        client.query(add, [ws, user, page, 0]),
      );
      await refused('42501', 'UPDATE page_favorites SET page_id = $1', [child]);
      await refused('42501', 'TRUNCATE page_favorites', []);
      await refused(
        '42501',
        'INSERT INTO page_favorites (workspace_id, user_id, page_id, position, created_at) VALUES ($1, $2, $3, 1, now())',
        [ws, user, child],
      );
      const security = await adminPoolA.query(
        "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.page_favorites'::regclass",
      );
      assert.deepEqual(security.rows, [{ relrowsecurity: true, relforcerowsecurity: true }]);

      // The favorite goes with the membership, and with the page.
      await adminPoolA.query('DELETE FROM memberships WHERE workspace_id = $1', [ws]);
      assert.equal(
        await countRows(adminPoolA, 'SELECT count(*)::int AS count FROM page_favorites'),
        0,
      );
      await adminPoolA.query('DELETE FROM pages WHERE workspace_id = $1', [ws]);
      await adminPoolA.query('DELETE FROM workspaces WHERE id = ANY($1::uuid[])', [[ws, otherWs]]);
      await adminPoolA.query('DELETE FROM users WHERE id = $1', [user]);
    });

    await t.test(
      '0003 gives up when a long transaction holds pages, in both directions',
      async () => {
        const m3 = (await loadMigrations()).find((m) => m.version === '0003');
        assert.ok(m3, '0003 migration pair must load');
        const reader = await appPool.connect();
        const refusedByLock = async (run: () => Promise<unknown>) => {
          await reader.query('BEGIN');
          try {
            await reader.query('SELECT count(*) FROM pages');
            await assert.rejects(
              withDeadline(run(), 15_000, 'the lock timeout'),
              (error: unknown) => error instanceof Error && isPgErrorCode(error.cause, '55P03'),
            );
          } finally {
            await reader.query('ROLLBACK');
          }
        };
        const versions = async () =>
          (
            await adminPoolA.query('SELECT version FROM schema_migrations ORDER BY version')
          ).rows.map((row) => row.version);
        try {
          await refusedByLock(() => rollbackMigrations(adminPoolA));
          assert.deepEqual(await versions(), [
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
          assert.deepEqual(await publicTableNames(adminPoolA), ALL_TABLES);
          assert.deepEqual(await applyMigrations(adminPoolA), []);
          assert.deepEqual(await publicTableNames(adminPoolA), ALL_TABLES);

          await adminPoolA.query(m3.downSql);
          await adminPoolA.query("DELETE FROM schema_migrations WHERE version = '0003'");
          await refusedByLock(() => applyMigrations(adminPoolA));
          assert.deepEqual(await versions(), [
            '0001',
            '0002',
            '0004',
            '0005',
            '0006',
            '0007',
            '0008',
            '0009',
            '0010',
          ]);
          assert.deepEqual(await applyMigrations(adminPoolA), ['0003'], 'a second try works');
          // The pool has one connection, so this is the session of the migration.
          const { rows } = await adminPoolA.query('SHOW lock_timeout');
          assert.deepEqual(rows, [{ lock_timeout: '0' }], 'the limit ends with the transaction');
        } finally {
          reader.release();
        }
      },
    );

    await t.test('0004 keeps comments sound, private and small for notnote_app', async () => {
      const m4 = (await loadMigrations()).find((m) => m.version === '0004');
      assert.ok(m4, '0004 migration pair must load');
      for (const sql of [m4.upSql, m4.downSql])
        assert.ok(sql.includes("SET LOCAL lock_timeout = '5s';"));
      const [ws, otherWs, member, former, stranger, page] = Array.from({ length: 6 }, () =>
        randomUUID(),
      );
      assert.ok(ws && otherWs && member && former && stranger && page);
      for (const id of [ws, otherWs])
        await adminPoolA.query("INSERT INTO workspaces (id, name, slug) VALUES ($1, 'W', $2)", [
          id,
          id,
        ]);
      for (const id of [member, former, stranger])
        await adminPoolA.query(
          "INSERT INTO users (id, oidc_subject, display_name, email) VALUES ($1::uuid, $1::text, 'Name ' || $1::text, 'private@example.com')",
          [id],
        );
      for (const id of [member, former])
        await adminPoolA.query('INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)', [
          ws,
          id,
        ]);
      await adminPoolA.query('INSERT INTO pages (workspace_id, id) VALUES ($1, $2)', [ws, page]);

      const run = <T extends object>(sql: string, params: readonly unknown[] = [], at = ws) =>
        withWorkspaceTransaction(appPool, at, async (client) => {
          return (await client.query<T>(sql, [...params])).rows;
        });
      const refused = async (code: string, sql: string, params: readonly unknown[] = [], at = ws) =>
        assert.rejects(
          run(sql, params, at),
          (error: unknown) => isPgErrorCode(error, code),
          `${code}: ${sql}`,
        );
      const addThread =
        'INSERT INTO comment_threads (workspace_id, page_id, position, anchor_id, anchor_quote) VALUES ($1, $2, $3, $4, $5) RETURNING id';
      const addComment =
        'INSERT INTO comments (workspace_id, thread_id, position, author_id, body) VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING id';
      const notify =
        'INSERT INTO comment_notifications (workspace_id, user_id, comment_id, kind) VALUES ($1, $2, $3, $4)';
      const quote = '😀'.repeat(250);
      const [thread] = await run<{ id: string }>(addThread, [ws, page, 1, 'mark', quote]);
      assert.ok(thread);
      const [comment] = await run<{ id: string }>(addComment, [ws, thread.id, 1, former, '[]']);
      const [answer] = await run<{ id: string }>(addComment, [ws, thread.id, 2, member, '[]']);
      assert.ok(comment && answer);
      await run(notify, [ws, member, comment.id, 'mention']);

      await refused('23505', addThread, [ws, page, 1, null, null]);
      for (const [position, id, text] of [
        [0, null, null],
        [2, 'mark', null],
        [2, null, 'quote'],
        [2, '', 'quote'],
        [2, 'a b', 'quote'],
        [2, 'x'.repeat(65), 'quote'],
        [2, 'mark', ''],
        [2, 'mark', 'x'.repeat(501)],
      ])
        await refused('23514', addThread, [ws, page, position, id, text]);
      await refused('23505', addComment, [ws, thread.id, 2, member, '[]']);
      await refused('23514', addComment, [ws, thread.id, 3, member, '{}']);
      await refused('23505', notify, [ws, member, comment.id, 'reply']);
      await refused('23514', notify, [ws, former, comment.id, 'like']);
      await refused('23514', 'UPDATE comment_threads SET resolved_by = $1', [member]);
      // An empty place has neither text nor author, and only a first comment leaves one.
      const empty =
        "UPDATE comments SET deleted_at = now(), body = '[]'::jsonb, author_id = NULL WHERE id = $1";
      await refused('23514', empty, [answer.id]);
      await refused('23514', 'UPDATE comments SET deleted_at = now() WHERE id = $1', [comment.id]);

      // Another workspace sees nothing and can refer to nothing.
      const tables = ['comment_threads', 'comments', 'comment_notifications'];
      for (const table of tables)
        assert.deepEqual(await run(`SELECT * FROM ${table}`, [], otherWs), [], table);
      await refused('42501', addThread, [ws, page, 2, null, null], otherWs);
      await refused('23503', addThread, [otherWs, page, 1, null, null], otherWs);
      await refused('23503', addComment, [otherWs, thread.id, 3, member, '[]'], otherWs);
      await refused('23503', notify, [otherWs, member, answer.id, 'reply'], otherWs);

      const security = await adminPoolA.query(
        'SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced FROM pg_class WHERE relname = ANY($1::text[])',
        [tables],
      );
      assert.deepEqual(
        security.rows,
        tables.map(() => ({ enabled: true, forced: true })),
      );
      const columns = await adminPoolA.query<{ allowed: string }>(
        "SELECT table_name || ' ' || privilege_type || ' ' || string_agg(column_name, ',' ORDER BY column_name) AS allowed FROM information_schema.column_privileges WHERE grantee = 'notnote_app' AND table_name = ANY($1::text[]) AND privilege_type <> 'SELECT' GROUP BY table_name, privilege_type",
        [tables],
      );
      assert.deepEqual(columns.rows.map(({ allowed }) => allowed).sort(), [
        'comment_notifications INSERT comment_id,kind,user_id,workspace_id',
        'comment_notifications UPDATE read_at',
        'comment_threads INSERT anchor_id,anchor_quote,page_id,position,workspace_id',
        'comment_threads UPDATE resolved_at,resolved_by',
        'comments INSERT author_id,body,position,thread_id,workspace_id',
        'comments UPDATE author_id,body,deleted_at,edited_at',
      ]);
      for (const table of tables) await refused('42501', `TRUNCATE ${table}`);
      const foreignKeys = await adminPoolA.query<{ name: string; indexed: boolean }>(
        "SELECT c.conname AS name, EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND (string_to_array(i.indkey::text, ' ')::int2[])[1:cardinality(c.conkey)] @> c.conkey) AS indexed FROM pg_constraint c WHERE c.contype = 'f' AND c.conrelid::regclass::text = ANY($1::text[])",
        [tables],
      );
      assert.equal(foreignKeys.rows.length, 9);
      assert.deepEqual(
        foreignKeys.rows.filter(({ indexed }) => !indexed),
        [],
      );

      // Names: of members and of people who left something here, and nothing else about them.
      await adminPoolA.query('DELETE FROM memberships WHERE workspace_id = $1 AND user_id = $2', [
        ws,
        former,
      ]);
      const names = 'SELECT * FROM comment_user_names($1::uuid[]) ORDER BY user_id';
      const everybody = [member, former, stranger];
      assert.deepEqual(
        await run(names, [everybody]),
        [member, former].sort().map((id) => ({ user_id: id, display_name: `Name ${id}` })),
      );
      assert.deepEqual(await run('SELECT id FROM users'), [{ id: member }], 'the policy stays');
      assert.deepEqual(await run(names, [everybody], otherWs), []);
      assert.deepEqual((await appPool.query(names, [everybody])).rows, [], 'without a workspace');
      const access = await adminPoolA.query(
        "SELECT has_function_privilege('notnote_app', p.oid, 'EXECUTE') AS app, EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS everybody, p.proconfig FROM pg_proc p WHERE p.proname = 'comment_user_names'",
      );
      assert.deepEqual(access.rows, [
        { app: true, everybody: false, proconfig: ['search_path=pg_catalog, public, pg_temp'] },
      ]);

      // A comment outlives its author, and everything goes with the page.
      await run(empty, [comment.id]);
      await adminPoolA.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [everybody]);
      assert.deepEqual(await run('SELECT author_id FROM comments'), [
        { author_id: null },
        { author_id: null },
      ]);
      assert.deepEqual(await run('SELECT id FROM comment_notifications'), []);
      await run('DELETE FROM pages WHERE id = $1', [page]);
      for (const table of tables)
        assert.equal(
          await countRows(adminPoolA, `SELECT count(*)::int AS count FROM ${table}`),
          0,
          table,
        );

      await adminPoolA.query(m4.downSql);
      await adminPoolA.query("DELETE FROM schema_migrations WHERE version = '0004'");
      assert.deepEqual(
        await publicTableNames(adminPoolA),
        ALL_TABLES.filter((table) => !tables.includes(table)),
      );
      const left = await adminPoolA.query(
        "SELECT to_regprocedure('comment_user_names(uuid[])') AS name",
      );
      assert.deepEqual(left.rows, [{ name: null }]);
      assert.deepEqual(await applyMigrations(adminPoolA), ['0004']);
      await adminPoolA.query('DELETE FROM workspaces WHERE id = ANY($1::uuid[])', [[ws, otherWs]]);
    });

    await t.test(
      '0005 keeps files consistent and gives notnote_app only what it needs',
      async () => {
        const [ws, otherWs, user, page, file] = [0, 1, 2, 3, 4].map(() => randomUUID());
        assert.ok(ws && otherWs && user && page && file);
        for (const id of [ws, otherWs])
          await adminPoolA.query('INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3)', [
            id,
            'Files',
            id,
          ]);
        await adminPoolA.query(
          'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1::uuid, $1::text, $1::text)',
          [user],
        );
        await adminPoolA.query('INSERT INTO pages (workspace_id, id) VALUES ($1, $2)', [ws, page]);
        const run = (sql: string, params: readonly unknown[], at = ws) =>
          withWorkspaceTransaction(appPool, at, (client) => client.query(sql, [...params]));
        const refused = (code: string, sql: string, params: readonly unknown[], at = ws) =>
          assert.rejects(run(sql, params, at), (error: unknown) => isPgErrorCode(error, code), sql);
        const add =
          'INSERT INTO files (workspace_id, id, page_id, uploaded_by, name) VALUES ($1, $2, $3, $4, $5)';
        const finish = (change: string) =>
          `UPDATE files SET state = 'ready', media_type = 'image/png', size = 1, completed_at = now(), ${change} WHERE workspace_id = $1 AND id = $2`;
        const hash = 'a'.repeat(64);

        await refused('23514', add, [ws, file, page, user, '']);
        await refused('23514', add, [ws, file, page, user, 'x'.repeat(256)]);
        await refused('23503', add, [ws, file, randomUUID(), user, 'a']);
        await refused('42501', add, [ws, file, page, user, 'a'], otherWs);
        await run(add, [ws, file, page, user, 'a']);
        await refused('23514', finish("sha256 = 'x'"), [ws, file]);
        await refused('23514', finish('sha256 = NULL'), [ws, file]);
        await refused('23514', 'UPDATE files SET size = -1 WHERE id = $1', [file]);
        await refused('23514', "UPDATE files SET state = 'gone' WHERE id = $1", [file]);
        await refused('42501', 'UPDATE files SET page_id = $1', [randomUUID()]);
        await refused('42501', "UPDATE files SET name = 'b'", []);
        await refused('42501', 'TRUNCATE files', []);
        await refused(
          '42501',
          'INSERT INTO file_deletions (workspace_id, file_id, run_after) VALUES ($1, $2, now())',
          [ws, randomUUID()],
        );
        await refused('42501', 'UPDATE file_deletions SET file_id = $1', [randomUUID()]);
        await run(finish(`sha256 = '${hash}'`), [ws, file]);
        const security = await adminPoolA.query(
          "SELECT relrowsecurity AND relforcerowsecurity AS ok FROM pg_class WHERE oid IN ('public.files'::regclass, 'public.file_deletions'::regclass)",
        );
        assert.deepEqual(security.rows, [{ ok: true }, { ok: true }]);

        // A rolled back deletion queues nothing. A real one queues with the cascade of the page.
        const queue = async () =>
          (
            await adminPoolA.query(
              "SELECT file_id, run_after <= now() AS due, run_after > now() + interval '59 minutes' AS late FROM file_deletions WHERE workspace_id = $1 ORDER BY late",
              [ws],
            )
          ).rows;
        const running = randomUUID();
        await run(add, [ws, running, page, user, 'still running']);
        await assert.rejects(
          withWorkspaceTransaction(appPool, ws, async (client) => {
            await client.query('DELETE FROM pages WHERE workspace_id = $1', [ws]);
            throw new Error('rolled back');
          }),
        );
        assert.deepEqual(await queue(), []);
        await run('DELETE FROM pages WHERE workspace_id = $1', [ws]);
        const queued = [
          { file_id: file, due: true, late: false },
          { file_id: running, due: false, late: true },
        ];
        assert.deepEqual(await queue(), queued);
        await adminPoolA.query('DELETE FROM workspaces WHERE id = ANY($1::uuid[])', [
          [ws, otherWs],
        ]);
        assert.deepEqual(await queue(), queued, 'the queue outlives the workspace');
        await adminPoolA.query('DELETE FROM file_deletions');
        await adminPoolA.query('DELETE FROM users WHERE id = $1', [user]);
      },
    );

    await t.test('0005 and then 0004 go back without the data of the others', async () => {
      const migrations = await loadMigrations();
      const [ws, user, page] = [randomUUID(), randomUUID(), randomUUID()];
      const fill = async () => {
        await adminPoolA.query(
          'INSERT INTO comment_threads (workspace_id, page_id, position) VALUES ($1, $2, 1)',
          [ws, page],
        );
        await adminPoolA.query(
          "INSERT INTO files (workspace_id, page_id, uploaded_by, name) VALUES ($1, $2, $3, 'a')",
          [ws, page, user],
        );
      };
      const count = (table: string) =>
        countRows(adminPoolA, `SELECT count(*)::int AS count FROM ${table}`);
      const goBack = async (version: string) => {
        const migration = migrations.find((each) => each.version === version);
        assert.ok(migration);
        await adminPoolA.query(migration.downSql);
        await adminPoolA.query('DELETE FROM schema_migrations WHERE version = $1', [version]);
      };
      await adminPoolA.query(
        "INSERT INTO workspaces (id, name, slug) VALUES ($1::uuid, 'W', $1::text)",
        [ws],
      );
      await adminPoolA.query(
        'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1::uuid, $1::text, $1::text)',
        [user],
      );
      await adminPoolA.query('INSERT INTO pages (workspace_id, id) VALUES ($1, $2)', [ws, page]);
      await fill();

      const withoutFiles = ALL_TABLES.filter((table) => !/^files?(_|$)/.test(table));
      await goBack('0005');
      assert.deepEqual(await publicTableNames(adminPoolA), withoutFiles);
      assert.equal(await count('comment_threads'), 1);
      await goBack('0004');
      assert.deepEqual(
        await publicTableNames(adminPoolA),
        withoutFiles.filter((table) => !table.startsWith('comment')),
      );
      assert.equal(await count('pages'), 1);
      const left = await adminPoolA.query(
        "SELECT to_regprocedure('queue_file_deletion()') AS files, to_regprocedure('comment_user_names(uuid[])') AS comments",
      );
      assert.deepEqual(left.rows, [{ files: null, comments: null }]);

      assert.deepEqual(await applyMigrations(adminPoolA), ['0004', '0005']);
      await fill();
      await adminPoolA.query('DELETE FROM workspaces WHERE id = $1', [ws]);
      assert.deepEqual([await count('comment_threads'), await count('file_deletions')], [0, 1]);
      await adminPoolA.query('DELETE FROM file_deletions');
      await adminPoolA.query('DELETE FROM users WHERE id = $1', [user]);
    });

    await t.test('0006 adds page search_text and its down drops only that column', async () => {
      const m6 = (await loadMigrations()).find((migration) => migration.version === '0006');
      assert.ok(m6, '0006 migration pair must load');
      const [ws, otherWs, page] = [randomUUID(), randomUUID(), randomUUID()];
      for (const id of [ws, otherWs]) {
        await adminPoolA.query("INSERT INTO workspaces (id, name, slug) VALUES ($1, 'W', $2)", [
          id,
          id,
        ]);
      }
      await adminPoolA.query('INSERT INTO pages (workspace_id, id) VALUES ($1, $2)', [ws, page]);
      assert.equal(
        (
          await adminPoolA.query<{ search_text: string }>(
            'SELECT search_text FROM pages WHERE workspace_id = $1 AND id = $2',
            [ws, page],
          )
        ).rows[0]?.search_text,
        '',
      );

      const run = (sql: string, params: readonly unknown[], at = ws) =>
        withWorkspaceTransaction(appPool, at, async (client) => {
          return (await client.query<{ search_text: string }>(sql, [...params])).rows;
        });
      const update = 'UPDATE pages SET search_text = $3 WHERE workspace_id = $1 AND id = $2';
      await run(update, [ws, page, 'stored search text']);
      assert.deepEqual(
        await run('SELECT search_text FROM pages WHERE workspace_id = $1 AND id = $2', [ws, page]),
        [{ search_text: 'stored search text' }],
      );
      assert.deepEqual(
        await run(
          'SELECT search_text FROM pages WHERE workspace_id = $1 AND id = $2',
          [ws, page],
          otherWs,
        ),
        [],
      );
      const privileges = await appPool.query<{ can_select: boolean; can_update: boolean }>(
        "SELECT has_column_privilege('public.pages', 'search_text', 'SELECT') AS can_select, has_column_privilege('public.pages', 'search_text', 'UPDATE') AS can_update",
      );
      assert.deepEqual(privileges.rows[0], { can_select: true, can_update: true });

      await adminPoolA.query(m6.downSql);
      assert.equal(
        (
          await adminPoolA.query(
            "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'pages' AND column_name = 'search_text'",
          )
        ).rows.length,
        0,
      );
      assert.equal(
        await countRows(adminPoolA, 'SELECT count(*)::int AS count FROM pages WHERE id = $1', [
          page,
        ]),
        1,
        '0006 down keeps pages and their data',
      );
      await adminPoolA.query("DELETE FROM schema_migrations WHERE version = '0006'");
      assert.deepEqual(await applyMigrations(adminPoolA), ['0006']);
      await adminPoolA.query('DELETE FROM workspaces WHERE id = ANY($1::uuid[])', [[ws, otherWs]]);
    });

    await t.test(
      '0007 places databases under pages and its down drops only that column',
      async () => {
        const m7 = (await loadMigrations()).find((migration) => migration.version === '0007');
        assert.ok(m7, '0007 migration pair must load');
        const [ws, page, db] = [randomUUID(), randomUUID(), randomUUID()];
        await adminPoolA.query("INSERT INTO workspaces (id, name, slug) VALUES ($1, 'W', $2)", [
          ws,
          ws,
        ]);
        await adminPoolA.query('INSERT INTO pages (workspace_id, id) VALUES ($1, $2)', [ws, page]);
        await adminPoolA.query(
          'INSERT INTO databases (workspace_id, id, title) VALUES ($1, $2, $3)',
          [ws, db, 'D'],
        );
        const parentOf = async () =>
          (
            await adminPoolA.query<{ parent_page_id: string | null }>(
              'SELECT parent_page_id FROM databases WHERE workspace_id = $1 AND id = $2',
              [ws, db],
            )
          ).rows[0]?.parent_page_id;
        assert.equal(await parentOf(), null);
        const update =
          'UPDATE databases SET parent_page_id = $3 WHERE workspace_id = $1 AND id = $2';
        await withWorkspaceTransaction(appPool, ws, (client) =>
          client.query(update, [ws, db, page]),
        );
        assert.equal(await parentOf(), page);
        const privileges = await appPool.query<{ can_select: boolean; can_update: boolean }>(
          "SELECT has_column_privilege('public.databases', 'parent_page_id', 'SELECT') AS can_select, has_column_privilege('public.databases', 'parent_page_id', 'UPDATE') AS can_update",
        );
        assert.deepEqual(privileges.rows[0], { can_select: true, can_update: true });
        await adminPoolA.query('DELETE FROM pages WHERE workspace_id = $1 AND id = $2', [ws, page]);
        assert.equal(await parentOf(), null, 'deleting the page returns the database to the root');

        await adminPoolA.query(m7.downSql);
        assert.equal(
          (
            await adminPoolA.query(
              "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'databases' AND column_name = 'parent_page_id'",
            )
          ).rows.length,
          0,
        );
        assert.equal(
          await countRows(
            adminPoolA,
            'SELECT count(*)::int AS count FROM databases WHERE id = $1',
            [db],
          ),
          1,
          '0007 down keeps databases and their data',
        );
        await adminPoolA.query("DELETE FROM schema_migrations WHERE version = '0007'");
        assert.deepEqual(await applyMigrations(adminPoolA), ['0007']);
        await adminPoolA.query('DELETE FROM workspaces WHERE id = $1', [ws]);
      },
    );

    await t.test(
      '0008 adds group_members with cascades, RLS and down drops only that table',
      async () => {
        const m8 = (await loadMigrations()).find((migration) => migration.version === '0008');
        assert.ok(m8, '0008 migration pair must load');
        assert.ok(m8.upSql.includes("SET LOCAL lock_timeout = '5s';"));
        assert.ok(m8.downSql.includes('DROP TABLE IF EXISTS group_members;'));
        const [ws, otherWs, user, group, otherGroup, page] = Array.from({ length: 6 }, () =>
          randomUUID(),
        );
        assert.ok(ws && otherWs && user && group && otherGroup && page);
        for (const id of [ws, otherWs])
          await adminPoolA.query("INSERT INTO workspaces (id, name, slug) VALUES ($1, 'W', $2)", [
            id,
            id,
          ]);
        await adminPoolA.query(
          'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1::uuid, $1::text, $1::text)',
          [user],
        );
        await adminPoolA.query('INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)', [
          ws,
          user,
        ]);
        await adminPoolA.query(
          'INSERT INTO groups (workspace_id, id, name) VALUES ($1, $2, $3), ($4, $5, $6)',
          [ws, group, 'Editors', otherWs, otherGroup, 'Other editors'],
        );
        await adminPoolA.query('INSERT INTO pages (workspace_id, id) VALUES ($1, $2)', [ws, page]);

        await withWorkspaceTransaction(appPool, ws, (client) =>
          client.query(
            'INSERT INTO group_members (workspace_id, group_id, user_id) VALUES ($1, $2, $3)',
            [ws, group, user],
          ),
        );
        assert.equal(
          await countRows(
            adminPoolA,
            'SELECT count(*)::int AS count FROM group_members WHERE workspace_id = $1',
            [ws],
          ),
          1,
        );
        await assert.rejects(
          withWorkspaceTransaction(appPool, ws, (client) =>
            client.query(
              'INSERT INTO group_members (workspace_id, group_id, user_id) VALUES ($1, $2, $3)',
              [ws, group, user],
            ),
          ),
          (error: unknown) => isPgErrorCode(error, '23505'),
        );
        await withWorkspaceTransaction(appPool, otherWs, async (client) => {
          assert.equal(
            await countRows(client, 'SELECT count(*)::int AS count FROM group_members'),
            0,
          );
          await assert.rejects(
            client.query(
              'INSERT INTO group_members (workspace_id, group_id, user_id) VALUES ($1, $2, $3)',
              [ws, group, user],
            ),
            (error: unknown) => isPgErrorCode(error, '42501'),
          );
        });
        const security = await adminPoolA.query(
          "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.group_members'::regclass",
        );
        assert.deepEqual(security.rows, [{ relrowsecurity: true, relforcerowsecurity: true }]);
        for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
          const allowed = await appPool.query<{ ok: boolean }>(
            "SELECT has_table_privilege('notnote_app', 'public.group_members', $1) AS ok",
            [privilege],
          );
          assert.equal(allowed.rows[0]?.ok, true, privilege);
        }

        await adminPoolA.query(
          'INSERT INTO grants (workspace_id, page_id, group_id, level) VALUES ($1, $2, $3, $4)',
          [ws, page, group, 'read'],
        );
        await adminPoolA.query('DELETE FROM memberships WHERE workspace_id = $1 AND user_id = $2', [
          ws,
          user,
        ]);
        assert.equal(
          await countRows(
            adminPoolA,
            'SELECT count(*)::int AS count FROM group_members WHERE workspace_id = $1',
            [ws],
          ),
          0,
          'membership delete cascades group_members',
        );
        await adminPoolA.query('DELETE FROM groups WHERE workspace_id = $1 AND id = $2', [
          ws,
          group,
        ]);
        assert.equal(
          await countRows(
            adminPoolA,
            'SELECT count(*)::int AS count FROM grants WHERE workspace_id = $1 AND group_id = $2',
            [ws, group],
          ),
          0,
          'group delete cascades group grants',
        );

        await adminPoolA.query(m8.downSql);
        assert.equal(
          (await adminPoolA.query("SELECT to_regclass('public.group_members') AS reg")).rows[0]
            ?.reg,
          null,
        );
        await adminPoolA.query("DELETE FROM schema_migrations WHERE version = '0008'");
        assert.deepEqual(await applyMigrations(adminPoolA), ['0008']);
        await adminPoolA.query('DELETE FROM workspaces WHERE id = ANY($1::uuid[])', [
          [ws, otherWs],
        ]);
        await adminPoolA.query('DELETE FROM users WHERE id = $1', [user]);
      },
    );

    const wsA = randomUUID();
    const wsB = randomUUID();
    const uA = randomUUID();
    const uB = randomUUID();
    const idsA = makeIds();
    const idsB = makeIds();
    let firstSeqA = '';
    let firstSeqB = '';

    await t.test('seed two workspaces and global principals through expected roles', async () => {
      await adminPoolA.query(
        'INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3), ($4, $5, $6)',
        [
          wsA,
          'Workspace A',
          `ws-a-${wsA.slice(0, 8)}`,
          wsB,
          'Workspace B',
          `ws-b-${wsB.slice(0, 8)}`,
        ],
      );
      await adminPoolA.query(
        'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3), ($4, $5, $6)',
        [uA, `sub-a-${uA}`, 'User A', uB, `sub-b-${uB}`, 'User B'],
      );
      firstSeqA = await seedWorkspaceDomainRows(appPool, wsA, uA, idsA);
      firstSeqB = await seedWorkspaceDomainRows(appPool, wsB, uB, idsB);
    });

    await t.test('context A and context B see only their own rows across every table', async () => {
      await assertContextIsolation(appPool, wsA, uA, wsB, idsB, uB, firstSeqB);
      await assertContextIsolation(appPool, wsB, uB, wsA, idsA, uA, firstSeqA);
    });

    await t.test(
      'transactions without workspace context return zero rows without cast errors',
      async () => {
        const client = await appPool.connect();
        try {
          await client.query('BEGIN');
          for (const table of TENANT_TABLES) {
            assert.equal(await countRows(client, `SELECT count(*)::int AS count FROM ${table}`), 0);
          }
          assert.equal(await countRows(client, 'SELECT count(*)::int AS count FROM workspaces'), 0);
        } finally {
          await client.query('ROLLBACK');
          client.release();
        }

        const insertClient = await appPool.connect();
        try {
          await insertClient.query('BEGIN');
          await assert.rejects(
            insertClient.query('INSERT INTO pages (workspace_id, id, title) VALUES ($1, $2, $3)', [
              wsA,
              randomUUID(),
              'no-context',
            ]),
            (error: unknown) => isPgErrorCode(error, '42501'),
          );
        } finally {
          await insertClient.query('ROLLBACK');
          insertClient.release();
        }
      },
    );

    await t.test(
      'cross-workspace INSERT rejected with 42501 and UPDATE/DELETE affect 0 rows',
      async () => {
        await assert.rejects(
          withWorkspaceTransaction(appPool, wsA, async (client) => {
            await client.query('INSERT INTO pages (workspace_id, id, title) VALUES ($1, $2, $3)', [
              wsB,
              randomUUID(),
              'cross-workspace',
            ]);
          }),
          (error: unknown) => isPgErrorCode(error, '42501'),
        );

        await withWorkspaceTransaction(appPool, wsA, async (client) => {
          const updated = await client.query('UPDATE pages SET title = $1 WHERE id = $2', [
            'should not change',
            idsB.childPage,
          ]);
          assert.equal(updated.rowCount, 0);
          const deleted = await client.query('DELETE FROM pages WHERE id = $1', [idsB.childPage]);
          assert.equal(deleted.rowCount, 0);
        });

        const bPage = await adminPoolA.query<{ title: string }>(
          'SELECT title FROM pages WHERE workspace_id = $1 AND id = $2',
          [wsB, idsB.childPage],
        );
        assert.equal(bPage.rows[0]?.title, 'Child');
      },
    );

    await t.test('cross-workspace composite foreign keys reject with SQLSTATE 23503', async () => {
      await assert.rejects(
        withWorkspaceTransaction(appPool, wsA, async (client) => {
          await client.query(
            'INSERT INTO blocks (workspace_id, id, page_id, type) VALUES ($1, $2, $3, $4)',
            [wsA, randomUUID(), idsB.childPage, 'paragraph'],
          );
        }),
        (error: unknown) => isPgErrorCode(error, '23503'),
      );

      await assert.rejects(
        withWorkspaceTransaction(appPool, wsA, async (client) => {
          await client.query(
            'INSERT INTO relations (workspace_id, id, property_id, source_row_id, target_row_id) VALUES ($1, $2, $3, $4, $5)',
            [wsA, randomUUID(), idsA.relProperty, idsA.row1, idsB.row2],
          );
        }),
        (error: unknown) => isPgErrorCode(error, '23503'),
      );

      await assert.rejects(
        withWorkspaceTransaction(appPool, wsA, async (client) => {
          await client.query(
            'INSERT INTO page_ancestors (workspace_id, page_id, ancestor_id, depth) VALUES ($1, $2, $3, 1)',
            [wsA, idsA.rowPage1, idsB.parentPage],
          );
        }),
        (error: unknown) => isPgErrorCode(error, '23503'),
      );

      const healthy = await withWorkspaceTransaction(appPool, wsA, async (client) => {
        return countRows(client, 'SELECT count(*)::int AS count FROM pages');
      });
      assert.equal(healthy, 4);
    });

    await t.test('doc_updates cross-workspace reads and IDOR lookups are isolated', async () => {
      for (const view of [
        { ownWs: wsA, otherWs: wsB, otherPage: idsB.childPage, otherSeq: firstSeqB },
        { ownWs: wsB, otherWs: wsA, otherPage: idsA.childPage, otherSeq: firstSeqA },
      ]) {
        await withWorkspaceTransaction(appPool, view.ownWs, async (client) => {
          assert.equal(
            await countRows(client, 'SELECT count(*)::int AS count FROM doc_updates'),
            2,
          );
          assert.equal(
            await countRows(
              client,
              'SELECT count(*)::int AS count FROM doc_updates WHERE workspace_id = $1',
              [view.otherWs],
            ),
            0,
          );
          assert.equal(
            await countRows(
              client,
              'SELECT count(*)::int AS count FROM doc_updates WHERE workspace_id = $1 AND page_id = $2 AND seq = $3',
              [view.otherWs, view.otherPage, view.otherSeq],
            ),
            0,
          );
          const own = await client.query<{ workspace_id: string; created_at: Date | null }>(
            'SELECT workspace_id, created_at FROM doc_updates ORDER BY seq',
          );
          assert.equal(own.rows.length, 2);
          for (const row of own.rows) {
            assert.equal(row.workspace_id, view.ownWs);
            assert.ok(row.created_at !== null);
          }
        });
      }
    });

    await t.test('doc_updates and page_snapshots cross-workspace writes fail closed', async () => {
      await assert.rejects(
        withWorkspaceTransaction(appPool, wsA, async (client) => {
          await client.query(
            'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3)',
            [wsB, idsB.childPage, Buffer.from([0x0a])],
          );
        }),
        (error: unknown) => isPgErrorCode(error, '42501'),
      );

      await assert.rejects(
        withWorkspaceTransaction(appPool, wsA, async (client) => {
          await client.query(
            'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3)',
            [wsA, idsB.childPage, Buffer.from([0x0a])],
          );
        }),
        (error: unknown) => isPgErrorCode(error, '23503'),
      );

      await assert.rejects(
        withWorkspaceTransaction(appPool, wsA, async (client) => {
          await client.query(
            'INSERT INTO page_snapshots (workspace_id, page_id, object_key, version, sha256) VALUES ($1, $2, $3, $4, $5)',
            [wsB, idsB.childPage, 'cross/ws/b', 1, 'aabbccdd'],
          );
        }),
        (error: unknown) => isPgErrorCode(error, '42501'),
      );

      await assert.rejects(
        withWorkspaceTransaction(appPool, wsA, async (client) => {
          await client.query(
            'INSERT INTO page_snapshots (workspace_id, page_id, object_key, version, sha256) VALUES ($1, $2, $3, $4, $5)',
            [wsA, idsB.childPage, 'cross/ws/a', 1, 'aabbccdd'],
          );
        }),
        (error: unknown) => isPgErrorCode(error, '23503'),
      );

      await assert.rejects(
        withWorkspaceTransaction(appPool, wsA, async (client) => {
          await client.query('UPDATE doc_updates SET update = $1 WHERE workspace_id = $2', [
            Buffer.from([0xff]),
            wsB,
          ]);
        }),
        (error: unknown) => isPgErrorCode(error, '42501'),
      );
      await assert.rejects(
        withWorkspaceTransaction(appPool, wsA, async (client) => {
          await client.query('DELETE FROM doc_updates WHERE workspace_id = $1', [wsB]);
        }),
        (error: unknown) => isPgErrorCode(error, '42501'),
      );

      const bUpdates = await adminPoolA.query<{ update: Buffer }>(
        'SELECT update FROM doc_updates WHERE workspace_id = $1 ORDER BY seq',
        [wsB],
      );
      assert.equal(bUpdates.rows.length, 2);
      const bFirst = bUpdates.rows[0]?.update;
      const bSecond = bUpdates.rows[1]?.update;
      assert.ok(bFirst && Buffer.isBuffer(bFirst) && bFirst.equals(Buffer.from([0x01, 0x02])));
      assert.ok(bSecond && Buffer.isBuffer(bSecond) && bSecond.equals(Buffer.from([0x03, 0x04])));

      const bareClient = await appPool.connect();
      try {
        await bareClient.query('BEGIN');
        await assert.rejects(
          bareClient.query(
            'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3)',
            [wsA, idsA.childPage, Buffer.from([0x0b])],
          ),
          (error: unknown) => isPgErrorCode(error, '42501'),
        );
      } finally {
        await bareClient.query('ROLLBACK');
        bareClient.release();
      }
    });

    await t.test('doc_updates runtime role column privileges and append isolation', async () => {
      const pageSeq = randomUUID();
      const pageFresh = randomUUID();
      try {
        await withWorkspaceTransaction(appPool, wsA, async (client) => {
          await client.query(
            'INSERT INTO pages (workspace_id, id, title, kind) VALUES ($1, $2, $3, $4), ($1, $5, $6, $4)',
            [wsA, pageSeq, 'Runtime seq page', 'page', pageFresh, 'Runtime fresh page'],
          );
        });

        const autoSeqs: string[] = [];
        for (const byte of [1, 2, 3]) {
          const row = await withWorkspaceTransaction(appPool, wsA, async (client) => {
            const r = await client.query<{ seq: string; created_at: Date | null }>(
              'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3) RETURNING seq::text AS seq, created_at',
              [wsA, pageSeq, Buffer.from([byte])],
            );
            return r.rows[0];
          });
          assert.ok(row);
          assert.notEqual(row.created_at, null);
          autoSeqs.push(row.seq);
        }
        assert.deepEqual(autoSeqs, ['1', '2', '3']);

        const roleClient = await adminPoolA.connect();
        try {
          await roleClient.query('BEGIN');
          await roleClient.query('SET LOCAL ROLE notnote_app');
          await roleClient.query('SELECT set_config($1, $2, true)', ['app.workspace_id', wsA]);
          const roleInsert = await roleClient.query<{ seq: string; who: string }>(
            'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3) RETURNING seq::text AS seq, current_user AS who',
            [wsA, pageSeq, Buffer.from([4])],
          );
          assert.equal(roleInsert.rows[0]?.who, 'notnote_app');
          assert.equal(roleInsert.rows[0]?.seq, '4');
          await roleClient.query('COMMIT');
        } catch (error) {
          await roleClient.query('ROLLBACK');
          throw error;
        } finally {
          roleClient.release();
        }

        await assert.rejects(
          withWorkspaceTransaction(appPool, wsA, async (client) => {
            await client.query(
              'INSERT INTO doc_updates (workspace_id, page_id, seq, update) VALUES ($1, $2, $3, $4)',
              [wsA, pageSeq, '1', Buffer.from([0x91])],
            );
          }),
          (error: unknown) => isPgErrorCode(error, '42501'),
        );
        await assert.rejects(
          withWorkspaceTransaction(appPool, wsA, async (client) => {
            await client.query(
              'INSERT INTO doc_updates (workspace_id, page_id, seq, update) VALUES ($1, $2, $3, $4)',
              [wsA, pageFresh, '1', Buffer.from([0x92])],
            );
          }),
          (error: unknown) => isPgErrorCode(error, '42501'),
        );
        await assert.rejects(
          withWorkspaceTransaction(appPool, wsA, async (client) => {
            await client.query(
              'INSERT INTO doc_updates (workspace_id, page_id, seq, update) VALUES ($1, $2, $3, $4)',
              [wsA, pageFresh, '9223372036854775807', Buffer.from([0x93])],
            );
          }),
          (error: unknown) => isPgErrorCode(error, '42501'),
        );
        await assert.rejects(
          withWorkspaceTransaction(appPool, wsA, async (client) => {
            await client.query(
              'INSERT INTO doc_updates (workspace_id, page_id, seq, update) VALUES ($1, $2, NULL, $3)',
              [wsA, pageFresh, Buffer.from([0x94])],
            );
          }),
          (error: unknown) => isPgErrorCode(error, '42501'),
        );
        await assert.rejects(
          withWorkspaceTransaction(appPool, wsA, async (client) => {
            await client.query('INSERT INTO public.doc_updates VALUES ($1, $2, 7, $3, now())', [
              wsA,
              pageFresh,
              Buffer.from([7]),
            ]);
          }),
          (error: unknown) => isPgErrorCode(error, '42501'),
        );

        const freshAuto = await withWorkspaceTransaction(appPool, wsA, async (client) => {
          const r = await client.query<{ seq: string; created_at: Date | null }>(
            'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3) RETURNING seq::text AS seq, created_at',
            [wsA, pageFresh, Buffer.from([0x95])],
          );
          return r.rows[0];
        });
        assert.equal(freshAuto?.seq, '1');
        assert.notEqual(freshAuto?.created_at, null);

        await assert.rejects(
          withWorkspaceTransaction(appPool, wsA, async (client) => {
            await client.query(
              'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3), ($1, $2, $4)',
              [wsA, pageSeq, Buffer.from([0x96]), Buffer.from([0x97])],
            );
          }),
          (error: unknown) => isPgErrorCode(error, '22000'),
        );

        const fifthSeq = await withWorkspaceTransaction(appPool, wsA, async (client) => {
          const r = await client.query<{ seq: string }>(
            'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3) RETURNING seq::text AS seq',
            [wsA, pageSeq, Buffer.from([5])],
          );
          return r.rows[0]?.seq ?? '';
        });
        assert.equal(fifthSeq, '5');
        await withWorkspaceTransaction(appPool, wsA, async (client) => {
          const seqRows = await client.query<{ seq: string }>(
            'SELECT seq::text AS seq FROM doc_updates WHERE workspace_id = $1 AND page_id = $2 ORDER BY seq',
            [wsA, pageSeq],
          );
          assert.deepEqual(
            seqRows.rows.map((row) => row.seq),
            ['1', '2', '3', '4', '5'],
          );
          assert.equal(
            await countRows(
              client,
              'SELECT count(*)::int AS count FROM doc_updates WHERE page_id = ANY($1::uuid[])',
              [[pageSeq, pageFresh]],
            ),
            6,
          );
        });

        await withWorkspaceTransaction(appPool, wsB, async (client) => {
          assert.equal(
            await countRows(
              client,
              'SELECT count(*)::int AS count FROM doc_updates WHERE page_id = ANY($1::uuid[])',
              [[pageSeq, pageFresh]],
            ),
            0,
          );
          assert.equal(
            await countRows(
              client,
              'SELECT count(*)::int AS count FROM doc_updates WHERE workspace_id = $1 AND page_id = $2 AND seq = $3',
              [wsA, pageSeq, '1'],
            ),
            0,
          );
        });

        await assert.rejects(
          withWorkspaceTransaction(appPool, wsA, async (client) => {
            await client.query(
              'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3)',
              [wsB, idsB.childPage, Buffer.from([0x98])],
            );
          }),
          (error: unknown) => isPgErrorCode(error, '42501'),
        );
      } finally {
        await withWorkspaceTransaction(appPool, wsA, async (client) => {
          await client.query('DELETE FROM pages WHERE workspace_id = $1 AND id = ANY($2::uuid[])', [
            wsA,
            [pageSeq, pageFresh],
          ]);
        });
      }
    });

    await t.test(
      'session-mode pool reuse does not leak workspace GUC across transactions',
      async () => {
        const singlePool = trackPool({ connectionString: appTestUrl, max: 1 });
        try {
          const pidA = await withWorkspaceTransaction(singlePool, wsA, async (client) => {
            const pid = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
            const rows = await client.query<{ workspace_id: string }>(
              'SELECT workspace_id FROM pages',
            );
            assert.equal(rows.rows.length, 4);
            for (const row of rows.rows) assert.equal(row.workspace_id, wsA);
            return pid.rows[0]?.pid;
          });
          assert.ok(typeof pidA === 'number');

          const client = await singlePool.connect();
          try {
            await client.query('BEGIN');
            const pidRaw = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
            assert.equal(
              pidRaw.rows[0]?.pid,
              pidA,
              'physical session must be reused from max:1 pool',
            );
            const setting = await client.query<{ setting: string | null }>(
              "SELECT current_setting('app.workspace_id', true) AS setting",
            );
            const value = setting.rows[0]?.setting;
            assert.ok(value === null || value === '', `expected empty GUC, got ${String(value)}`);
            assert.equal(await countRows(client, 'SELECT count(*)::int AS count FROM pages'), 0);
          } finally {
            await client.query('ROLLBACK');
            client.release();
          }

          const pidB = await withWorkspaceTransaction(singlePool, wsB, async (client) => {
            const pid = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
            const rows = await client.query<{ workspace_id: string }>(
              'SELECT workspace_id FROM pages',
            );
            assert.equal(rows.rows.length, 4);
            for (const row of rows.rows) assert.equal(row.workspace_id, wsB);
            return pid.rows[0]?.pid;
          });
          assert.equal(pidB, pidA);
        } finally {
          await closeTrackedPool(singlePool);
        }
      },
    );

    await t.test(
      '24 concurrent context transactions on max:4 pool never cross contexts',
      async () => {
        const results = await Promise.all(
          Array.from({ length: 24 }, (_, index) => {
            const ws = index % 2 === 0 ? wsA : wsB;
            return withWorkspaceTransaction(appPool, ws, async (client) => {
              const rows = await client.query<{ workspace_id: string }>(
                'SELECT workspace_id FROM pages',
              );
              return { expectedWs: ws, rows: rows.rows };
            });
          }),
        );
        for (const result of results) {
          assert.equal(result.rows.length, 4);
          for (const row of result.rows) assert.equal(row.workspace_id, result.expectedWs);
        }
      },
    );

    await t.test('explicit none grant and ordered ancestor closure shape', async () => {
      await withWorkspaceTransaction(appPool, wsA, async (client) => {
        const grants = await client.query<{ level: string }>(
          'SELECT level FROM grants WHERE user_id = $1',
          [uA],
        );
        assert.deepEqual(
          grants.rows.map((row) => row.level),
          ['none'],
        );
        const ancestors = await client.query<{ ancestor_id: string }>(
          'SELECT ancestor_id FROM page_ancestors WHERE page_id = $1 ORDER BY depth ASC',
          [idsA.childPage],
        );
        assert.deepEqual(
          ancestors.rows.map((row) => row.ancestor_id),
          [idsA.parentPage],
        );
      });
    });

    await t.test(
      'doc_updates per-page seq advances, bytea round-trips, explicit seq high-water guard',
      async () => {
        const first = await withWorkspaceTransaction(appPool, wsA, async (client) => {
          const r = await client.query<{ seq: string; update: Buffer; created_at: Date | null }>(
            'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3) RETURNING seq::text AS seq, update, created_at',
            [wsA, idsA.childPage, Buffer.from([0xaa, 0xbb])],
          );
          const row = r.rows[0];
          assert.ok(row);
          return row;
        });
        const second = await withWorkspaceTransaction(appPool, wsA, async (client) => {
          const r = await client.query<{ seq: string; update: Buffer; created_at: Date | null }>(
            'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3) RETURNING seq::text AS seq, update, created_at',
            [wsA, idsA.childPage, Buffer.from([0xcc, 0xdd])],
          );
          const row = r.rows[0];
          assert.ok(row);
          return row;
        });
        assert.ok(BigInt(second.seq) > BigInt(first.seq), 'later seq must exceed earlier seq');
        assert.ok(Buffer.isBuffer(first.update) && first.update.equals(Buffer.from([0xaa, 0xbb])));
        assert.ok(
          Buffer.isBuffer(second.update) && second.update.equals(Buffer.from([0xcc, 0xdd])),
        );
        assert.ok(first.created_at !== null && second.created_at !== null);

        await withWorkspaceTransaction(adminPoolA, wsA, async (client) => {
          await client.query(
            'INSERT INTO doc_updates (workspace_id, page_id, seq, update) VALUES ($1, $2, $3, $4)',
            [wsA, idsA.childPage, '9000001', Buffer.from([0x11])],
          );
        });
        for (const staleSeq of ['9000001', '2']) {
          await assert.rejects(
            withWorkspaceTransaction(adminPoolA, wsA, async (client) => {
              await client.query(
                'INSERT INTO doc_updates (workspace_id, page_id, seq, update) VALUES ($1, $2, $3, $4)',
                [wsA, idsA.childPage, staleSeq, Buffer.from([0x12])],
              );
            }),
            (error: unknown) => isPgErrorCode(error, '22000'),
          );
        }
        await withWorkspaceTransaction(adminPoolA, wsA, async (client) => {
          await client.query(
            'INSERT INTO doc_updates (workspace_id, page_id, seq, update) VALUES ($1, $2, $3, $4)',
            [wsA, idsA.parentPage, '9000001', Buffer.from([0x13])],
          );
        });
      },
    );

    await t.test(
      'concurrent doc_updates seq allocation serializes per page so cursors never skip late commits',
      async () => {
        const insertSql =
          'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3) RETURNING seq::text AS seq';
        const lockPageId = randomUUID();
        const otherPageId = randomUUID();
        let resolveCommitA: () => void = () => {};
        const commitAPromise = new Promise<void>((resolve) => {
          resolveCommitA = resolve;
        });
        let resolveInsertedA: () => void = () => {};
        const insertedAPromise = new Promise<void>((resolve) => {
          resolveInsertedA = resolve;
        });
        let seqAValue = '';
        let bCommitted = false;

        let txA: Promise<void> = Promise.resolve();
        let txB: Promise<string> = Promise.resolve('');
        try {
          await withWorkspaceTransaction(appPool, wsA, async (client) => {
            await client.query(
              'INSERT INTO pages (workspace_id, id, title, kind) VALUES ($1, $2, $3, $4), ($1, $5, $6, $4)',
              [wsA, lockPageId, 'Lock page A', 'page', otherPageId, 'Lock page other'],
            );
          });

          txA = withWorkspaceTransaction(appPool, wsA, async (client) => {
            const r = await client.query<{ seq: string }>(insertSql, [
              wsA,
              lockPageId,
              Buffer.from([0x31]),
            ]);
            const seq = r.rows[0]?.seq;
            assert.ok(seq);
            seqAValue = seq;
            resolveInsertedA();
            await commitAPromise;
          });
          void txA.catch(() => {});

          await withDeadline(insertedAPromise, 15000, 'first uncommitted insert');
          txB = withWorkspaceTransaction(appPool, wsA, async (client) => {
            const r = await client.query<{ seq: string }>(insertSql, [
              wsA,
              lockPageId,
              Buffer.from([0x32]),
            ]);
            const seq = r.rows[0]?.seq;
            assert.ok(seq);
            return seq;
          }).then((seq) => {
            bCommitted = true;
            return seq;
          });
          void txB.catch(() => {});

          await new Promise((resolve) => setTimeout(resolve, 250));
          assert.equal(
            bCommitted,
            false,
            'same-page writer cannot commit while earlier writer is uncommitted',
          );

          const otherSeq = await withDeadline(
            withWorkspaceTransaction(appPool, wsA, async (client) => {
              const r = await client.query<{ seq: string }>(insertSql, [
                wsA,
                otherPageId,
                Buffer.from([0x41]),
              ]);
              return r.rows[0]?.seq ?? '';
            }),
            5000,
            'insert on independent page while first page lock is held',
          );
          assert.equal(otherSeq, '1', 'independent page has its own per-page sequence');
          assert.equal(
            await countRows(
              adminPoolA,
              'SELECT count(*)::int AS count FROM doc_updates WHERE workspace_id = $1 AND page_id = $2',
              [wsA, lockPageId],
            ),
            0,
            'no row on the locked page is visible before first commit',
          );

          resolveCommitA();
          await withDeadline(txA, 15000, 'first transaction commit');
          const seqB = await withDeadline(txB, 15000, 'second transaction commit');
          assert.equal(seqAValue, '1');
          assert.equal(seqB, '2');

          const afterCommit = await withWorkspaceTransaction(appPool, wsA, async (client) => {
            const r = await client.query<{ seq: string; update: Buffer }>(
              'SELECT seq::text AS seq, update FROM doc_updates WHERE workspace_id = $1 AND page_id = $2 AND seq > 0 ORDER BY seq',
              [wsA, lockPageId],
            );
            return r.rows;
          });
          assert.deepEqual(
            afterCommit.map((row) => row.seq),
            ['1', '2'],
          );
          assert.ok(Buffer.isBuffer(afterCommit[0]?.update));
          assert.ok(afterCommit[0]?.update.equals(Buffer.from([0x31])));
          assert.ok(afterCommit[1]?.update.equals(Buffer.from([0x32])));
        } finally {
          resolveCommitA();
          await Promise.allSettled([txA, txB]);
          await withWorkspaceTransaction(appPool, wsA, async (client) => {
            await client.query(
              'DELETE FROM pages WHERE workspace_id = $1 AND id = ANY($2::uuid[])',
              [wsA, [lockPageId, otherPageId]],
            );
          });
        }

        const burstPageId = randomUUID();
        try {
          await withWorkspaceTransaction(appPool, wsA, async (client) => {
            await client.query(
              'INSERT INTO pages (workspace_id, id, title, kind) VALUES ($1, $2, $3, $4)',
              [wsA, burstPageId, 'Burst page', 'page'],
            );
          });
          const seqs = await Promise.all(
            Array.from({ length: 12 }, (_, index) =>
              withWorkspaceTransaction(appPool, wsA, async (client) => {
                const r = await client.query<{ seq: string }>(insertSql, [
                  wsA,
                  burstPageId,
                  Buffer.from([index]),
                ]);
                return r.rows[0]?.seq ?? '';
              }),
            ),
          );
          const sorted = seqs
            .map((seq) => BigInt(seq))
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
          assert.deepEqual(
            sorted,
            Array.from({ length: 12 }, (_, i) => BigInt(i + 1)),
            '12 concurrent writers get unique dense per-page sequences 1..12',
          );
        } finally {
          await withWorkspaceTransaction(appPool, wsA, async (client) => {
            await client.query('DELETE FROM pages WHERE workspace_id = $1 AND id = $2', [
              wsA,
              burstPageId,
            ]);
          });
        }
      },
    );

    await t.test(
      'doc_updates rejects lower explicit seq under concurrency and blocks runtime delete and seq update',
      async () => {
        const guardPageId = randomUUID();
        let releaseWriterA: () => void = () => {};
        let txA: Promise<void> | null = null;
        try {
          await withWorkspaceTransaction(appPool, wsA, async (client) => {
            await client.query(
              'INSERT INTO pages (workspace_id, id, title, kind) VALUES ($1, $2, $3, $4)',
              [wsA, guardPageId, 'Seq guard page', 'page'],
            );
          });
          const insertAutoSql =
            'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3) RETURNING seq::text AS seq';
          const insertExplicitSql =
            'INSERT INTO doc_updates (workspace_id, page_id, seq, update) VALUES ($1, $2, $3, $4)';

          const initialSeqs = await withWorkspaceTransaction(appPool, wsA, async (client) => {
            const out: string[] = [];
            for (let i = 1; i <= 3; i++) {
              const r = await client.query<{ seq: string }>(insertAutoSql, [
                wsA,
                guardPageId,
                Buffer.from([i]),
              ]);
              out.push(r.rows[0]?.seq ?? '');
            }
            return out;
          });
          assert.deepEqual(initialSeqs, ['1', '2', '3']);

          await assert.rejects(
            withWorkspaceTransaction(appPool, wsA, async (client) => {
              await client.query(insertExplicitSql, [wsA, guardPageId, '1', Buffer.from([0x91])]);
            }),
            (error: unknown) => isPgErrorCode(error, '42501'),
          );

          const holdWriterA = new Promise<void>((resolve) => {
            releaseWriterA = resolve;
          });
          let markInsertedA: () => void = () => {};
          const insertedA = new Promise<void>((resolve) => {
            markInsertedA = resolve;
          });
          let committedSeqA = '';
          let bSettled = false;

          txA = withWorkspaceTransaction(appPool, wsA, async (client) => {
            const r = await client.query<{ seq: string }>(insertAutoSql, [
              wsA,
              guardPageId,
              Buffer.from([0x41]),
            ]);
            committedSeqA = r.rows[0]?.seq ?? '';
            markInsertedA();
            await holdWriterA;
          });
          void txA.catch(() => {});
          await withDeadline(insertedA, 15000, 'auto-seq writer insert on guard page');

          const txBOutcome = withWorkspaceTransaction(adminPoolA, wsA, async (client) => {
            await client.query(insertExplicitSql, [wsA, guardPageId, '4', Buffer.from([0x42])]);
          }).then(
            () => ({ rejected: false, code: '' }),
            (error: unknown) => ({
              rejected: true,
              code:
                typeof error === 'object' && error !== null && 'code' in error
                  ? String(error.code)
                  : '',
            }),
          );
          void txBOutcome.then(() => {
            bSettled = true;
          });

          await new Promise((resolve) => setTimeout(resolve, 250));
          assert.equal(
            bSettled,
            false,
            'explicit seq insert waits on per-page lock while earlier writer is uncommitted',
          );
          await withDeadline(
            assert.rejects(
              withWorkspaceTransaction(appPool, wsA, async (client) => {
                await client.query(insertExplicitSql, [
                  wsA,
                  guardPageId,
                  '99',
                  Buffer.from([0x99]),
                ]);
              }),
              (error: unknown) => isPgErrorCode(error, '42501'),
            ),
            2000,
            'runtime explicit seq fails before per-page lock',
          );
          releaseWriterA();
          await withDeadline(txA, 15000, 'auto-seq writer commit');
          assert.equal(committedSeqA, '4');
          const bOutcome = await withDeadline(txBOutcome, 15000, 'explicit seq outcome');
          assert.deepEqual(bOutcome, { rejected: true, code: '22000' });

          await assert.rejects(
            withWorkspaceTransaction(appPool, wsA, async (client) => {
              await client.query(
                'DELETE FROM doc_updates WHERE workspace_id = $1 AND page_id = $2 AND seq = $3',
                [wsA, guardPageId, '4'],
              );
            }),
            (error: unknown) => isPgErrorCode(error, '42501'),
          );
          await assert.rejects(
            withWorkspaceTransaction(appPool, wsA, async (client) => {
              await client.query(
                'UPDATE doc_updates SET seq = $1 WHERE workspace_id = $2 AND page_id = $3 AND seq = $4',
                ['1', wsA, guardPageId, '4'],
              );
            }),
            (error: unknown) => isPgErrorCode(error, '42501'),
          );
          await assert.rejects(
            withWorkspaceTransaction(appPool, wsA, async (client) => {
              await client.query(
                'UPDATE doc_updates SET update = $1 WHERE workspace_id = $2 AND page_id = $3',
                [Buffer.from([0xff]), wsA, guardPageId],
              );
            }),
            (error: unknown) => isPgErrorCode(error, '42501'),
          );

          await assert.rejects(
            adminPoolA.query(
              'UPDATE doc_updates SET seq = $1 WHERE workspace_id = $2 AND page_id = $3 AND seq = $4',
              ['100', wsA, guardPageId, '4'],
            ),
            (error: unknown) => isPgErrorCode(error, '22000'),
          );

          const nextSeq = await withWorkspaceTransaction(appPool, wsA, async (client) => {
            const r = await client.query<{ seq: string }>(insertAutoSql, [
              wsA,
              guardPageId,
              Buffer.from([5]),
            ]);
            return r.rows[0]?.seq ?? '';
          });
          assert.equal(nextSeq, '5', 'failed delete/reinsert and explicit writes never reuse seq');

          const rows = await withWorkspaceTransaction(appPool, wsA, async (client) => {
            const r = await client.query<{ seq: string; update: Buffer }>(
              'SELECT seq::text AS seq, update FROM doc_updates WHERE workspace_id = $1 AND page_id = $2 ORDER BY seq',
              [wsA, guardPageId],
            );
            return r.rows;
          });
          assert.deepEqual(
            rows.map((row) => row.seq),
            ['1', '2', '3', '4', '5'],
          );
          assert.ok(rows[0]?.update.equals(Buffer.from([1])));
          assert.ok(rows[3]?.update.equals(Buffer.from([0x41])));
        } finally {
          releaseWriterA();
          if (txA) await Promise.allSettled([txA]);
          await withWorkspaceTransaction(appPool, wsA, async (client) => {
            await client.query('DELETE FROM pages WHERE workspace_id = $1 AND id = $2', [
              wsA,
              guardPageId,
            ]);
          });
        }
      },
    );

    await t.test(
      'doc_updates seq allocator ignores pg_temp shadow tables and pins safe search_path',
      async () => {
        const shadowPageId = randomUUID();
        const client = await appPool.connect();
        try {
          const seededSeqs = await withWorkspaceTransaction(appPool, wsA, async (tx) => {
            await tx.query(
              'INSERT INTO pages (workspace_id, id, title, kind) VALUES ($1, $2, $3, $4)',
              [wsA, shadowPageId, 'Temp shadow page', 'page'],
            );
            const out: string[] = [];
            for (let i = 1; i <= 3; i++) {
              const r = await tx.query<{ seq: string }>(
                'INSERT INTO public.doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3) RETURNING seq::text AS seq',
                [wsA, shadowPageId, Buffer.from([i])],
              );
              out.push(r.rows[0]?.seq ?? '');
            }
            return out;
          });
          assert.deepEqual(seededSeqs, ['1', '2', '3']);

          await withWorkspaceTransaction(adminPoolA, wsA, async (tx) => {
            await tx.query(
              'INSERT INTO public.doc_updates (workspace_id, page_id, seq, update) VALUES ($1, $2, 10, $3)',
              [wsA, shadowPageId, Buffer.from([0x0a])],
            );
          });

          const tempPriv = await client.query<{ ok: boolean }>(
            "SELECT has_database_privilege(current_user, current_database(), 'TEMP') AS ok",
          );
          assert.equal(
            tempPriv.rows[0]?.ok,
            true,
            'runtime role has default TEMP privilege so attack is realistic',
          );

          await client.query(
            'CREATE TEMP TABLE doc_updates (seq bigint, workspace_id uuid, page_id uuid)',
          );
          await client.query(
            'INSERT INTO pg_temp.doc_updates (seq, workspace_id, page_id) VALUES (2, $1, $2)',
            [wsA, shadowPageId],
          );

          await client.query('BEGIN');
          try {
            await client.query("SELECT set_config('app.workspace_id', $1, true)", [wsA]);
            await assert.rejects(
              client.query(
                'INSERT INTO public.doc_updates (workspace_id, page_id, seq, update) VALUES ($1, $2, $3, $4)',
                [wsA, shadowPageId, '4', Buffer.from([0x44])],
              ),
              (error: unknown) => isPgErrorCode(error, '42501'),
            );
            await client.query('ROLLBACK');
          } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            throw error;
          }

          const adminClient = await adminPoolA.connect();
          try {
            await adminClient.query(
              'CREATE TEMP TABLE doc_updates (seq bigint, workspace_id uuid, page_id uuid)',
            );
            await adminClient.query(
              'INSERT INTO pg_temp.doc_updates (seq, workspace_id, page_id) VALUES (2, $1, $2)',
              [wsA, shadowPageId],
            );
            await adminClient.query('BEGIN');
            try {
              await adminClient.query("SELECT set_config('app.workspace_id', $1, true)", [wsA]);
              await assert.rejects(
                adminClient.query(
                  'INSERT INTO public.doc_updates (workspace_id, page_id, seq, update) VALUES ($1, $2, $3, $4)',
                  [wsA, shadowPageId, '4', Buffer.from([0x44])],
                ),
                (error: unknown) => isPgErrorCode(error, '22000'),
              );
              await adminClient.query('ROLLBACK');
            } catch (error) {
              await adminClient.query('ROLLBACK').catch(() => {});
              throw error;
            }
          } finally {
            await adminClient.query('ROLLBACK').catch(() => {});
            await adminClient.query('DROP TABLE IF EXISTS pg_temp.doc_updates').catch(() => {});
            adminClient.release();
          }

          await client.query('BEGIN');
          try {
            await client.query("SELECT set_config('app.workspace_id', $1, true)", [wsA]);
            const autoRes = await client.query<{ seq: string }>(
              'INSERT INTO public.doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3) RETURNING seq::text AS seq',
              [wsA, shadowPageId, Buffer.from([0x55])],
            );
            assert.equal(
              autoRes.rows[0]?.seq,
              '11',
              'auto seq uses real public.doc_updates high-water 10 rather than temp max 2',
            );
            await client.query('COMMIT');
          } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            throw error;
          }

          const tempRows = await client.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM pg_temp.doc_updates',
          );
          assert.equal(tempRows.rows[0]?.count, 1, 'temp shadow table received no new rows');
          const realRows = await adminPoolA.query<{ seq: string }>(
            'SELECT seq::text AS seq FROM public.doc_updates WHERE workspace_id = $1 AND page_id = $2 ORDER BY public.doc_updates.seq',
            [wsA, shadowPageId],
          );
          assert.deepEqual(
            realRows.rows.map((r) => r.seq),
            ['1', '2', '3', '10', '11'],
          );
        } finally {
          await client.query('ROLLBACK').catch(() => {});
          await client.query('DROP TABLE IF EXISTS pg_temp.doc_updates').catch(() => {});
          client.release();
          await withWorkspaceTransaction(appPool, wsA, async (tx) => {
            await tx.query('DELETE FROM pages WHERE workspace_id = $1 AND id = $2', [
              wsA,
              shadowPageId,
            ]);
          });
        }

        const configResult = await adminPoolA.query<{
          proname: string;
          proconfig: string[] | null;
        }>(
          "SELECT proname, proconfig FROM pg_proc WHERE proname IN ('assign_doc_update_seq', 'prevent_doc_update_seq_update', 'reject_multi_row_doc_update') ORDER BY proname",
        );
        assert.equal(configResult.rows.length, 3, 'all three trigger functions exist');
        for (const row of configResult.rows) {
          const entries = row.proconfig ?? [];
          assert.equal(entries.length, 1, `${row.proname} sets exactly one function GUC`);
          const setting = entries[0] ?? '';
          assert.ok(
            setting.startsWith('search_path='),
            `${row.proname} pins search_path (${setting})`,
          );
          assert.deepEqual(
            setting
              .slice('search_path='.length)
              .split(',')
              .map((part) => part.trim()),
            ['pg_catalog', 'public', 'pg_temp'],
            `${row.proname} search_path has pg_catalog first and pg_temp last`,
          );
        }
      },
    );

    await t.test(
      'doc_updates rejects multi-row inserts atomically and continues single-row allocation',
      async () => {
        const multiPageId = randomUUID();
        const otherPageId = randomUUID();
        const insertAutoSql =
          'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3) RETURNING seq::text AS seq';
        try {
          await withWorkspaceTransaction(appPool, wsA, async (client) => {
            await client.query(
              'INSERT INTO pages (workspace_id, id, title, kind) VALUES ($1, $2, $3, $4)',
              [wsA, multiPageId, 'Multi-row guard page', 'page'],
            );
            await client.query(
              'INSERT INTO pages (workspace_id, id, title, kind) VALUES ($1, $2, $3, $4)',
              [wsA, otherPageId, 'Multi-row guard sibling page', 'page'],
            );
          });

          const firstSeq = await withWorkspaceTransaction(appPool, wsA, async (client) => {
            const r = await client.query<{ seq: string }>(insertAutoSql, [
              wsA,
              multiPageId,
              Buffer.from([0x01]),
            ]);
            return r.rows[0]?.seq;
          });
          assert.equal(firstSeq, '1');

          await assert.rejects(
            withWorkspaceTransaction(appPool, wsA, async (client) => {
              await client.query(
                'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3), ($1, $2, $4)',
                [wsA, multiPageId, Buffer.from([0x02]), Buffer.from([0x03])],
              );
            }),
            (error: unknown) => isPgErrorCode(error, '22000'),
          );

          await assert.rejects(
            withWorkspaceTransaction(appPool, wsA, async (client) => {
              await client.query(
                'INSERT INTO doc_updates (workspace_id, page_id, seq, update) VALUES ($1, $2, NULL, $3), ($1, $2, 10, $4)',
                [wsA, multiPageId, Buffer.from([0x04]), Buffer.from([0x05])],
              );
            }),
            (error: unknown) => isPgErrorCode(error, '42501'),
          );

          await assert.rejects(
            withWorkspaceTransaction(adminPoolA, wsA, async (client) => {
              await client.query(
                'INSERT INTO doc_updates (workspace_id, page_id, seq, update) VALUES ($1, $2, NULL, $3), ($1, $2, 10, $4)',
                [wsA, multiPageId, Buffer.from([0x04]), Buffer.from([0x05])],
              );
            }),
            (error: unknown) => isPgErrorCode(error, '22000'),
          );

          await assert.rejects(
            withWorkspaceTransaction(appPool, wsA, async (client) => {
              await client.query(
                "INSERT INTO doc_updates (workspace_id, page_id, update) SELECT $1, $2, decode('0b', 'hex') FROM generate_series(1, 3)",
                [wsA, multiPageId],
              );
            }),
            (error: unknown) => isPgErrorCode(error, '22000'),
          );

          await assert.rejects(
            withWorkspaceTransaction(appPool, wsA, async (client) => {
              await client.query(
                'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3), ($1, $4, $5)',
                [wsA, multiPageId, Buffer.from([0x06]), otherPageId, Buffer.from([0x07])],
              );
            }),
            (error: unknown) => isPgErrorCode(error, '22000'),
          );

          const afterRejected = await withWorkspaceTransaction(appPool, wsA, async (client) => {
            const own = await client.query<{ seq: string }>(
              'SELECT seq::text AS seq FROM doc_updates WHERE workspace_id = $1 AND page_id = $2 ORDER BY seq',
              [wsA, multiPageId],
            );
            const other = await client.query<{ count: number }>(
              'SELECT count(*)::int AS count FROM doc_updates WHERE workspace_id = $1 AND page_id = $2',
              [wsA, otherPageId],
            );
            return {
              ownSeqs: own.rows.map((r) => r.seq),
              otherCount: other.rows[0]?.count,
            };
          });
          assert.deepEqual(
            afterRejected.ownSeqs,
            ['1'],
            'rejected multi-row inserts committed no rows',
          );
          assert.equal(
            afterRejected.otherCount,
            0,
            'cross-page multi-row insert rolled back fully',
          );

          const s2 = await withWorkspaceTransaction(appPool, wsA, async (client) => {
            const r = await client.query<{ seq: string }>(insertAutoSql, [
              wsA,
              multiPageId,
              Buffer.from([0x08]),
            ]);
            return r.rows[0]?.seq ?? '';
          });
          const s20 = await withWorkspaceTransaction(adminPoolA, wsA, async (client) => {
            const r = await client.query<{ seq: string }>(
              'INSERT INTO doc_updates (workspace_id, page_id, seq, update) VALUES ($1, $2, $3, $4) RETURNING seq::text AS seq',
              [wsA, multiPageId, '20', Buffer.from([0x09])],
            );
            return r.rows[0]?.seq ?? '';
          });
          const s21 = await withWorkspaceTransaction(appPool, wsA, async (client) => {
            const r = await client.query<{ seq: string }>(insertAutoSql, [
              wsA,
              multiPageId,
              Buffer.from([0x0a]),
            ]);
            return r.rows[0]?.seq ?? '';
          });
          const followingSeqs = [s2, s20, s21];
          assert.deepEqual(followingSeqs, ['2', '20', '21']);
        } finally {
          await withWorkspaceTransaction(appPool, wsA, async (client) => {
            await client.query('DELETE FROM pages WHERE workspace_id = $1 AND id IN ($2, $3)', [
              wsA,
              multiPageId,
              otherPageId,
            ]);
          });
        }
      },
    );

    await t.test(
      'page_snapshots two-phase pointer advance ignores stale versions atomically',
      async () => {
        const upsertSql =
          'INSERT INTO page_snapshots (workspace_id, page_id, object_key, version, sha256) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (workspace_id, page_id) DO UPDATE SET object_key = EXCLUDED.object_key, version = EXCLUDED.version, sha256 = EXCLUDED.sha256, updated_at = now() WHERE page_snapshots.version < EXCLUDED.version';
        const keyV2 = 'snapshots/' + wsA + '/' + idsA.childPage + '/2';
        const shaV2 = 'abcdef0123456789'.repeat(4);

        await withWorkspaceTransaction(appPool, wsA, async (client) => {
          const advanced = await client.query(upsertSql, [wsA, idsA.childPage, keyV2, 2, shaV2]);
          assert.equal(advanced.rowCount, 1);
          const stale = await client.query(upsertSql, [
            wsA,
            idsA.childPage,
            'snapshots/stale/bogus',
            1,
            '0000000000000000',
          ]);
          assert.equal(stale.rowCount, 0);
        });

        await withWorkspaceTransaction(appPool, wsA, async (client) => {
          const current = await client.query<{
            object_key: string;
            version: string;
            sha256: string;
            updated_at: Date | null;
          }>(
            'SELECT object_key, version::text AS version, sha256, updated_at FROM page_snapshots WHERE workspace_id = $1 AND page_id = $2',
            [wsA, idsA.childPage],
          );
          const row = current.rows[0];
          assert.ok(row);
          assert.equal(row.version, '2');
          assert.equal(row.object_key, keyV2);
          assert.equal(row.sha256, shaV2);
          assert.ok(row.updated_at !== null);
        });
      },
    );

    await t.test(
      'deleting a page cascades to its doc_updates and page_snapshots rows',
      async () => {
        const tempPageId = randomUUID();
        await withWorkspaceTransaction(appPool, wsA, async (client) => {
          await client.query(
            'INSERT INTO pages (workspace_id, id, title, kind) VALUES ($1, $2, $3, $4)',
            [wsA, tempPageId, 'Temp cascade page', 'page'],
          );
          await client.query(
            'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3)',
            [wsA, tempPageId, Buffer.from([0x77])],
          );
          await client.query(
            'INSERT INTO page_snapshots (workspace_id, page_id, object_key, version, sha256) VALUES ($1, $2, $3, $4, $5)',
            [wsA, tempPageId, 'snapshots/temp/cascade/1', 1, 'fedcba9876543210'],
          );
          await client.query('DELETE FROM pages WHERE workspace_id = $1 AND id = $2', [
            wsA,
            tempPageId,
          ]);
        });

        assert.equal(
          await countRows(
            adminPoolA,
            'SELECT count(*)::int AS count FROM doc_updates WHERE page_id = $1',
            [tempPageId],
          ),
          0,
        );
        assert.equal(
          await countRows(
            adminPoolA,
            'SELECT count(*)::int AS count FROM page_snapshots WHERE page_id = $1',
            [tempPageId],
          ),
          0,
        );
      },
    );

    assert.deepEqual(poolErrors, [], 'unexpected idle-client/backend pool errors occurred');
  } finally {
    for (const pool of [...openPools]) {
      try {
        await pool.end();
      } catch {
        // best-effort close before dropping the throwaway database
      }
    }
    openPools.length = 0;
    try {
      if (createdDb) {
        await waitForZeroBackends(maintenancePool, testDb);
        await maintenancePool.query(`DROP DATABASE IF EXISTS "${testDb}" WITH (FORCE)`);
        const remaining = await maintenancePool.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM pg_database WHERE datname = $1',
          [testDb],
        );
        assert.equal(remaining.rows[0]?.count, 0, 'temporary test database must be dropped');
      }
    } finally {
      await maintenancePool.end();
    }
  }
});

test('snapshot log reader and snapshot pointer CAS over RLS', { timeout: 120_000 }, async () => {
  const snapshotDb = `notnote_it_${randomBytes(6).toString('hex')}`;
  assert.match(snapshotDb, /^notnote_it_[0-9a-f]{12}$/);
  const snapshotAdminUrl = withDatabaseName(adminBaseUrl, snapshotDb);
  const snapshotAppUrl = withDatabaseName(appBaseUrl, snapshotDb);
  const snapshotPoolErrors: Error[] = [];
  const snapshotOpenPools: Pool[] = [];
  const trackSnapshotPool = (config: { connectionString: string; max: number }): Pool => {
    const pool = new Pool(config);
    pool.on('error', (error: Error) => {
      snapshotPoolErrors.push(error);
    });
    snapshotOpenPools.push(pool);
    return pool;
  };

  const snapshotMaintenancePool = new Pool({ connectionString: adminBaseUrl, max: 1 });
  snapshotMaintenancePool.on('error', (error: Error) => {
    snapshotPoolErrors.push(error);
  });
  let createdSnapshotDb = false;

  try {
    await withDeadline(
      snapshotMaintenancePool.query(`CREATE DATABASE "${snapshotDb}" TEMPLATE template0`),
      30_000,
      'create snapshot temporary database',
    );
    createdSnapshotDb = true;

    const adminPool = trackSnapshotPool({ connectionString: snapshotAdminUrl, max: 2 });
    const appPool = trackSnapshotPool({ connectionString: snapshotAppUrl, max: 4 });
    assert.deepEqual(
      await withDeadline(applyMigrations(adminPool), 60_000, 'apply migrations on temp DB'),
      ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010'],
    );

    const wsA = randomUUID();
    const wsB = randomUUID();
    await adminPool.query(
      'INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3), ($4, $5, $6)',
      [
        wsA,
        'Snapshot Workspace A',
        `snap-a-${wsA.slice(0, 8)}`,
        wsB,
        'Snapshot Workspace B',
        `snap-b-${wsB.slice(0, 8)}`,
      ],
    );

    const pageA = await withWorkspaceTransaction(appPool, wsA, async (client) => {
      const inserted = await client.query<{ id: string }>(
        "INSERT INTO pages (workspace_id, title, kind) VALUES ($1, $2, 'page') RETURNING id",
        [wsA, 'Snapshot page A'],
      );
      const id = inserted.rows[0]?.id;
      assert.ok(id, 'page A id must be returned');
      return id;
    });
    await withWorkspaceTransaction(appPool, wsB, async (client) => {
      await client.query("INSERT INTO pages (workspace_id, title, kind) VALUES ($1, $2, 'page')", [
        wsB,
        'Snapshot page B',
      ]);
    });

    const payload1 = Uint8Array.from([0x11]);
    const payload2 = Uint8Array.from([0x21, 0x22]);
    const payload3 = Uint8Array.from([0x31, 0x32, 0x33]);
    const payload4 = Uint8Array.from([0x41, 0x42, 0x43, 0x44]);
    const payload5 = Uint8Array.from([0x51, 0x52, 0x53, 0x54, 0x55]);
    const seededPayloads: readonly Uint8Array[] = [
      payload1,
      payload2,
      payload3,
      payload4,
      payload5,
    ];
    await withWorkspaceTransaction(appPool, wsA, async (client) => {
      for (const payload of seededPayloads) {
        await client.query(
          'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3)',
          [wsA, pageA, payload],
        );
      }
    });

    const expectBytes = (actual: Uint8Array | undefined, expected: Uint8Array): void => {
      assert.ok(actual, 'chunk data must exist');
      assert.ok(actual instanceof Uint8Array);
      assert.deepEqual(Array.from(actual), Array.from(expected));
    };

    const firstBatch = await readPageUpdatesSince(appPool, wsA, pageA, 0, 2);
    assert.deepEqual(
      firstBatch.updates.map((chunk) => chunk.seq),
      ['1', '2'],
    );
    assert.equal(firstBatch.lastSeq, '2');
    expectBytes(firstBatch.updates[0]?.data, payload1);
    expectBytes(firstBatch.updates[1]?.data, payload2);

    const secondBatch = await readPageUpdatesSince(appPool, wsA, pageA, '2', 2);
    assert.deepEqual(
      secondBatch.updates.map((chunk) => chunk.seq),
      ['3', '4'],
    );
    assert.equal(secondBatch.lastSeq, '4');
    expectBytes(secondBatch.updates[0]?.data, payload3);
    expectBytes(secondBatch.updates[1]?.data, payload4);

    const lastBatch = await readPageUpdatesSince(appPool, wsA, pageA, '4', 2);
    assert.deepEqual(
      lastBatch.updates.map((chunk) => chunk.seq),
      ['5'],
    );
    assert.equal(lastBatch.lastSeq, '5');
    expectBytes(lastBatch.updates[0]?.data, payload5);

    const afterEnd = await readPageUpdatesSince(appPool, wsA, pageA, '5');
    assert.deepEqual(afterEnd, { updates: [], lastSeq: null });

    const crossWorkspaceBatch = await readPageUpdatesSince(appPool, wsB, pageA, 0, 10);
    assert.deepEqual(crossWorkspaceBatch, { updates: [], lastSeq: null });
    assert.equal(
      await countRows(
        adminPool,
        'SELECT count(*)::int AS count FROM doc_updates WHERE page_id = $1',
        [pageA],
      ),
      5,
      'reader is strictly read-only and appends never pinned explicit seq',
    );

    assert.equal(await getPageSnapshotPointer(appPool, wsA, pageA), null);
    const initialPointer = await savePageSnapshotPointer(appPool, wsA, pageA, {
      objectKey: 'snapshots/a/10',
      version: '10',
      sha256: 'a'.repeat(64),
    });
    assert.deepEqual(initialPointer, { applied: true, version: '10' });
    assert.deepEqual(await getPageSnapshotPointer(appPool, wsA, pageA), {
      objectKey: 'snapshots/a/10',
      version: '10',
      sha256: 'a'.repeat(64),
    });

    const equalVersion = await savePageSnapshotPointer(appPool, wsA, pageA, {
      objectKey: 'snapshots/a/10-equal',
      version: '10',
      sha256: 'a'.repeat(64),
    });
    assert.deepEqual(equalVersion, { applied: true, version: '10' });
    assert.deepEqual(await getPageSnapshotPointer(appPool, wsA, pageA), {
      objectKey: 'snapshots/a/10-equal',
      version: '10',
      sha256: 'a'.repeat(64),
    });

    const staleWrite = await savePageSnapshotPointer(appPool, wsA, pageA, {
      objectKey: 'snapshots/a/9-stale',
      version: '9',
      sha256: 'b'.repeat(64),
    });
    assert.deepEqual(staleWrite, { applied: false, version: '10' });
    assert.deepEqual(await getPageSnapshotPointer(appPool, wsA, pageA), {
      objectKey: 'snapshots/a/10-equal',
      version: '10',
      sha256: 'a'.repeat(64),
    });

    const hugeVersion = '9007199254740993';
    const bigAdvance = await savePageSnapshotPointer(appPool, wsA, pageA, {
      objectKey: 'snapshots/a/big',
      version: hugeVersion,
      sha256: 'c'.repeat(64),
    });
    assert.deepEqual(bigAdvance, { applied: true, version: hugeVersion });
    const bigPointer = await getPageSnapshotPointer(appPool, wsA, pageA);
    assert.deepEqual(bigPointer, {
      objectKey: 'snapshots/a/big',
      version: hugeVersion,
      sha256: 'c'.repeat(64),
    });
    assert.equal(bigPointer?.version, '9007199254740993');

    assert.equal(await getPageSnapshotPointer(appPool, wsB, pageA), null);
    assert.deepEqual(snapshotPoolErrors, [], 'no idle-client pool errors expected');
  } finally {
    const cleanupErrors: unknown[] = [];
    for (const pool of [...snapshotOpenPools].reverse()) {
      try {
        await withDeadline(pool.end(), 10_000, 'close snapshot pool');
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    snapshotOpenPools.length = 0;
    try {
      if (createdSnapshotDb) {
        await withDeadline(
          waitForZeroBackends(snapshotMaintenancePool, snapshotDb),
          15_000,
          'zero backends on snapshot DB before drop',
        );
        await withDeadline(
          snapshotMaintenancePool.query(`DROP DATABASE IF EXISTS "${snapshotDb}" WITH (FORCE)`),
          30_000,
          'drop snapshot temp database',
        );
        const remaining = await snapshotMaintenancePool.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM pg_database WHERE datname = $1',
          [snapshotDb],
        );
        assert.equal(remaining.rows[0]?.count, 0, 'snapshot temp database must be dropped');
      }
    } catch (error) {
      cleanupErrors.push(error);
    } finally {
      try {
        await withDeadline(
          snapshotMaintenancePool.end(),
          10_000,
          'close snapshot maintenance pool',
        );
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, 'snapshot integration cleanup failed');
    }
  }
});

test('page_ancestors closure audit over RLS', { timeout: 120_000 }, async () => {
  const closureDb = `notnote_it_${randomBytes(6).toString('hex')}`;
  assert.match(closureDb, /^notnote_it_[0-9a-f]{12}$/);
  const closureAdminUrl = withDatabaseName(adminBaseUrl, closureDb);
  const closureAppUrl = withDatabaseName(appBaseUrl, closureDb);
  const closurePoolErrors: Error[] = [];
  const closureOpenPools: Pool[] = [];
  const trackClosurePool = (config: { connectionString: string; max: number }): Pool => {
    const pool = new Pool(config);
    pool.on('error', (error: Error) => {
      closurePoolErrors.push(error);
    });
    closureOpenPools.push(pool);
    return pool;
  };

  const closureMaintenancePool = new Pool({ connectionString: adminBaseUrl, max: 1 });
  closureMaintenancePool.on('error', (error: Error) => {
    closurePoolErrors.push(error);
  });
  let createdClosureDb = false;

  try {
    await withDeadline(
      closureMaintenancePool.query(`CREATE DATABASE "${closureDb}" TEMPLATE template0`),
      30_000,
      'create closure audit temporary database',
    );
    createdClosureDb = true;

    const adminPool = trackClosurePool({ connectionString: closureAdminUrl, max: 2 });
    const appPool = trackClosurePool({ connectionString: closureAppUrl, max: 4 });
    assert.deepEqual(
      await withDeadline(applyMigrations(adminPool), 60_000, 'apply migrations on closure DB'),
      ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010'],
    );

    const roleRow = await appPool.query<{ current_user: string }>('SELECT current_user');
    assert.equal(roleRow.rows[0]?.current_user, 'notnote_app');

    const ws1 = randomUUID();
    const ws2 = randomUUID();
    await adminPool.query(
      'INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3), ($4, $5, $6)',
      [
        ws1,
        'Closure Workspace 1',
        `cl-w1-${ws1.slice(0, 8)}`,
        ws2,
        'Closure Workspace 2',
        `cl-w2-${ws2.slice(0, 8)}`,
      ],
    );

    const insertRootPage = async (ws: string, title: string): Promise<string> => {
      const res = await adminPool.query<{ id: string }>(
        "INSERT INTO pages (workspace_id, title, kind) VALUES ($1, $2, 'page') RETURNING id",
        [ws, title],
      );
      const id = res.rows[0]?.id;
      assert.ok(id, `${title} id must be returned`);
      return id;
    };
    const insertChildPage = async (
      ws: string,
      title: string,
      parentId: string,
    ): Promise<string> => {
      const res = await adminPool.query<{ id: string }>(
        "INSERT INTO pages (workspace_id, title, kind, parent_id) VALUES ($1, $2, 'page', $3) RETURNING id",
        [ws, title, parentId],
      );
      const id = res.rows[0]?.id;
      assert.ok(id, `${title} id must be returned`);
      return id;
    };
    const insertAncestor = async (
      ws: string,
      pageId: string,
      ancestorId: string,
      depth: number,
    ): Promise<void> => {
      await adminPool.query(
        'INSERT INTO page_ancestors (workspace_id, page_id, ancestor_id, depth) VALUES ($1, $2, $3, $4)',
        [ws, pageId, ancestorId, depth],
      );
    };
    const countW1Ancestors = (): Promise<number> =>
      countRows(
        adminPool,
        'SELECT count(*)::int AS count FROM page_ancestors WHERE workspace_id = $1',
        [ws1],
      );

    const aId = await insertRootPage(ws1, 'A root');
    const bId = await insertChildPage(ws1, 'B child', aId);
    const cId = await insertChildPage(ws1, 'C grandchild', bId);
    const dId = await insertRootPage(ws1, 'D extra root');
    await insertAncestor(ws1, bId, aId, 1);
    await insertAncestor(ws1, cId, bId, 1);
    await insertAncestor(ws1, cId, aId, 2);
    assert.equal(await countW1Ancestors(), 3, 'seeded W1 closure row count must be 3');

    const w2Root = await insertRootPage(ws2, 'W2 root');
    const w2Child = await insertChildPage(ws2, 'W2 child', w2Root);
    await insertAncestor(ws2, w2Child, w2Root, 1);

    const cleanW1 = await auditWorkspaceClosure(appPool, ws1);
    assert.deepEqual(cleanW1, {
      isConsistent: true,
      expectedCount: 3,
      actualCount: 3,
      missingCount: 0,
      extraCount: 0,
      missingSample: [],
      extraSample: [],
    });
    assert.deepEqual(await readClosureDelta(appPool, ws1), {
      expectedCount: 3,
      actualCount: 3,
      missing: [],
      extra: [],
      isConsistent: true,
    });

    const cleanW2 = await auditWorkspaceClosure(appPool, ws2);
    assert.deepEqual(cleanW2, {
      isConsistent: true,
      expectedCount: 1,
      actualCount: 1,
      missingCount: 0,
      extraCount: 0,
      missingSample: [],
      extraSample: [],
    });
    assert.equal(cleanW2.expectedCount, 1, 'W2 audit sees only W2 rows under RLS');

    await adminPool.query(
      'DELETE FROM page_ancestors WHERE workspace_id = $1 AND page_id = $2 AND ancestor_id = $3',
      [ws1, cId, aId],
    );
    const afterDelete = await auditWorkspaceClosure(appPool, ws1);
    assert.equal(afterDelete.isConsistent, false);
    assert.equal(afterDelete.missingCount, 1);
    assert.equal(afterDelete.extraCount, 0);
    assert.deepEqual(afterDelete.missingSample[0], {
      pageId: cId,
      ancestorId: aId,
      depth: 2,
    });
    assert.equal(
      await countW1Ancestors(),
      2,
      'audit must not mutate stored rows to fix missing edges',
    );
    const w2DuringDelete = await auditWorkspaceClosure(appPool, ws2);
    assert.equal(w2DuringDelete.isConsistent, true);
    assert.equal(w2DuringDelete.expectedCount, 1);

    await insertAncestor(ws1, cId, aId, 2);
    const afterRestore = await auditWorkspaceClosure(appPool, ws1);
    assert.equal(afterRestore.isConsistent, true);
    assert.equal(afterRestore.missingCount, 0);
    assert.equal(afterRestore.extraCount, 0);
    assert.equal(await countW1Ancestors(), 3);

    await insertAncestor(ws1, cId, dId, 3);
    const afterBogusInsert = await auditWorkspaceClosure(appPool, ws1);
    assert.equal(afterBogusInsert.isConsistent, false);
    assert.equal(afterBogusInsert.missingCount, 0);
    assert.equal(afterBogusInsert.extraCount, 1);
    assert.deepEqual(afterBogusInsert.extraSample[0], {
      pageId: cId,
      ancestorId: dId,
      depth: 3,
    });
    assert.equal(await countW1Ancestors(), 4, 'audit must not delete bogus stored rows itself');
    const w2DuringBogus = await auditWorkspaceClosure(appPool, ws2);
    assert.equal(w2DuringBogus.isConsistent, true);
    assert.equal(w2DuringBogus.extraCount, 0);

    await adminPool.query(
      'DELETE FROM page_ancestors WHERE workspace_id = $1 AND page_id = $2 AND ancestor_id = $3',
      [ws1, cId, dId],
    );
    const finalW1 = await auditWorkspaceClosure(appPool, ws1);
    assert.equal(finalW1.isConsistent, true);
    assert.equal(finalW1.expectedCount, 3);
    assert.equal(finalW1.actualCount, 3);
    assert.equal(finalW1.missingCount, 0);
    assert.equal(finalW1.extraCount, 0);
    assert.equal(await countW1Ancestors(), 3);
    const finalW2 = await auditWorkspaceClosure(appPool, ws2);
    assert.equal(finalW2.isConsistent, true);
    assert.equal(finalW2.expectedCount, 1);
    assert.deepEqual(closurePoolErrors, [], 'no idle-client pool errors expected');
  } finally {
    const cleanupErrors: unknown[] = [];
    for (const pool of [...closureOpenPools].reverse()) {
      try {
        await withDeadline(pool.end(), 10_000, 'close closure audit pool');
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    closureOpenPools.length = 0;
    try {
      if (createdClosureDb) {
        await withDeadline(
          waitForZeroBackends(closureMaintenancePool, closureDb),
          15_000,
          'zero backends on closure DB before drop',
        );
        await withDeadline(
          closureMaintenancePool.query(`DROP DATABASE IF EXISTS "${closureDb}" WITH (FORCE)`),
          30_000,
          'drop closure temporary database',
        );
        const remaining = await closureMaintenancePool.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM pg_database WHERE datname = $1',
          [closureDb],
        );
        assert.equal(remaining.rows[0]?.count, 0, 'closure temp database must be dropped');
      }
    } catch (error) {
      cleanupErrors.push(error);
    } finally {
      try {
        await withDeadline(closureMaintenancePool.end(), 10_000, 'close closure maintenance pool');
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, 'closure audit integration cleanup failed');
    }
  }
});

test('snapshot pointer CAS delete and list over RLS', { timeout: 120_000 }, async () => {
  const { listPageSnapshotPointers, compareAndDeletePageSnapshotPointer } =
    await import('../dist/index.js');

  const pruneDb = `notnote_it_${randomBytes(6).toString('hex')}`;
  assert.match(pruneDb, /^notnote_it_[0-9a-f]{12}$/);
  const pruneAdminUrl = withDatabaseName(adminBaseUrl, pruneDb);
  const pruneAppUrl = withDatabaseName(appBaseUrl, pruneDb);
  const prunePoolErrors: Error[] = [];
  const pruneOpenPools: Pool[] = [];
  const trackPrunePool = (config: { connectionString: string; max: number }): Pool => {
    const pool = new Pool(config);
    pool.on('error', (error: Error) => {
      prunePoolErrors.push(error);
    });
    pruneOpenPools.push(pool);
    return pool;
  };

  const pruneMaintenancePool = new Pool({ connectionString: adminBaseUrl, max: 1 });
  pruneMaintenancePool.on('error', (error: Error) => {
    prunePoolErrors.push(error);
  });
  let createdPruneDb = false;

  try {
    await withDeadline(
      pruneMaintenancePool.query(`CREATE DATABASE "${pruneDb}" TEMPLATE template0`),
      30_000,
      'create snapshot prune temporary database',
    );
    createdPruneDb = true;

    const adminPool = trackPrunePool({ connectionString: pruneAdminUrl, max: 2 });
    const appPool = trackPrunePool({ connectionString: pruneAppUrl, max: 4 });
    assert.deepEqual(
      await withDeadline(applyMigrations(adminPool), 60_000, 'apply migrations on prune DB'),
      ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010'],
    );

    const ws1 = randomUUID();
    const ws2 = randomUUID();
    const ws3 = randomUUID();
    await adminPool.query(
      'INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3), ($4, $5, $6), ($7, $8, $9)',
      [
        ws1,
        'Prune Workspace 1',
        `prune-w1-${ws1.slice(0, 8)}`,
        ws2,
        'Prune Workspace 2',
        `prune-w2-${ws2.slice(0, 8)}`,
        ws3,
        'Prune Workspace 3',
        `prune-w3-${ws3.slice(0, 8)}`,
      ],
    );

    const insertPage = async (ws: string, title: string): Promise<string> => {
      const res = await adminPool.query<{ id: string }>(
        "INSERT INTO pages (workspace_id, title, kind) VALUES ($1, $2, 'page') RETURNING id",
        [ws, title],
      );
      const id = res.rows[0]?.id;
      assert.ok(id, `${title} id must be returned`);
      return id;
    };
    const pageP1Id = await insertPage(ws1, 'Prune page P1');
    const pageP2Id = await insertPage(ws1, 'Prune page P2');
    const pageP2bId = await insertPage(ws2, 'Prune page P2b in W2');
    const pageP3aId = await insertPage(ws3, 'Prune page P3a in W3');
    const pageP3bId = await insertPage(ws3, 'Prune page P3b in W3');

    const p1Version = '9007199254740992';
    const p2Version = '9007199254740994';
    const w2Version = '7';
    const p3aVersion = '9';
    const p3bVersion = '10';
    const p1Key = `snapshots/w1/p1/${p1Version}`;
    const p2Key = `snapshots/w1/p2/${p2Version}`;
    const w2Key = `snapshots/w2/p2b/${w2Version}`;
    const p3aKey = `snapshots/w3/p3a/${p3aVersion}`;
    const p3bKey = `snapshots/w3/p3b/${p3bVersion}`;
    const p1Sha = '1'.repeat(64);
    const p2Sha = '2'.repeat(64);
    const w2Sha = '3'.repeat(64);
    const p3aSha = '4'.repeat(64);
    const p3bSha = '5'.repeat(64);

    await withWorkspaceTransaction(appPool, ws1, async (client) => {
      await client.query(
        'INSERT INTO page_snapshots (workspace_id, page_id, object_key, version, sha256) VALUES ($1, $2, $3, $4::bigint, $5)',
        [ws1, pageP1Id, p1Key, p1Version, p1Sha],
      );
      await client.query(
        'INSERT INTO page_snapshots (workspace_id, page_id, object_key, version, sha256) VALUES ($1, $2, $3, $4::bigint, $5)',
        [ws1, pageP2Id, p2Key, p2Version, p2Sha],
      );
    });
    await withWorkspaceTransaction(appPool, ws2, async (client) => {
      await client.query(
        'INSERT INTO page_snapshots (workspace_id, page_id, object_key, version, sha256) VALUES ($1, $2, $3, $4::bigint, $5)',
        [ws2, pageP2bId, w2Key, w2Version, w2Sha],
      );
    });
    await withWorkspaceTransaction(appPool, ws3, async (client) => {
      await client.query(
        'INSERT INTO page_snapshots (workspace_id, page_id, object_key, version, sha256) VALUES ($1, $2, $3, $4::bigint, $5)',
        [ws3, pageP3aId, p3aKey, p3aVersion, p3aSha],
      );
      await client.query(
        'INSERT INTO page_snapshots (workspace_id, page_id, object_key, version, sha256) VALUES ($1, $2, $3, $4::bigint, $5)',
        [ws3, pageP3bId, p3bKey, p3bVersion, p3bSha],
      );
    });

    const expectedP1Listed = {
      pageId: pageP1Id,
      objectKey: p1Key,
      version: p1Version,
      sha256: p1Sha,
    };
    const expectedP2Listed = {
      pageId: pageP2Id,
      objectKey: p2Key,
      version: p2Version,
      sha256: p2Sha,
    };

    const listW1 = await listPageSnapshotPointers(appPool, ws1);
    assert.equal(listW1.length, 2, 'W1 list returns exactly its two pointers');
    assert.deepEqual(listW1, [expectedP2Listed, expectedP1Listed]);
    assert.deepEqual(
      listW1.map((p) => p.version),
      [p2Version, p1Version],
      'numeric bigint version DESC sort, exact strings preserved',
    );

    const limitOneW1 = await listPageSnapshotPointers(appPool, ws1, 1);
    assert.equal(limitOneW1.length, 1);
    assert.deepEqual(limitOneW1, [expectedP2Listed]);
    assert.equal(limitOneW1[0]?.version, p2Version);

    const listW2 = await listPageSnapshotPointers(appPool, ws2);
    assert.equal(listW2.length, 1, 'RLS isolates W2 list to only W2 pointers');
    assert.deepEqual(listW2, [
      { pageId: pageP2bId, objectKey: w2Key, version: w2Version, sha256: w2Sha },
    ]);

    const expectedP3aListed = {
      pageId: pageP3aId,
      objectKey: p3aKey,
      version: p3aVersion,
      sha256: p3aSha,
    };
    const expectedP3bListed = {
      pageId: pageP3bId,
      objectKey: p3bKey,
      version: p3bVersion,
      sha256: p3bSha,
    };
    const listW3 = await listPageSnapshotPointers(appPool, ws3);
    assert.equal(listW3.length, 2, 'W3 list returns exactly its two pointers');
    assert.deepEqual(
      listW3,
      [expectedP3bListed, expectedP3aListed],
      'mixed-length bigint versions 10 and 9 sort numerically (10 before 9), never lexicographically',
    );
    assert.deepEqual(await listPageSnapshotPointers(appPool, ws3, 1), [expectedP3bListed]);

    const wrongDelete = await compareAndDeletePageSnapshotPointer(appPool, ws1, pageP1Id, '123');
    assert.deepEqual(wrongDelete, { deleted: false });
    const p1AfterWrong = await getPageSnapshotPointer(appPool, ws1, pageP1Id);
    assert.deepEqual(p1AfterWrong, {
      objectKey: p1Key,
      version: p1Version,
      sha256: p1Sha,
    });

    const crossDelete = await compareAndDeletePageSnapshotPointer(
      appPool,
      ws2,
      pageP1Id,
      p1Version,
    );
    assert.deepEqual(crossDelete, { deleted: false });
    assert.deepEqual(await getPageSnapshotPointer(appPool, ws1, pageP1Id), {
      objectKey: p1Key,
      version: p1Version,
      sha256: p1Sha,
    });
    assert.equal(await getPageSnapshotPointer(appPool, ws2, pageP1Id), null);
    assert.equal((await listPageSnapshotPointers(appPool, ws1)).length, 2);
    assert.equal((await listPageSnapshotPointers(appPool, ws2)).length, 1);

    const exactDelete = await compareAndDeletePageSnapshotPointer(
      appPool,
      ws1,
      pageP1Id,
      p1Version,
    );
    assert.deepEqual(exactDelete, { deleted: true });

    const listAfterExact = await listPageSnapshotPointers(appPool, ws1);
    assert.equal(listAfterExact.length, 1, 'W1 list drops to only P2 after exact CAS delete');
    assert.deepEqual(listAfterExact, [expectedP2Listed]);
    assert.equal(await getPageSnapshotPointer(appPool, ws1, pageP1Id), null);
    assert.deepEqual(await getPageSnapshotPointer(appPool, ws1, pageP2Id), {
      objectKey: p2Key,
      version: p2Version,
      sha256: p2Sha,
    });

    const repeatDelete = await compareAndDeletePageSnapshotPointer(
      appPool,
      ws1,
      pageP1Id,
      p1Version,
    );
    assert.deepEqual(repeatDelete, { deleted: false });
    assert.equal((await listPageSnapshotPointers(appPool, ws1)).length, 1);
    assert.equal((await listPageSnapshotPointers(appPool, ws2)).length, 1);
    assert.deepEqual(await listPageSnapshotPointers(appPool, ws3), [
      expectedP3bListed,
      expectedP3aListed,
    ]);
    assert.deepEqual(prunePoolErrors, [], 'no idle-client pool errors expected');
  } finally {
    const cleanupErrors: unknown[] = [];
    for (const pool of [...pruneOpenPools].reverse()) {
      try {
        await withDeadline(pool.end(), 10_000, 'close snapshot prune pool');
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    pruneOpenPools.length = 0;
    try {
      if (createdPruneDb) {
        await withDeadline(
          waitForZeroBackends(pruneMaintenancePool, pruneDb),
          15_000,
          'zero backends on snapshot prune DB before drop',
        );
        await withDeadline(
          pruneMaintenancePool.query(`DROP DATABASE IF EXISTS "${pruneDb}" WITH (FORCE)`),
          30_000,
          'drop snapshot prune temp database',
        );
        const remaining = await pruneMaintenancePool.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM pg_database WHERE datname = $1',
          [pruneDb],
        );
        assert.equal(remaining.rows[0]?.count, 0, 'snapshot prune temp database must be dropped');
      }
    } catch (error) {
      cleanupErrors.push(error);
    } finally {
      try {
        await withDeadline(
          pruneMaintenancePool.end(),
          10_000,
          'close snapshot prune maintenance pool',
        );
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, 'snapshot prune integration cleanup failed');
    }
  }
});

test('byte budget doc_updates reader over RLS', { timeout: 120_000 }, async () => {
  const budgetDb = `notnote_it_${randomBytes(6).toString('hex')}`;
  assert.match(budgetDb, /^notnote_it_[0-9a-f]{12}$/);
  const budgetAdminUrl = withDatabaseName(adminBaseUrl, budgetDb);
  const budgetAppUrl = withDatabaseName(appBaseUrl, budgetDb);
  const budgetPoolErrors: Error[] = [];
  const budgetOpenPools: Pool[] = [];
  const trackBudgetPool = (config: { connectionString: string; max: number }): Pool => {
    const pool = new Pool(config);
    pool.on('error', (error: Error) => {
      budgetPoolErrors.push(error);
    });
    budgetOpenPools.push(pool);
    return pool;
  };

  const budgetMaintenancePool = new Pool({ connectionString: adminBaseUrl, max: 1 });
  budgetMaintenancePool.on('error', (error: Error) => {
    budgetPoolErrors.push(error);
  });
  let createdBudgetDb = false;

  try {
    await withDeadline(
      budgetMaintenancePool.query(`CREATE DATABASE "${budgetDb}" TEMPLATE template0`),
      30_000,
      'create byte budget temporary database',
    );
    createdBudgetDb = true;

    const adminPool = trackBudgetPool({ connectionString: budgetAdminUrl, max: 2 });
    const appPool = trackBudgetPool({ connectionString: budgetAppUrl, max: 4 });
    assert.deepEqual(
      await withDeadline(applyMigrations(adminPool), 60_000, 'apply migrations on budget DB'),
      ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010'],
    );

    const w1 = randomUUID();
    const w2 = randomUUID();
    const p1 = randomUUID();
    const p2 = randomUUID();
    await adminPool.query(
      'INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3), ($4, $5, $6)',
      [
        w1,
        'Byte Budget Workspace 1',
        `budget-w1-${w1.slice(0, 8)}`,
        w2,
        'Byte Budget Workspace 2',
        `budget-w2-${w2.slice(0, 8)}`,
      ],
    );
    await adminPool.query(
      "INSERT INTO pages (workspace_id, id, title, kind) VALUES ($1, $2, $3, 'page'), ($4, $5, $6, 'page')",
      [w1, p1, 'Byte budget page P1', w2, p2, 'Byte budget page P2'],
    );

    await withWorkspaceTransaction(appPool, w1, async (client) => {
      for (let i = 1; i <= 12; i += 1) {
        const payload = new Uint8Array(50).fill(i);
        await client.query(
          'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3)',
          [w1, p1, payload],
        );
      }
    });
    await withWorkspaceTransaction(appPool, w2, async (client) => {
      const payload = new Uint8Array(50).fill(99);
      await client.query(
        'INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3)',
        [w2, p2, payload],
      );
    });

    const assertPayload = (data: Uint8Array | undefined, fill: number): void => {
      assert.ok(data, 'chunk data must exist');
      assert.equal(data.byteLength, 50);
      assert.deepEqual(
        Array.from(data),
        Array.from({ length: 50 }, () => fill),
      );
    };

    const first = await readPageUpdatesByByteBudget(appPool, w1, p1, 0, 120);
    assert.deepEqual(
      first.updates.map((item) => item.seq),
      ['1', '2'],
    );
    assert.equal(first.updates.length, 2);
    assert.equal(first.totalBytes, 100);
    assert.equal(first.nextAfterSeq, '2');
    assert.equal(first.scannedCount, 12);
    assert.equal(first.remainingInScanCount, 10);
    assert.equal(first.remainingInScanCount, first.scannedCount - 2);
    for (const item of first.updates) {
      assert.equal(item.byteLength, 50);
      assertPayload(item.data, Number(item.seq));
    }

    const second = await readPageUpdatesByByteBudget(appPool, w1, p1, '2', 1000);
    assert.deepEqual(
      second.updates.map((item) => item.seq),
      ['3', '4', '5', '6', '7', '8', '9', '10', '11', '12'],
    );
    assert.equal(second.totalBytes, 500);
    assert.equal(second.nextAfterSeq, '12');
    assert.equal(second.scannedCount, 10);
    assert.equal(second.remainingInScanCount, 0);
    for (const item of second.updates) {
      assert.equal(item.byteLength, 50);
      assertPayload(item.data, Number(item.seq));
    }

    const oversized = await readPageUpdatesByByteBudget(appPool, w1, p1, 0, 10);
    assert.deepEqual(oversized.updates, []);
    assert.equal(oversized.totalBytes, 0);
    assert.equal(oversized.nextAfterSeq, null);
    assert.equal(oversized.scannedCount, 12);
    assert.equal(oversized.remainingInScanCount, 12);

    const crossWorkspace = await readPageUpdatesByByteBudget(appPool, w2, p1, 0, 1000);
    assert.deepEqual(crossWorkspace.updates, []);
    assert.equal(crossWorkspace.totalBytes, 0);
    assert.equal(crossWorkspace.nextAfterSeq, null);
    assert.equal(crossWorkspace.scannedCount, 0);
    assert.equal(crossWorkspace.remainingInScanCount, 0);

    const w2Batch = await readPageUpdatesByByteBudget(appPool, w2, p2, 0, 1000);
    assert.deepEqual(
      w2Batch.updates.map((item) => item.seq),
      ['1'],
    );
    assert.equal(w2Batch.totalBytes, 50);
    assert.equal(w2Batch.nextAfterSeq, '1');

    assert.equal(
      await countRows(
        adminPool,
        'SELECT count(*)::int AS count FROM doc_updates WHERE page_id = $1',
        [p1],
      ),
      12,
      'reader is strictly read-only and never inserts into doc_updates',
    );
    assert.deepEqual(budgetPoolErrors, [], 'no idle-client pool errors expected');
  } finally {
    const cleanupErrors: unknown[] = [];
    for (const pool of [...budgetOpenPools].reverse()) {
      try {
        await withDeadline(pool.end(), 10_000, 'close byte budget pool');
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    budgetOpenPools.length = 0;
    try {
      if (createdBudgetDb) {
        await withDeadline(
          waitForZeroBackends(budgetMaintenancePool, budgetDb),
          15_000,
          'zero backends on byte budget DB before drop',
        );
        await withDeadline(
          budgetMaintenancePool.query(`DROP DATABASE IF EXISTS "${budgetDb}" WITH (FORCE)`),
          30_000,
          'drop byte budget temp database',
        );
        const remaining = await budgetMaintenancePool.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM pg_database WHERE datname = $1',
          [budgetDb],
        );
        assert.equal(remaining.rows[0]?.count, 0, 'byte budget temp database must be dropped');
      }
    } catch (error) {
      cleanupErrors.push(error);
    } finally {
      try {
        await withDeadline(
          budgetMaintenancePool.end(),
          10_000,
          'close byte budget maintenance pool',
        );
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, 'byte budget integration cleanup failed');
    }
  }
});

test('ancestor chain list over RLS', { timeout: 120_000 }, async () => {
  const { listAncestorIds } = await import('../dist/index.js');
  const { NotNoteError } = await import('@notnote/shared');

  const ancestryDb = `notnote_it_${randomBytes(6).toString('hex')}`;
  assert.match(ancestryDb, /^notnote_it_[0-9a-f]{12}$/);
  const ancestryAdminUrl = withDatabaseName(adminBaseUrl, ancestryDb);
  const ancestryAppUrl = withDatabaseName(appBaseUrl, ancestryDb);
  const ancestryPoolErrors: Error[] = [];
  const ancestryOpenPools: Pool[] = [];
  const trackAncestryPool = (config: { connectionString: string; max: number }): Pool => {
    const pool = new Pool(config);
    pool.on('error', (error: Error) => {
      ancestryPoolErrors.push(error);
    });
    ancestryOpenPools.push(pool);
    return pool;
  };

  const ancestryMaintenancePool = new Pool({ connectionString: adminBaseUrl, max: 1 });
  ancestryMaintenancePool.on('error', (error: Error) => {
    ancestryPoolErrors.push(error);
  });
  let createdAncestryDb = false;

  try {
    await withDeadline(
      ancestryMaintenancePool.query(`CREATE DATABASE "${ancestryDb}" TEMPLATE template0`),
      30_000,
      'create ancestry temporary database',
    );
    createdAncestryDb = true;

    const adminPool = trackAncestryPool({ connectionString: ancestryAdminUrl, max: 2 });
    const appPool = trackAncestryPool({ connectionString: ancestryAppUrl, max: 4 });
    assert.deepEqual(
      await withDeadline(applyMigrations(adminPool), 60_000, 'apply migrations on ancestry DB'),
      ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008', '0009', '0010'],
    );

    const roleResult = await appPool.query<{
      current_user: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>('SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
    assert.equal(roleResult.rows[0]?.current_user, 'notnote_app');
    assert.equal(roleResult.rows[0]?.rolsuper, false);
    assert.equal(roleResult.rows[0]?.rolbypassrls, false);

    const ws1 = randomUUID();
    const ws2 = randomUUID();
    await adminPool.query(
      'INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3), ($4, $5, $6)',
      [
        ws1,
        'Ancestry Workspace 1',
        `anc-w1-${ws1.slice(0, 8)}`,
        ws2,
        'Ancestry Workspace 2',
        `anc-w2-${ws2.slice(0, 8)}`,
      ],
    );

    const insertPage = async (
      ws: string,
      title: string,
      parentId: string | null,
    ): Promise<string> => {
      const res = await adminPool.query<{ id: string }>(
        "INSERT INTO pages (workspace_id, title, kind, parent_id) VALUES ($1, $2, 'page', $3) RETURNING id",
        [ws, title, parentId],
      );
      const id = res.rows[0]?.id;
      assert.ok(id, `${title} id must be returned`);
      return id;
    };

    const rootId = await insertPage(ws1, 'Root R', null);
    const midId = await insertPage(ws1, 'Middle M', rootId);
    const leafId = await insertPage(ws1, 'Leaf L', midId);
    const w2RootId = await insertPage(ws2, 'W2 root', null);

    const chain = await listAncestorIds(appPool, ws1, leafId);
    assert.deepEqual(
      chain,
      [rootId, midId],
      'leaf ancestors are root-first [R, M], excluding leaf',
    );
    assert.ok(
      chain.every((id) => typeof id === 'string' && id === id.toLowerCase()),
      'ancestor ids are lowercase strings',
    );
    assert.deepEqual(await listAncestorIds(appPool, ws1, midId), [rootId]);
    assert.deepEqual(await listAncestorIds(appPool, ws1, rootId), [], 'root page has no ancestors');

    const crossPageError = await listAncestorIds(appPool, ws2, leafId).then(
      () => {
        throw new Error('Expected cross-workspace listAncestorIds to reject');
      },
      (error: unknown) => error,
    );
    assert.ok(crossPageError instanceof NotNoteError);
    assert.equal(crossPageError.code, 'page_not_found');

    const reverseCrossError = await listAncestorIds(appPool, ws1, w2RootId).then(
      () => {
        throw new Error('Expected reverse cross-workspace listAncestorIds to reject');
      },
      (error: unknown) => error,
    );
    assert.ok(reverseCrossError instanceof NotNoteError);
    assert.equal(reverseCrossError.code, 'page_not_found');
    assert.deepEqual(
      await listAncestorIds(appPool, ws2, w2RootId),
      [],
      'W2 root is visible under W2 context (cross-workspace failure above was RLS hiding, not broken context)',
    );
    assert.deepEqual(ancestryPoolErrors, [], 'no idle-client pool errors expected');
  } finally {
    const cleanupErrors: unknown[] = [];
    for (const pool of [...ancestryOpenPools].reverse()) {
      try {
        await withDeadline(pool.end(), 10_000, 'close ancestry pool');
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    ancestryOpenPools.length = 0;
    try {
      if (createdAncestryDb) {
        await withDeadline(
          waitForZeroBackends(ancestryMaintenancePool, ancestryDb),
          15_000,
          'zero backends on ancestry DB before drop',
        );
        await withDeadline(
          ancestryMaintenancePool.query(`DROP DATABASE IF EXISTS "${ancestryDb}" WITH (FORCE)`),
          30_000,
          'drop ancestry temp database',
        );
        const remaining = await ancestryMaintenancePool.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM pg_database WHERE datname = $1',
          [ancestryDb],
        );
        assert.equal(remaining.rows[0]?.count, 0, 'ancestry temp database must be dropped');
      }
    } catch (error) {
      cleanupErrors.push(error);
    } finally {
      try {
        await withDeadline(
          ancestryMaintenancePool.end(),
          10_000,
          'close ancestry maintenance pool',
        );
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, 'ancestry integration cleanup failed');
    }
  }
});
