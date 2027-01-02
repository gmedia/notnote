import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError, createPageVersionsClient } from '../src/index.js';
import type { PageVersionsClient } from '../src/index.js';
import { APPEND_TIMEOUT_MS } from '../src/page-content-sync.js';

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
    if (next === undefined) throw new TypeError('Failed to fetch');
    return next;
  };
  const client = createPageVersionsClient({
    workspaceId: 'ws/1',
    pageId: 'p 1',
    subject: 'alice',
    fetchImpl,
    ...(baseUrl === undefined ? {} : { baseUrl }),
  });
  return { client, requests };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

const item = {
  id: 'v1',
  version: '1',
  createdAt: '2026-01-01T00:00:00.000Z',
  createdBy: 'u1',
  byteSize: 42,
};
const PATH = '/v1/workspaces/ws%2F1/pages/p%201/versions';

const CALLS: readonly [string, (client: PageVersionsClient) => Promise<unknown>][] = [
  ['list', (client) => client.list()],
  ['get', (client) => client.get('v1')],
  ['create', (client) => client.create('AAA=')],
];

afterEach(() => vi.useRealTimers());

describe('page versions client requests', () => {
  it('lists the versions and sends a limit only when there is one', async () => {
    const list = { versions: [{ ...item, createdBy: null }], hasMore: true };
    const { client, requests } = makeClient([json(200, list), json(200, list)]);
    expect(requests).toEqual([]);
    expect(await client.list()).toEqual(list);
    await client.list(10);
    expect(requests.map(({ url }) => url)).toEqual([PATH, `${PATH}?limit=10`]);
    const [first] = requests;
    expect(first?.method).toBe('GET');
    expect(first?.body).toBeUndefined();
    expect(first?.headers.get('authorization')).toBe('Bearer stub:alice');
    expect(first?.headers.get('accept')).toBe('application/json');
    expect(first?.headers.get('content-type')).toBeNull();
  });

  it('gets one version with its snapshot', async () => {
    const { client, requests } = makeClient([json(200, { ...item, snapshot: 'AAA=' })]);
    expect(await client.get('v/1')).toEqual({ ...item, snapshot: 'AAA=' });
    expect(requests[0]?.url).toBe(`${PATH}/v%2F1`);
    expect(requests[0]?.method).toBe('GET');
  });

  it('tells a new version from one that existed already', async () => {
    const { client, requests } = makeClient([json(201, item), json(200, item)]);
    expect(await client.create('AAA=')).toEqual({ version: item, created: true });
    expect(await client.create('AAA=')).toEqual({ version: item, created: false });
    expect(requests[0]).toMatchObject({ url: PATH, method: 'POST', body: { snapshot: 'AAA=' } });
    expect(requests[0]?.headers.get('content-type')).toBe('application/json');
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer stub:alice');
  });

  it.each(['https://api.example.test/', 'https://api.example.test///'])(
    'joins the base URL %s without a double slash',
    async (baseUrl) => {
      const { client, requests } = makeClient(
        [json(200, { versions: [], hasMore: false })],
        baseUrl,
      );
      await client.list();
      expect(requests[0]?.url).toBe(`https://api.example.test${PATH}`);
    },
  );

  it('refuses an invalid subject', () => {
    for (const subject of ['', 'a b', 'stub:alice']) {
      expect(() => createPageVersionsClient({ workspaceId: 'ws', pageId: 'p', subject })).toThrow(
        'Invalid stub subject',
      );
    }
  });
});

describe('page versions client errors', () => {
  it.each([
    [400, 'invalid_body', 'snapshot must be valid'],
    [400, 'invalid_query', 'limit must be valid'],
    [400, 'invalid_page_version_id', 'Not a UUID'],
    [404, 'page_not_found', 'Page not found'],
    [404, 'page_version_not_found', 'Version not found'],
    [404, 'workspace_not_found', 'Workspace not found'],
  ])('maps a %i %s of every call', async (status, code, message) => {
    for (const [, call] of CALLS) {
      const { client } = makeClient([json(status, { error: { code, message } })]);
      const error: unknown = await call(client).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(ApiClientError);
      expect(error).toMatchObject({ status, code, message });
    }
  });

  it('maps a refusal without a text and a network failure', async () => {
    await expect(
      makeClient([json(403, { error: 'forbidden' })]).client.create('AAA='),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' });
    await expect(makeClient([]).client.list()).rejects.toMatchObject({
      status: 0,
      code: 'network_error',
    });
  });

  it('gives up and cancels a request that is never answered', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | null | undefined;
    const client = createPageVersionsClient({
      workspaceId: 'ws',
      pageId: 'p',
      subject: 'alice',
      fetchImpl: (_input, init) => {
        signal = init?.signal;
        return new Promise(() => {});
      },
    });
    const refused = expect(client.list()).rejects.toThrow('No answer within 15 seconds');
    await vi.advanceTimersByTimeAsync(APPEND_TIMEOUT_MS);
    await refused;
    expect(signal?.aborted).toBe(true);
  });
});

describe('page versions client answers', () => {
  const brokenItems: readonly unknown[] = [
    null,
    [],
    {},
    { ...item, id: '' },
    { ...item, version: 1 },
    { ...item, version: '0' },
    { ...item, createdAt: 'yesterday' },
    { ...item, createdBy: 5 },
    { ...item, createdBy: undefined },
    { ...item, byteSize: '42' },
    { ...item, byteSize: -1 },
    { ...item, byteSize: 1.5 },
  ];

  it.each(brokenItems)('refuses the version %j', async (broken) => {
    const snapshot = typeof broken === 'object' && broken !== null ? { snapshot: 'AAA=' } : {};
    const { client } = makeClient([
      json(201, broken),
      json(200, { ...Object(broken), ...snapshot }),
      json(200, { versions: [item, broken], hasMore: false }),
    ]);
    await expect(client.create('AAA=')).rejects.toThrow('Invalid page version response');
    await expect(client.get('v1')).rejects.toThrow('Invalid page version response');
    await expect(client.list()).rejects.toThrow('Invalid page versions response');
  });

  it.each([null, [], {}, { versions: {}, hasMore: false }, { versions: [] }])(
    'refuses the list %j',
    async (body) => {
      await expect(makeClient([json(200, body)]).client.list()).rejects.toThrow(
        'Invalid page versions response',
      );
    },
  );

  it('refuses a missing snapshot and an answer that is not JSON', async () => {
    const { client } = makeClient([
      json(200, item),
      json(200, { ...item, snapshot: '' }),
      new Response('<html>', { status: 200 }),
    ]);
    for (let call = 0; call < 3; call += 1) {
      await expect(client.get('v1')).rejects.toThrow('Invalid page version response');
    }
  });
});
