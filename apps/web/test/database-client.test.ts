import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiClientError, DatabasePanel, buildCreateDatabaseInput } from '../src/index.js';
import { buildRowsQuery, createDatabaseClient, renderCellValue } from '../src/index.js';
import type { CreateDatabaseRequest, DatabaseItemDto, DatabasePropertyDto } from '../src/index.js';
import type { DatabaseRowDto, DatabaseType, RowFilterParams } from '../src/index.js';
type Req = { url: string; method: string | undefined; headers: Headers; body: unknown };
function makeFakeFetch(...queue: ReadonlyArray<readonly [number, unknown]>) {
  const requests: Req[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    requests.push({ url: String(input), method: init?.method, headers, body });
    const next = queue.shift();
    if (next === undefined) return Promise.reject(new Error('Unexpected extra fetch call'));
    return Promise.resolve(new Response(JSON.stringify(next[1]), { status: next[0] }));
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
const createReq = buildCreateDatabaseInput('T', {});
async function expectApiError(p: Promise<unknown>, st: number, code: string | null, msg?: string) {
  const err: unknown = await p.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiClientError);
  if (!(err instanceof ApiClientError)) return;
  expect(err.status).toBe(st);
  expect(err.code).toBe(code);
  if (msg !== undefined) expect(err.message).toBe(msg);
}

const queryOf = (p: RowFilterParams): URLSearchParams => new URLSearchParams(buildRowsQuery(p));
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
    const sortOnly = queryOf({ sortProp: 'Name', order: 'desc' });
    for (const key of ['filterProp', 'op', 'value']) expect(sortOnly.has(key)).toBe(false);
    expect(queryOf({ filterProp: 'Notes', value: '' }).has('value')).toBe(true);
    const qs = buildRowsQuery({ filterProp: 'Notes', value: '50%_ a b' });
    expect(qs.startsWith('?')).toBe(false);
    expect(qs).toContain('50%25_');
    expect(queryOf({ filterProp: 'Notes', value: '50%_ a b' }).get('value')).toBe('50%_ a b');
    expect(new URLSearchParams(qs).get('op')).toBe('eq');
    expect(queryOf({ filterProp: 'Notes', op: 'contains', value: '%_' }).get('value')).toBe('%_');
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
    const opts = { text: ' My Notes ', number: '   ', checkbox: ' Done ' };
    const input: CreateDatabaseRequest = buildCreateDatabaseInput('Tasks', opts);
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
  const bearer = (r: Req) => expect(r.headers.get('authorization')).toBe('Bearer stub:alice');
  it('listDatabases GETs encoded path with headers and unwraps list (default and custom baseUrl)', async () => {
    const { requests, fetchImpl } = makeFakeFetch([200, { databases: [sampleDb] }]);
    expect(await makeClient(fetchImpl, 'ws/1').listDatabases()).toEqual([sampleDb]);
    expect(requests.map((r) => r.url)).toEqual(['/v1/workspaces/ws%2F1/databases']);
    expect(requests[0]?.method).toBe('GET');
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
    const input = { title: 'Tasks', properties: [{ name: 'Name', type: 'title' as const }] };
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
  it('reads the page of a database and ignores a parent that is not an ID', async () => {
    const placed = { ...sampleDb, parentId: 'page-1' };
    const { requests, fetchImpl } = makeFakeFetch(
      [200, { databases: [placed, ...[null, '', 7].map((p) => ({ ...sampleDb, parentId: p }))] }],
      [201, placed],
      [201, { ...sampleDb, parentId: null }],
      [200, placed],
    );
    const client = makeClient(fetchImpl);
    const listed = await client.listDatabases();
    expect(listed.map((database) => database.parentId)).toEqual([
      'page-1',
      ...Array(3).fill(undefined),
    ]);
    expect(listed.slice(1).some((database) => 'parentId' in database)).toBe(false);
    expect(listed[1]).toEqual(sampleDb);
    const input = { ...createReq, parentId: 'page-1' };
    expect((await client.createDatabase(input)).parentId).toBe('page-1');
    expect(await client.createDatabase(createReq)).toEqual(sampleDb);
    expect((await client.renameDatabase('db1', 'Tasks')).parentId).toBe('page-1');
    expect(requests[1]?.body).toEqual(input);
    expect(requests[2]?.body).not.toHaveProperty('parentId');
  });
  it('listRows uses buildRowsQuery string and bare /rows when empty', async () => {
    const params: RowFilterParams = { filterProp: 'Score', op: 'gt', value: '2' };
    const oneRow = { rows: [sampleRow] };
    const { requests, fetchImpl } = makeFakeFetch([200, oneRow], [200, oneRow]);
    const base = '/v1/workspaces/ws%2F1/data-sources/ds-1/rows';
    const client = makeClient(fetchImpl, 'ws/1');
    expect(await client.listRows('ds-1', params)).toEqual([sampleRow]);
    expect(await client.listRows('ds-1')).toEqual([sampleRow]);
    expect(requests.map((r) => r.url)).toEqual([`${base}?${buildRowsQuery(params)}`, base]);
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
        ...Array.from({ length: 4 }, () => [status, body] as const),
      );
      const client = makeClient(fetchImpl);
      await expectApiError(client.listDatabases(), status, code, message);
      await expectApiError(client.createDatabase(createReq), status, code, message);
      await expectApiError(client.addRow('ds-1', { Name: 'A' }), status, code, message);
      await expectApiError(client.listRows('ds-1'), status, code, message);
    },
  );
  it('serializes own __proto__ and constructor keys without setting prototype', async () => {
    const values: Record<string, string | number | boolean> = {
      ['__proto__']: 'pv',
      constructor: 7,
    };
    expect(Object.getPrototypeOf(values)).toBe(Object.prototype);
    const { requests, fetchImpl } = makeFakeFetch([201, sampleRow]);
    await makeClient(fetchImpl).addRow('ds-1', values);
    const body = requests[0]?.body as { values: Record<string, unknown> };
    expect(Object.keys(body.values).sort()).toEqual(['__proto__', 'constructor']);
    expect(Object.getPrototypeOf(body.values)).toBe(Object.prototype);
    expect(body.values['__proto__']).toBe('pv');
    expect(body.values['constructor']).toBe(7);
  });
  it('handles non-envelope 403, non-JSON 502, network error, and invalid subjects cleanly', async () => {
    const c403 = makeClient(makeFakeFetch([403, { error: 'forbidden' }]).fetchImpl, 'w');
    await expectApiError(c403.listDatabases(), 403, null, 'Request failed with status 403');
    const gw: typeof fetch = () => Promise.resolve(new Response('bad gateway', { status: 502 }));
    const gwClient = makeClient(gw, 'w');
    await expectApiError(gwClient.listRows('ds-1'), 502, null, 'Request failed with status 502');
    const net: typeof fetch = () => Promise.reject(new TypeError('network down'));
    await expectApiError(makeClient(net, 'w').listDatabases(), 0, 'network_error');
    for (const subject of ['', 'a b', 'stub:alice']) {
      const fake = makeFakeFetch([]);
      const opts = { workspaceId: 'w', subject, fetchImpl: fake.fetchImpl };
      expect(() => createDatabaseClient(opts)).toThrow('Invalid stub subject');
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
