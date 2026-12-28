import { describe, expect, it } from 'vitest';
import { ApiClientError, createHttpApiClient, createHttpImportClient } from '../src/index.js';
import type { SyntheticImportResponse } from '../src/index.js';

interface RecordedRequest {
  readonly url: string;
  readonly method: string | undefined;
  readonly authorization: string | null;
  readonly contentType: string | null;
  readonly body: unknown;
}

const sampleResponse: SyntheticImportResponse = {
  pageIds: ['9e777c17-80a7-4b22-adae-a4354792f031'],
  report: {
    pagesTotal: 1,
    pagesImported: 1,
    blocksTotal: 10,
    blocksNative: 8,
    blocksPlaceholder: 2,
    linksTotal: 1,
    linksResolved: 1,
    relationsTotal: 0,
    relationsValid: 0,
    unsupported: ['callout', 'to_do'],
    generatedAt: '2026-12-28T12:00:00.000Z',
  },
  metrics: {
    pageCoverage: 1,
    nativeBlockCoverage: 0.8,
    placeholderRate: 0.2,
    linkResolution: 1,
    relationIntegrity: 1,
  },
  unmigratable: ['page history', 'permissions', 'backlinks', 'notifications'],
};

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function expectApiError(
  promise: Promise<unknown>,
  status: number,
  code: string | null,
  message: string,
): Promise<void> {
  const error: unknown = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ApiClientError);
  if (!(error instanceof ApiClientError)) throw new Error('Expected ApiClientError');
  expect(error.status).toBe(status);
  expect(error.code).toBe(code);
  expect(error.message).toBe(message);
}

describe('createHttpImportClient', () => {
  it('POSTs the exact fixture body with the same auth header as the API client and parses 201', async () => {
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
      if (init?.method === 'GET') return Promise.resolve(jsonResponse([]));
      return Promise.resolve(jsonResponse(sampleResponse, 201));
    };

    await createHttpApiClient({ subject: 'alice', fetchImpl }).listWorkspaces();
    const client = createHttpImportClient({ subject: 'alice', fetchImpl });
    const result = await client.importSample('ws one/2');

    expect(requests).toHaveLength(2);
    expect(requests[1]?.authorization).toBe(requests[0]?.authorization);
    expect(requests[1]?.authorization).toBe('Bearer stub:alice');
    expect(requests[1]?.url).toBe('/v1/workspaces/ws%20one%2F2/imports/synthetic');
    expect(requests[1]?.method).toBe('POST');
    expect(requests[1]?.contentType).toBe('application/json');
    expect(requests[1]?.body).toEqual({ fixtureId: 'phase1-sample' });
    expect(Object.keys((requests[1]?.body ?? {}) as object)).toEqual(['fixtureId']);
    expect(result).toEqual(sampleResponse);
    expect(result.pageIds).toHaveLength(1);
    expect(result.report.pagesTotal).toBe(1);
    expect(result.report.unsupported).toEqual(['callout', 'to_do']);
    expect(result.metrics.nativeBlockCoverage).toBe(0.8);
    expect(Object.keys(result).sort()).toEqual(
      ['metrics', 'pageIds', 'report', 'unmigratable'].sort(),
    );
  });

  it('normalizes trailing baseUrl slashes and preserves non-vacuous metrics from the response', async () => {
    const urls: string[] = [];
    const edgeResponse: SyntheticImportResponse = {
      ...sampleResponse,
      report: { ...sampleResponse.report, blocksTotal: 0, blocksNative: 0, blocksPlaceholder: 0 },
      metrics: { ...sampleResponse.metrics, nativeBlockCoverage: 0, placeholderRate: 0 },
    };
    const fetchImpl: typeof fetch = (input) => {
      urls.push(String(input));
      return Promise.resolve(jsonResponse(edgeResponse, 201));
    };
    const client = createHttpImportClient({
      baseUrl: `https://api.example.test${'/'.repeat(100_000)}`,
      subject: 'bob',
      fetchImpl,
    });
    const result = await client.importSample('ws-1');
    expect(urls).toEqual(['https://api.example.test/v1/workspaces/ws-1/imports/synthetic']);
    expect(result.metrics.nativeBlockCoverage).toBe(0);
    expect(result.metrics.placeholderRate).toBe(0);
    expect(result.metrics.pageCoverage).toBe(1);
  });

  it('throws ApiClientError with status and server code for non-201 responses including non-2xx and 200', async () => {
    const cases = [
      [
        400,
        JSON.stringify({ error: { message: 'bad fixture', code: 'invalid_body' } }),
        'invalid_body',
        'bad fixture',
      ],
      [500, 'internal text failure', null, 'Request failed with status 500'],
      [200, JSON.stringify(sampleResponse), null, 'Request failed with status 200'],
    ] as const;
    for (const [status, body, code, message] of cases) {
      const fetchImpl: typeof fetch = () =>
        Promise.resolve(new Response(body, { status, headers: { 'content-type': 'text/plain' } }));
      const client = createHttpImportClient({ subject: 'alice', fetchImpl });
      await expectApiError(client.importSample('ws-1'), status, code, message);
    }
  });

  it('rejects transport failures with ApiClientError preserving the original cause', async () => {
    const transportFailure = new TypeError('socket closed');
    const fetchImpl: typeof fetch = () => Promise.reject(transportFailure);
    const client = createHttpImportClient({ subject: 'alice', fetchImpl });
    const error: unknown = await client.importSample('ws-1').then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(ApiClientError);
    if (!(error instanceof ApiClientError)) throw new Error('Expected ApiClientError');
    expect(error.status).toBe(0);
    expect(error.code).toBe('network_error');
    expect(error.message).toBe('Could not reach the API');
    expect(error.cause).toBe(transportFailure);
  });

  it('rejects malformed 201 payloads without unsafe casts', async () => {
    const malformed: readonly unknown[] = [
      null,
      [],
      { ...sampleResponse, pageIds: 'not-an-array' },
      { ...sampleResponse, pageIds: [123] },
      { ...sampleResponse, report: { ...sampleResponse.report, pagesTotal: '1' } },
      { ...sampleResponse, report: { ...sampleResponse.report, generatedAt: 123 } },
      { ...sampleResponse, report: { ...sampleResponse.report, unsupported: [false] } },
      { ...sampleResponse, metrics: { ...sampleResponse.metrics, relationIntegrity: null } },
      { ...sampleResponse, metrics: null },
      { ...sampleResponse, unmigratable: 'page history' },
    ];
    for (const payload of malformed) {
      const fetchImpl: typeof fetch = () => Promise.resolve(jsonResponse(payload, 201));
      const client = createHttpImportClient({ subject: 'alice', fetchImpl });
      await expect(client.importSample('ws-1')).rejects.toThrow(
        'Invalid synthetic import response',
      );
    }
  });

  it('validates stub subjects like createHttpApiClient', () => {
    for (const subject of ['', 'a b', 'stub:alice']) {
      expect(() => createHttpImportClient({ subject })).toThrow('Invalid stub subject');
    }
  });
});
