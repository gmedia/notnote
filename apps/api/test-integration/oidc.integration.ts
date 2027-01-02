import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import test from 'node:test';
import { applyMigrations } from '@notnote/db-engine';
import { Pool } from 'pg';
import {
  resolveOidcUserId,
  runServer,
  type Environment,
  type SignalSource,
} from '../dist/index.js';

const CLIENT_ID = 'notnote-it-client';
const CLIENT_SECRET = 'notnote-it-client-secret-value';
const SESSION_SECRET = 'integration-session-secret-at-least-32-chars';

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

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.setHeader('content-length', Buffer.byteLength(body));
  response.end(body);
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      server.off('error', reject);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Server did not bind a TCP address'));
        return;
      }
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  if (!server.listening) {
    return;
  }
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

async function findFreePort(): Promise<number> {
  const probe = createServer();
  const url = await listen(probe);
  const port = Number(new URL(url).port);
  await closeServer(probe);
  return port;
}

async function readRequestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

interface FakeProvider {
  readonly issuer: string;
  readonly port: number;
  readonly server: Server;
  setLoginExpectations(code: string, nonce: string, challenge: string): void;
  setRedirectUri(redirectUri: string): void;
  tokenRequests(): number;
  close(): Promise<void>;
}

async function startFakeProvider(): Promise<FakeProvider> {
  const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicJwk = {
    ...keyPair.publicKey.export({ format: 'jwk' }),
    kid: 'it-key-1',
    alg: 'RS256',
    use: 'sig',
  };
  let issuer = '';
  let redirectUri = '';
  let expectedCode = '';
  let expectedNonce = '';
  let expectedChallenge = '';
  let tokenRequestCount = 0;

  const server = createServer((request, response) => {
    void handleProviderRequest(request, response).catch(() => {
      if (!response.headersSent) {
        sendJson(response, 500, { error: 'server_error' });
      } else {
        response.end();
      }
    });
  });

  async function handleProviderRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
      sendJson(response, 200, {
        issuer: `${issuer}/`,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
      });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/jwks') {
      sendJson(response, 200, { keys: [publicJwk] });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/token') {
      tokenRequestCount += 1;
      const body = new URLSearchParams(await readRequestBody(request));
      const verifier = body.get('code_verifier') ?? '';
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const valid =
        body.get('grant_type') === 'authorization_code' &&
        body.get('code') === expectedCode &&
        body.get('redirect_uri') === redirectUri &&
        body.get('client_id') === CLIENT_ID &&
        body.get('client_secret') === CLIENT_SECRET &&
        verifier.length > 0 &&
        challenge === expectedChallenge;
      if (!valid) {
        sendJson(response, 400, { error: 'invalid_grant' });
        return;
      }
      const nowSeconds = Math.floor(Date.now() / 1000);
      const header = encodeSegment({ alg: 'RS256', kid: 'it-key-1', typ: 'JWT' });
      const payload = encodeSegment({
        iss: issuer,
        aud: CLIENT_ID,
        sub: 'integration-user',
        iat: nowSeconds - 5,
        exp: nowSeconds + 300,
        nonce: expectedNonce,
        name: 'Integration OIDC User',
        email: 'integration@example.test',
      });
      const signature = cryptoSign(
        'RSA-SHA256',
        Buffer.from(`${header}.${payload}`),
        keyPair.privateKey,
      ).toString('base64url');
      sendJson(response, 200, {
        access_token: 'fake-access-token',
        token_type: 'Bearer',
        id_token: `${header}.${payload}.${signature}`,
      });
      return;
    }
    sendJson(response, 404, { error: 'not_found' });
  }

  const url = await listen(server);
  issuer = url;
  const port = Number(new URL(url).port);
  return {
    issuer,
    port,
    server,
    setLoginExpectations(code, nonce, challenge) {
      expectedCode = code;
      expectedNonce = nonce;
      expectedChallenge = challenge;
    },
    setRedirectUri(value) {
      redirectUri = value;
    },
    tokenRequests: () => tokenRequestCount,
    close: () => closeServer(server),
  };
}

function cookieHeaderFromSetCookie(setCookies: readonly string[], name: string): string {
  const raw = setCookies.find((cookie) => cookie.startsWith(`${name}=`));
  assert.ok(raw !== undefined, `missing ${name} cookie`);
  const value = raw.slice(name.length + 1).split(';')[0] ?? '';
  return `${name}=${value}`;
}

