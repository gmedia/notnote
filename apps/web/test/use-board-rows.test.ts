// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { useBoardRows } from '../src/use-board-rows.js';
import type { UseBoardRowsArgs } from '../src/use-board-rows.js';
import type { DatabaseRowsPage, DatabaseViewDto, RowFilterParams } from '../src/database-client.js';
import type { RowsClient, RowsSource } from '../src/rows-source.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type PageCall = {
  readonly kind: 'list' | 'view' | 'query';
  readonly dsId: string;
  readonly key: string;
  readonly offset: number;
  readonly limit: number;
  readonly gate: { promise: Promise<DatabaseRowsPage>; resolve: (value: DatabaseRowsPage) => void };
};

function pageOf(count: number, startId: number, nextOffset: number | null): DatabaseRowsPage {
  return {
    rows: Array.from({ length: count }, (_, index) => {
      const n = startId + index;
      return { id: `row-${n}`, pageId: `page-${n}`, values: { Name: `Row ${n}` } };
    }),
    nextOffset,
  };
}

function fakeClient(): { client: RowsClient; calls: PageCall[] } {
  const calls: PageCall[] = [];
  const record = (
    kind: PageCall['kind'],
    dsId: string,
    key: string,
    page: { limit: number; offset: number },
  ): Promise<DatabaseRowsPage> => {
    let resolve: (value: DatabaseRowsPage) => void = () => undefined;
    const promise = new Promise<DatabaseRowsPage>((res) => {
      resolve = res;
    });
    calls.push({
      kind,
      dsId,
      key,
      limit: page.limit,
      offset: page.offset,
      gate: { promise, resolve },
    });
    return promise;
  };
  return {
    calls,
    client: {
      listRows: (dsId: string, params: RowFilterParams | undefined) =>
        record('list', dsId, JSON.stringify(params ?? {}), { limit: 0, offset: 0 }).then(
          (page) => page.rows,
        ),
      listRowsPage: (
        dsId: string,
        params: RowFilterParams | undefined,
        page: { limit: number; offset: number },
      ) => record('list', dsId, JSON.stringify(params ?? {}), page),
      listViewRowsPage: (dsId: string, viewId: string, page: { limit: number; offset: number }) =>
        record('view', dsId, viewId, page),
      queryRowsPage: (
        dsId: string,
        config: { filters: readonly unknown[] },
        page: { limit: number; offset: number },
      ) => record('query', dsId, JSON.stringify(config.filters), page),
    },
  };
}

type HookResult = ReturnType<typeof useBoardRows>;

function Probe({ args }: { readonly args: UseBoardRowsArgs }): null {
  const result = useBoardRows(args);
  latest = result;
  return null;
}

let latest: HookResult | undefined;
let root: Root | undefined;
let container: HTMLDivElement | undefined;

async function flush(turns = 3): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    });
  }
}

async function mountWith(args: UseBoardRowsArgs): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(h(Probe, { args }));
  });
  await flush(1);
}

async function updateWith(args: UseBoardRowsArgs): Promise<void> {
  await act(async () => {
    root?.render(h(Probe, { args }));
  });
  await flush(1);
}

afterEach(async () => {
  if (root !== undefined) {
    await act(async () => {
      root?.unmount();
    });
  }
  container?.remove();
  root = undefined;
  container = undefined;
  latest = undefined;
});

function baseArgs(overrides: Partial<UseBoardRowsArgs> = {}): UseBoardRowsArgs {
  return {
    active: true,
    dataSourceId: 'ds-1',
    scopeKey: '["alice","ws-1","ds-1"]',
    source: {},
    sourceKey: 'empty',
    refreshSeq: 0,
    listDatabasesLoading: false,
    client: fakeClient().client,
    ...overrides,
  };
}

