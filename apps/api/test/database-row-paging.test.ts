import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import {
  buildListRowsSql,
  parseListRowsQueryParams,
  validateListRowsQuery,
} from '../src/database-rows';
import type { DatabaseRowDto, ListRowsQuery, ListRowsResult } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import { MEMBERSHIP_SQL } from '../src/postgres-store';
import { createApiServer } from '../src/server';

const USER = resolveStubUserId('paging-alice');
const PROPS = [
  { name: 'Name', type: 'title' as const },
  { name: 'Notes', type: 'text' as const },
  { name: 'Score', type: 'number' as const },
];
const TYPES: ReadonlyMap<string, string> = new Map(PROPS.map((p) => [p.name, p.type]));
const BASE =
  'SELECT r.id, r.page_id, r.values FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2';
const BAD_NUMBERS = ['', '+5', '-1', '1.5', '1e2', ' 5', '5 ', '0x10', 'abc', '٣'];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function seeded(count: number) {
  const ws = randomUUID();
  const store = createInMemoryDatabaseRowsStore({ workspaces: [{ id: ws, memberIds: [USER] }] });
  const created = await store.createDatabase(USER, ws, { title: 'D', properties: PROPS });
  const ds = created.dataSourceId;
  for (let i = 0; i < count; i += 1) {
    await store.addRow(USER, ws, ds, {
      Name: 'row' + String(i),
      Notes: i % 2 === 0 ? 'even' : 'odd',
      Score: i % 3,
    });
  }
  const list = (query: ListRowsQuery) => store.listRows(USER, ws, ds, query);
  return { store, ws, ds, list };
}

async function serve(count: number) {
  const seed = await seeded(count);
  const listRows = vi.fn(seed.store.listRows);
  const server: Server = createApiServer({ databaseRowsStore: { ...seed.store, listRows } });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No TCP address');
  const path = `/v1/workspaces/${seed.ws}/data-sources/${seed.ds}/rows`;
  const get = async (params: Record<string, string>) => {
    const query = new URLSearchParams(params).toString();
    const res = await fetch(`http://127.0.0.1:${address.port}${path}?${query}`, {
      headers: { authorization: 'Bearer stub:paging-alice' },
    });
    return { status: res.status, json: (await res.json()) as unknown };
  };
  return { ...seed, listRows, get };
}

const ids = (rows: readonly DatabaseRowDto[]) => rows.map((row) => row.id);

describe('limit and offset parameters', () => {
  it('rejects every malformed or out-of-range value before the store is called', async () => {
    const { get, listRows } = await serve(1);
    const cases = [
      ...BAD_NUMBERS.flatMap((raw) => [{ limit: raw }, { offset: raw }]),
      { limit: '0' },
      { limit: '201' },
      { offset: '1000001' },
      { limit: '9'.repeat(400) },
      { limit: '5', offset: '-1' },
      { limit: '1.5', offset: '0' },
    ];
    for (const params of cases) {
      const res = await get(params);
      expect(res.status, JSON.stringify(params)).toBe(400);
      expect(res.json).toMatchObject({ error: { code: 'invalid_query' } });
    }
    expect(listRows).not.toHaveBeenCalled();
  });

  it('fills in the missing parameter and adds no page when both are absent', () => {
    const page = (query: string) => parseListRowsQueryParams(new URLSearchParams(query)).page;
    expect(page('limit=1')).toEqual({ limit: 1, offset: 0 });
    expect(page('offset=7')).toEqual({ limit: 200, offset: 7 });
    expect(page('limit=200&offset=1000000')).toEqual({ limit: 200, offset: 1_000_000 });
    expect(parseListRowsQueryParams(new URLSearchParams(''))).toEqual({});
  });

  it('rejects a bad page from a direct store caller', async () => {
    const { list } = await seeded(1);
    for (const page of [
      { limit: 0, offset: 0 },
      { limit: 201, offset: 0 },
      { limit: 1.5, offset: 0 },
      { limit: 1, offset: -1 },
      { limit: 1, offset: 1_000_001 },
      { limit: 1, offset: Number.NaN },
    ])
      await expect(list({ page })).rejects.toMatchObject({ code: 'invalid_query' });
  });
});

