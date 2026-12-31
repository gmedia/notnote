import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { applyMigrations } from '@notnote/db-engine';
import { Pool, type PoolClient } from 'pg';
import {
  createPostgresDatabaseRowsStore,
  createPostgresWorkspacePageStore,
  resolveStubUserId,
  runServer,
} from '../dist/index.js';

export const WS_SQL = 'INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3)';
export const MEM_SQL = 'INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)';
export const withDb = (b: string, n: string) => b.replace(/\/[^/]*$/, '/' + n);
export const countSql = async (p: Pool, s: string, v: unknown[]) =>
  Number((await p.query(s, v)).rows[0]?.c);

export type AccessUser = 'owner' | 'guest';
export type AccessReply = { status: number; text: string; json: unknown; code: string | undefined };
type AccessContext = {
  readonly ws: string;
  readonly uid: Readonly<Record<AccessUser, string>>;
  readonly adminPool: Pool;
  readonly pages: ReturnType<typeof createPostgresWorkspacePageStore>;
  call(who: AccessUser, method: string, path: string, body?: unknown): Promise<AccessReply>;
  /** Runs `change` while a request waits for the lock taken by `lock`, then lets it continue. */
  readonly appPool: Pool;
  /** Every statement that the running server has sent on its own `notnote_app` pool so far. */
  readonly serverQueries: readonly string[];
  duringLock(
    lock: readonly [sql: string, params: readonly unknown[]],
    requests: () => Promise<AccessReply>[],
    change: (holder: PoolClient) => Promise<unknown>,
  ): Promise<AccessReply[]>;
};

/**
 * A new temporary database with one workspace, a server on it, and the members `owner` and `guest`.
 * Every session on it has the time zone `timezone`, if there is one. With `now`, the store for rows has
 * this clock and uses `appPool`, so its statements are not in `serverQueries`.
 */
export async function withAccessServer(
  run: (context: AccessContext) => Promise<void>,
  timezone?: string,
  now?: () => Date,
): Promise<void> {
  const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
  const appBase = process.env['DATABASE_URL'] ?? '';
  assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
  const testDb = 'notnote_api_rowacc_it_' + randomBytes(6).toString('hex');
  const env = {
    API_PORT: '0',
    DATABASE_URL: withDb(appBase, testDb),
    DATABASE_ADMIN_URL: withDb(adminBase, testDb),
  };
  const maint = new Pool({ connectionString: adminBase, max: 1 });
  const adminPool = new Pool({ connectionString: env.DATABASE_ADMIN_URL, max: 4 });
  const appPool = new Pool({ connectionString: env.DATABASE_URL, max: 4 });
  const poolErrors: Error[] = [];
  for (const pl of [maint, adminPool, appPool]) pl.on('error', (e: Error) => poolErrors.push(e));
  const signals = new EventEmitter();
  const [out, errs]: [string[], string[]] = [[], []];
  const serverQueries: string[] = [];
  let done: Promise<number> | undefined;
  try {
    await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
    // Before the first connection, because a session keeps the time zone that it started with.
    if (timezone !== undefined)
      await maint.query(`ALTER DATABASE "${testDb}" SET timezone TO '${timezone}'`);
    await applyMigrations(adminPool);
    const uid = {
      owner: resolveStubUserId('rowacc-owner'),
      guest: resolveStubUserId('rowacc-guest'),
    };
    const ws = randomUUID();
    await adminPool.query(WS_SQL, [ws, 'RowAccessWS', 'itra-' + ws.slice(0, 8)]);
    for (const [name, id] of Object.entries(uid)) {
      await adminPool.query(
        'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)',
        [id, 'stub:rowacc-' + name, name],
      );
      await adminPool.query(MEM_SQL, [ws, id]);
    }
    done = runServer({
      env,
      signals,
      stdout: { write: (s: string) => void out.push(s) },
      stderr: { write: (s: string) => void errs.push(s) },
      stopLimitMs: 2_000,
      ...(now === undefined
        ? {}
        : { databaseRowsStore: createPostgresDatabaseRowsStore({ pool: appPool, now }) }),
      createPool: (config) => {
        const pool = new Pool(config);
        if (config.connectionString !== env.DATABASE_URL) return pool;
        return pool.on('connect', (client) => {
          client.query = new Proxy(client.query, {
            apply: (query, self, args: unknown[]) => {
              serverQueries.push(String(args[0]));
              return Reflect.apply(query, self, args);
            },
          });
        });
      },
    });
    for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
      await new Promise((r) => setTimeout(r, 25));
    const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
    assert.ok(url !== '', 'server listening URL not found');
    const call: AccessContext['call'] = async (who, method, path, body) => {
      const res = await fetch(url + path, {
        method,
        headers: {
          authorization: 'Bearer stub:rowacc-' + who,
          'content-type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      const json: unknown = text === '' ? undefined : JSON.parse(text);
      const error = (json as { error?: { code?: string } | string } | undefined)?.error;
      return {
        status: res.status,
        text,
        json,
        code: typeof error === 'string' ? error : error?.code,
      };
    };
    const duringLock: AccessContext['duringLock'] = async ([sql, params], requests, change) => {
      const waiting =
        "SELECT count(*)::int AS c FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'";
      const holder = await adminPool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(sql, [...params]);
        const running = requests();
        let blocked = 0;
        for (let i = 0; i < 200 && blocked !== running.length; i += 1) {
          await new Promise((r) => setTimeout(r, 25));
          blocked = await countSql(maint, waiting, [testDb]);
        }
        assert.equal(blocked, running.length, 'every request must wait for the lock');
        await change(holder);
        await holder.query('COMMIT');
        return await Promise.all(running);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    };
    const pages = createPostgresWorkspacePageStore({ pool: appPool, adminPool });
    await run({ ws, uid, adminPool, appPool, serverQueries, pages, call, duringLock });
    signals.emit('SIGTERM');
    assert.equal(await done, 0);
    done = undefined;
    assert.deepEqual(errs, []);
    assert.deepEqual(poolErrors, []);
  } finally {
    if (done !== undefined) {
      signals.emit('SIGTERM');
      await done;
    }
    await Promise.all([appPool.end(), adminPool.end()]);
    await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
    await maint.end();
  }
}
