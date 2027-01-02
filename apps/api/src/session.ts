import { createHmac, timingSafeEqual } from 'node:crypto';
import { isUuid } from './repository.js';

export const SESSION_COOKIE_NAME = 'notnote_session';
export const OIDC_STATE_COOKIE_NAME = 'notnote_oidc';
export const OIDC_STATE_TTL_SECONDS = 600;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const TOKEN_VERSION = 1;
const SESSION_IAT_LEEWAY_SECONDS = 30;
const SESSION_COOKIE_PATH = '/';
const OIDC_STATE_COOKIE_PATH = '/v1/auth';

export interface SessionPayload {
  readonly v: 1;
  readonly uid: string;
  readonly iat: number;
  readonly exp: number;
}

export interface OidcStatePayload {
  readonly v: 1;
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly exp: number;
}

export type CookieLookup =
  | { readonly status: 'missing' }
  | { readonly status: 'duplicate' }
  | { readonly status: 'ok'; readonly value: string };

interface DecodedSignedToken {
  readonly record: Record<string, unknown>;
}

function signParts(secret: string, payload: object): string {
  const payloadPart = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signaturePart = createHmac('sha256', secret).update(payloadPart).digest('base64url');
  return `${payloadPart}.${signaturePart}`;
}

function decodeSignedToken(secret: string, token: string): DecodedSignedToken | null {
  const parts = token.split('.');
  if (parts.length !== 2) {
    return null;
  }
  const payloadPart = parts[0];
  const signaturePart = parts[1];
  if (
    payloadPart === undefined ||
    signaturePart === undefined ||
    !BASE64URL_PATTERN.test(payloadPart) ||
    !BASE64URL_PATTERN.test(signaturePart)
  ) {
    return null;
  }
  const expected = createHmac('sha256', secret).update(payloadPart).digest();
  const provided = Buffer.from(signaturePart, 'base64url');
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (record['v'] !== TOKEN_VERSION) {
    return null;
  }
  return { record };
}

export function signSessionToken(secret: string, uid: string, iat: number, exp: number): string {
  return signParts(secret, { v: TOKEN_VERSION, uid, iat, exp });
}

export function verifySessionToken(
  secret: string,
  token: string,
  nowSeconds: number,
): SessionPayload | null {
  const decoded = decodeSignedToken(secret, token);
  if (decoded === null) {
    return null;
  }
  const uid = decoded.record['uid'];
  const iat = decoded.record['iat'];
  const exp = decoded.record['exp'];
  if (typeof uid !== 'string' || !isUuid(uid)) {
    return null;
  }
  if (typeof iat !== 'number' || !Number.isFinite(iat)) {
    return null;
  }
  if (typeof exp !== 'number' || !Number.isFinite(exp)) {
    return null;
  }
  if (!(exp > nowSeconds)) {
    return null;
  }
  if (!(iat <= nowSeconds + SESSION_IAT_LEEWAY_SECONDS)) {
    return null;
  }
  return { v: TOKEN_VERSION, uid: uid.toLowerCase(), iat, exp };
}

export function signOidcStateToken(
  secret: string,
  payload: {
    readonly state: string;
    readonly nonce: string;
    readonly verifier: string;
    readonly exp: number;
  },
): string {
  return signParts(secret, {
    v: TOKEN_VERSION,
    state: payload.state,
    nonce: payload.nonce,
    verifier: payload.verifier,
    exp: payload.exp,
  });
}

export function verifyOidcStateToken(
  secret: string,
  token: string,
  nowSeconds: number,
): OidcStatePayload | null {
  const decoded = decodeSignedToken(secret, token);
  if (decoded === null) {
    return null;
  }
  const state = decoded.record['state'];
  const nonce = decoded.record['nonce'];
  const verifier = decoded.record['verifier'];
  const exp = decoded.record['exp'];
  if (typeof state !== 'string' || state.length === 0) {
    return null;
  }
  if (typeof nonce !== 'string' || nonce.length === 0) {
    return null;
  }
  if (typeof verifier !== 'string' || verifier.length === 0) {
    return null;
  }
  if (typeof exp !== 'number' || !Number.isFinite(exp) || !(exp > nowSeconds)) {
    return null;
  }
  return { v: TOKEN_VERSION, state, nonce, verifier, exp };
}

export function constantTimeEquals(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, 'utf8');
  const rightBytes = Buffer.from(right, 'utf8');
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

/**
 * Reads one cookie by exact name. Malformed unrelated cookies are ignored, while a repeated
 * matching cookie is reported as `duplicate` so callers can reject it.
 */
export function readCookie(
  header: string | readonly string[] | undefined,
  name: string,
): CookieLookup {
  if (header === undefined) {
    return { status: 'missing' };
  }
  const lines = typeof header === 'string' ? [header] : header;
  const values: string[] = [];
  for (const line of lines) {
    for (const part of line.split(';')) {
      const trimmed = part.trim();
      if (trimmed === '') {
        continue;
      }
      const separator = trimmed.indexOf('=');
      if (separator <= 0) {
        continue;
      }
      const cookieName = trimmed.slice(0, separator).trim();
      if (cookieName !== name) {
        continue;
      }
      values.push(trimmed.slice(separator + 1).trim());
    }
  }
  if (values.length === 0) {
    return { status: 'missing' };
  }
  if (values.length > 1) {
    return { status: 'duplicate' };
  }
  const [value] = values;
  if (value === undefined) {
    return { status: 'missing' };
  }
  return { status: 'ok', value };
}

function buildCookie(
  name: string,
  value: string,
  options: { readonly path: string; readonly maxAge: number; readonly secure: boolean },
): string {
  const parts = [
    `${name}=${value}`,
    'HttpOnly',
    'SameSite=Lax',
    `Path=${options.path}`,
    `Max-Age=${options.maxAge}`,
  ];
  if (options.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function sessionCookie(value: string, ttlSeconds: number, secure: boolean): string {
  return buildCookie(SESSION_COOKIE_NAME, value, {
    path: SESSION_COOKIE_PATH,
    maxAge: ttlSeconds,
    secure,
  });
}

export function clearSessionCookie(secure: boolean): string {
  return buildCookie(SESSION_COOKIE_NAME, '', {
    path: SESSION_COOKIE_PATH,
    maxAge: 0,
    secure,
  });
}

export function oidcStateCookie(value: string, secure: boolean): string {
  return buildCookie(OIDC_STATE_COOKIE_NAME, value, {
    path: OIDC_STATE_COOKIE_PATH,
    maxAge: OIDC_STATE_TTL_SECONDS,
    secure,
  });
}

export function clearOidcStateCookie(secure: boolean): string {
  return buildCookie(OIDC_STATE_COOKIE_NAME, '', {
    path: OIDC_STATE_COOKIE_PATH,
    maxAge: 0,
    secure,
  });
}
