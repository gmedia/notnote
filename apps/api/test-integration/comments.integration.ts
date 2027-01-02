import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { applyMigrations } from '@notnote/db-engine';
import { Pool, type PoolClient } from 'pg';
import {
  createApiServer,
  createPostgresDatabaseRowsStore,
  createPostgresWorkspacePageStore,
} from '../dist/index.js';
import {
  mention,
  runCommentCases,
  text,
  type CommentJson,
  type InboxJson,
  type ThreadJson,
  type ThreadsJson,
} from '../test/comment-cases.ts';
import type { FeatureCall } from '../test/page-feature-cases.ts';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') throw new Error(`${name} must be set`);
  return value;
}
const inDatabase = (base: string, database: string) =>
  Object.assign(new URL(base), { pathname: `/${database}` }).href;

/** Each must return no rows, whatever happened at the same time. */
const BROKEN_STATES = {
  'a thread without a comment to show':
    'SELECT t.id FROM comment_threads t WHERE NOT EXISTS (SELECT 1 FROM comments c WHERE c.workspace_id = t.workspace_id AND c.thread_id = t.id AND c.deleted_at IS NULL)',
  'a thread without its first comment':
    'SELECT t.id FROM comment_threads t WHERE NOT EXISTS (SELECT 1 FROM comments c WHERE c.workspace_id = t.workspace_id AND c.thread_id = t.id AND c.position = 1)',
  'an entry about an own or an empty comment':
    'SELECT n.id FROM comment_notifications n JOIN comments c ON c.workspace_id = n.workspace_id AND c.id = n.comment_id WHERE c.author_id IS NOT DISTINCT FROM n.user_id OR c.deleted_at IS NOT NULL',
} as const;

