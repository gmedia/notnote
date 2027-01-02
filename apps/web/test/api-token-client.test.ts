import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError, createApiTokenClient } from '../src/index.js';
import type { ApiTokenClient } from '../src/index.js';

interface SentRequest {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Headers;
  readonly body: unknown;
}

function makeClient(answers: readonly Response[], baseUrl?: string) {
  const queue = [...answers];
  const requests: SentRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    requests.push({
      url: String(input),
      method: init?.method,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const next = queue.shift();
    if (next === undefined) throw new Error('Unexpected extra request');
    return next;
  };
  const client = createApiTokenClient({
    subject: 'alice',
    fetchImpl,
    ...(baseUrl === undefined ? {} : { baseUrl }),
  });
  return { client, requests };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const empty = () => new Response(null, { status: 204 });

const unused = {
  id: 't1',
  name: 'Backup',
  prefix: 'ntn_abcdefgh',
  createdAt: '2026-01-01T00:00:00.000Z',
  lastUsedAt: null,
};
const used = { ...unused, id: 't2', lastUsedAt: '2026-01-02T03:04:05.000Z' };
const secret = `ntn_${'a'.repeat(43)}`;

interface Call {
  readonly name: string;
  readonly call: (client: ApiTokenClient) => Promise<unknown>;
  readonly answer: () => Response;
  readonly method: string;
  readonly url: string;
  readonly body?: unknown;
  readonly result: unknown;
}

const CALLS: readonly Call[] = [
  {
    name: 'list',
    call: (client) => client.list(),
    answer: () => json(200, { tokens: [used, unused] }),
    method: 'GET',
    url: '/v1/auth/tokens',
    result: [used, unused],
  },
  {
    name: 'create',
    call: (client) => client.create('Backup'),
    answer: () => json(201, { token: secret, apiToken: unused }),
    method: 'POST',
    url: '/v1/auth/tokens',
    body: { name: 'Backup' },
    result: { token: secret, apiToken: unused },
  },
  {
    name: 'revoke',
    call: (client) => client.revoke('t/1'),
    answer: empty,
    method: 'DELETE',
    url: '/v1/auth/tokens/t%2F1',
    result: undefined,
  },
];

afterEach(() => vi.unstubAllGlobals());

describe('API token client requests', () => {
  it.each(CALLS)('$name sends $method and returns the parsed answer', async (expected) => {
    const { client, requests } = makeClient([expected.answer()]);
    expect(await expected.call(client)).toEqual(expected.result);
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.method).toBe(expected.method);
    expect(request?.url).toBe(expected.url);
    expect(request?.body).toEqual(expected.body);
    expect(request?.headers.get('authorization')).toBe('Bearer stub:alice');
    expect(request?.headers.get('accept')).toBe('application/json');
    expect(request?.headers.get('content-type')).toBe(
      expected.body === undefined ? null : 'application/json',
    );
  });

  it('reads an empty list', async () => {
    expect(await makeClient([json(200, { tokens: [] })]).client.list()).toEqual([]);
  });

  it.each([
    ['https://api.example.test/', 'https://api.example.test/v1/auth/tokens'],
    ['https://api.example.test///', 'https://api.example.test/v1/auth/tokens'],
    ['https://api.example.test/base', 'https://api.example.test/base/v1/auth/tokens'],
  ])('joins the base URL %s without a double slash', async (baseUrl, url) => {
    const { client, requests } = makeClient([json(200, { tokens: [] })], baseUrl);
    await client.list();
    expect(requests[0]?.url).toBe(url);
  });

  it('sends nothing when it is created', () => {
    const globalFetch = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', globalFetch);
    createApiTokenClient({ subject: 'alice' });
    expect(makeClient([]).requests).toHaveLength(0);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it.each(['', 'a b', 'stub:alice'])('refuses the subject %j', (subject) => {
    expect(() => createApiTokenClient({ subject })).toThrow('Invalid stub subject');
  });
});

describe('API token client errors', () => {
  it.each([
    [400, 'invalid_body', 'name must be 1 to 100 characters without control characters'],
    [400, 'invalid_token_id', 'tokenId must be a UUID'],
    [404, 'token_not_found', 'Token not found'],
  ])('maps a %i %s of every call', async (status, code, message) => {
    for (const { call } of CALLS) {
      const { client } = makeClient([json(status, { error: { code, message } })]);
      const error: unknown = await call(client).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(ApiClientError);
      expect(error).toMatchObject({ status, code, message });
    }
  });

  it('maps the refusal that the API sends without a text', async () => {
    const { client } = makeClient([json(403, { error: 'forbidden' })]);
    await expect(client.create('x')).rejects.toMatchObject({ status: 403, code: 'forbidden' });
  });

  it('reports a network failure', async () => {
    for (const { call } of CALLS) {
      await expect(call(makeClient([]).client)).rejects.toMatchObject({
        status: 0,
        code: 'network_error',
      });
    }
  });
});

describe('API token client answers', () => {
  const malformedItems: readonly unknown[] = [
    null,
    [],
    { ...unused, id: 1 },
    { ...unused, name: null },
    { ...unused, prefix: undefined },
    { ...unused, createdAt: 'yesterday' },
    { ...unused, lastUsedAt: undefined },
    { ...unused, lastUsedAt: 5 },
    { ...unused, lastUsedAt: '' },
  ];

  it.each([null, [], {}, { tokens: {} }, ...malformedItems.map((item) => ({ tokens: [item] }))])(
    'refuses the list %j',
    async (body) => {
      await expect(makeClient([json(200, body)]).client.list()).rejects.toThrow(
        'Invalid API tokens response',
      );
    },
  );

  it.each([
    null,
    {},
    unused,
    { token: secret },
    { apiToken: unused },
    { token: '', apiToken: unused },
    { token: 1, apiToken: unused },
    ...malformedItems.map((apiToken) => ({ token: secret, apiToken })),
  ])('refuses the created token %j', async (body) => {
    await expect(makeClient([json(201, body)]).client.create('x')).rejects.toThrow(
      'Invalid API token response',
    );
  });

  it('refuses an answer that is not JSON', async () => {
    const html = () => new Response('<html></html>', { status: 200 });
    await expect(makeClient([html()]).client.list()).rejects.toThrow('Invalid API tokens response');
    await expect(makeClient([html()]).client.create('x')).rejects.toThrow(
      'Invalid API token response',
    );
  });
});
