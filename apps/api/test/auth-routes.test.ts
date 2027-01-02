import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { NotNoteError } from '@notnote/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import {
  DEFAULT_OIDC_SCOPES,
  resolveOidcUserId,
  type AuthOptions,
  type OidcConfig,
} from '../src/oidc';
import type { WorkspacePageStore } from '../src/repository';
import { createApiServer } from '../src/server';
import { SESSION_COOKIE_NAME, signSessionToken, verifyOidcStateToken } from '../src/session';

const ISSUER = 'https://id.example.test';
const CLIENT_ID = 'notnote-client';
const CLIENT_SECRET = 'client-secret-value-for-tests';
const SESSION_SECRET = 'session-secret-value-that-is-at-least-32-characters';
const REDIRECT_URI = 'https://app.example.test/v1/auth/callback';
const NOW = new Date('2026-06-01T00:00:00Z');
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const USER_ID = '550e8400-e29b-41d4-a716-446655440000';

const rsaKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const RSA_JWK = {
  ...rsaKeyPair.publicKey.export({ format: 'jwk' }),
  kid: 'rsa-1',
  alg: 'RS256',
  use: 'sig',
};

function makeConfig(overrides: Partial<OidcConfig> = {}): OidcConfig {
  return {
    issuer: ISSUER,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    redirectUri: REDIRECT_URI,
    scopes: DEFAULT_OIDC_SCOPES,
    providerName: 'Test SSO',
    postLoginRedirect: '/',
    sessionSecret: SESSION_SECRET,
    sessionTtlSeconds: 3600,
    secureCookies: true,
    ...overrides,
  };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function signIdToken(nonce: string, claims: Record<string, unknown> = {}): string {
  const header = encodeSegment({ alg: 'RS256', kid: 'rsa-1', typ: 'JWT' });
  const payload = encodeSegment({
    iss: ISSUER,
    aud: CLIENT_ID,
    sub: 'user-123',
    iat: NOW_SECONDS - 10,
    exp: NOW_SECONDS + 300,
    nonce,
    name: 'OIDC User',
    email: 'oidc@example.test',
    ...claims,
  });
  const signature = cryptoSign(
    'RSA-SHA256',
    Buffer.from(`${header}.${payload}`),
    rsaKeyPair.privateKey,
  ).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

interface ProviderState {
  readonly calls: { readonly url: string; readonly init: RequestInit | undefined }[];
  idToken: string;
  tokenParams: URLSearchParams | undefined;
  tokenRequests: number;
  discoveryError: boolean;
  tokenError: boolean;
}

function createProvider() {
  const state: ProviderState = {
    calls: [],
    idToken: '',
    tokenParams: undefined,
    tokenRequests: 0,
    discoveryError: false,
    tokenError: false,
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    state.calls.push({ url, init });
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      if (state.discoveryError) {
        return new Response('unavailable', { status: 503 });
      }
      return jsonResponse({
        issuer: `${ISSUER}/`,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        jwks_uri: `${ISSUER}/jwks`,
      });
    }
    if (url === `${ISSUER}/jwks`) {
      return jsonResponse({ keys: [RSA_JWK] });
    }
    if (url === `${ISSUER}/token`) {
      state.tokenRequests += 1;
      if (state.tokenError) {
        throw new Error('token endpoint down');
      }
      state.tokenParams = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
      return jsonResponse({ id_token: state.idToken, access_token: 'access-token-secret' });
    }
    return new Response('not found', { status: 404 });
  };
  return { fetchImpl, state };
}

const cleanups: (() => Promise<unknown> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function startServer(store: WorkspacePageStore, auth?: AuthOptions) {
  const server: Server = createApiServer({
    store,
    ...(auth === undefined ? {} : { auth }),
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected TCP address');
  }
  return { server, port: address.port, url: `http://127.0.0.1:${address.port}` };
}

function cookieFromSetCookie(setCookies: readonly string[], name: string): string | undefined {
  const raw = setCookies.find((cookie) => cookie.startsWith(`${name}=`));
  if (raw === undefined) {
    return undefined;
  }
  const value = raw.slice(name.length + 1).split(';')[0] ?? '';
  return `${name}=${value}`;
}

function rawCookieFromSetCookie(setCookies: readonly string[], name: string): string | undefined {
  return setCookies.find((cookie) => cookie.startsWith(`${name}=`));
}

interface LoginStart {
  readonly state: string;
  readonly nonce: string;
  readonly codeChallenge: string;
  readonly location: string;
  readonly stateCookieHeader: string;
  readonly stateCookieRaw: string;
}

async function beginLogin(url: string): Promise<LoginStart> {
  const response = await fetch(`${url}/v1/auth/login`, { redirect: 'manual' });
  expect(response.status).toBe(302);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.text()).toBe('');
  const location = response.headers.get('location');
  if (location === null) {
    throw new Error('Missing authorize location');
  }
  const parsed = new URL(location);
  const stateCookieRaw = rawCookieFromSetCookie(response.headers.getSetCookie(), 'notnote_oidc');
  if (stateCookieRaw === undefined) {
    throw new Error('Missing state cookie');
  }
  return {
    state: parsed.searchParams.get('state') ?? '',
    nonce: parsed.searchParams.get('nonce') ?? '',
    codeChallenge: parsed.searchParams.get('code_challenge') ?? '',
    location,
    stateCookieHeader: cookieFromSetCookie(response.headers.getSetCookie(), 'notnote_oidc') ?? '',
    stateCookieRaw,
  };
}

async function completeLogin(
  url: string,
  provider: ReturnType<typeof createProvider>,
  login: LoginStart,
  claims: Record<string, unknown> = {},
): Promise<Response> {
  provider.state.idToken = signIdToken(login.nonce, claims);
  return fetch(`${url}/v1/auth/callback?code=code-123&state=${encodeURIComponent(login.state)}`, {
    headers: { cookie: login.stateCookieHeader },
    redirect: 'manual',
  });
}

describe('auth routes in stub-only mode', () => {
  it('returns the auth config, logout works, and OIDC routes report not configured', async () => {
    const { url } = await startServer(createInMemoryWorkspacePageStore());
    const config = await fetch(`${url}/v1/auth/config`);
    expect(config.status).toBe(200);
    expect(config.headers.get('cache-control')).toBe('no-store');
    expect(await config.json()).toEqual({
      oidc: false,
      stub: true,
      providerName: null,
      loginUrl: null,
    });

    for (const path of ['/v1/auth/login', '/v1/auth/callback']) {
      const response = await fetch(`${url}${path}`);
      expect(response.status).toBe(404);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('oidc_not_configured');
    }

    const logout = await fetch(`${url}/v1/auth/logout`, { method: 'POST' });
    expect(logout.status).toBe(204);
    expect(logout.headers.get('cache-control')).toBe('no-store');
    expect(rawCookieFromSetCookie(logout.headers.getSetCookie(), SESSION_COOKIE_NAME)).toBe(
      `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
    );

    const session = await fetch(`${url}/v1/auth/session`);
    expect(session.status).toBe(401);
    expect(session.headers.get('www-authenticate')).toBe('Bearer');
    const sessionBody = (await session.json()) as { error: { code: string } };
    expect(sessionBody.error.code).toBe('invalid_token');
  });

  it('rejects wrong methods on every auth path with the correct Allow header', async () => {
    const { url } = await startServer(createInMemoryWorkspacePageStore());
    const cases: readonly (readonly [string, string, string])[] = [
      ['POST', '/v1/auth/config', 'GET'],
      ['POST', '/v1/auth/login', 'GET'],
      ['POST', '/v1/auth/callback', 'GET'],
      ['GET', '/v1/auth/logout', 'POST'],
      ['POST', '/v1/auth/session', 'GET'],
      ['OPTIONS', '/v1/auth/login', 'GET'],
      ['HEAD', '/v1/auth/config', 'GET'],
    ];
    for (const [method, path, allow] of cases) {
      const response = await fetch(`${url}${path}`, { method });
      expect(response.status, `${method} ${path}`).toBe(405);
      expect(response.headers.get('allow')).toBe(allow);
      if (method !== 'HEAD') {
        const body = (await response.json()) as { error: { code: string } };
        expect(body.error.code).toBe('method_not_allowed');
      }
    }
  });
});

describe('OIDC login flow through the HTTP server', () => {
  it('does not fetch the provider while constructing the server or serving public config', async () => {
    const provider = createProvider();
    const auth: AuthOptions = {
      oidc: makeConfig(),
      stubEnabled: false,
      fetchImpl: provider.fetchImpl,
      now: () => NOW,
    };
    const { url } = await startServer(createInMemoryWorkspacePageStore(), auth);
    expect(provider.state.calls).toHaveLength(0);
    const config = await fetch(`${url}/v1/auth/config`);
    expect(config.status).toBe(200);
    expect(await config.json()).toEqual({
      oidc: true,
      stub: false,
      providerName: 'Test SSO',
      loginUrl: '/v1/auth/login',
    });
    await fetch(`${url}/v1/auth/session`);
    await fetch(`${url}/v1/auth/logout`, { method: 'POST' });
    expect(provider.state.calls).toHaveLength(0);
  });

  it('redirects to the provider with state, nonce and PKCE, storing a signed state cookie', async () => {
    const provider = createProvider();
    const { url } = await startServer(createInMemoryWorkspacePageStore(), {
      oidc: makeConfig(),
      fetchImpl: provider.fetchImpl,
      now: () => NOW,
    });
    const login = await beginLogin(url);
    const parsed = new URL(login.location);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(`${ISSUER}/authorize`);
    expect(parsed.searchParams.get('response_type')).toBe('code');
    expect(parsed.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(parsed.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(parsed.searchParams.get('scope')).toBe(DEFAULT_OIDC_SCOPES);
    expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsed.searchParams.get('state')).toBe(login.state);
    expect(parsed.searchParams.get('nonce')).toBe(login.nonce);
    expect(login.location).not.toContain(CLIENT_SECRET);
    expect(login.stateCookieRaw).toMatch(
      /; HttpOnly; SameSite=Lax; Path=\/v1\/auth; Max-Age=600; Secure$/,
    );
    const cookieValue = login.stateCookieHeader.slice('notnote_oidc='.length);
    const payload = verifyOidcStateToken(SESSION_SECRET, cookieValue, NOW_SECONDS);
    expect(payload).not.toBeNull();
    expect(payload?.state).toBe(login.state);
    expect(payload?.nonce).toBe(login.nonce);
    expect(payload?.exp).toBe(NOW_SECONDS + 600);
    expect(
      createHash('sha256')
        .update(payload?.verifier ?? '')
        .digest('base64url'),
    ).toBe(login.codeChallenge);
  });

  it('exchanges the code, provisions the user, sets the session cookie and redirects', async () => {
    const provider = createProvider();
    const store = createInMemoryWorkspacePageStore();
    const { url } = await startServer(store, {
      oidc: makeConfig(),
      stubEnabled: false,
      fetchImpl: provider.fetchImpl,
      now: () => NOW,
    });
    const login = await beginLogin(url);
    const callback = await completeLogin(url, provider, login, {
      name: '  OIDC User  ',
      email: '  oidc@example.test  ',
      preferred_username: 'ignored-because-name',
    });
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe('/');
    expect(callback.headers.get('cache-control')).toBe('no-store');
    expect(await callback.text()).toBe('');

    const tokenParams = provider.state.tokenParams;
    expect(tokenParams?.get('grant_type')).toBe('authorization_code');
    expect(tokenParams?.get('code')).toBe('code-123');
    expect(tokenParams?.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(tokenParams?.get('client_id')).toBe(CLIENT_ID);
    expect(tokenParams?.get('client_secret')).toBe(CLIENT_SECRET);
    expect(
      createHash('sha256')
        .update(tokenParams?.get('code_verifier') ?? '')
        .digest('base64url'),
    ).toBe(login.codeChallenge);

    const setCookies = callback.headers.getSetCookie();
    const sessionRaw = rawCookieFromSetCookie(setCookies, SESSION_COOKIE_NAME);
    expect(sessionRaw).toMatch(/; HttpOnly; SameSite=Lax; Path=\/; Max-Age=3600; Secure$/);
    const clearedState = rawCookieFromSetCookie(setCookies, 'notnote_oidc');
    expect(clearedState).toBe(
      'notnote_oidc=; HttpOnly; SameSite=Lax; Path=/v1/auth; Max-Age=0; Secure',
    );
    const sessionHeader = cookieFromSetCookie(setCookies, SESSION_COOKIE_NAME);
    expect(sessionHeader).toBeDefined();

    const session = await fetch(`${url}/v1/auth/session`, {
      headers: { cookie: sessionHeader ?? '' },
    });
    expect(session.status).toBe(200);
    expect(session.headers.get('cache-control')).toBe('no-store');
    expect(await session.json()).toEqual({
      user: {
        id: resolveOidcUserId(ISSUER, 'user-123'),
        displayName: 'OIDC User',
        email: 'oidc@example.test',
      },
    });

    const created = await fetch(`${url}/v1/workspaces`, {
      method: 'POST',
      headers: { cookie: sessionHeader ?? '', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'OIDC Workspace', slug: 'oidc-workspace' }),
    });
    expect(created.status).toBe(201);
    const workspace = (await created.json()) as { id: string; slug: string };
    expect(workspace.slug).toBe('oidc-workspace');
    const list = await fetch(`${url}/v1/workspaces`, {
      headers: { cookie: sessionHeader ?? '' },
    });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual([expect.objectContaining({ id: workspace.id })]);

    const stubRejected = await fetch(`${url}/v1/workspaces`, {
      headers: { authorization: 'Bearer stub:alice' },
    });
    expect(stubRejected.status).toBe(401);
    expect(((await stubRejected.json()) as { error: { code: string } }).error.code).toBe(
      'invalid_token',
    );

    const logout = await fetch(`${url}/v1/auth/logout`, {
      method: 'POST',
      headers: { cookie: sessionHeader ?? '' },
    });
    expect(logout.status).toBe(204);
    expect(logout.headers.get('cache-control')).toBe('no-store');
    expect(rawCookieFromSetCookie(logout.headers.getSetCookie(), SESSION_COOKIE_NAME)).toBe(
      `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure`,
    );
    const clearedCookie = cookieFromSetCookie(logout.headers.getSetCookie(), SESSION_COOKIE_NAME);
    const afterLogout = await fetch(`${url}/v1/auth/session`, {
      headers: { cookie: clearedCookie ?? '' },
    });
    expect(afterLogout.status).toBe(401);
  });

  it('uses Secure only when the redirect URI is https', async () => {
    const provider = createProvider();
    const { url } = await startServer(createInMemoryWorkspacePageStore(), {
      oidc: makeConfig({
        redirectUri: 'http://127.0.0.1:4000/v1/auth/callback',
        secureCookies: false,
      }),
      fetchImpl: provider.fetchImpl,
      now: () => NOW,
    });
    const login = await beginLogin(url);
    expect(login.stateCookieRaw).not.toContain('Secure');
    const callback = await completeLogin(url, provider, login);
    expect(callback.status).toBe(302);
    const sessionRaw = rawCookieFromSetCookie(callback.headers.getSetCookie(), SESSION_COOKIE_NAME);
    expect(sessionRaw).not.toContain('Secure');
    expect(sessionRaw).toContain('HttpOnly');
    expect(sessionRaw).toContain('SameSite=Lax');
    const logout = await fetch(`${url}/v1/auth/logout`, { method: 'POST' });
    expect(
      rawCookieFromSetCookie(logout.headers.getSetCookie(), SESSION_COOKIE_NAME),
    ).not.toContain('Secure');
  });

  it('prefers a valid session cookie over stub bearer and falls back to stub when enabled', async () => {
    const provider = createProvider();
    const store = createInMemoryWorkspacePageStore();
    const { url } = await startServer(store, {
      oidc: makeConfig(),
      stubEnabled: true,
      fetchImpl: provider.fetchImpl,
      now: () => NOW,
    });
    const stubCreated = await fetch(`${url}/v1/workspaces`, {
      method: 'POST',
      headers: { authorization: 'Bearer stub:stub-user', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Stub WS', slug: 'stub-ws' }),
    });
    expect(stubCreated.status).toBe(201);
    const stubWorkspace = (await stubCreated.json()) as { id: string };

    const login = await beginLogin(url);
    const callback = await completeLogin(url, provider, login);
    const sessionHeader = cookieFromSetCookie(callback.headers.getSetCookie(), SESSION_COOKIE_NAME);
    expect(sessionHeader).toBeDefined();
    const oidcCreated = await fetch(`${url}/v1/workspaces`, {
      method: 'POST',
      headers: { cookie: sessionHeader ?? '', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'OIDC WS', slug: 'oidc-ws' }),
    });
    expect(oidcCreated.status).toBe(201);
    const oidcWorkspace = (await oidcCreated.json()) as { id: string };

    const both = await fetch(`${url}/v1/workspaces`, {
      headers: { cookie: sessionHeader ?? '', authorization: 'Bearer stub:stub-user' },
    });
    expect(both.status).toBe(200);
    const bothList = (await both.json()) as { id: string }[];
    expect(bothList.map((item) => item.id)).toEqual([oidcWorkspace.id]);

    const fallback = await fetch(`${url}/v1/workspaces`, {
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=tampered`,
        authorization: 'Bearer stub:stub-user',
      },
    });
    expect(fallback.status).toBe(200);
    expect(await fallback.json()).toEqual([expect.objectContaining({ id: stubWorkspace.id })]);

    const noCredentials = await fetch(`${url}/v1/workspaces`);
    expect(noCredentials.status).toBe(401);
    expect(noCredentials.headers.get('www-authenticate')).toBe('Bearer');
    expect(noCredentials.headers.get('connection')).toBe('close');
    expect(await noCredentials.json()).toEqual({
      error: { code: 'invalid_token', message: 'Missing or malformed stub bearer token' },
    });
  });

  it('rejects missing, mismatched, replayed, expired and provider-error callbacks', async () => {
    const provider = createProvider();
    let now = NOW;
    const { url } = await startServer(createInMemoryWorkspacePageStore(), {
      oidc: makeConfig(),
      fetchImpl: provider.fetchImpl,
      now: () => now,
    });

    const noCookie = await fetch(`${url}/v1/auth/callback?code=c&state=s`, {
      redirect: 'manual',
    });
    expect(noCookie.status).toBe(400);
    expect(((await noCookie.json()) as { error: { code: string } }).error.code).toBe(
      'invalid_oidc_callback',
    );
    expect(rawCookieFromSetCookie(noCookie.headers.getSetCookie(), 'notnote_oidc')).toBe(
      'notnote_oidc=; HttpOnly; SameSite=Lax; Path=/v1/auth; Max-Age=0; Secure',
    );
    expect(provider.state.tokenRequests).toBe(0);

    const login = await beginLogin(url);
    provider.state.idToken = signIdToken(login.nonce);
    const mismatch = await fetch(`${url}/v1/auth/callback?code=c&state=wrong`, {
      headers: { cookie: login.stateCookieHeader },
      redirect: 'manual',
    });
    expect(mismatch.status).toBe(400);

    const providerError = await fetch(
      `${url}/v1/auth/callback?error=access_denied&state=${encodeURIComponent(login.state)}`,
      { headers: { cookie: login.stateCookieHeader }, redirect: 'manual' },
    );
    expect(providerError.status).toBe(400);
    expect(provider.state.tokenRequests).toBe(0);

    const missingCode = await fetch(
      `${url}/v1/auth/callback?state=${encodeURIComponent(login.state)}`,
      { headers: { cookie: login.stateCookieHeader }, redirect: 'manual' },
    );
    expect(missingCode.status).toBe(400);

    const success = await fetch(
      `${url}/v1/auth/callback?code=code-123&state=${encodeURIComponent(login.state)}`,
      { headers: { cookie: login.stateCookieHeader }, redirect: 'manual' },
    );
    expect(success.status).toBe(302);
    expect(provider.state.tokenRequests).toBe(1);

    const replay = await fetch(
      `${url}/v1/auth/callback?code=code-123&state=${encodeURIComponent(login.state)}`,
      { headers: { cookie: login.stateCookieHeader }, redirect: 'manual' },
    );
    expect(replay.status).toBe(400);
    expect(provider.state.tokenRequests).toBe(1);

    const expiredLogin = await beginLogin(url);
    now = new Date(NOW.getTime() + 601_000);
    const expired = await completeLogin(url, provider, expiredLogin);
    expect(expired.status).toBe(400);
    expect(provider.state.tokenRequests).toBe(1);
  });

  it('reports provider and verification failures with generic 502 errors and clears the state cookie', async () => {
    const provider = createProvider();
    const { url } = await startServer(createInMemoryWorkspacePageStore(), {
      oidc: makeConfig(),
      fetchImpl: provider.fetchImpl,
      now: () => NOW,
    });

    provider.state.discoveryError = true;
    const failedLogin = await fetch(`${url}/v1/auth/login`, { redirect: 'manual' });
    expect(failedLogin.status).toBe(502);
    expect(failedLogin.headers.get('set-cookie')).toBeNull();
    expect(((await failedLogin.json()) as { error: { code: string } }).error.code).toBe(
      'oidc_unavailable',
    );
    provider.state.discoveryError = false;

    const badNonceLogin = await beginLogin(url);
    provider.state.idToken = signIdToken('other-nonce');
    const badNonce = await fetch(
      `${url}/v1/auth/callback?code=code-123&state=${encodeURIComponent(badNonceLogin.state)}`,
      { headers: { cookie: badNonceLogin.stateCookieHeader }, redirect: 'manual' },
    );
    expect(badNonce.status).toBe(502);
    expect(((await badNonce.json()) as { error: { code: string } }).error.code).toBe(
      'oidc_login_failed',
    );
    expect(rawCookieFromSetCookie(badNonce.headers.getSetCookie(), 'notnote_oidc')).toContain(
      'Max-Age=0',
    );

    const tokenErrorLogin = await beginLogin(url);
    provider.state.tokenError = true;
    const tokenError = await fetch(
      `${url}/v1/auth/callback?code=code-123&state=${encodeURIComponent(tokenErrorLogin.state)}`,
      { headers: { cookie: tokenErrorLogin.stateCookieHeader }, redirect: 'manual' },
    );
    expect(tokenError.status).toBe(502);
    const tokenErrorText = await tokenError.text();
    expect(tokenErrorText).toContain('oidc_unavailable');
    expect(tokenErrorText).not.toContain(CLIENT_SECRET);
    expect(tokenErrorText).not.toContain('code-123');
    provider.state.tokenError = false;
  });

  it('fails login with oidc_login_failed when user provisioning refuses the account', async () => {
    const provider = createProvider();
    const inner = createInMemoryWorkspacePageStore();
    const store: WorkspacePageStore = {
      ...inner,
      async provisionOidcUser() {
        throw new NotNoteError('oidc_login_failed', 'OIDC login failed');
      },
    };
    const { url } = await startServer(store, {
      oidc: makeConfig(),
      fetchImpl: provider.fetchImpl,
      now: () => NOW,
    });
    const login = await beginLogin(url);
    const callback = await completeLogin(url, provider, login);
    expect(callback.status).toBe(502);
    expect(((await callback.json()) as { error: { code: string } }).error.code).toBe(
      'oidc_login_failed',
    );
    expect(
      rawCookieFromSetCookie(callback.headers.getSetCookie(), SESSION_COOKIE_NAME),
    ).toBeUndefined();
  });

  it('authenticates /v1/auth/session only with a valid signed session cookie for a known user', async () => {
    const { url } = await startServer(createInMemoryWorkspacePageStore(), {
      oidc: makeConfig(),
      fetchImpl: createProvider().fetchImpl,
      now: () => NOW,
    });
    const invalidHeaders = [
      undefined,
      '',
      `${SESSION_COOKIE_NAME}=not-a-token`,
      `${SESSION_COOKIE_NAME}=${signSessionToken(SESSION_SECRET, USER_ID, NOW_SECONDS - 100, NOW_SECONDS - 1)}`,
      `${SESSION_COOKIE_NAME}=${signSessionToken(SESSION_SECRET, USER_ID, NOW_SECONDS, NOW_SECONDS + 300)}`,
      `${SESSION_COOKIE_NAME}=${signSessionToken('another-secret-at-least-32-characters', USER_ID, NOW_SECONDS, NOW_SECONDS + 300)}`,
    ];
    for (const cookie of invalidHeaders) {
      const response = await fetch(`${url}/v1/auth/session`, {
        ...(cookie === undefined ? {} : { headers: { cookie } }),
      });
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
        'invalid_token',
      );
    }
    const duplicate = await fetch(`${url}/v1/auth/session`, {
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=a; ${SESSION_COOKIE_NAME}=b`,
      },
    });
    expect(duplicate.status).toBe(401);
    const stubOnly = await fetch(`${url}/v1/auth/session`, {
      headers: { authorization: 'Bearer stub:alice' },
    });
    expect(stubOnly.status).toBe(401);
  });
});
