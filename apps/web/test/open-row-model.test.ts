import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../src/api.js';
import type {
  DatabaseItemDto,
  DatabaseRowDto,
  DatabaseRowsPage,
  DatabaseViewConfigDto,
} from '../src/database-client.js';
import {
  ROW_PAGE_NOT_OPENED,
  isRowGone,
  locateRow,
  neighbourRows,
  openRowAsFullPage,
} from '../src/open-row-model.js';
import type { RowHost } from '../src/open-row-model.js';

const row = (id: string): DatabaseRowDto => ({ id, pageId: `page-${id}`, values: {} });
const [a, b, c] = [row('a'), row('b'), row('c')];

describe('neighbourRows', () => {
  it('follows the order of the table and ends at its edges', () => {
    expect(neighbourRows([a, b, c], 'b', 0)).toEqual({ previous: a, next: c });
    expect(neighbourRows([a, b, c], 'a', 0)).toEqual({ previous: null, next: b });
    expect(neighbourRows([a, b, c], 'c', 0)).toEqual({ previous: b, next: null });
  });

  it('continues from the last place of a row that left the table', () => {
    expect(neighbourRows([a, c], 'b', 1)).toEqual({ previous: a, next: c });
    expect(neighbourRows([b, c], 'a', 0)).toEqual({ previous: null, next: b });
    expect(neighbourRows([a], 'c', 2)).toEqual({ previous: a, next: null });
    expect(neighbourRows([], 'a', 0)).toEqual({ previous: null, next: null });
  });
});

describe('isRowGone', () => {
  it('needs a refusal by the API', () => {
    expect(isRowGone(new ApiClientError('x', 404, 'row_not_found'))).toBe(true);
    expect(isRowGone(new ApiClientError('x', 403, 'forbidden'))).toBe(true);
    expect(isRowGone(new ApiClientError('x', 404, null))).toBe(false);
    expect(isRowGone(new ApiClientError('x', 503, 'row_not_found'))).toBe(false);
    expect(isRowGone(new Error('x'))).toBe(false);
  });
});

function fakeClient(pages: ReadonlyMap<string, readonly DatabaseRowsPage[]>) {
  const asked: { readonly dsId: string; readonly offset: number; readonly filter: unknown }[] = [];
  const databases = [...pages.keys()].map((dataSourceId): DatabaseItemDto => ({
    id: `db-${dataSourceId}`,
    dataSourceId,
    title: dataSourceId,
    properties: [
      { name: 'Notes', type: 'text', position: 0 },
      { name: 'Name', type: 'title', position: 1 },
    ],
  }));
  return {
    asked,
    client: {
      listDatabases: () => Promise.resolve(databases),
      queryRowsPage: (
        dsId: string,
        config: DatabaseViewConfigDto,
        { offset }: { readonly offset: number },
      ) => {
        asked.push({ dsId, offset, filter: config.filters[0] });
        return Promise.resolve(pages.get(dsId)?.[offset / 200] ?? { rows: [], nextOffset: null });
      },
    },
  };
}

describe('locateRow', () => {
  it('compares the page and not the title, over all pages of rows', async () => {
    const { client, asked } = fakeClient(
      new Map([
        ['one', [{ rows: [a], nextOffset: null }]],
        [
          'two',
          [
            { rows: [b], nextOffset: 200 },
            { rows: [c], nextOffset: null },
          ],
        ],
        ['three', []],
      ]),
    );
    const found = await locateRow(client, { id: 'page-c', title: 'Same' }, () => true);
    expect(found).toEqual({ dataSourceId: 'two', row: c });
    const filter = { prop: 'Name', op: 'eq', value: 'Same' };
    expect(asked).toEqual([
      { dsId: 'one', offset: 0, filter },
      { dsId: 'two', offset: 0, filter },
      { dsId: 'two', offset: 200, filter },
    ]);
  });

  it('finds a row without a title', async () => {
    const { client, asked } = fakeClient(new Map([['one', [{ rows: [a], nextOffset: null }]]]));
    const found = await locateRow(client, { id: 'page-a', title: '' }, () => true);
    expect(found?.row).toBe(a);
    expect(asked[0]?.filter).toEqual({ prop: 'Name', op: 'is_empty' });
  });

  it('stops when nobody waits for the answer', async () => {
    const { client, asked } = fakeClient(new Map([['one', [{ rows: [a], nextOffset: null }]]]));
    expect(await locateRow(client, { id: 'page-a', title: '' }, () => false)).toBeNull();
    expect(asked).toEqual([]);
  });
});

describe('openRowAsFullPage', () => {
  const hostWith = (onOpenPage: RowHost['onOpenPage']): RowHost => ({
    sideSlot: null,
    page: null,
    onOpenPage,
    onAccessEnded: () => undefined,
    onTitle: () => undefined,
  });
  const located = { dataSourceId: 'ds-1', row: a };

  it('shows PAGE_NOT_OPENED when no host exists instead of returning silently', async () => {
    const events: string[] = [];
    await openRowAsFullPage({
      host: undefined,
      located,
      isWanted: () => true,
      onOpened: () => events.push('opened'),
      onNotOpened: (message) => events.push(message),
    });
    expect(events).toEqual([ROW_PAGE_NOT_OPENED]);
  });

  it('shows PAGE_NOT_OPENED when the host resolves false or rejects, unless no longer wanted', async () => {
    for (const behavior of ['false', 'reject'] as const) {
      const events: string[] = [];
      await openRowAsFullPage({
        host: hostWith(async () => {
          if (behavior === 'reject') throw new Error('network down');
          return false;
        }),
        located,
        isWanted: () => true,
        onOpened: () => events.push('opened'),
        onNotOpened: (message) => events.push(message),
      });
      expect(events).toEqual([ROW_PAGE_NOT_OPENED]);
    }

    const staleEvents: string[] = [];
    await openRowAsFullPage({
      host: hostWith(async () => {
        throw new Error('late failure');
      }),
      located,
      isWanted: () => false,
      onOpened: () => staleEvents.push('opened'),
      onNotOpened: (message) => staleEvents.push(message),
    });
    expect(staleEvents).toEqual([]);
  });

  it('closes the row panel only after the page actually opened', async () => {
    const events: string[] = [];
    await openRowAsFullPage({
      host: hostWith(async (_row, isWanted) => isWanted()),
      located,
      isWanted: () => true,
      onOpened: () => events.push('opened'),
      onNotOpened: (message) => events.push(message),
    });
    expect(events).toEqual(['opened']);
  });
});
