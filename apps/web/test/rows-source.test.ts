import { describe, expect, it } from 'vitest';
import {
  ApiClientError,
  ROWS_PAGE_SIZE,
  createDatabaseClient,
  firstPagePaging,
  loadFirstRows,
  loadRowsPage,
} from '../src/index.js';
import type { DatabaseRowDto, DatabaseViewDto } from '../src/index.js';

const row = (id: string): DatabaseRowDto => ({ id, pageId: `page-${id}`, values: { Name: id } });
const view: DatabaseViewDto = {
  id: 'v/1',
  dataSourceId: 'ds/1',
  name: 'Range',
  config: { filters: [], sorts: [] },
  position: 0,
};
const params = { sortProp: 'Name', order: 'desc' } as const;
const rowsPath = '/v1/workspaces/ws%2F1/data-sources/ds%2F1/rows';
const viewRowsPath = '/v1/workspaces/ws%2F1/data-sources/ds%2F1/views/v%2F1/rows';

function clientReturning(body: unknown, status = 200) {
  const sent: string[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    sent.push(`${init?.method} ${String(input)}`);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  const client = createDatabaseClient({ workspaceId: 'ws/1', subject: 'alice', fetchImpl });
  return { client, sent };
}

describe('listViewRowsPage', () => {
  const page = { limit: 200, offset: 400 };

  it('requests one page of the view and returns only rows and nextOffset', async () => {
    const { client, sent } = clientReturning({ rows: [row('a')], nextOffset: 600, extra: true });
    expect(await client.listViewRowsPage('ds/1', 'v/1', page)).toEqual({
      rows: [row('a')],
      nextOffset: 600,
    });
    expect(sent).toEqual([`GET ${viewRowsPath}?limit=200&offset=400`]);
  });

  it.each<[string, unknown]>([
    ['a null body', null],
    ['missing rows', { nextOffset: null }],
    ['rows that are not an array', { rows: { length: 0 }, nextOffset: null }],
    ['a missing nextOffset', { rows: [] }],
    ['a negative nextOffset', { rows: [], nextOffset: -1 }],
    ['a fractional nextOffset', { rows: [], nextOffset: 1.5 }],
  ])('rejects %s as invalid_response', async (_label, body) => {
    const { client } = clientReturning(body);
    const error: unknown = await client
      .listViewRowsPage('ds', 'v', page)
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ status: 200, code: 'invalid_response' });
  });

  it('keeps the status and code of an API error', async () => {
    const body = { error: { code: 'view_not_found', message: 'View not found' } };
    const { client } = clientReturning(body, 404);
    await expect(client.listViewRowsPage('ds', 'v', page)).rejects.toMatchObject({
      status: 404,
      code: 'view_not_found',
      message: 'View not found',
    });
  });
});

describe('rows source', () => {
  it('loads the first rows of a view as a page and keeps the offset of the server', async () => {
    const { client, sent } = clientReturning({ rows: [row('a')], nextOffset: 200 });
    const page = await loadFirstRows(client, 'ds/1', { view });
    expect(page).toEqual({ rows: [row('a')], nextOffset: 200 });
    expect(sent).toEqual([`GET ${viewRowsPath}?limit=200&offset=0`]);
    expect(firstPagePaging(page, { view })).toEqual({
      params: undefined,
      view,
      nextOffset: 200,
      busy: false,
      error: null,
    });
  });

  it('loads the first rows of the controls without paging parameters', async () => {
    const rows = Array.from({ length: ROWS_PAGE_SIZE }, (_, i) => row(String(i)));
    const { client, sent } = clientReturning({ rows });
    const page = await loadFirstRows(client, 'ds/1', { params });
    expect(page).toEqual({ rows, nextOffset: ROWS_PAGE_SIZE });
    expect(sent).toEqual([`GET ${rowsPath}?sortProp=Name&order=desc`]);
    const paging = firstPagePaging(page, { params });
    expect(paging).toEqual({ params, nextOffset: ROWS_PAGE_SIZE, busy: false, error: null });
    expect(paging).not.toHaveProperty('view');
  });

  it('loads a later page from the same source', async () => {
    const { client, sent } = clientReturning({ rows: [], nextOffset: null });
    const page = { limit: 200, offset: 200 };
    await loadRowsPage(client, 'ds/1', { params }, page);
    await loadRowsPage(client, 'ds/1', { params, view }, page);
    expect(sent).toEqual([
      `GET ${rowsPath}?sortProp=Name&order=desc&limit=200&offset=200`,
      `GET ${viewRowsPath}?limit=200&offset=200`,
    ]);
  });
});
