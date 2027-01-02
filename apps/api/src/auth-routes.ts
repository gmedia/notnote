import type { IncomingMessage, ServerResponse } from 'node:http';
import { NotNoteError } from '@notnote/shared';
import {
  createOidcClient,
  oidcUserFromClaims,
  type AuthOptions,
  type OidcClient,
  type OidcConfig,
} from './oidc.js';
import type { UserProfile, WorkspacePageStore } from './repository.js';
import {
  OIDC_STATE_COOKIE_NAME,
  OIDC_STATE_TTL_SECONDS,
  SESSION_COOKIE_NAME,
  clearOidcStateCookie,
  clearSessionCookie,
  constantTimeEquals,
  oidcStateCookie,
  readCookie,
  sessionCookie,
  signOidcStateToken,
  signSessionToken,
  verifyOidcStateToken,
  verifySessionToken,
} from './session.js';

const AUTH_CONFIG_PATH = '/v1/auth/config';
const AUTH_LOGIN_PATH = '/v1/auth/login';
const AUTH_CALLBACK_PATH = '/v1/auth/callback';
const AUTH_LOGOUT_PATH = '/v1/auth/logout';
const AUTH_SESSION_PATH = '/v1/auth/session';
const MAX_USED_STATES = 10_000;

export interface ResolvedAuth {
  readonly oidc: OidcConfig | null;
  readonly client: OidcClient | null;
  readonly stubEnabled: boolean;
  readonly now: () => Date;
}

export interface AuthHandlerOptions {
  readonly auth: ResolvedAuth;
  readonly store: WorkspacePageStore;
}

export type AuthRouteHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
) => Promise<void>;

