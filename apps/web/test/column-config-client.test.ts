import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../src/api.js';
import { requestPropertyConfigChange } from '../src/column-config-client.js';
import { createDatabaseClient } from '../src/database-client.js';
import type { DatabaseClient, DatabasePropertyDto } from '../src/database-client.js';

type Req = { url: string; method: string | undefined; headers: Headers; body: unknown };

function makeClient(status: number, payload: unknown) {
  const requests: Req[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const headers = new Headers(init?.headers);
    requests.push({ url: String(input), method: init?.method, headers, body });
    return Promise.resolve(new Response(JSON.stringify(payload), { status }));
  };
  const client = createDatabaseClient({ workspaceId: 'ws/1', subject: 'alice', fetchImpl });
  return { client, requests };
}

const updated: DatabasePropertyDto = {
  name: 'Stage',
  type: 'select',
  position: 2,
  config: { options: [{ name: 'Todo', color: 'blue' }] },
};

describe('updatePropertyConfig', () => {
  it('PUTs the complete config with optional renames and removeFromRows', async () => {
    const { client, requests } = makeClient(200, updated);
    const result = await client.updatePropertyConfig(
      'ds/1',
      'Stage',
      { options: [{ name: 'Todo', color: 'blue' }] },
      { renames: [{ from: 'Old', to: 'Todo' }], removeFromRows: true },
    );
    expect(result).toEqual(updated);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(
      '/v1/workspaces/ws%2F1/data-sources/ds%2F1/properties/Stage/config',
    );
    expect(requests[0]?.method).toBe('PUT');
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer stub:alice');
    expect(requests[0]?.body).toEqual({
      options: [{ name: 'Todo', color: 'blue' }],
      renames: [{ from: 'Old', to: 'Todo' }],
      removeFromRows: true,
    });
  });

  it('sends only the config when there are no renames or removeFromRows', async () => {
    const { client, requests } = makeClient(200, {
      name: 'Score',
      type: 'number',
      position: 1,
      config: { format: 'usd' },
    });
    await client.updatePropertyConfig('ds-1', 'Score', { format: 'usd' }, { renames: [] });
    expect(requests[0]?.body).toEqual({ format: 'usd' });
  });

  it('keeps the API error code and status', async () => {
    const { client } = makeClient(409, {
      error: { code: 'option_in_use', message: 'Rows still use an option' },
    });
    await expect(
      client.updatePropertyConfig('ds-1', 'Stage', { options: [] }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'option_in_use',
      message: 'Rows still use an option',
    });
  });

  it('rejects an invalid answer', async () => {
    const { client } = makeClient(200, { name: 'Stage' });
    await expect(
      client.updatePropertyConfig('ds-1', 'Stage', { options: [] }),
    ).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('keeps the config when a column is added or renamed', async () => {
    const created = makeClient(201, updated);
    expect(await created.client.addProperty('ds-1', { name: 'Stage', type: 'select' })).toEqual(
      updated,
    );
    const renamed = makeClient(200, { ...updated, name: 'Phase' });
    expect(await renamed.client.renameProperty('ds-1', 'Stage', 'Phase')).toEqual({
      ...updated,
      name: 'Phase',
    });
  });
});

describe('requestPropertyConfigChange', () => {
  const property = { ...updated };
  function fakeClient(result: Error | DatabasePropertyDto, databases: unknown = []) {
    return {
      updatePropertyConfig: vi.fn(() =>
        result instanceof Error ? Promise.reject(result) : Promise.resolve(result),
      ),
      listDatabases: vi.fn(() =>
        databases instanceof Error ? Promise.reject(databases) : Promise.resolve(databases),
      ),
    } satisfies Pick<DatabaseClient, 'updatePropertyConfig' | 'listDatabases'>;
  }

  it('returns the updated property', async () => {
    const client = fakeClient(property);
    const result = await requestPropertyConfigChange(client, 'ds', 'Stage', {
      config: { options: [] },
      renames: [{ from: 'A', to: 'B' }],
    });
    expect(result).toEqual({ ok: true, property });
    expect(client.updatePropertyConfig).toHaveBeenCalledWith(
      'ds',
      'Stage',
      { options: [] },
      { renames: [{ from: 'A', to: 'B' }] },
    );
  });

  it('keeps the issues of an invalid formula with their positions', async () => {
    const issues = [{ position: 4, message: 'There is no column "Prise".' }];
    const client = fakeClient(new ApiClientError('Bad formula', 400, 'invalid_body', null, issues));
    const result = await requestPropertyConfigChange(client, 'ds', 'Total', {
      config: { expression: '1 + prop("Prise")' },
    });
    expect(result).toMatchObject({ ok: false, code: 'invalid_body', issues });
  });

  it('keeps option_in_use so the caller can ask for confirmation', async () => {
    const client = fakeClient(new ApiClientError('Rows use it', 409, 'option_in_use'));
    const result = await requestPropertyConfigChange(client, 'ds', 'Stage', {
      config: { options: [] },
    });
    expect(result).toMatchObject({ ok: false, code: 'option_in_use' });
    if (!result.ok) expect(result.error).toContain('Rows use it');
  });

  it('loads the columns again when the column is gone', async () => {
    const client = fakeClient(new ApiClientError('Property not found', 404, 'property_not_found'), [
      { id: 'db', dataSourceId: 'ds', title: 'DB', properties: [property] },
    ]);
    const result = await requestPropertyConfigChange(client, 'ds', 'Stage', {
      config: { options: [] },
    });
    expect(result).toMatchObject({ ok: false, code: 'property_not_found', properties: [property] });
    if (!result.ok) expect(result.error).toContain('The columns were loaded again');
  });
});
