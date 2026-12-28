import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ApiClientError,
  DatabasePanel,
  buildCreateDatabaseInput,
  buildRowsQuery,
  createDatabaseClient,
  renderCellValue,
} from '../src/index.js';
import type {
  CreateDatabaseRequest,
  DatabaseItemDto,
  DatabasePropertyDto,
  DatabaseRowDto,
  DatabaseType,
  RowFilterParams,
} from '../src/index.js';
type Req = { url: string; method: string | undefined; headers: Headers; body: unknown };
function makeFakeFetch(...queue: Array<[number, unknown]>) {
  const requests: Req[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    requests.push({ url: String(input), method: init?.method, headers, body });
    const next = queue.shift();
    if (next === undefined) return Promise.reject(new Error('Unexpected extra fetch call'));
    const resHeaders = { 'content-type': 'application/json' };
    return Promise.resolve(
      new Response(JSON.stringify(next[1]), { status: next[0], headers: resHeaders }),
    );
  };
  return { requests, fetchImpl };
}
const makeClient = (fetchImpl?: typeof fetch, workspaceId = 'ws-1') =>
  createDatabaseClient({ workspaceId, subject: 'alice', ...(fetchImpl ? { fetchImpl } : {}) });
const prop = (name: string, type: DatabaseType, position: number): DatabasePropertyDto => ({
  name,
  type,
  position,
});
const sampleDb: DatabaseItemDto = {
  id: 'db1',
  dataSourceId: 'ds-1',
  title: 'Tasks',
  properties: [
    prop('Name', 'title', 0),
    prop('Notes', 'text', 1),
    prop('Score', 'number', 2),
    prop('Done', 'checkbox', 3),
  ],
};
const sampleRow: DatabaseRowDto = { id: 'r1', pageId: 'p1', values: { Name: 'Alpha' } };
async function expectApiError(
  p: Promise<unknown>,
  status: number,
  code: string | null,
  msg?: string,
) {
  const err: unknown = await p.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiClientError);
  if (!(err instanceof ApiClientError)) return;
  expect(err.status).toBe(status);
  expect(err.code).toBe(code);
  if (msg !== undefined) expect(err.message).toBe(msg);
}

describe('buildRowsQuery', () => {
  it.each([
    ['undefined', undefined, ''],
    ['empty object', {}, ''],
    ['cleared filter', { filterProp: '', op: 'gt', value: '2' }, ''],
    ['cleared sort', { filterProp: 'Name', sortProp: '' }, 'filterProp=Name&op=eq&value='],
    ['sort only', { sortProp: 'Name', order: 'desc' }, 'sortProp=Name&order=desc'],
    ['sort default order', { sortProp: 'Name' }, 'sortProp=Name&order=asc'],
    ['empty value', { filterProp: 'Notes', op: 'eq', value: '' }, 'filterProp=Notes&op=eq&value='],
  ] as Array<[string, RowFilterParams | undefined, string]>)('query %s', (_l, params, expected) => {
    expect(buildRowsQuery(params)).toBe(expected);
  });
  it('never emits filter keys with sort-only, includes value=, and round-trips %_ and spaces', () => {
    const sortOnly = new URLSearchParams(buildRowsQuery({ sortProp: 'Name', order: 'desc' }));
    for (const key of ['filterProp', 'op', 'value']) expect(sortOnly.has(key)).toBe(false);
    expect(
      new URLSearchParams(buildRowsQuery({ filterProp: 'Notes', value: '' })).has('value'),
    ).toBe(true);
    const qs = buildRowsQuery({ filterProp: 'Notes', value: '50%_ a b' });
    expect(qs.startsWith('?')).toBe(false);
    expect(qs).toContain('50%25_');
    const sp = new URLSearchParams(qs);
    expect(sp.get('op')).toBe('eq');
    expect(sp.get('value')).toBe('50%_ a b');
    const literal = new URLSearchParams(
      buildRowsQuery({ filterProp: 'Notes', op: 'contains', value: '%_' }),
    );
    expect(literal.get('value')).toBe('%_');
  });
});

