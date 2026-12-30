import { describe, expect, it } from 'vitest';
import {
  BULK_ROWS_LIMIT,
  NO_SELECTION,
  bulkFailureText,
  bulkValuesFor,
  keepLoadedRows,
  rowLabel,
  runBulkChange,
  selectionState,
  splitRowIds,
  toggleAllRows,
  toggleRow,
  withoutRows,
} from '../src/bulk-rows.js';
import { ApiClientError, createDatabaseClient, isSameSource, loadRowsUpTo } from '../src/index.js';
import type { DatabaseRowDto, DatabaseViewDto, RowsClient } from '../src/index.js';

const row = (id: string, values: Record<string, unknown> = {}): DatabaseRowDto => ({
  id,
  pageId: `page-${id}`,
  values,
});
const ids = (count: number): string[] => Array.from({ length: count }, (_, i) => `r${i}`);
const rows = [row('a'), row('b'), row('c')];
const live = new AbortController().signal;

describe('row selection', () => {
  it('tells none, some and all of the loaded rows apart', () => {
    expect(selectionState(rows, NO_SELECTION)).toBe('none');
    expect(selectionState(rows, new Set(['b']))).toBe('some');
    expect(selectionState(rows, new Set(['a', 'b', 'c']))).toBe('all');
    expect(selectionState([], new Set(['a']))).toBe('none');
    expect(selectionState(rows, new Set(['gone']))).toBe('none');
  });

  it('toggles one row without changing the old selection', () => {
    const first = toggleRow(NO_SELECTION, 'a');
    const both = toggleRow(first, 'b');
    expect([...both]).toEqual(['a', 'b']);
    expect([...toggleRow(both, 'a')]).toEqual(['b']);
    expect([...first]).toEqual(['a']);
    expect(NO_SELECTION.size).toBe(0);
  });

  it('selects all rows from none or some, and none from all', () => {
    expect([...toggleAllRows(rows, NO_SELECTION)]).toEqual(['a', 'b', 'c']);
    expect([...toggleAllRows(rows, new Set(['b']))]).toEqual(['a', 'b', 'c']);
    expect(toggleAllRows(rows, new Set(['a', 'b', 'c'])).size).toBe(0);
  });

  it('keeps only loaded rows and drops changed ones', () => {
    expect([...keepLoadedRows(new Set(['a', 'gone', 'c']), rows)]).toEqual(['a', 'c']);
    expect(keepLoadedRows(new Set(['a']), []).size).toBe(0);
    expect([...withoutRows(new Set(['a', 'b', 'c']), ['a', 'c', 'x'])]).toEqual(['b']);
  });

  it('names a row after its title, or its ID without one', () => {
    const columns = [
      { name: 'Score', type: 'number' },
      { name: 'Name', type: 'title' },
    ];
    expect(rowLabel(row('a', { Name: 'Alpha' }), columns)).toBe('Alpha');
    expect(rowLabel(row('a', { Name: ' ' }), columns)).toBe('a');
    expect(rowLabel(row('a'), columns)).toBe('a');
    expect(rowLabel(row('a', { Name: 'Alpha' }), [])).toBe('a');
  });
});

describe('bulkValuesFor', () => {
  it.each<[string, string | boolean, unknown]>([
    ['number', ' 5 ', 5],
    ['checkbox', true, true],
    ['checkbox', false, false],
    ['multi_select', 'x, y, x', ['x', 'y']],
    ['text', ' a ', ' a '],
    ['date', '2026-01-31', '2026-01-31'],
  ])('converts a %s draft %j', (type, draft, value) => {
    expect(bulkValuesFor({ name: 'Field', type }, draft)).toEqual({
      ok: true,
      values: { Field: value },
    });
  });

  it.each<[string, string]>([
    ['text', ''],
    ['multi_select', ''],
    ['multi_select', ' , '],
    ['number', ' '],
    ['date', ''],
    ['select', ' '],
    ['status', ''],
    ['url', ''],
    ['email', ''],
    ['phone', ''],
  ])('removes the value of a %s column with the draft %j', (type, draft) => {
    expect(bulkValuesFor({ name: 'Field', type }, draft)).toEqual({
      ok: true,
      values: { Field: null },
    });
  });

  it('refuses an empty title', () => {
    expect(bulkValuesFor({ name: 'Name', type: 'title' }, '').ok).toBe(false);
  });

  it('refuses a number that is not finite', () => {
    expect(bulkValuesFor({ name: 'Field', type: 'number' }, 'abc').ok).toBe(false);
  });
});

