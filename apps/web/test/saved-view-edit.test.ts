import { describe, expect, it } from 'vitest';
import { ApiClientError, formatRequestError } from '../src/api.js';
import type { DatabaseViewDto, UpdateDatabaseViewRequest } from '../src/database-client.js';
import {
  isViewNotFound,
  putView,
  updateStoredView,
  viewUpdateRefusal,
} from '../src/saved-view-edit.js';
import type { UpdateViewClient } from '../src/saved-view-edit.js';
import type { ViewControls } from '../src/saved-view-model.js';

const filter = { prop: 'Score', op: 'gt', value: '2' };
const sort = { prop: 'Name', order: 'asc' } as const;
const controls: ViewControls = {
  filterProp: 'Score',
  op: 'lt',
  value: '8',
  sortProp: 'Name',
  order: 'desc',
};
const newConfig = {
  filters: [{ prop: 'Score', op: 'lt', value: '8' }],
  sorts: [{ prop: 'Name', order: 'desc' }],
};

function view(id: string, position: number, config: DatabaseViewDto['config']): DatabaseViewDto {
  return { id, dataSourceId: 'ds', name: `View ${id}`, config, position };
}

function fakeClient(stored: readonly DatabaseViewDto[]) {
  const updates: Array<readonly [string, string, UpdateDatabaseViewRequest]> = [];
  const client: UpdateViewClient = {
    listViews: () => Promise.resolve(stored),
    updateView: (dataSourceId, viewId, input) => {
      updates.push([dataSourceId, viewId, input]);
      const current = stored.find((item) => item.id === viewId);
      if (current === undefined) throw new Error('Unexpected update');
      return Promise.resolve({ ...current, ...input });
    },
  };
  return { client, updates };
}

describe('viewUpdateRefusal', () => {
  it.each([
    ['nothing', { filters: [], sorts: [] }],
    ['one filter and one sort', { filters: [filter], sorts: [sort] }],
  ])('allows a view with %s', (_label, config) => {
    expect(viewUpdateRefusal(config)).toBeNull();
  });

  it.each([
    ['2 filters', { filters: [filter, filter], sorts: [] }],
    ['3 sorts', { filters: [filter], sorts: [sort, sort, sort] }],
  ])('refuses a view with %s and says why', (label, config) => {
    expect(viewUpdateRefusal(config)).toBe(
      `This view cannot be updated: it has ${label}, but the single filter and sort hold only one. Use Apply view to change all of them`,
    );
  });
});

describe('putView', () => {
  const none = { filters: [], sorts: [] };
  const a = view('a', 0, none);
  const b = view('b', 1, none);

  it('replaces a view in its place', () => {
    const renamed = { ...a, name: 'Renamed' };
    expect(putView([a, b], renamed)).toEqual([renamed, b]);
  });

  it('adds a new view at the end', () => {
    expect(putView([b], a)).toEqual([b, a]);
  });

  it('keeps the order of the API when it differs from position and ID', () => {
    const c = view('c', 1, none);
    const renamed = { ...b, name: 'Renamed' };
    expect(putView([c, b, a], renamed)).toEqual([c, renamed, a]);
  });
});

describe('isViewNotFound', () => {
  it('accepts only the error of a missing view', () => {
    expect(isViewNotFound(new ApiClientError('Gone', 404, 'view_not_found'))).toBe(true);
    expect(isViewNotFound(new ApiClientError('Gone', 404, 'data_source_not_found'))).toBe(false);
    expect(isViewNotFound(new ApiClientError('Used', 409, 'view_name_conflict'))).toBe(false);
    expect(isViewNotFound(new Error('Gone'))).toBe(false);
  });
});

describe('updateStoredView', () => {
  it('stores the filter and sort under the current name of the API', async () => {
    const stored = [
      view('a', 0, { filters: [filter], sorts: [] }),
      view('b', 1, { filters: [], sorts: [sort] }),
    ];
    const { client, updates } = fakeClient(stored);
    const result = await updateStoredView(client, 'ds', 'a', controls);
    expect(updates).toEqual([['ds', 'a', { name: 'View a', config: newConfig }]]);
    expect(result).toEqual({
      views: [{ ...stored[0], config: newConfig }, stored[1]],
      error: null,
    });
  });

  it('keeps the order of the list that the API returned', async () => {
    const empty = { filters: [], sorts: [] };
    const { client } = fakeClient([view('c', 1, empty), view('b', 1, empty), view('a', 0, empty)]);
    const result = await updateStoredView(client, 'ds', 'b', controls);
    expect(result.views.map((item) => item.id)).toEqual(['c', 'b', 'a']);
    expect(result.views[1]?.config).toEqual(newConfig);
  });

  it('sends no update for a view with two filters', async () => {
    const stored = [view('a', 0, { filters: [filter, filter], sorts: [] })];
    const { client, updates } = fakeClient(stored);
    const result = await updateStoredView(client, 'ds', 'a', controls);
    expect(result.views).toEqual(stored);
    expect(result.error).toContain('it has 2 filters');
    expect(updates).toEqual([]);
  });

  it('stores several lines unless the stored config must be kept', async () => {
    const lines = { filters: [filter, filter], sorts: [sort, sort] };
    const stored = [view('a', 0, { filters: [filter, filter], sorts: [] })];
    const { client, updates } = fakeClient(stored);
    const refused = await updateStoredView(client, 'ds', 'a', controls, {
      lines,
      refusal: () => 'Kept',
    });
    expect(refused).toEqual({ views: stored, error: 'Kept' });
    expect(updates).toEqual([]);
    const result = await updateStoredView(client, 'ds', 'a', controls, { lines });
    expect(result.error).toBeNull();
    expect(updates).toEqual([['ds', 'a', { name: 'View a', config: lines }]]);
  });

  it('reports a view that is gone without an update', async () => {
    const { client, updates } = fakeClient([]);
    const error: unknown = await updateStoredView(client, 'ds', 'a', controls).catch(
      (e: unknown) => e,
    );
    expect(isViewNotFound(error)).toBe(true);
    expect(formatRequestError(error)).toContain('use Save view to store them in a new view');
    expect(updates).toEqual([]);
  });

  it.each([
    ['view_not_found', 404, 'use Save view to store them in a new view'],
    ['data_source_not_found', 404, 'From the API'],
    ['view_name_conflict', 409, 'From the API'],
  ])('reports %s of the update itself', async (code, status, message) => {
    const { client } = fakeClient([view('a', 0, { filters: [], sorts: [] })]);
    const failing: UpdateViewClient = {
      ...client,
      updateView: () => Promise.reject(new ApiClientError('From the API', status, code)),
    };
    const error: unknown = await updateStoredView(failing, 'ds', 'a', controls).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ status, code });
    expect(formatRequestError(error)).toContain(message);
  });
});
