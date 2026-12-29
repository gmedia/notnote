import { describe, expect, it } from 'vitest';
import {
  ApiClientError,
  ROWS_PAGE_SIZE,
  createDatabaseClient,
  firstPagePaging,
  loadFirstRows,
  loadRowsPage,
} from '../src/index.js';
import { databaseChanges } from '../src/database-changes.js';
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
  const bodies: unknown[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    sent.push(`${init?.method} ${String(input)}`);
    if (init?.body !== undefined) bodies.push(JSON.parse(String(init.body)));
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  const client = createDatabaseClient({ workspaceId: 'ws/1', subject: 'alice', fetchImpl });
  return { client, sent, bodies };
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

describe('queryRowsPage', () => {
  const config = { filters: [], sorts: [] };
  const page = { limit: 200, offset: 0 };
  const apiError = { error: { code: 'invalid_body', message: 'Bad filter' } };

  it.each<[string, number, unknown, string | null, string]>([
    ['an API error', 400, apiError, 'invalid_body', 'Bad filter'],
    ['an error without details', 404, { rows: [] }, null, 'Request failed with status 404'],
    [
      'an error that looks like a page',
      500,
      { rows: [row('a')], nextOffset: null },
      null,
      'Request failed with status 500',
    ],
  ])('reports the status of %s', async (_label, status, body, code, message) => {
    const { client } = clientReturning(body, status);
    const error: unknown = await client
      .queryRowsPage('ds', config, page)
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ status, code, message });
  });

  it.each<[string, unknown]>([
    ['an error', apiError],
    ['a missing nextOffset', { rows: [] }],
  ])('rejects a 200 response with %s as invalid_response', async (_label, body) => {
    const { client } = clientReturning(body);
    await expect(client.queryRowsPage('ds', config, page)).rejects.toMatchObject({
      status: 200,
      code: 'invalid_response',
    });
  });
});

describe('several filters and sorts', () => {
  const query = {
    filters: [
      { prop: 'Score', op: 'gt', value: '2' },
      { prop: 'Name', op: 'is_not_empty' },
    ],
    sorts: [{ prop: 'Name', order: 'desc' }],
  } as const;

  it('are sent together for the first and every later page', async () => {
    const { client, sent, bodies } = clientReturning({ rows: [row('a')], nextOffset: 200 });
    const page = await loadFirstRows(client, 'ds/1', { query });
    expect(page).toEqual({ rows: [row('a')], nextOffset: 200 });
    const paging = firstPagePaging(page, { query });
    expect(paging).toEqual({
      params: undefined,
      query,
      nextOffset: 200,
      busy: false,
      error: null,
    });
    await loadRowsPage(client, 'ds/1', paging, { limit: 200, offset: 200 });
    expect(sent).toEqual([`POST ${rowsPath}/query`, `POST ${rowsPath}/query`]);
    expect(bodies).toEqual([
      { ...query, limit: 200, offset: 0 },
      { ...query, limit: 200, offset: 200 },
    ]);
  });

  it('report an error to the caller, but not as a lost change', async () => {
    const failures: unknown[] = [];
    const unsubscribe = databaseChanges.subscribe((failed) => failures.push(failed));
    try {
      const body = { error: { code: 'invalid_body', message: 'Bad filter' } };
      const { client } = clientReturning(body, 400);
      await expect(loadFirstRows(client, 'ds', { query })).rejects.toMatchObject({
        status: 400,
        code: 'invalid_body',
      });
      await expect(
        loadFirstRows(clientReturning({ rows: [] }).client, 'ds', { query }),
      ).rejects.toMatchObject({ code: 'invalid_response' });
    } finally {
      unsubscribe();
    }
    expect(failures).toEqual([]);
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
