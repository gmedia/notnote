import { describe, expect, it } from 'vitest';
import { ApiClientError, createHttpApiClient } from '../src/index.js';
import { createHttpSearchClient } from '../src/search-client.js';
import type { PageDto } from '../src/types.js';

interface RecordedRequest {
  readonly url: string;
  readonly method: string | undefined;
  readonly authorization: string | null;
  readonly contentType: string | null;
  readonly body: unknown;
}

const ws = '11111111-1111-4111-8111-111111111111';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function recordingFetch(respond: (url: string) => Response): {
  fetchImpl: typeof fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    requests.push({
      url,
      method: init?.method,
      authorization: headers.get('authorization'),
      contentType: headers.get('content-type'),
      body: init?.body ?? null,
    });
    return Promise.resolve(respond(url));
  };
  return { fetchImpl, requests };
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (reason: unknown) => reason,
  );
}

describe('createHttpSearchClient', () => {
  it('builds the encoded search URL with GET, no body, and the exact API client Authorization header', async () => {
    const { fetchImpl, requests } = recordingFetch((url) =>
      url.includes('/search?') ? jsonResponse({ pages: [] }) : jsonResponse([]),
    );
    await createHttpApiClient({ subject: 'alice', fetchImpl }).listPages(ws);
    const query = 'road map & 100%';
    const result = await createHttpSearchClient({ subject: 'alice', fetchImpl }).searchPages(
      ws,
      query,
    );

    expect(result).toEqual([]);
    expect(requests).toHaveLength(2);
    const apiReq = requests[0];
    const searchReq = requests[1];
    expect(searchReq?.authorization).toBe(apiReq?.authorization);
    expect(searchReq?.authorization).toBe('Bearer stub:alice');
    expect(searchReq?.method).toBe('GET');
    expect(searchReq?.body).toBeNull();
    expect(searchReq?.contentType).toBeNull();
    const suffix = `/v1/workspaces/${ws}/search?q=${encodeURIComponent(query)}`;
    expect(searchReq?.url.endsWith(suffix)).toBe(true);
    expect(searchReq?.url).toBe(`/v1/workspaces/${ws}/search?q=road%20map%20%26%20100%25`);
    const qStart = (searchReq?.url ?? '').indexOf('?q=');
    expect(qStart).toBeGreaterThan(-1);
    const rawQ = (searchReq?.url ?? '').slice(qStart + 3);
    expect(decodeURIComponent(rawQ)).toBe(query);
  });

  it('normalizes trailing baseUrl slashes and encodes workspaceId and query', async () => {
    const { fetchImpl, requests } = recordingFetch(() => jsonResponse({ pages: [] }));
    const client = createHttpSearchClient({
      baseUrl: `http://127.0.0.1:4000${'/'.repeat(100_000)}`,
      subject: 'bob',
      fetchImpl,
    });
    await client.searchPages('ws one/2', 'a b&c?d=1');
    expect(requests[0]?.url).toBe(
      'http://127.0.0.1:4000/v1/workspaces/ws%20one%2F2/search?q=a%20b%26c%3Fd%3D1',
    );
    expect(requests[0]?.authorization).toBe('Bearer stub:bob');
  });

  it('parses valid PageDto items into clean four-key typed objects', async () => {
    const payload = {
      pages: [
        {
          id: 'p-1',
          title: 'Roadmap',
          parentId: null,
          kind: 'page',
          unexpectedField: 'dropped',
        },
        { id: 'p-2', title: 'Row item', parentId: 'p-1', kind: 'database_row' },
      ],
    };
    const { fetchImpl } = recordingFetch(() => jsonResponse(payload));
    const client = createHttpSearchClient({ subject: 'alice', fetchImpl });
    const pages: readonly PageDto[] = await client.searchPages(ws, 'road');
    expect(pages).toEqual([
      { id: 'p-1', title: 'Roadmap', parentId: null, kind: 'page' },
      { id: 'p-2', title: 'Row item', parentId: 'p-1', kind: 'database_row' },
    ]);
    for (const page of pages) {
      expect(Object.keys(page).sort()).toEqual(['id', 'kind', 'parentId', 'title']);
    }
  });

  it('keeps a snippet of text and ignores any other value', async () => {
    const page = { id: 'p-1', title: 'Alpha', parentId: null, kind: 'page' };
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse({
        pages: [
          { ...page, snippet: '…zebra quokka…' },
          { ...page, id: 'p-2' },
          { ...page, id: 'p-3', snippet: 7 },
          { ...page, id: 'p-4', snippet: null },
        ],
      }),
    );
    const client = createHttpSearchClient({ subject: 'alice', fetchImpl });
    expect(await client.searchPages(ws, 'zebra')).toEqual([
      { ...page, snippet: '…zebra quokka…' },
      { ...page, id: 'p-2' },
      { ...page, id: 'p-3' },
      { ...page, id: 'p-4' },
    ]);
  });

  it('throws ApiClientError with status and code preserved for non-ok responses', async () => {
    const badQuery = recordingFetch(() =>
      jsonResponse({ error: { message: 'bad', code: 'invalid_query' } }, 400),
    );
    const err400 = await captureError(
      createHttpSearchClient({ subject: 'alice', fetchImpl: badQuery.fetchImpl }).searchPages(
        ws,
        '   ',
      ),
    );
    expect(err400).toBeInstanceOf(ApiClientError);
    if (!(err400 instanceof ApiClientError)) throw new Error('Expected ApiClientError');
    expect(err400.status).toBe(400);
    expect(err400.code).toBe('invalid_query');
    expect(err400.message).toBe('bad');

    const notFound = recordingFetch(() =>
      jsonResponse({ error: { message: 'Workspace not found', code: 'workspace_not_found' } }, 404),
    );
    const err404 = await captureError(
      createHttpSearchClient({ subject: 'alice', fetchImpl: notFound.fetchImpl }).searchPages(
        ws,
        'x',
      ),
    );
    expect(err404).toBeInstanceOf(ApiClientError);
    if (!(err404 instanceof ApiClientError)) throw new Error('Expected ApiClientError');
    expect(err404.status).toBe(404);
    expect(err404.code).toBe('workspace_not_found');

    const plainText: typeof fetch = () => Promise.resolve(new Response('boom', { status: 502 }));
    const err502 = await captureError(
      createHttpSearchClient({ subject: 'alice', fetchImpl: plainText }).searchPages(ws, 'x'),
    );
    expect(err502).toBeInstanceOf(ApiClientError);
    if (!(err502 instanceof ApiClientError)) throw new Error('Expected ApiClientError');
    expect(err502.status).toBe(502);
    expect(err502.code).toBeNull();
    expect(err502.message).toBe('Request failed with status 502');
  });

  it('throws on malformed JSON payloads instead of returning untyped data', async () => {
    const malformed: readonly unknown[] = [
      null,
      [],
      {},
      { pages: 'nope' },
      { pages: [null] },
      { pages: [{ id: 1, title: 'x', parentId: null, kind: 'page' }] },
      { pages: [{ id: 'p', title: 42, parentId: null, kind: 'page' }] },
      { pages: [{ id: 'p', title: 't', parentId: 7, kind: 'page' }] },
      { pages: [{ id: 'p', title: 't', kind: 'page' }] },
      { pages: [{ id: 'p', title: 't', parentId: null, kind: 'unknown' }] },
    ];
    for (const payload of malformed) {
      const { fetchImpl } = recordingFetch(() => jsonResponse(payload));
      const client = createHttpSearchClient({ subject: 'alice', fetchImpl });
      await expect(client.searchPages(ws, 'road')).rejects.toThrow('Invalid search response');
    }

    const brokenJson: typeof fetch = () =>
      Promise.resolve(new Response('{not-json', { status: 200 }));
    await expect(
      createHttpSearchClient({ subject: 'alice', fetchImpl: brokenJson }).searchPages(ws, 'road'),
    ).rejects.toThrow('Invalid search response');
  });

  it('maps transport failures to network_error ApiClientError and validates stub subject', async () => {
    const throwingFetch: typeof fetch = () =>
      Promise.reject(new TypeError('ECONNREFUSED 127.0.0.1:1'));
    const client = createHttpSearchClient({ subject: 'alice', fetchImpl: throwingFetch });
    const error = await captureError(client.searchPages(ws, 'road'));
    expect(error).toBeInstanceOf(ApiClientError);
    if (!(error instanceof ApiClientError)) throw new Error('Expected ApiClientError');
    expect(error.status).toBe(0);
    expect(error.code).toBe('network_error');
    expect(error.message).toBe('Could not reach the API');

    for (const subject of ['', 'a b', 'stub:alice']) {
      expect(() => createHttpSearchClient({ subject })).toThrow('Invalid stub subject');
    }
  });
});
