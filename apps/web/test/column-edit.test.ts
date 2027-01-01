import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../src/api.js';
import {
  changeDrafts,
  changeFilter,
  changeLines,
  changeProperties,
  changeRows,
  changeRowsSource,
  changeViews,
  requestColumnChange,
  validateColumnRename,
} from '../src/column-edit.js';
import { createDatabaseClient } from '../src/database-client.js';
import type {
  DatabaseItemDto,
  DatabasePropertyDto,
  DatabaseViewDto,
} from '../src/database-client.js';
import { firstRowsPaging } from '../src/rows-paging.js';
import type { RowsSource } from '../src/rows-source.js';
import { NO_LINES, linesStatus } from '../src/view-lines.js';
import type { ViewLines } from '../src/view-lines.js';

const COLUMNS: readonly DatabasePropertyDto[] = [
  { name: 'Name', type: 'title', position: 0 },
  { name: 'Notes', type: 'text', position: 1 },
  { name: 'Score', type: 'number', position: 2 },
];
const RENAME = { from: 'Notes', to: 'Text' };
const DELETION = { from: 'Notes', to: null };
const FILTER = {
  filterProp: 'Notes',
  op: 'contains',
  value: 'Notes',
  sortProp: 'Notes',
  order: 'desc',
} as const;
const VIEW: DatabaseViewDto = {
  id: 'view',
  dataSourceId: 'ds',
  name: 'Notes',
  config: {
    filters: [
      { prop: 'Notes', op: 'eq', value: 'Notes' },
      { prop: 'Score', op: 'gt', value: '1' },
      { prop: 'Notes', op: 'is_not_empty' },
    ],
    sorts: [
      { prop: 'Name', order: 'asc' },
      { prop: 'Notes', order: 'desc' },
    ],
  },
  position: 0,
};