describe('renderCellValue and buildCreateDatabaseInput', () => {
  it.each([
    ['alpha', 'alpha'],
    ['', ''],
    [10, '10'],
    [0, '0'],
    [true, 'true'],
    [false, 'false'],
    [undefined, ''],
    [null, ''],
    [{ a: 1 }, ''],
    [NaN, ''],
    [Number.POSITIVE_INFINITY, ''],
  ] as Array<[unknown, string]>)('renderCellValue(%j) -> %j', (value, expected) => {
    const rendered = renderCellValue(value);
    expect(rendered).toBe(expected);
    expect(rendered).not.toContain('[object Object]');
  });
  it('trims names on ends only, skips blanks, fixed order, one Name title first', () => {
    const input: CreateDatabaseRequest = buildCreateDatabaseInput('Tasks', {
      text: ' My Notes ',
      number: '   ',
      checkbox: ' Done ',
    });
    expect(input.title).toBe('Tasks');
    expect(input.properties.map((p) => p.name)).toEqual(['Name', 'My Notes', 'Done']);
    expect(input.properties.map((p) => p.type)).toEqual(['title', 'text', 'checkbox']);
    const all = buildCreateDatabaseInput('T', { checkbox: 'C', text: 'T', number: 'N' });
    expect(all.properties.map((p) => p.type)).toEqual(['title', 'text', 'number', 'checkbox']);
    expect(all.properties.filter((p) => p.type === 'title')).toHaveLength(1);
    expect(buildCreateDatabaseInput('T', {}).properties).toEqual([{ name: 'Name', type: 'title' }]);
    expect(buildCreateDatabaseInput('T', { text: '  A  B  ' }).properties[1]?.name).toBe('A  B');
  });
});

