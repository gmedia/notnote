import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../src/api.js';
import { createDatabaseClient, renderCellValue } from '../src/database-client.js';

type Req = { url: string; method: string | undefined; headers: Headers; body: unknown };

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

const input = { name: 'Priority', type: 'select' } as const;

describe('addProperty', () => {
  it('POSTs the column to the encoded properties path and returns the created column', async () => {
    const created = { name: 'Priority', type: 'select', position: 3 };
    const { client, requests } = makeClient(201, created);
    expect(await client.addProperty('ds/1', input)).toEqual(created);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('/v1/workspaces/ws%2F1/data-sources/ds%2F1/properties');
    expect(requests[0]?.method).toBe('POST');
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer stub:alice');
    expect(requests[0]?.headers.get('accept')).toBe('application/json');
    expect(requests[0]?.headers.get('content-type')).toBe('application/json');
    expect(requests[0]?.body).toEqual(input);
  });

  it('surfaces a name conflict as ApiClientError with status and code', async () => {
    const { client } = makeClient(409, {
      error: { code: 'property_name_conflict', message: 'Exists' },
    });
    const error: unknown = await client.addProperty('ds-1', input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ status: 409, code: 'property_name_conflict', message: 'Exists' });
  });

  it('keeps the issues of an invalid formula with their positions', async () => {
    const { client } = makeClient(400, {
      error: {
        code: 'invalid_body',
        message: 'The formula of Total is not valid at position 4: There is no column "Prise".',
        issues: [{ position: 4, message: 'There is no column "Prise".' }],
      },
    });
    const error: unknown = await client
      .addProperty('ds-1', {
        name: 'Total',
        type: 'formula',
        config: { expression: '1 + prop("Prise")' },
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({
      status: 400,
      code: 'invalid_body',
      issues: [{ position: 4, message: 'There is no column "Prise".' }],
    });
  });

  it('reports a network failure as network_error', async () => {
    const client = createDatabaseClient({
      workspaceId: 'ws-1',
      subject: 'alice',
      fetchImpl: () => Promise.reject(new TypeError('offline')),
    });
    await expect(client.addProperty('ds-1', input)).rejects.toMatchObject({
      status: 0,
      code: 'network_error',
    });
  });

  it.each([
    ['missing position', { name: 'Priority', type: 'select' }],
    ['text position', { name: 'Priority', type: 'select', position: '3' }],
    ['fractional position', { name: 'Priority', type: 'select', position: 1.5 }],
    ['missing name', { type: 'select', position: 3 }],
    ['unknown type', { name: 'Priority', type: 'mystery', position: 3 }],
    ['not an object', null],
  ])('throws on a 201 body with %s', async (_label, payload) => {
    const { client } = makeClient(201, payload);
    await expect(client.addProperty('ds-1', input)).rejects.toThrow(
      'The API returned an invalid column',
    );
  });
});

describe('renderCellValue for multi_select', () => {
  it('joins string lists and hides other arrays', () => {
    expect(renderCellValue(['red', 'blue'])).toBe('red, blue');
    expect(renderCellValue([])).toBe('');
    expect(renderCellValue([1, 'a'])).toBe('');
  });
});
