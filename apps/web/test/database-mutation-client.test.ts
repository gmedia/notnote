import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../src/api.js';
import { createDatabaseClient } from '../src/database-client.js';
import type { DatabaseRowDto } from '../src/database-client.js';

type Req = { url: string; method: string | undefined; headers: Headers; body: unknown };

function makeFakeFetch(...queue: ReadonlyArray<readonly [number, unknown]>) {
  const requests: Req[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    requests.push({ url: String(input), method: init?.method, headers, body });
    const next = queue.shift();
    if (next === undefined) return Promise.reject(new Error('Unexpected extra fetch call'));
    if (next[0] === 204) return Promise.resolve(new Response(null, { status: 204 }));
    return Promise.resolve(new Response(JSON.stringify(next[1]), { status: next[0] }));
  };
  return { requests, fetchImpl };
}

const makeClient = (fetchImpl: typeof fetch, workspaceId = 'ws-1') =>
  createDatabaseClient({ workspaceId, subject: 'alice', fetchImpl });

async function expectApiError(p: Promise<unknown>, status: number, code: string | null) {
  const err: unknown = await p.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiClientError);
  if (!(err instanceof ApiClientError)) return;
  expect(err.status).toBe(status);
  expect(err.code).toBe(code);
}

describe('database mutation client methods', () => {
  it('updateRow PATCHes the exact encoded row path with bearer, JSON body, and parsed row', async () => {
    const updated: DatabaseRowDto = {
      id: 'row-1',
      pageId: 'page-1',
      values: { Name: 'Alpha', Score: 42 },
    };
    const { requests, fetchImpl } = makeFakeFetch([200, updated]);
    const client = makeClient(fetchImpl, 'ws/1');
    const values = { Score: 42 };
    expect(await client.updateRow('ds/1', 'row/1', values)).toEqual(updated);
    expect(requests).toHaveLength(1);
    const req = requests[0];
    expect(req?.url).toBe('/v1/workspaces/ws%2F1/data-sources/ds%2F1/rows/row%2F1');
    expect(req?.method).toBe('PATCH');
    expect(req?.headers.get('authorization')).toBe('Bearer stub:alice');
    expect(req?.headers.get('content-type')).toBe('application/json');
    expect(req?.headers.get('accept')).toBe('application/json');
    expect(req?.body).toEqual({ values });
  });

  it('getRow GETs one row and refuses an answer that is not a row', async () => {
    const row: DatabaseRowDto = { id: 'row-1', pageId: 'page-1', values: { Name: 'Alpha' } };
    const { requests, fetchImpl } = makeFakeFetch([200, row], [200, { id: 'row-1' }]);
    const client = makeClient(fetchImpl, 'ws/1');
    expect(await client.getRow('ds/1', 'row/1')).toEqual(row);
    expect(requests[0]?.url).toBe('/v1/workspaces/ws%2F1/data-sources/ds%2F1/rows/row%2F1');
    expect(requests[0]?.method).toBe('GET');
    await expectApiError(client.getRow('ds/1', 'row/1'), 200, 'invalid_response');
  });

  it('deleteRow DELETEs the same URL with bearer and resolves on empty 204 without JSON parse', async () => {
    const { requests, fetchImpl } = makeFakeFetch([204, undefined]);
    const client = makeClient(fetchImpl, 'ws/1');
    expect(await client.deleteRow('ds/1', 'row/1')).toBeUndefined();
    expect(requests).toHaveLength(1);
    const req = requests[0];
    expect(req?.url).toBe('/v1/workspaces/ws%2F1/data-sources/ds%2F1/rows/row%2F1');
    expect(req?.method).toBe('DELETE');
    expect(req?.headers.get('authorization')).toBe('Bearer stub:alice');
    expect(req?.headers.get('content-type')).toBeNull();
    expect(req?.body).toBeUndefined();
  });

  it.each([
    [400, 'invalid_body', 'Bad'],
    [409, 'page_has_children', 'Page has child pages'],
    [404, 'row_not_found', 'Row not found'],
  ] as Array<[number, string, string]>)(
    'maps %i %s errors to ApiClientError for updateRow and deleteRow',
    async (status, code, message) => {
      const body = { error: { code, message } };
      const { fetchImpl } = makeFakeFetch([status, body], [status, body]);
      const client = makeClient(fetchImpl);
      await expectApiError(client.updateRow('ds-1', 'row-1', { Score: 42 }), status, code);
      await expectApiError(client.deleteRow('ds-1', 'row-1'), status, code);
    },
  );

  it('maps rejected fetch to network_error for updateRow and deleteRow', async () => {
    const failing: typeof fetch = () => Promise.reject(new TypeError('fetch failed'));
    const client = makeClient(failing);
    await expectApiError(client.updateRow('ds-1', 'row-1', { Score: 42 }), 0, 'network_error');
    await expectApiError(client.deleteRow('ds-1', 'row-1'), 0, 'network_error');
  });

  it('deleteRow accepts 200 with an empty or non-JSON body', async () => {
    for (const body of ['', 'deleted']) {
      const res = new Response(body, { status: 200 });
      const client = makeClient(() => Promise.resolve(res));
      expect(await client.deleteRow('ds-1', 'row-1')).toBeUndefined();
      expect(res.bodyUsed).toBe(true);
    }
  });

  it.each([201, 202, 206])('deleteRow rejects unexpected success status %i', async (status) => {
    const { fetchImpl } = makeFakeFetch([status, { queued: true }]);
    await expectApiError(
      makeClient(fetchImpl).deleteRow('ds-1', 'row-1'),
      status,
      'invalid_response',
    );
  });

  it('deleteRow handles non-JSON error bodies cleanly', async () => {
    const failing: typeof fetch = () => Promise.resolve(new Response('conflict', { status: 409 }));
    const client = makeClient(failing);
    await expectApiError(client.deleteRow('ds-1', 'row-1'), 409, null);
  });
});
