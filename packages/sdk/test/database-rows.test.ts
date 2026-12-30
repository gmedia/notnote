import { readFileSync } from 'node:fs';
import { NotNoteError } from '@notnote/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  createClient,
  DATABASE_PROPERTY_TYPES,
  NotNoteHttpError,
  ROW_FILTER_OPS,
  ROW_SORT_ORDERS,
  type DatabaseRow,
  type NotNoteClient,
  type RowsPageQuery,
} from '../src/index';

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
const SOURCE_ID = '55555555-5555-4555-8555-555555555555';
const VIEW_ID = '77777777-7777-4777-8777-777777777777';

function rowOf(id: string): DatabaseRow {
  return { id, pageId: `page-of-${id}`, values: { Name: id } };
}

function pageOf(ids: readonly string[], nextOffset: unknown): () => Response {
  return () => Response.json({ rows: ids.map(rowOf), nextOffset });
}

function answering(...answers: readonly (() => Response)[]) {
  const left = [...answers];
  return vi.fn<typeof fetch>(async () => {
    const answer = left.shift();
    if (answer === undefined) {
      throw new Error('one request too many');
    }
    return answer();
  });
}

function clientWith(fetchImpl: typeof fetch): NotNoteClient {
  return createClient({ baseUrl: 'https://notnote.example', fetchImpl });
}

function paramsOf(fetchImpl: ReturnType<typeof answering>): Record<string, string>[] {
  return fetchImpl.mock.calls.map(([input]) =>
    Object.fromEntries(new URL(String(input)).searchParams),
  );
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
}

/** Collects the IDs in `ids`, so that they can also be read after an error. */
async function collect(rows: AsyncIterable<DatabaseRow>, ids: string[] = []): Promise<string[]> {
  for await (const { id } of rows) {
    ids.push(id);
  }
  return ids;
}

