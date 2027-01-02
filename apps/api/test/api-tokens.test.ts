import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PERSONAL_TOKEN_PATTERN,
  PERSONAL_TOKEN_PREFIX,
  createInMemoryPersonalTokenStore,
  hashPersonalToken,
  parsePersonalTokenName,
  parseBearerPersonalToken,
  type PersonalTokenDto,
} from '../src/api-tokens';
import { resolveStubUserId } from '../src/auth';
import type { OidcConfig } from '../src/oidc';
import { createApiServer, type ApiServerOptions } from '../src/server';
import { SESSION_COOKIE_NAME, signSessionToken } from '../src/session';

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }
});

async function startServer(options: ApiServerOptions = {}) {
  const server = createApiServer(options);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected a TCP address');
  }
  return { server, url: `http://127.0.0.1:${address.port}` };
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
  options: {
    readonly authorization?: string;
    readonly cookie?: string;
    readonly body?: unknown;
  } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (options.authorization !== undefined) {
    headers['authorization'] = options.authorization;
  }
  if (options.cookie !== undefined) {
    headers['cookie'] = options.cookie;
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

function stub(user: string): string {
  return `Bearer stub:${user}`;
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

function errorMessage(json: unknown): string | undefined {
  if (typeof json !== 'object' || json === null) {
    return undefined;
  }
  const error = (json as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null || !('message' in error)) {
    return undefined;
  }
  return typeof error.message === 'string' ? error.message : undefined;
}

const ALICE = resolveStubUserId('alice');
const BOB = resolveStubUserId('bob');
const SESSION_SECRET = 'session-secret-value-that-is-at-least-32-characters';

function oidcConfig(): OidcConfig {
  return {
    issuer: 'https://id.example.test',
    clientId: 'notnote-client',
    clientSecret: 'client-secret-value-for-tests',
    redirectUri: 'https://app.example.test/v1/auth/callback',
    scopes: 'openid profile email',
    providerName: 'Test SSO',
    postLoginRedirect: '/',
    sessionSecret: SESSION_SECRET,
    sessionTtlSeconds: 3600,
    secureCookies: true,
  };
}

describe('API token helpers', () => {
  it('generates ntn_ tokens with 32 random bytes and hashes them with lowercase SHA-256', async () => {
    const store = createInMemoryPersonalTokenStore({
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      createId: () => '11111111-1111-4111-8111-111111111111',
    });
    const created = await store.create('user-1', 'CLI');
    expect(PERSONAL_TOKEN_PREFIX).toBe('ntn_');
    expect(created.token.length).toBe(47);
    expect(created.token).toMatch(PERSONAL_TOKEN_PATTERN);
    expect(created.token.startsWith('ntn_')).toBe(true);
    expect(created.token.slice(4)).toHaveLength(43);
    expect(created.apiToken.prefix).toBe(created.token.slice(0, 12));
    expect(hashPersonalToken(created.token)).toBe(
      createHash('sha256').update(created.token).digest('hex'),
    );
    expect(hashPersonalToken(created.token)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashPersonalToken('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(Object.keys(created.apiToken).sort()).toEqual([
      'createdAt',
      'id',
      'lastUsedAt',
      'name',
      'prefix',
    ]);
  });

  it('parses token names strictly and trims them', () => {
    expect(parsePersonalTokenName({ name: '  CLI token  ' })).toBe('CLI token');
    expect(parsePersonalTokenName({ name: 'a'.repeat(100) })).toBe('a'.repeat(100));
    expect(parsePersonalTokenName({ name: `${'a'.repeat(100)} ` })).toBe('a'.repeat(100));
    const invalid: unknown[] = [
      null,
      [],
      'name',
      {},
      { name: 'x', extra: true },
      { name: 42 },
      { name: '' },
      { name: '   ' },
      { name: 'a'.repeat(101) },
      { name: 'bad\u0000name' },
      { name: 'bad\nname' },
      { name: 'bad\u007fname' },
    ];
    for (const body of invalid) {
      let caught: unknown;
      try {
        parsePersonalTokenName(body);
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(body)).toMatchObject({
        code: 'invalid_body',
        message: 'name must be 1 to 100 characters without control characters',
      });
    }
  });

  it('parses bearer API tokens with the stub header grammar', () => {
    const token = `${PERSONAL_TOKEN_PREFIX}${'A'.repeat(43)}`;
    expect(parseBearerPersonalToken(`Bearer ${token}`)).toBe(token);
    expect(parseBearerPersonalToken(`bearer ${token}`)).toBe(token);
    expect(parseBearerPersonalToken(`Bearer   ${token}`)).toBe(token);
    expect(parseBearerPersonalToken(`Bearer ${token}`, 2)).toBeNull();
    expect(parseBearerPersonalToken(undefined)).toBeNull();
    expect(parseBearerPersonalToken(`Bearer stub:alice`)).toBeNull();
    expect(parseBearerPersonalToken(`Basic ${token}`)).toBeNull();
    expect(parseBearerPersonalToken(`Bearer ntn_`)).toBeNull();
    expect(parseBearerPersonalToken(`Bearer ${PERSONAL_TOKEN_PREFIX}${'A'.repeat(42)}`)).toBeNull();
    expect(parseBearerPersonalToken(`Bearer ${PERSONAL_TOKEN_PREFIX}${'A'.repeat(44)}`)).toBeNull();
    expect(parseBearerPersonalToken(`Bearer Ntn_${'A'.repeat(43)}`)).toBeNull();
    expect(parseBearerPersonalToken(` Bearer ${token}`)).toBeNull();
    expect(parseBearerPersonalToken(`Bearer ${token} `)).toBeNull();
  });
});

describe('in-memory API token store', () => {
  it('creates, lists newest first, resolves with lastUsedAt and revokes per owner', async () => {
    let nowMs = Date.parse('2026-05-01T00:00:00.000Z');
    const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    let nextId = 0;
    const store = createInMemoryPersonalTokenStore({
      now: () => new Date(nowMs),
      createId: () => {
        const id = ids[nextId] ?? '33333333-3333-4333-8333-333333333333';
        nextId += 1;
        return id;
      },
    });

    const first = await store.create('user-a', 'First');
    nowMs += 1000;
    const second = await store.create('user-a', 'Second');
    expect(first.apiToken).toEqual({
      id: ids[0],
      name: 'First',
      prefix: first.token.slice(0, 12),
      createdAt: '2026-05-01T00:00:00.000Z',
      lastUsedAt: null,
    });
    expect(second.apiToken.createdAt).toBe('2026-05-01T00:00:01.000Z');

    const listed = await store.list('user-a');
    expect(listed.map((token) => token.name)).toEqual(['Second', 'First']);
    expect(JSON.stringify(listed)).not.toContain(first.token);
    expect(JSON.stringify(listed)).not.toContain(second.token);
    expect(JSON.stringify(listed)).not.toContain(hashPersonalToken(first.token));
    expect(await store.list('user-b')).toEqual([]);

    nowMs += 5000;
    expect(await store.resolve(first.token)).toBe('user-a');
    const afterResolve = await store.list('user-a');
    expect(afterResolve.find((token) => token.id === ids[0])?.lastUsedAt).toBe(
      '2026-05-01T00:00:06.000Z',
    );
    expect(afterResolve.find((token) => token.id === ids[1])?.lastUsedAt).toBeNull();
    expect(await store.resolve('not-a-token')).toBeNull();
    expect(await store.resolve(`${PERSONAL_TOKEN_PREFIX}${'z'.repeat(43)}`)).toBeNull();

    expect(await store.revoke('user-b', ids[0] ?? '')).toBe(false);
    expect(await store.resolve(first.token)).toBe('user-a');
    expect(await store.revoke('user-a', 'missing-id')).toBe(false);
    expect(await store.revoke('user-a', ids[0] ?? '')).toBe(true);
    expect(await store.resolve(first.token)).toBeNull();
    expect((await store.list('user-a')).map((token) => token.id)).toEqual([ids[1]]);
  });

  it('orders tokens created at the same time by id ascending', async () => {
    const ids = ['token-b', 'token-a'];
    let nextId = 0;
    const store = createInMemoryPersonalTokenStore({
      now: () => new Date('2026-05-01T00:00:00.000Z'),
      createId: () => {
        const id = ids[nextId] ?? 'token-c';
        nextId += 1;
        return id;
      },
    });
    await store.create('user-a', 'B');
    await store.create('user-a', 'A');
    expect((await store.list('user-a')).map((token) => token.id)).toEqual(['token-a', 'token-b']);
  });
});

describe('API token routes', () => {
  it('requires auth, validates names and keeps 405 Allow headers', async () => {
    const { url } = await startServer();
    const unauthenticated = await request(url, 'GET', '/v1/auth/tokens');
    expect(unauthenticated.status).toBe(401);
    expect(errorCode(unauthenticated.json)).toBe('invalid_token');
    expect(unauthenticated.headers.get('www-authenticate')).toBe('Bearer');
    expect(unauthenticated.headers.get('connection')).toBe('close');
    expect(unauthenticated.headers.get('cache-control')).toBe('no-store');

    const invalidBodies: unknown[] = [
      {},
      { name: 'x', extra: true },
      { name: 42 },
      { name: '   ' },
      { name: 'a'.repeat(101) },
      { name: 'bad\u0000name' },
      { name: 'bad\nname' },
    ];
    for (const body of invalidBodies) {
      const reply = await request(url, 'POST', '/v1/auth/tokens', {
        authorization: stub('alice'),
        body,
      });
      expect(reply.status).toBe(400);
      expect(errorCode(reply.json)).toBe('invalid_body');
      expect(errorMessage(reply.json)).toBe(
        'name must be 1 to 100 characters without control characters',
      );
    }
    const listed = await request(url, 'GET', '/v1/auth/tokens', { authorization: stub('alice') });
    expect(listed.status).toBe(200);
    expect(listed.json).toEqual({ tokens: [] });

    const wrongCollectionMethod = await request(url, 'PUT', '/v1/auth/tokens', {
      authorization: stub('alice'),
    });
    expect(wrongCollectionMethod.status).toBe(405);
    expect(wrongCollectionMethod.headers.get('allow')).toBe('GET, POST');
    expect(errorCode(wrongCollectionMethod.json)).toBe('method_not_allowed');

    const wrongItemMethod = await request(
      url,
      'GET',
      '/v1/auth/tokens/11111111-1111-4111-8111-111111111111',
      { authorization: stub('alice') },
    );
    expect(wrongItemMethod.status).toBe(405);
    expect(wrongItemMethod.headers.get('allow')).toBe('DELETE');
    expect(errorCode(wrongItemMethod.json)).toBe('method_not_allowed');
  });

  it('creates, lists, authenticates and revokes tokens without leaking them', async () => {
    const { url } = await startServer();
    const createdWorkspace = await request(url, 'POST', '/v1/workspaces', {
      authorization: stub('alice'),
      body: { name: 'Alice WS', slug: 'alice-ws' },
    });
    expect(createdWorkspace.status).toBe(201);
    const workspace = createdWorkspace.json as { id: string };

    const created = await request(url, 'POST', '/v1/auth/tokens', {
      authorization: stub('alice'),
      body: { name: '  CLI token  ' },
    });
    expect(created.status).toBe(201);
    expect(created.headers.get('cache-control')).toBe('no-store');
    const body = created.json as { token: string; apiToken: PersonalTokenDto };
    expect(Object.keys(body).sort()).toEqual(['apiToken', 'token']);
    expect(body.token).toMatch(PERSONAL_TOKEN_PATTERN);
    expect(body.apiToken).toEqual({
      id: expect.any(String),
      name: 'CLI token',
      prefix: body.token.slice(0, 12),
      createdAt: expect.any(String),
      lastUsedAt: null,
    });
    expect(Object.keys(body.apiToken).sort()).toEqual([
      'createdAt',
      'id',
      'lastUsedAt',
      'name',
      'prefix',
    ]);
    const tokenId = body.apiToken.id;

    const listed = await request(url, 'GET', '/v1/auth/tokens', {
      authorization: stub('alice'),
    });
    expect(listed.status).toBe(200);
    expect(listed.headers.get('cache-control')).toBe('no-store');
    expect(listed.json).toEqual({ tokens: [body.apiToken] });
    expect(listed.text).not.toContain(body.token);
    expect(listed.text).not.toContain(hashPersonalToken(body.token));
    expect(listed.text).not.toContain('token_hash');

    const viaToken = await request(url, 'GET', '/v1/workspaces', {
      authorization: `Bearer ${body.token}`,
    });
    expect(viaToken.status).toBe(200);
    expect((viaToken.json as { id: string }[]).map((item) => item.id)).toEqual([workspace.id]);

    const afterUse = await request(url, 'GET', '/v1/auth/tokens', {
      authorization: stub('alice'),
    });
    const used = (afterUse.json as { tokens: PersonalTokenDto[] }).tokens[0];
    expect(used?.lastUsedAt).not.toBeNull();
    expect(typeof used?.lastUsedAt).toBe('string');

    const bobList = await request(url, 'GET', '/v1/auth/tokens', { authorization: stub('bob') });
    expect(bobList.status).toBe(200);
    expect(bobList.json).toEqual({ tokens: [] });
    const bobDelete = await request(url, 'DELETE', `/v1/auth/tokens/${tokenId}`, {
      authorization: stub('bob'),
    });
    expect(bobDelete.status).toBe(404);
    expect(errorCode(bobDelete.json)).toBe('token_not_found');

    const malformedId = await request(url, 'DELETE', '/v1/auth/tokens/not-a-uuid', {
      authorization: stub('alice'),
    });
    expect(malformedId.status).toBe(400);
    expect(errorCode(malformedId.json)).toBe('invalid_token_id');
    const unknownId = await request(
      url,
      'DELETE',
      '/v1/auth/tokens/00000000-0000-4000-8000-000000000000',
      { authorization: stub('alice') },
    );
    expect(unknownId.status).toBe(404);
    expect(errorCode(unknownId.json)).toBe('token_not_found');

    const tokenAuth = { authorization: `Bearer ${body.token}` };
    const forbiddenAttempts = [
      await request(url, 'GET', '/v1/auth/tokens', tokenAuth),
      await request(url, 'POST', '/v1/auth/tokens', { ...tokenAuth, body: { name: 'blocked' } }),
      await request(url, 'DELETE', `/v1/auth/tokens/${tokenId}`, tokenAuth),
    ];
    for (const attempt of forbiddenAttempts) {
      expect(attempt.status).toBe(403);
      expect(attempt.headers.get('cache-control')).toBe('no-store');
      expect(attempt.json).toEqual({ error: 'forbidden' });
      expect(attempt.text).not.toContain(body.token);
    }
    expect(
      (await request(url, 'GET', '/v1/workspaces', { authorization: `Bearer ${body.token}` }))
        .status,
    ).toBe(200);

    const revoked = await request(url, 'DELETE', `/v1/auth/tokens/${tokenId}`, {
      authorization: stub('alice'),
    });
    expect(revoked.status).toBe(204);
    expect(revoked.headers.get('cache-control')).toBe('no-store');
    expect(revoked.text).toBe('');

    const afterRevoke = await request(url, 'GET', '/v1/workspaces', {
      authorization: `Bearer ${body.token}`,
    });
    expect(afterRevoke.status).toBe(401);
    expect(errorCode(afterRevoke.json)).toBe('invalid_token');
    expect(afterRevoke.text).not.toContain(body.token);
    const emptyList = await request(url, 'GET', '/v1/auth/tokens', {
      authorization: stub('alice'),
    });
    expect(emptyList.json).toEqual({ tokens: [] });
  });

  it('rejects malformed and unknown API tokens with 401 invalid_token', async () => {
    const { url } = await startServer();
    const authorizations = [
      'Bearer ntn_short',
      `Bearer ${PERSONAL_TOKEN_PREFIX}${'a'.repeat(42)}`,
      `Bearer ${PERSONAL_TOKEN_PREFIX}${'a'.repeat(44)}`,
      `Bearer ${PERSONAL_TOKEN_PREFIX}${'!'.repeat(43)}`,
      `Bearer ${PERSONAL_TOKEN_PREFIX}${'a'.repeat(43)}`,
    ];
    for (const authorization of authorizations) {
      const reply = await request(url, 'GET', '/v1/workspaces', { authorization });
      expect(reply.status, authorization).toBe(401);
      expect(errorCode(reply.json)).toBe('invalid_token');
      expect(reply.headers.get('www-authenticate')).toBe('Bearer');
      expect(reply.headers.get('connection')).toBe('close');
      expect(reply.text).not.toContain(authorization);
    }
  });

  it('uses an injected API token store and lists newest first', async () => {
    let nowMs = Date.parse('2026-05-01T00:00:00.000Z');
    const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    let nextId = 0;
    const store = createInMemoryPersonalTokenStore({
      now: () => new Date(nowMs),
      createId: () => {
        const id = ids[nextId] ?? '33333333-3333-4333-8333-333333333333';
        nextId += 1;
        return id;
      },
    });
    const { url } = await startServer({ personalTokenStore: store });
    const first = await request(url, 'POST', '/v1/auth/tokens', {
      authorization: stub('alice'),
      body: { name: 'First' },
    });
    expect(first.status).toBe(201);
    nowMs += 1000;
    const second = await request(url, 'POST', '/v1/auth/tokens', {
      authorization: stub('alice'),
      body: { name: 'Second' },
    });
    expect(second.status).toBe(201);
    expect((first.json as { apiToken: PersonalTokenDto }).apiToken.id).toBe(ids[0]);
    expect((second.json as { apiToken: PersonalTokenDto }).apiToken.id).toBe(ids[1]);

    const listed = await request(url, 'GET', '/v1/auth/tokens', {
      authorization: stub('alice'),
    });
    expect(listed.status).toBe(200);
    const tokens = (listed.json as { tokens: PersonalTokenDto[] }).tokens;
    expect(tokens.map((token) => token.name)).toEqual(['Second', 'First']);
    expect(tokens.map((token) => token.id)).toEqual([ids[1], ids[0]]);
    expect((await store.list(ALICE)).map((token) => token.name)).toEqual(['Second', 'First']);
  });

  it('works with stub auth disabled while rejecting stub bearer tokens', async () => {
    const store = createInMemoryPersonalTokenStore({
      now: () => new Date('2026-05-01T00:00:00.000Z'),
      createId: () => '11111111-1111-4111-8111-111111111111',
    });
    const created = await store.create(ALICE, 'Precreated');
    const { url } = await startServer({ auth: { stubEnabled: false }, personalTokenStore: store });
    const viaToken = await request(url, 'GET', '/v1/workspaces', {
      authorization: `Bearer ${created.token}`,
    });
    expect(viaToken.status).toBe(200);
    expect(viaToken.json).toEqual([]);
    expect((await store.list(ALICE))[0]?.lastUsedAt).not.toBeNull();

    const viaStub = await request(url, 'GET', '/v1/workspaces', {
      authorization: stub('alice'),
    });
    expect(viaStub.status).toBe(401);
    expect(errorCode(viaStub.json)).toBe('invalid_token');
    expect(errorMessage(viaStub.json)).toBe('Missing or invalid session cookie');

    const manage = await request(url, 'GET', '/v1/auth/tokens', {
      authorization: `Bearer ${created.token}`,
    });
    expect(manage.status).toBe(403);
    expect(manage.json).toEqual({ error: 'forbidden' });
  });

  it('prefers a valid session cookie over an API token and falls back on an invalid cookie', async () => {
    const now = new Date('2026-06-01T00:00:00.000Z');
    const store = createInMemoryPersonalTokenStore({
      now: () => now,
      createId: () => '11111111-1111-4111-8111-111111111111',
    });
    const bobToken = await store.create(BOB, 'Bob CLI');
    const { url } = await startServer({
      auth: { oidc: oidcConfig(), stubEnabled: true, now: () => now },
      personalTokenStore: store,
    });
    const createdWorkspace = await request(url, 'POST', '/v1/workspaces', {
      authorization: stub('alice'),
      body: { name: 'Alice WS', slug: 'alice-ws' },
    });
    expect(createdWorkspace.status).toBe(201);
    const workspace = createdWorkspace.json as { id: string };

    const iat = Math.floor(now.getTime() / 1000);
    const sessionToken = signSessionToken(SESSION_SECRET, ALICE, iat, iat + 3600);
    const cookie = `${SESSION_COOKIE_NAME}=${sessionToken}`;
    const both = await request(url, 'GET', '/v1/workspaces', {
      cookie,
      authorization: `Bearer ${bobToken.token}`,
    });
    expect(both.status).toBe(200);
    expect((both.json as { id: string }[]).map((item) => item.id)).toEqual([workspace.id]);
    expect((await store.list(BOB))[0]?.lastUsedAt).toBeNull();

    const sessionTokens = await request(url, 'GET', '/v1/auth/tokens', {
      cookie,
      authorization: `Bearer ${bobToken.token}`,
    });
    expect(sessionTokens.status).toBe(200);
    expect(sessionTokens.json).toEqual({ tokens: [] });

    const fallback = await request(url, 'GET', '/v1/workspaces', {
      cookie: `${SESSION_COOKIE_NAME}=tampered`,
      authorization: `Bearer ${bobToken.token}`,
    });
    expect(fallback.status).toBe(200);
    expect(fallback.json).toEqual([]);
    expect((await store.list(BOB))[0]?.lastUsedAt).not.toBeNull();
  });
});
