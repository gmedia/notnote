import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../src/api.js';
import { createDatabaseClient } from '../src/database-client.js';

type Req = { url: string; method: string | undefined; headers: Headers; body: unknown };

const renamed = {
  id: 'db/1',
  dataSourceId: 'ds-1',
  title: 'Roadmap',
  properties: [{ name: 'Name', type: 'title', position: 0 }],
};

function makeClient(status: number, payload: unknown) {
  const requests: Req[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const headers = new Headers(init?.headers);
    requests.push({ url: String(input), method: init?.method, headers, body });
    return Promise.resolve(new Response(JSON.stringify(payload), { status }));
  };
  const client = createDatabaseClient({ workspaceId: 'ws/1', subject: 'alice', fetchImpl });
  return { client, requests };
}

describe('renameDatabase', () => {
  it('PATCHes only the title to the encoded database path and returns the database', async () => {
    const { client, requests } = makeClient(200, renamed);
    expect(await client.renameDatabase('db/1', 'Roadmap')).toEqual(renamed);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('/v1/workspaces/ws%2F1/databases/db%2F1');
    expect(requests[0]?.method).toBe('PATCH');
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer stub:alice');
    expect(requests[0]?.headers.get('accept')).toBe('application/json');
    expect(requests[0]?.headers.get('content-type')).toBe('application/json');
    expect(requests[0]?.body).toEqual({ title: 'Roadmap' });
  });

  it.each([
    [400, 'invalid_body', 'Invalid title'],
    [404, 'database_not_found', 'Database not found'],
  ])('maps a %i response to ApiClientError with status and code', async (status, code, message) => {
    const { client } = makeClient(status, { error: { code, message } });
    const error: unknown = await client.renameDatabase('db-1', 'Roadmap').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ status, code, message });
  });

  it('reports a network failure as network_error', async () => {
    const client = createDatabaseClient({
      workspaceId: 'ws-1',
      subject: 'alice',
      fetchImpl: () => Promise.reject(new TypeError('offline')),
    });
    const error: unknown = await client.renameDatabase('db-1', 'Roadmap').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ status: 0, code: 'network_error' });
  });

  it.each([
    ['a missing title', { id: 'db-1', dataSourceId: 'ds-1', properties: [] }],
    ['no object', null],
  ])('rejects a 200 body with %s', async (_label, payload) => {
    const { client } = makeClient(200, payload);
    await expect(client.renameDatabase('db-1', 'Roadmap')).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });
});
