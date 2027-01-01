import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import {
  DUPLICATE_DATABASE_LIMIT_MESSAGE,
  MAX_DUPLICATE_DATABASE_ROWS,
  createPostgresDatabaseRowsStore,
} from '../dist/index.js';
import { countSql, withAccessServer } from './access-server.ts';
import type { AccessUser } from './access-server.ts';

export async function duplicateDatabaseSuite(t: TestContext): Promise<void> {
  await withAccessServer(async ({ ws, uid, adminPool, appPool, call }) => {
    const root = '/v1/workspaces/' + ws;
    const dbPath = root + '/databases';
    const dsPath = (ds: string) => root + '/data-sources/' + ds;
    const dupPath = (dbId: string) => dbPath + '/' + dbId + '/duplicate';
    const made = async (who: AccessUser, path: string, body: unknown) => {
      const r = await call(who, 'POST', path, body);
      assert.equal(r.status, 201, r.text);
      return r.json as Record<string, unknown>;
    };
    const ok = async (who: AccessUser, method: string, path: string, body?: unknown) => {
      const r = await call(who, method, path, body);
      assert.ok(r.status >= 200 && r.status < 300, `${method} ${path}: ${r.text}`);
      return r;
    };
    const stdProps = [
      { name: 'Name', type: 'title' },
      { name: 'Notes', type: 'text' },
      { name: 'Score', type: 'number', config: { format: 'idr' } },
      { name: 'Done', type: 'checkbox' },
      {
        name: 'Stage',
        type: 'select',
        config: {
          options: [
            { name: 'open', color: 'blue' },
            { name: 'done', color: 'green' },
          ],
        },
      },
      {
        name: 'Tags',
        type: 'multi_select',
        config: {
          options: [
            { name: 'a', color: 'red' },
            { name: 'b', color: 'yellow' },
          ],
        },
      },
      {
        name: 'State',
        type: 'status',
        config: {
          options: [
            { name: 'todo', color: 'gray' },
            { name: 'shipped', color: 'purple' },
          ],
        },
      },
      { name: 'Due', type: 'date' },
      { name: 'Link', type: 'url' },
      { name: 'Email', type: 'email' },
      { name: 'Phone', type: 'phone' },
    ];
    const stdValues = [
      {
        Name: 'One',
        Notes: 'first',
        Score: 12.5,
        Done: true,
        Stage: 'open',
        Tags: ['a', 'b'],
        State: 'todo',
        Due: '2026-01-02',
        Link: 'https://example.com/a',
        Email: 'one@example.com',
        Phone: '+62 812-3456',
      },
      {
        Name: 'Two',
        Notes: 'second',
        Score: 3,
        Done: false,
        Stage: 'done',
        Tags: ['b'],
        State: 'shipped',
        Due: '2026-02-03',
        Link: 'https://example.com/b',
        Email: 'two@example.com',
        Phone: '081234567',
      },
    ];

    await t.test(
      'copies schema, configs, rows, content and leaves the original unchanged',
      async () => {
        const db = await made('owner', dbPath, { title: 'Tasks', properties: stdProps });
        const dbId = String(db['id']);
        const ds = String(db['dataSourceId']);
        const rows: { id: string; pageId: string; values: Record<string, unknown> }[] = [];
        for (const values of stdValues) {
          const r = await made('owner', dsPath(ds) + '/rows', { values });
          rows.push({
            id: String(r['id']),
            pageId: String(r['pageId']),
            values: r['values'] as Record<string, unknown>,
          });
        }
        const sourcePageIds = rows.map((row) => row.pageId);
        for (const [index, row] of rows.entries()) {
          const update = Buffer.from(`pg-row-${index}`).toString('base64');
          await ok('owner', 'POST', root + '/pages/' + row.pageId + '/updates', { update });
        }
        await ok('owner', 'PUT', root + '/favorites/' + sourcePageIds[0]);
        await ok('owner', 'PUT', root + '/pages/' + sourcePageIds[0] + '/grants/' + uid.guest, {
          level: 'read',
        });
        const sourceBefore = await adminPool.query(
          'SELECT id, title, updated_at FROM databases WHERE id = $1',
          [dbId],
        );
        const propsBefore = await adminPool.query(
          'SELECT name, type, position, config FROM properties WHERE data_source_id = $1 ORDER BY position ASC',
          [ds],
        );
        const rowsBefore = await adminPool.query(
          'SELECT id, page_id, data_source_id, values, created_at, updated_at FROM rows WHERE data_source_id = $1 ORDER BY id ASC',
          [ds],
        );
        const pagesBefore = await adminPool.query(
          'SELECT id, title, kind, parent_id, trash_root_id, created_at, updated_at FROM pages WHERE id = ANY($1::uuid[]) ORDER BY id ASC',
          [sourcePageIds],
        );
        const updatesBefore = await adminPool.query(
          'SELECT page_id, seq, update FROM doc_updates WHERE page_id = ANY($1::uuid[]) ORDER BY page_id ASC, seq ASC',
          [sourcePageIds],
        );
        const sourceGet = await call('owner', 'GET', dbPath + '/' + dbId);

        const reply = await call('owner', 'POST', dupPath(dbId));
        assert.equal(reply.status, 201, reply.text);
        const copy = reply.json as Record<string, unknown>;
        assert.deepEqual(Object.keys(copy).sort(), [
          'copiedRows',
          'dataSourceId',
          'id',
          'properties',
          'skipped',
          'title',
        ]);
        assert.equal(copy['title'], 'Copy of Tasks');
        assert.equal(copy['copiedRows'], 2);
        assert.equal(copy['skipped'], 0);
        assert.notEqual(copy['id'], dbId);
        const newDs = String(copy['dataSourceId']);
        assert.notEqual(newDs, ds);
        assert.deepEqual(
          copy['properties'],
          (sourceGet.json as Record<string, unknown>)['properties'],
        );
        const fetched = await ok('owner', 'GET', dbPath + '/' + String(copy['id']));
        assert.deepEqual(fetched.json, {
          id: copy['id'],
          dataSourceId: copy['dataSourceId'],
          title: copy['title'],
          properties: copy['properties'],
        });
        const listed = await ok('owner', 'GET', dsPath(newDs) + '/rows');
        const copiedRows = (
          listed.json as { rows: { id: string; pageId: string; values: Record<string, unknown> }[] }
        ).rows;
        assert.equal(copiedRows.length, 2);
        const byName = (items: { values: Record<string, unknown> }[]) =>
          [...items]
            .sort((a, b) => String(a.values['Name']).localeCompare(String(b.values['Name'])))
            .map((item) => item.values);
        assert.deepEqual(byName(copiedRows), byName(rows));
        const copiedPageIds = copiedRows.map((row) => row.pageId);
        for (const copied of copiedRows) {
          const source = rows.find((row) => row.values['Name'] === copied.values['Name']);
          assert.ok(source !== undefined);
          assert.notEqual(copied.id, source.id);
          assert.notEqual(copied.pageId, source.pageId);
          const copiedUpdates = await adminPool.query(
            'SELECT seq, update FROM doc_updates WHERE page_id = $1 ORDER BY seq ASC',
            [copied.pageId],
          );
          const sourceUpdates = await adminPool.query(
            'SELECT seq, update FROM doc_updates WHERE page_id = $1 ORDER BY seq ASC',
            [source.pageId],
          );
          assert.deepEqual(
            copiedUpdates.rows.map((r) => Buffer.from(r.update as Buffer).toString('base64')),
            sourceUpdates.rows.map((r) => Buffer.from(r.update as Buffer).toString('base64')),
          );
          const apiUpdates = await ok(
            'owner',
            'GET',
            root + '/pages/' + copied.pageId + '/updates',
          );
          assert.equal(
            (apiUpdates.json as { updates: { update: string }[] }).updates[0]?.update,
            sourceUpdates.rows[0]?.update?.toString('base64'),
          );
        }
        const newPages = await adminPool.query(
          'SELECT id, title, kind, parent_id FROM pages WHERE id = ANY($1::uuid[]) ORDER BY id ASC',
          [copiedPageIds],
        );
        assert.deepEqual(newPages.rows.map((p) => [p.kind, p.parent_id]).sort(), [
          ['database_row', null],
          ['database_row', null],
        ]);
        for (const page of newPages.rows) {
          const name = copiedRows.find((row) => row.pageId === String(page.id))?.values['Name'];
          assert.equal(page.title, name);
        }
        for (const sql of [
          'SELECT count(*)::int AS c FROM pages WHERE parent_id = ANY($1::uuid[])',
          'SELECT count(*)::int AS c FROM page_ancestors WHERE page_id = ANY($1::uuid[])',
          'SELECT count(*)::int AS c FROM grants WHERE page_id = ANY($1::uuid[])',
          'SELECT count(*)::int AS c FROM page_favorites WHERE page_id = ANY($1::uuid[])',
          'SELECT count(*)::int AS c FROM comment_threads WHERE page_id = ANY($1::uuid[])',
          'SELECT count(*)::int AS c FROM comments WHERE thread_id IN (SELECT id FROM comment_threads WHERE page_id = ANY($1::uuid[]))',
        ]) {
          assert.equal(await countSql(adminPool, sql, [copiedPageIds]), 0, sql);
        }
        assert.equal(
          await countSql(
            adminPool,
            'SELECT count(*)::int AS c FROM grants WHERE database_id = $1',
            [String(copy['id'])],
          ),
          0,
        );
        assert.equal(
          await countSql(
            adminPool,
            'SELECT count(*)::int AS c FROM page_favorites WHERE page_id = $1',
            [sourcePageIds[0]],
          ),
          1,
        );
        assert.equal(
          await countSql(
            adminPool,
            'SELECT count(*)::int AS c FROM grants WHERE page_id = $1 AND user_id = $2',
            [sourcePageIds[0], uid.guest],
          ),
          1,
        );
        assert.deepEqual(
          (
            await adminPool.query('SELECT id, title, updated_at FROM databases WHERE id = $1', [
              dbId,
            ])
          ).rows,
          sourceBefore.rows,
        );
        assert.deepEqual(
          (
            await adminPool.query(
              'SELECT name, type, position, config FROM properties WHERE data_source_id = $1 ORDER BY position ASC',
              [ds],
            )
          ).rows,
          propsBefore.rows,
        );
        assert.deepEqual(
          (
            await adminPool.query(
              'SELECT id, page_id, data_source_id, values, created_at, updated_at FROM rows WHERE data_source_id = $1 ORDER BY id ASC',
              [ds],
            )
          ).rows,
          rowsBefore.rows,
        );
        assert.deepEqual(
          (
            await adminPool.query(
              'SELECT id, title, kind, parent_id, trash_root_id, created_at, updated_at FROM pages WHERE id = ANY($1::uuid[]) ORDER BY id ASC',
              [sourcePageIds],
            )
          ).rows,
          pagesBefore.rows,
        );
        assert.deepEqual(
          (
            await adminPool.query(
              'SELECT page_id, seq, update FROM doc_updates WHERE page_id = ANY($1::uuid[]) ORDER BY page_id ASC, seq ASC',
              [sourcePageIds],
            )
          ).rows,
          updatesBefore.rows,
        );
      },
    );

    await t.test('includeRows false copies only the schema', async () => {
      const db = await made('owner', dbPath, { title: 'SchemaOnly', properties: stdProps });
      const dbId = String(db['id']);
      const ds = String(db['dataSourceId']);
      await made('owner', dsPath(ds) + '/rows', { values: stdValues[0] });
      const reply = await call('owner', 'POST', dupPath(dbId), { includeRows: false });
      assert.equal(reply.status, 201, reply.text);
      const copy = reply.json as Record<string, unknown>;
      assert.equal(copy['title'], 'Copy of SchemaOnly');
      assert.equal(copy['copiedRows'], 0);
      assert.equal(copy['skipped'], 0);
      assert.deepEqual(copy['properties'], db['properties']);
      const rows = await ok('owner', 'GET', dsPath(String(copy['dataSourceId'])) + '/rows');
      assert.deepEqual(rows.json, { rows: [] });
      assert.equal(
        await countSql(adminPool, 'SELECT count(*)::int AS c FROM rows WHERE data_source_id = $1', [
          String(copy['dataSourceId']),
        ]),
        0,
      );
    });

    await t.test('enforces the 2,000 row limit before writing anything', async () => {
      const db = await made('owner', dbPath, {
        title: 'Big',
        properties: [
          { name: 'Name', type: 'title' },
          { name: 'N', type: 'number' },
        ],
      });
      const dbId = String(db['id']);
      const ds = String(db['dataSourceId']);
      const inserted = await adminPool.query(
        `WITH new_pages AS (
           INSERT INTO pages (workspace_id, id, title, kind)
           SELECT $1, gen_random_uuid(), 'r' || g, 'database_row'
           FROM generate_series(1, $2::int) AS g
           RETURNING id
         )
         INSERT INTO rows (workspace_id, data_source_id, page_id, values)
         SELECT $1, $3, id, jsonb_build_object('Name', 'r', 'N', 1) FROM new_pages
         RETURNING id, page_id`,
        [ws, MAX_DUPLICATE_DATABASE_ROWS + 1, ds],
      );
      assert.equal(inserted.rows.length, MAX_DUPLICATE_DATABASE_ROWS + 1);
      const dbCountBefore = await countSql(
        adminPool,
        'SELECT count(*)::int AS c FROM databases WHERE workspace_id = $1',
        [ws],
      );
      const refused = await call('owner', 'POST', dupPath(dbId));
      assert.deepEqual([refused.status, refused.code], [400, 'duplicate_limit_exceeded']);
      assert.deepEqual(refused.json, {
        error: {
          code: 'duplicate_limit_exceeded',
          message: DUPLICATE_DATABASE_LIMIT_MESSAGE,
        },
      });
      assert.equal(
        await countSql(
          adminPool,
          'SELECT count(*)::int AS c FROM databases WHERE workspace_id = $1',
          [ws],
        ),
        dbCountBefore,
      );
      await adminPool.query('DELETE FROM pages WHERE id = $1', [inserted.rows[0]?.page_id]);
      const store = createPostgresDatabaseRowsStore({ pool: appPool });
      const duplicateDatabase = store.duplicateDatabase;
      assert.ok(duplicateDatabase !== undefined);
      const result = await duplicateDatabase.call(store, uid.owner, ws, dbId);
      assert.equal(result.copiedRows, MAX_DUPLICATE_DATABASE_ROWS);
      assert.equal(result.skipped, 0);
      assert.equal(result.pageCopies.length, MAX_DUPLICATE_DATABASE_ROWS);
    });

    await t.test(
      'hides denied and trashed rows, checks access like reading, copies no grants',
      async () => {
        const db = await made('owner', dbPath, {
          title: 'Private',
          properties: [{ name: 'Name', type: 'title' }],
        });
        const dbId = String(db['id']);
        const ds = String(db['dataSourceId']);
        const visible = await made('owner', dsPath(ds) + '/rows', { values: { Name: 'visible' } });
        const hidden = await made('owner', dsPath(ds) + '/rows', { values: { Name: 'secret' } });
        const trashed = await made('owner', dsPath(ds) + '/rows', { values: { Name: 'gone' } });
        await adminPool.query(
          "INSERT INTO grants (workspace_id, page_id, user_id, level) VALUES ($1, $2, $3, 'none')",
          [ws, String(hidden['pageId']), uid.guest],
        );
        await adminPool.query(
          'UPDATE pages SET trash_root_id = id, trashed_at = now(), trashed_by = $2 WHERE id = $1',
          [String(trashed['pageId']), uid.owner],
        );
        const missing = randomUUID();
        await ok('owner', 'PUT', dbPath + '/' + dbId + '/grants/' + uid.guest, { level: 'none' });
        for (const path of [dbPath + '/' + dbId, dbPath + '/' + missing]) {
          const read = await call('guest', 'GET', path);
          const dup = await call('guest', 'POST', path + '/duplicate');
          assert.deepEqual([dup.status, dup.text], [read.status, read.text]);
          assert.equal(dup.status, 404);
        }
        const nonMember = await call('guest', 'POST', dupPath(missing));
        assert.deepEqual([nonMember.status, nonMember.code], [404, 'database_not_found']);
        await ok('owner', 'PUT', dbPath + '/' + dbId + '/grants/' + uid.guest, { level: 'read' });
        const reply = await call('guest', 'POST', dupPath(dbId));
        assert.equal(reply.status, 201, reply.text);
        const copy = reply.json as Record<string, unknown>;
        assert.equal(copy['copiedRows'], 1);
        assert.equal(copy['skipped'], 2);
        const rows = await ok('guest', 'GET', dsPath(String(copy['dataSourceId'])) + '/rows');
        const copiedRows = (rows.json as { rows: { values: Record<string, unknown> }[] }).rows;
        assert.deepEqual(
          copiedRows.map((r) => r.values),
          [{ Name: 'visible' }],
        );
        const copiedPageId = String(copiedRows[0]?.pageId);
        assert.notEqual(copiedPageId, visible['pageId']);
        assert.equal(
          await countSql(adminPool, 'SELECT count(*)::int AS c FROM grants WHERE page_id = $1', [
            copiedPageId,
          ]),
          0,
        );
        assert.equal(
          await countSql(
            adminPool,
            'SELECT count(*)::int AS c FROM doc_updates WHERE page_id = $1',
            [copiedPageId],
          ),
          0,
        );
        assert.equal(
          await countSql(
            adminPool,
            'SELECT count(*)::int AS c FROM rows WHERE data_source_id = $1',
            [ds],
          ),
          3,
        );
      },
    );

    await t.test('copies relation links and formula/rollup configs', async () => {
      const target = await made('owner', dbPath, {
        title: 'Targets',
        properties: [{ name: 'Name', type: 'title' }],
      });
      const targetDs = String(target['dataSourceId']);
      const targetRow = await made('owner', dsPath(targetDs) + '/rows', {
        values: { Name: 'target' },
      });
      const source = await made('owner', dbPath, {
        title: 'Source',
        properties: [
          { name: 'Name', type: 'title' },
          {
            name: 'Ref',
            type: 'relation',
            config: { dataSourceId: targetDs, limit: 'one' },
          },
          {
            name: 'Count',
            type: 'rollup',
            config: { relation: 'Ref', property: 'Name', function: 'count_values' },
          },
          { name: 'Formula', type: 'formula', config: { expression: 'prop("Name")' } },
        ],
      });
      const sourceDs = String(source['dataSourceId']);
      const sourceRow = await made('owner', dsPath(sourceDs) + '/rows', {
        values: { Name: 'row', Ref: [targetRow['id']] },
      });
      const reply = await call('owner', 'POST', dupPath(String(source['id'])));
      assert.equal(reply.status, 201, reply.text);
      const copy = reply.json as Record<string, unknown>;
      assert.deepEqual(copy['properties'], source['properties']);
      const listed = await ok('owner', 'GET', dsPath(String(copy['dataSourceId'])) + '/rows');
      const copied = (listed.json as { rows: { id: string; values: Record<string, unknown> }[] })
        .rows;
      assert.equal(copied.length, 1);
      assert.deepEqual(copied[0]?.values['Ref'], {
        items: [{ rowId: targetRow['id'], title: 'target' }],
        hiddenCount: 0,
      });
      assert.deepEqual(copied[0]?.values['Count'], { type: 'number', value: 1 });
      assert.deepEqual(copied[0]?.values['Formula'], { type: 'text', value: 'row' });
      const sourceLinks = await adminPool.query(
        'SELECT property_id, source_row_id, target_row_id, position FROM relations WHERE source_row_id = $1',
        [String(sourceRow['id'])],
      );
      const copiedLinks = await adminPool.query(
        'SELECT property_id, source_row_id, target_row_id, position FROM relations WHERE source_row_id = $1',
        [String(copied[0]?.id)],
      );
      assert.equal(copiedLinks.rows.length, 1);
      assert.notEqual(copiedLinks.rows[0]?.property_id, sourceLinks.rows[0]?.property_id);
      assert.equal(copiedLinks.rows[0]?.target_row_id, targetRow['id']);
      assert.equal(sourceLinks.rows.length, 1);
    });

    await t.test('does not copy links to target rows hidden from the caller', async () => {
      const target = await made('owner', dbPath, {
        title: 'HiddenTargets',
        properties: [{ name: 'Name', type: 'title' }],
      });
      const targetDs = String(target['dataSourceId']);
      const shown = await made('owner', dsPath(targetDs) + '/rows', { values: { Name: 'shown' } });
      const pageHidden = await made('owner', dsPath(targetDs) + '/rows', {
        values: { Name: 'page-hidden' },
      });
      const trashed = await made('owner', dsPath(targetDs) + '/rows', {
        values: { Name: 'trashed' },
      });
      const source = await made('owner', dbPath, {
        title: 'HiddenLinks',
        properties: [
          { name: 'Name', type: 'title' },
          { name: 'Ref', type: 'relation', config: { dataSourceId: targetDs } },
        ],
      });
      const sourceDs = String(source['dataSourceId']);
      const sourceRow = await made('owner', dsPath(sourceDs) + '/rows', {
        values: { Name: 'row', Ref: [shown['id'], pageHidden['id'], trashed['id']] },
      });
      await adminPool.query(
        "INSERT INTO grants (workspace_id, page_id, user_id, level) VALUES ($1, $2, $3, 'none')",
        [ws, String(pageHidden['pageId']), uid.guest],
      );
      await adminPool.query(
        'UPDATE pages SET trash_root_id = id, trashed_at = now(), trashed_by = $2 WHERE id = $1',
        [String(trashed['pageId']), uid.owner],
      );
      const reply = await call('guest', 'POST', dupPath(String(source['id'])));
      assert.equal(reply.status, 201, reply.text);
      const copy = reply.json as Record<string, unknown>;
      const listed = await ok('guest', 'GET', dsPath(String(copy['dataSourceId'])) + '/rows');
      const copiedRows = (
        listed.json as { rows: { id: string; values: Record<string, unknown> }[] }
      ).rows;
      assert.equal(copiedRows.length, 1);
      const copied = copiedRows[0];
      assert.ok(copied !== undefined);
      assert.deepEqual(copied.values['Ref'], {
        items: [{ rowId: shown['id'], title: 'shown' }],
        hiddenCount: 0,
      });
      const copiedLinks = await adminPool.query(
        'SELECT target_row_id FROM relations WHERE workspace_id = $1 AND source_row_id = $2 ORDER BY position ASC',
        [ws, copied.id],
      );
      assert.deepEqual(
        copiedLinks.rows.map((r) => String(r.target_row_id)),
        [String(shown['id'])],
      );
      const sourceLinks = await adminPool.query(
        'SELECT target_row_id FROM relations WHERE workspace_id = $1 AND source_row_id = $2 ORDER BY position ASC',
        [ws, String(sourceRow['id'])],
      );
      assert.equal(sourceLinks.rows.length, 3);
    });

    await t.test('copies high-precision JSONB numbers without rounding', async () => {
      const db = await made('owner', dbPath, {
        title: 'Precise',
        properties: [
          { name: 'Name', type: 'title' },
          { name: 'Amount', type: 'number' },
        ],
      });
      const dbId = String(db['id']);
      const ds = String(db['dataSourceId']);
      const row = await made('owner', dsPath(ds) + '/rows', {
        values: { Name: 'precise', Amount: 1 },
      });
      const raw = '{"Name":"precise","Amount":123456789012345678901234567890.5}';
      await adminPool.query('UPDATE rows SET values = $2::jsonb WHERE id = $1', [
        String(row['id']),
        raw,
      ]);
      const sourceRaw = String(
        (
          await adminPool.query('SELECT values::text AS raw FROM rows WHERE id = $1', [
            String(row['id']),
          ])
        ).rows[0]?.raw,
      );
      assert.ok(sourceRaw.includes('123456789012345678901234567890.5'));
      const reply = await call('owner', 'POST', dupPath(dbId));
      assert.equal(reply.status, 201, reply.text);
      const copy = reply.json as Record<string, unknown>;
      assert.equal(copy['copiedRows'], 1);
      const copied = await adminPool.query(
        'SELECT values::text AS raw FROM rows WHERE data_source_id = $1',
        [String(copy['dataSourceId'])],
      );
      assert.equal(copied.rows.length, 1);
      assert.equal(copied.rows[0]?.raw, sourceRaw);
      assert.ok(String(copied.rows[0]?.raw).includes('123456789012345678901234567890.5'));
      assert.equal(String(copied.rows[0]?.raw).includes('1.2345678901234568e+29'), false);
      const sourceAfter = await adminPool.query(
        'SELECT values::text AS raw FROM rows WHERE id = $1',
        [String(row['id'])],
      );
      assert.equal(sourceAfter.rows[0]?.raw, sourceRaw);
    });

    await t.test('concurrent duplicates and row edits finish without deadlocks', async () => {
      const db = await made('owner', dbPath, {
        title: 'Concurrent',
        properties: [
          { name: 'Name', type: 'title' },
          { name: 'N', type: 'number' },
        ],
      });
      const dbId = String(db['id']);
      const ds = String(db['dataSourceId']);
      const row = await made('owner', dsPath(ds) + '/rows', {
        values: { Name: 'first', N: 1 },
      });
      const rowPath = dsPath(ds) + '/rows/' + String(row['id']);
      const [a, b, edit] = await Promise.all([
        call('owner', 'POST', dupPath(dbId)),
        call('owner', 'POST', dupPath(dbId)),
        call('owner', 'PATCH', rowPath, { values: { Name: 'edited' } }),
      ]);
      assert.equal(a.status, 201, a.text);
      assert.equal(b.status, 201, b.text);
      assert.equal(edit.status, 200, edit.text);
      assert.notEqual(
        (a.json as Record<string, unknown>)['id'],
        (b.json as Record<string, unknown>)['id'],
      );
      assert.equal((a.json as Record<string, unknown>)['copiedRows'], 1);
      assert.equal((b.json as Record<string, unknown>)['copiedRows'], 1);
      const original = await ok('owner', 'GET', rowPath);
      assert.equal((original.json as { values: Record<string, unknown> }).values['Name'], 'edited');
      const [c, d] = await Promise.all([
        call('owner', 'POST', dupPath(dbId)),
        call('owner', 'POST', dupPath(dbId)),
      ]);
      assert.deepEqual([c.status, d.status], [201, 201]);
    });
  });
}