describe('rows.all', () => {
  it('reads three pages with the same filter and sort', async () => {
    const fetchImpl = answering(
      pageOf(['a', 'b'], 200),
      pageOf(['c'], 400),
      pageOf(['d', 'e'], null),
    );
    const query = {
      filter: { prop: 'Name', op: 'contains', value: '' },
      sort: { prop: 'Name', order: 'desc' },
    } as const;
    const rows = clientWith(fetchImpl).rows.all(WORKSPACE_ID, SOURCE_ID, query);

    await expect(collect(rows)).resolves.toEqual(['a', 'b', 'c', 'd', 'e']);
    const params = { filterProp: 'Name', op: 'contains', value: '', sortProp: 'Name' };
    expect(paramsOf(fetchImpl)).toEqual(
      ['0', '200', '400'].map((offset) => ({ ...params, order: 'desc', limit: '200', offset })),
    );
  });

  it('loads a page only when its rows are needed', async () => {
    const fetchImpl = answering(pageOf(['a', 'b'], 200), pageOf(['c'], null));
    const rows = clientWith(fetchImpl).rows.all(WORKSPACE_ID, SOURCE_ID);
    expect(fetchImpl).not.toHaveBeenCalled();

    await rows.next();
    await rows.next();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(rows.next()).resolves.toEqual({ value: rowOf('c'), done: false });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await expect(rows.next()).resolves.toEqual({ value: undefined, done: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('sends no other request after an early break', async () => {
    const fetchImpl = answering(pageOf(['a', 'b'], 200), pageOf(['c'], null));
    const ids: string[] = [];
    for await (const { id } of clientWith(fetchImpl).rows.all(WORKSPACE_ID, SOURCE_ID)) {
      ids.push(id);
      if (id === 'b') {
        break;
      }
    }

    expect(ids).toEqual(['a', 'b']);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('yields a repeated row once and goes on after a page without new rows', async () => {
    const fetchImpl = answering(
      pageOf(['a', 'b', 'a'], 200),
      pageOf(['b'], 400),
      pageOf([], 600),
      pageOf(['b', 'c'], null),
    );
    const rows = clientWith(fetchImpl).rows.all(WORKSPACE_ID, SOURCE_ID);

    await expect(collect(rows)).resolves.toEqual(['a', 'b', 'c']);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('throws when the second page fails, after the rows of the first page', async () => {
    const fetchImpl = answering(pageOf(['a', 'b'], 200), () => new Response(null, { status: 503 }));
    const rows = clientWith(fetchImpl).rows.all(WORKSPACE_ID, SOURCE_ID);
    const ids: string[] = [];
    const error = await errorOf(collect(rows, ids));

    expect(error).toBeInstanceOf(NotNoteHttpError);
    expect(error).toMatchObject({ code: 'http_error', status: 503 });
    expect(ids).toEqual(['a', 'b']);
    await expect(rows.next()).resolves.toEqual({ value: undefined, done: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('stops with the reason of the signal, also within a page', async () => {
    const reason = new Error('the caller stopped');
    const controller = new AbortController();
    const fetchImpl = answering(pageOf(['a', 'b'], 200), pageOf(['c'], null));
    const { rows } = clientWith(fetchImpl);
    const all = rows.all(WORKSPACE_ID, SOURCE_ID, {}, { signal: controller.signal });

    await expect(all.next()).resolves.toEqual({ value: rowOf('a'), done: false });
    controller.abort(reason);
    await expect(errorOf(all.next())).resolves.toBe(reason);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('aborts the request for the next page', async () => {
    const reason = new Error('the caller stopped');
    const controller = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      if (fetchImpl.mock.calls.length === 1) {
        return pageOf(['a'], 200)();
      }
      controller.abort(reason);
      init?.signal?.throwIfAborted();
      return pageOf(['b'], null)();
    });
    const { rows } = clientWith(fetchImpl);
    const ids: string[] = [];
    const all = rows.all(WORKSPACE_ID, SOURCE_ID, {}, { signal: controller.signal });

    await expect(errorOf(collect(all, ids))).resolves.toBe(reason);
    expect(ids).toEqual(['a']);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([[[0]], [[-1]], [[200, 200]], [[200, 100]]])(
    'refuses a nextOffset that does not grow: %j',
    async (offsets) => {
      const fetchImpl = answering(...offsets.map((offset) => pageOf([`row-${offset}`], offset)));
      const rows = clientWith(fetchImpl).rows.all(WORKSPACE_ID, SOURCE_ID);

      await expect(errorOf(collect(rows))).resolves.toMatchObject({ code: 'invalid_response' });
      expect(fetchImpl).toHaveBeenCalledTimes(offsets.length);
    },
  );
});

describe('views.allRows', () => {
  it('reads three pages of the view and yields a repeated row once', async () => {
    const fetchImpl = answering(
      pageOf(['a', 'b'], 200),
      pageOf(['b', 'c'], 400),
      pageOf(['d'], null),
    );
    const rows = clientWith(fetchImpl).views.allRows(WORKSPACE_ID, SOURCE_ID, VIEW_ID);
    expect(fetchImpl).not.toHaveBeenCalled();

    await expect(collect(rows)).resolves.toEqual(['a', 'b', 'c', 'd']);
    const path = `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/views/${VIEW_ID}/rows`;
    const paths = fetchImpl.mock.calls.map(([input]) => new URL(String(input)).pathname);
    expect(paths).toEqual([path, path, path]);
    expect(paramsOf(fetchImpl)).toEqual(
      ['0', '200', '400'].map((offset) => ({ limit: '200', offset })),
    );
  });

  it('sends no other request after an early break', async () => {
    const fetchImpl = answering(pageOf(['a', 'b'], 200), pageOf(['c'], null));
    const ids: string[] = [];
    const rows = clientWith(fetchImpl).views.allRows(WORKSPACE_ID, SOURCE_ID, VIEW_ID);
    for await (const { id } of rows) {
      ids.push(id);
      if (id === 'b') {
        break;
      }
    }

    expect(ids).toEqual(['a', 'b']);
    await expect(rows.next()).resolves.toEqual({ value: undefined, done: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('throws when the second page fails, after the rows of the first page', async () => {
    const fetchImpl = answering(pageOf(['a', 'b'], 200), () => new Response(null, { status: 503 }));
    const rows = clientWith(fetchImpl).views.allRows(WORKSPACE_ID, SOURCE_ID, VIEW_ID);
    const ids: string[] = [];
    const error = await errorOf(collect(rows, ids));

    expect(error).toBeInstanceOf(NotNoteHttpError);
    expect(error).toMatchObject({ code: 'http_error', status: 503 });
    expect(ids).toEqual(['a', 'b']);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('stops with the reason of the signal within a page', async () => {
    const reason = new Error('the caller stopped');
    const controller = new AbortController();
    const fetchImpl = answering(pageOf(['a', 'b'], null));
    const { views } = clientWith(fetchImpl);
    const { signal } = controller;
    const rows = views.allRows(WORKSPACE_ID, SOURCE_ID, VIEW_ID, { signal });

    await expect(rows.next()).resolves.toEqual({ value: rowOf('a'), done: false });
    controller.abort(reason);
    await expect(errorOf(rows.next())).resolves.toBe(reason);
  });

  it.each([[[0]], [[200, 200]]])('refuses a nextOffset that does not grow: %j', async (offsets) => {
    const fetchImpl = answering(...offsets.map((offset) => pageOf([`row-${offset}`], offset)));
    const rows = clientWith(fetchImpl).views.allRows(WORKSPACE_ID, SOURCE_ID, VIEW_ID);

    const error = await errorOf(collect(rows));
    expect(error).toMatchObject({
      code: 'invalid_response',
      message: 'views.allRows received a nextOffset that does not grow',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(offsets.length);
  });
});

describe('queries for rows', () => {
  it('send what the caller gave', async () => {
    const page = pageOf([], null);
    const fetchImpl = answering(page, page, page, page, page);
    const { rows, views } = clientWith(fetchImpl);
    await rows.list(WORKSPACE_ID, SOURCE_ID);
    await rows.list(WORKSPACE_ID, SOURCE_ID, { filter: { prop: 'Due', op: 'is_empty' } });
    await rows.list(WORKSPACE_ID, SOURCE_ID, { filter: { prop: ' ', op: 'eq', value: '' } });
    await rows.listPage(WORKSPACE_ID, SOURCE_ID);
    await views.rows(WORKSPACE_ID, SOURCE_ID, VIEW_ID);

    expect(paramsOf(fetchImpl)).toEqual([
      {},
      { filterProp: 'Due', op: 'is_empty' },
      { filterProp: ' ', op: 'eq', value: '' },
      { offset: '0' },
      { offset: '0' },
    ]);
  });

  it.each([
    ['x', 'x'],
    ['', ''],
    [10, '10'],
    [-1.5, '-1.5'],
    [0, '0'],
    [true, 'true'],
    [false, 'false'],
    [null, 'null'],
  ])('send the filter value %j as text, also in the config of a view', async (value, text) => {
    const page = pageOf([], null);
    const filter = { prop: 'Cost', op: 'eq', value } as const;
    const config = { filters: [filter], sorts: [] };
    const saved = { id: VIEW_ID, dataSourceId: SOURCE_ID, name: 'Open', config, position: 0 };
    const view = () => Response.json(saved);
    const fetchImpl = answering(page, page, page, view, view);
    const { rows, views } = clientWith(fetchImpl);
    await rows.list(WORKSPACE_ID, SOURCE_ID, { filter });
    await rows.listPage(WORKSPACE_ID, SOURCE_ID, { filter });
    await collect(rows.all(WORKSPACE_ID, SOURCE_ID, { filter }));
    const input = { name: 'Open', config };
    await expect(views.create(WORKSPACE_ID, SOURCE_ID, input)).resolves.toEqual(saved);
    await expect(views.update(WORKSPACE_ID, SOURCE_ID, VIEW_ID, input)).resolves.toEqual(saved);

    const params = { filterProp: 'Cost', op: 'eq', value: text };
    expect(paramsOf(fetchImpl).slice(0, 3)).toEqual([
      params,
      { ...params, offset: '0' },
      { ...params, limit: '200', offset: '0' },
    ]);
    const sent = { name: 'Open', config: { filters: [{ ...filter, value: text }], sorts: [] } };
    const bodies = fetchImpl.mock.calls.slice(3).map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies).toEqual([sent, sent]);
  });

  it('leave out a filter value that is undefined', async () => {
    const fetchImpl = answering(pageOf([], null));
    const filter = { prop: 'Due', op: 'is_empty', value: undefined } as const;
    await clientWith(fetchImpl).rows.list(WORKSPACE_ID, SOURCE_ID, { filter });

    expect(paramsOf(fetchImpl)).toEqual([{ filterProp: 'Due', op: 'is_empty' }]);
  });

  const WRONG_FILTERS: readonly unknown[] = [
    null,
    'Name',
    [],
    {},
    { prop: 'Name' },
    { prop: 'Name', value: 'x' },
    { prop: 'Name', op: '' },
    { prop: 'Name', op: null, value: 'x' },
    { prop: 'Name', op: 'bogus' },
    { prop: 'Name', op: 'EQ', value: 'x' },
    { prop: '', op: 'eq', value: 'x' },
    { op: 'eq', value: 'x' },
    { prop: '', op: 'eq', value: null },
    { prop: 'Name', value: 1 },
    { prop: 'Name', op: 'eq', value: Number.NaN },
    { prop: 'Name', op: 'eq', value: Number.POSITIVE_INFINITY },
    { prop: 'Name', op: 'eq', value: ['x'] },
    { prop: 'Name', op: 'eq', value: { text: 'x' } },
    { prop: 'Name', op: 'eq', value: 'x', caseSensitive: true },
  ];
  const WRONG_SORTS: readonly unknown[] = [
    null,
    {},
    { prop: '', order: 'asc' },
    { prop: 'Name' },
    { prop: 'Name', order: '' },
    { prop: 'Name', order: 'sideways' },
    { prop: 'Name', order: 'ASC' },
    { prop: 'Name', order: 'asc', nulls: 'last' },
  ];
  const WRONG_PAGES: readonly unknown[] = [
    { limit: null },
    { limit: '10' },
    { limit: 1.5 },
    { offset: -1 },
    { offset: Number.NaN },
  ];
  const WRONG_QUERIES = [
    null,
    { filters: [] },
    ...WRONG_FILTERS.map((filter) => ({ filter })),
    ...WRONG_SORTS.map((sort) => ({ sort })),
  ];

  it('refuse an incomplete or unknown part before a request', async () => {
    const fetchImpl = answering();
    const { rows, views } = clientWith(fetchImpl);
    const calls = [
      ...[...WRONG_QUERIES, { limit: 1 }].flatMap((query) => [
        () => rows.list(WORKSPACE_ID, SOURCE_ID, query as RowsPageQuery),
        () => collect(rows.all(WORKSPACE_ID, SOURCE_ID, query as RowsPageQuery)),
      ]),
      ...[...WRONG_QUERIES, ...WRONG_PAGES].map(
        (query) => () => rows.listPage(WORKSPACE_ID, SOURCE_ID, query as RowsPageQuery),
      ),
      ...[...WRONG_PAGES, { sort: { prop: 'Name', order: 'asc' } }].map(
        (query) => () => views.rows(WORKSPACE_ID, SOURCE_ID, VIEW_ID, query as RowsPageQuery),
      ),
    ];

    for (const call of calls) {
      const error = await errorOf(call());
      expect(error).toBeInstanceOf(NotNoteError);
      expect(error).toMatchObject({ code: 'invalid_query' });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuse the same filters and sorts in the config of a view', async () => {
    const fetchImpl = answering();
    const { views } = clientWith(fetchImpl);
    const configs = [
      null,
      {},
      { filters: [] },
      { filters: [], sorts: [], search: 'x' },
      ...WRONG_FILTERS.map((filter) => ({ filters: [filter], sorts: [] })),
      ...WRONG_SORTS.map((sort) => ({ filters: [], sorts: [sort] })),
    ];

    for (const config of configs) {
      const input = { name: 'Open', config } as Parameters<typeof views.create>[2];
      for (const call of [
        views.create(WORKSPACE_ID, SOURCE_ID, input),
        views.update(WORKSPACE_ID, SOURCE_ID, VIEW_ID, input),
      ]) {
        await expect(errorOf(call)).resolves.toMatchObject({ code: 'invalid_query' });
      }
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('row values', () => {
  it('accept every value the API stores, and refuse a number that is not finite', async () => {
    const values = '{"a":"","b":-1.5,"c":false,"d":["x","y"],"e":[]}';
    const answer = (text: string) => () => new Response(`{"id":"r","pageId":"p","values":${text}}`);
    const { rows } = clientWith(answering(answer(values), answer('{"a":1e999}')));

    const row = await rows.get(WORKSPACE_ID, SOURCE_ID, 'r');
    expect(row.values).toEqual({ a: '', b: -1.5, c: false, d: ['x', 'y'], e: [] });
    const error = await errorOf(rows.get(WORKSPACE_ID, SOURCE_ID, 'r'));
    expect(error).toMatchObject({ code: 'invalid_response' });
  });
});

describe('constants', () => {
  const source = readFileSync(
    new URL('../../../apps/api/src/database-rows.ts', import.meta.url),
    'utf8',
  );

  function quotedAfter(start: string, end: string): string[] {
    const text = source.split(start)[1]?.split(end)[0] ?? '';
    return text.split("'").filter((_part, index) => index % 2 === 1);
  }

  // The API may be ahead: a new type or operator there gets its typed form in a change of its own.
  it('are property types, operators and orders that the API knows', () => {
    const types = quotedAfter('export const DATABASE_PROPERTY_TYPES = [', ']');
    const ops = quotedAfter('export const ROW_FILTER_OPS = [', ']');
    const orders = quotedAfter('export type RowSortOrder =', ';');

    expect(types).toEqual(expect.arrayContaining([...DATABASE_PROPERTY_TYPES]));
    expect(ops).toEqual(expect.arrayContaining([...ROW_FILTER_OPS]));
    expect(ROW_SORT_ORDERS).toEqual(orders);
  });
});