describe('runBulkChange', () => {
  it.each([
    [0, []],
    [1, [1]],
    [BULK_ROWS_LIMIT, [50]],
    [BULK_ROWS_LIMIT + 1, [50, 1]],
    [120, [50, 50, 20]],
  ])('splits %i rows into requests of %j', (count, sizes) => {
    const requests = splitRowIds(ids(count));
    expect(requests.map((request) => request.length)).toEqual(sizes);
    expect(requests.flat()).toEqual(ids(count));
  });

  it('sends one request after the other and reports the progress', async () => {
    const events: string[] = [];
    const send = async (request: readonly string[]): Promise<void> => {
      events.push(`start ${request[0]}`);
      await Promise.resolve();
      events.push(`end ${request[0]}`);
    };
    const outcome = await runBulkChange(ids(120), send, live, (n) => events.push(`done ${n}`));
    expect(outcome).toEqual({ changed: ids(120), failure: null });
    expect(events).toEqual([
      ...['start r0', 'end r0', 'done 50'],
      ...['start r50', 'end r50', 'done 100'],
      ...['start r100', 'end r100', 'done 120'],
    ]);
  });

  it('stops at the first failure and names the row', async () => {
    let calls = 0;
    const send = (): Promise<void> => {
      calls += 1;
      if (calls === 1) return Promise.resolve();
      return Promise.reject(new ApiClientError('Page has child pages', 409, 'x', 7));
    };
    const { changed, failure } = await runBulkChange(ids(150), send, live, () => undefined);
    expect(calls).toBe(2);
    expect(changed).toEqual(ids(50));
    expect(failure).toEqual({
      rowId: 'r57',
      isRowNamed: true,
      message: 'Page has child pages',
      isUncertain: false,
    });
    if (failure === null) return;
    expect(bulkFailureText('delete', 150, changed.length, failure, 'Alpha')).toBe(
      '50 of 150 rows deleted. The row "Alpha" failed: Page has child pages.',
    );
  });

  it.each<[string, unknown, boolean]>([
    ['an error of the whole request', new ApiClientError('No', 403, 'forbidden'), false],
    ['an index outside of the request', new ApiClientError('No', 400, 'x', 50), false],
    ['a lost connection', new ApiClientError('No', 0, 'network_error'), true],
    ['a failing proxy', new ApiClientError('No', 502, null), true],
    ['an unknown error', new Error('No'), true],
  ])('names the first row of the request for %s', async (_label, error, isUncertain) => {
    const send = (): Promise<void> => Promise.reject(error);
    const { changed, failure } = await runBulkChange(ids(3), send, live, () => undefined);
    expect(changed).toEqual([]);
    expect(failure).toMatchObject({ rowId: 'r0', isRowNamed: false, isUncertain });
    if (failure === null) return;
    const text = bulkFailureText('update', 3, 0, failure, 'Alpha');
    expect(text).toContain('0 of 3 rows changed. The request that starts with the row "Alpha"');
    expect(text.includes('may have been changed')).toBe(isUncertain);
  });

  it('sends nothing more after an abort and rejects', async () => {
    const controller = new AbortController();
    const sent: number[] = [];
    const progress: number[] = [];
    const send = (request: readonly string[]): Promise<void> => {
      sent.push(request.length);
      controller.abort();
      return Promise.resolve();
    };
    const run = runBulkChange(ids(120), send, controller.signal, (n) => progress.push(n));
    await expect(run).rejects.toThrow('stopped');
    expect(sent).toEqual([50]);
    expect(progress).toEqual([]);
  });
});

