import { describe, expect, it } from 'vitest';
import {
  ApiClientError,
  ROWS_PAGE_SIZE,
  appendNewRows,
  createDatabaseClient,
  failRowsRequest,
  finishRowsPage,
  firstRowsPaging,
  startRowsRequest,
} from '../src/index.js';
import type { DatabaseRowDto, RowFilterParams } from '../src/index.js';

const row = (id: string, name = id): DatabaseRowDto => ({
  id,
  pageId: `page-${id}`,
  values: { Name: name },
});

function clientReturning(body: unknown, status = 200) {
  const urls: string[] = [];
  const methods: Array<string | undefined> = [];
  const fetchImpl: typeof fetch = (input, init) => {
    urls.push(String(input));
    methods.push(init?.method);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  const client = createDatabaseClient({ workspaceId: 'ws/1', subject: 'alice', fetchImpl });
  return { client, urls, methods };
}

describe('listRowsPage', () => {
  const page = { limit: 200, offset: 200 };
  const base = '/v1/workspaces/ws%2F1/data-sources/ds%2F1/rows';

  it.each([
    ['no params', undefined, ''],
    ['cleared controls', { filterProp: '', op: 'eq', value: '', sortProp: '', order: 'asc' }, ''],
    [
      'filter and sort',
      { filterProp: 'Notes', op: 'contains', value: '50% &', sortProp: 'Name', order: 'desc' },
      'filterProp=Notes&op=contains&value=50%25+%26&sortProp=Name&order=desc&',
    ],
  ] as Array<[string, RowFilterParams | undefined, string]>)(
    'requests limit and offset with %s',
    async (_label, params, query) => {
      const { client, urls, methods } = clientReturning({ rows: [], nextOffset: null });
      await client.listRowsPage('ds/1', params, page);
      expect(urls).toEqual([`${base}?${query}limit=200&offset=200`]);
      expect(methods).toEqual(['GET']);
    },
  );

  it.each([[400], [0], [null]])('returns only rows and nextOffset %j', async (nextOffset) => {
    const { client } = clientReturning({ rows: [row('a')], nextOffset, extra: true });
    expect(await client.listRowsPage('ds', undefined, page)).toEqual({
      rows: [row('a')],
      nextOffset,
    });
  });

  it.each([
    ['a null body', null],
    ['an array body', []],
    ['missing rows', { nextOffset: null }],
    ['rows that are not an array', { rows: { length: 0 }, nextOffset: null }],
    ['a missing nextOffset', { rows: [] }],
    ['a negative nextOffset', { rows: [], nextOffset: -1 }],
    ['a fractional nextOffset', { rows: [], nextOffset: 1.5 }],
    ['a text nextOffset', { rows: [], nextOffset: '200' }],
  ] as Array<[string, unknown]>)('rejects %s as invalid_response', async (_label, body) => {
    const { client } = clientReturning(body);
    const error: unknown = await client
      .listRowsPage('ds', undefined, page)
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ status: 200, code: 'invalid_response' });
  });

  it('keeps the status and code of an API error', async () => {
    const { client } = clientReturning({ error: { code: 'invalid_query', message: 'Bad' } }, 400);
    await expect(client.listRowsPage('ds', undefined, page)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_query',
      message: 'Bad',
    });
  });
});

describe('rows paging state', () => {
  it.each([
    [0, null],
    [ROWS_PAGE_SIZE - 1, null],
    [ROWS_PAGE_SIZE, ROWS_PAGE_SIZE],
  ])('a first load of %i rows gives next offset %j', (count, nextOffset) => {
    const params = { sortProp: 'Name' };
    expect(firstRowsPaging(count, params)).toEqual({
      params,
      nextOffset,
      busy: false,
      error: null,
    });
  });

  it('keeps the offset after a failure and moves it after a page', () => {
    const params = { sortProp: 'Name' };
    const first = firstRowsPaging(ROWS_PAGE_SIZE, params);
    const failed = failRowsRequest(startRowsRequest(first), 'Down');
    expect(failed).toEqual({ params, nextOffset: 200, busy: false, error: 'Down' });
    const retry = startRowsRequest(failed);
    expect(retry).toEqual({ params, nextOffset: 200, busy: true, error: null });
    const next = finishRowsPage(retry, { rows: [], nextOffset: 400 });
    expect(next).toEqual({ params, nextOffset: 400, busy: false, error: null });
    expect(finishRowsPage(next, { rows: [], nextOffset: null }).nextOffset).toBeNull();
  });
});

describe('appendNewRows', () => {
  it('appends in order, skips known and repeated rows, and keeps the rows on screen', () => {
    const current = Object.freeze([row('b'), row('a')]);
    const added = Object.freeze([row('a', 'other'), row('d'), row('c'), row('d')]);
    expect(appendNewRows(current, added)).toEqual([row('b'), row('a'), row('d'), row('c')]);
    expect(current).toHaveLength(2);
  });
});
