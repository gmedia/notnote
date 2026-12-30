import { readFileSync } from 'node:fs';
import { NotNoteError } from '@notnote/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  createClient,
  NotNoteHttpError,
  type NotNoteClient,
  type RowsConfigPageQuery,
  type RowUpdate,
} from '../src/index';

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
const SOURCE_ID = '55555555-5555-4555-8555-555555555555';
const MOST_ITEMS = 50;

function pageOf(ids: readonly string[], nextOffset: number | null): () => Response {
  const rows = ids.map((id) => ({ id, pageId: `page-of-${id}`, values: { Name: id } }));
  return () => Response.json({ rows, nextOffset });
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

function bodiesOf(fetchImpl: ReturnType<typeof answering>): unknown[] {
  return fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
}

function updatesOf(count: number): RowUpdate[] {
  return Array.from({ length: count }, (_item, index) => ({
    rowId: `row-${index}`,
    values: { Name: 'x' },
  }));
}

/** The two bulk changes, each with `rowIds` as its items. */
function bulkCalls({ rows }: NotNoteClient, rowIds: readonly string[]) {
  const items = rowIds.map((rowId) => ({ rowId, values: { Name: 'x' } }));
  return [
    () => rows.updateMany(WORKSPACE_ID, SOURCE_ID, items),
    () => rows.deleteMany(WORKSPACE_ID, SOURCE_ID, rowIds),
  ];
}

describe('rows.queryAll', () => {
  it('reads all pages with the same filters and sorts and yields a repeated row once', async () => {
    const fetchImpl = answering(
      pageOf(['a', 'b'], 200),
      pageOf(['b', 'c'], 400),
      pageOf(['d'], null),
    );
    const query = {
      filters: [{ prop: 'Cost', op: 'gte', value: 10 }],
      sorts: [{ prop: 'Name', order: 'desc' }],
    } as const;
    const rows = clientWith(fetchImpl).rows.queryAll(WORKSPACE_ID, SOURCE_ID, query);
    expect(fetchImpl).not.toHaveBeenCalled();

    const ids: string[] = [];
    for await (const { id } of rows) {
      ids.push(id);
    }
    expect(ids).toEqual(['a', 'b', 'c', 'd']);
    const sent = { filters: [{ prop: 'Cost', op: 'gte', value: '10' }], sorts: query.sorts };
    expect(bodiesOf(fetchImpl)).toEqual(
      [0, 200, 400].map((offset) => ({ ...sent, limit: 200, offset })),
    );
  });

  it('loads a page only when needed and stops with the reason of the signal', async () => {
    const reason = new Error('the caller stopped');
    const controller = new AbortController();
    const { signal } = controller;
    const fetchImpl = answering(pageOf(['a', 'b'], 200), pageOf(['c'], null));
    const rows = clientWith(fetchImpl).rows.queryAll(WORKSPACE_ID, SOURCE_ID, {}, { signal });

    await expect(rows.next()).resolves.toMatchObject({ value: { id: 'a' } });
    controller.abort(reason);
    await expect(errorOf(rows.next())).resolves.toBe(reason);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses a nextOffset that does not grow', async () => {
    const fetchImpl = answering(pageOf([], 200), pageOf([], 200));
    const rows = clientWith(fetchImpl).rows.queryAll(WORKSPACE_ID, SOURCE_ID);

    await expect(errorOf(rows.next())).resolves.toMatchObject({
      code: 'invalid_response',
      message: 'rows.queryAll received a nextOffset that does not grow',
    });
  });
});

describe('rows.query and rows.count', () => {
  it('send only what the caller gave', async () => {
    const count = () => Response.json({ count: 0 });
    const fetchImpl = answering(pageOf([], null), pageOf([], null), count, count);
    const { rows } = clientWith(fetchImpl);
    const filters = [
      { prop: 'Done', op: 'eq', value: false },
      { prop: 'Due', op: 'is_empty', value: undefined },
    ] as const;
    await rows.query(WORKSPACE_ID, SOURCE_ID);
    await rows.query(WORKSPACE_ID, SOURCE_ID, { filters, sorts: undefined, limit: 5 });
    await rows.count(WORKSPACE_ID, SOURCE_ID);
    await rows.count(WORKSPACE_ID, SOURCE_ID, { filters });

    const sent = [
      { prop: 'Done', op: 'eq', value: 'false' },
      { prop: 'Due', op: 'is_empty' },
    ];
    expect(bodiesOf(fetchImpl)).toEqual([{}, { filters: sent, limit: 5 }, {}, { filters: sent }]);
  });

  it('refuse an incomplete or unknown part before a request', async () => {
    const fetchImpl = answering();
    const { rows } = clientWith(fetchImpl);
    const wrong: readonly unknown[] = [
      null,
      [],
      { filter: { prop: 'Name', op: 'is_empty' } },
      { filters: null },
      { filters: { prop: 'Name', op: 'is_empty' } },
      { filters: [{ prop: 'Name', op: 'bogus' }] },
      { filters: [{ prop: 'Name', op: 'eq', value: Number.NaN }] },
    ];
    const wrongSorts: readonly unknown[] = [
      { sorts: 'Name' },
      { sorts: [{ prop: 'Name', order: 'up' }] },
    ];
    const wrongPages: readonly unknown[] = [{ limit: '5' }, { limit: 1.5 }, { offset: -1 }];
    const calls = [
      ...[...wrong, ...wrongSorts, ...wrongPages].map(
        (query) => () => rows.query(WORKSPACE_ID, SOURCE_ID, query as RowsConfigPageQuery),
      ),
      ...[...wrong, ...wrongSorts, { limit: 5 }, { offset: 0 }].map(
        (query) => () =>
          rows.queryAll(WORKSPACE_ID, SOURCE_ID, query as RowsConfigPageQuery).next(),
      ),
      ...[...wrong, { sorts: [] }, { limit: 5 }].map(
        (query) => () => rows.count(WORKSPACE_ID, SOURCE_ID, query as RowsConfigPageQuery),
      ),
    ];

    for (const call of calls) {
      await expect(errorOf(call())).resolves.toMatchObject({ code: 'invalid_query' });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('do not make client.request repeat a POST', async () => {
    const fetchImpl = answering(() => new Response(null, { status: 503 }));
    const client = clientWith(fetchImpl);
    const path = `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/rows/query`;
    const request = client.request(path, { method: 'POST', json: {}, maxRetries: 3 });

    await expect(errorOf(request)).resolves.toMatchObject({ code: 'http_error' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('bulk changes', () => {
  it('send at most as many items as the API allows', async () => {
    const source = readFileSync(
      new URL('../../../apps/api/src/database-rows.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain(`export const BULK_ROWS_MAX_ITEMS = ${MOST_ITEMS};`);

    const fetchImpl = answering(
      () => Response.json({ rows: [] }),
      () => new Response(null, { status: 204 }),
    );
    const client = clientWith(fetchImpl);
    const rowIds = updatesOf(MOST_ITEMS).map(({ rowId }) => rowId);
    for (const call of bulkCalls(client, rowIds)) {
      await call();
    }
    expect(bodiesOf(fetchImpl)).toEqual([{ items: updatesOf(MOST_ITEMS) }, { rowIds }]);

    for (const call of bulkCalls(client, [...rowIds, 'one-more'])) {
      const error = await errorOf(call());
      expect(error).toBeInstanceOf(NotNoteError);
      expect(error).toMatchObject({ code: 'invalid_input' });
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('tell the index of the item that the API refused, and keep the response readable', async () => {
    const answer = { error: { code: 'row_not_found', message: 'Row not found', index: 1 } };
    const refused = () => Response.json(answer, { status: 404 });
    for (const call of bulkCalls(clientWith(answering(refused, refused)), ['a', 'b'])) {
      const error = await errorOf(call());
      if (!(error instanceof NotNoteHttpError)) {
        throw new Error('expected a NotNoteHttpError');
      }
      expect(error).toMatchObject({ code: 'http_error', status: 404, index: 1 });
      expect(error.message).toContain('index 1');
      await expect(error.cause.json()).resolves.toEqual(answer);
    }
  });

  it.each([
    'not JSON',
    'null',
    '{"error":"forbidden"}',
    '{"error":{"code":"invalid_body"}}',
    '{"error":{"index":"1"}}',
    '{"error":{"index":-1}}',
    '{"error":{"index":0.5}}',
  ])('have no index when the API names no item: %s', async (body) => {
    const refused = () => new Response(body, { status: 403 });
    for (const call of bulkCalls(clientWith(answering(refused, refused)), ['a'])) {
      const error = await errorOf(call());
      expect(error).toMatchObject({ code: 'http_error', status: 403 });
      expect(error).not.toHaveProperty('index');
    }
  });

  it('tell the index of an ID that is refused before a request', async () => {
    const fetchImpl = answering();
    for (const call of bulkCalls(clientWith(fetchImpl), ['a', 'b', '../c'])) {
      await expect(errorOf(call())).resolves.toMatchObject({ code: 'invalid_id', index: 2 });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('keep the time limit while the body of an error is read', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const body = new ReadableStream({
        start: (controller) => {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
        },
      });
      return new Response(body, { status: 409 });
    });
    const { rows } = clientWith(fetchImpl);
    const call = rows.deleteMany(WORKSPACE_ID, SOURCE_ID, ['a'], { timeoutMs: 20 });

    await expect(errorOf(call)).resolves.toMatchObject({ code: 'timeout' });
  });
});