describe('bulk client methods', () => {
  function clientReturning(status: number, body: unknown) {
    const sent: unknown[] = [];
    const fetchImpl: typeof fetch = (input, init) => {
      sent.push([init?.method, String(input), JSON.parse(String(init?.body))]);
      const text = status === 204 ? null : JSON.stringify(body);
      return Promise.resolve(new Response(text, { status }));
    };
    const client = createDatabaseClient({ workspaceId: 'ws/1', subject: 'alice', fetchImpl });
    return { client, sent };
  }
  const path = '/v1/workspaces/ws%2F1/data-sources/ds%2F1/bulk-rows';

  it('sends the rows to the bulk routes', async () => {
    const items = [{ rowId: 'a', values: { Score: 1 } }];
    const update = clientReturning(200, { rows: [] });
    await update.client.bulkUpdateRows('ds/1', items);
    expect(update.sent).toEqual([['POST', `${path}/update`, { items }]]);
    const remove = clientReturning(204, null);
    await remove.client.bulkDeleteRows('ds/1', ['a', 'b']);
    expect(remove.sent).toEqual([['POST', `${path}/delete`, { rowIds: ['a', 'b'] }]]);
  });

  it.each([
    [3, 3],
    [undefined, null],
    [-1, null],
    [1.5, null],
    ['3', null],
  ])('reads the index %j of an error as %j', async (index, expected) => {
    const error = { code: 'row_not_found', message: 'Row not found', index };
    const { client } = clientReturning(404, { error });
    await expect(client.bulkDeleteRows('ds', ['a'])).rejects.toMatchObject({
      status: 404,
      code: 'row_not_found',
      message: 'Row not found',
      index: expected,
    });
  });
});

describe('reload of the rows on screen', () => {
  const all = Array.from({ length: 450 }, (_, i) => row(`r${i}`));
  const page = ({ limit, offset }: { limit: number; offset: number }) => ({
    rows: all.slice(offset, offset + limit),
    nextOffset: offset + limit < all.length ? offset + limit : null,
  });
  const client: RowsClient = {
    listRows: () => Promise.resolve(all.slice(0, 200)),
    listRowsPage: (_ds, _params, request) => Promise.resolve(page(request)),
    listViewRowsPage: (_ds, _view, request) => Promise.resolve(page(request)),
    queryRowsPage: (_ds, _config, request) => Promise.resolve(page(request)),
  };

  it.each([
    [0, 200, 200],
    [200, 200, 200],
    [201, 400, 400],
    [450, 450, null],
  ])('loads the pages for %i rows', async (count, length, nextOffset) => {
    const loaded = await loadRowsUpTo(client, 'ds', {}, count);
    expect(loaded.rows).toHaveLength(length);
    expect(loaded.nextOffset).toBe(nextOffset);
  });

  it('rejects a next page that does not move on', async () => {
    const stuck = {
      ...client,
      listRowsPage: () => Promise.resolve({ rows: [], nextOffset: 200 }),
    };
    await expect(loadRowsUpTo(stuck, 'ds', {}, 400)).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });

  it('compares the filters and sorts of two sources', () => {
    const config = { filters: [{ prop: 'Score', op: 'gt', value: '1' }], sorts: [] };
    const view: DatabaseViewDto = { id: 'v', dataSourceId: 'ds', name: 'A', config, position: 0 };
    const none = { filterProp: '', op: 'eq', value: 'typed', sortProp: '', order: 'asc' } as const;
    expect(isSameSource({}, { params: none })).toBe(true);
    expect(isSameSource({}, { params: { ...none, filterProp: 'Name' } })).toBe(false);
    expect(isSameSource({ view }, { view: { ...view, name: 'B' } })).toBe(true);
    expect(isSameSource({ view }, { view: { ...view, id: 'w' } })).toBe(false);
    expect(isSameSource({ view }, { query: config })).toBe(false);
    expect(isSameSource({ query: config }, { query: { ...config, filters: [] } })).toBe(false);
    expect(isSameSource({ query: config }, {})).toBe(false);
  });

  it('ignores the order of the keys in a config, but not the order of its lines', () => {
    const first = { prop: 'Score', op: 'gt', value: '1' };
    const second = { prop: 'Notes', op: 'is_empty' };
    const config = { filters: [first, second], sorts: [{ prop: 'Score', order: 'asc' }] } as const;
    const reordered = {
      sorts: [{ order: 'asc', prop: 'Score' }],
      filters: [{ value: '1', op: 'gt', prop: 'Score' }, second],
    } as const;
    const view: DatabaseViewDto = { id: 'v', dataSourceId: 'ds', name: 'A', config, position: 0 };
    expect(isSameSource({ query: config }, { query: reordered })).toBe(true);
    expect(isSameSource({ view }, { view: { ...view, config: reordered } })).toBe(true);
    const swapped = { ...config, filters: [second, first] };
    expect(isSameSource({ query: config }, { query: swapped })).toBe(false);
    const descending = { ...config, sorts: [{ prop: 'Score', order: 'desc' }] } as const;
    expect(isSameSource({ query: config }, { query: descending })).toBe(false);
  });
});