export function resolveAuthOptions(options: AuthOptions | undefined): ResolvedAuth {
  const now = options?.now ?? (() => new Date());
  const stubEnabled = options?.stubEnabled ?? true;
  const oidc = options?.oidc;
  if (oidc === undefined) {
    return { oidc: null, client: null, stubEnabled, now };
  }
  const client = createOidcClient(oidc, {
    now,
    ...(options?.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  return { oidc, client, stubEnabled, now };
}

export function isAuthRoutePath(pathname: string): boolean {
  return (
    pathname === AUTH_CONFIG_PATH ||
    pathname === AUTH_LOGIN_PATH ||
    pathname === AUTH_CALLBACK_PATH ||
    pathname === AUTH_LOGOUT_PATH ||
    pathname === AUTH_SESSION_PATH
  );
}

export function sessionUserIdFromCookie(
  auth: ResolvedAuth,
  cookieHeader: string | readonly string[] | undefined,
  now: Date,
): string | null {
  if (auth.oidc === null) {
    return null;
  }
  const cookie = readCookie(cookieHeader, SESSION_COOKIE_NAME);
  if (cookie.status !== 'ok') {
    return null;
  }
  const verified = verifySessionToken(auth.oidc.sessionSecret, cookie.value, now.getTime() / 1000);
  return verified === null ? null : verified.uid;
}

function sendJson(
  response: ServerResponse,
  status: number,
  value: unknown,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  const body = JSON.stringify(value);
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.setHeader('cache-control', 'no-store');
  response.setHeader('content-length', Buffer.byteLength(body));
  for (const [name, headerValue] of Object.entries(extraHeaders)) {
    response.setHeader(name, headerValue);
  }
  response.end(body);
}

function sendError(
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  sendJson(response, status, { error: { code, message } }, extraHeaders);
}

function sendMethodNotAllowed(response: ServerResponse, allow: string): void {
  sendError(response, 405, 'method_not_allowed', 'Method not allowed', { allow });
}

function sendRedirect(response: ServerResponse, location: string): void {
  response.statusCode = 302;
  response.setHeader('location', location);
  response.setHeader('cache-control', 'no-store');
  response.setHeader('content-length', '0');
  response.end();
}

function sendNoContent(response: ServerResponse): void {
  response.statusCode = 204;
  response.setHeader('cache-control', 'no-store');
  response.end();
}

function sendInvalidSession(response: ServerResponse): void {
  sendError(response, 401, 'invalid_token', 'Missing or invalid session cookie', {
    'www-authenticate': 'Bearer',
  });
}

function sendInvalidCallback(response: ServerResponse): void {
  sendError(response, 400, 'invalid_oidc_callback', 'Invalid OIDC callback');
}

function cookieHeaderOf(request: IncomingMessage): string | readonly string[] | undefined {
  const distinct = request.headersDistinct?.cookie;
  if (distinct !== undefined && distinct.length > 0) {
    return distinct;
  }
  return request.headers.cookie;
}

export function createAuthRouteHandler(options: AuthHandlerOptions): AuthRouteHandler {
  const { auth, store } = options;
  const usedStates = new Map<string, number>();

  function pruneUsedStates(nowMs: number): void {
    for (const [state, expiresAt] of usedStates) {
      if (expiresAt <= nowMs) {
        usedStates.delete(state);
      }
    }
    while (usedStates.size >= MAX_USED_STATES) {
      const oldest = usedStates.keys().next();
      if (oldest.done === true) {
        break;
      }
      usedStates.delete(oldest.value);
    }
  }

  async function handleConfig(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'GET') {
      request.resume();
      sendMethodNotAllowed(response, 'GET');
      return;
    }
    request.resume();
    sendJson(response, 200, {
      oidc: auth.oidc !== null,
      stub: auth.stubEnabled,
      providerName: auth.oidc === null ? null : auth.oidc.providerName,
      loginUrl: auth.oidc === null ? null : AUTH_LOGIN_PATH,
    });
  }

  async function handleLogout(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST') {
      request.resume();
      sendMethodNotAllowed(response, 'POST');
      return;
    }
    request.resume();
    const secure = auth.oidc !== null && auth.oidc.secureCookies;
    response.setHeader('set-cookie', clearSessionCookie(secure));
    sendNoContent(response);
  }

  async function handleLogin(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'GET') {
      request.resume();
      sendMethodNotAllowed(response, 'GET');
      return;
    }
    request.resume();
    if (auth.oidc === null || auth.client === null) {
      sendError(response, 404, 'oidc_not_configured', 'OIDC is not configured');
      return;
    }
    const login = await auth.client.createLoginRequest();
    const nowSeconds = Math.floor(auth.now().getTime() / 1000);
    const stateToken = signOidcStateToken(auth.oidc.sessionSecret, {
      state: login.state,
      nonce: login.nonce,
      verifier: login.verifier,
      exp: nowSeconds + OIDC_STATE_TTL_SECONDS,
    });
    response.setHeader('set-cookie', oidcStateCookie(stateToken, auth.oidc.secureCookies));
    sendRedirect(response, login.url);
  }

  async function handleCallback(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'GET') {
      request.resume();
      sendMethodNotAllowed(response, 'GET');
      return;
    }
    request.resume();
    if (auth.oidc === null || auth.client === null) {
      sendError(response, 404, 'oidc_not_configured', 'OIDC is not configured');
      return;
    }
    const secure = auth.oidc.secureCookies;
    response.setHeader('set-cookie', clearOidcStateCookie(secure));

    const searchParams = new URL(request.url ?? '/', 'http://localhost').searchParams;
    const codeValues = searchParams.getAll('code');
    const stateValues = searchParams.getAll('state');
    const code = codeValues.length === 1 ? codeValues[0] : undefined;
    const state = stateValues.length === 1 ? stateValues[0] : undefined;
    if (
      searchParams.has('error') ||
      code === undefined ||
      code.length === 0 ||
      state === undefined ||
      state.length === 0
    ) {
      sendInvalidCallback(response);
      return;
    }

    const stateCookie = readCookie(cookieHeaderOf(request), OIDC_STATE_COOKIE_NAME);
    if (stateCookie.status !== 'ok') {
      sendInvalidCallback(response);
      return;
    }
    const nowMs = auth.now().getTime();
    const statePayload = verifyOidcStateToken(
      auth.oidc.sessionSecret,
      stateCookie.value,
      nowMs / 1000,
    );
    if (statePayload === null || !constantTimeEquals(statePayload.state, state)) {
      sendInvalidCallback(response);
      return;
    }
    pruneUsedStates(nowMs);
    if (usedStates.has(statePayload.state)) {
      sendInvalidCallback(response);
      return;
    }
    usedStates.set(statePayload.state, statePayload.exp * 1000);

    const idToken = await auth.client.exchangeCode({
      code,
      verifier: statePayload.verifier,
    });
    const claims = await auth.client.verifyIdToken(idToken, statePayload.nonce);
    const identity = oidcUserFromClaims(auth.oidc.issuer, claims);
    const profile: UserProfile =
      store.provisionOidcUser === undefined
        ? {
            userId: identity.userId,
            displayName: identity.displayName,
            email: identity.email,
          }
        : await store.provisionOidcUser({
            userId: identity.userId,
            oidcSubject: identity.oidcSubject,
            displayName: identity.displayName,
            email: identity.email,
          });

    const iat = Math.floor(nowMs / 1000);
    const exp = iat + auth.oidc.sessionTtlSeconds;
    const sessionToken = signSessionToken(auth.oidc.sessionSecret, profile.userId, iat, exp);
    response.setHeader('set-cookie', [
      sessionCookie(sessionToken, auth.oidc.sessionTtlSeconds, secure),
      clearOidcStateCookie(secure),
    ]);
    sendRedirect(response, auth.oidc.postLoginRedirect);
  }

  async function handleSession(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'GET') {
      request.resume();
      sendMethodNotAllowed(response, 'GET');
      return;
    }
    request.resume();
    if (auth.oidc === null) {
      sendInvalidSession(response);
      return;
    }
    const userId = sessionUserIdFromCookie(auth, cookieHeaderOf(request), auth.now());
    if (userId === null) {
      sendInvalidSession(response);
      return;
    }
    const profile: UserProfile | null =
      store.getUserProfile === undefined
        ? { userId, displayName: userId, email: null }
        : await store.getUserProfile(userId);
    if (profile === null) {
      sendInvalidSession(response);
      return;
    }
    sendJson(response, 200, {
      user: { id: profile.userId, displayName: profile.displayName, email: profile.email },
    });
  }

  return async (request, response, pathname) => {
    if (pathname === AUTH_CONFIG_PATH) {
      await handleConfig(request, response);
      return;
    }
    if (pathname === AUTH_LOGIN_PATH) {
      await handleLogin(request, response);
      return;
    }
    if (pathname === AUTH_CALLBACK_PATH) {
      await handleCallback(request, response);
      return;
    }
    if (pathname === AUTH_LOGOUT_PATH) {
      await handleLogout(request, response);
      return;
    }
    if (pathname === AUTH_SESSION_PATH) {
      await handleSession(request, response);
      return;
    }
    throw new NotNoteError('internal_error', 'Unknown auth route');
  };
}
