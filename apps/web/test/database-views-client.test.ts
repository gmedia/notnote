import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../src/api.js';
import { createDatabaseClient } from '../src/database-client.js';

type Req = { url: string; method: string | undefined; headers: Headers; body: unknown };

const config = {
  filters: [{ prop: 'Score', op: 'gt', value: '2' }],
  sorts: [{ prop: 'Name', order: 'desc' as const }],
};
const view = { id: 'v/1', dataSourceId: 'ds/1', name: 'Top', config, position: 0 };
const viewsUrl = '/v1/workspaces/ws%2F1/data-sources/ds%2F1/views';

function makeClient(status: number, payload?: unknown) {
  const requests: Req[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const headers = new Headers(init?.headers);
    requests.push({ url: String(input), method: init?.method, headers, body });
    const text = payload === undefined ? null : JSON.stringify(payload);
    return Promise.resolve(new Response(text, { status }));
  };
  const client = createDatabaseClient({ workspaceId: 'ws/1', subject: 'alice', fetchImpl });
  return { client, requests };
}

const invalidViews: ReadonlyArray<readonly [string, unknown]> = [
  ['no object', null],
  ['a missing id', { ...view, id: undefined }],
  ['a missing data source', { ...view, dataSourceId: undefined }],
  ['a numeric name', { ...view, name: 1 }],
  ['a fractional position', { ...view, position: 0.5 }],
  ['no config', { ...view, config: null }],
  ['no filters', { ...view, config: { sorts: [] } }],
  ['no sorts', { ...view, config: { filters: [] } }],
  ['a filter that is no object', { ...view, config: { filters: ['Name'], sorts: [] } }],
  ['a filter without op', { ...view, config: { filters: [{ prop: 'Name' }], sorts: [] } }],
  [
    'a numeric filter value',
    { ...view, config: { filters: [{ prop: 'Score', op: 'gt', value: 2 }], sorts: [] } },
  ],
  [
    'an unknown sort order',
    { ...view, config: { filters: [], sorts: [{ prop: 'Name', order: 'up' }] } },
  ],
];

describe('listViews', () => {
  it('GETs the encoded views path and returns the views', async () => {
    const withoutValue = {
      ...view,
      id: 'v2',
      config: { filters: [{ prop: 'Name', op: 'is_empty' }], sorts: [] },
    };
    const { client, requests } = makeClient(200, { views: [view, withoutValue] });
    expect(await client.listViews('ds/1')).toEqual([view, withoutValue]);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ url: viewsUrl, method: 'GET', body: undefined });
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer stub:alice');
  });

  it.each([
    ['no object', null],
    ['no views', {}],
    ['views that are no array', { views: view }],
  ])('rejects a body with %s', async (_label, payload) => {
    const { client } = makeClient(200, payload);
    const error: unknown = await client.listViews('ds-1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ code: 'invalid_response' });
  });

  it.each(invalidViews)('rejects a list with a view that has %s', async (_label, invalid) => {
    const { client } = makeClient(200, { views: [view, invalid] });
    await expect(client.listViews('ds-1')).rejects.toMatchObject({ code: 'invalid_response' });
  });
});

describe('createView', () => {
  it('POSTs the name and config and returns the view', async () => {
    const { client, requests } = makeClient(201, view);
    expect(await client.createView('ds/1', { name: 'Top', config })).toEqual(view);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: viewsUrl,
      method: 'POST',
      body: { name: 'Top', config },
    });
    expect(requests[0]?.headers.get('content-type')).toBe('application/json');
  });

  it('maps a name conflict to ApiClientError with status, code and message', async () => {
    const failure = { code: 'view_name_conflict', message: 'View name already exists' };
    const { client } = makeClient(409, { error: failure });
    const error: unknown = await client
      .createView('ds-1', { name: 'Top', config })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ status: 409, ...failure });
  });

  it.each(invalidViews)('rejects a created view with %s', async (_label, invalid) => {
    const { client } = makeClient(201, invalid);
    const error: unknown = await client
      .createView('ds-1', { name: 'Top', config })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ code: 'invalid_response' });
  });
});

describe('updateView', () => {
  it.each([
    ['only the name', { name: 'Best' }],
    ['the name and config', { name: 'Best', config }],
  ])('PUTs %s to the encoded view path and returns the view', async (_label, input) => {
    const updated = { ...view, name: 'Best' };
    const { client, requests } = makeClient(200, updated);
    expect(await client.updateView('ds/1', 'v/1', input)).toEqual(updated);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ url: `${viewsUrl}/v%2F1`, method: 'PUT' });
    expect(requests[0]?.body).toEqual(input);
  });

  it.each([
    [404, { code: 'view_not_found', message: 'View not found' }],
    [409, { code: 'view_name_conflict', message: 'View name already exists' }],
  ])('maps status %i to ApiClientError', async (status, failure) => {
    const { client } = makeClient(status, { error: failure });
    const error: unknown = await client
      .updateView('ds-1', 'v-1', { name: 'Best' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ status, ...failure });
  });

  it.each(invalidViews)('rejects an updated view with %s', async (_label, invalid) => {
    const { client } = makeClient(200, invalid);
    await expect(client.updateView('ds-1', 'v-1', { name: 'Best' })).rejects.toMatchObject({
      status: 200,
      code: 'invalid_response',
    });
  });
});

describe('duplicateView', () => {
  it('POSTs only the name to the encoded duplicate path and returns the new view', async () => {
    const copy = { ...view, id: 'v2', name: 'Copy', position: 1 };
    const { client, requests } = makeClient(201, copy);
    expect(await client.duplicateView('ds/1', 'v/1', 'Copy')).toEqual(copy);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ url: `${viewsUrl}/v%2F1/duplicate`, method: 'POST' });
    expect(requests[0]?.body).toEqual({ name: 'Copy' });
  });

  it('maps a name conflict to ApiClientError', async () => {
    const failure = { code: 'view_name_conflict', message: 'View name already exists' };
    const { client } = makeClient(409, { error: failure });
    const error: unknown = await client
      .duplicateView('ds-1', 'v-1', 'Top')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ status: 409, ...failure });
  });

  it.each(invalidViews)('rejects a duplicated view with %s', async (_label, invalid) => {
    const { client } = makeClient(201, invalid);
    await expect(client.duplicateView('ds-1', 'v-1', 'Copy')).rejects.toMatchObject({
      status: 201,
      code: 'invalid_response',
    });
  });
});

describe('deleteView', () => {
  it('DELETEs the encoded view path without a body', async () => {
    const { client, requests } = makeClient(204);
    await expect(client.deleteView('ds/1', 'v/1')).resolves.toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: `${viewsUrl}/v%2F1`,
      method: 'DELETE',
      body: undefined,
    });
  });

  it('rejects an unexpected success status', async () => {
    const { client } = makeClient(202, {});
    await expect(client.deleteView('ds-1', 'v-1')).rejects.toMatchObject({
      status: 202,
      code: 'invalid_response',
    });
  });

  it('maps a missing view to ApiClientError', async () => {
    const failure = { code: 'view_not_found', message: 'View not found' };
    const { client } = makeClient(404, { error: failure });
    await expect(client.deleteView('ds-1', 'v-1')).rejects.toMatchObject({
      status: 404,
      ...failure,
    });
  });
});
