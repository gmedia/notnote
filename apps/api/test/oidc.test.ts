import {
  createHash,
  createHmac,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto';
import { NotNoteError } from '@notnote/shared';
import { describe, expect, it } from 'vitest';
import { resolveStubUserId, uuidV8 } from '../src/auth';
import {
  DEFAULT_OIDC_POST_LOGIN_REDIRECT,
  DEFAULT_OIDC_PROVIDER_NAME,
  DEFAULT_OIDC_SCOPES,
  DEFAULT_SESSION_TTL_SECONDS,
  createOidcClient,
  createPkcePair,
  oidcUserFromClaims,
  readAuthSettings,
  resolveOidcUserId,
  type OidcConfig,
} from '../src/oidc';

const ISSUER = 'https://id.example.test';
const CLIENT_ID = 'notnote-client';
const CLIENT_SECRET = 'client-secret-value-for-tests';
const SESSION_SECRET = 'session-secret-value-that-is-at-least-32-characters';
const REDIRECT_URI = 'https://app.example.test/v1/auth/callback';
const NOW_SECONDS = 1_800_000_000;
const NOW_MS = NOW_SECONDS * 1000;

const validEnv = {
  OIDC_ISSUER: `${ISSUER}/`,
  OIDC_CLIENT_ID: CLIENT_ID,
  OIDC_CLIENT_SECRET: CLIENT_SECRET,
  OIDC_REDIRECT_URI: REDIRECT_URI,
  SESSION_SECRET,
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

function expectInvalidSettings(
  env: Record<string, string | undefined>,
  includes?: string,
): NotNoteError {
  let thrown: unknown;
  try {
    readAuthSettings(env);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(NotNoteError);
  const error = thrown as NotNoteError;
  expect(error.code).toBe('invalid_auth_settings');
  if (includes !== undefined) {
    expect(error.message).toContain(includes);
  }
  return error;
}

describe('readAuthSettings', () => {
  it('keeps the stub-only default when no auth variables are set', () => {
    const settings = readAuthSettings({});
    expect(settings).toEqual({ stubEnabled: true });
    expect(settings.oidc).toBeUndefined();
  });

  it('parses OIDC settings and applies defaults, normalizing the issuer trailing slash', () => {
    const settings = readAuthSettings(validEnv);
    expect(settings.stubEnabled).toBe(true);
    expect(settings.oidc).toEqual({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: REDIRECT_URI,
      scopes: DEFAULT_OIDC_SCOPES,
      providerName: DEFAULT_OIDC_PROVIDER_NAME,
      postLoginRedirect: DEFAULT_OIDC_POST_LOGIN_REDIRECT,
      sessionSecret: SESSION_SECRET,
      sessionTtlSeconds: DEFAULT_SESSION_TTL_SECONDS,
      secureCookies: true,
    });
  });

  it('allows http only for loopback issuer and redirect hosts and derives Secure from the redirect', () => {
    const settings = readAuthSettings({
      ...validEnv,
      OIDC_ISSUER: 'http://localhost:8080/realms/notnote/',
      OIDC_REDIRECT_URI: 'http://127.0.0.1:4000/v1/auth/callback',
    });
    expect(settings.oidc?.issuer).toBe('http://localhost:8080/realms/notnote');
    expect(settings.oidc?.secureCookies).toBe(false);
    expect(
      readAuthSettings({ ...validEnv, OIDC_ISSUER: 'http://[::1]:8080/realms/x' }).oidc?.issuer,
    ).toBe('http://[::1]:8080/realms/x');
  });

  it('reads optional scopes, provider name, post-login redirect and TTL bounds', () => {
    const settings = readAuthSettings({
      ...validEnv,
      OIDC_SCOPES: 'openid  profile',
      OIDC_PROVIDER_NAME: '  Keycloak  ',
      OIDC_POST_LOGIN_REDIRECT: '/workspaces?tab=recent',
      SESSION_TTL_SECONDS: '60',
    });
    expect(settings.oidc).toMatchObject({
      scopes: 'openid profile',
      providerName: 'Keycloak',
      postLoginRedirect: '/workspaces?tab=recent',
      sessionTtlSeconds: 60,
    });
    expect(
      readAuthSettings({ ...validEnv, SESSION_TTL_SECONDS: '2592000' }).oidc?.sessionTtlSeconds,
    ).toBe(2_592_000);
  });

  it('names missing required variables without leaking values', () => {
    const error = expectInvalidSettings({ OIDC_ISSUER: 'https://secret-issuer.example.test' });
    for (const name of [
      'OIDC_CLIENT_ID',
      'OIDC_CLIENT_SECRET',
      'OIDC_REDIRECT_URI',
      'SESSION_SECRET',
    ]) {
      expect(error.message).toContain(name);
    }
    expect(error.message).not.toContain('secret-issuer.example.test');
  });

  it('treats any OIDC_* variable as OIDC configuration, including optional-only variables', () => {
    const error = expectInvalidSettings({ OIDC_SCOPES: 'openid profile' });
    expect(error.message).toContain('OIDC_ISSUER');
    expect(error.message).toContain('SESSION_SECRET');
    const missingSecret = expectInvalidSettings({
      OIDC_ISSUER: ISSUER,
      OIDC_CLIENT_ID: CLIENT_ID,
      OIDC_CLIENT_SECRET: CLIENT_SECRET,
      OIDC_REDIRECT_URI: REDIRECT_URI,
    });
    expect(missingSecret.message).toBe('Missing required OIDC settings: SESSION_SECRET');
  });

  it.each([
    'id.example.test',
    'ftp://id.example.test',
    'http://id.example.test',
    'https://user:pass@id.example.test',
    'https://id.example.test?x=1',
    'https://id.example.test#frag',
    ' https://id.example.test',
  ])('rejects invalid issuer %j', (issuer) => {
    expectInvalidSettings({ ...validEnv, OIDC_ISSUER: issuer });
  });

  it.each([
    'http://app.example.test/v1/auth/callback',
    'https://app.example.test/callback',
    'https://app.example.test/v1/auth/callback/',
    'https://app.example.test/v1/auth/callback?x=1',
    'https://app.example.test/v1/auth/callback#frag',
    'https://user:pass@app.example.test/v1/auth/callback',
    '/v1/auth/callback',
  ])('rejects invalid redirect URI %j', (redirectUri) => {
    expectInvalidSettings({ ...validEnv, OIDC_REDIRECT_URI: redirectUri });
  });

  it('rejects empty or control-character client credentials', () => {
    expectInvalidSettings({ ...validEnv, OIDC_CLIENT_ID: '' }, 'OIDC_CLIENT_ID');
    expectInvalidSettings({ ...validEnv, OIDC_CLIENT_SECRET: 'bad\nsecret' }, 'OIDC_CLIENT_SECRET');
  });

  it('rejects scopes without openid and scopes with control characters', () => {
    expectInvalidSettings({ ...validEnv, OIDC_SCOPES: 'profile email' }, 'OIDC_SCOPES');
    expectInvalidSettings({ ...validEnv, OIDC_SCOPES: 'openid\nprofile' }, 'OIDC_SCOPES');
  });

  it('validates the provider name length and control characters', () => {
    expectInvalidSettings({ ...validEnv, OIDC_PROVIDER_NAME: 'x'.repeat(51) });
    expectInvalidSettings({ ...validEnv, OIDC_PROVIDER_NAME: 'bad\tname' });
    expectInvalidSettings({ ...validEnv, OIDC_PROVIDER_NAME: '   ' }, 'OIDC_PROVIDER_NAME');
  });

  it.each([
    'https://evil.example.test',
    '//evil.example.test',
    '/\\evil.example.test',
    '/a\\b',
    '/a\nb',
    `/${'a'.repeat(2000)}`,
  ])('rejects open redirect target %j', (target) => {
    expectInvalidSettings({ ...validEnv, OIDC_POST_LOGIN_REDIRECT: target });
  });

  it('requires a session secret of at least 32 characters without control characters', () => {
    const error = expectInvalidSettings(
      { ...validEnv, SESSION_SECRET: 'tiny-secret' },
      'SESSION_SECRET',
    );
    expect(error.message).not.toContain('tiny-secret');
    expectInvalidSettings({ ...validEnv, SESSION_SECRET: 'x'.repeat(31) });
    expectInvalidSettings({ ...validEnv, SESSION_SECRET: `${'x'.repeat(32)}\n` });
    expect(readAuthSettings({ ...validEnv, SESSION_SECRET: 'x'.repeat(32) }).oidc).toBeDefined();
  });

  it.each(['59', '2592001', '1.5', 'abc', ' 60', '-1'])(
    'rejects out-of-range or non-integer SESSION_TTL_SECONDS %j',
    (ttl) => {
      expectInvalidSettings({ ...validEnv, SESSION_TTL_SECONDS: ttl }, 'SESSION_TTL_SECONDS');
    },
  );

  it('parses AUTH_STUB_DISABLED case-insensitively and rejects other values', () => {
    expect(readAuthSettings({ ...validEnv, AUTH_STUB_DISABLED: 'TRUE' }).stubEnabled).toBe(false);
    expect(readAuthSettings({ ...validEnv, AUTH_STUB_DISABLED: 'false' }).stubEnabled).toBe(true);
    expectInvalidSettings({ ...validEnv, AUTH_STUB_DISABLED: 'yes' }, 'AUTH_STUB_DISABLED');
    expectInvalidSettings({ ...validEnv, AUTH_STUB_DISABLED: '1' }, 'AUTH_STUB_DISABLED');
    expectInvalidSettings({ ...validEnv, AUTH_STUB_DISABLED: ' true' }, 'AUTH_STUB_DISABLED');
  });

  it('rejects AUTH_STUB_DISABLED=true without OIDC settings', () => {
    expectInvalidSettings({ AUTH_STUB_DISABLED: 'true' }, 'AUTH_STUB_DISABLED');
    expect(readAuthSettings({ AUTH_STUB_DISABLED: 'false' })).toEqual({ stubEnabled: true });
  });
});

const rsaKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherRsaKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ecKeyPair = generateKeyPairSync('ec', { namedCurve: 'P-256' });

function publicJwk(
  publicKey: KeyObject,
  kid: string,
  alg: 'RS256' | 'ES256',
): Record<string, unknown> {
  const exported = publicKey.export({ format: 'jwk' });
  return { ...exported, kid, alg, use: 'sig' };
}

const RSA_JWK = publicJwk(rsaKeyPair.publicKey, 'rsa-1', 'RS256');
const EC_JWK = publicJwk(ecKeyPair.publicKey, 'ec-1', 'ES256');

function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  key: KeyObject | string,
  alg: 'RS256' | 'ES256' | 'HS256',
): string {
  const signingInput = `${encodeSegment(header)}.${encodeSegment(payload)}`;
  let signature: Buffer;
  if (alg === 'RS256') {
    signature = cryptoSign('RSA-SHA256', Buffer.from(signingInput), key as KeyObject);
  } else if (alg === 'ES256') {
    signature = cryptoSign('sha256', Buffer.from(signingInput), {
      key: key as KeyObject,
      dsaEncoding: 'ieee-p1363',
    });
  } else {
    signature = createHmac('sha256', String(key)).update(signingInput).digest();
  }
  return `${signingInput}.${signature.toString('base64url')}`;
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface FakeProviderOptions {
  readonly issuer: string;
  readonly discovery?: unknown;
  readonly jwks?: () => unknown;
  readonly tokenResponse?: (
    params: URLSearchParams,
    init: RequestInit,
  ) => Response | Promise<Response>;
}

function createFakeProvider(options: FakeProviderOptions) {
  const calls: { readonly url: string; readonly init: RequestInit | undefined }[] = [];
  const defaultDiscovery = {
    issuer: `${options.issuer}/`,
    authorization_endpoint: `${options.issuer}/authorize`,
    token_endpoint: `${options.issuer}/token`,
    jwks_uri: `${options.issuer}/jwks`,
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    if (url === `${options.issuer}/.well-known/openid-configuration`) {
      return jsonResponse(options.discovery ?? defaultDiscovery);
    }
    if (url === `${options.issuer}/jwks`) {
      return jsonResponse(
        options.jwks === undefined ? { keys: [RSA_JWK, EC_JWK] } : options.jwks(),
      );
    }
    if (url === `${options.issuer}/token`) {
      const body = typeof init?.body === 'string' ? init.body : '';
      const params = new URLSearchParams(body);
      if (options.tokenResponse !== undefined) {
        return options.tokenResponse(params, init ?? {});
      }
      return jsonResponse({ id_token: 'default-id-token' });
    }
    return new Response('not found', { status: 404 });
  };
  return { fetchImpl, calls };
}

function baseClaims(
  nonce: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    iss: ISSUER,
    aud: CLIENT_ID,
    sub: 'user-123',
    iat: NOW_SECONDS - 10,
    exp: NOW_SECONDS + 300,
    nonce,
    ...overrides,
  };
}

async function expectLoginFailed(run: () => Promise<unknown>): Promise<NotNoteError> {
  let thrown: unknown;
  try {
    await run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(NotNoteError);
  const error = thrown as NotNoteError;
  expect(error.code).toBe('oidc_login_failed');
  expect(error.message).toBe('OIDC login failed');
  return error;
}

describe('OIDC discovery, PKCE and token exchange', () => {
  it('caches discovery and dedupes concurrent fetches, refreshing after the TTL', async () => {
    const provider = createFakeProvider({ issuer: ISSUER });
    let nowMs = NOW_MS;
    const client = createOidcClient(makeConfig(), {
      fetchImpl: provider.fetchImpl,
      now: () => new Date(nowMs),
    });
    const discoveryCalls = () =>
      provider.calls.filter((call) => call.url.endsWith('/.well-known/openid-configuration'))
        .length;
    const [first, second] = await Promise.all([
      client.createLoginRequest(),
      client.createLoginRequest(),
    ]);
    expect(first.state).not.toBe(second.state);
    expect(discoveryCalls()).toBe(1);
    await client.createLoginRequest();
    expect(discoveryCalls()).toBe(1);
    nowMs += 3_600_001;
    await client.createLoginRequest();
    expect(discoveryCalls()).toBe(2);
  });

  it('builds an authorize URL with state, nonce and PKCE S256 without secrets', async () => {
    const provider = createFakeProvider({ issuer: ISSUER });
    const client = createOidcClient(makeConfig(), {
      fetchImpl: provider.fetchImpl,
      now: () => new Date(NOW_MS),
    });
    const login = await client.createLoginRequest();
    const url = new URL(login.url);
    expect(`${url.origin}${url.pathname}`).toBe(`${ISSUER}/authorize`);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(url.searchParams.get('scope')).toBe(DEFAULT_OIDC_SCOPES);
    expect(url.searchParams.get('state')).toBe(login.state);
    expect(url.searchParams.get('nonce')).toBe(login.nonce);
    expect(url.searchParams.get('code_challenge')).toBe(login.codeChallenge);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(login.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(login.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(login.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(login.codeChallenge).toBe(
      createHash('sha256').update(login.verifier).digest('base64url'),
    );
    expect(login.state).not.toBe(login.nonce);
    expect(login.url).not.toContain(CLIENT_SECRET);
    expect(login.url).not.toContain(login.verifier);
    expect(url.searchParams.has('client_secret')).toBe(false);
    const pkce = createPkcePair();
    expect(pkce.challenge).toBe(createHash('sha256').update(pkce.verifier).digest('base64url'));
  });

  it('rejects discovery with a wrong issuer, insecure endpoint or missing fields', async () => {
    const base = {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
    };
    for (const discovery of [
      { ...base, issuer: 'https://other.example.test' },
      { ...base, authorization_endpoint: 'http://id.example.test/authorize' },
      { ...base, jwks_uri: undefined },
      { ...base, token_endpoint: 'not-a-url' },
    ]) {
      const provider = createFakeProvider({ issuer: ISSUER, discovery });
      const client = createOidcClient(makeConfig(), {
        fetchImpl: provider.fetchImpl,
        now: () => new Date(NOW_MS),
      });
      let thrown: unknown;
      try {
        await client.discover();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(NotNoteError);
      expect((thrown as NotNoteError).code).toBe('oidc_unavailable');
      expect((thrown as NotNoteError).message).not.toContain(CLIENT_SECRET);
    }
  });

  it('maps discovery network failures and non-2xx answers to oidc_unavailable', async () => {
    const failingFetch: typeof fetch = async () => {
      throw new Error('network down with secret?');
    };
    const client = createOidcClient(makeConfig(), {
      fetchImpl: failingFetch,
      now: () => new Date(NOW_MS),
    });
    await expect(client.discover()).rejects.toMatchObject({ code: 'oidc_unavailable' });
    const notFound = createFakeProvider({ issuer: ISSUER, discovery: {} });
    const notFoundFetch: typeof fetch = async () => new Response('no', { status: 500 });
    void notFound;
    const failingStatusClient = createOidcClient(makeConfig(), {
      fetchImpl: notFoundFetch,
      now: () => new Date(NOW_MS),
    });
    await expect(failingStatusClient.discover()).rejects.toMatchObject({
      code: 'oidc_unavailable',
    });
  });

  it('sends the authorization-code token exchange form with client credentials and verifier', async () => {
    let capturedParams: URLSearchParams | undefined;
    let capturedInit: RequestInit | undefined;
    const provider = createFakeProvider({
      issuer: ISSUER,
      tokenResponse: (params, init) => {
        capturedParams = params;
        capturedInit = init;
        return jsonResponse({ id_token: 'id-token-value', access_token: 'access-token-value' });
      },
    });
    const client = createOidcClient(makeConfig(), {
      fetchImpl: provider.fetchImpl,
      now: () => new Date(NOW_MS),
    });
    const token = await client.exchangeCode({ code: 'code-123', verifier: 'verifier-123' });
    expect(token).toBe('id-token-value');
    expect(capturedInit?.method).toBe('POST');
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(capturedParams?.get('grant_type')).toBe('authorization_code');
    expect(capturedParams?.get('code')).toBe('code-123');
    expect(capturedParams?.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(capturedParams?.get('client_id')).toBe(CLIENT_ID);
    expect(capturedParams?.get('client_secret')).toBe(CLIENT_SECRET);
    expect(capturedParams?.get('code_verifier')).toBe('verifier-123');
  });

  it('rejects failed token exchanges without leaking codes, secrets or tokens', async () => {
    const failing = createOidcClient(makeConfig(), {
      fetchImpl: async () => new Response('provider says no', { status: 400 }),
      now: () => new Date(NOW_MS),
    });
    let thrown: unknown;
    try {
      await failing.exchangeCode({ code: 'secret-code', verifier: 'secret-verifier' });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(NotNoteError);
    expect((thrown as NotNoteError).code).toBe('oidc_unavailable');
    const message = (thrown as NotNoteError).message;
    expect(message).not.toContain('secret-code');
    expect(message).not.toContain('secret-verifier');
    expect(message).not.toContain(CLIENT_SECRET);
    expect(message).not.toContain('provider says no');

    const missingTokenProvider = createFakeProvider({
      issuer: ISSUER,
      tokenResponse: () => jsonResponse({ access_token: 'only-access' }),
    });
    const missingToken = createOidcClient(makeConfig(), {
      fetchImpl: missingTokenProvider.fetchImpl,
      now: () => new Date(NOW_MS),
    });
    await expect(missingToken.exchangeCode({ code: 'c', verifier: 'v' })).rejects.toMatchObject({
      code: 'oidc_login_failed',
      message: 'OIDC login failed',
    });

    const malformedProvider = createFakeProvider({
      issuer: ISSUER,
      tokenResponse: () => new Response('{not json', { status: 200 }),
    });
    const malformed = createOidcClient(makeConfig(), {
      fetchImpl: malformedProvider.fetchImpl,
      now: () => new Date(NOW_MS),
    });
    await expect(malformed.exchangeCode({ code: 'c', verifier: 'v' })).rejects.toMatchObject({
      code: 'oidc_login_failed',
    });
  });
});

describe('ID token verification with JWKS', () => {
  function makeClient(jwks?: () => unknown) {
    let nowMs = NOW_MS;
    const provider = createFakeProvider({ issuer: ISSUER, jwks });
    const client = createOidcClient(makeConfig(), {
      fetchImpl: provider.fetchImpl,
      now: () => new Date(nowMs),
    });
    return {
      client,
      provider,
      advance: (ms: number) => {
        nowMs += ms;
      },
      jwksCalls: () => provider.calls.filter((call) => call.url.endsWith('/jwks')).length,
    };
  }

  it('accepts a valid RS256 token and a valid ES256 token', async () => {
    const { client } = makeClient();
    const rsToken = signJwt(
      { alg: 'RS256', kid: 'rsa-1', typ: 'JWT' },
      baseClaims('nonce-1', { name: '  Alice  ', email: 'alice@example.test' }),
      rsaKeyPair.privateKey,
      'RS256',
    );
    await expect(client.verifyIdToken(rsToken, 'nonce-1')).resolves.toEqual({
      sub: 'user-123',
      name: '  Alice  ',
      email: 'alice@example.test',
    });
    const esToken = signJwt(
      { alg: 'ES256', kid: 'ec-1' },
      baseClaims('nonce-2'),
      ecKeyPair.privateKey,
      'ES256',
    );
    await expect(client.verifyIdToken(esToken, 'nonce-2')).resolves.toEqual({ sub: 'user-123' });
  });

  it('accepts trailing-slash issuer, audience arrays and matching azp', async () => {
    const { client } = makeClient();
    const token = signJwt(
      { alg: 'RS256', kid: 'rsa-1' },
      baseClaims('nonce-1', {
        iss: `${ISSUER}/`,
        aud: ['other-client', CLIENT_ID],
        azp: CLIENT_ID,
      }),
      rsaKeyPair.privateKey,
      'RS256',
    );
    await expect(client.verifyIdToken(token, 'nonce-1')).resolves.toEqual({ sub: 'user-123' });
  });

  it.each([
    [
      'wrong signature',
      (claims: Record<string, unknown>) =>
        signJwt({ alg: 'RS256', kid: 'rsa-1' }, claims, otherRsaKeyPair.privateKey, 'RS256'),
    ],
    [
      'alg none',
      (claims: Record<string, unknown>) =>
        `${encodeSegment({ alg: 'none', kid: 'rsa-1' })}.${encodeSegment(claims)}.`,
    ],
    [
      'alg HS256',
      (claims: Record<string, unknown>) =>
        signJwt({ alg: 'HS256', kid: 'rsa-1' }, claims, CLIENT_SECRET, 'HS256'),
    ],
    [
      'wrong issuer',
      (claims: Record<string, unknown>) =>
        signJwt(
          { alg: 'RS256', kid: 'rsa-1' },
          { ...claims, iss: 'https://other.example.test' },
          rsaKeyPair.privateKey,
          'RS256',
        ),
    ],
    [
      'wrong audience',
      (claims: Record<string, unknown>) =>
        signJwt(
          { alg: 'RS256', kid: 'rsa-1' },
          { ...claims, aud: 'other-client' },
          rsaKeyPair.privateKey,
          'RS256',
        ),
    ],
    [
      'wrong azp',
      (claims: Record<string, unknown>) =>
        signJwt(
          { alg: 'RS256', kid: 'rsa-1' },
          { ...claims, azp: 'other-client' },
          rsaKeyPair.privateKey,
          'RS256',
        ),
    ],
    [
      'wrong nonce',
      (claims: Record<string, unknown>) =>
        signJwt(
          { alg: 'RS256', kid: 'rsa-1' },
          { ...claims, nonce: 'other-nonce' },
          rsaKeyPair.privateKey,
          'RS256',
        ),
    ],
    [
      'expired exp',
      (claims: Record<string, unknown>) =>
        signJwt(
          { alg: 'RS256', kid: 'rsa-1' },
          { ...claims, exp: NOW_SECONDS - 30 },
          rsaKeyPair.privateKey,
          'RS256',
        ),
    ],
    [
      'missing exp',
      (claims: Record<string, unknown>) =>
        signJwt(
          { alg: 'RS256', kid: 'rsa-1' },
          { ...claims, exp: undefined },
          rsaKeyPair.privateKey,
          'RS256',
        ),
    ],
    [
      'future iat',
      (claims: Record<string, unknown>) =>
        signJwt(
          { alg: 'RS256', kid: 'rsa-1' },
          { ...claims, iat: NOW_SECONDS + 31 },
          rsaKeyPair.privateKey,
          'RS256',
        ),
    ],
    [
      'future nbf',
      (claims: Record<string, unknown>) =>
        signJwt(
          { alg: 'RS256', kid: 'rsa-1' },
          { ...claims, nbf: NOW_SECONDS + 31 },
          rsaKeyPair.privateKey,
          'RS256',
        ),
    ],
    [
      'missing sub',
      (claims: Record<string, unknown>) =>
        signJwt(
          { alg: 'RS256', kid: 'rsa-1' },
          { ...claims, sub: undefined },
          rsaKeyPair.privateKey,
          'RS256',
        ),
    ],
    [
      'empty sub',
      (claims: Record<string, unknown>) =>
        signJwt(
          { alg: 'RS256', kid: 'rsa-1' },
          { ...claims, sub: '' },
          rsaKeyPair.privateKey,
          'RS256',
        ),
    ],
    [
      'long sub',
      (claims: Record<string, unknown>) =>
        signJwt(
          { alg: 'RS256', kid: 'rsa-1' },
          { ...claims, sub: 'x'.repeat(256) },
          rsaKeyPair.privateKey,
          'RS256',
        ),
    ],
    [
      'missing kid',
      (claims: Record<string, unknown>) =>
        signJwt({ alg: 'RS256' }, claims, rsaKeyPair.privateKey, 'RS256'),
    ],
    [
      'alg and key type mismatch',
      (claims: Record<string, unknown>) =>
        signJwt({ alg: 'ES256', kid: 'rsa-1' }, claims, ecKeyPair.privateKey, 'ES256'),
    ],
  ])('rejects %s with oidc_login_failed', async (_name, build) => {
    const { client } = makeClient();
    const token = build(baseClaims('nonce-1'));
    await expectLoginFailed(() => client.verifyIdToken(token, 'nonce-1'));
  });

  it('accepts expiry and iat at the 30 second leeway boundary', async () => {
    const { client } = makeClient();
    const atBoundary = signJwt(
      { alg: 'RS256', kid: 'rsa-1' },
      baseClaims('nonce-1', {
        exp: NOW_SECONDS - 29,
        iat: NOW_SECONDS + 30,
        nbf: NOW_SECONDS + 30,
      }),
      rsaKeyPair.privateKey,
      'RS256',
    );
    await expect(client.verifyIdToken(atBoundary, 'nonce-1')).resolves.toEqual({ sub: 'user-123' });
  });

  it('rejects malformed and oversized tokens', async () => {
    const { client } = makeClient();
    const valid = signJwt(
      { alg: 'RS256', kid: 'rsa-1' },
      baseClaims('nonce-1'),
      rsaKeyPair.privateKey,
      'RS256',
    );
    const oversizedPayload = {
      ...baseClaims('nonce-1'),
      junk: 'x'.repeat(17_000),
    };
    const oversized = signJwt(
      { alg: 'RS256', kid: 'rsa-1' },
      oversizedPayload,
      rsaKeyPair.privateKey,
      'RS256',
    );
    for (const token of [
      '',
      'abc',
      'a.b',
      'a.b.c.d',
      `${valid}.extra`,
      '!!!.???.$$$',
      `${Buffer.from('not-json').toString('base64url')}.${valid.split('.')[1] ?? ''}.sig`,
      oversized,
    ]) {
      await expectLoginFailed(() => client.verifyIdToken(token, 'nonce-1'));
    }
  });

  it('fetches JWKS once, refreshes on an unknown kid and rate limits further refreshes', async () => {
    let keys: Record<string, unknown>[] = [RSA_JWK];
    const { client, advance, jwksCalls } = makeClient(() => ({ keys }));
    const tokenFor = (kid: string) =>
      signJwt({ alg: 'RS256', kid }, baseClaims('nonce-1'), rsaKeyPair.privateKey, 'RS256');
    await expect(client.verifyIdToken(tokenFor('rsa-1'), 'nonce-1')).resolves.toBeDefined();
    expect(jwksCalls()).toBe(1);

    keys = [RSA_JWK, publicJwk(rsaKeyPair.publicKey, 'rsa-2', 'RS256')];
    await expect(client.verifyIdToken(tokenFor('rsa-2'), 'nonce-1')).resolves.toBeDefined();
    expect(jwksCalls()).toBe(2);

    await expectLoginFailed(() => client.verifyIdToken(tokenFor('rsa-3'), 'nonce-1'));
    expect(jwksCalls()).toBe(2);

    advance(10_000);
    keys = [RSA_JWK, publicJwk(rsaKeyPair.publicKey, 'rsa-3', 'RS256')];
    await expect(client.verifyIdToken(tokenFor('rsa-3'), 'nonce-1')).resolves.toBeDefined();
    expect(jwksCalls()).toBe(3);

    await expectLoginFailed(() => client.verifyIdToken(tokenFor('rsa-4'), 'nonce-1'));
    expect(jwksCalls()).toBe(3);

    advance(3_600_001);
    const laterToken = signJwt(
      { alg: 'RS256', kid: 'rsa-3' },
      baseClaims('nonce-1', {
        iat: NOW_SECONDS + 3600,
        exp: NOW_SECONDS + 3900,
      }),
      rsaKeyPair.privateKey,
      'RS256',
    );
    await expect(client.verifyIdToken(laterToken, 'nonce-1')).resolves.toBeDefined();
    expect(jwksCalls()).toBe(4);
  });

  it('rejects invalid JWKS responses as oidc_unavailable', async () => {
    const badJwks = makeClient(() => ({ keys: 'not-an-array' }));
    const token = signJwt(
      { alg: 'RS256', kid: 'rsa-1' },
      baseClaims('nonce-1'),
      rsaKeyPair.privateKey,
      'RS256',
    );
    let thrown: unknown;
    try {
      await badJwks.client.verifyIdToken(token, 'nonce-1');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(NotNoteError);
    expect((thrown as NotNoteError).code).toBe('oidc_unavailable');
  });
});

describe('oidcUserFromClaims', () => {
  const sub = 'user-123';

  it('derives a deterministic UUIDv8 distinct from the stub namespace', () => {
    const id = resolveOidcUserId(ISSUER, sub);
    expect(id).toBe(
      uuidV8('6ba7b811-9dad-11d1-80b4-00c04fd430c8', `notnote:oidc-user:${ISSUER}:${sub}`),
    );
    expect(id).not.toBe(resolveStubUserId(sub));
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(resolveOidcUserId(ISSUER, sub)).toBe(id);
    expect(resolveOidcUserId(ISSUER, 'other')).not.toBe(id);
  });

  it('stores issuer|sub and picks displayName and email from trimmed claims', () => {
    expect(
      oidcUserFromClaims(ISSUER, {
        sub,
        name: '  Alice Example  ',
        preferredUsername: 'alice',
        email: '  alice@example.test  ',
      }),
    ).toEqual({
      userId: resolveOidcUserId(ISSUER, sub),
      oidcSubject: `${ISSUER}|${sub}`,
      displayName: 'Alice Example',
      email: 'alice@example.test',
    });
    expect(
      oidcUserFromClaims(ISSUER, { sub, name: '   ', preferredUsername: '  alice  ' }),
    ).toMatchObject({ displayName: 'alice', email: null });
    expect(oidcUserFromClaims(ISSUER, { sub, email: ' alice@example.test ' })).toMatchObject({
      displayName: 'alice@example.test',
      email: 'alice@example.test',
    });
    expect(oidcUserFromClaims(ISSUER, { sub, email: '   ' })).toMatchObject({
      displayName: sub,
      email: null,
    });
    expect(oidcUserFromClaims(ISSUER, { sub })).toMatchObject({
      displayName: sub,
      email: null,
    });
  });
});
