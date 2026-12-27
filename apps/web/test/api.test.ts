import { describe, expect, it } from 'vitest';
import { ApiClientError, createHttpApiClient, isValidStubSubject } from '../src/index';
import type { PageDto, WorkspaceDto } from '../src/index';

interface RecordedRequest {
  readonly url: string;
  readonly method: string | undefined;
  readonly authorization: string | null;
  readonly contentType: string | null;
  readonly body: unknown;
}

const workspace: WorkspaceDto = {
  id: 'ws-1',
  name: 'Alpha',
  slug: 'alpha',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const page: PageDto = {
  id: 'page-1',
  title: 'Root',
  parentId: null,
  kind: 'page',
};

function recordingFetch(
  payload: unknown,
  status = 200,
): { fetchImpl: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    requests.push({
      url: String(input),
      method: init?.method,
      authorization: headers.get('authorization'),
      contentType: headers.get('content-type'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return Promise.resolve(
      new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  };
  return { fetchImpl, requests };
}

describe('createHttpApiClient', () => {
  it('uses relative /v1 URLs and Bearer stub header by default', async () => {
    const { fetchImpl, requests } = recordingFetch([workspace]);
    const client = createHttpApiClient({ subject: 'alice', fetchImpl });
    const result = await client.listWorkspaces();
    expect(result).toEqual([workspace]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('/v1/workspaces');
    expect(requests[0]?.method).toBe('GET');
    expect(requests[0]?.authorization).toBe('Bearer stub:alice');
  });

  it('strips long runs of trailing baseUrl slashes without regex backtracking', async () => {
    const { fetchImpl, requests } = recordingFetch([workspace]);
    const client = createHttpApiClient({
      baseUrl: `http://127.0.0.1:4000${'/'.repeat(100_000)}`,
      subject: 'alice',
      fetchImpl,
    });
    await client.listWorkspaces();
    expect(requests[0]?.url).toBe('http://127.0.0.1:4000/v1/workspaces');
  });

  it('strips trailing baseUrl slashes and calls every endpoint with exact methods and bodies', async () => {
    const { fetchImpl, requests } = recordingFetch(page, 200);
    const client = createHttpApiClient({
      baseUrl: 'http://127.0.0.1:4000/',
      subject: 'alice',
      fetchImpl,
    });
    await client.listPages('ws one');
    await client.createPage('ws-1', { title: 'New', parentId: null });
    await client.renamePage('page-1', 'Renamed');
    await client.movePage('page-1', 'parent-uuid');
    await client.movePage('page-1', null);
    await client.createWorkspace({ name: 'W', slug: 'w' });

    expect(requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:4000/v1/workspaces/ws%20one/pages',
      'http://127.0.0.1:4000/v1/workspaces/ws-1/pages',
      'http://127.0.0.1:4000/v1/pages/page-1',
      'http://127.0.0.1:4000/v1/pages/page-1',
      'http://127.0.0.1:4000/v1/pages/page-1',
      'http://127.0.0.1:4000/v1/workspaces',
    ]);
    expect(requests[1]?.method).toBe('POST');
    expect(requests[1]?.body).toEqual({ title: 'New', parentId: null });
    expect(requests[2]?.method).toBe('PATCH');
    expect(Object.keys(requests[2]?.body as object).sort()).toEqual(['title']);
    expect(requests[3]?.method).toBe('PATCH');
    expect(Object.keys(requests[3]?.body as object).sort()).toEqual(['parentId']);
    expect(requests[3]?.body).toEqual({ parentId: 'parent-uuid' });
    expect(requests[4]?.body).toEqual({ parentId: null });
    expect(requests[5]?.body).toEqual({ name: 'W', slug: 'w' });
    for (const request of requests.slice(1)) {
      expect(request.contentType).toContain('application/json');
      expect(request.authorization).toBe('Bearer stub:alice');
    }
  });

  it('surfaces API error envelope code and message without leaking the token', async () => {
    const { fetchImpl } = recordingFetch(
      { error: { code: 'page_cycle', message: 'Cannot move page into its own subtree' } },
      409,
    );
    const client = createHttpApiClient({ subject: 'alice', fetchImpl });
    const failure = await client.movePage('p1', 'p1').then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ApiClientError);
    expect((failure as ApiClientError).status).toBe(409);
    expect((failure as ApiClientError).code).toBe('page_cycle');
    expect((failure as ApiClientError).message).toBe('Cannot move page into its own subtree');
    expect((failure as ApiClientError).message).not.toContain('Bearer');
    expect((failure as ApiClientError).message).not.toContain('stub:alice');
  });

  it('handles non-JSON error responses and transport failures', async () => {
    const badGatewayFetch: typeof fetch = () =>
      Promise.resolve(new Response('bad gateway', { status: 502 }));
    const client502 = createHttpApiClient({ subject: 'alice', fetchImpl: badGatewayFetch });
    const err502 = await client502.listWorkspaces().then(
      () => null,
      (error: unknown) => error,
    );
    expect(err502).toBeInstanceOf(ApiClientError);
    expect((err502 as ApiClientError).message).toBe('Request failed with status 502');
    expect((err502 as ApiClientError).code).toBeNull();

    const throwingFetch: typeof fetch = () =>
      Promise.reject(new TypeError('ECONNREFUSED 127.0.0.1:1'));
    const clientNet = createHttpApiClient({ subject: 'alice', fetchImpl: throwingFetch });
    const errNet = await clientNet.listWorkspaces().then(
      () => null,
      (error: unknown) => error,
    );
    expect(errNet).toBeInstanceOf(ApiClientError);
    expect((errNet as ApiClientError).message).toBe('Could not reach the API');
    expect((errNet as ApiClientError).status).toBe(0);
    expect((errNet as ApiClientError).code).toBe('network_error');
  });

  it('validates stub subjects before constructing headers', () => {
    expect(isValidStubSubject('alice')).toBe(true);
    expect(isValidStubSubject('9e777c17-80a7-8b22-adae-a4354792f031')).toBe(true);
    expect(isValidStubSubject('')).toBe(false);
    expect(isValidStubSubject('a b')).toBe(false);
    expect(isValidStubSubject('a\nb')).toBe(false);
    expect(isValidStubSubject('stub:alice')).toBe(false);
    expect(() => createHttpApiClient({ subject: 'stub:alice' })).toThrow(Error);
    expect(() => createHttpApiClient({ subject: '' })).toThrow(Error);
  });
});
