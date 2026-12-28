import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../src/api.js';
import { createBreadcrumbsClient } from '../src/breadcrumbs-client.js';
import type { BreadcrumbItem } from '../src/breadcrumbs-client.js';

interface RecordedRequest {
  readonly url: string;
  readonly method: string | undefined;
  readonly authorization: string | null;
  readonly contentType: string | null;
  readonly body: unknown;
}

const ws = '11111111-1111-4111-8111-111111111111';
const pageId = '22222222-2222-4222-8222-222222222222';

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

describe('createBreadcrumbsClient', () => {
  it('calls the breadcrumbs URL with GET, bearer auth, and no body', async () => {
    const { fetchImpl, requests } = recordingFetch(() => jsonResponse({ ancestors: [] }));
    const client = createBreadcrumbsClient({
      workspaceId: ws,
      subject: 'alice',
      fetchImpl,
    });
    const result = await client.listBreadcrumbs(pageId);

    expect(result).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(`/v1/workspaces/${ws}/pages/${pageId}/breadcrumbs`);
    expect(requests[0]?.method).toBe('GET');
    expect(requests[0]?.authorization).toBe('Bearer stub:alice');
    expect(requests[0]?.contentType).toBeNull();
    expect(requests[0]?.body).toBeNull();
  });

  it('normalizes trailing baseUrl slashes and encodes workspace and page ids', async () => {
    const { fetchImpl, requests } = recordingFetch(() => jsonResponse({ ancestors: [] }));
    const client = createBreadcrumbsClient({
      workspaceId: 'ws one/2',
      subject: 'bob',
      baseUrl: `http://127.0.0.1:4000${'/'.repeat(100_000)}`,
      fetchImpl,
    });
    await client.listBreadcrumbs('page a/b?c=1');
    expect(requests[0]?.url).toBe(
      'http://127.0.0.1:4000/v1/workspaces/ws%20one%2F2/pages/page%20a%2Fb%3Fc%3D1/breadcrumbs',
    );
    expect(requests[0]?.authorization).toBe('Bearer stub:bob');
  });

  it('preserves server order and parses clean four-key BreadcrumbItem objects', async () => {
    const payload = {
      ancestors: [
        {
          id: 'root-1',
          title: 'Root',
          parentId: null,
          kind: 'page',
          unexpectedField: 'dropped',
        },
        { id: 'parent-1', title: 'Parent', parentId: 'root-1', kind: 'database_row' },
      ],
    };
    const { fetchImpl } = recordingFetch(() => jsonResponse(payload));
    const client = createBreadcrumbsClient({ workspaceId: ws, subject: 'alice', fetchImpl });
    const items: readonly BreadcrumbItem[] = await client.listBreadcrumbs(pageId);
    expect(items).toEqual([
      { id: 'root-1', title: 'Root', parentId: null, kind: 'page' },
      { id: 'parent-1', title: 'Parent', parentId: 'root-1', kind: 'database_row' },
    ]);
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual(['id', 'kind', 'parentId', 'title']);
    }
  });

  it('returns an empty list for a root page response', async () => {
    const { fetchImpl } = recordingFetch(() => jsonResponse({ ancestors: [] }));
    const client = createBreadcrumbsClient({ workspaceId: ws, subject: 'alice', fetchImpl });
    await expect(client.listBreadcrumbs(pageId)).resolves.toEqual([]);
  });

  it('throws ApiClientError with status and code for non-ok responses', async () => {
    const notFound = recordingFetch(() =>
      jsonResponse({ error: { code: 'page_not_found', message: 'Page not found' } }, 404),
    );
    const err404 = await captureError(
      createBreadcrumbsClient({
        workspaceId: ws,
        subject: 'alice',
        fetchImpl: notFound.fetchImpl,
      }).listBreadcrumbs(pageId),
    );
    expect(err404).toBeInstanceOf(ApiClientError);
    if (!(err404 instanceof ApiClientError)) throw new Error('Expected ApiClientError');
    expect(err404.status).toBe(404);
    expect(err404.code).toBe('page_not_found');
    expect(err404.message).toBe('Page not found');

    const plainText: typeof fetch = () => Promise.resolve(new Response('boom', { status: 502 }));
    const err502 = await captureError(
      createBreadcrumbsClient({
        workspaceId: ws,
        subject: 'alice',
        fetchImpl: plainText,
      }).listBreadcrumbs(pageId),
    );
    expect(err502).toBeInstanceOf(ApiClientError);
    if (!(err502 instanceof ApiClientError)) throw new Error('Expected ApiClientError');
    expect(err502.status).toBe(502);
    expect(err502.code).toBeNull();
    expect(err502.message).toBe('Request failed with status 502');
  });

  it('throws on malformed 200 payloads instead of returning an empty list', async () => {
    const malformed: readonly unknown[] = [
      null,
      [],
      {},
      { items: [] },
      { ancestors: 'nope' },
      { ancestors: [null] },
      { ancestors: [{ id: 1, title: 'x', parentId: null, kind: 'page' }] },
      { ancestors: [{ id: 'p', title: 42, parentId: null, kind: 'page' }] },
      { ancestors: [{ id: 'p', title: 't', parentId: 7, kind: 'page' }] },
      { ancestors: [{ id: 'p', title: 't', parentId: null, kind: 'unknown' }] },
      { ancestors: [{ id: 'p', title: 't', kind: 'page' }] },
    ];
    for (const payload of malformed) {
      const { fetchImpl } = recordingFetch(() => jsonResponse(payload));
      const client = createBreadcrumbsClient({ workspaceId: ws, subject: 'alice', fetchImpl });
      await expect(client.listBreadcrumbs(pageId)).rejects.toThrow('Invalid breadcrumbs response');
    }

    const brokenJson: typeof fetch = () =>
      Promise.resolve(new Response('{not-json', { status: 200 }));
    await expect(
      createBreadcrumbsClient({
        workspaceId: ws,
        subject: 'alice',
        fetchImpl: brokenJson,
      }).listBreadcrumbs(pageId),
    ).rejects.toThrow('Invalid breadcrumbs response');
  });

  it('reports a connection lost while reading the body instead of a malformed response', async () => {
    const interrupted =
      (status: number): typeof fetch =>
      () =>
        Promise.resolve(
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError('terminated'));
              },
            }),
            { status },
          ),
        );
    const listWith = (status: number): Promise<unknown> =>
      captureError(
        createBreadcrumbsClient({
          workspaceId: ws,
          subject: 'alice',
          fetchImpl: interrupted(status),
        }).listBreadcrumbs(pageId),
      );

    const lost = await listWith(200);
    expect(lost).toBeInstanceOf(ApiClientError);
    if (!(lost instanceof ApiClientError)) throw new Error('Expected ApiClientError');
    expect(lost.status).toBe(0);
    expect(lost.code).toBe('network_error');
    expect(lost.message).toBe('Lost the connection to the API');

    const unreadable = await listWith(503);
    expect(unreadable).toBeInstanceOf(ApiClientError);
    if (!(unreadable instanceof ApiClientError)) throw new Error('Expected ApiClientError');
    expect(unreadable.status).toBe(503);
    expect(unreadable.code).toBeNull();
    expect(unreadable.message).toBe(
      'Request failed with status 503 and the error details could not be read',
    );
  });

  it('maps transport failures to network_error and validates stub subject', async () => {
    const throwingFetch: typeof fetch = () =>
      Promise.reject(new TypeError('ECONNREFUSED 127.0.0.1:1'));
    const client = createBreadcrumbsClient({
      workspaceId: ws,
      subject: 'alice',
      fetchImpl: throwingFetch,
    });
    const error = await captureError(client.listBreadcrumbs(pageId));
    expect(error).toBeInstanceOf(ApiClientError);
    if (!(error instanceof ApiClientError)) throw new Error('Expected ApiClientError');
    expect(error.status).toBe(0);
    expect(error.code).toBe('network_error');
    expect(error.message).toBe('Could not reach the API');

    for (const subject of ['', 'a b', 'stub:alice']) {
      expect(() => createBreadcrumbsClient({ workspaceId: ws, subject })).toThrow(
        'Invalid stub subject',
      );
    }
  });
});