describe('renameProperty and deleteProperty', () => {
  function makeClient(response: () => Response) {
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(response()));
    const client = createDatabaseClient({ workspaceId: 'ws/1', subject: 'alice', fetchImpl });
    return { client, fetchImpl };
  }
  const path = '/v1/workspaces/ws%2F1/data-sources/ds%2F1/properties/a%2Fb%20%25';
  const column = { name: 'New', type: 'text', position: 1 };

  it('PATCHes only the new name to the path that is encoded once', async () => {
    const { client, fetchImpl } = makeClient(() => Response.json({ ...column, extra: 1 }));
    expect(await client.renameProperty('ds/1', 'a/b %', 'New')).toEqual(column);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe(path);
    expect(init?.method).toBe('PATCH');
    expect(JSON.parse(String(init?.body))).toEqual({ name: 'New' });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer stub:alice');
  });

  it('DELETEs the same path without a body', async () => {
    const { client, fetchImpl } = makeClient(() => new Response(null, { status: 204 }));
    expect(await client.deleteProperty('ds/1', 'a/b %')).toBeUndefined();
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe(path);
    expect(init?.method).toBe('DELETE');
    expect(init?.body).toBeUndefined();
  });

  it.each([null, {}, { name: 'New', type: 'text' }, { ...column, type: 'mystery' }])(
    'rejects the invalid column %j',
    async (payload) => {
      const { client } = makeClient(() => Response.json(payload));
      await expect(client.renameProperty('ds', 'Old', 'New')).rejects.toMatchObject({
        code: 'invalid_response',
      });
    },
  );

  it('rejects an unexpected status of a deletion', async () => {
    const { client } = makeClient(() => new Response('', { status: 202 }));
    await expect(client.deleteProperty('ds', 'Old')).rejects.toMatchObject({
      status: 202,
      code: 'invalid_response',
    });
  });

  it('keeps the status, code and message of an API error', async () => {
    const error = { code: 'property_in_use', message: 'Used' };
    const { client } = makeClient(() => Response.json({ error }, { status: 409 }));
    const expected = { status: 409, code: 'property_in_use', message: 'Used' };
    await expect(client.renameProperty('ds', 'Old', 'New')).rejects.toMatchObject(expected);
    await expect(client.deleteProperty('ds', 'Old')).rejects.toMatchObject(expected);
  });

  it.each(['.', '..'])('sends nothing for the name "%s", which no URL can hold', async (name) => {
    const { client, fetchImpl } = makeClient(() => Response.json(column));
    const expected = { code: 'unsupported_name' };
    await expect(client.renameProperty('ds', name, 'New')).rejects.toMatchObject(expected);
    await expect(client.deleteProperty('ds', name)).rejects.toMatchObject(expected);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('validateColumnRename', () => {
  it('trims the name and rejects an empty or unchanged one', () => {
    expect(validateColumnRename('Notes', '  Text ')).toEqual({ ok: true, name: 'Text' });
    expect(validateColumnRename('Notes', 'notes')).toEqual({ ok: true, name: 'notes' });
    expect(validateColumnRename('Notes', ' \t')).toMatchObject({ ok: false });
    expect(validateColumnRename('Notes', ' Notes ')).toMatchObject({ ok: false });
  });
});

describe('a column change in the state of the table', () => {
  it('renames or removes the column', () => {
    const renamed = changeProperties(COLUMNS, RENAME);
    expect(renamed).toEqual([COLUMNS[0], { ...COLUMNS[1], name: 'Text' }, COLUMNS[2]]);
    expect(changeProperties(COLUMNS, DELETION)).toEqual([COLUMNS[0], COLUMNS[2]]);
  });

  it('replaces an outdated column that still has the new name', () => {
    const renamed = changeProperties(COLUMNS, { from: 'Notes', to: 'Score' });
    expect(renamed).toEqual([COLUMNS[0], { ...COLUMNS[1], name: 'Score' }]);
  });

  it('moves the values of all rows and keeps rows that already use the new name', () => {
    const rows = [
      { id: '1', pageId: 'p1', values: { Name: 'A', Notes: 'x' } },
      { id: '2', pageId: 'p2', values: { Name: 'B' } },
      { id: '3', pageId: 'p3', values: { Name: 'C', Text: 'new' } },
    ];
    expect(changeRows(rows, RENAME).map((row) => row.values)).toEqual([
      { Name: 'A', Text: 'x' },
      { Name: 'B' },
      { Name: 'C', Text: 'new' },
    ]);
    expect(changeRows(rows, DELETION)[0]).toEqual({ id: '1', pageId: 'p1', values: { Name: 'A' } });
    expect(rows[0]?.values).toEqual({ Name: 'A', Notes: 'x' });
  });

  it('keeps every draft under the new name and drops only the draft of a deleted column', () => {
    const drafts = new Map<string, string | boolean>([
      ['Notes', 'typed'],
      ['Done', true],
    ]);
    expect([...changeDrafts(drafts, RENAME)]).toEqual([
      ['Text', 'typed'],
      ['Done', true],
    ]);
    expect([...changeDrafts(drafts, DELETION)]).toEqual([['Done', true]]);
    expect([...changeDrafts(drafts, { from: 'Notes', to: 'Notes' })]).toEqual([...drafts]);
  });

  it('renames the filter and the sort but not their values', () => {
    expect(changeFilter(FILTER, RENAME)).toEqual({
      ...FILTER,
      filterProp: 'Text',
      sortProp: 'Text',
    });
    expect(changeFilter(FILTER, { from: 'Score', to: 'Points' })).toEqual(FILTER);
  });

  it('resets only the part that used a deleted column', () => {
    expect(changeFilter({ ...FILTER, sortProp: 'Score' }, DELETION)).toEqual({
      filterProp: '',
      op: 'eq',
      value: '',
      sortProp: 'Score',
      order: 'desc',
    });
    expect(changeFilter({ ...FILTER, filterProp: 'Score' }, DELETION)).toEqual({
      ...FILTER,
      filterProp: 'Score',
      sortProp: '',
      order: 'asc',
    });
  });

  it('renames every filter and sort of the views and leaves views alone after a deletion', () => {
    expect(changeViews([VIEW], RENAME)).toEqual([
      {
        ...VIEW,
        config: {
          filters: [
            { prop: 'Text', op: 'eq', value: 'Notes' },
            { prop: 'Score', op: 'gt', value: '1' },
            { prop: 'Text', op: 'is_not_empty' },
          ],
          sorts: [
            { prop: 'Name', order: 'asc' },
            { prop: 'Text', order: 'desc' },
          ],
        },
      },
    ]);
    expect(changeViews([VIEW], DELETION)).toEqual([VIEW]);
  });

  it('changes the request of the next page and keeps its position', () => {
    const paging = { ...firstRowsPaging(200, FILTER), view: VIEW };
    const changed = changeRowsSource(paging, RENAME);
    expect(changed).toMatchObject({ nextOffset: 200, busy: false, error: null });
    expect(changed.params).toEqual(changeFilter(FILTER, RENAME));
    expect(changed.view).toEqual(changeViews([VIEW], RENAME)[0]);
    expect(changeRowsSource({}, RENAME)).toEqual({});
  });

  it('renames the lines of the table and removes those of a deleted column', () => {
    const [notes, score] = VIEW.config.filters;
    const lines = {
      filters: [
        { prop: 'Notes', op: 'eq', value: 'Notes' },
        { prop: 'Score', op: 'gt', value: '1' },
      ],
      sorts: [{ prop: 'Notes', order: 'desc' }],
    } as const;
    const renamed = {
      filters: [{ ...notes, prop: 'Text' }, score],
      sorts: [{ prop: 'Text', order: 'desc' }],
    };
    const left = { filters: [score], sorts: [] };
    expect(changeLines(lines, { query: lines }, RENAME)).toEqual(renamed);
    expect(changeLines(lines, { query: lines }, DELETION)).toEqual(left);
    expect(changeRowsSource({ query: lines }, RENAME)).toEqual({ query: renamed });
    expect(changeRowsSource({ query: lines }, DELETION)).toEqual({ query: left });
    const onlyNotes = { filters: [], sorts: lines.sorts };
    expect(changeRowsSource({ query: onlyNotes }, DELETION).query).toBeUndefined();
  });

  const config = {
    filters: [
      { prop: 'Notes', op: 'eq', value: 'Notes' },
      { prop: 'Score', op: 'gt', value: '1' },
    ],
    sorts: [
      { prop: 'Notes', order: 'desc' },
      { prop: 'Name', order: 'asc' },
    ],
  } as const;
  const deleteScore = { from: 'Score', to: null };

  it.each([
    ['a renamed column', [RENAME]],
    ['a deleted column', [DELETION]],
    ['a renamed column that is deleted', [RENAME, { from: 'Text', to: null }]],
    ['all columns of the filters', [DELETION, deleteScore]],
    ['every column', [DELETION, deleteScore, { from: 'Name', to: null }]],
  ])('keeps the lines on screen equal to the request after %s', (_label, changes) => {
    let state = { lines: config as ViewLines, source: { query: config } as RowsSource };
    let columns = COLUMNS;
    for (const change of changes) {
      const { lines, source } = state;
      state = {
        lines: changeLines(lines, source, change),
        source: changeRowsSource(source, change),
      };
      columns = changeProperties(columns, change);
      const { query } = state.source;
      expect(state.lines).toEqual(query ?? NO_LINES);
      expect(linesStatus(state.lines, columns, state.source)).toEqual({
        editable: true,
        config: query ?? null,
        error: null,
      });
    }
  });

  it('shows no part of an open view that still uses a deleted column', () => {
    const source = { view: { ...VIEW, config } };
    expect(changeLines(config, source, DELETION)).toEqual(NO_LINES);
    const columns = changeProperties(COLUMNS, DELETION);
    const after = changeRowsSource(source, DELETION);
    expect(linesStatus(NO_LINES, columns, after)).toMatchObject({ editable: false, config: null });
    const other = { from: 'Other', to: null };
    expect(changeLines(config, source, other)).toEqual(config);
    expect(changeLines(config, source, RENAME).sorts[0]).toEqual({ prop: 'Text', order: 'desc' });
  });
});

describe('requestColumnChange', () => {
  const database: DatabaseItemDto = {
    id: 'db',
    dataSourceId: 'ds',
    title: 'Tasks',
    properties: COLUMNS,
  };
  const missing = new ApiClientError('Property not found', 404, 'property_not_found');

  function fakeClient(failure: Error | null, databases: readonly DatabaseItemDto[] | Error = []) {
    const answer = <T>(value: T): Promise<T> =>
      failure === null ? Promise.resolve(value) : Promise.reject(failure);
    return {
      renameProperty: vi.fn(() => answer<DatabasePropertyDto>({ ...COLUMNS[1]!, name: 'Text' })),
      deleteProperty: vi.fn(() => answer<void>(undefined)),
      listDatabases: vi.fn(() =>
        databases instanceof Error ? Promise.reject(databases) : Promise.resolve(databases),
      ),
    };
  }

  it('returns the name that the server stored', async () => {
    const client = fakeClient(null);
    const requested = { from: 'Notes', to: 'text' };
    const result = await requestColumnChange(client, 'ds', requested);
    expect(result).toEqual({ change: RENAME, properties: null, error: null });
    expect(client.renameProperty).toHaveBeenCalledWith('ds', 'Notes', 'text');
    expect(client.listDatabases).not.toHaveBeenCalled();
  });

  it('deletes the column', async () => {
    const client = fakeClient(null);
    const result = await requestColumnChange(client, 'ds', DELETION);
    expect(result).toEqual({ change: DELETION, properties: null, error: null });
    expect(client.deleteProperty).toHaveBeenCalledWith('ds', 'Notes');
    expect(client.renameProperty).not.toHaveBeenCalled();
  });

  it('names the reason when a saved view uses the column', async () => {
    const client = fakeClient(new ApiClientError('Used', 409, 'property_in_use'));
    const result = await requestColumnChange(client, 'ds', DELETION);
    expect(result.change).toBeNull();
    expect(result.error).toContain('a saved view filters or sorts by this column');
  });

  it('names the reason when a formula or rollup uses the column', async () => {
    const formula = fakeClient(
      new ApiClientError('Property is used by a formula', 409, 'property_in_use'),
    );
    expect((await requestColumnChange(formula, 'ds', DELETION)).error).toContain(
      'a formula uses this column',
    );
    const rollup = fakeClient(
      new ApiClientError('Property is used by a rollup', 409, 'property_in_use'),
    );
    expect((await requestColumnChange(rollup, 'ds', DELETION)).error).toContain(
      'a rollup uses this column',
    );
  });

  it('changes nothing after any other error', async () => {
    for (const failure of [
      new ApiClientError('Name taken', 409, 'property_name_conflict'),
      new ApiClientError('Not found', 404, 'data_source_not_found'),
    ]) {
      const client = fakeClient(failure, [database]);
      expect(await requestColumnChange(client, 'ds', RENAME)).toEqual({
        change: null,
        properties: null,
        error: `Column not renamed: ${failure.message}`,
      });
      expect(client.listDatabases).not.toHaveBeenCalled();
    }
  });

  it('loads the columns again when the column is gone, and removes it', async () => {
    const properties = COLUMNS.filter(({ name }) => name !== 'Notes');
    const client = fakeClient(missing, [{ ...database, properties }]);
    const result = await requestColumnChange(client, 'ds', RENAME);
    expect(result).toMatchObject({ change: DELETION, properties });
    expect(result.error).toContain('Column not renamed: Property not found');
    expect(result.error).toContain('loaded again');
  });

  it('keeps a column that the server still lists', async () => {
    const result = await requestColumnChange(fakeClient(missing, [database]), 'ds', DELETION);
    expect(result).toMatchObject({
      change: { from: 'Notes', to: 'Notes' },
      properties: COLUMNS,
    });
  });

  it('changes nothing when the columns cannot be loaded again', async () => {
    const offline = new ApiClientError('Offline', 0, 'network_error');
    const failed = await requestColumnChange(fakeClient(missing, offline), 'ds', RENAME);
    expect(failed).toMatchObject({ change: null, properties: null });
    expect(failed.error).toContain('could not be loaded again: Offline');
    const gone = await requestColumnChange(fakeClient(missing), 'ds', DELETION);
    expect(gone.error).toBe('Column not deleted: the database no longer exists');
  });
});
