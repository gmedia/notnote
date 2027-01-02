import {
  constants,
  createHash,
  createPublicKey,
  randomBytes,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { NotNoteError } from '@notnote/shared';
import { URL_NAMESPACE_UUID, uuidV8 } from './auth.js';
import { constantTimeEquals } from './session.js';

export type AuthEnvironment = Readonly<Record<string, string | undefined>>;

export const DEFAULT_OIDC_SCOPES = 'openid profile email';
export const DEFAULT_OIDC_PROVIDER_NAME = 'OIDC';
export const DEFAULT_OIDC_POST_LOGIN_REDIRECT = '/';
export const DEFAULT_SESSION_TTL_SECONDS = 604_800;
export const MIN_SESSION_TTL_SECONDS = 60;
export const MAX_SESSION_TTL_SECONDS = 2_592_000;
export const MIN_SESSION_SECRET_LENGTH = 32;
export const MAX_AUTH_SETTING_LENGTH = 4096;
export const OIDC_REQUEST_TIMEOUT_MS = 10_000;
export const OIDC_DISCOVERY_TTL_MS = 3_600_000;
export const OIDC_JWKS_TTL_MS = 3_600_000;
export const OIDC_JWKS_MIN_REFRESH_MS = 10_000;
export const MAX_OIDC_RESPONSE_BYTES = 64 * 1024;
export const MAX_JWKS_RESPONSE_BYTES = 256 * 1024;
export const MAX_ID_TOKEN_BYTES = 16 * 1024;
export const ID_TOKEN_CLOCK_SKEW_SECONDS = 30;
export const OIDC_USER_NAME_PREFIX = 'notnote:oidc-user:';

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;
const WHITESPACE = /\s/;

const INVALID_SETTINGS_CODE = 'invalid_auth_settings';
const OIDC_UNAVAILABLE_CODE = 'oidc_unavailable';
const OIDC_LOGIN_FAILED_CODE = 'oidc_login_failed';

const DISCOVERY_UNAVAILABLE_MESSAGE = 'OIDC provider discovery is unavailable';
const JWKS_UNAVAILABLE_MESSAGE = 'OIDC provider signing keys are unavailable';
const TOKEN_UNAVAILABLE_MESSAGE = 'OIDC token endpoint is unavailable';
const LOGIN_FAILED_MESSAGE = 'OIDC login failed';

const OIDC_VARIABLE_NAMES = [
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'OIDC_REDIRECT_URI',
  'OIDC_SCOPES',
  'OIDC_PROVIDER_NAME',
  'OIDC_POST_LOGIN_REDIRECT',
] as const;

export interface OidcConfig {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  readonly scopes: string;
  readonly providerName: string;
  readonly postLoginRedirect: string;
  readonly sessionSecret: string;
  readonly sessionTtlSeconds: number;
  readonly secureCookies: boolean;
}

export interface AuthSettings {
  readonly oidc?: OidcConfig;
  readonly stubEnabled: boolean;
}

export interface AuthOptions {
  readonly oidc?: OidcConfig;
  readonly stubEnabled?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => Date;
}

export interface OidcProviderMetadata {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
}

export interface OidcLoginRequest {
  readonly url: string;
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly codeChallenge: string;
}

export interface VerifiedIdTokenClaims {
  readonly sub: string;
  readonly name?: string;
  readonly preferredUsername?: string;
  readonly email?: string;
}

export interface OidcUserIdentity {
  readonly userId: string;
  readonly oidcSubject: string;
  readonly displayName: string;
  readonly email: string | null;
}

export interface OidcClientDeps {
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => Date;
  readonly requestTimeoutMs?: number;
  readonly discoveryTtlMs?: number;
  readonly jwksTtlMs?: number;
  readonly jwksMinRefreshMs?: number;
}

export interface OidcClient {
  discover(): Promise<OidcProviderMetadata>;
  createLoginRequest(): Promise<OidcLoginRequest>;
  exchangeCode(input: { readonly code: string; readonly verifier: string }): Promise<string>;
  verifyIdToken(idToken: string, expectedNonce: string): Promise<VerifiedIdTokenClaims>;
}

function invalidSetting(message: string): NotNoteError {
  return new NotNoteError(INVALID_SETTINGS_CODE, message);
}

function unavailable(message: string): NotNoteError {
  return new NotNoteError(OIDC_UNAVAILABLE_CODE, message);
}

function loginFailed(): NotNoteError {
  return new NotNoteError(OIDC_LOGIN_FAILED_CODE, LOGIN_FAILED_MESSAGE);
}

function envValue(env: AuthEnvironment, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined || raw === '') {
    return undefined;
  }
  return raw;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function normalizeIssuer(value: string): string {
  return value.replace(/\/+$/, '');
}

function readHttpUrl(raw: string, label: string, allowQuery: boolean): URL {
  if (CONTROL_CHARACTERS.test(raw) || WHITESPACE.test(raw)) {
    throw invalidSetting(`${label} must be an absolute http or https URL without whitespace`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalidSetting(`${label} must be an absolute http or https URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw invalidSetting(`${label} must be an absolute http or https URL`);
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    throw invalidSetting(`${label} must use https except for localhost, 127.0.0.1 or [::1]`);
  }
  if (url.username !== '' || url.password !== '') {
    throw invalidSetting(`${label} must not include credentials`);
  }
  if (
    (!allowQuery && (raw.includes('?') || url.search !== '')) ||
    raw.includes('#') ||
    url.hash !== ''
  ) {
    throw invalidSetting(`${label} must not include a query or fragment`);
  }
  return url;
}

function readIssuer(raw: string): string {
  const url = readHttpUrl(raw, 'OIDC_ISSUER', false);
  return normalizeIssuer(url.toString());
}

function readRedirectUri(raw: string): URL {
  const url = readHttpUrl(raw, 'OIDC_REDIRECT_URI', false);
  if (url.pathname !== '/v1/auth/callback') {
    throw invalidSetting('OIDC_REDIRECT_URI must have the path /v1/auth/callback');
  }
  return url;
}

function readRequiredString(raw: string, label: string): string {
  if (
    raw.trim().length === 0 ||
    raw.length > MAX_AUTH_SETTING_LENGTH ||
    CONTROL_CHARACTERS.test(raw)
  ) {
    throw invalidSetting(
      `${label} must be 1 to ${MAX_AUTH_SETTING_LENGTH} characters without control characters`,
    );
  }
  return raw;
}

function readScopes(raw: string | undefined): string {
  if (raw === undefined) {
    return DEFAULT_OIDC_SCOPES;
  }
  if (CONTROL_CHARACTERS.test(raw)) {
    throw invalidSetting('OIDC_SCOPES must be space-separated scopes without control characters');
  }
  const tokens = raw
    .trim()
    .split(' ')
    .filter((token) => token.length > 0);
  if (tokens.length === 0 || !tokens.includes('openid')) {
    throw invalidSetting('OIDC_SCOPES must be space-separated scopes that include openid');
  }
  return tokens.join(' ');
}

function readProviderName(raw: string | undefined): string {
  if (raw === undefined) {
    return DEFAULT_OIDC_PROVIDER_NAME;
  }
  if (CONTROL_CHARACTERS.test(raw)) {
    throw invalidSetting(
      'OIDC_PROVIDER_NAME must be 1 to 50 characters without control characters',
    );
  }
  const name = raw.trim();
  if (name.length < 1 || name.length > 50) {
    throw invalidSetting(
      'OIDC_PROVIDER_NAME must be 1 to 50 characters without control characters',
    );
  }
  return name;
}

function readPostLoginRedirect(raw: string | undefined): string {
  if (raw === undefined) {
    return DEFAULT_OIDC_POST_LOGIN_REDIRECT;
  }
  if (
    raw.length > 2000 ||
    CONTROL_CHARACTERS.test(raw) ||
    raw.includes('\\') ||
    !raw.startsWith('/') ||
    raw.startsWith('//')
  ) {
    throw invalidSetting(
      'OIDC_POST_LOGIN_REDIRECT must be a local path starting with / and not //, without backslashes or control characters',
    );
  }
  return raw;
}

function readSessionTtl(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_SESSION_TTL_SECONDS;
  }
  if (!/^[0-9]+$/.test(raw)) {
    throw invalidSetting(
      `SESSION_TTL_SECONDS must be an integer from ${MIN_SESSION_TTL_SECONDS} to ${MAX_SESSION_TTL_SECONDS}`,
    );
  }
  const value = Number(raw);
  if (
    !Number.isSafeInteger(value) ||
    value < MIN_SESSION_TTL_SECONDS ||
    value > MAX_SESSION_TTL_SECONDS
  ) {
    throw invalidSetting(
      `SESSION_TTL_SECONDS must be an integer from ${MIN_SESSION_TTL_SECONDS} to ${MAX_SESSION_TTL_SECONDS}`,
    );
  }
  return value;
}

function readSessionSecret(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (
    raw.length < MIN_SESSION_SECRET_LENGTH ||
    raw.length > MAX_AUTH_SETTING_LENGTH ||
    CONTROL_CHARACTERS.test(raw)
  ) {
    throw invalidSetting(
      `SESSION_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters without control characters`,
    );
  }
  return raw;
}

function readStubDisabled(env: AuthEnvironment): boolean {
  const raw = env['AUTH_STUB_DISABLED'];
  if (raw === undefined || raw === '') {
    return false;
  }
  const lower = raw.toLowerCase();
  if (lower === 'true') {
    return true;
  }
  if (lower === 'false') {
    return false;
  }
  throw invalidSetting('AUTH_STUB_DISABLED must be true or false');
}

/**
 * Reads and validates all authentication settings. Error messages name invalid or missing
 * variables and never include their values.
 */
export function readAuthSettings(env: AuthEnvironment): AuthSettings {
  const stubDisabled = readStubDisabled(env);
  const oidcPresent = OIDC_VARIABLE_NAMES.some((name) => envValue(env, name) !== undefined);
  const rawSessionSecret = envValue(env, 'SESSION_SECRET');
  const sessionTtlSeconds = readSessionTtl(envValue(env, 'SESSION_TTL_SECONDS'));

  if (!oidcPresent) {
    if (stubDisabled) {
      throw invalidSetting('AUTH_STUB_DISABLED=true requires OIDC settings');
    }
    readSessionSecret(rawSessionSecret);
    return { stubEnabled: true };
  }

  const missing: string[] = [];
  const issuerRaw = envValue(env, 'OIDC_ISSUER');
  const clientIdRaw = envValue(env, 'OIDC_CLIENT_ID');
  const clientSecretRaw = envValue(env, 'OIDC_CLIENT_SECRET');
  const redirectRaw = envValue(env, 'OIDC_REDIRECT_URI');
  if (issuerRaw === undefined) missing.push('OIDC_ISSUER');
  if (clientIdRaw === undefined) missing.push('OIDC_CLIENT_ID');
  if (clientSecretRaw === undefined) missing.push('OIDC_CLIENT_SECRET');
  if (redirectRaw === undefined) missing.push('OIDC_REDIRECT_URI');
  if (rawSessionSecret === undefined) missing.push('SESSION_SECRET');
  if (
    issuerRaw === undefined ||
    clientIdRaw === undefined ||
    clientSecretRaw === undefined ||
    redirectRaw === undefined ||
    rawSessionSecret === undefined
  ) {
    throw invalidSetting(`Missing required OIDC settings: ${missing.join(', ')}`);
  }

  const issuer = readIssuer(issuerRaw);
  const clientId = readRequiredString(clientIdRaw, 'OIDC_CLIENT_ID');
  const clientSecret = readRequiredString(clientSecretRaw, 'OIDC_CLIENT_SECRET');
  const redirectUrl = readRedirectUri(redirectRaw);
  const sessionSecret = readSessionSecret(rawSessionSecret);
  if (sessionSecret === undefined) {
    throw invalidSetting('Missing required OIDC settings: SESSION_SECRET');
  }
  const oidc: OidcConfig = {
    issuer,
    clientId,
    clientSecret,
    redirectUri: redirectUrl.toString(),
    scopes: readScopes(envValue(env, 'OIDC_SCOPES')),
    providerName: readProviderName(envValue(env, 'OIDC_PROVIDER_NAME')),
    postLoginRedirect: readPostLoginRedirect(envValue(env, 'OIDC_POST_LOGIN_REDIRECT')),
    sessionSecret,
    sessionTtlSeconds,
    secureCookies: redirectUrl.protocol === 'https:',
  };
  return { oidc, stubEnabled: !stubDisabled };
}

export function createPkcePair(): { readonly verifier: string; readonly challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export interface AuthorizeUrlParams {
  readonly authorizationEndpoint: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopes: string;
  readonly state: string;
  readonly nonce: string;
  readonly codeChallenge: string;
}

export function buildAuthorizeUrl(params: AuthorizeUrlParams): string {
  const url = new URL(params.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('scope', params.scopes);
  url.searchParams.set('state', params.state);
  url.searchParams.set('nonce', params.nonce);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonObject(
  text: string,
  code: 'oidc_unavailable' | 'oidc_login_failed',
  message: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new NotNoteError(code, message);
  }
  if (!isPlainRecord(parsed)) {
    throw new NotNoteError(code, message);
  }
  return parsed;
}

function parseProviderEndpoint(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_AUTH_SETTING_LENGTH ||
    CONTROL_CHARACTERS.test(value) ||
    WHITESPACE.test(value)
  ) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return null;
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    return null;
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '' || value.includes('#')) {
    return null;
  }
  return url.toString();
}

export function resolveOidcUserId(issuer: string, sub: string): string {
  return uuidV8(URL_NAMESPACE_UUID, `${OIDC_USER_NAME_PREFIX}${issuer}:${sub}`);
}

function firstNonEmpty(values: readonly (string | undefined)[]): string | undefined {
  for (const value of values) {
    if (value === undefined) {
      continue;
    }
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return undefined;
}

export function oidcUserFromClaims(
  issuer: string,
  claims: VerifiedIdTokenClaims,
): OidcUserIdentity {
  const displayName = firstNonEmpty([
    claims.name,
    claims.preferredUsername,
    claims.email,
    claims.sub,
  ]);
  const email = firstNonEmpty([claims.email]);
  return {
    userId: resolveOidcUserId(issuer, claims.sub),
    oidcSubject: `${issuer}|${claims.sub}`,
    displayName: displayName ?? claims.sub,
    email: email ?? null,
  };
}

interface CachedSigningKey {
  readonly alg: 'RS256' | 'ES256';
  readonly key: KeyObject;
}

function parseJwk(
  value: unknown,
): { readonly kid: string; readonly alg: 'RS256' | 'ES256'; readonly key: KeyObject } | null {
  if (!isPlainRecord(value)) {
    return null;
  }
  const kid = value['kid'];
  const kty = value['kty'];
  const use = value['use'];
  const algField = value['alg'];
  if (typeof kid !== 'string' || kid.length === 0 || kid.length > 256) {
    return null;
  }
  if (use !== undefined && use !== 'sig') {
    return null;
  }
  try {
    if (kty === 'RSA' && (algField === undefined || algField === 'RS256')) {
      const n = value['n'];
      const e = value['e'];
      if (typeof n !== 'string' || typeof e !== 'string') {
        return null;
      }
      const key = createPublicKey({ key: { kty: 'RSA', n, e }, format: 'jwk' });
      return { kid, alg: 'RS256', key };
    }
    if (kty === 'EC' && (algField === undefined || algField === 'ES256')) {
      const crv = value['crv'];
      const x = value['x'];
      const y = value['y'];
      if (crv !== 'P-256' || typeof x !== 'string' || typeof y !== 'string') {
        return null;
      }
      const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x, y }, format: 'jwk' });
      return { kid, alg: 'ES256', key };
    }
  } catch {
    return null;
  }
  return null;
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  if (!BASE64URL_SEGMENT.test(segment) || segment.length % 4 === 1) {
    return null;
  }
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.toString('base64url') !== segment) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
  return isPlainRecord(parsed) ? parsed : null;
}

export function createOidcClient(config: OidcConfig, deps: OidcClientDeps = {}): OidcClient {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const now = deps.now ?? (() => new Date());
  const timeoutMs = deps.requestTimeoutMs ?? OIDC_REQUEST_TIMEOUT_MS;
  const discoveryTtlMs = deps.discoveryTtlMs ?? OIDC_DISCOVERY_TTL_MS;
  const jwksTtlMs = deps.jwksTtlMs ?? OIDC_JWKS_TTL_MS;
  const jwksMinRefreshMs = deps.jwksMinRefreshMs ?? OIDC_JWKS_MIN_REFRESH_MS;

  const nowMs = (): number => now().getTime();

  let discoveryCache:
    { readonly metadata: OidcProviderMetadata; readonly expiresAt: number } | undefined;
  let discoveryInFlight: Promise<OidcProviderMetadata> | undefined;

  let jwksKeys: Map<string, CachedSigningKey> | undefined;
  let jwksExpiresAt = 0;
  let jwksLastForcedRefreshAt = Number.NEGATIVE_INFINITY;
  let jwksInFlight: Promise<Map<string, CachedSigningKey>> | undefined;

  async function cancelBody(response: Response): Promise<void> {
    try {
      await response.body?.cancel();
    } catch {
      // The response is discarded; a cancel failure does not change the answer.
    }
  }

  async function readLimitedText(
    response: Response,
    maxBytes: number,
    failureMessage: string,
  ): Promise<string> {
    const contentLength = response.headers.get('content-length');
    if (contentLength !== null) {
      const length = Number(contentLength);
      if (Number.isFinite(length) && length > maxBytes) {
        await cancelBody(response);
        throw unavailable(failureMessage);
      }
    }
    if (response.body === null) {
      return '';
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value === undefined) {
          continue;
        }
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // The limit refusal is the answer; the stream is discarded.
          }
          throw unavailable(failureMessage);
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof NotNoteError) {
        throw error;
      }
      throw unavailable(failureMessage);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  async function fetchLimited(
    url: string,
    init: RequestInit,
    maxBytes: number,
    failureMessage: string,
  ): Promise<string> {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw unavailable(failureMessage);
    }
    if (!response.ok) {
      await cancelBody(response);
      throw unavailable(failureMessage);
    }
    return readLimitedText(response, maxBytes, failureMessage);
  }

  async function fetchDiscovery(): Promise<OidcProviderMetadata> {
    const text = await fetchLimited(
      `${config.issuer}/.well-known/openid-configuration`,
      { method: 'GET', headers: { accept: 'application/json' } },
      MAX_OIDC_RESPONSE_BYTES,
      DISCOVERY_UNAVAILABLE_MESSAGE,
    );
    const record = parseJsonObject(text, 'oidc_unavailable', DISCOVERY_UNAVAILABLE_MESSAGE);
    const issuer = record['issuer'];
    if (typeof issuer !== 'string' || normalizeIssuer(issuer) !== config.issuer) {
      throw unavailable(DISCOVERY_UNAVAILABLE_MESSAGE);
    }
    const authorizationEndpoint = parseProviderEndpoint(record['authorization_endpoint']);
    const tokenEndpoint = parseProviderEndpoint(record['token_endpoint']);
    const jwksUri = parseProviderEndpoint(record['jwks_uri']);
    if (authorizationEndpoint === null || tokenEndpoint === null || jwksUri === null) {
      throw unavailable(DISCOVERY_UNAVAILABLE_MESSAGE);
    }
    return { issuer: config.issuer, authorizationEndpoint, tokenEndpoint, jwksUri };
  }

  function discover(): Promise<OidcProviderMetadata> {
    if (discoveryCache !== undefined && nowMs() < discoveryCache.expiresAt) {
      return Promise.resolve(discoveryCache.metadata);
    }
    if (discoveryInFlight !== undefined) {
      return discoveryInFlight;
    }
    const pending = fetchDiscovery().then((metadata) => {
      discoveryCache = { metadata, expiresAt: nowMs() + discoveryTtlMs };
      return metadata;
    });
    discoveryInFlight = pending;
    const clear = (): void => {
      if (discoveryInFlight === pending) {
        discoveryInFlight = undefined;
      }
    };
    pending.then(clear, clear);
    return pending;
  }

  async function fetchJwks(): Promise<Map<string, CachedSigningKey>> {
    const metadata = await discover();
    const text = await fetchLimited(
      metadata.jwksUri,
      { method: 'GET', headers: { accept: 'application/json' } },
      MAX_JWKS_RESPONSE_BYTES,
      JWKS_UNAVAILABLE_MESSAGE,
    );
    const record = parseJsonObject(text, 'oidc_unavailable', JWKS_UNAVAILABLE_MESSAGE);
    const rawKeys = record['keys'];
    if (!Array.isArray(rawKeys)) {
      throw unavailable(JWKS_UNAVAILABLE_MESSAGE);
    }
    const keys = new Map<string, CachedSigningKey>();
    for (const rawKey of rawKeys) {
      const entry = parseJwk(rawKey);
      if (entry !== null && !keys.has(entry.kid)) {
        keys.set(entry.kid, { alg: entry.alg, key: entry.key });
      }
    }
    return keys;
  }

  function refreshJwks(): Promise<Map<string, CachedSigningKey>> {
    if (jwksInFlight !== undefined) {
      return jwksInFlight;
    }
    const pending = fetchJwks().then((keys) => {
      jwksKeys = keys;
      jwksExpiresAt = nowMs() + jwksTtlMs;
      return keys;
    });
    jwksInFlight = pending;
    const clear = (): void => {
      if (jwksInFlight === pending) {
        jwksInFlight = undefined;
      }
    };
    pending.then(clear, clear);
    return pending;
  }

  async function getSigningKey(kid: string, alg: 'RS256' | 'ES256'): Promise<CachedSigningKey> {
    let keys = jwksKeys;
    if (keys === undefined || nowMs() >= jwksExpiresAt) {
      keys = await refreshJwks();
    }
    let found = keys.get(kid);
    if (found === undefined) {
      if (jwksInFlight !== undefined) {
        keys = await jwksInFlight;
      } else if (nowMs() - jwksLastForcedRefreshAt >= jwksMinRefreshMs) {
        jwksLastForcedRefreshAt = nowMs();
        keys = await refreshJwks();
      }
      found = keys.get(kid);
    }
    if (found === undefined || found.alg !== alg) {
      throw loginFailed();
    }
    return found;
  }

  async function createLoginRequest(): Promise<OidcLoginRequest> {
    const metadata = await discover();
    const pkce = createPkcePair();
    const state = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const url = buildAuthorizeUrl({
      authorizationEndpoint: metadata.authorizationEndpoint,
      clientId: config.clientId,
      redirectUri: config.redirectUri,
      scopes: config.scopes,
      state,
      nonce,
      codeChallenge: pkce.challenge,
    });
    return { url, state, nonce, verifier: pkce.verifier, codeChallenge: pkce.challenge };
  }

  async function exchangeCode(input: {
    readonly code: string;
    readonly verifier: string;
  }): Promise<string> {
    const metadata = await discover();
    const body = new URLSearchParams();
    body.set('grant_type', 'authorization_code');
    body.set('code', input.code);
    body.set('redirect_uri', config.redirectUri);
    body.set('client_id', config.clientId);
    body.set('client_secret', config.clientSecret);
    body.set('code_verifier', input.verifier);
    const text = await fetchLimited(
      metadata.tokenEndpoint,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: body.toString(),
      },
      MAX_OIDC_RESPONSE_BYTES,
      TOKEN_UNAVAILABLE_MESSAGE,
    );
    const record = parseJsonObject(text, 'oidc_login_failed', LOGIN_FAILED_MESSAGE);
    const idToken = record['id_token'];
    if (typeof idToken !== 'string' || idToken.length === 0) {
      throw loginFailed();
    }
    return idToken;
  }

  function validateClaims(payload: Record<string, unknown>, expectedNonce: string): void {
    const currentSeconds = nowMs() / 1000;
    const issuer = payload['iss'];
    if (typeof issuer !== 'string' || normalizeIssuer(issuer) !== config.issuer) {
      throw loginFailed();
    }
    const audience = payload['aud'];
    if (typeof audience === 'string') {
      if (audience !== config.clientId) {
        throw loginFailed();
      }
    } else if (Array.isArray(audience)) {
      if (
        !audience.every((entry): entry is string => typeof entry === 'string') ||
        !audience.includes(config.clientId)
      ) {
        throw loginFailed();
      }
    } else {
      throw loginFailed();
    }
    if (Object.hasOwn(payload, 'azp') && payload['azp'] !== config.clientId) {
      throw loginFailed();
    }
    const exp = payload['exp'];
    if (
      typeof exp !== 'number' ||
      !Number.isFinite(exp) ||
      !(exp > currentSeconds - ID_TOKEN_CLOCK_SKEW_SECONDS)
    ) {
      throw loginFailed();
    }
    const iat = payload['iat'];
    if (
      typeof iat !== 'number' ||
      !Number.isFinite(iat) ||
      !(iat <= currentSeconds + ID_TOKEN_CLOCK_SKEW_SECONDS)
    ) {
      throw loginFailed();
    }
    if (Object.hasOwn(payload, 'nbf')) {
      const nbf = payload['nbf'];
      if (
        typeof nbf !== 'number' ||
        !Number.isFinite(nbf) ||
        !(nbf <= currentSeconds + ID_TOKEN_CLOCK_SKEW_SECONDS)
      ) {
        throw loginFailed();
      }
    }
    const nonce = payload['nonce'];
    if (typeof nonce !== 'string' || !constantTimeEquals(nonce, expectedNonce)) {
      throw loginFailed();
    }
    const sub = payload['sub'];
    if (typeof sub !== 'string' || sub.length === 0 || sub.length > 255) {
      throw loginFailed();
    }
  }

  function extractClaims(payload: Record<string, unknown>): VerifiedIdTokenClaims {
    const sub = payload['sub'];
    if (typeof sub !== 'string') {
      throw loginFailed();
    }
    const name = payload['name'];
    const preferredUsername = payload['preferred_username'];
    const email = payload['email'];
    return {
      sub,
      ...(typeof name === 'string' ? { name } : {}),
      ...(typeof preferredUsername === 'string' ? { preferredUsername } : {}),
      ...(typeof email === 'string' ? { email } : {}),
    };
  }

  async function verifyIdToken(
    idToken: string,
    expectedNonce: string,
  ): Promise<VerifiedIdTokenClaims> {
    if (
      typeof idToken !== 'string' ||
      idToken.length === 0 ||
      Buffer.byteLength(idToken, 'utf8') > MAX_ID_TOKEN_BYTES
    ) {
      throw loginFailed();
    }
    const segments = idToken.split('.');
    if (segments.length !== 3) {
      throw loginFailed();
    }
    const headerPart = segments[0];
    const payloadPart = segments[1];
    const signaturePart = segments[2];
    if (headerPart === undefined || payloadPart === undefined || signaturePart === undefined) {
      throw loginFailed();
    }
    if (
      headerPart.length === 0 ||
      payloadPart.length === 0 ||
      signaturePart.length === 0 ||
      !BASE64URL_SEGMENT.test(headerPart) ||
      !BASE64URL_SEGMENT.test(payloadPart) ||
      !BASE64URL_SEGMENT.test(signaturePart)
    ) {
      throw loginFailed();
    }
    const header = decodeJsonSegment(headerPart);
    const payload = decodeJsonSegment(payloadPart);
    if (header === null || payload === null) {
      throw loginFailed();
    }
    const alg = header['alg'];
    if (alg !== 'RS256' && alg !== 'ES256') {
      throw loginFailed();
    }
    const kid = header['kid'];
    if (typeof kid !== 'string' || kid.length === 0 || kid.length > 256) {
      throw loginFailed();
    }
    const signingKey = await getSigningKey(kid, alg);
    const signature = Buffer.from(signaturePart, 'base64url');
    const signingInput = Buffer.from(`${headerPart}.${payloadPart}`, 'utf8');
    let verified = false;
    try {
      verified =
        alg === 'RS256'
          ? cryptoVerify(
              'sha256',
              signingInput,
              { key: signingKey.key, padding: constants.RSA_PKCS1_PADDING },
              signature,
            )
          : cryptoVerify(
              'sha256',
              signingInput,
              { key: signingKey.key, dsaEncoding: 'ieee-p1363' },
              signature,
            );
    } catch {
      verified = false;
    }
    if (!verified) {
      throw loginFailed();
    }
    validateClaims(payload, expectedNonce);
    return extractClaims(payload);
  }

  return { discover, createLoginRequest, exchangeCode, verifyIdToken };
}