describe('createDatabaseClient', () => {
  const bearer = (r: Req, value = 'Bearer stub:alice') =>
    expect(r.headers.get('authorization')).toBe(value);
  it('listDatabases GETs encoded path with headers and unwraps list (default and custom baseUrl)', async () => {
    const { requests, fetchImpl } = makeFakeFetch([200, { databases: [sampleDb] }]);
    expect(await makeClient(fetchImpl, 'ws/1').listDatabases()).toEqual([sampleDb]);
    expect(requests.map((r) => [r.url, r.method])).toEqual([
      ['/v1/workspaces/ws%2F1/databases', 'GET'],
    ]);
    expect(requests[0]?.headers.get('accept')).toBe('application/json');
    expect(requests[0]?.headers.get('content-type')).toBeNull();
    for (const r of requests) bearer(r);
    const okBase = makeFakeFetch([200, { databases: [sampleDb] }]);
    const baseOpts = {
      workspaceId: 'ws-1',
      subject: 'alice',
      baseUrl: 'https://api.example.test/',
    };
    await createDatabaseClient({ ...baseOpts, fetchImpl: okBase.fetchImpl }).listDatabases();
    expect(okBase.requests[0]?.url).toBe('https://api.example.test/v1/workspaces/ws-1/databases');
  });
  it('createDatabase and addRow POST JSON bodies to encoded paths and return single objects', async () => {
    const { requests, fetchImpl } = makeFakeFetch([201, sampleDb], [201, sampleRow]);
    const client = makeClient(fetchImpl);
    const input: CreateDatabaseRequest = {
      title: 'Tasks',
      properties: [{ name: 'Name', type: 'title' }],
    };
    expect(await client.createDatabase(input)).toEqual(sampleDb);
    const values = { Name: 'Alpha', Score: 2, Done: false };
    expect(await client.addRow('ds/1', values)).toEqual(sampleRow);
    for (const r of requests) {
      bearer(r);
      expect(r.headers.get('accept')).toBe('application/json');
      expect(r.headers.get('content-type')).toBe('application/json');
    }
    expect(requests.map((r) => [r.url, r.method, r.body])).toEqual([
      ['/v1/workspaces/ws-1/databases', 'POST', input],
      ['/v1/workspaces/ws-1/data-sources/ds%2F1/rows', 'POST', { values }],
    ]);
  });
  it('listRows uses buildRowsQuery string and bare /rows when empty', async () => {
    const params: RowFilterParams = { filterProp: 'Score', op: 'gt', value: '2' };
    const { requests, fetchImpl } = makeFakeFetch(
      [200, { rows: [sampleRow] }],
      [200, { rows: [sampleRow] }],
    );
    const client = makeClient(fetchImpl, 'ws/1');
    expect(await client.listRows('ds-1', params)).toEqual([sampleRow]);
    expect(await client.listRows('ds-1')).toEqual([sampleRow]);
    expect(requests.map((r) => r.url)).toEqual([
      `/v1/workspaces/ws%2F1/data-sources/ds-1/rows?${buildRowsQuery(params)}`,
      '/v1/workspaces/ws%2F1/data-sources/ds-1/rows',
    ]);
    expect(requests[0]?.method).toBe('GET');
    expect(requests[0]?.headers.get('content-type')).toBeNull();
    for (const r of requests) bearer(r);
  });
  it.each([
    [401, 'invalid_token', 'Missing or malformed stub bearer token'],
    [400, 'invalid_body', 'Bad value: Score'],
    [404, 'workspace_not_found', 'Workspace not found'],
  ] as Array<[number, string, string]>)(
    'all 4 methods throw ApiClientError with status %i and code %s',
    async (status, code, message) => {
      const body = { error: { code, message } };
      const { fetchImpl } = makeFakeFetch(
        ...Array.from({ length: 4 }, () => [status, body] as [number, unknown]),
      );
      const client = makeClient(fetchImpl);
      const calls = [
        client.listDatabases(),
        client.createDatabase(buildCreateDatabaseInput('T', {})),
        client.addRow('ds-1', { Name: 'A' }),
        client.listRows('ds-1'),
      ];
      for (const call of calls) await expectApiError(call, status, code, message);
    },
  );
  it('handles non-envelope 403, non-JSON 502, network error, and invalid subjects cleanly', async () => {
    await expectApiError(
      makeClient(makeFakeFetch([403, { error: 'forbidden' }]).fetchImpl, 'w').listDatabases(),
      403,
      null,
      'Request failed with status 403',
    );
    const gwImpl: typeof fetch = () =>
      Promise.resolve(new Response('bad gateway', { status: 502 }));
    await expectApiError(
      makeClient(gwImpl, 'w').listRows('ds-1'),
      502,
      null,
      'Request failed with status 502',
    );
    const netImpl: typeof fetch = () => Promise.reject(new TypeError('network down'));
    await expectApiError(makeClient(netImpl, 'w').listDatabases(), 0, 'network_error');
    for (const subject of ['', 'a b', 'stub:alice']) {
      const fake = makeFakeFetch([]);
      expect(() =>
        createDatabaseClient({ workspaceId: 'w', subject, fetchImpl: fake.fetchImpl }),
      ).toThrow('Invalid stub subject');
      expect(fake.requests).toHaveLength(0);
    }
    expect(makeClient()).toBeDefined();
  });
  it('renders SSR-safe panel markup without window and without initial error alert', () => {
    const html = renderToStaticMarkup(h(DatabasePanel, { workspaceId: 'ws-1', subject: 'alice' }));
    for (const needle of [
      'aria-label="Databases"',
      'id="database-select"',
      'Select a database',
      'aria-label="Create database"',
      'aria-label="New database title"',
      'aria-label="Text property name"',
      'aria-label="Number property name"',
      'aria-label="Checkbox property name"',
      'Create database',
    ]) {
      expect(html).toContain(needle);
    }
    expect(html).not.toContain('data-testid="db-error"');
  });
});
