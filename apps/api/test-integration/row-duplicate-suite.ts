import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { COPY_OF_TITLES, COPY_PROPS, COPY_VALUES } from '../test/row-duplicate-cases.ts';
import { countSql, withAccessServer } from './access-server.ts';
import type { AccessUser } from './access-server.ts';

type Row = { id: string; pageId: string; values: Record<string, unknown> };
type DuplicateReply = {
  created: { rowId: string; pageId: string }[];
  skipped: number;
  failures: { rowId: string; reason: string }[];
};

export async function duplicateRowsSuite(t: TestContext): Promise<void> {
  await withAccessServer(async ({ ws, uid, adminPool, call }) => {
    const root = '/v1/workspaces/' + ws;
    const dbPath = root + '/databases';
    const dsPath = (ds: string) => root + '/data-sources/' + ds;
    const made = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
      const r = await call('owner', 'POST', path, body);
      assert.equal(r.status, 201, r.text);
      return r.json as Record<string, unknown>;
    };
    const ok = async (who: AccessUser, method: string, path: string, body?: unknown) => {
      const r = await call(who, method, path, body);
      assert.ok(r.status >= 200 && r.status < 300, `${method} ${path}: ${r.text}`);
      return r;
    };
    const addRow = async (ds: string, values: Record<string, unknown>): Promise<Row> =>
      (await made(dsPath(ds) + '/rows', { values })) as unknown as Row;
    const rowsOf = async (ds: string): Promise<Row[]> =>
      ((await ok('owner', 'GET', dsPath(ds) + '/rows')).json as { rows: Row[] }).rows;
    const duplicate = (who: AccessUser, ds: string, rowIds: unknown) =>
      call(who, 'POST', dsPath(ds) + '/rows/duplicate', { rowIds });
    const copyOf = async (who: AccessUser, ds: string, rowIds: string[]) => {
      const r = await duplicate(who, ds, rowIds);
      assert.equal(r.status, 201, r.text);
      return r.json as DuplicateReply;
    };
    const storedRow = async (rowId: string) =>
      (
        await adminPool.query(
          'SELECT r.values, p.title, p.kind, p.parent_id FROM rows r JOIN pages p ON p.id = r.page_id WHERE r.id = $1',
          [rowId],
        )
      ).rows[0] as {
        values: Record<string, unknown>;
        title: string;
        kind: string;
        parent_id: unknown;
      };
    const updatesOf = async (pageId: string) =>
      (
        await adminPool.query(
          'SELECT update FROM doc_updates WHERE page_id = $1 ORDER BY seq ASC',
          [pageId],
        )
      ).rows.map((r) => Buffer.from(r.update as Buffer).toString('base64'));

    await t.test(
      'copies values, relation links, titles, and page content and leaves originals unchanged',
      async () => {
        const target = await made(dbPath, {
          title: 'Targets',
          properties: [{ name: 'Name', type: 'title' }],
        });
        const targetDs = String(target['dataSourceId']);
        const targetRow = await addRow(targetDs, { Name: 'linked' });
        const props = [
          ...COPY_PROPS,
          { name: 'Ref', type: 'relation', config: { dataSourceId: targetDs } },
        ];
        const db = await made(dbPath, { title: 'Source', properties: props });
        const ds = String(db['dataSourceId']);
        const first = await addRow(ds, { ...COPY_VALUES, Ref: [targetRow.id] });
        const second = await addRow(ds, { Name: 'Two', Score: 2 });
        const content = ['first page body', 'second page body'];
        for (const [index, row] of [first, second].entries()) {
          await ok('owner', 'POST', root + '/pages/' + row.pageId + '/updates', {
            update: Buffer.from(content[index] ?? '').toString('base64'),
          });
        }
        await ok('owner', 'PUT', root + '/favorites/' + first.pageId);
        await ok('owner', 'PUT', root + '/pages/' + first.pageId + '/grants/' + uid.guest, {
          level: 'read',
        });
        const sourceRows = await adminPool.query(
          'SELECT id, page_id, values, created_at, updated_at FROM rows WHERE data_source_id = $1 ORDER BY id',
          [ds],
        );
        const sourcePages = await adminPool.query(
          'SELECT id, title, kind, parent_id, trash_root_id, updated_at FROM pages WHERE id = ANY($1::uuid[]) ORDER BY id',
          [[first.pageId, second.pageId]],
        );
        const sourceUpdates = await updatesOf(first.pageId);

        const missing = randomUUID();
        const reply = await copyOf('owner', ds, [
          second.id,
          first.id,
          second.id.toUpperCase(),
          missing,
        ]);
        assert.equal(reply.skipped, 1);
        assert.deepEqual(reply.failures, []);
        assert.equal(reply.created.length, 2);
        for (const item of reply.created)
          assert.deepEqual(Object.keys(item).sort(), ['pageId', 'rowId']);

        const all = await rowsOf(ds);
        assert.equal(all.length, 4);
        const copiedSecond = all.find((row) => row.id === reply.created[0]?.rowId);
        const copiedFirst = all.find((row) => row.id === reply.created[1]?.rowId);
        assert.ok(copiedSecond !== undefined && copiedFirst !== undefined);
        assert.deepEqual(copiedSecond.values, {
          Name: 'Copy of Two',
          Score: 2,
          Ref: { items: [], hiddenCount: 0 },
        });
        assert.deepEqual(copiedFirst.values, {
          ...COPY_VALUES,
          Name: 'Copy of Plan',
          Ref: { items: [{ rowId: targetRow.id, title: 'linked' }], hiddenCount: 0 },
        });
        assert.deepEqual(await updatesOf(reply.created[0]?.pageId ?? ''), [
          Buffer.from('second page body').toString('base64'),
        ]);
        assert.deepEqual(await updatesOf(reply.created[1]?.pageId ?? ''), sourceUpdates);

        const newPages = await adminPool.query(
          'SELECT id, title, kind, parent_id FROM pages WHERE id = ANY($1::uuid[]) ORDER BY id',
          [reply.created.map(({ pageId }) => pageId)],
        );
        assert.deepEqual(
          newPages.rows.map((p) => [p.kind, p.parent_id]),
          [
            ['database_row', null],
            ['database_row', null],
          ],
        );
        for (const created of reply.created) {
          const row = await storedRow(created.rowId);
          assert.equal(row.title, row.values['Name']);
          for (const sql of [
            'SELECT count(*)::int AS c FROM grants WHERE page_id = $1',
            'SELECT count(*)::int AS c FROM page_favorites WHERE page_id = $1',
            'SELECT count(*)::int AS c FROM comment_threads WHERE page_id = $1',
            'SELECT count(*)::int AS c FROM page_ancestors WHERE page_id = $1',
          ]) {
            assert.equal(await countSql(adminPool, sql, [created.pageId]), 0, sql);
          }
        }
        assert.deepEqual(
          (
            await adminPool.query(
              'SELECT id, page_id, values, created_at, updated_at FROM rows WHERE data_source_id = $1 AND id = ANY($2::uuid[]) ORDER BY id',
              [ds, [first.id, second.id]],
            )
          ).rows,
          sourceRows.rows,
        );
        assert.deepEqual(
          (
            await adminPool.query(
              'SELECT id, title, kind, parent_id, trash_root_id, updated_at FROM pages WHERE id = ANY($1::uuid[]) ORDER BY id',
              [[first.pageId, second.pageId]],
            )
          ).rows,
          sourcePages.rows,
        );
        assert.deepEqual(await updatesOf(first.pageId), sourceUpdates);
        assert.equal(
          await countSql(
            adminPool,
            'SELECT count(*)::int AS c FROM page_favorites WHERE page_id = $1',
            [first.pageId],
          ),
          1,
        );
      },
    );

    await t.test(
      'applies Copy of titles, truncates at 200 units, and keeps empty titles empty',
      async () => {
        const db = await made(dbPath, {
          title: 'Titles',
          properties: [
            { name: 'Name', type: 'title' },
            { name: 'Score', type: 'number' },
          ],
        });
        const ds = String(db['dataSourceId']);
        const rows: Row[] = [];
        for (const [, title] of COPY_OF_TITLES) rows.push(await addRow(ds, { Name: title }));
        const reply = await copyOf(
          'owner',
          ds,
          rows.map(({ id }) => id),
        );
        assert.equal(reply.created.length, COPY_OF_TITLES.length);
        for (const [index, [label, , expected]] of COPY_OF_TITLES.entries()) {
          const stored = await storedRow(reply.created[index]?.rowId ?? '');
          assert.deepEqual(stored.values, { Name: expected }, label);
          assert.equal(stored.title, expected, label);
          assert.ok(expected.length <= 200, label);
        }
        const untitled = await addRow(ds, { Score: 1 });
        const empty = await copyOf('owner', ds, [untitled.id]);
        const stored = await storedRow(empty.created[0]?.rowId ?? '');
        assert.deepEqual(stored.values, { Score: 1 });
        assert.equal(stored.title, '');
        const explicit = await addRow(ds, { Name: 'placeholder', Score: 2 });
        await adminPool.query('UPDATE rows SET values = $2::jsonb WHERE id = $1', [
          explicit.id,
          '{"Name":"","Score":2}',
        ]);
        await adminPool.query("UPDATE pages SET title = '' WHERE id = $1", [explicit.pageId]);
        const explicitEmpty = await copyOf('owner', ds, [explicit.id]);
        const explicitStored = await storedRow(explicitEmpty.created[0]?.rowId ?? '');
        assert.deepEqual(explicitStored.values, { Name: '', Score: 2 });
        assert.equal(explicitStored.title, '');
      },
    );

    await t.test('copies high-precision numbers exactly as stored', async () => {
      const db = await made(dbPath, {
        title: 'Precise',
        properties: [
          { name: 'Name', type: 'title' },
          { name: 'Amount', type: 'number' },
        ],
      });
      const ds = String(db['dataSourceId']);
      const row = await addRow(ds, { Name: 'precise', Amount: 1 });
      const raw = '{"Name":"precise","Amount":123456789012345678901234567890.5}';
      await adminPool.query('UPDATE rows SET values = $2::jsonb WHERE id = $1', [row.id, raw]);
      const reply = await copyOf('owner', ds, [row.id]);
      const copied = await adminPool.query(
        'SELECT values ->> $2 AS amount, values ->> $3 AS name FROM rows WHERE id = $1',
        [reply.created[0]?.rowId, 'Amount', 'Name'],
      );
      assert.equal(copied.rows[0]?.amount, '123456789012345678901234567890.5');
      assert.equal(copied.rows[0]?.name, 'Copy of precise');
    });

    await t.test(
      'validates the body and hides missing, trashed, denied, and other rows',
      async () => {
        const db = await made(dbPath, {
          title: 'Access',
          properties: [{ name: 'Name', type: 'title' }],
        });
        const ds = String(db['dataSourceId']);
        const visible = await addRow(ds, { Name: 'visible' });
        const hidden = await addRow(ds, { Name: 'hidden' });
        const trashed = await addRow(ds, { Name: 'trashed' });
        const otherDb = await made(dbPath, {
          title: 'Other',
          properties: [{ name: 'Name', type: 'title' }],
        });
        const other = await addRow(String(otherDb['dataSourceId']), { Name: 'other' });
        await adminPool.query(
          "INSERT INTO grants (workspace_id, page_id, user_id, level) VALUES ($1, $2, $3, 'none')",
          [ws, hidden.pageId, uid.guest],
        );
        await adminPool.query(
          'UPDATE pages SET trash_root_id = id, trashed_at = now(), trashed_by = $2 WHERE id = $1',
          [trashed.pageId, uid.owner],
        );
        const countRows = async () =>
          countSql(adminPool, 'SELECT count(*)::int AS c FROM rows WHERE data_source_id = $1', [
            ds,
          ]);
        const before = await countRows();
        for (const body of [{}, { rowIds: [] }, { rowIds: [visible.id], extra: 1 }]) {
          const r = await call('owner', 'POST', dsPath(ds) + '/rows/duplicate', body);
          assert.deepEqual([r.status, r.code], [400, 'invalid_body']);
        }
        const tooMany = await duplicate(
          'owner',
          ds,
          Array.from({ length: 101 }, (_, index) => (index === 0 ? visible.id : randomUUID())),
        );
        assert.deepEqual([tooMany.status, tooMany.code], [400, 'invalid_body']);
        assert.equal(await countRows(), before);

        await ok('owner', 'PUT', dbPath + '/' + String(db['id']) + '/grants/' + uid.guest, {
          level: 'none',
        });
        const missing = randomUUID();
        for (const body of [{ rowIds: [visible.id] }, { rowIds: [missing] }]) {
          const read = await call('guest', 'GET', dsPath(ds) + '/rows');
          const dup = await call('guest', 'POST', dsPath(ds) + '/rows/duplicate', body);
          assert.deepEqual([dup.status, dup.text], [read.status, read.text]);
          assert.equal(dup.status, 404);
        }
        await ok('owner', 'PUT', dbPath + '/' + String(db['id']) + '/grants/' + uid.guest, {
          level: 'read',
        });
        const readDenied = await duplicate('guest', ds, [visible.id]);
        assert.deepEqual([readDenied.status, readDenied.code], [403, 'forbidden']);
        await ok('owner', 'PUT', dbPath + '/' + String(db['id']) + '/grants/' + uid.guest, {
          level: 'edit',
        });
        const allowed = await copyOf('guest', ds, [
          visible.id,
          hidden.id,
          trashed.id,
          other.id,
          missing,
        ]);
        assert.equal(allowed.skipped, 4);
        assert.equal(allowed.created.length, 1);
        assert.deepEqual(allowed.failures, []);
        assert.equal(await countRows(), before + 1);
        const copied = await storedRow(allowed.created[0]?.rowId ?? '');
        assert.deepEqual(copied.values, { Name: 'Copy of visible' });
        assert.equal(
          await countSql(adminPool, 'SELECT count(*)::int AS c FROM grants WHERE page_id = $1', [
            allowed.created[0]?.pageId,
          ]),
          0,
        );
      },
    );

    await t.test('concurrent duplicates of the same rows do not deadlock', async () => {
      const db = await made(dbPath, {
        title: 'Concurrent',
        properties: [
          { name: 'Name', type: 'title' },
          { name: 'N', type: 'number' },
        ],
      });
      const ds = String(db['dataSourceId']);
      const a = await addRow(ds, { Name: 'a', N: 1 });
      const b = await addRow(ds, { Name: 'b', N: 2 });
      const replies = await Promise.all([
        duplicate('owner', ds, [a.id, b.id]),
        duplicate('owner', ds, [b.id, a.id]),
        duplicate('owner', ds, [a.id]),
        duplicate('owner', ds, [a.id]),
      ]);
      for (const r of replies) assert.equal(r.status, 201, r.text);
      const bodies = replies.map((r) => r.json as DuplicateReply);
      assert.deepEqual(
        bodies.map((body) => body.created.length),
        [2, 2, 1, 1],
      );
      for (const body of bodies) assert.equal(body.skipped, 0);
      assert.equal(
        await countSql(adminPool, 'SELECT count(*)::int AS c FROM rows WHERE data_source_id = $1', [
          ds,
        ]),
        8,
      );
    });
  });
}
