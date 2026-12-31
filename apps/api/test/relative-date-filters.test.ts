import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import {
  buildListRowsSql,
  buildRowCountSql,
  buildViewRowsSql,
  validateListRowsQuery,
  validateRowCountFilters,
  validateStoredViewRowsQuery,
} from '../src/database-rows';
import type { DatabaseRowDto, DatabaseRowsStore } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  SELECT_VIEW_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import { MEMBERSHIP_SQL } from '../src/postgres-store';
import { createApiServer } from '../src/server';
import {
  RELATIVE_BAD_FILTERS,
  RELATIVE_CLOCKS,
  RELATIVE_FILTERS,
  RELATIVE_PROPS,
  RELATIVE_ROWS,
  relativeMatches,
} from './relative-date-cases';

const USER = resolveStubUserId('relative-alice');
const WS = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c13';
const DS = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c21';
const VIEW = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c51';
const DAY_MS = 86_400_000;
const TYPES = new Map<string, string>(RELATIVE_PROPS.map(({ name, type }) => [name, type]));
const [MONDAY] = RELATIVE_CLOCKS;
const servers: Server[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** A server with the rows of the cases. Every read of the clock moves it by a day. */
async function setup() {
  const clock = { time: MONDAY.now as string, reads: 0 };
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: WS, memberIds: [USER] }],
    now: () => new Date(Date.parse(clock.time) + DAY_MS * clock.reads++),
  });
  const at = (time: string): void => void Object.assign(clock, { time, reads: 0 });
  const server: Server = createApiServer({ databaseRowsStore: store });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No TCP address');
  const base = `http://127.0.0.1:${address.port}/v1/workspaces/${WS}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: 'Bearer stub:relative-alice' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as unknown };
  };
  const ok = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const { status, json } = await call(method, path, body);
    expect(status, JSON.stringify(json)).toBeLessThan(300);
    return json;
  };
  const made = await ok('POST', '/databases', { title: 'D', properties: RELATIVE_PROPS });
  const ds = (made as { dataSourceId: string }).dataSourceId;
  for (const { Created, Edited, ...values } of RELATIVE_ROWS) {
    at(Created);
    const { id } = await store.addRow(USER, WS, ds, values);
    at(Edited);
    await store.updateRow?.(USER, WS, ds, id, { values });
  }
  const src = '/data-sources/' + ds;
  let views = 0;
  const addView = async (config: object) => {
    const body = { name: 'V' + String(views++), config };
    return ((await ok('POST', src + '/views', body)) as { id: string }).id;
  };
  return { at, clock, call, ok, src, addView };
}

const namesOf = (json: unknown): string[] =>
  (json as { rows: DatabaseRowDto[] }).rows.map((row) => String(row.values['Name'])).sort();

describe('relative date filters over HTTP (in-memory)', () => {
  it.each(RELATIVE_CLOCKS)(
    'selects the days of every range on $title',
    { timeout: 30_000 },
    async (clock) => {
      const { at, ok, src, addView } = await setup();
      for (const filter of RELATIVE_FILTERS) {
        const label = Object.values(filter).join(' ');
        const matches = relativeMatches(clock, filter);
        const filters = [filter];
        at('2001-02-03T04:05:06.789Z');
        const path = `${src}/views/${await addView({ filters })}`;
        const params = new URLSearchParams({ filterProp: filter.prop, ...filter }).toString();
        const read = async (method: string, url: string, body?: unknown) => {
          at(clock.now);
          return ok(method, url, body);
        };
        for (const json of [
          await read('GET', `${src}/rows?${params}`),
          await read('POST', src + '/rows/query', { filters }),
          await read('GET', path + '/rows'),
        ])
          expect(namesOf(json), label).toEqual(matches);
        for (const json of [
          await read('POST', src + '/rows/count', { filters }),
          await read('GET', path + '/rows/count'),
        ])
          expect(json, label).toEqual({ count: matches.length });
        const { config } = (await ok('GET', path)) as { config: object };
        expect(config, label).toMatchObject({ filters });
      }
    },
  );

  it('reads the clock once for all filters, the rows, nextOffset, and formulas', async () => {
    const { at, clock, ok, src, addView } = await setup();
    const today = { type: 'date', value: '2026-03-02T00:00:00.000Z' };
    const config = { expression: 'today()' };
    await ok('POST', src + '/properties', { name: 'Now', type: 'formula', config });
    const filters = [
      { prop: 'Day', op: 'within', value: 'today' },
      { prop: 'Created', op: 'lte', value: 'today' },
      { prop: 'Edited', op: 'gt', value: 'yesterday' },
    ];
    const view = `${src}/views/${await addView({ filters })}/rows`;
    for (const [method, path, body] of [
      ['GET', src + '/rows?filterProp=Day&op=eq&value=today&limit=1'],
      ['POST', src + '/rows/query', { filters, limit: 1 }],
      ['GET', view + '?limit=1'],
    ] as const) {
      at(MONDAY.now);
      expect(await ok(method, path, body), path).toMatchObject({
        rows: [{ values: { Name: '2026-03-02', Now: today } }],
        nextOffset: null,
      });
      expect(clock.reads, path).toBe(1);
    }
    for (const [method, path, body] of [
      ['POST', src + '/rows/count', { filters }],
      ['GET', view + '/count'],
    ] as const) {
      at(MONDAY.now);
      expect(await ok(method, path, body), path).toEqual({ count: 1 });
      expect(clock.reads, path).toBe(1);
    }
  });

  it('refuses every other value and column in every endpoint', async () => {
    const { call, src } = await setup();
    for (const filter of RELATIVE_BAD_FILTERS) {
      const config = { filters: [filter] };
      const query = new URLSearchParams({ filterProp: filter.prop, ...filter }).toString();
      for (const [method, path, body, code] of [
        ['GET', '/rows?' + query, undefined, 'invalid_query'],
        ['POST', '/rows/query', config, 'invalid_body'],
        ['POST', '/rows/count', config, 'invalid_body'],
        ['POST', '/views', { name: 'Bad', config }, 'invalid_body'],
      ] as const)
        expect(await call(method, src + path, body), JSON.stringify(filter)).toMatchObject({
          status: 400,
          json: { error: { code } },
        });
      expect(() => validateStoredViewRowsQuery(TYPES, config)).toThrow(
        expect.objectContaining({ code: 'invalid_query' }),
      );
    }
  });
});

describe('SQL of relative dates', () => {
  const FROM = 'FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2';
  const now = new Date(MONDAY.now);

  it.each([
    [
      'Day',
      ['Day', '2026-03-02', '2026-03-08'],
      "(jsonb_typeof(r.values -> $3) = 'string' AND length(r.values ->> $3) = 10 AND (r.values ->> $3) >= $4 AND (r.values ->> $3) <= $5)",
    ],
    ...[
      ['Created', 'created_at'],
      ['Edited', 'updated_at'],
    ].map(
      ([prop = '', column]) =>
        [
          prop,
          ['2026-03-02', '2026-03-08'],
          `(r.${column} >= ($3::date::timestamp AT TIME ZONE 'UTC') AND r.${column} < (($4::date + 1)::timestamp AT TIME ZONE 'UTC'))`,
        ] as const,
    ),
  ] as const)('binds both days of a range for %s', (prop, bound, condition) => {
    const filter = { prop, op: 'within', value: 'this_week' } as const;
    const list = validateListRowsQuery(TYPES, { filter }, now);
    const view = validateStoredViewRowsQuery(TYPES, { filters: [filter] }, undefined, now);
    for (const { sql, params } of [
      buildListRowsSql('ws', 'ds', list, null),
      buildViewRowsSql('ws', 'ds', view, null),
    ]) {
      expect(sql).toContain(`${FROM} AND ${condition} ORDER BY r.id ASC LIMIT 200`);
      expect(params).toEqual(['ws', 'ds', ...bound]);
    }
    const filters = validateRowCountFilters(TYPES, [filter], now);
    const count = buildRowCountSql('ws', 'ds', filters, 'reader');
    expect(count.sql).toContain(`SELECT count(*)::int AS count ${FROM} AND ${condition} AND r.`);
    expect(count.params).toEqual(['ws', 'ds', ...bound, 'reader']);
  });

  it('compares with a relative day exactly like with the fixed one', () => {
    for (const { prop, op, value } of RELATIVE_FILTERS) {
      if (op === 'within') continue;
      const build = (day: string) =>
        validateListRowsQuery(TYPES, { filter: { prop, op, value: day } }, now);
      expect(build(value)).toEqual(build(MONDAY.ranges[value][0]));
    }
  });
});

describe('the clock of the Postgres store', () => {
  const filters = [
    { prop: 'Day', op: 'eq', value: 'today' },
    { prop: 'Day', op: 'within', value: 'yesterday' },
  ] as const;
  const page = { limit: 1, offset: 0 };
  const bound = ['Day', '2026-03-02', 'Day', '2026-03-01', '2026-03-01'];
  const calls: [string, (store: DatabaseRowsStore) => Promise<unknown> | undefined, string[]][] = [
    ['listRows', (s) => s.listRows(USER, WS, DS, { filter: filters[0], page }), bound.slice(0, 2)],
    ['queryRows', (s) => s.queryRows?.(USER, WS, DS, { filters, sorts: [], page }), bound],
    ['listViewRows', (s) => s.listViewRows?.(USER, WS, DS, VIEW, page), bound],
    ['countRows', (s) => s.countRows?.(USER, WS, DS, { filters }), bound],
    ['countRows of a view', (s) => s.countRows?.(USER, WS, DS, { viewId: VIEW }), bound],
  ];

  function fake() {
    const params: (readonly unknown[])[] = [];
    const answers = new Map<string, readonly unknown[]>([
      [MEMBERSHIP_SQL, [{}]],
      [DATA_SOURCE_ID_SQL, [{ id: DS, access_level: null }]],
      [DATA_SOURCE_PROPERTIES_SQL, RELATIVE_PROPS],
      [SELECT_VIEW_SQL, [{ id: VIEW, name: 'V', config: { filters }, position: 0 }]],
    ]);
    const client = {
      query: async (sql: string, bind: readonly unknown[] = []) => {
        if (sql.includes(' FROM rows r ')) params.push(bind);
        return { rows: answers.get(sql) ?? (sql.includes('count(*)') ? [{ count: 0 }] : []) };
      },
      release: () => undefined,
    };
    return { pool: { connect: async () => client } as unknown as Pool, params };
  }

  it.each(calls)('%s reads it once and otherwise uses the real time', async (_name, run, days) => {
    const { pool, params } = fake();
    let reads = 0;
    const now = () => new Date(Date.parse(MONDAY.now) + DAY_MS * reads++);
    await run(createPostgresDatabaseRowsStore({ pool, now }));
    expect(reads).toBe(1);
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(MONDAY.now) });
    await run(createPostgresDatabaseRowsStore({ pool }));
    expect(params).toHaveLength(2);
    for (const bind of params) expect(bind.slice(2, 2 + days.length)).toEqual(days);
  });
});
