import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { applyMigrations } from '@notnote/db-engine';
import { Pool } from 'pg';
import {
  cleanUpFiles,
  createApiServer,
  createPageFiles,
  createPostgresDatabaseRowsStore,
  createPostgresPageFilesStore,
  createPostgresWorkspacePageStore,
  createS3Storage,
  startFileCleanup,
  storageKey,
} from '../dist/index.js';
import { startFakeS3 } from '../test/fake-s3.ts';
import {
  codeOf,
  createFileCall,
  jsonOf,
  makePages,
  runFileCases,
  until,
  type FileStory,
} from '../test/file-cases.ts';

const MAX_BYTES = 300_000;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') throw new Error(`${name} must be set`);
  return value;
}
const inDatabase = (base: string, database: string) =>
  Object.assign(new URL(base), { pathname: `/${database}` }).href;

test('page files over Postgres RLS', { timeout: 300_000 }, async (t) => {
  const database = `notnote_api_files_it_${randomBytes(6).toString('hex')}`;
  const adminUrl = requireEnv('DATABASE_ADMIN_URL');
  const maintenance = new Pool({ connectionString: adminUrl, max: 1 });
  await maintenance.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
  const adminPool = new Pool({ connectionString: inDatabase(adminUrl, database), max: 4 });
  const pool = new Pool({
    connectionString: inDatabase(requireEnv('DATABASE_URL'), database),
    max: 8,
  });
  const failures: unknown[] = [];
  for (const each of [adminPool, pool]) each.on('error', (error) => failures.push(error));
  const fake = await startFakeS3();
  const storage = createS3Storage(fake.settings);
  const storageErrors: string[] = [];
  const onError = (error: unknown) => void storageErrors.push(String(error));
  const files = createPageFiles({
    store: createPostgresPageFilesStore({ pool }),
    storage,
    maxBytes: MAX_BYTES,
    onStorageError: onError,
  });
  const server = createApiServer({
    store: createPostgresWorkspacePageStore({ pool, adminPool }),
    databaseRowsStore: createPostgresDatabaseRowsStore({ pool }),
    files,
    onError: (error) => failures.push(error),
  });
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await fake.close();
    await Promise.all([pool.end(), adminPool.end()]);
    await maintenance.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await maintenance.end();
  });
  await applyMigrations(adminPool);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const call = createFileCall(origin);
  const users = { owner: randomUUID(), member: randomUUID(), outsider: randomUUID() };
  const { owner } = users;
  // The members need rows in `users`, which the API makes with the first workspace of each.
  for (const user of [users.member, users.outsider])
    await call(user, 'POST', '/v1/workspaces', { body: JSON.stringify({ name: 'x', slug: user }) });

  const count = async (table: 'files' | 'file_deletions'): Promise<number> =>
    Number((await adminPool.query(`SELECT count(*) AS count FROM ${table}`)).rows[0]?.count);
  const story: FileStory = {
    call,
    origin,
    fake,
    users,
    maxBytes: MAX_BYTES,
    countRecords: () => count('files'),
    equal: (actual, expected, label) => assert.deepEqual(actual, expected, label),
  };
  const cleanUp = () => cleanUpFiles({ pool, adminPool, storage, onError });
  /** As if the time had passed. */
  const later = async (interval: string) => {
    await adminPool.query('UPDATE files SET created_at = created_at - $1::interval', [interval]);
    await adminPool.query('UPDATE file_deletions SET run_after = run_after - $1::interval', [
      interval,
    ]);
  };
  const upload = async (path: string, body = 'content'): Promise<string> => {
    const answer = await call(owner, 'POST', `${path}?name=a.txt`, { body });
    assert.equal(answer.status, 201);
    return jsonOf<{ id: string }>(answer).id;
  };
  const isEmpty = async (label: string) => {
    assert.deepEqual(
      [await count('files'), await count('file_deletions'), fake.objects.size],
      [0, 0, 0],
      label,
    );
    assert.deepEqual(failures, [], label);
  };
  const removeWorkspaces = async () => {
    await adminPool.query('DELETE FROM workspaces');
    await later('2 hours');
    await cleanUp();
  };

  await t.test('tells the same story as the records in memory', async () => {
    await runFileCases(story);
    const { rows } = await adminPool.query(
      "SELECT DISTINCT uploaded_by FROM files WHERE state = 'ready'",
    );
    assert.deepEqual(rows, [{ uploaded_by: owner }]);
    storageErrors.length = 0;
    await removeWorkspaces();
    await isEmpty('everything goes with the workspace');
  });

  await t.test(
    'files go with their page, also below it, in rows and without the trash',
    async () => {
      const { ws, page, other, filesOf } = await makePages(story);
      const base = `/v1/workspaces/${ws}`;
      const post = async (path: string, body?: object) =>
        jsonOf<{ id: string; pageId: string; dataSourceId: string }>(
          await call(owner, 'POST', path, body === undefined ? {} : { body: JSON.stringify(body) }),
        );
      const child = await post(`${base}/pages`, { title: 'Child', parentId: page });
      const db = await post(`${base}/databases`, {
        title: 'Tasks',
        properties: [{ name: 'Name', type: 'title' }],
      });
      const rows = `${base}/data-sources/${db.dataSourceId}/rows`;
      const row = await post(rows, { values: { Name: 'Row' } });
      for (const id of [page, child.id, other, row.pageId]) await upload(filesOf(id));
      assert.equal(fake.objects.size, 4);

      await call(owner, 'POST', `/v1/pages/${page}/trash`);
      await cleanUp();
      assert.equal(fake.objects.size, 4, 'the trash keeps the files');
      await call(owner, 'DELETE', `/v1/pages/${page}?permanent=true`);
      assert.equal(await count('files'), 2, 'the records go in the transaction of the page');
      assert.equal(await count('file_deletions'), 2);
      assert.equal(fake.objects.size, 4, 'the objects go later');
      assert.equal((await call(owner, 'DELETE', `/v1/pages/${other}`)).status, 204);
      assert.equal((await call(owner, 'DELETE', `${rows}/${row.id}`)).status, 204);
      await cleanUp();
      await isEmpty('after the clean-up');
      await removeWorkspaces();
    },
  );

  const parts = [{ type: 'text', text: 'Look at this' }];
  const startThread = (ws: string, page: string, user = owner) =>
    call(user, 'POST', `/v1/workspaces/${ws}/pages/${page}/threads`, {
      body: JSON.stringify({ parts }),
    });
  const countComments = async (): Promise<number> =>
    Number((await adminPool.query('SELECT count(*) AS count FROM comments')).rows[0]?.count);

  await t.test('files and comments share the life of their page', async () => {
    const { ws, page, other, filesOf } = await makePages(story);
    const file = `${filesOf(page)}/${await upload(filesOf(page))}`;
    const threads = `/v1/workspaces/${ws}/pages/${page}/threads`;
    for (const at of [page, other]) assert.equal((await startThread(ws, at)).status, 201);
    const kept = await upload(filesOf(other));
    const seen = async () => [
      codeOf(await call(owner, 'GET', file)),
      codeOf(await call(owner, 'GET', threads)),
    ];
    assert.deepEqual(await seen(), ['200', '200']);
    await call(owner, 'POST', `/v1/pages/${page}/trash`);
    assert.deepEqual(await seen(), ['404 file_not_found', '404 page_not_found']);
    await call(owner, 'POST', `/v1/pages/${page}/restore`);
    assert.deepEqual(await seen(), ['200', '200']);

    await call(owner, 'POST', `/v1/pages/${page}/trash`);
    const gone = await call(owner, 'DELETE', `/v1/pages/${page}?permanent=true`);
    assert.equal(gone.status, 204);
    assert.deepEqual([await count('files'), await countComments()], [1, 1], 'the other page');
    await cleanUp();
    assert.deepEqual([...fake.objects.keys()], [storageKey(ws, kept)]);
    await removeWorkspaces();
    await isEmpty('at the end');
  });

  await t.test(
    'uploads, comments and the deletion of their page never block each other',
    async () => {
      for (let round = 0; round < 12; round += 1) {
        const { ws, page, filesOf } = await makePages(story);
        const file = await upload(filesOf(page));
        const thread = jsonOf<{ id: string }>(await startThread(ws, page)).id;
        const at = `/v1/workspaces/${ws}/pages/${page}/threads/${thread}`;
        const body = JSON.stringify({ parts });
        const answers = await Promise.all([
          call(owner, 'POST', filesOf(page), { body: 'one' }),
          startThread(ws, page, users.member),
          call(users.member, 'POST', `${at}/comments`, { body }),
          call(owner, 'DELETE', `${filesOf(page)}/${file}`),
          call(owner, 'DELETE', `/v1/pages/${page}`),
          call(users.member, 'POST', filesOf(page), { body: 'two' }),
          call(owner, 'POST', `${at}/resolve`),
          startThread(ws, page),
        ]);
        // A deadlock would be a 500. The reply can also come after the thread was resolved.
        const expected = /^(20[014]|404 (page|file)_not_found|409 thread_resolved)$/;
        for (const code of answers.map(codeOf)) assert.match(code, expected, `round ${round}`);
        assert.equal(answers[4]?.status, 204, `round ${round}: the page is deleted`);
        assert.deepEqual([await count('files'), await countComments()], [0, 0], `round ${round}`);
      }
      await removeWorkspaces();
      await isEmpty('at the end');
    },
  );

  await t.test('the clean-up survives a crash and a storage that is down', async () => {
    const { page, filesOf } = await makePages(story);
    const ids = [await upload(filesOf(page)), await upload(filesOf(page))].sort();
    await call(owner, 'DELETE', `/v1/pages/${page}`);

    // The process ends after the first object, before the database knows.
    const crash = new AbortController();
    const crashing = {
      ...storage,
      delete: async (key: string) => {
        await storage.delete(key);
        crash.abort();
        throw new Error('crashed');
      },
    };
    await cleanUpFiles({ pool, adminPool, storage: crashing, onError }, crash.signal);
    assert.deepEqual([fake.objects.size, await count('file_deletions')], [1, 2]);

    fake.onRequest = () => 500;
    storageErrors.length = 0;
    await cleanUp();
    assert.deepEqual([fake.objects.size, await count('file_deletions')], [1, 2]);
    assert.equal(storageErrors.length, 2);
    // One object that cannot be deleted does not hold up the others.
    await later('10 minutes');
    const [stuck = ''] = ids;
    fake.onRequest = (_method, key) => (key.endsWith(stuck) ? 500 : undefined);
    await cleanUp();
    const { rows } = await adminPool.query('SELECT file_id FROM file_deletions');
    assert.deepEqual(rows, [{ file_id: stuck }]);
    fake.onRequest = () => undefined;
    await later('10 minutes');
    // Two servers at once.
    await Promise.all([cleanUp(), cleanUp()]);
    await isEmpty('at the end');
    await removeWorkspaces();
  });

  await t.test('an upload whose server crashed is forgotten after an hour', async () => {
    const { ws, page, filesOf } = await makePages(story);
    const kept = await upload(filesOf(page));
    const lost = randomUUID();
    await adminPool.query(
      "INSERT INTO files (workspace_id, id, page_id, name) VALUES ($1, $2, $3, 'lost')",
      [ws, lost, page],
    );
    fake.objects.set(storageKey(ws, lost), Buffer.from('a part'));
    assert.equal(
      codeOf(await call(owner, 'GET', `${filesOf(page)}/${lost}`)),
      '404 file_not_found',
    );
    await later('59 minutes');
    await cleanUp();
    assert.equal(fake.objects.size, 2, 'it could still run');
    await later('2 minutes');
    await cleanUp();
    assert.deepEqual([...fake.objects.keys()], [storageKey(ws, kept)]);
    assert.equal(await count('files'), 1);
    await removeWorkspaces();
  });

  await t.test('a page deleted for good during an upload leaves no object', async () => {
    const { page, filesOf } = await makePages(story);
    fake.onRequest = async (method) => {
      if (method === 'PUT') await call(owner, 'DELETE', `/v1/pages/${page}`);
      return undefined;
    };
    const answer = await call(owner, 'POST', filesOf(page), { body: 'late' });
    fake.onRequest = () => undefined;
    assert.equal(codeOf(answer), '404 page_not_found');
    assert.equal(fake.objects.size, 0, 'the upload removes its own object');
    // If the server had crashed instead, the entry in the queue would do it, after the upload.
    const { rows } = await adminPool.query(
      "SELECT run_after > now() + interval '55 minutes' AS late FROM file_deletions",
    );
    assert.deepEqual(rows, [{ late: true }]);
    await removeWorkspaces();
    await isEmpty('at the end');
  });

  await t.test('many uploads at once, and the job that runs by itself', async () => {
    const { page, filesOf } = await makePages(story);
    const bodies = Array.from({ length: 24 }, () => randomBytes(MAX_BYTES));
    const answers = await Promise.all(
      bodies.map((body) => call(owner, 'POST', filesOf(page), { body })),
    );
    for (const [index, answer] of answers.entries()) {
      const { id } = jsonOf<{ id: string }>(answer);
      const back = await call(owner, 'GET', `${filesOf(page)}/${id}`);
      assert.ok(bodies[index]?.equals(back.body), `file ${index}`);
    }
    const stop = startFileCleanup({ pool, adminPool, storage, onError }, 20);
    await call(owner, 'DELETE', `/v1/pages/${page}`);
    await until(async () => (await count('file_deletions')) === 0, 'the queue is empty');
    await stop();
    await isEmpty('at the end');
    const { length } = fake.requests;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(fake.requests.length, length, 'it has stopped');
    await removeWorkspaces();
  });
});
