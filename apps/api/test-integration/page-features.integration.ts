import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { applyMigrations, auditWorkspaceClosure } from '@notnote/db-engine';
import { Pool } from 'pg';
import {
  createApiServer,
  createPostgresDatabaseRowsStore,
  createPostgresPageUpdatesStore,
  createPostgresWorkspacePageStore,
} from '../dist/index.js';
import { runEmptyTrashCases } from '../test/empty-trash-cases.ts';
import { runPageFeatureCases, type FeatureCall } from '../test/page-feature-cases.ts';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') throw new Error(`${name} must be set`);
  return value;
}
const inDatabase = (base: string, database: string) =>
  Object.assign(new URL(base), { pathname: `/${database}` }).href;

/** Each must return no rows; together they say that the trash and the tree fit together. */
const BROKEN_STATES = {
  'a visible page below a trashed one':
    'SELECT c.id FROM pages c JOIN pages p ON p.workspace_id = c.workspace_id AND p.id = c.parent_id WHERE c.trash_root_id IS NULL AND p.trash_root_id IS NOT NULL',
  'a hidden page whose entry is gone or restored':
    'SELECT c.id FROM pages c LEFT JOIN pages r ON r.workspace_id = c.workspace_id AND r.id = c.trash_root_id WHERE c.trash_root_id IS NOT NULL AND r.trash_root_id IS DISTINCT FROM r.id',
  'a hidden page that its entry does not contain':
    'SELECT c.id FROM pages c WHERE c.trash_root_id <> c.id AND NOT EXISTS (SELECT 1 FROM page_ancestors a WHERE a.workspace_id = c.workspace_id AND a.page_id = c.id AND a.ancestor_id = c.trash_root_id)',
} as const;