test(
  'OIDC login, signed session, provisioning and workspace creation over Postgres',
  { timeout: 120_000 },
  async () => {
    const baseAppUrl = requireEnv('DATABASE_URL');
    const baseAdminUrl = requireEnv('DATABASE_ADMIN_URL');
    const testDb = `notnote_api_oidc_it_${randomBytes(6).toString('hex')}`;
    assert.match(testDb, /^notnote_api_oidc_it_[0-9a-f]{12}$/);
    const adminTestUrl = withDatabaseName(baseAdminUrl, testDb);
    const appTestUrl = withDatabaseName(baseAppUrl, testDb);

    const maintenancePool = new Pool({ connectionString: baseAdminUrl, max: 1 });
    const adminPool = new Pool({ connectionString: adminTestUrl, max: 4 });
    const poolErrors: Error[] = [];
    for (const pool of [maintenancePool, adminPool]) {
      pool.on('error', (error: Error) => poolErrors.push(error));
    }

    let createdDb = false;
    let provider: FakeProvider | undefined;
    let signals: EventEmitter | undefined;
    let runDone: Promise<number> | undefined;
    try {
      await maintenancePool.query(`CREATE DATABASE "${testDb}" TEMPLATE template0`);
      createdDb = true;
      await applyMigrations(adminPool);

      provider = await startFakeProvider();
      const apiPort = await findFreePort();
      const redirectUri = `http://127.0.0.1:${apiPort}/v1/auth/callback`;
      provider.setRedirectUri(redirectUri);

      const outChunks: string[] = [];
      const errChunks: string[] = [];
      const env = {
        API_HOST: '127.0.0.1',
        API_PORT: String(apiPort),
        DATABASE_URL: appTestUrl,
        DATABASE_ADMIN_URL: adminTestUrl,
        OIDC_ISSUER: provider.issuer,
        OIDC_CLIENT_ID: CLIENT_ID,
        OIDC_CLIENT_SECRET: CLIENT_SECRET,
        OIDC_REDIRECT_URI: redirectUri,
        OIDC_PROVIDER_NAME: 'Fake OIDC',
        OIDC_POST_LOGIN_REDIRECT: '/',
        SESSION_SECRET,
        SESSION_TTL_SECONDS: '600',
        AUTH_STUB_DISABLED: 'true',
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
      assert.equal(baseUrl, `http://127.0.0.1:${apiPort}`);

      const configResponse = await fetch(`${baseUrl}/v1/auth/config`);
      assert.equal(configResponse.status, 200);
      assert.deepEqual(await configResponse.json(), {
        oidc: true,
        stub: false,
        providerName: 'Fake OIDC',
        loginUrl: '/v1/auth/login',
      });

      const loginResponse = await fetch(`${baseUrl}/v1/auth/login`, { redirect: 'manual' });
      assert.equal(loginResponse.status, 302);
      const location = loginResponse.headers.get('location');
      assert.ok(location !== null, 'missing authorize location');
      const authorizeUrl = new URL(location);
      assert.equal(authorizeUrl.origin, provider.issuer);
      assert.equal(authorizeUrl.pathname, '/authorize');
      const state = authorizeUrl.searchParams.get('state');
      const nonce = authorizeUrl.searchParams.get('nonce');
      const challenge = authorizeUrl.searchParams.get('code_challenge');
      assert.ok(state !== null && state.length > 0);
      assert.ok(nonce !== null && nonce.length > 0);
      assert.ok(challenge !== null && challenge.length > 0);
      assert.equal(authorizeUrl.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(authorizeUrl.searchParams.get('redirect_uri'), redirectUri);
      const stateSetCookies = loginResponse.headers.getSetCookie();
      const stateCookieRaw = stateSetCookies.find((cookie) => cookie.startsWith('notnote_oidc='));
      assert.ok(stateCookieRaw !== undefined, 'missing state cookie');
      assert.match(stateCookieRaw, /; HttpOnly; SameSite=Lax; Path=\/v1\/auth; Max-Age=600$/);
      const stateCookie = cookieHeaderFromSetCookie(stateSetCookies, 'notnote_oidc');

      const code = `it-code-${randomBytes(8).toString('hex')}`;
      provider.setLoginExpectations(code, nonce, challenge);
      const callbackResponse = await fetch(
        `${baseUrl}/v1/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
        { headers: { cookie: stateCookie }, redirect: 'manual' },
      );
      assert.equal(callbackResponse.status, 302);
      assert.equal(callbackResponse.headers.get('location'), '/');
      assert.equal(callbackResponse.headers.get('cache-control'), 'no-store');
      const callbackSetCookies = callbackResponse.headers.getSetCookie();
      const sessionCookieRaw = callbackSetCookies.find((cookie) =>
        cookie.startsWith('notnote_session='),
      );
      assert.ok(sessionCookieRaw !== undefined, 'missing session cookie');
      assert.match(sessionCookieRaw, /; HttpOnly; SameSite=Lax; Path=\/; Max-Age=600$/);
      assert.ok(
        callbackSetCookies.some(
          (cookie) => cookie === 'notnote_oidc=; HttpOnly; SameSite=Lax; Path=/v1/auth; Max-Age=0',
        ),
        'state cookie must be cleared',
      );
      const sessionCookie = cookieHeaderFromSetCookie(callbackSetCookies, 'notnote_session');

      const expectedUserId = resolveOidcUserId(provider.issuer, 'integration-user');
      const sessionResponse = await fetch(`${baseUrl}/v1/auth/session`, {
        headers: { cookie: sessionCookie },
      });
      assert.equal(sessionResponse.status, 200);
      assert.deepEqual(await sessionResponse.json(), {
        user: {
          id: expectedUserId,
          displayName: 'Integration OIDC User',
          email: 'integration@example.test',
        },
      });

      const userRows = await adminPool.query(
        'SELECT id, oidc_subject, display_name, email FROM users WHERE id = $1',
        [expectedUserId],
      );
      assert.equal(userRows.rows.length, 1);
      assert.equal(String(userRows.rows[0]?.id).toLowerCase(), expectedUserId);
      assert.equal(userRows.rows[0]?.oidc_subject, `${provider.issuer}|integration-user`);
      assert.equal(userRows.rows[0]?.display_name, 'Integration OIDC User');
      assert.equal(userRows.rows[0]?.email, 'integration@example.test');

      const slug = `oidc-it-${randomBytes(4).toString('hex')}`;
      const createdWorkspace = await fetch(`${baseUrl}/v1/workspaces`, {
        method: 'POST',
        headers: { cookie: sessionCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'OIDC IT Workspace', slug }),
      });
      assert.equal(createdWorkspace.status, 201);
      const workspace = (await createdWorkspace.json()) as { id: string; slug: string };
      assert.equal(workspace.slug, slug);

      const listed = await fetch(`${baseUrl}/v1/workspaces`, {
        headers: { cookie: sessionCookie },
      });
      assert.equal(listed.status, 200);
      const listedWorkspaces = (await listed.json()) as { id: string }[];
      assert.deepEqual(
        listedWorkspaces.map((item) => item.id),
        [workspace.id],
      );

      const stubRejected = await fetch(`${baseUrl}/v1/workspaces`, {
        headers: { authorization: 'Bearer stub:alice' },
      });
      assert.equal(stubRejected.status, 401);
      assert.equal(
        ((await stubRejected.json()) as { error: { code: string } }).error.code,
        'invalid_token',
      );

      const logout = await fetch(`${baseUrl}/v1/auth/logout`, {
        method: 'POST',
        headers: { cookie: sessionCookie },
      });
      assert.equal(logout.status, 204);
      assert.equal(
        logout.headers.getSetCookie().find((cookie) => cookie.startsWith('notnote_session=')),
        'notnote_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
      );
      const clearedSessionCookie = cookieHeaderFromSetCookie(
        logout.headers.getSetCookie(),
        'notnote_session',
      );
      const afterLogout = await fetch(`${baseUrl}/v1/auth/session`, {
        headers: { cookie: clearedSessionCookie },
      });
      assert.equal(afterLogout.status, 401);

      assert.equal(provider.tokenRequests(), 1);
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
      if (provider !== undefined) {
        await provider.close();
      }
      await adminPool.end().catch(() => undefined);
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
  },
);
