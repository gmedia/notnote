import { describe, expect, it } from 'vitest';
import { loadAllRows } from '../src/index.js';
import type { DatabaseRowDto, DatabaseRowsPage, RowsPageRequest } from '../src/index.js';

const row = (id: string, name = id): DatabaseRowDto => ({
  id,
  pageId: `page-${id}`,
  values: { Name: name },
});

function pagesOf(...pages: readonly DatabaseRowsPage[]) {
  const requests: RowsPageRequest[] = [];
  const loadPage = (request: RowsPageRequest): Promise<DatabaseRowsPage> => {
    const page = pages[requests.length];
    requests.push(request);
    return page === undefined ? Promise.reject(new Error('No page')) : Promise.resolve(page);
  };
  return { requests, loadPage };
}

describe('loadAllRows', () => {
  it('follows the returned offsets, keeps the order and returns a repeated row once', async () => {
    const { requests, loadPage } = pagesOf(
      { rows: [row('b'), row('a')], nextOffset: 200 },
      { rows: [row('a', 'again'), row('c')], nextOffset: 203 },
      { rows: [], nextOffset: null },
    );
    const progress: number[] = [];
    const rows = await loadAllRows(loadPage, new AbortController().signal, (n) => progress.push(n));
    expect(rows).toEqual([row('b'), row('a'), row('c')]);
    expect(progress).toEqual([2, 3, 3]);
    expect(requests).toEqual([
      { limit: 200, offset: 0 },
      { limit: 200, offset: 200 },
      { limit: 200, offset: 203 },
    ]);
  });

  it('returns no rows for an empty table', async () => {
    const { loadPage } = pagesOf({ rows: [], nextOffset: null });
    expect(await loadAllRows(loadPage, new AbortController().signal, () => {})).toEqual([]);
  });

  it('stops without progress when it was cancelled during a request', async () => {
    const { requests, loadPage } = pagesOf({ rows: [row('a')], nextOffset: 200 });
    const run = new AbortController();
    const progress: number[] = [];
    const result = loadAllRows(loadPage, run.signal, (n) => progress.push(n));
    run.abort();
    expect(await result).toBeNull();
    expect(progress).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it('passes on the error of a later page', async () => {
    const { loadPage } = pagesOf({ rows: [row('a')], nextOffset: 200 });
    const result = loadAllRows(loadPage, new AbortController().signal, () => {});
    await expect(result).rejects.toThrow('No page');
  });

  it('rejects a next page that does not move forward instead of loading forever', async () => {
    const { requests, loadPage } = pagesOf({ rows: [row('a')], nextOffset: 0 });
    const result = loadAllRows(loadPage, new AbortController().signal, () => {});
    await expect(result).rejects.toMatchObject({ code: 'invalid_response' });
    expect(requests).toHaveLength(1);
  });
});
