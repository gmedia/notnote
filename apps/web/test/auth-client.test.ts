import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError, createWebAuthClient } from '../src/index.js';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

function clientFor(response: Response | Error, baseUrl?: string) {
  const fetchImpl = vi.fn<typeof fetch>(() =>
    response instanceof Error ? Promise.reject(response) : Promise.resolve(response),
  );
  const client = createWebAuthClient({
    fetchImpl,
    ...(baseUrl === undefined ? {} : { baseUrl }),
  });
  return { client, fetchImpl };
}

async function expectApiError(
  result: Promise<unknown>,
  expected: { readonly status: number; readonly code: string | null; readonly message: string },
): Promise<void> {
  const error: unknown = await result.catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(ApiClientError);
  expect(error).toMatchObject(expected);
}

const serverError = () => json(500, { error: { code: 'internal_error', message: 'Broken' } });
const SERVER_ERROR = { status: 500, code: 'internal_error', message: 'Broken' };
const oidcConfig = {
  oidc: true,
  stub: false,
  providerName: 'Keycloak',
  loginUrl: '/v1/auth/login',
};

afterEach(() => vi.unstubAllGlobals());

describe('createWebAuthClient', () => {
  it('sends nothing until it is asked', () => {
    const globalFetch = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', globalFetch);
    createWebAuthClient();
    const { fetchImpl } = clientFor(json(200, oidcConfig));
    expect(globalFetch).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('uses the global fetch and the same origin by default', async () => {
    const globalFetch = vi.fn<typeof fetch>(() => Promise.resolve(json(200, oidcConfig)));
    vi.stubGlobal('fetch', globalFetch);
    await createWebAuthClient().getConfig();
    expect(globalFetch.mock.calls[0]?.[0]).toBe('/v1/auth/config');
  });

  it('trims slashes at the end of the base URL', async () => {
    const { client, fetchImpl } = clientFor(json(200, oidcConfig), 'https://api.test//');
    await client.getConfig();
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://api.test/v1/auth/config');
  });

  it('reports an API that cannot be reached', async () => {
    const { client } = clientFor(new TypeError('offline'));
    const expected = { status: 0, code: 'network_error', message: 'Could not reach the API' };
    await expectApiError(client.getConfig(), expected);
    await expectApiError(client.getSession(), expected);
    await expectApiError(client.logout(), expected);
  });
});

describe('getConfig', () => {
  it.each([
    ['with OIDC', oidcConfig],
    ['without OIDC', { oidc: false, stub: true, providerName: null, loginUrl: null }],
  ])('reads a config %s', async (_name, config) => {
    const { client, fetchImpl } = clientFor(json(200, { ...config, later: 'ignored' }));
    await expect(client.getConfig()).resolves.toEqual(config);
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe('GET');
  });

  it.each([
    ['not an object', []],
    ['a missing mode', { stub: true, providerName: null, loginUrl: null }],
    ['a mode of another type', { ...oidcConfig, oidc: 'true' }],
    ['a missing stub flag', { oidc: true, providerName: 'Keycloak', loginUrl: '/' }],
    ['a provider of another type', { ...oidcConfig, providerName: 7 }],
    ['a missing login URL', { oidc: true, stub: false, providerName: 'Keycloak' }],
  ])('refuses %s', async (_name, body) => {
    const { client } = clientFor(json(200, body));
    await expect(client.getConfig()).rejects.toThrow('Invalid auth config response');
  });

  it('refuses an answer that is not JSON', async () => {
    const { client } = clientFor(new Response('<!doctype html>', { status: 200 }));
    await expect(client.getConfig()).rejects.toThrow('Invalid auth config response');
  });

  it('throws the error of the API', async () => {
    await expectApiError(clientFor(serverError()).client.getConfig(), SERVER_ERROR);
  });
});

describe('getSession', () => {
  it.each(['ann@example.test', null])('reads a user with the email %s', async (email) => {
    const user = { id: 'u-1', displayName: 'Ann', email };
    const { client, fetchImpl } = clientFor(json(200, { user }));
    await expect(client.getSession()).resolves.toEqual(user);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('/v1/auth/session');
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe('GET');
  });

  it('has no user after a 401', async () => {
    const { client } = clientFor(json(401, { error: { code: 'invalid_token', message: 'No' } }));
    await expect(client.getSession()).resolves.toBeNull();
  });

  it('throws every other error', async () => {
    await expectApiError(clientFor(serverError()).client.getSession(), SERVER_ERROR);
  });

  it.each([
    ['no user', {}],
    ['a user without an ID', { user: { displayName: 'Ann', email: null } }],
    ['an ID that no API client accepts', { user: { id: '', displayName: 'Ann', email: null } }],
    ['a user without a name', { user: { id: 'u-1', email: null } }],
    ['a user without an email field', { user: { id: 'u-1', displayName: 'Ann' } }],
  ])('refuses %s', async (_name, body) => {
    const { client } = clientFor(json(200, body));
    await expect(client.getSession()).rejects.toThrow('Invalid auth session response');
  });
});

describe('logout', () => {
  it('posts and accepts an empty answer', async () => {
    const { client, fetchImpl } = clientFor(new Response(null, { status: 204 }));
    await expect(client.logout()).resolves.toBeUndefined();
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('/v1/auth/logout');
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe('POST');
  });

  it('throws the error of the API', async () => {
    await expectApiError(clientFor(serverError()).client.logout(), SERVER_ERROR);
  });
});
