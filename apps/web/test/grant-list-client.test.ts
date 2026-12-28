import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../src/api.js';
import {
  createGrantClient,
  grantsVisibleForScope,
  parsePageGrantItems,
} from '../src/grant-client.js';
import type { PageGrantItem } from '../src/grant-client.js';
import { PageSharingPanel } from '../src/components/page-sharing-panel.js';

type Req = { url: string; method: string | undefined; headers: Headers; body: string | undefined };
type Step = { readonly status: number; readonly body: unknown; readonly rawText?: string };

function makeFakeFetch(steps: ReadonlyArray<Step | Response>) {
  const queue: Array<Step | Response> = [...steps];
  const requests: Req[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    requests.push({
      url: String(input),
      method: init?.method,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    const next = queue.shift();
    if (next === undefined) return Promise.reject(new Error('Unexpected extra fetch call'));
    if (next instanceof Response) return Promise.resolve(next);
    if (next.status === 204) {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    const bodyText = next.rawText !== undefined ? next.rawText : JSON.stringify(next.body);
    return Promise.resolve(new Response(bodyText, { status: next.status }));
  };
  return { requests, fetchImpl };
}

function makeClient(fetchImpl: typeof fetch, workspaceId = 'ws-1', baseUrl?: string) {
  return createGrantClient({
    baseUrl,
    subject: 'alice',
    workspaceId,
    fetchImpl,
  });
}

function requireRequest(requests: readonly Req[], index: number): Req {
  const req = requests[index];
  if (req === undefined) throw new Error(`Expected request at index ${index}`);
  return req;
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('Expected promise to reject');
    },
    (error: unknown) => error,
  );
}

describe('grant-client listPageGrants', () => {
  const wsId = '11111111-1111-4111-8111-111111111111';
  const pageId = '22222222-2222-4222-8222-222222222222';
  const userId = '33333333-3333-4333-8333-333333333333';

  it('sends GET to the grants collection with bearer and accept headers and parses exact fields', async () => {
    const fake = makeFakeFetch([
      { status: 200, body: { grants: [{ pageId, userId, level: 'read' }] } },
    ]);
    const client = createGrantClient({
      baseUrl: 'http://api.local/',
      subject: 'alice',
      workspaceId: wsId,
      fetchImpl: fake.fetchImpl,
    });
    const result: readonly PageGrantItem[] = await client.listPageGrants(pageId);
    expect(result).toEqual([{ pageId, userId, level: 'read' }]);
    expect(Object.keys(result[0] ?? {})).toEqual(['pageId', 'userId', 'level']);
    expect(fake.requests).toHaveLength(1);
    const req = requireRequest(fake.requests, 0);
    expect(req.url.endsWith(`/v1/workspaces/${wsId}/pages/${pageId}/grants`)).toBe(true);
    expect(req.url).toBe(`http://api.local/v1/workspaces/${wsId}/pages/${pageId}/grants`);
    expect(req.method).toBe('GET');
    expect(req.headers.get('authorization')).toBe('Bearer stub:alice');
    expect(req.headers.get('accept')).toBe('application/json');
    expect(req.body).toBeUndefined();
  });

  it('encodes workspace and page path segments with encodeURIComponent', async () => {
    const fake = makeFakeFetch([{ status: 200, body: { grants: [] } }]);
    const client = makeClient(fake.fetchImpl, 'ws/1 a');
    const result = await client.listPageGrants('p?2');
    expect(result).toEqual([]);
    expect(requireRequest(fake.requests, 0).url).toBe(
      '/v1/workspaces/ws%2F1%20a/pages/p%3F2/grants',
    );
  });

  it('returns an empty array when server reports no explicit grants', async () => {
    const fake = makeFakeFetch([{ status: 200, body: { grants: [] } }]);
    await expect(makeClient(fake.fetchImpl).listPageGrants(pageId)).resolves.toEqual([]);
  });

  it('throws ApiClientError with status and code on 403 forbidden envelope', async () => {
    const fake = makeFakeFetch([
      { status: 403, body: { error: { code: 'forbidden', message: 'Forbidden' } } },
    ]);
    const err = await captureError(makeClient(fake.fetchImpl).listPageGrants(pageId));
    expect(err).toBeInstanceOf(ApiClientError);
    if (!(err instanceof ApiClientError)) return;
    expect(err.status).toBe(403);
    expect(err.code).toBe('forbidden');
    expect(err.message).toBe('Forbidden');
  });

  it('throws ApiClientError on 403 string body and network rejection', async () => {
    const fake = makeFakeFetch([{ status: 403, body: { error: 'forbidden' } }]);
    const err = await captureError(makeClient(fake.fetchImpl).listPageGrants(pageId));
    expect(err).toBeInstanceOf(ApiClientError);
    if (!(err instanceof ApiClientError)) return;
    expect(err.status).toBe(403);

    const net: typeof fetch = () => Promise.reject(new TypeError('socket closed'));
    const netErr = await captureError(makeClient(net).listPageGrants(pageId));
    expect(netErr).toBeInstanceOf(ApiClientError);
    if (!(netErr instanceof ApiClientError)) return;
    expect(netErr.status).toBe(0);
    expect(netErr.code).toBe('network_error');
  });

  it('throws Error on malformed payload shapes instead of returning fallback arrays', async () => {
    const badPayloads: unknown[] = [
      { grants: 'nope' },
      { grants: null },
      {},
      null,
      [],
      { grants: [null] },
      { grants: [{ pageId: 42, userId, level: 'read' }] },
      { grants: [{ pageId, userId: undefined, level: 'read' }] },
      { grants: [{ pageId, userId, level: 'admin' }] },
    ];
    for (const body of badPayloads) {
      const fake = makeFakeFetch([{ status: 200, body }]);
      const err = await captureError(makeClient(fake.fetchImpl).listPageGrants(pageId));
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(ApiClientError);
    }
    const badJson = makeFakeFetch([{ status: 200, body: null, rawText: '{broken' }]);
    await expect(makeClient(badJson.fetchImpl).listPageGrants(pageId)).rejects.toBeInstanceOf(
      SyntaxError,
    );
  });
});

describe('grant-client deletePageGrant', () => {
  const wsId = 'ws-2';
  const pageId = 'pg-2';
  const targetUserId = '44444444-4444-4444-8444-444444444444';
  it('sends DELETE with bearer header and resolves undefined on empty 204 response', async () => {
    const fake = makeFakeFetch([new Response(null, { status: 204 }), { status: 204, body: null }]);
    const client = createGrantClient({
      baseUrl: 'http://api.local',
      subject: 'manager-subj',
      workspaceId: wsId,
      fetchImpl: fake.fetchImpl,
    });
    const out = await client.deletePageGrant(pageId, targetUserId);
    expect(out).toBeUndefined();
    expect(fake.requests).toHaveLength(1);
    const req = requireRequest(fake.requests, 0);
    expect(req.url.endsWith(`/grants/${targetUserId}`)).toBe(true);
    expect(req.url).toBe(
      `http://api.local/v1/workspaces/${wsId}/pages/${pageId}/grants/${targetUserId}`,
    );
    expect(req.method).toBe('DELETE');
    expect(req.headers.get('authorization')).toBe('Bearer stub:manager-subj');
    expect(req.headers.get('accept')).toBe('application/json');
    expect(req.body).toBeUndefined();

    await client.deletePageGrant(pageId, targetUserId);
    expect(requireRequest(fake.requests, 1).method).toBe('DELETE');
  });

  it('resolves undefined through standard makeFakeFetch 204 path and encodes ids', async () => {
    const fake = makeFakeFetch([new Response(null, { status: 204 })]);
    await makeClient(fake.fetchImpl, 'ws/9').deletePageGrant('p 1', 'u/1');
    expect(requireRequest(fake.requests, 0).url).toBe(
      '/v1/workspaces/ws%2F9/pages/p%201/grants/u%2F1',
    );
  });

  it('throws ApiClientError on non-2xx 403 and preserves non-JSON error fallback', async () => {
    const fake = makeFakeFetch([
      { status: 403, body: { error: { code: 'forbidden', message: 'Forbidden' } } },
    ]);
    const err = await captureError(
      makeClient(fake.fetchImpl).deletePageGrant(pageId, targetUserId),
    );
    expect(err).toBeInstanceOf(ApiClientError);
    if (!(err instanceof ApiClientError)) return;
    expect(err.status).toBe(403);
    expect(err.code).toBe('forbidden');
    expect(err.message).toBe('Forbidden');
    expect(requireRequest(fake.requests, 0).method).toBe('DELETE');

    const rawFake = makeFakeFetch([new Response('nope', { status: 403 })]);
    const rawErr = await captureError(
      makeClient(rawFake.fetchImpl).deletePageGrant(pageId, targetUserId),
    );
    expect(rawErr).toBeInstanceOf(ApiClientError);
    if (!(rawErr instanceof ApiClientError)) return;
    expect(rawErr.status).toBe(403);
    expect(rawErr.message).toBe('Request failed with status 403');
  });
});

describe('pure grant validation and scope visibility helpers', () => {
  const sample: PageGrantItem = { pageId: 'p1', userId: 'u1', level: 'edit' };

  it('parsePageGrantItems accepts all five valid levels and rejects invalid level admin', () => {
    for (const level of ['none', 'read', 'comment', 'edit', 'manage'] as const) {
      expect(parsePageGrantItems({ grants: [{ pageId: 'p1', userId: 'u1', level }] })).toEqual([
        { pageId: 'p1', userId: 'u1', level },
      ]);
    }
    expect(() =>
      parsePageGrantItems({ grants: [{ pageId: 'p1', userId: 'u1', level: 'admin' }] }),
    ).toThrow(Error);
    expect(() => parsePageGrantItems({ grants: 'bad' })).toThrow(Error);
  });

  it('grantsVisibleForScope returns items only when stored key equals current scope', () => {
    const state = { key: 'ws:p:alice', items: [sample] };
    expect(grantsVisibleForScope(state, 'ws:p:alice')).toEqual([sample]);
    expect(grantsVisibleForScope(state, 'ws:p:bob')).toEqual([]);
    expect(grantsVisibleForScope(state, 'ws2:p:alice')).toEqual([]);
    expect(grantsVisibleForScope(null, 'ws:p:alice')).toEqual([]);
  });
});

describe('PageSharingPanel Current grants initial markup', () => {
  it('renders loading status, empty ul, existing form intact, and calls createClient zero times on SSR', () => {
    let factoryCalls = 0;
    const createClient = (opts: { workspaceId: string; subject: string }) => {
      factoryCalls += 1;
      return createGrantClient(opts);
    };
    const html = renderToStaticMarkup(
      h(PageSharingPanel, { workspaceId: 'ws-1', pageId: 'p-1', subject: 'alice', createClient }),
    );
    expect(factoryCalls).toBe(0);
    expect(html).toContain('aria-label="Set page grant"');
    expect(html).toContain('aria-label="Grant user ID"');
    expect(html).toContain('aria-label="Grant level"');
    expect(html).toContain('data-testid="grant-status"');
    expect(html).toContain(
      '<div data-testid="page-grants-status" role="status" data-state="loading">',
    );
    expect(html).toContain('<ul aria-label="Page grants" data-testid="page-grants-list">');
    expect(html).not.toContain('data-testid="page-grant-row"');
    expect(html).not.toContain('data-testid="page-grants-empty"');
    expect(html).not.toContain('data-testid="grant-list-error"');
  });
});
