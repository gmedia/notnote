import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../src/api.js';
import { moveColumnName, requestColumnOrder } from '../src/column-order.js';
import { createDatabaseClient } from '../src/database-client.js';
import type { DatabaseItemDto, DatabasePropertyDto } from '../src/database-client.js';

const COLUMNS: readonly DatabasePropertyDto[] = [
  { name: 'Notes', type: 'text', position: 0 },
  { name: 'Name', type: 'title', position: 1 },
];
const NAMES = ['Notes', 'Name'];

describe('moveColumnName', () => {
  const names = ['A', 'B', 'C'];

  it('swaps the column with its neighbor and keeps the input', () => {
    expect(moveColumnName(names, 'B', 'left')).toEqual(['B', 'A', 'C']);
    expect(moveColumnName(names, 'B', 'right')).toEqual(['A', 'C', 'B']);
    expect(moveColumnName(names, 'A', 'right')).toEqual(['B', 'A', 'C']);
    expect(moveColumnName(names, 'C', 'left')).toEqual(['A', 'C', 'B']);
    expect(names).toEqual(['A', 'B', 'C']);
  });

  it('returns null at both edges and for an unknown column', () => {
    expect(moveColumnName(names, 'A', 'left')).toBeNull();
    expect(moveColumnName(names, 'C', 'right')).toBeNull();
    expect(moveColumnName(['A'], 'A', 'left')).toBeNull();
    expect(moveColumnName(['A'], 'A', 'right')).toBeNull();
    expect(moveColumnName(names, 'X', 'left')).toBeNull();
    expect(moveColumnName(names, 'X', 'right')).toBeNull();
  });
});

describe('reorderProperties', () => {
  function makeClient(status: number, payload: unknown) {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(JSON.stringify(payload), { status })),
    );
    const client = createDatabaseClient({ workspaceId: 'ws/1', subject: 'alice', fetchImpl });
    return { client, fetchImpl };
  }

  it('PUTs all names to the encoded path and returns the columns', async () => {
    const { client, fetchImpl } = makeClient(200, { properties: COLUMNS });
    expect(await client.reorderProperties('ds/1', NAMES)).toEqual(COLUMNS);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe('/v1/workspaces/ws%2F1/data-sources/ds%2F1/properties-order');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual({ names: NAMES });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer stub:alice');
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
  });

  it.each([
    ['null', null],
    ['a bare list', COLUMNS],
    ['no properties', {}],
    ['properties that are not a list', { properties: 'Name' }],
    ['a column without a position', { properties: [{ name: 'Name', type: 'title' }] }],
    ['an unknown type', { properties: [{ name: 'Name', type: 'formula', position: 0 }] }],
  ])('throws invalid_response for %s', async (_label, payload) => {
    const { client } = makeClient(200, payload);
    const error: unknown = await client.reorderProperties('ds', NAMES).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(error).toMatchObject({ code: 'invalid_response' });
  });

  it('keeps the status and code of an API error', async () => {
    const { client } = makeClient(400, { error: { code: 'invalid_body', message: 'Outdated' } });
    await expect(client.reorderProperties('ds', NAMES)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_body',
      message: 'Outdated',
    });
  });
});

describe('requestColumnOrder', () => {
  const database: DatabaseItemDto = {
    id: 'db',
    dataSourceId: 'ds',
    title: 'Tasks',
    properties: COLUMNS,
  };
  const outdated = new ApiClientError('Outdated', 400, 'invalid_body');

  function fakeClient(failure: Error | null, list: () => Promise<readonly DatabaseItemDto[]>) {
    return {
      reorderProperties: vi.fn(() =>
        failure === null ? Promise.resolve(COLUMNS) : Promise.reject(failure),
      ),
      listDatabases: vi.fn(list),
    };
  }

  it('returns the new columns without loading the databases', async () => {
    const client = fakeClient(null, async () => []);
    expect(await requestColumnOrder(client, 'ds', NAMES)).toEqual({
      properties: COLUMNS,
      error: null,
    });
    expect(client.reorderProperties).toHaveBeenCalledWith('ds', NAMES);
    expect(client.listDatabases).not.toHaveBeenCalled();
  });

  it('keeps the current columns after a failure that is not a 400', async () => {
    for (const failure of [
      new ApiClientError('Down', 500, 'internal_error'),
      new ApiClientError('Down', 0, 'network_error'),
    ]) {
      const client = fakeClient(failure, async () => [database]);
      expect(await requestColumnOrder(client, 'ds', NAMES)).toEqual({
        properties: null,
        error: 'Column not moved: Down',
      });
      expect(client.listDatabases).not.toHaveBeenCalled();
    }
  });

  it('loads the columns of the same database again after a 400', async () => {
    const other = { ...database, dataSourceId: 'other', properties: [] };
    const result = await requestColumnOrder(
      fakeClient(outdated, async () => [other, database]),
      'ds',
      NAMES,
    );
    expect(result.properties).toEqual(COLUMNS);
    expect(result.error).toContain('Column not moved: Outdated');
    expect(result.error).toContain('loaded again');
  });

  it('explains when the columns cannot be loaded again', async () => {
    const offline = new ApiClientError('Offline', 0, 'network_error');
    const failed = await requestColumnOrder(
      fakeClient(outdated, () => Promise.reject(offline)),
      'ds',
      NAMES,
    );
    expect(failed.properties).toBeNull();
    expect(failed.error).toContain('could not be loaded again: Offline');
    const gone = await requestColumnOrder(
      fakeClient(outdated, async () => []),
      'ds',
      NAMES,
    );
    expect(gone).toEqual({
      properties: null,
      error: 'Column not moved: the database no longer exists',
    });
  });
});
