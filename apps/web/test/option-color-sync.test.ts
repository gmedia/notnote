import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../src/api.js';
import type { DatabaseClient, DatabasePropertyDto } from '../src/database-client.js';
import { saveRowWithOptionColors } from '../src/option-color-sync.js';

const property: DatabasePropertyDto = {
  name: 'Stage',
  type: 'select',
  position: 1,
  config: {
    options: [
      { name: 'Todo', color: 'gray' },
      { name: 'Doing', color: 'blue' },
    ],
  },
};
const row = { id: 'r1', pageId: 'p1', values: { Name: 'One', Stage: 'Later' } };

function fakeClient(options: {
  readonly failConfig?: boolean;
  readonly serverOptions?: readonly { name: string; color: string }[];
}) {
  const updateRow = vi.fn(() => Promise.resolve(row));
  const updatePropertyConfig = vi.fn(
    (_ds: string, _name: string, config: { options?: unknown }) => {
      if (options.failConfig === true) {
        return Promise.reject(new ApiClientError('Down', 503, 'unavailable'));
      }
      return Promise.resolve({
        ...property,
        config: { options: config.options },
      });
    },
  );
  const listDatabases = vi.fn(() =>
    Promise.resolve([
      {
        id: 'db',
        dataSourceId: 'ds',
        title: 'Tasks',
        properties: [
          {
            ...property,
            config: {
              options: options.serverOptions ?? [
                { name: 'Todo', color: 'gray' },
                { name: 'Doing', color: 'blue' },
                { name: 'Later', color: 'default' },
              ],
            },
          },
        ],
      },
    ]),
  );
  const client: Pick<DatabaseClient, 'updateRow' | 'listDatabases' | 'updatePropertyConfig'> = {
    updateRow,
    listDatabases,
    updatePropertyConfig,
  };
  return { client, updateRow, listDatabases, updatePropertyConfig };
}

describe('saveRowWithOptionColors', () => {
  it('saves the row first and gives a new option the next color of the list', async () => {
    const fake = fakeClient({});
    const updated = vi.fn();
    const onColorError = vi.fn();
    const result = await saveRowWithOptionColors({
      client: fake.client,
      dataSourceId: 'ds',
      rowId: 'r1',
      values: { Stage: 'Later' },
      properties: [property],
      onPropertyUpdated: updated,
      onColorError,
    });
    expect(result).toEqual(row);
    expect(fake.updateRow).toHaveBeenCalledWith('ds', 'r1', { Stage: 'Later' });
    expect(fake.updatePropertyConfig).toHaveBeenCalledWith('ds', 'Stage', {
      options: [
        { name: 'Todo', color: 'gray' },
        { name: 'Doing', color: 'blue' },
        { name: 'Later', color: 'purple' },
      ],
    });
    expect(updated).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Stage',
        config: {
          options: [
            { name: 'Todo', color: 'gray' },
            { name: 'Doing', color: 'blue' },
            { name: 'Later', color: 'purple' },
          ],
        },
      }),
    );
    expect(onColorError).not.toHaveBeenCalled();
  });

  it('does not change the config for an option that is already known', async () => {
    const fake = fakeClient({});
    await saveRowWithOptionColors({
      client: fake.client,
      dataSourceId: 'ds',
      rowId: 'r1',
      values: { Stage: 'Todo' },
      properties: [property],
      onPropertyUpdated: vi.fn(),
      onColorError: vi.fn(),
    });
    expect(fake.listDatabases).not.toHaveBeenCalled();
    expect(fake.updatePropertyConfig).not.toHaveBeenCalled();
  });

  it('keeps the saved row and reports when the color cannot be stored', async () => {
    const fake = fakeClient({ failConfig: true });
    const onColorError = vi.fn();
    const result = await saveRowWithOptionColors({
      client: fake.client,
      dataSourceId: 'ds',
      rowId: 'r1',
      values: { Stage: 'Later' },
      properties: [property],
      onPropertyUpdated: vi.fn(),
      onColorError,
    });
    expect(result).toEqual(row);
    expect(onColorError).toHaveBeenCalledWith(
      expect.stringContaining('The value was saved, but its option color could not be saved'),
    );
  });

  it('leaves an option that already has another color alone', async () => {
    const fake = fakeClient({
      serverOptions: [
        { name: 'Todo', color: 'gray' },
        { name: 'Later', color: 'red' },
      ],
    });
    await saveRowWithOptionColors({
      client: fake.client,
      dataSourceId: 'ds',
      rowId: 'r1',
      values: { Stage: 'Later' },
      properties: [property],
      onPropertyUpdated: vi.fn(),
      onColorError: vi.fn(),
    });
    expect(fake.updatePropertyConfig).not.toHaveBeenCalled();
  });
});
