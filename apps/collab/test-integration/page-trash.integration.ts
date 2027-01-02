import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { applyMigrations } from '@notnote/db-engine';
import { Pool } from 'pg';
import WebSocket from 'ws';
import { createCollabServer } from '../dist/index.js';

const CLOSE_FORBIDDEN = 4403;
/** Product spec 3.2: access ends within 10 seconds after the commit. */
const ACCESS_ENDS_WITHIN_MS = 10_000;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') throw new Error(`${name} must be set`);
  return value;
}
const inDatabase = (base: string, database: string) =>
  Object.assign(new URL(base), { pathname: `/${database}` }).href;

test('sessions end when a parent page goes to the trash', { timeout: 60_000 }, async (t) => {
  const database = `notnote_collab_trash_it_${randomBytes(6).toString('hex')}`;
  const adminUrl = requireEnv('DATABASE_ADMIN_URL');
  const maintenance = new Pool({ connectionString: adminUrl, max: 1 });
  await maintenance.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
  const adminPool = new Pool({ connectionString: inDatabase(adminUrl, database), max: 1 });
  const appPool = new Pool({
    connectionString: inDatabase(requireEnv('DATABASE_URL'), database),
    max: 4,
  });
  const poolErrors: Error[] = [];
  // Dropping the database can still end connections that the pools are closing.
  for (const pool of [adminPool, appPool]) pool.on('error', (error) => poolErrors.push(error));
  await applyMigrations(adminPool);
  const collab = await createCollabServer({ port: 0, appPool });
  const sockets: WebSocket[] = [];
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await collab.close();
    await Promise.all([appPool.end(), adminPool.end()]);
    await maintenance.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await maintenance.end();
  });

  const [ws, user, parent, child, other] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  await adminPool.query('INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3)', [
    ws,
    'W',
    ws,
  ]);
  await adminPool.query('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
    user,
    `stub:${user}`,
    'U',
  ]);
  await adminPool.query('INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)', [
    ws,
    user,
  ]);
  for (const [id, parentId] of [
    [parent, null],
    [child, parent],
    [other, null],
  ])
    await adminPool.query(
      "INSERT INTO pages (workspace_id, id, title, parent_id) VALUES ($1, $2, 'P', $3)",
      [ws, id, parentId],
    );
  // An own grant on the page does not open the trash either.
  await adminPool.query(
    "INSERT INTO grants (workspace_id, page_id, user_id, level) VALUES ($1, $2, $3, 'manage')",
    [ws, child, user],
  );

  const open = async (pageId: string) => {
    const query = new URLSearchParams({ workspaceId: ws, pageId, subject: user });
    const socket = new WebSocket(`ws://127.0.0.1:${collab.port}/collab?${query}`);
    sockets.push(socket);
    const closed = once(socket, 'close').then(([code]) => Number(code));
    await once(socket, 'open');
    return { socket, closed };
  };
  /** Whether the socket is still open after a time in which a refused one is closed. */
  const staysOpen = (session: { closed: Promise<number> }) =>
    Promise.race([
      session.closed.then(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 1_000)),
    ]);

  const sessions = [await open(parent), await open(child)];
  const untouched = await open(other);
  for (const session of [...sessions, untouched]) assert.equal(await staysOpen(session), true);

  // The same change as `TRASH_PAGES_SQL` of the API makes.
  await adminPool.query(
    'UPDATE pages SET trash_root_id = $2::uuid, trashed_at = CASE WHEN id = $2::uuid THEN now() END WHERE workspace_id = $1 AND id = ANY($3::uuid[])',
    [ws, parent, [parent, child]],
  );
  const start = performance.now();
  for (const { closed } of sessions) assert.equal(await closed, CLOSE_FORBIDDEN);
  const ms = Math.round(performance.now() - start);
  t.diagnostic(`sessions ended after ${ms} ms`);
  assert.ok(ms < ACCESS_ENDS_WITHIN_MS);
  assert.equal(await staysOpen(untouched), true);

  for (const id of [parent, child])
    assert.equal(await (await open(id)).closed, CLOSE_FORBIDDEN, 'no new session in the trash');

  await adminPool.query(
    'UPDATE pages SET trash_root_id = NULL, trashed_at = NULL WHERE workspace_id = $1',
    [ws],
  );
  for (const id of [parent, child]) assert.equal(await staysOpen(await open(id)), true);
  assert.deepEqual(poolErrors, []);
});

