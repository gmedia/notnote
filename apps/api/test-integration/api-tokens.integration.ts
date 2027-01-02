import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { applyMigrations } from '@notnote/db-engine';
import { Pool } from 'pg';
import {
  PERSONAL_TOKEN_PATTERN,
  resolveStubUserId,
  runServer,
  type Environment,
  type SignalSource,
} from '../dist/index.js';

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

interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly json: unknown;
}

async function request(
  baseUrl: string,
  method: string,
  path: string,
  options: { readonly authorization?: string; readonly body?: unknown } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (options.authorization !== undefined) {
    headers['authorization'] = options.authorization;
  }
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: response.status, headers: response.headers, text, json };
}

function errorCode(json: unknown): string | undefined {
  if (typeof json !== 'object' || json === null) {
    return undefined;
  }
  const error = (json as { error?: unknown }).error;
  if (typeof error === 'string') {
    return error;
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return undefined;
}

function stub(user: string): string {
  return `Bearer stub:${user}`;
}

test('personal API tokens over migrated Postgres RLS', { timeout: 120_000 }, async () => {
  const baseAppUrl = requireEnv('DATABASE_URL');
  const baseAdminUrl = requireEnv('DATABASE_ADMIN_URL');
  const testDb = `notnote_api_tokens_it_${randomBytes(6).toString('hex')}`;
  assert.match(testDb, /^notnote_api_tokens_it_[0-9a-f]{12}$/);
  const adminTestUrl = withDatabaseName(baseAdminUrl, testDb);
  const appTestUrl = withDatabaseName(baseAppUrl, testDb);

  const maintenancePool = new Pool({ connectionString: baseAdminUrl, max: 1 });
  const adminPool = new Pool({ connectionString: adminTestUrl, max: 4 });
  const appPool = new Pool({ connectionString: appTestUrl, max: 4 });
  const poolErrors: Error[] = [];
  for (const pool of [maintenancePool, adminPool, appPool]) {
    pool.on('error', (error: Error) => poolErrors.push(error));
  }

  let createdDb = false;
  let signals: EventEmitter | undefined;
  let runDone: Promise<number> | undefined;
  try {
    await maintenancePool.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
    createdDb = true;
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

    const outChunks: string[] = [];
    const errChunks: string[] = [];
    const env = {
      API_HOST: '127.0.0.1',
      API_PORT: '0',
      DATABASE_URL: appTestUrl,
      DATABASE_ADMIN_URL: adminTestUrl,
    } satisfies Environment;
    signals = new EventEmitter();
    runDone = runServer({
      env,
      signals: signals as unknown as SignalSource,
      stdout: { write: (text: string) => void outChunks.push(text) },
      stderr: { write: (text: string) => void errChunks.push(text) },
    });
    void runDone.catch(() => undefined);

    let baseUrl = '';
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const match = /Listening on (http:\/\/[^\s]+)/.exec(outChunks.join(''));
      if (match?.[1] !== undefined) {
        baseUrl = match[1];
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(
      baseUrl !== '',
      `runServer did not start; stderr length ${errChunks.join('').length}`,
    );

    const alice = resolveStubUserId('alice');
    const bob = resolveStubUserId('bob');
    const workspaceReply = await request(baseUrl, 'POST', '/v1/workspaces', {
      authorization: stub('alice'),
      body: { name: 'API Token IT', slug: `api-token-it-${randomBytes(4).toString('hex')}` },
    });
    assert.equal(workspaceReply.status, 201);
    const workspace = workspaceReply.json as { id: string };

    const createReply = await request(baseUrl, 'POST', '/v1/auth/tokens', {
      authorization: stub('alice'),
      body: { name: 'CLI token' },
    });
    assert.equal(createReply.status, 201);
    assert.equal(createReply.headers.get('cache-control'), 'no-store');
    const created = createReply.json as {
      token: string;
      apiToken: {
        id: string;
        name: string;
        prefix: string;
        createdAt: string;
        lastUsedAt: string | null;
      };
    };
    assert.match(created.token, PERSONAL_TOKEN_PATTERN);
    assert.equal(created.token.length, 47);
    assert.equal(created.apiToken.name, 'CLI token');
    assert.equal(created.apiToken.prefix, created.token.slice(0, 12));
    assert.equal(created.apiToken.lastUsedAt, null);
    assert.deepEqual(Object.keys(created.apiToken).sort(), [
      'createdAt',
      'id',
      'lastUsedAt',
      'name',
      'prefix',
    ]);
    const tokenId = created.apiToken.id;

    const storedRows = await adminPool.query<{
      user_id: string;
      name: string;
      token_hash: string;
      token_prefix: string;
      last_used_at: Date | null;
      row_text: string;
    }>(
      'SELECT user_id, name, token_hash, token_prefix, last_used_at, row_to_json(api_tokens)::text AS row_text FROM api_tokens',
    );
    assert.equal(storedRows.rows.length, 1);
    const stored = storedRows.rows[0];
    assert.ok(stored !== undefined);
    assert.equal(String(stored.user_id).toLowerCase(), alice);
    assert.equal(stored.name, 'CLI token');
    assert.equal(stored.token_hash, createHash('sha256').update(created.token).digest('hex'));
    assert.equal(stored.token_prefix, created.apiToken.prefix);
    assert.equal(stored.last_used_at, null);
    assert.equal(
      stored.row_text.includes(created.token),
      false,
      'plaintext token must not be stored',
    );

    const viaToken = await request(baseUrl, 'GET', '/v1/workspaces', {
      authorization: `Bearer ${created.token}`,
    });
    assert.equal(viaToken.status, 200);
    assert.deepEqual(
      (viaToken.json as { id: string }[]).map((item) => item.id),
      [workspace.id],
    );

    const listed = await request(baseUrl, 'GET', '/v1/auth/tokens', {
      authorization: stub('alice'),
    });
    assert.equal(listed.status, 200);
    assert.equal(listed.headers.get('cache-control'), 'no-store');
    const tokens = (
      listed.json as {
        tokens: { id: string; lastUsedAt: string | null; prefix: string; name: string }[];
      }
    ).tokens;
    assert.equal(tokens.length, 1);
    assert.equal(tokens[0]?.id, tokenId);
    assert.notEqual(tokens[0]?.lastUsedAt, null);
    assert.equal(listed.text.includes(created.token), false);
    assert.equal(
      listed.text.includes(createHash('sha256').update(created.token).digest('hex')),
      false,
    );

    const usedRow = await adminPool.query<{ last_used_at: Date | null }>(
      'SELECT last_used_at FROM api_tokens WHERE id = $1',
      [tokenId],
    );
    assert.notEqual(usedRow.rows[0]?.last_used_at, null);

    const noGuc = await appPool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM api_tokens',
    );
    assert.equal(noGuc.rows[0]?.count, 0, 'RLS fails closed without app.user_id');
    const rlsClient = await appPool.connect();
    try {
      await rlsClient.query('BEGIN');
      await rlsClient.query("SELECT set_config('app.user_id', $1, true)", [alice]);
      const aliceCount = await rlsClient.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM api_tokens',
      );
      assert.equal(aliceCount.rows[0]?.count, 1);
      await rlsClient.query('ROLLBACK');

      await rlsClient.query('BEGIN');
      await rlsClient.query("SELECT set_config('app.user_id', $1, true)", [bob]);
      const bobCount = await rlsClient.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM api_tokens',
      );
      assert.equal(bobCount.rows[0]?.count, 0);
      await rlsClient.query('ROLLBACK');
    } finally {
      rlsClient.release();
    }

    const bobList = await request(baseUrl, 'GET', '/v1/auth/tokens', {
      authorization: stub('bob'),
    });
    assert.equal(bobList.status, 200);
    assert.deepEqual(bobList.json, { tokens: [] });
    const bobDelete = await request(baseUrl, 'DELETE', `/v1/auth/tokens/${tokenId}`, {
      authorization: stub('bob'),
    });
    assert.equal(bobDelete.status, 404);
    assert.equal(errorCode(bobDelete.json), 'token_not_found');
    assert.equal(
      (
        await request(baseUrl, 'GET', '/v1/workspaces', {
          authorization: `Bearer ${created.token}`,
        })
      ).status,
      200,
    );

    const revokeReply = await request(baseUrl, 'DELETE', `/v1/auth/tokens/${tokenId}`, {
      authorization: stub('alice'),
    });
    assert.equal(revokeReply.status, 204);
    assert.equal(revokeReply.headers.get('cache-control'), 'no-store');
    assert.equal(revokeReply.text, '');
    const remainingRows = await adminPool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM api_tokens',
    );
    assert.equal(remainingRows.rows[0]?.count, 0);

    const afterRevoke = await request(baseUrl, 'GET', '/v1/workspaces', {
      authorization: `Bearer ${created.token}`,
    });
    assert.equal(afterRevoke.status, 401);
    assert.equal(errorCode(afterRevoke.json), 'invalid_token');
    assert.equal(afterRevoke.text.includes(created.token), false);

    const carol = resolveStubUserId('carol');
    const carolBefore = await adminPool.query('SELECT 1 FROM users WHERE id = $1', [carol]);
    assert.equal(carolBefore.rows.length, 0);
    const firstTokenReply = await request(baseUrl, 'POST', '/v1/auth/tokens', {
      authorization: stub('carol'),
      body: { name: 'First token' },
    });
    assert.equal(firstTokenReply.status, 201);
    const carolToken = firstTokenReply.json as { token: string; apiToken: { id: string } };
    const carolUser = await adminPool.query<{ oidc_subject: string; display_name: string }>(
      'SELECT oidc_subject, display_name FROM users WHERE id = $1',
      [carol],
    );
    assert.deepEqual(carolUser.rows, [{ oidc_subject: `stub:${carol}`, display_name: carol }]);
    const carolWorkspaces = await request(baseUrl, 'GET', '/v1/workspaces', {
      authorization: `Bearer ${carolToken.token}`,
    });
    assert.equal(carolWorkspaces.status, 200);
    assert.deepEqual(carolWorkspaces.json, []);
    const carolRevoke = await request(
      baseUrl,
      'DELETE',
      `/v1/auth/tokens/${carolToken.apiToken.id}`,
      {
        authorization: stub('carol'),
      },
    );
    assert.equal(carolRevoke.status, 204);

    assert.equal(errChunks.join(''), '');
    assert.ok(outChunks.join('').includes(`Listening on ${baseUrl}`));

    signals.emit('SIGTERM');
    assert.equal(await runDone, 0);
    runDone = undefined;
  } finally {
    if (runDone !== undefined) {
      signals?.emit('SIGTERM');
      await runDone.catch(() => undefined);
    }
    await Promise.all([
      adminPool.end().catch(() => undefined),
      appPool.end().catch(() => undefined),
    ]);
    if (createdDb) {
      try {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const backends = await maintenancePool.query(
            'SELECT count(*)::int AS c FROM pg_stat_activity WHERE datname = $1',
            [testDb],
          );
          if (Number(backends.rows[0]?.c) === 0) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      } catch {
        // DROP DATABASE ... WITH (FORCE) below still terminates leftover backends.
      }
      await maintenancePool.query(`DROP DATABASE IF EXISTS "${testDb}" WITH (FORCE)`);
      const remaining = await maintenancePool.query(
        'SELECT count(*)::int AS c FROM pg_database WHERE datname = $1',
        [testDb],
      );
      assert.equal(Number(remaining.rows[0]?.c), 0, 'temporary test database must be dropped');
    }
    await maintenancePool.end();
    assert.deepEqual(poolErrors, []);
  }
});
