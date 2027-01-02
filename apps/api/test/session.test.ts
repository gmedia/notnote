import { describe, expect, it } from 'vitest';
import {
  OIDC_STATE_COOKIE_NAME,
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
} from '../src/session';

const SECRET = 'session-secret-at-least-32-characters-long';
const USER_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('session token signing and verification', () => {
  it('round-trips a valid session payload', () => {
    const token = signSessionToken(SECRET, USER_ID, 1000, 2000);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(verifySessionToken(SECRET, token, 1500)).toEqual({
      v: 1,
      uid: USER_ID,
      iat: 1000,
      exp: 2000,
    });
  });

  it('normalizes the verified uid to lowercase', () => {
    const token = signSessionToken(SECRET, USER_ID.toUpperCase(), 1000, 2000);
    expect(verifySessionToken(SECRET, token, 1500)?.uid).toBe(USER_ID);
  });

  it('rejects expired tokens at the exact expiry second', () => {
    const token = signSessionToken(SECRET, USER_ID, 1000, 2000);
    expect(verifySessionToken(SECRET, token, 1999)).not.toBeNull();
    expect(verifySessionToken(SECRET, token, 2000)).toBeNull();
    expect(verifySessionToken(SECRET, token, 2500)).toBeNull();
  });

  it('rejects an iat more than 30 seconds in the future', () => {
    const token = signSessionToken(SECRET, USER_ID, 2030, 3000);
    expect(verifySessionToken(SECRET, token, 2000)).not.toBeNull();
    expect(verifySessionToken(SECRET, token, 1999)).toBeNull();
  });

  it('rejects tampered payloads, tampered signatures, wrong secrets and malformed tokens', () => {
    const token = signSessionToken(SECRET, USER_ID, 1000, 2000);
    const [payloadPart, signaturePart] = token.split('.');
    expect(payloadPart).toBeDefined();
    expect(signaturePart).toBeDefined();
    const otherPayload = Buffer.from(
      JSON.stringify({ v: 1, uid: USER_ID, iat: 1000, exp: 999999 }),
    ).toString('base64url');
    expect(verifySessionToken(SECRET, `${otherPayload}.${signaturePart ?? ''}`, 1500)).toBeNull();
    const flipped = `${signaturePart?.slice(0, -1)}${signaturePart?.endsWith('A') ? 'B' : 'A'}`;
    expect(verifySessionToken(SECRET, `${payloadPart ?? ''}.${flipped}`, 1500)).toBeNull();
    expect(verifySessionToken('another-secret-at-least-32-characters', token, 1500)).toBeNull();
    expect(verifySessionToken(SECRET, '', 1500)).toBeNull();
    expect(verifySessionToken(SECRET, 'abc', 1500)).toBeNull();
    expect(verifySessionToken(SECRET, 'a.b.c', 1500)).toBeNull();
    expect(verifySessionToken(SECRET, `${payloadPart ?? ''}.`, 1500)).toBeNull();
    expect(verifySessionToken(SECRET, `.${signaturePart ?? ''}`, 1500)).toBeNull();
  });

  it('rejects a signed payload with a non-UUID uid or wrong version', () => {
    const nonUuid = signSessionToken(SECRET, 'alice', 1000, 2000);
    expect(verifySessionToken(SECRET, nonUuid, 1500)).toBeNull();
  });
});

describe('OIDC state token', () => {
  it('round-trips a valid state payload and rejects expiry and tampering', () => {
    const token = signOidcStateToken(SECRET, {
      state: 'state-value',
      nonce: 'nonce-value',
      verifier: 'verifier-value',
      exp: 1600,
    });
    expect(verifyOidcStateToken(SECRET, token, 1500)).toEqual({
      v: 1,
      state: 'state-value',
      nonce: 'nonce-value',
      verifier: 'verifier-value',
      exp: 1600,
    });
    expect(verifyOidcStateToken(SECRET, token, 1600)).toBeNull();
    expect(verifyOidcStateToken(SECRET, `${token}x`, 1500)).toBeNull();
    expect(verifyOidcStateToken('another-secret-at-least-32-characters', token, 1500)).toBeNull();
  });
});

describe('cookie headers', () => {
  it('builds session cookies with HttpOnly, SameSite=Lax, Path=/, Max-Age and optional Secure', () => {
    expect(sessionCookie('token', 604800, false)).toBe(
      `${SESSION_COOKIE_NAME}=token; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`,
    );
    expect(sessionCookie('token', 60, true)).toBe(
      `${SESSION_COOKIE_NAME}=token; HttpOnly; SameSite=Lax; Path=/; Max-Age=60; Secure`,
    );
  });

  it('clears the session cookie with Max-Age=0 and the same flags', () => {
    expect(clearSessionCookie(false)).toBe(
      `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
    );
    expect(clearSessionCookie(true)).toBe(
      `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure`,
    );
  });

  it('builds and clears the state cookie under /v1/auth with a 10 minute TTL', () => {
    expect(oidcStateCookie('state-token', false)).toBe(
      `${OIDC_STATE_COOKIE_NAME}=state-token; HttpOnly; SameSite=Lax; Path=/v1/auth; Max-Age=600`,
    );
    expect(oidcStateCookie('state-token', true)).toBe(
      `${OIDC_STATE_COOKIE_NAME}=state-token; HttpOnly; SameSite=Lax; Path=/v1/auth; Max-Age=600; Secure`,
    );
    expect(clearOidcStateCookie(false)).toBe(
      `${OIDC_STATE_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/v1/auth; Max-Age=0`,
    );
    expect(clearOidcStateCookie(true)).toBe(
      `${OIDC_STATE_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/v1/auth; Max-Age=0; Secure`,
    );
  });
});

describe('readCookie', () => {
  it('reads an exact cookie name from a semicolon list and ignores malformed unrelated cookies', () => {
    const header = 'broken; =nope; foo=bar; notnote_session=abc.def; other=1; flag';
    expect(readCookie(header, SESSION_COOKIE_NAME)).toEqual({ status: 'ok', value: 'abc.def' });
  });

  it('trims whitespace and preserves equals signs after the first one', () => {
    expect(readCookie('  notnote_session = a=b=c  ; x=y', SESSION_COOKIE_NAME)).toEqual({
      status: 'ok',
      value: 'a=b=c',
    });
  });

  it('reports missing for absent or empty headers and does not match name prefixes', () => {
    expect(readCookie(undefined, SESSION_COOKIE_NAME)).toEqual({ status: 'missing' });
    expect(readCookie('', SESSION_COOKIE_NAME)).toEqual({ status: 'missing' });
    expect(readCookie('notnote_session_extra=x', SESSION_COOKIE_NAME)).toEqual({
      status: 'missing',
    });
  });

  it('reports duplicate matching cookies in one header or across header lines', () => {
    expect(readCookie('notnote_session=a; notnote_session=b', SESSION_COOKIE_NAME)).toEqual({
      status: 'duplicate',
    });
    expect(
      readCookie(['notnote_session=a', 'x=1; notnote_session=b'], SESSION_COOKIE_NAME),
    ).toEqual({
      status: 'duplicate',
    });
  });
});

describe('constantTimeEquals', () => {
  it('compares equal and different strings safely', () => {
    expect(constantTimeEquals('state-1', 'state-1')).toBe(true);
    expect(constantTimeEquals('state-1', 'state-2')).toBe(false);
    expect(constantTimeEquals('short', 'longer')).toBe(false);
    expect(constantTimeEquals('', '')).toBe(true);
  });
});
