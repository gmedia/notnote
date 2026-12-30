import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import {
  buildListRowsSql,
  buildRowCountSql,
  buildViewRowsSql,
  matchesValidatedFilter,
  validateListRowsQuery,
  validateRowCountFilters,
  validateStoredViewRowsQuery,
  validateViewConfigForTypes,
} from '../src/database-rows';
import type { RowValues } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import { createApiServer } from '../src/server';
import { FILTER_CASES } from './row-filter-cases';

const USER = resolveStubUserId('filter-alice');
const WS = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c11';
const TEXT_TYPES = ['title', 'text', 'url', 'email', 'phone'];
const HAS_OPTION =
  "(jsonb_typeof(r.values -> $3) = 'array' AND (r.values -> $3) ? $4" +
  ' AND NOT (r.values -> $3) @? \'strict $[*] ? (@.type() <> "string")\')';
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function serve() {
  const databaseRowsStore = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: WS, memberIds: [USER] }],
  });
  const server: Server = createApiServer({ databaseRowsStore });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No TCP address');
  return async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${address.port}/v1/workspaces/${WS}${path}`, {
      method,
      headers: { authorization: 'Bearer stub:filter-alice' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json: unknown = await res.json();
    return { status: res.status, json };
  };
}

describe('text endings and options', () => {
  it('has cases for every type with a new operator', () => {
    expect(FILTER_CASES.map((group) => group.type)).toEqual([...TEXT_TYPES, 'multi_select']);
  });

  it.each(FILTER_CASES)('selects the expected $type rows in memory', ({ type, rows, filters }) => {
    const types = new Map([['V', type]]);
    for (const { op, value, matches } of filters) {
      const { filter } = validateListRowsQuery(types, { filter: { prop: 'V', op, value } });
      if (filter === undefined) throw new Error('a filter was expected');
      const found = rows.filter((row) => {
        const values = (Object.hasOwn(row, 'value') ? { V: row.value } : {}) as RowValues;
        return matchesValidatedFilter(values, filter);
      });
      expect(
        found.map((row) => row.key),
        `${op} ${value}`,
      ).toEqual(matches);
    }
  });

  it.each(FILTER_CASES)('filters $type in every endpoint that takes filters', async (group) => {
    const request = await serve();
    const properties =
      group.type === 'title'
        ? [
            { name: 'V', type: 'title' },
            { name: 'Key', type: 'text' },
          ]
        : [
            { name: 'Name', type: 'title' },
            { name: 'Key', type: 'text' },
            { name: 'V', type: group.type },
          ];
    const created = await request('POST', '/databases', { title: 'D', properties });
    expect(created.status).toBe(201);
    const source = '/data-sources/' + (created.json as { dataSourceId: string }).dataSourceId;
    const rows = group.rows.filter((row) => row.raw !== true);
    for (const { key, value } of rows) {
      const values = { Key: key, ...(value === undefined ? {} : { V: value }) };
      expect((await request('POST', source + '/rows', { values })).status).toBe(201);
    }
    for (const [i, { op, value, matches }] of group.filters.entries()) {
      const filters = [{ prop: 'V', op, value }];
      const expected = rows.map((row) => row.key).filter((key) => matches.includes(key));
      const view = await request('POST', source + '/views', {
        name: 'v' + String(i),
        config: { filters },
      });
      expect(view.status).toBe(201);
      const saved = view.json as { id: string; config: unknown };
      expect(saved.config).toEqual({ filters, sorts: [], layout: { type: 'table' } });
      const params = new URLSearchParams({ filterProp: 'V', op, value }).toString();
      for (const { status, json } of [
        await request('GET', `${source}/rows?${params}`),
        await request('POST', source + '/rows/query', { filters }),
        await request('GET', `${source}/views/${saved.id}/rows`),
      ]) {
        expect(status).toBe(200);
        const found = (json as { rows: { values: RowValues }[] }).rows;
        expect(found.map((row) => row.values['Key']).sort(), `${op} ${value}`).toEqual(
          expected.sort(),
        );
      }
      for (const { status, json } of [
        await request('POST', source + '/rows/count', { filters }),
        await request('GET', `${source}/views/${saved.id}/rows/count`),
      ])
        expect([status, json]).toEqual([200, { count: expected.length }]);
    }
  });

  it.each([
    ...TEXT_TYPES.map((type) => ({
      type,
      op: 'ends_with',
      fragment:
        "(jsonb_typeof(r.values -> $3) = 'string' AND right(lower(r.values ->> $3), length(lower($4))) = lower($4))",
    })),
    { type: 'multi_select', op: 'contains', fragment: HAS_OPTION },
    { type: 'multi_select', op: 'not_contains', fragment: `(${HAS_OPTION} IS NOT TRUE)` },
  ])('binds the name and value of $op for $type', ({ type, op, fragment }) => {
    const types = new Map([['V', type]]);
    const filter = { prop: 'V', op, value: "x' OR '1'='1 %_\\" };
    const start = `FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2 AND ${fragment}`;
    const params = ['ws', 'ds', 'V', filter.value];
    const columns = 'SELECT r.id, r.page_id, r.values ';
    const built = {
      sql: `${columns}${start} ORDER BY r.id ASC LIMIT 200`,
      params,
    };
    expect(buildListRowsSql('ws', 'ds', validateListRowsQuery(types, { filter }), null)).toEqual(
      built,
    );
    const config = validateViewConfigForTypes(types, { filters: [filter] });
    expect(buildViewRowsSql('ws', 'ds', validateStoredViewRowsQuery(types, config), null)).toEqual(
      built,
    );
    const count = buildRowCountSql(
      'ws',
      'ds',
      validateRowCountFilters(types, config.filters),
      'reader',
    );
    expect(count.sql.startsWith(`SELECT count(*)::int AS count ${start} AND r.page_id`)).toBe(true);
    expect(count.params).toEqual([...params, 'reader']);
  });

  it.each(TEXT_TYPES)('refuses an empty ending for %s like an empty start', (type) => {
    const types = new Map([['V', type]]);
    for (const op of ['starts_with', 'ends_with']) {
      const filters = [{ prop: 'V', op, value: '' }];
      const code = (value: string) => expect.objectContaining({ code: value });
      expect(() => validateListRowsQuery(types, { filter: { prop: 'V', op, value: '' } })).toThrow(
        code('invalid_query'),
      );
      expect(() => validateStoredViewRowsQuery(types, { filters })).toThrow(code('invalid_query'));
      expect(() => validateViewConfigForTypes(types, { filters })).toThrow(code('invalid_body'));
    }
  });
});