describe('useBoardRows paging and late responses', () => {
  it('loads pages of 200, reports more rows, and loads them on demand', async () => {
    const { client, calls } = fakeClient();
    const args = baseArgs({ client });
    await mountWith(args);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ dsId: 'ds-1', offset: 0 });
    expect(latest?.boardStatus).toBe('loading');

    calls[0]?.gate.resolve(pageOf(200, 0, 200));
    await flush(2);
    expect(latest?.boardStatus).toBe('ready');
    expect(latest?.boardRows).toHaveLength(200);
    expect(latest?.boardHasMore).toBe(true);

    await act(async () => {
      latest?.loadMoreBoardRows();
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ limit: 200, offset: 200 });
    expect(latest?.boardLoadingMore).toBe(true);

    calls[1]?.gate.resolve(pageOf(50, 200, null));
    await flush(2);
    expect(latest?.boardRows).toHaveLength(250);
    expect(latest?.boardHasMore).toBe(false);
    expect(latest?.boardLoadingMore).toBe(false);
  });

  it('never applies a late response from a previous view or source', async () => {
    const { client, calls } = fakeClient();
    const viewA: DatabaseViewDto = {
      id: 'view-a',
      dataSourceId: 'ds-1',
      name: 'A',
      config: { filters: [{ prop: 'Owner', op: 'eq', value: 'Ann' }], sorts: [] },
      position: 1,
    };
    const sourceA: RowsSource = { view: viewA };
    const argsA = baseArgs({ client, source: sourceA, sourceKey: 'source-a' });
    await mountWith(argsA);

    const viewB: DatabaseViewDto = {
      ...viewA,
      id: 'view-b',
      name: 'B',
      config: { filters: [{ prop: 'Owner', op: 'eq', value: 'Bob' }], sorts: [] },
    };
    const argsB = baseArgs({ client, source: { view: viewB }, sourceKey: 'source-b' });
    await updateWith(argsB);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.kind).toBe('view');
    expect(calls[0]?.key).toBe('view-a');
    expect(calls[1]?.key).toBe('view-b');

    calls[1]?.gate.resolve(pageOf(1, 50, null));
    await flush(2);
    expect(latest?.boardStatus).toBe('ready');
    expect(latest?.boardRows.map((row) => row.id)).toEqual(['row-50']);

    calls[0]?.gate.resolve(pageOf(3, 0, 200));
    await flush(2);
    expect(latest?.boardRows.map((row) => row.id)).toEqual(['row-50']);
    expect(latest?.boardHasMore).toBe(false);
  });

  it('ignores a late load-more page after the database changes', async () => {
    const { client, calls } = fakeClient();
    const args1 = baseArgs({ client });
    await mountWith(args1);
    calls[0]?.gate.resolve(pageOf(200, 0, 200));
    await flush(2);

    await act(async () => {
      latest?.loadMoreBoardRows();
    });
    expect(calls).toHaveLength(2);

    const args2 = baseArgs({
      client,
      dataSourceId: 'ds-2',
      scopeKey: '["alice","ws-1","ds-2"]',
    });
    await updateWith(args2);
    calls[2]?.gate.resolve(pageOf(2, 900, null));
    await flush(2);
    expect(latest?.boardRows.map((row) => row.id)).toEqual(['row-900', 'row-901']);

    calls[1]?.gate.resolve(pageOf(50, 200, null));
    await flush(2);
    expect(latest?.boardRows.map((row) => row.id)).toEqual(['row-900', 'row-901']);
  });

  it('keeps the offset and sets boardMoreError on non-advancing or malformed nextOffset and can retry', async () => {
    const { client, calls } = fakeClient();
    await mountWith(baseArgs({ client }));
    calls[0]?.gate.resolve(pageOf(200, 0, 200));
    await flush(2);
    expect(latest?.boardHasMore).toBe(true);
    expect(latest?.boardMoreError).toBeNull();

    await act(async () => {
      latest?.loadMoreBoardRows();
    });
    calls[1]?.gate.resolve(pageOf(5, 200, 200));
    await flush(2);
    expect(latest?.boardStatus).toBe('ready');
    expect(latest?.boardHasMore).toBe(true);
    expect(latest?.boardLoadingMore).toBe(false);
    expect(latest?.boardMoreError).toContain('invalid next page offset');
    expect(latest?.boardRows).toHaveLength(205);

    await act(async () => {
      latest?.loadMoreBoardRows();
    });
    expect(calls).toHaveLength(3);
    expect(calls[2]).toMatchObject({ limit: 200, offset: 200 });
    calls[2]?.gate.resolve(pageOf(3, 300, 100));
    await flush(2);
    expect(latest?.boardHasMore).toBe(true);
    expect(latest?.boardLoadingMore).toBe(false);
    expect(latest?.boardMoreError).toContain('invalid next page offset');

    await act(async () => {
      latest?.loadMoreBoardRows();
    });
    expect(calls).toHaveLength(4);
    expect(calls[3]).toMatchObject({ limit: 200, offset: 200 });
    calls[3]?.gate.resolve(pageOf(2, 310, 200.5));
    await flush(2);
    expect(latest?.boardHasMore).toBe(true);
    expect(latest?.boardMoreError).not.toBeNull();

    await act(async () => {
      latest?.loadMoreBoardRows();
    });
    expect(calls).toHaveLength(5);
    expect(calls[4]).toMatchObject({ limit: 200, offset: 200 });
    calls[4]?.gate.resolve(pageOf(5, 600, null));
    await flush(2);
    expect(latest?.boardHasMore).toBe(false);
    expect(latest?.boardMoreError).toBeNull();
    expect(latest?.boardLoadingMore).toBe(false);
    expect(latest?.boardRows).toHaveLength(215);
  });

  it('reconciles local additions against authoritative refreshes and drops deleted or filtered-out rows', async () => {
    const { client, calls } = fakeClient();
    await mountWith(baseArgs({ client }));
    calls[0]?.gate.resolve(pageOf(2, 0, null));
    await flush(2);

    const deletedLocally = { id: 'local-del', pageId: 'p-del', values: { Name: 'Deleted local' } };
    const filteredLocally = { id: 'local-filter', pageId: 'p-f', values: { Name: 'Filtered' } };
    await act(async () => {
      latest?.addLocalBoardRow(deletedLocally);
      latest?.addLocalBoardRow(filteredLocally);
    });
    expect(latest?.boardRows.map((row) => row.id)).toEqual([
      'row-0',
      'row-1',
      'local-del',
      'local-filter',
    ]);

    await updateWith(baseArgs({ client, refreshSeq: 1 }));
    expect(calls).toHaveLength(2);
    calls[1]?.gate.resolve({
      rows: [...pageOf(2, 0, null).rows, filteredLocally],
      nextOffset: null,
    });
    await flush(2);
    expect(latest?.boardRows.map((row) => row.id)).toEqual(['row-0', 'row-1', 'local-filter']);

    await updateWith(baseArgs({ client, refreshSeq: 2 }));
    calls[2]?.gate.resolve({
      rows: pageOf(2, 0, null).rows.map((row) =>
        row.id === 'row-0' ? { ...row, values: { Name: 'Updated server name' } } : row,
      ),
      nextOffset: null,
    });
    await flush(2);
    expect(latest?.boardRows.map((row) => row.id)).toEqual(['row-0', 'row-1']);
    expect(latest?.boardRows[0]?.values['Name']).toBe('Updated server name');
  });

  it('preserves only local rows added during an in-flight request until the next refresh reconciles them', async () => {
    const { client, calls } = fakeClient();
    await mountWith(baseArgs({ client }));
    calls[0]?.gate.resolve(pageOf(2, 0, null));
    await flush(2);

    await updateWith(baseArgs({ client, refreshSeq: 1 }));
    expect(calls).toHaveLength(2);

    const createdMidLoad = { id: 'local-mid', pageId: 'p-mid', values: { Name: 'Mid-flight' } };
    await act(async () => {
      latest?.addLocalBoardRow(createdMidLoad);
    });
    calls[1]?.gate.resolve(pageOf(2, 0, null));
    await flush(2);
    expect(latest?.boardRows.map((row) => row.id)).toEqual(['row-0', 'row-1', 'local-mid']);

    await updateWith(baseArgs({ client, refreshSeq: 2 }));
    calls[2]?.gate.resolve(pageOf(2, 0, null));
    await flush(2);
    expect(latest?.boardRows.map((row) => row.id)).toEqual(['row-0', 'row-1']);

    await act(async () => {
      latest?.addLocalBoardRow(createdMidLoad);
    });
    await updateWith(baseArgs({ client, refreshSeq: 3, sourceKey: 'other-source', source: {} }));
    expect(calls).toHaveLength(4);
    calls[3]?.gate.resolve(pageOf(1, 50, null));
    await flush(2);
    expect(latest?.boardRows.map((row) => row.id)).toEqual(['row-50']);
  });
});