describe('row pages over HTTP with the in-memory store', () => {
  it('returns exact pages and nextOffset, and keeps the unpaged body unchanged', async () => {
    const { get } = await serve(5);
    const unpaged = await get({});
    expect(unpaged.status).toBe(200);
    expect(Object.keys(unpaged.json as object)).toEqual(['rows']);
    const { rows } = unpaged.json as ListRowsResult;
    expect(rows).toHaveLength(5);

    const expected: [Record<string, string>, ListRowsResult][] = [
      [{ limit: '1' }, { rows: rows.slice(0, 1), nextOffset: 1 }],
      [
        { limit: '2', offset: '1' },
        { rows: rows.slice(1, 3), nextOffset: 3 },
      ],
      [
        { limit: '2', offset: '3' },
        { rows: rows.slice(3), nextOffset: null },
      ],
      [{ limit: '5' }, { rows, nextOffset: null }],
      [
        { limit: '4', offset: '3' },
        { rows: rows.slice(3), nextOffset: null },
      ],
      [{ offset: '2' }, { rows: rows.slice(2), nextOffset: null }],
      [
        { limit: '2', offset: '5' },
        { rows: [], nextOffset: null },
      ],
      [{ offset: '1000000' }, { rows: [], nextOffset: null }],
    ];
    for (const [params, body] of expected) {
      const res = await get(params);
      expect(res.status).toBe(200);
      expect(res.json, JSON.stringify(params)).toEqual(body);
    }
  });

  it('cuts the page after filtering and sorting', async () => {
    const { get } = await serve(10);
    const query = {
      filterProp: 'Notes',
      op: 'eq',
      value: 'even',
      sortProp: 'Score',
      order: 'desc',
    };
    const all = ((await get(query)).json as ListRowsResult).rows;
    expect(all.map((row) => row.values['Score'])).toEqual([2, 2, 1, 0, 0]);
    const first = (await get({ ...query, limit: '3' })).json;
    const second = (await get({ ...query, limit: '3', offset: '3' })).json;
    expect(first).toEqual({ rows: all.slice(0, 3), nextOffset: 3 });
    expect(second).toEqual({ rows: all.slice(3), nextOffset: null });
  });

  it('reads past the 200-row cap with the default limit', async () => {
    const { list } = await seeded(201);
    expect((await list({})).rows).toHaveLength(200);
    const first = await list(parseListRowsQueryParams(new URLSearchParams('offset=0')));
    const second = await list(parseListRowsQueryParams(new URLSearchParams('offset=200')));
    expect(first.rows).toHaveLength(200);
    expect(first.nextOffset).toBe(200);
    expect(second.rows).toHaveLength(1);
    expect(second.nextOffset).toBeNull();
    expect(new Set(ids([...first.rows, ...second.rows])).size).toBe(201);
  });
});

describe('Postgres paging query', () => {
  const build = (query: ListRowsQuery) =>
    buildListRowsSql('ws', 'ds', validateListRowsQuery(TYPES, query), null);

  it('binds limit + 1 and offset after the filter and sort parameters', () => {
    expect(build({ page: { limit: 10, offset: 20 } })).toEqual({
      sql: BASE + ' ORDER BY r.id ASC LIMIT $3 OFFSET $4',
      params: ['ws', 'ds', 11, 20],
    });
    expect(
      build({
        filter: { prop: 'Notes', op: 'eq', value: 'even' },
        sort: { prop: 'Name', order: 'desc' },
        page: { limit: 200, offset: 0 },
      }),
    ).toEqual({
      sql:
        BASE +
        ' AND (r.values ->> $3) = $4 ORDER BY (r.values ->> $5) DESC, r.id ASC LIMIT $6 OFFSET $7',
      params: ['ws', 'ds', 'Notes', 'even', 'Name', 201, 0],
    });
    expect(build({})).toEqual({
      sql: BASE + ' ORDER BY r.id ASC LIMIT 200',
      params: ['ws', 'ds'],
    });
  });

  it('uses the extra row only to decide nextOffset', async () => {
    const run = async (found: number, query: ListRowsQuery) => {
      const queries: { sql: string; params: unknown[] }[] = [];
      const client = {
        query: async (sql: string, params: unknown[] = []) => {
          queries.push({ sql, params });
          if (sql === MEMBERSHIP_SQL) return { rows: [{ ok: 1 }] };
          if (sql === DATA_SOURCE_ID_SQL) return { rows: [{ id: params[1] }] };
          if (sql === DATA_SOURCE_PROPERTIES_SQL) return { rows: PROPS };
          if (sql.startsWith(BASE))
            return {
              rows: Array.from({ length: found }, (_, i) => ({
                id: 'r' + String(i),
                page_id: 'p' + String(i),
                values: {},
              })),
            };
          return { rows: [] };
        },
        release: () => undefined,
      };
      const pool = { connect: async () => client } as unknown as Pool;
      const store = createPostgresDatabaseRowsStore({ pool });
      const result = await store.listRows(USER, randomUUID(), randomUUID(), query);
      return { result, select: queries.find((q) => q.sql.startsWith(BASE)) };
    };

    const more = await run(3, { page: { limit: 2, offset: 4 } });
    expect(more.select?.params.slice(2)).toEqual([3, 4, USER]);
    expect(ids(more.result.rows)).toEqual(['r0', 'r1']);
    expect(more.result.nextOffset).toBe(6);
    const last = await run(2, { page: { limit: 2, offset: 4 } });
    expect(ids(last.result.rows)).toEqual(['r0', 'r1']);
    expect(last.result.nextOffset).toBeNull();
    const unpaged = await run(2, {});
    expect(Object.keys(unpaged.result)).toEqual(['rows']);
  });
});