test('page features over Postgres RLS', { timeout: 300_000 }, async (t) => {
  const database = `notnote_api_features_it_${randomBytes(6).toString('hex')}`;
  const adminUrl = requireEnv('DATABASE_ADMIN_URL');
  const maintenance = new Pool({ connectionString: adminUrl, max: 1 });
  await maintenance.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
  const adminPool = new Pool({ connectionString: inDatabase(adminUrl, database), max: 4 });
  const pool = new Pool({
    connectionString: inDatabase(requireEnv('DATABASE_URL'), database),
    max: 12,
  });
  const failures: unknown[] = [];
  // Dropping the database can still end connections that the pools are closing.
  for (const each of [adminPool, pool]) each.on('error', (error) => failures.push(error));
  const server = createApiServer({
    store: createPostgresWorkspacePageStore({ pool, adminPool }),
    pageUpdatesStore: createPostgresPageUpdatesStore({ pool }),
    databaseRowsStore: createPostgresDatabaseRowsStore({ pool }),
    onError: (error) => failures.push(error),
  });
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await Promise.all([pool.end(), adminPool.end()]);
    await maintenance.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await maintenance.end();
  });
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
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  const call: FeatureCall = async (user, method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: { authorization: `Bearer stub:${user}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, json: text === '' ? null : (JSON.parse(text) as unknown) };
  };
  const [owner, member, outsider] = [randomUUID(), randomUUID(), randomUUID()] as const;

  /** The status, and the error code if there is one. */
  const code = async (user: string, method: string, path: string, body?: unknown) => {
    const { status, json } = await call(user, method, path, body);
    if (status < 400) return String(status);
    const { error } = json as { error: string | { code: string } };
    return `${status} ${typeof error === 'string' ? error : error.code}`;
  };
  const ok = async <T>(user: string, method: string, path: string, body?: unknown): Promise<T> => {
    const { status, json } = await call(user, method, path, body);
    assert.ok(status < 300, `${method} ${path}: ${status} ${JSON.stringify(json)}`);
    return json as T;
  };
  const workspace = async (slug: string): Promise<string> => {
    const { id } = await ok<{ id: string }>(owner, 'POST', '/v1/workspaces', { name: slug, slug });
    await ok(owner, 'POST', `/v1/workspaces/${id}/members`, { userId: member });
    return id;
  };
  const make = async (ws: string, title: string, parentId: string | null = null) =>
    (
      await ok<{ id: string }>(owner, 'POST', `/v1/workspaces/${ws}/pages`, {
        title,
        parentId,
      })
    ).id;
  const page = (id: string, action = '') => `/v1/pages/${id}${action}`;
  const assertSound = async (ws: string, label: string) => {
    for (const [name, sql] of Object.entries(BROKEN_STATES))
      assert.deepEqual((await adminPool.query(sql)).rows, [], `${label}: ${name}`);
    const closure = await auditWorkspaceClosure(pool, ws);
    assert.ok(closure.isConsistent, `${label}: closure ${JSON.stringify(closure)}`);
    assert.deepEqual(failures, [], `${label}: no internal errors`);
  };

  await t.test('tells the same story as the in-memory store', async () => {
    await runPageFeatureCases(call, { owner, member, outsider }, (actual, expected, label) =>
      assert.deepEqual(actual, expected, label),
    );
    const { rows } = await adminPool.query<{ id: string }>('SELECT id FROM workspaces');
    for (const { id } of rows) await assertSound(id, 'story');
  });

  await t.test('rows are hidden with a trashed folder and come back', async () => {
    const ws = await workspace('trash-rows');
    const base = `/v1/workspaces/${ws}`;
    const folder = await make(ws, 'Folder');
    const db = await ok<{ id: string; dataSourceId: string }>(owner, 'POST', `${base}/databases`, {
      title: 'Tasks',
      properties: [{ name: 'Name', type: 'title' }],
    });
    const source = `${base}/data-sources/${db.dataSourceId}`;
    const rows: { id: string; pageId: string }[] = [];
    for (const Name of ['inside', 'also inside', 'outside'])
      rows.push(await ok(owner, 'POST', `${source}/rows`, { values: { Name } }));
    const [inside, alsoInside, outside] = rows;
    assert.ok(inside && alsoInside && outside);
    for (const row of [inside, alsoInside])
      await ok(owner, 'PATCH', page(row.pageId), { parentId: folder });
    const below = await make(ws, 'Below a row', inside.pageId);
    const view = await ok<{ id: string }>(owner, 'POST', `${source}/views`, { name: 'All' });
    const listed = async (user: string) => {
      const lists = [
        await ok<{ rows: { id: string }[] }>(user, 'GET', `${source}/rows`),
        await ok<{ rows: { id: string }[] }>(user, 'GET', `${source}/rows?limit=2`),
        await ok<{ rows: { id: string }[] }>(user, 'POST', `${source}/rows/query`, {
          filters: [],
          sorts: [],
          limit: 50,
          offset: 0,
        }),
        await ok<{ rows: { id: string }[] }>(user, 'GET', `${source}/views/${view.id}/rows`),
      ];
      const counts = [
        await ok<{ count: number }>(user, 'POST', `${source}/rows/count`, {}),
        await ok<{ count: number }>(user, 'GET', `${source}/views/${view.id}/rows/count`),
      ];
      return [...lists.map((list) => list.rows.length), ...counts.map(({ count }) => count)];
    };
    const everyRow = [3, 2, 3, 3, 3, 3];
    const onlyOutside = [1, 1, 1, 1, 1, 1];
    assert.deepEqual(await listed(owner), everyRow);
    const stored = async () =>
      (
        await adminPool.query(
          'SELECT r.id, r.values, p.title, p.trash_root_id FROM rows r JOIN pages p ON p.workspace_id = r.workspace_id AND p.id = r.page_id WHERE r.workspace_id = $1 ORDER BY r.id',
          [ws],
        )
      ).rows;

    assert.equal(
      await code(owner, 'POST', page(inside.pageId, '/trash')),
      '409 row_page_not_trashable',
    );
    assert.equal(await code(owner, 'POST', page(folder, '/trash')), '204');
    // An own grant on the row page does not open the trash.
    await adminPool.query(
      "INSERT INTO grants (workspace_id, page_id, user_id, level) VALUES ($1, $2, $3, 'manage')",
      [ws, inside.pageId, member],
    );
    const inTrash = await stored();
    for (const user of [owner, member]) {
      assert.deepEqual(await listed(user), onlyOutside);
      for (const row of [inside, alsoInside]) {
        const path = `${source}/rows/${row.id}`;
        assert.equal(await code(user, 'GET', path), '404 row_not_found');
        assert.equal(
          await code(user, 'PATCH', path, { values: { Name: 'x' } }),
          '404 row_not_found',
        );
        assert.equal(await code(user, 'DELETE', path), '404 row_not_found');
        assert.equal(await code(user, 'POST', `${path}/duplicate`), '404 row_not_found');
        // The visible row comes first, so a bulk change must also be undone for it.
        for (const [action, body] of [
          [
            'update',
            { items: [outside, row].map(({ id }) => ({ rowId: id, values: { Name: 'x' } })) },
          ],
          ['delete', { rowIds: [outside.id, row.id] }],
        ] as const)
          assert.deepEqual(await call(user, 'POST', `${source}/bulk-rows/${action}`, body), {
            status: 404,
            json: { error: { code: 'row_not_found', message: 'Row not found', index: 1 } },
          });
        assert.equal(
          await code(user, 'PATCH', page(row.pageId), { title: 'x' }),
          '404 page_not_found',
        );
      }
      assert.equal(await code(user, 'PATCH', page(below), { title: 'x' }), '404 page_not_found');
      assert.equal(await code(user, 'GET', `${source}/rows/${outside.id}`), '200');
    }
    assert.deepEqual(await stored(), inTrash, 'no row was changed, deleted or copied');
    // A column change reaches hidden rows too, so that they fit when they come back.
    await ok(owner, 'PATCH', `${source}/properties/Name`, { name: 'Title' });
    assert.equal(await code(owner, 'POST', page(folder, '/restore')), '200');
    assert.deepEqual(
      (await ok<{ values: object }>(owner, 'GET', `${source}/rows/${inside.id}`)).values,
      { Title: 'inside' },
    );
    assert.deepEqual(await listed(owner), everyRow);

    // The rows go along, so the caller needs `edit` on their database as well, here and for good.
    await ok(owner, 'PUT', `${base}/pages/${alsoInside.pageId}/grants/${member}`, {
      level: 'manage',
    });
    const onDatabase = (level: string) =>
      ok(owner, 'PUT', `${base}/databases/${db.id}/grants/${member}`, { level });
    const live = await stored();
    for (const level of ['none', 'read', 'comment']) {
      await onDatabase(level);
      assert.equal(await code(member, 'POST', page(folder, '/trash')), '403 forbidden', level);
    }
    assert.deepEqual(await stored(), live, 'a refused deletion hides nothing');
    assert.deepEqual(await ok(owner, 'GET', `${base}/trash`), { pages: [] });
    await onDatabase('edit');
    assert.equal(await code(member, 'POST', page(folder, '/trash')), '204');
    await onDatabase('read');
    assert.equal(await code(member, 'DELETE', page(folder, '?permanent=true')), '403 forbidden');
    await onDatabase('edit');
    assert.equal(await code(member, 'DELETE', page(folder, '?permanent=true')), '204');
    assert.deepEqual(await listed(owner), onlyOutside);
    const left = await adminPool.query('SELECT id FROM rows WHERE workspace_id = $1', [ws]);
    assert.deepEqual(left.rows, [{ id: outside.id }]);

    // A child in the trash keeps its row from being deleted, just like every child.
    const child = await make(ws, 'Child', outside.pageId);
    await ok(owner, 'POST', page(child, '/trash'));
    assert.equal(
      await code(owner, 'DELETE', `${source}/rows/${outside.id}`),
      '409 page_has_children',
    );

    // Only the rows that this deletion hides count, not those that are in the trash already.
    const shelf = await make(ws, 'Shelf');
    const box = await make(ws, 'Box', shelf);
    await ok(owner, 'PATCH', page(outside.pageId), { parentId: box });
    await onDatabase('read');
    assert.equal(await code(member, 'POST', page(shelf, '/trash')), '403 forbidden');
    await ok(owner, 'POST', page(box, '/trash'));
    assert.equal(await code(member, 'POST', page(shelf, '/trash')), '204');
    await assertSound(ws, 'rows');
  });

  const lockWaiters = async (): Promise<number> => {
    const { rows } = await maintenance.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock' AND state = 'active'",
      [database],
    );
    return rows[0]?.count ?? 0;
  };
  /**
   * Holds the workspace lock until every request waits for it, so they are certain to overlap and run
   * in the given order.
   */
  const queued = async (ws: string, requests: readonly (() => Promise<string>)[]) => {
    const holder = await adminPool.connect();
    const running: Promise<string>[] = [];
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [ws]);
      for (const request of requests) {
        running.push(request());
        for (let i = 0, waiting = 0; waiting < running.length; i += 1) {
          assert.ok(i < 400, 'the request must wait for the workspace lock');
          await new Promise((resolve) => setTimeout(resolve, 5));
          waiting = await lockWaiters();
        }
      }
    } finally {
      await holder.query('COMMIT');
      holder.release();
    }
    return Promise.all(running);
  };

  await t.test('trash against concurrent changes, in both orders', async () => {
    const ws = await workspace('trash-races');
    const base = `/v1/workspaces/${ws}`;
    const missing = '404 page_not_found';
    type Tree = { top: string; mid: string; leaf: string; other: string };
    const races: readonly {
      readonly name: string;
      readonly prepare?: (tree: Tree) => Promise<unknown>;
      readonly trash: (tree: Tree) => Promise<string>;
      readonly change: (tree: Tree) => Promise<string>;
      /** Results of trash and change when the trash comes first, and when the change does. */
      readonly trashFirst: readonly [string, string];
      readonly changeFirst: readonly [string, string];
    }[] = [
      {
        name: 'rename below it',
        trash: ({ top }) => code(owner, 'POST', page(top, '/trash')),
        change: ({ leaf }) => code(owner, 'PATCH', page(leaf), { title: 'New' }),
        trashFirst: ['204', missing],
        changeFirst: ['204', '200'],
      },
      {
        name: 'content update below it',
        trash: ({ top }) => code(owner, 'POST', page(top, '/trash')),
        change: ({ leaf }) =>
          code(owner, 'POST', `${base}/pages/${leaf}/updates`, { update: 'AQI=' }),
        // It was allowed before the deletion, so it is stored and comes back with the page.
        trashFirst: ['204', '201'],
        changeFirst: ['204', '201'],
      },
      {
        name: 'move out of it',
        trash: ({ top }) => code(owner, 'POST', page(top, '/trash')),
        change: ({ mid, other }) => code(owner, 'PATCH', page(mid), { parentId: other }),
        trashFirst: ['204', missing],
        changeFirst: ['204', '200'],
      },
      {
        name: 'move into it',
        trash: ({ top }) => code(owner, 'POST', page(top, '/trash')),
        change: ({ mid, other }) => code(owner, 'PATCH', page(other), { parentId: mid }),
        trashFirst: ['204', '400 invalid_parent'],
        changeFirst: ['204', '200'],
      },
      {
        name: 'new child below it',
        trash: ({ top }) => code(owner, 'POST', page(top, '/trash')),
        change: ({ leaf }) =>
          code(owner, 'POST', `${base}/pages`, { title: 'Child', parentId: leaf }),
        trashFirst: ['204', '400 invalid_parent'],
        changeFirst: ['204', '201'],
      },
      {
        name: 'restore of a child',
        prepare: ({ mid }) => ok(owner, 'POST', page(mid, '/trash')),
        trash: ({ top }) => code(owner, 'POST', page(top, '/trash')),
        change: ({ mid }) => code(owner, 'POST', page(mid, '/restore')),
        trashFirst: ['204', '200'],
        changeFirst: ['204', '200'],
      },
      {
        name: 'trash of the parent',
        trash: ({ mid }) => code(owner, 'POST', page(mid, '/trash')),
        change: ({ top }) => code(owner, 'POST', page(top, '/trash')),
        trashFirst: ['204', '204'],
        changeFirst: [missing, '204'],
      },
      {
        name: 'the same trash',
        trash: ({ top }) => code(owner, 'POST', page(top, '/trash')),
        change: ({ top }) => code(member, 'POST', page(top, '/trash')),
        trashFirst: ['204', missing],
        changeFirst: [missing, '204'],
      },
      {
        name: 'favorite below it',
        trash: ({ top }) => code(owner, 'POST', page(top, '/trash')),
        change: ({ leaf }) => code(owner, 'PUT', `${base}/favorites/${leaf}`),
        trashFirst: ['204', missing],
        changeFirst: ['204', '204'],
      },
      {
        name: 'a revocation',
        trash: ({ top }) => code(member, 'POST', page(top, '/trash')),
        change: ({ top }) =>
          code(owner, 'PUT', `${base}/pages/${top}/grants/${member}`, { level: 'edit' }),
        trashFirst: ['204', missing],
        changeFirst: ['403 forbidden', '200'],
      },
      {
        name: 'restore against deletion for good',
        prepare: ({ top }) => ok(owner, 'POST', page(top, '/trash')),
        trash: ({ top }) => code(owner, 'DELETE', page(top, '?permanent=true')),
        change: ({ top }) => code(member, 'POST', page(top, '/restore')),
        trashFirst: ['204', missing],
        changeFirst: ['409 page_not_in_trash', '200'],
      },
    ];
    for (const race of races)
      for (const trashFirst of [true, false]) {
        const label = `${race.name}, ${trashFirst ? 'trash' : 'change'} first`;
        const top = await make(ws, 'Top');
        const mid = await make(ws, 'Mid', top);
        const tree = {
          top,
          mid,
          leaf: await make(ws, 'Leaf', mid),
          other: await make(ws, 'Other'),
        };
        await race.prepare?.(tree);
        const requests = [() => race.trash(tree), () => race.change(tree)];
        const results = await queued(ws, trashFirst ? requests : requests.reverse());
        assert.deepEqual(
          trashFirst ? results : results.reverse(),
          trashFirst ? race.trashFirst : race.changeFirst,
          label,
        );
        await assertSound(ws, label);
      }
    // A restore that waited for the deletion of its parent went to the root.
    const { rows } = await adminPool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM pages WHERE workspace_id = $1 AND title = 'Mid' AND parent_id IS NULL AND trash_root_id IS NULL",
      [ws],
    );
    assert.equal(rows[0]?.count, 1);
  });

  await t.test('many random changes at once leave a sound tree', async () => {
    const ws = await workspace('trash-random');
    const base = `/v1/workspaces/${ws}`;
    const ids: string[] = [];
    for (let i = 0; i < 24; i += 1)
      ids.push(await make(ws, `P${i}`, i < 4 ? null : (ids[Math.floor(i / 3)] ?? null)));
    // A fixed sequence, so that a failure can be repeated.
    let seed = 7;
    const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    const pick = () => ids[next(ids.length)] ?? '';
    const change = async (user: string): Promise<string> => {
      const [id, target, kind] = [pick(), pick(), next(12)];
      if (kind < 4) return code(user, 'POST', page(id, '/trash'));
      if (kind < 8) return code(user, 'POST', page(id, '/restore'));
      if (kind < 10) return code(user, 'PATCH', page(id), { parentId: target });
      if (kind < 11) return code(user, 'POST', `${base}/pages`, { title: 'New', parentId: target });
      return code(user, 'DELETE', page(id, '?permanent=true'));
    };
    const seen = new Set<string>();
    for (let round = 0; round < 12; round += 1) {
      const users = Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? owner : member));
      for (const result of await Promise.all(users.map(change))) seen.add(result);
      await assertSound(ws, `round ${round}`);
    }
    for (const result of ['200', '201', '204', '404 page_not_found', '409 page_not_in_trash'])
      assert.ok(seen.has(result), `${result} in ${[...seen].join(', ')}`);
    assert.ok(![...seen].some((result) => result.startsWith('5')), [...seen].join(', '));
  });

  await t.test('a row edit and a deletion for good do not deadlock', async () => {
    const ws = await workspace('trash-row-edits');
    const base = `/v1/workspaces/${ws}`;
    const db = await ok<{ dataSourceId: string }>(owner, 'POST', `${base}/databases`, {
      title: 'Tasks',
      properties: [{ name: 'Name', type: 'title' }],
    });
    const source = `${base}/data-sources/${db.dataSourceId}`;
    const folder = await make(ws, 'Folder');
    const row = await ok<{ id: string; pageId: string }>(owner, 'POST', `${source}/rows`, {
      values: { Name: 'x' },
    });
    await ok(owner, 'PATCH', page(row.pageId), { parentId: folder });
    await ok(owner, 'POST', page(folder, '/trash'));

    // An edit that passed its checks before the page went to the trash: it has the row and still
    // needs the page. A deletion that took the page first would wait for the row, and both hang.
    const edit = await adminPool.connect();
    let deletion: Promise<string> | undefined;
    try {
      await edit.query('BEGIN');
      await edit.query('SELECT id FROM rows WHERE id = $1 FOR UPDATE', [row.id]);
      deletion = code(owner, 'DELETE', page(folder, '?permanent=true'));
      for (let waiting = 0; waiting < 1; waiting = await lockWaiters())
        await new Promise((resolve) => setTimeout(resolve, 5));
      await edit.query("UPDATE pages SET title = 'edited' WHERE id = $1", [row.pageId]);
    } finally {
      await edit.query('COMMIT');
      edit.release();
    }
    assert.equal(await deletion, '204');
    assert.equal(await code(owner, 'GET', `${source}/rows/${row.id}`), '404 row_not_found');
    await assertSound(ws, 'row edits');
  });

  await t.test('a large subtree fits in one transaction', async () => {
    const ws = await workspace('trash-large');
    const root = await make(ws, 'Large');
    const size = 4_000;
    // Ten children per page, with the closure, one block and two grants for each page.
    await adminPool.query(
      `WITH RECURSIVE numbered AS (
         SELECT n, gen_random_uuid() AS id FROM generate_series(1, $3::int) AS n
       ), tree AS (
         SELECT n, id, CASE WHEN n <= 10 THEN $2::uuid ELSE (SELECT p.id FROM numbered p WHERE p.n = (numbered.n - 1) / 10) END AS parent_id FROM numbered
       )
       INSERT INTO pages (workspace_id, id, title, parent_id) SELECT $1::uuid, id, 'P' || n, parent_id FROM tree`,
      [ws, root, size],
    );
    await adminPool.query(
      `INSERT INTO page_ancestors (workspace_id, page_id, ancestor_id, depth)
       WITH RECURSIVE up AS (
         SELECT id AS page_id, parent_id AS ancestor_id, 1 AS depth FROM pages WHERE workspace_id = $1 AND parent_id IS NOT NULL
         UNION ALL
         SELECT up.page_id, p.parent_id, up.depth + 1 FROM up JOIN pages p ON p.workspace_id = $1 AND p.id = up.ancestor_id WHERE p.parent_id IS NOT NULL
       ) SELECT $1, page_id, ancestor_id, depth FROM up`,
      [ws],
    );
    await adminPool.query(
      "INSERT INTO blocks (workspace_id, page_id, type) SELECT workspace_id, id, 'paragraph' FROM pages WHERE workspace_id = $1",
      [ws],
    );
    await adminPool.query(
      "INSERT INTO grants (workspace_id, page_id, user_id, level) SELECT p.workspace_id, p.id, u.id, 'manage' FROM pages p CROSS JOIN unnest($2::uuid[]) AS u (id) WHERE p.workspace_id = $1",
      [ws, [owner, member]],
    );
    await adminPool.query('ANALYZE grants');
    // What `grants_page_fk` runs for each deleted page. Without the index it reads all these grants.
    const cascade = await adminPool.query<{ 'QUERY PLAN': string }>(
      'EXPLAIN DELETE FROM ONLY grants WHERE workspace_id = $1 AND page_id = $2',
      [ws, root],
    );
    assert.match(cascade.rows.map((row) => row['QUERY PLAN']).join('\n'), /grants_page_idx/);
    const timed = async (label: string, run: () => Promise<string>, expected: string) => {
      const start = performance.now();
      assert.equal(await run(), expected, label);
      const ms = Math.round(performance.now() - start);
      t.diagnostic(`${label} with ${size} pages and ${2 * size} grants: ${ms} ms`);
      assert.ok(ms < 30_000, `${label} took ${ms} ms`);
    };
    const visible = async () =>
      (await ok<unknown[]>(owner, 'GET', `/v1/workspaces/${ws}/pages`)).length;
    await timed('trash', () => code(owner, 'POST', page(root, '/trash')), '204');
    assert.equal(await visible(), 0);
    await timed('restore', () => code(owner, 'POST', page(root, '/restore')), '200');
    assert.equal(await visible(), size + 1);

    const parent = await make(ws, 'Parent');
    await adminPool.query(
      'INSERT INTO page_ancestors (workspace_id, page_id, ancestor_id, depth) SELECT $1::uuid, $2::uuid, $3::uuid, 1 UNION ALL SELECT $1, page_id, $3, depth + 1 FROM page_ancestors WHERE workspace_id = $1 AND ancestor_id = $2',
      [ws, root, parent],
    );
    await adminPool.query('UPDATE pages SET parent_id = $3 WHERE workspace_id = $1 AND id = $2', [
      ws,
      root,
      parent,
    ]);
    for (const id of [root, parent])
      assert.equal(await code(owner, 'POST', page(id, '/trash')), '204');
    await timed('restore to the root', () => code(owner, 'POST', page(root, '/restore')), '200');
    await assertSound(ws, 'large');
    await ok(owner, 'POST', page(root, '/trash'));
    await timed(
      'delete for good',
      () => code(owner, 'DELETE', page(root, '?permanent=true')),
      '204',
    );
    await assertSound(ws, 'large, deleted');
    const left = await adminPool.query(
      'SELECT (SELECT count(*)::int FROM pages WHERE workspace_id = $1) AS pages, (SELECT count(*)::int FROM blocks WHERE workspace_id = $1) AS blocks, (SELECT count(*)::int FROM grants WHERE workspace_id = $1) AS grants',
      [ws],
    );
    assert.deepEqual(left.rows, [{ pages: 1, blocks: 0, grants: 0 }]);
  });

  await t.test('empty trash story over Postgres RLS', async () => {
    await runEmptyTrashCases(call, { owner, member, outsider }, (a, e, label) =>
      assert.deepEqual(a, e, label),
    );
    const { rows } = await adminPool.query<{ id: string }>('SELECT id FROM workspaces');
    for (const { id } of rows) await assertSound(id, 'empty trash story');
  });

  await t.test('empty trash row database edit and hidden skips', async () => {
    const ws = await workspace('empty-row-dbs');
    const base = `/v1/workspaces/${ws}`;
    const path = `${base}/trash/empty`;
    const db = await ok<{ id: string; dataSourceId: string }>(owner, 'POST', `${base}/databases`, {
      title: 'Tasks',
      properties: [{ name: 'Name', type: 'title' }],
    });
    const source = `${base}/data-sources/${db.dataSourceId}`;
    const mkRow = (name: string) =>
      ok<{ id: string; pageId: string }>(owner, 'POST', `${source}/rows`, {
        values: { Name: name },
      });
    const [folderA, folderB] = [await make(ws, 'Folder A'), await make(ws, 'Folder B')];
    const rowA = await mkRow('A');
    const rowB = await mkRow('B');
    const outside = await mkRow('Outside');
    for (const [row, folder] of [
      [rowA, folderA],
      [rowB, folderB],
    ] as const) {
      await ok(owner, 'PATCH', page(row.pageId), { parentId: folder });
      // Row pages need explicit manage plus database edit, as in deleteTrashedPage.
      await ok(owner, 'PUT', `${base}/pages/${row.pageId}/grants/${member}`, { level: 'manage' });
      await ok(owner, 'POST', page(folder, '/trash'));
    }
    const onDatabase = (level: string) =>
      ok(owner, 'PUT', `${base}/databases/${db.id}/grants/${member}`, { level });
    const emptyJson = async (user: string) => {
      const r = await call(user, 'POST', path);
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return r;
    };

    await onDatabase('read');
    const skipped = await emptyJson(member);
    assert.deepEqual(skipped.json, { deleted: 0, skipped: 2 });
    const raw = JSON.stringify(skipped.json);
    for (const id of [folderA, folderB, rowA.pageId, rowB.pageId]) assert.ok(!raw.includes(id), id);
    const listed = (await ok<{ pages: { id: string }[] }>(owner, 'GET', `${base}/trash`)).pages.map(
      (p) => p.id,
    );
    assert.deepEqual(
      [...listed].sort(),
      [folderA, folderB].sort(),
      'both skipped folders stay whole',
    );
    assert.equal(
      (await adminPool.query('SELECT id FROM rows WHERE workspace_id = $1', [ws])).rows.length,
      3,
    );

    await onDatabase('edit');
    assert.deepEqual((await emptyJson(member)).json, { deleted: 2, skipped: 0 });
    assert.deepEqual((await emptyJson(owner)).json, { deleted: 0, skipped: 0 });
    const leftRows = await adminPool.query('SELECT id FROM rows WHERE workspace_id = $1', [ws]);
    assert.deepEqual(leftRows.rows, [{ id: outside.id }], 'only outside row remains');
    assert.equal(await code(owner, 'GET', `${source}/rows/${outside.id}`), '200');
    await assertSound(ws, 'empty with row databases');
  });

  await t.test('empty trash counts nested and non-manageable entries once', async () => {
    const ws = await workspace('empty-entry-counts');
    const base = `/v1/workspaces/${ws}`;
    const path = `${base}/trash/empty`;
    const outer = await make(ws, 'Outer');
    const nested = await make(ws, 'Nested', outer);
    const denied = await make(ws, 'Denied entry');
    await ok(owner, 'PUT', `${base}/pages/${denied}/grants/${member}`, { level: 'edit' });
    for (const id of [nested, outer, denied]) await ok(owner, 'POST', page(id, '/trash'));

    const memberEmpty = await call(member, 'POST', path);
    assert.equal(memberEmpty.status, 200, JSON.stringify(memberEmpty.json));
    assert.deepEqual(memberEmpty.json, { deleted: 2, skipped: 1 });
    const raw = JSON.stringify(memberEmpty.json);
    for (const id of [outer, nested, denied]) assert.ok(!raw.includes(id), id);
    assert.deepEqual(
      await adminPool
        .query('SELECT id FROM pages WHERE workspace_id = $1', [ws])
        .then((r) => r.rows),
      [{ id: denied }],
      'nested entry removed with top, non-manageable entry left behind',
    );
    assert.deepEqual(await ok(member, 'GET', `${base}/trash`), { pages: [] });
    assert.deepEqual(await call(member, 'POST', path).then((r) => r.json), {
      deleted: 0,
      skipped: 1,
    });
    assert.deepEqual(await ok(owner, 'POST', path), { deleted: 1, skipped: 0 });
    assert.deepEqual(await ok(owner, 'POST', path), { deleted: 0, skipped: 0 });
    await assertSound(ws, 'empty entry counts');
  });

  await t.test('empty trash mid-way failure atomicity', async () => {
    const ws = await workspace('empty-mid-failure');
    const base = `/v1/workspaces/${ws}`;
    const path = `${base}/trash/empty`;
    const ok1 = await make(ws, 'OK1');
    await make(ws, 'OK1 child', ok1);
    const bad = await make(ws, 'Bad');
    const badKid = await make(ws, 'Bad child', bad);
    const later = await make(ws, 'Later');
    await make(ws, 'Later child', later);
    for (const id of [ok1, bad, later]) await ok(owner, 'POST', page(id, '/trash'));
    // newest first: ok1 (3s), bad (2s), later (1s)
    await adminPool.query(
      "UPDATE pages SET trashed_at = CASE id WHEN $2 THEN '2026-03-01T00:00:03Z'::timestamptz WHEN $3 THEN '2026-03-01T00:00:02Z'::timestamptz WHEN $4 THEN '2026-03-01T00:00:01Z'::timestamptz ELSE trashed_at END WHERE workspace_id = $1 AND trash_root_id = id",
      [ws, ok1, bad, later],
    );
    const fn = `empty_trash_fail_${randomBytes(4).toString('hex')}`;
    await adminPool.query(`
      CREATE FUNCTION public.${fn}() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF OLD.id = '${badKid}'::uuid THEN RAISE EXCEPTION 'forced trash abort'; END IF;
        RETURN OLD;
      END;
      $fn$;
      CREATE TRIGGER ${fn} BEFORE DELETE ON public.pages FOR EACH ROW EXECUTE FUNCTION public.${fn}();
    `);
    try {
      const failed = await call(owner, 'POST', path);
      assert.equal(failed.status, 500, JSON.stringify(failed.json));
      const body = failed.json as { error: { code: string; message: string } };
      assert.equal(body.error.code, 'trash_empty_failed');
      assert.match(body.error.message, /forced trash abort/);
      assert.match(body.error.message, /1 deleted and 0 skipped/);
      assert.equal(body.error.message.includes(badKid), false, 'counts, not page IDs, in message');
    } finally {
      await adminPool.query(
        `DROP TRIGGER IF EXISTS ${fn} ON public.pages; DROP FUNCTION IF EXISTS public.${fn}();`,
      );
    }
    const remaining = await adminPool.query<{ id: string; trash_root_id: string | null }>(
      'SELECT id, trash_root_id FROM pages WHERE workspace_id = $1',
      [ws],
    );
    const byId = new Map(remaining.rows.map((row) => [row.id, row.trash_root_id]));
    assert.equal(byId.has(ok1), false, 'already-finished top stayed deleted');
    assert.equal(byId.get(bad), bad, 'failing top not half-deleted');
    assert.equal(byId.get(badKid), bad, 'failing child still in trash with root');
    assert.equal(byId.size, 4, 'later tops not deleted after error');
    assert.equal(byId.has(later), true, 'later top still present');
    assert.deepEqual(await ok(owner, 'POST', path), { deleted: 2, skipped: 0 });
    assert.deepEqual(await ok(owner, 'POST', path), { deleted: 0, skipped: 0 });
    await assertSound(ws, 'empty after injected failure');
  });

  await t.test('empty trash counts what a concurrent restore leaves in the trash', async () => {
    const ws = await workspace('empty-restore');
    const base = `/v1/workspaces/${ws}`;
    const listed = async () =>
      (await ok<{ pages: { id: string }[] }>(owner, 'GET', `${base}/trash`)).pages.map((p) => p.id);
    const live = async () =>
      (await ok<{ id: string }[]>(owner, 'GET', `${base}/pages`)).map((p) => p.id);
    /** Empties the trash and runs `change` after the trash was read, before the first deletion. */
    const emptyWhile = async (change: () => Promise<unknown>) => {
      let connections = 0;
      const store = createPostgresWorkspacePageStore({
        adminPool,
        pool: new Proxy(pool, {
          get(target, key) {
            if (key !== 'connect') {
              const value: unknown = Reflect.get(target, key, target);
              return typeof value === 'function' ? value.bind(target) : value;
            }
            return async () => {
              connections += 1;
              if (connections === 2) await change();
              return target.connect();
            };
          },
        }),
      });
      const result = await store.emptyTrash?.(owner, ws);
      assert.ok(connections >= 2, 'the change ran between reading and deleting');
      return result;
    };
    const nestedEntries = async () => {
      const parent = await make(ws, 'Parent');
      const child = await make(ws, 'Child', parent);
      await ok(owner, 'POST', page(child, '/trash'));
      await ok(owner, 'POST', page(parent, '/trash'));
      return { parent, child };
    };

    const first = await nestedEntries();
    assert.deepEqual(
      await emptyWhile(() => ok(owner, 'POST', page(first.parent, '/restore'))),
      { deleted: 1, skipped: 0 },
      'the child is still an entry of the trash, so it is deleted on its own',
    );
    assert.deepEqual(await listed(), []);
    assert.deepEqual(await live(), [first.parent]);
    assert.equal(await code(owner, 'POST', page(first.child, '/restore')), '404 page_not_found');
    assert.deepEqual(await ok(owner, 'POST', `${base}/trash/empty`), { deleted: 0, skipped: 0 });

    const second = await nestedEntries();
    assert.deepEqual(
      await emptyWhile(() => ok(owner, 'POST', page(second.child, '/restore'))),
      { deleted: 1, skipped: 0 },
      'a restored child is not in the trash, so it is not skipped',
    );
    assert.deepEqual(await listed(), []);
    assert.deepEqual((await live()).sort(), [first.parent, second.child].sort());
    await assertSound(ws, 'empty while restoring');
  });

  await t.test('empty trash no deadlock with moves and grants', async () => {
    const ws = await workspace('empty-lock-order');
    const base = `/v1/workspaces/${ws}`;
    const path = `${base}/trash/empty`;
    const trashed = await make(ws, 'ToEmpty');
    const mover = await make(ws, 'Mover');
    const dest = await make(ws, 'Dest');
    await ok(owner, 'POST', page(trashed, '/trash'));
    const results = await queued(ws, [
      () => code(owner, 'POST', path),
      () => code(owner, 'PATCH', page(mover), { parentId: dest }),
      () => code(owner, 'PUT', `${base}/pages/${mover}/grants/${member}`, { level: 'read' }),
    ]);
    assert.deepEqual(results, ['200', '200', '200']);

    // Race real overlapping requests against moves, grants, trashes and restores without a held lock.
    const ids: string[] = [];
    for (let i = 0; i < 24; i += 1)
      ids.push(await make(ws, `Stress${i}`, i < 4 ? null : (ids[i % 4] ?? null)));
    const statuses: number[] = [];
    for (let round = 0; round < 8; round += 1) {
      const jobs: Promise<{ status: number }>[] = [];
      for (let i = 0; i < 20; i += 1) {
        const id = ids[(round * 7 + i * 3) % ids.length] ?? '';
        const target = ids[(round * 5 + i * 2 + 1) % ids.length] ?? '';
        const who = i % 2 === 0 ? owner : member;
        const setLevel = (level: string) =>
          call(owner, 'PUT', `${base}/pages/${id}/grants/${member}`, { level });
        if (i % 5 === 0) jobs.push(call(who, 'POST', path));
        else if (i % 5 === 1) jobs.push(call(who, 'PATCH', page(id), { parentId: target }));
        else if (i % 5 === 2) jobs.push(setLevel('edit'));
        else if (i % 5 === 3) jobs.push(setLevel('manage'));
        else jobs.push(call(who, 'POST', page(id, '/trash')));
      }
      // Restores of parents (the first four pages) and of their children.
      for (const id of [ids[round % 4], ids[4 + round * 2], ids[5 + round * 2]])
        jobs.push(call(owner, 'POST', page(id ?? '', '/restore')));
      for (const settled of await Promise.all(jobs)) statuses.push(settled.status);
      await assertSound(ws, `empty race round ${round}`);
    }
    assert.equal(statuses.length, 184);
    assert.deepEqual(
      statuses.filter((s) => s >= 500),
      [],
      'no 5xx or deadlock errors',
    );
    assert.equal(await code(owner, 'POST', path), '200');
    assert.deepEqual(await ok(owner, 'POST', path), { deleted: 0, skipped: 0 });
    assert.deepEqual(await ok(owner, 'GET', `${base}/trash`), { pages: [] });
    await assertSound(ws, 'after empty race');
  });
});