test(
  'collaboration sessions use group grants and close when the group loses edit',
  { timeout: 60_000 },
  async (t) => {
    const database = `notnote_collab_groups_it_${randomBytes(6).toString('hex')}`;
    const adminUrl = requireEnv('DATABASE_ADMIN_URL');
    const maintenance = new Pool({ connectionString: adminUrl, max: 1 });
    await maintenance.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
    const adminPool = new Pool({ connectionString: inDatabase(adminUrl, database), max: 1 });
    const appPool = new Pool({
      connectionString: inDatabase(requireEnv('DATABASE_URL'), database),
      max: 4,
    });
    const poolErrors: Error[] = [];
    for (const pool of [adminPool, appPool]) pool.on('error', (error) => poolErrors.push(error));
    await applyMigrations(adminPool);
    const collab = await createCollabServer({ port: 0, appPool });
    const sockets: WebSocket[] = [];
    t.after(async () => {
      for (const socket of sockets) socket.terminate();
      await collab.close();
      await Promise.all([appPool.end(), adminPool.end()]);
      await maintenance.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await maintenance.end();
    });

    const [ws, user, page, group] = Array.from({ length: 4 }, () => randomUUID());
    assert.ok(ws && user && page && group);
    await adminPool.query('INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3)', [
      ws,
      'W',
      ws,
    ]);
    await adminPool.query(
      'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)',
      [user, `stub:${user}`, 'U'],
    );
    await adminPool.query('INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)', [
      ws,
      user,
    ]);
    await adminPool.query("INSERT INTO pages (workspace_id, id, title) VALUES ($1, $2, 'P')", [
      ws,
      page,
    ]);
    await adminPool.query('INSERT INTO groups (workspace_id, id, name) VALUES ($1, $2, $3)', [
      ws,
      group,
      'Editors',
    ]);
    await adminPool.query(
      'INSERT INTO group_members (workspace_id, group_id, user_id) VALUES ($1, $2, $3)',
      [ws, group, user],
    );
    await adminPool.query(
      "INSERT INTO grants (workspace_id, page_id, group_id, level) VALUES ($1, $2, $3, 'edit')",
      [ws, page, group],
    );

    const open = async () => {
      const query = new URLSearchParams({ workspaceId: ws, pageId: page, subject: user });
      const socket = new WebSocket(`ws://127.0.0.1:${collab.port}/collab?${query}`);
      sockets.push(socket);
      const closed = once(socket, 'close').then(([code]) => Number(code));
      await once(socket, 'open');
      return { socket, closed };
    };
    const staysOpen = (session: { closed: Promise<number> }) =>
      Promise.race([
        session.closed.then(() => false),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 1_000)),
      ]);

    const allowed = await open();
    assert.equal(await staysOpen(allowed), true);

    await adminPool.query(
      "UPDATE grants SET level = 'read' WHERE workspace_id = $1 AND page_id = $2 AND group_id = $3",
      [ws, page, group],
    );
    assert.equal(await allowed.closed, CLOSE_FORBIDDEN);

    await adminPool.query(
      "UPDATE grants SET level = 'edit' WHERE workspace_id = $1 AND page_id = $2 AND group_id = $3",
      [ws, page, group],
    );
    const allowedAgain = await open();
    assert.equal(await staysOpen(allowedAgain), true);

    await adminPool.query(
      "INSERT INTO grants (workspace_id, page_id, user_id, level) VALUES ($1, $2, $3, 'none')",
      [ws, page, user],
    );
    assert.equal(await (await open()).closed, CLOSE_FORBIDDEN);
    assert.deepEqual(poolErrors, []);
  },
);