test('comments over Postgres RLS', { timeout: 300_000 }, async (t) => {
  const database = `notnote_api_comments_it_${randomBytes(6).toString('hex')}`;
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
  const store = createPostgresWorkspacePageStore({ pool, adminPool });
  const server = createApiServer({
    store,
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
    const reply = await response.text();
    return { status: response.status, json: reply === '' ? null : (JSON.parse(reply) as unknown) };
  };
  const [owner, member, third, outsider] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ] as const;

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
    for (const userId of [member, third])
      await ok(owner, 'POST', `/v1/workspaces/${id}/members`, { userId });
    return id;
  };
  const make = async (ws: string, title: string) =>
    (await ok<{ id: string }>(owner, 'POST', `/v1/workspaces/${ws}/pages`, { title })).id;
  const threadsOf = (ws: string, page: string) => `/v1/workspaces/${ws}/pages/${page}/threads`;
  const start = (user: string, ws: string, page: string, parts: unknown) =>
    ok<ThreadJson>(user, 'POST', threadsOf(ws, page), { parts });
  const unread = async (user: string, ws: string) =>
    (await ok<{ count: number }>(user, 'GET', `/v1/workspaces/${ws}/inbox/unread-count`)).count;
  const assertSound = async (label: string) => {
    for (const [name, sql] of Object.entries(BROKEN_STATES))
      assert.deepEqual((await adminPool.query(sql)).rows, [], `${label}: ${name}`);
    assert.deepEqual(failures, [], `${label}: no internal errors`);
  };

  await t.test('tells the same story as the in-memory store', async () => {
    await runCommentCases(call, { owner, member, third, outsider }, (actual, expected, label) =>
      assert.deepEqual(actual, expected, label),
    );
    await assertSound('story');
  });

  await t.test('names come from users, also of somebody who left', async () => {
    const ws = await workspace('comments-names');
    const page = await make(ws, 'Page');
    await adminPool.query(
      "UPDATE users SET display_name = 'Mia', email = 'mia@example.com' WHERE id = $1",
      [member],
    );
    const thread = await start(member, ws, page, [text('Hi '), mention(owner), mention(third)]);
    const at = `${threadsOf(ws, page)}/${thread.id}`;
    await ok(member, 'POST', `${at}/resolve`);
    await adminPool.query('DELETE FROM memberships WHERE workspace_id = $1 AND user_id = ANY($2)', [
      ws,
      [member, third],
    ]);
    const mia = { userId: member, displayName: 'Mia' };
    const reply = await call(owner, 'GET', `${threadsOf(ws, page)}?state=all`);
    const [found] = (reply.json as ThreadsJson).threads;
    assert.deepEqual(found?.comments[0]?.author, mia);
    assert.deepEqual(found?.resolvedBy, mia);
    assert.deepEqual(found?.comments[0]?.parts, [
      text('Hi '),
      { type: 'mention', userId: owner, displayName: owner },
      // Never wrote anything here, so nothing keeps the name.
      { type: 'mention', userId: third, displayName: null },
    ]);
    const inbox = await call(owner, 'GET', `/v1/workspaces/${ws}/inbox`);
    assert.deepEqual((inbox.json as InboxJson).entries[0]?.comment.author, mia);
    for (const { json } of [reply, inbox])
      assert.ok(!/example\.com|stub:|email|subject/.test(JSON.stringify(json)), 'only the name');

    // A reply notifies members only. Somebody who left is not mentioned either.
    await ok(owner, 'POST', `${at}/reopen`);
    await ok(owner, 'POST', `${at}/comments`, { parts: [text('Bye')] });
    const entries = 'SELECT count(*)::int AS count FROM comment_notifications WHERE user_id = $1';
    const before = await adminPool.query(`${entries} AND workspace_id = $2`, [member, ws]);
    assert.deepEqual(before.rows, [{ count: 0 }]);
    assert.equal(
      await code(owner, 'POST', `${at}/comments`, { parts: [mention(member)] }),
      '400 mention_not_allowed',
    );
    // The inbox of somebody who comes back is still there.
    assert.equal(await code(third, 'GET', `/v1/workspaces/${ws}/inbox`), '404 workspace_not_found');
    await ok(owner, 'POST', `/v1/workspaces/${ws}/members`, { userId: third });
    assert.equal(await unread(third, ws), 1);
    await adminPool.query('UPDATE users SET display_name = id::text WHERE id = $1', [member]);
  });

  await t.test('the page of a row takes the grant on its database into account', async () => {
    const ws = await workspace('comments-rows');
    const base = `/v1/workspaces/${ws}`;
    const db = await ok<{ id: string; dataSourceId: string }>(owner, 'POST', `${base}/databases`, {
      title: 'Tasks',
      properties: [{ name: 'Name', type: 'title' }],
    });
    const row = await ok<{ id: string; pageId: string }>(
      owner,
      'POST',
      `${base}/data-sources/${db.dataSourceId}/rows`,
      { values: { Name: 'Row' } },
    );
    const parts = [text('For you '), mention(member)];
    const thread = await start(owner, ws, row.pageId, parts);
    const answers = `${threadsOf(ws, row.pageId)}/${thread.id}/comments`;
    const onDatabase = (level: string) =>
      ok(owner, 'PUT', `${base}/databases/${db.id}/grants/${member}`, { level });
    for (const [level, status, count] of [
      ['none', '404 page_not_found', 0],
      ['read', '403 forbidden', 1],
      ['comment', '201', 1],
    ] as const) {
      await onDatabase(level);
      assert.equal(await code(member, 'POST', answers, { parts: [text('x')] }), status, level);
      assert.equal(await unread(member, ws), count, level);
    }
    await onDatabase('none');
    assert.equal(await code(owner, 'POST', answers, { parts }), '400 mention_not_allowed');
    await ok(owner, 'DELETE', `${base}/data-sources/${db.dataSourceId}/rows/${row.id}`);
    const left = await adminPool.query('SELECT id FROM comment_threads WHERE workspace_id = $1', [
      ws,
    ]);
    assert.deepEqual(left.rows, []);
  });

  await t.test('a revocation in the middle of an inbox request shows nothing', async () => {
    const ws = await workspace('comments-snapshot');
    const page = await make(ws, 'Secret');
    await start(owner, ws, page, [text('secret '), mention(member)]);
    /** A pool that revokes the access after the inbox has found the readable pages. */
    const interrupted = {
      connect: async () => {
        const client = await pool.connect();
        const query = async (sql: string, params?: unknown[]) => {
          const result = await client.query(sql, params);
          if (sql.includes(') seen')) {
            assert.equal(result.rows.length, 1, 'readable at first');
            await ok(owner, 'PUT', `/v1/workspaces/${ws}/pages/${page}/grants/${member}`, {
              level: 'none',
            });
          }
          return result;
        };
        return { query, release: (destroy?: boolean) => client.release(destroy) };
      },
    } as unknown as Pool;
    const { comments } = createPostgresWorkspacePageStore({ pool: interrupted, adminPool });
    const target = { userId: member, workspaceId: ws };
    assert.deepEqual(await comments?.listInbox(target, { limit: 10, after: null }), {
      entries: [],
      nextCursor: null,
    });
  });

  const lockWaiters = async (): Promise<number> => {
    const { rows } = await maintenance.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock' AND state = 'active'",
      [database],
    );
    return rows[0]?.count ?? 0;
  };
  /**
   * Holds one row until every request waits, so they are certain to overlap and run in the given
   * order.
   */
  const queued = async (
    table: 'workspaces' | 'pages' | 'comment_threads',
    id: string,
    requests: readonly (() => Promise<string>)[],
  ) => {
    const holder = await adminPool.connect();
    const running: Promise<string>[] = [];
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
      for (const request of requests) {
        running.push(request());
        for (let i = 0, waiting = 0; waiting < running.length; i += 1) {
          assert.ok(i < 400, `the request must wait for the lock on ${table}`);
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

  await t.test('comments against concurrent changes, in both orders', async () => {
    const ws = await workspace('comments-races');
    const base = `/v1/workspaces/${ws}`;
    type Place = { page: string; thread: ThreadJson; at: string; first: string };
    const say = (words: string) => ({ parts: [text(words)] });
    const answer = ({ at }: Place) => code(member, 'POST', `${at}/comments`, say('Reply'));
    const grant = (level: string, user: string) => (place: Place) =>
      code(owner, 'PUT', `${base}/pages/${place.page}/grants/${user}`, { level });
    const missing = '404 page_not_found';
    const races: readonly {
      readonly name: string;
      readonly lock: 'workspaces' | 'comment_threads';
      readonly one: (place: Place) => Promise<string>;
      readonly two: (place: Place) => Promise<string>;
      /** Results of `one` and `two` when `one` comes first, and when `two` does. */
      readonly oneFirst: readonly [string, string];
      readonly twoFirst: readonly [string, string];
      /** The comments that are left in both cases, or null without the thread. */
      readonly left: readonly [readonly string[] | null, readonly string[] | null];
    }[] = [
      {
        name: 'reply against deletion of the thread',
        lock: 'comment_threads',
        one: answer,
        two: ({ first }) => code(owner, 'DELETE', first),
        oneFirst: ['201', '204'],
        twoFirst: ['404 thread_not_found', '204'],
        left: [['', 'Reply'], null],
      },
      {
        name: 'reply against resolving',
        lock: 'comment_threads',
        one: answer,
        two: ({ at }) => code(owner, 'POST', `${at}/resolve`),
        oneFirst: ['201', '200'],
        twoFirst: ['409 thread_resolved', '200'],
        left: [['First', 'Reply'], ['First']],
      },
      {
        name: 'two edits',
        lock: 'comment_threads',
        one: ({ first }) => code(owner, 'PATCH', first, { parts: [text('One'), mention(member)] }),
        two: ({ first }) => code(owner, 'PATCH', first, { parts: [text('Two'), mention(member)] }),
        oneFirst: ['200', '200'],
        twoFirst: ['200', '200'],
        left: [['Two@'], ['One@']],
      },
      {
        name: 'edit against deletion',
        lock: 'comment_threads',
        one: ({ first }) => code(owner, 'PATCH', first, say('Edited')),
        two: ({ first }) => code(owner, 'DELETE', first),
        oneFirst: ['200', '204'],
        twoFirst: ['404 thread_not_found', '204'],
        left: [null, null],
      },
      {
        name: 'reply against revoked access',
        lock: 'workspaces',
        one: answer,
        two: grant('none', member),
        oneFirst: ['201', '200'],
        twoFirst: [missing, '200'],
        left: [['First', 'Reply'], ['First']],
      },
      {
        name: 'reply against access lowered to read',
        lock: 'workspaces',
        one: answer,
        two: grant('read', member),
        oneFirst: ['201', '200'],
        twoFirst: ['403 forbidden', '200'],
        left: [['First', 'Reply'], ['First']],
      },
      {
        name: 'mention against revoked access of the mentioned',
        lock: 'workspaces',
        one: ({ at }) => code(owner, 'POST', `${at}/comments`, { parts: [mention(third)] }),
        two: grant('none', third),
        oneFirst: ['201', '200'],
        twoFirst: ['400 mention_not_allowed', '200'],
        left: [['First', '@'], ['First']],
      },
      {
        name: 'reply against the trash',
        lock: 'workspaces',
        one: answer,
        two: ({ page }) => code(owner, 'POST', `/v1/pages/${page}/trash`),
        oneFirst: ['201', '204'],
        twoFirst: [missing, '204'],
        left: [['First', 'Reply'], ['First']],
      },
      {
        name: 'new thread against the trash',
        lock: 'workspaces',
        one: ({ page }) => code(member, 'POST', threadsOf(ws, page), say('New')),
        two: ({ page }) => code(owner, 'POST', `/v1/pages/${page}/trash`),
        oneFirst: ['201', '204'],
        twoFirst: [missing, '204'],
        left: [['First'], ['First']],
      },
      {
        name: 'reply against deletion of the page',
        lock: 'workspaces',
        one: answer,
        two: ({ page }) => code(owner, 'DELETE', `/v1/pages/${page}`),
        oneFirst: ['201', '204'],
        twoFirst: [missing, '204'],
        left: [null, null],
      },
    ];
    for (const race of races)
      for (const oneFirst of [true, false]) {
        const label = `${race.name}, ${oneFirst ? 'first' : 'second'} order`;
        const page = await make(ws, 'Page');
        const thread = await start(owner, ws, page, [text('First')]);
        const at = `${threadsOf(ws, page)}/${thread.id}`;
        const place = { page, thread, at, first: `${at}/comments/${thread.comments[0]?.id}` };
        const requests = [() => race.one(place), () => race.two(place)];
        const locked = race.lock === 'workspaces' ? ws : thread.id;
        const results = await queued(race.lock, locked, oneFirst ? requests : requests.reverse());
        assert.deepEqual(
          oneFirst ? results : results.reverse(),
          oneFirst ? race.oneFirst : race.twoFirst,
          label,
        );
        const { rows } = await adminPool.query<{ body: CommentJson['parts'] }>(
          'SELECT body FROM comments WHERE thread_id = $1 ORDER BY position',
          [thread.id],
        );
        const left = rows.map(({ body }) => body.map((part) => part.text ?? '@').join(''));
        assert.deepEqual(left.length === 0 ? null : left, race.left[oneFirst ? 0 : 1], label);
        await assertSound(label);
      }
    // Every race with a mention told each person at most once.
    const twice = await adminPool.query(
      'SELECT c.id FROM comments c JOIN comment_notifications n ON n.comment_id = c.id WHERE c.workspace_id = $1 AND c.body @> \'[{"text": "Two"}]\' GROUP BY c.id HAVING count(*) <> 1',
      [ws],
    );
    assert.deepEqual(twice.rows, []);
  });

  await t.test('the limit of threads holds for two at once', async () => {
    const ws = await workspace('comments-limit');
    const page = await make(ws, 'Full');
    await adminPool.query(
      'WITH added AS (INSERT INTO comment_threads (workspace_id, page_id, position) SELECT $1, $2, n FROM generate_series(1, 999) n RETURNING id) INSERT INTO comments (workspace_id, thread_id, position, author_id, body) SELECT $1, id, 1, $3, \'[{"type": "text", "text": "x"}]\' FROM added',
      [ws, page, owner],
    );
    const add = (user: string) => () =>
      code(user, 'POST', threadsOf(ws, page), { parts: [text('Last')] });
    assert.deepEqual(await queued('pages', page, [add(owner), add(member)]), [
      '201',
      '409 thread_limit_reached',
    ]);
    const all: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const query: string = cursor === '' ? '' : `?cursor=${cursor}`;
      const part: ThreadsJson = await ok(owner, 'GET', `${threadsOf(ws, page)}${query}`);
      assert.ok(part.threads.length <= 100);
      all.push(...part.threads.map(({ id }) => id));
      cursor = part.nextCursor;
    }
    assert.equal(new Set(all).size, 1_000);
    assert.equal(all.length, 1_000);
  });

  await t.test('people who comment do not wait for each other', async () => {
    const ws = await workspace('comments-waiting');
    const page = await make(ws, 'Busy');
    const [busy, free] = [
      await start(owner, ws, page, [text('Busy')]),
      await start(owner, ws, page, [text('Free')]),
    ];
    /** Another request that has all its locks and does not finish. */
    const open = await adminPool.connect();
    const within = async (label: string, request: Promise<string>, expected: string) => {
      const late = new Promise<string>((resolve) => {
        setTimeout(() => resolve('it waits'), 5_000).unref();
      });
      assert.equal(await Promise.race([request, late]), expected, label);
    };
    const holding = async (run: (client: PoolClient) => Promise<unknown>, pageLock: string) => {
      await open.query('BEGIN');
      await open.query('SELECT id FROM workspaces WHERE id = $1 FOR KEY SHARE', [ws]);
      await open.query(`SELECT id FROM pages WHERE id = $1 FOR ${pageLock}`, [page]);
      await run(open);
    };
    const parts = [text('x'), mention(third)];
    const freeAnswers = `${threadsOf(ws, page)}/${free.id}/comments`;
    try {
      await holding(
        (client) =>
          client.query('SELECT id FROM comment_threads WHERE id = $1 FOR UPDATE', [busy.id]),
        'KEY SHARE',
      );
      await within('a reply elsewhere', code(member, 'POST', freeAnswers, { parts }), '201');
      await within('a new thread', code(member, 'POST', threadsOf(ws, page), { parts }), '201');
      await within('reading', code(member, 'GET', threadsOf(ws, page)), '200');
      await within('an inbox', code(third, 'POST', `/v1/workspaces/${ws}/inbox/read`), '204');
      await open.query('ROLLBACK');
      // Only a second new thread on the same page waits for a new thread.
      await holding(async () => undefined, 'NO KEY UPDATE');
      await within('next to a new thread', code(member, 'POST', freeAnswers, { parts }), '201');
    } finally {
      await open.query('ROLLBACK');
      open.release();
    }
  });

  await t.test('many random changes at once leave sound threads', async () => {
    const ws = await workspace('comments-random');
    const base = `/v1/workspaces/${ws}`;
    const pages = [await make(ws, 'A'), await make(ws, 'B')];
    const users = [owner, member, third];
    // A fixed sequence, so that a failure can be repeated.
    let seed = 7;
    const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    const pick = <T>(items: readonly T[]): T | undefined => items[next(items.length)];
    const seen = new Set<string>();
    const changeOf = (threads: readonly ThreadJson[]): Promise<string> => {
      const [user, page, thread, kind] = [
        pick(users) ?? owner,
        pick(pages) ?? '',
        pick(threads),
        next(20),
      ];
      const parts = [text('x '), mention(pick(users) ?? owner)];
      if (thread === undefined || kind < 3)
        return code(user, 'POST', threadsOf(ws, page), { parts });
      const at = `${threadsOf(ws, thread.pageId)}/${thread.id}`;
      const comment = pick(thread.comments);
      const own = `${at}/comments/${comment?.id}`;
      const author = comment?.author?.userId ?? user;
      if (kind < 8) return code(user, 'POST', `${at}/comments`, { parts });
      if (kind < 10) return code(author, 'PATCH', own, { parts });
      if (kind < 13) return code(author, 'DELETE', own);
      if (kind < 14) return code(user, 'POST', `${at}/resolve`);
      if (kind < 15) return code(user, 'POST', `${at}/reopen`);
      if (kind < 16) return code(user, 'POST', `${base}/inbox/read`);
      if (kind < 17) return code(owner, 'POST', `/v1/pages/${page}/trash`);
      if (kind < 18) return code(owner, 'POST', `/v1/pages/${page}/restore`);
      const level = pick(['none', 'read', 'comment', 'manage']);
      return code(owner, 'PUT', `${base}/pages/${page}/grants/${member}`, { level });
    };
    for (let round = 0; round < 15; round += 1) {
      const known: ThreadJson[] = [];
      for (const page of pages) {
        await code(owner, 'POST', `/v1/pages/${page}/restore`);
        const list = await ok<ThreadsJson>(owner, 'GET', `${threadsOf(ws, page)}?state=all`);
        known.push(...list.threads);
      }
      const changes = Array.from({ length: 30 }, () => changeOf(known));
      for (const result of await Promise.all(changes)) seen.add(result);
      await assertSound(`round ${round}`);
    }
    for (const result of ['200', '201', '204', '400 mention_not_allowed', '404 page_not_found'])
      assert.ok(seen.has(result), `${result} in ${[...seen].join(', ')}`);
    assert.ok(![...seen].some((result) => result.startsWith('5')), [...seen].join(', '));
  });

  await t.test('a large inbox and a long thread stay fast', async () => {
    const ws = await workspace('comments-large');
    // 200 pages with 50 threads each, all of them about the same member.
    await adminPool.query(
      `WITH p AS (INSERT INTO pages (workspace_id, title) SELECT $1, 'P' || n FROM generate_series(1, 200) n RETURNING id),
        t AS (INSERT INTO comment_threads (workspace_id, page_id, position) SELECT $1, p.id, n FROM p CROSS JOIN generate_series(1, 50) n RETURNING id),
        c AS (INSERT INTO comments (workspace_id, thread_id, position, author_id, body) SELECT $1, t.id, 1, $2, '[{"type": "text", "text": "x"}]' FROM t RETURNING id)
       INSERT INTO comment_notifications (workspace_id, user_id, comment_id, kind) SELECT $1, $3, c.id, 'mention' FROM c`,
      [ws, owner, member],
    );
    const page = await make(ws, 'Long');
    const thread = await start(owner, ws, page, [text('0')]);
    await adminPool.query(
      `INSERT INTO comments (workspace_id, thread_id, position, author_id, body) SELECT $1, $2, n, $3, '[{"type": "text", "text": "x"}]' FROM generate_series(2, 10000) n`,
      [ws, thread.id, owner],
    );
    await adminPool.query('ANALYZE');
    const timed = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
      const start = performance.now();
      const result = await run();
      const ms = Math.round(performance.now() - start);
      t.diagnostic(`${label}: ${ms} ms`);
      assert.ok(ms < 10_000, `${label} took ${ms} ms`);
      return result;
    };
    const inbox = await timed('inbox of 10,000 entries on 200 pages', () =>
      ok<InboxJson>(member, 'GET', `/v1/workspaces/${ws}/inbox`),
    );
    assert.equal(inbox.entries.length, 50);
    assert.equal(await timed('count of 10,000 unread', () => unread(member, ws)), 10_000);
    const list = await timed('100 of 10,000 comments', () =>
      ok<ThreadsJson>(owner, 'GET', threadsOf(ws, page)),
    );
    assert.equal(list.threads[0]?.commentCount, 10_000);
    assert.equal(list.threads[0]?.comments.length, 100);
    await timed('reading 10,000 entries', () =>
      code(member, 'POST', `/v1/workspaces/${ws}/inbox/read`),
    );
    assert.equal(await unread(member, ws), 0);
    await assertSound('large');
  });
});
