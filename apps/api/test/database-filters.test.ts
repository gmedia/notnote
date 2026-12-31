import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DATABASE_PROPERTY_TYPES,
  ROW_FILTER_OPS,
  buildListRowsSql,
  isIsoCalendarDate,
  matchesValidatedFilter,
  parseListRowsQueryParams,
  validateListRowsQuery,
  validateRowValues,
} from '../src/database-rows';
import type { DatabasePropertyType, ListRowsQuery, RowValues } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import { createApiServer } from '../src/server';

const ALL_TYPES = [
  'title',
  'text',
  'number',
  'checkbox',
  'select',
  'multi_select',
  'status',
  'date',
  'url',
  'email',
  'phone',
  'created_time',
  'last_edited_time',
  'relation',
  'rollup',
  'formula',
] as const;
const ALL_OPS = [
  'eq',
  'neq',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_empty',
  'is_not_empty',
  'within',
] as const;
const PROPS = [
  { name: 'Name', type: 'title' },
  { name: 'Notes', type: 'text' },
  { name: 'Score', type: 'number' },
  { name: 'Done', type: 'checkbox' },
  { name: 'Color', type: 'select' },
  { name: 'Tags', type: 'multi_select' },
  { name: 'Stage', type: 'status' },
  { name: 'Due', type: 'date' },
  { name: 'Site', type: 'url' },
  { name: 'Contact', type: 'email' },
  { name: 'Phone', type: 'phone' },
  { name: 'Created', type: 'created_time' },
  { name: 'Edited', type: 'last_edited_time' },
] satisfies readonly { name: string; type: DatabasePropertyType }[];
// The memory database of these tests has no relation or rollup, which would need a second one,
// and no formula, which would need a config.
const TYPES = new Map<string, string>(
  [
    ...PROPS,
    { name: 'Links', type: 'relation' },
    { name: 'Sum', type: 'rollup' },
    { name: 'Double', type: 'formula' },
  ].map((p) => [p.name, p.type]),
);
const PROP_OF: Record<(typeof ALL_TYPES)[number], string> = {
  title: 'Name',
  text: 'Notes',
  number: 'Score',
  checkbox: 'Done',
  select: 'Color',
  multi_select: 'Tags',
  status: 'Stage',
  date: 'Due',
  url: 'Site',
  email: 'Contact',
  phone: 'Phone',
  created_time: 'Created',
  last_edited_time: 'Edited',
  relation: 'Links',
  rollup: 'Sum',
  formula: 'Double',
};

const ALLOWED_NON_EMPTY: Record<DatabasePropertyType, readonly string[]> = {
  title: ['eq', 'neq', 'contains', 'not_contains', 'starts_with', 'ends_with'],
  text: ['eq', 'neq', 'contains', 'not_contains', 'starts_with', 'ends_with'],
  url: ['eq', 'neq', 'contains', 'not_contains', 'starts_with', 'ends_with'],
  email: ['eq', 'neq', 'contains', 'not_contains', 'starts_with', 'ends_with'],
  phone: ['eq', 'neq', 'contains', 'not_contains', 'starts_with', 'ends_with'],
  select: ['eq', 'neq'],
  status: ['eq', 'neq'],
  number: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'],
  date: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'within'],
  checkbox: ['eq', 'neq'],
  multi_select: ['contains', 'not_contains'],
  created_time: ['eq', 'gt', 'gte', 'lt', 'lte', 'within'],
  last_edited_time: ['eq', 'gt', 'gte', 'lt', 'lte', 'within'],
  relation: ['contains'],
  rollup: [],
  formula: [],
};
const isTime = (type: DatabasePropertyType): boolean => type.endsWith('_time');

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (e: unknown) {
    expect(e).toBeInstanceOf(Error);
    expect((e as { code?: string }).code).toBe(code);
    return;
  }
  throw new Error('Expected function to throw ' + code);
}

const goodValueForOp = (type: DatabasePropertyType, op: string): string => {
  if (op === 'is_empty' || op === 'is_not_empty') return '';
  if (op === 'within') return 'this_week';
  if (type === 'number') return '2';
  if (type === 'date' || isTime(type)) return '2026-01-15';
  if (type === 'checkbox') return 'true';
  if (type === 'relation') return '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c13';
  return 'red';
};

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    if (s.listening) await new Promise((r) => s.close(r));
  }
});

async function startHttp(): Promise<string> {
  const server: Server = createApiServer({ databaseRowsStore: createInMemoryDatabaseRowsStore() });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('No TCP address');
  return `http://127.0.0.1:${addr.port}`;
}

function placeholderNumbers(sql: string): number[] {
  return (sql.match(/\$(\d+)/g) ?? []).map((m) => Number.parseInt(m.slice(1), 10));
}

function expectDensePlaceholders(sql: string, params: readonly unknown[]): void {
  const nums = placeholderNumbers(sql);
  expect(nums.length).toBeGreaterThan(0);
  expect(Math.max(...nums)).toBe(params.length);
  const unique = new Set(nums);
  for (let i = 1; i <= params.length; i += 1) expect(unique.has(i)).toBe(true);
  expect(unique.size).toBe(params.length);
}

describe('constants and row value validation (11 types)', () => {
  it('exports exact 16 property types and 13 filter ops in order', () => {
    expect([...DATABASE_PROPERTY_TYPES]).toEqual([...ALL_TYPES]);
    expect([...ROW_FILTER_OPS]).toEqual([...ALL_OPS]);
  });

  it('validates all 11 row value types (valid stored unchanged, invalid 400 invalid_body)', () => {
    const valid: Record<string, unknown> = {
      Name: 'Page',
      Notes: '',
      Score: -2.5,
      Done: false,
      Color: ' red ',
      Tags: ['a', ' b '],
      Stage: 'Todo',
      Due: '2028-02-29',
      Site: 'https://example.com/a?b=c',
      Contact: 'a.b@example.co',
      Phone: '+62 (21) 12345-67',
    };
    const res = validateRowValues(valid, TYPES);
    expect(res.values).toEqual(valid);
    expect(res.pageTitle).toBe('Page');

    const badByType: Record<DatabasePropertyType, unknown[]> = {
      title: ['', 'x'.repeat(501), 5],
      text: ['x'.repeat(20_001), 7],
      number: ['5', Number.NaN, Number.POSITIVE_INFINITY],
      checkbox: ['true', 1],
      select: ['   ', '', 'x'.repeat(201), 3],
      multi_select: [['a', 'a'], [' '], Array.from({ length: 21 }, (_, i) => 't' + i), 'a', [5]],
      status: ['', ' \t ', 'x'.repeat(201)],
      date: ['2026-02-30', '2026-13-01', '2026-2-03', '2028-02-29T00:00:00Z'],
      url: ['javascript:alert(1)', 'data:text/plain,hi', 'not-a-url', 'ftp://x.io/a', ''],
      email: ['bad@@x', '@x.com', 'a@', 'a b@c.d', 'a'.repeat(65) + '@b.co', 'ab'],
      created_time: ['2026-01-01T00:00:00.000Z', '2026-01-01', null],
      last_edited_time: ['2026-01-01T00:00:00.000Z', '2026-01-01', null],
      phone: ['abcde', '1234', '+62 12-34x', '123456789012345678901234567890123'],
      relation: [null, 'x', ['x']],
      rollup: [null, 5, { type: 'number', value: 5 }],
      formula: [null, 5, { type: 'number', value: 5 }],
    };
    for (const type of ALL_TYPES) {
      const name = PROP_OF[type];
      for (const bad of badByType[type]) {
        expectCode(() => validateRowValues({ [name]: bad }, TYPES), 'invalid_body');
      }
    }
    expect(isIsoCalendarDate('2026-02-30')).toBe(false);
    expect(isIsoCalendarDate('2028-02-29')).toBe(true);
    expect(isIsoCalendarDate(20280229)).toBe(false);
    expect(validateRowValues({ Tags: [] }, TYPES).values).toEqual({ Tags: [] });
    expect(validateRowValues({}, TYPES)).toEqual({ values: {}, pageTitle: '' });
    expectCode(() => validateRowValues({ Unknown: 'x' }, TYPES), 'invalid_body');
  });

  it('checks boundary rules for email, phone, multi_select and url lengths', () => {
    expect(
      validateRowValues({ Contact: 'a'.repeat(64) + '@b.co' }, TYPES).values['Contact'],
    ).toHaveLength(69);
    expect(validateRowValues({ Phone: '() 12345' }, TYPES).values['Phone']).toBe('() 12345');
    expectCode(() => validateRowValues({ Phone: '12345' + 'a' }, TYPES), 'invalid_body');
    expectCode(() => validateRowValues({ Phone: '() +-' }, TYPES), 'invalid_body');
    expectCode(() => validateRowValues({ Phone: '12345'.padEnd(33, '0') }, TYPES), 'invalid_body');
    expectCode(() => validateRowValues({ Site: 'http://' }, TYPES), 'invalid_body');
  });
});

describe('filter/sort operator matrix and query param parsing', () => {
  it('enforces exact 16x13 operator matrix and value rules with invalid_query', () => {
    for (const type of ALL_TYPES) {
      const prop = PROP_OF[type];
      for (const op of ALL_OPS) {
        const allowed =
          (!isTime(type) &&
            type !== 'rollup' &&
            type !== 'formula' &&
            (op === 'is_empty' || op === 'is_not_empty')) ||
          ALLOWED_NON_EMPTY[type].includes(op);
        const value = goodValueForOp(type, op);
        if (allowed) {
          const v = validateListRowsQuery(TYPES, { filter: { prop, op, value } });
          expect(v.filter?.prop).toBe(prop);
        } else {
          expectCode(
            () => validateListRowsQuery(TYPES, { filter: { prop, op, value } }),
            'invalid_query',
          );
        }
      }
    }
    const badVals: Array<[string, string, string]> = [
      ['Name', 'starts_with', ''],
      ['Site', 'starts_with', ''],
      ['Name', 'ends_with', ''],
      ['Score', 'contains', '1'],
      ['Score', 'eq', 'abc'],
      ['Score', 'gt', '1e400'],
      ['Due', 'gte', '2026-02-30'],
      ['Done', 'eq', 'yes'],
      ['Done', 'neq', 'TRUE'],
      ['Color', 'contains', 'r'],
      ['Stage', 'not_contains', 'r'],
      ['Tags', 'eq', 'a'],
      ['Tags', 'starts_with', 'a'],
      ['Tags', 'ends_with', 'a'],
      ['Name', 'eq', 'a' + String.fromCharCode(0)],
      ['Notes', 'eq', 'x'.repeat(2001)],
    ];
    for (const [prop, op, value] of badVals) {
      expectCode(
        () => validateListRowsQuery(TYPES, { filter: { prop, op, value } }),
        'invalid_query',
      );
    }
    expect(
      validateListRowsQuery(TYPES, { filter: { prop: 'Notes', op: 'eq', value: 'x'.repeat(2000) } })
        .filter?.value,
    ).toHaveLength(2000);
    expectCode(
      () => validateListRowsQuery(TYPES, { filter: { prop: 'Nope', op: 'eq', value: 'a' } }),
      'invalid_query',
    );

    for (const t of [...TYPES.keys()].filter(
      (name) => !['Tags', 'Links', 'Sum', 'Double'].includes(name),
    )) {
      expect(validateListRowsQuery(TYPES, { sort: { prop: t, order: 'desc' } }).sort).toEqual({
        prop: t,
        order: 'desc',
        type: TYPES.get(t),
      });
    }
    for (const t of ['Tags', 'Links', 'Sum', 'Double', 'Nope']) {
      expectCode(
        () => validateListRowsQuery(TYPES, { sort: { prop: t, order: 'asc' } }),
        'invalid_query',
      );
    }
    expectCode(
      () => validateListRowsQuery(TYPES, { sort: { prop: 'Score', order: 'up' } }),
      'invalid_query',
    );
  });

  it('returns HTTP 400 invalid_query over loopback for disallowed ops and sorts', async () => {
    const url = await startHttp();
    const auth = { authorization: 'Bearer stub:alice', 'content-type': 'application/json' };
    const wsRes = await fetch(url + '/v1/workspaces', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ name: 'W', slug: 'w-filters-matrix' }),
    });
    const ws = ((await wsRes.json()) as { id: string }).id;
    const dbRes = await fetch(`${url}/v1/workspaces/${ws}/databases`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ title: 'All', properties: PROPS }),
    });
    expect(dbRes.status).toBe(201);
    const ds = ((await dbRes.json()) as { dataSourceId: string }).dataSourceId;
    const rp = `${url}/v1/workspaces/${ws}/data-sources/${ds}/rows`;
    const qs = (o: Record<string, string>) => new URLSearchParams(o).toString();
    const badQueries = [
      qs({ filterProp: 'Score', op: 'contains', value: '1' }),
      qs({ filterProp: 'Color', op: 'contains', value: 'r' }),
      qs({ filterProp: 'Done', op: 'gt', value: 'true' }),
      qs({ filterProp: 'Tags', op: 'eq', value: 'a' }),
      qs({ filterProp: 'Due', op: 'lt', value: '2026-02-30' }),
      qs({ sortProp: 'Tags', order: 'asc' }),
      qs({ filterProp: 'Notes', op: 'eq' }),
      qs({ op: 'is_empty' }),
    ];
    for (const q of badQueries) {
      const r = await fetch(`${rp}?${q}`, { headers: auth });
      const j = (await r.json()) as { error?: { code?: string } };
      expect(r.status, q).toBe(400);
      expect(j.error?.code, q).toBe('invalid_query');
    }
    const okQs = qs({ filterProp: 'Tags', op: 'is_empty' });
    const okRes = await fetch(`${rp}?${okQs}`, { headers: auth });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ rows: [] });
  });

  it('parses query params with is_empty without value and strict value rules otherwise', () => {
    const emptyQ = parseListRowsQueryParams(new URLSearchParams('filterProp=X&op=is_empty'));
    expect(emptyQ).toEqual({ filter: { prop: 'X', op: 'is_empty', value: '' } });
    const notEmptyQ = parseListRowsQueryParams(new URLSearchParams('filterProp=X&op=is_not_empty'));
    expect(notEmptyQ).toEqual({ filter: { prop: 'X', op: 'is_not_empty', value: '' } });
    for (const q of [
      'filterProp=X&op=eq',
      'op=is_empty',
      'op=is_not_empty&value=x',
      'filterProp=X&op=badop',
      'filterProp=X&op=eq&value=a' + String.fromCharCode(0),
      'filterProp=X&op=eq&value=' + 'a'.repeat(2001),
      'order=sideways',
      'value=a',
    ]) {
      expectCode(() => parseListRowsQueryParams(new URLSearchParams(q)), 'invalid_query');
    }
  });
});

describe('buildListRowsSql dynamic parameters and literal safety', () => {
  const wsId = 'ws-uuid';
  const dsId = 'ds-uuid';
  // Without a time column, the rows are selected exactly as before there were any.
  const TYPES = new Map<string, string>(
    PROPS.filter(({ type }) => !isTime(type)).map((p) => [p.name, p.type]),
  );

  it('binds multi-placeholder filters and number sort densely with exact ordered params', () => {
    const qNotEmpty = validateListRowsQuery(TYPES, {
      filter: { prop: 'Tags', op: 'is_not_empty', value: '' },
      sort: { prop: 'Score', order: 'asc' },
    });
    const a = buildListRowsSql(wsId, dsId, qNotEmpty, null);
    expect(a.params).toEqual([wsId, dsId, 'Tags', 'Score']);
    expectDensePlaceholders(a.sql, a.params);
    expect(a.sql).toBe(
      "SELECT r.id, r.page_id, r.values FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2 AND (r.values -> $3 IS NOT NULL AND r.values -> $3 <> '[]'::jsonb AND r.values ->> $3 <> '') ORDER BY CASE WHEN jsonb_typeof(r.values -> $4) = 'number' THEN (r.values ->> $4)::numeric END ASC NULLS LAST, r.id ASC LIMIT 200",
    );

    const qGte = validateListRowsQuery(TYPES, {
      filter: { prop: 'Score', op: 'gte', value: '5' },
      sort: { prop: 'Score', order: 'desc' },
    });
    const b = buildListRowsSql(wsId, dsId, qGte, null);
    expect(b.params).toEqual([wsId, dsId, 'Score', '5', 'Score']);
    expectDensePlaceholders(b.sql, b.params);
    expect(b.sql).toContain(
      "AND (jsonb_typeof(r.values -> $3) = 'number' AND (r.values ->> $3)::numeric >= $4) ORDER BY CASE WHEN jsonb_typeof(r.values -> $5) = 'number' THEN (r.values ->> $5)::numeric END DESC NULLS LAST, r.id ASC LIMIT 200",
    );

    const qIsEmpty = validateListRowsQuery(TYPES, {
      filter: { prop: 'Due', op: 'is_empty', value: 'ignored-value' },
    });
    const c = buildListRowsSql(wsId, dsId, qIsEmpty, null);
    expect(c.params).toEqual([wsId, dsId, 'Due']);
    expect(c.sql).toContain("AND (r.values -> $3 IS NULL OR r.values ->> $3 = '')");
    expectDensePlaceholders(c.sql, c.params);

    const none = buildListRowsSql(wsId, dsId, {}, null);
    expect(none.params).toEqual([wsId, dsId]);
    expect(none.sql).toBe(
      'SELECT r.id, r.page_id, r.values FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2 ORDER BY r.id ASC LIMIT 200',
    );
  });

  it('emits guarded date, checkbox, string neq and original text fragments safely', () => {
    const cases: Array<[ListRowsQuery, string]> = [
      [{ filter: { prop: 'Name', op: 'eq', value: 'a' } }, '(r.values ->> $3) = $4'],
      [
        { filter: { prop: 'Name', op: 'neq', value: 'a' } },
        '(r.values ->> $3) IS DISTINCT FROM $4',
      ],
      [
        { filter: { prop: 'Notes', op: 'not_contains', value: 'a' } },
        "(position(lower($4) in lower(coalesce(r.values ->> $3, ''))) = 0)",
      ],
      [
        { filter: { prop: 'Notes', op: 'starts_with', value: 'ab' } },
        "(position(lower($4) in lower(coalesce(r.values ->> $3, ''))) = 1)",
      ],
      [
        { filter: { prop: 'Due', op: 'lt', value: '2026-05-01' } },
        "(jsonb_typeof(r.values -> $3) = 'string' AND length(r.values ->> $3) = 10 AND (r.values ->> $3) < $4)",
      ],
      [
        { filter: { prop: 'Done', op: 'neq', value: 'false' } },
        "(jsonb_typeof(r.values -> $3) = 'boolean' AND (r.values ->> $3) <> $4)",
      ],
    ];
    for (const [q, frag] of cases) {
      const out = buildListRowsSql(wsId, dsId, validateListRowsQuery(TYPES, q), null);
      expect(out.sql).toContain('AND ' + frag + ' ORDER BY');
      expectDensePlaceholders(out.sql, out.params);
      expect(out.sql.endsWith(' LIMIT 200')).toBe(true);
    }
  });

  it('keeps injection strings and literal % out of SQL and only in params', () => {
    for (const evil of ["x' OR '1'='1", '100%', "%'; DROP TABLE rows; --"]) {
      const out = buildListRowsSql(
        wsId,
        dsId,
        validateListRowsQuery(TYPES, { filter: { prop: 'Notes', op: 'contains', value: evil } }),
        null,
      );
      expect(out.sql).not.toContain(evil);
      expect(out.params).toEqual([wsId, dsId, 'Notes', evil]);
      expectDensePlaceholders(out.sql, out.params);
    }
  });
});

describe('in-memory listRows matrix, pure matcher and numeric sort', () => {
  async function seedStore() {
    const store = createInMemoryDatabaseRowsStore();
    const ws = randomUUID();
    const ds = (await store.createDatabase('u', ws, { title: 'All', properties: [...PROPS] }))
      .dataSourceId;
    const add = (values: RowValues) => store.addRow('u', ws, ds, values);
    const r0 = await add({
      Name: 'alpha',
      Notes: '100%',
      Score: 2,
      Done: true,
      Color: 'red',
      Tags: [],
      Stage: 'Todo',
      Due: '2026-01-01',
    });
    const r1 = await add({
      Name: 'beta',
      Notes: '1000',
      Score: 10,
      Done: false,
      Color: 'blue',
      Tags: ['a'],
      Stage: 'Done',
      Due: '2028-02-29',
      Phone: '12345',
    });
    const r2 = await add({
      Name: 'alphabet',
      Notes: '100%',
      Score: 30,
      Color: 'red',
      Tags: ['b', 'c'],
      Due: '2026-12-31',
    });
    const r3 = await add({ Name: 'gamma' });
    const ids = async (q: ListRowsQuery) =>
      (await store.listRows('u', ws, ds, q)).rows.map((r) => r.id).sort();
    return { store, ws, ds, ids, r0, r1, r2, r3 };
  }

  it('matches allowed operators and NULL-safe semantics across types', async () => {
    const { ids, r0, r1, r2, r3 } = await seedStore();
    const f = (prop: string, op: string, value = '') => ids({ filter: { prop, op, value } });
    const s = (...xs: string[]) => [...xs].sort();
    expect(await f('Color', 'eq', 'red')).toEqual(s(r0.id, r2.id));
    expect(await f('Color', 'neq', 'red')).toEqual(s(r1.id, r3.id));
    expect(await f('Stage', 'neq', 'Todo')).toEqual(s(r1.id, r2.id, r3.id));
    expect(await f('Score', 'neq', '2')).toEqual(s(r1.id, r2.id));
    expect(await f('Score', 'gte', '10')).toEqual(s(r1.id, r2.id));
    expect(await f('Score', 'lte', '10')).toEqual(s(r0.id, r1.id));
    expect(await f('Score', 'lt', '10')).toEqual([r0.id]);
    expect(await f('Score', 'eq', '30')).toEqual([r2.id]);
    expect(await f('Due', 'gte', '2028-02-29')).toEqual([r1.id]);
    expect(await f('Due', 'neq', '2028-02-29')).toEqual(s(r0.id, r2.id));
    expect(await f('Done', 'neq', 'true')).toEqual([r1.id]);
    expect(await f('Notes', 'not_contains', '100%')).toEqual(s(r1.id, r3.id));
    expect(await f('Notes', 'not_contains', '1000')).toEqual(s(r0.id, r2.id, r3.id));
    expect(await f('Name', 'starts_with', 'ALP')).toEqual(s(r0.id, r2.id));
    expect(await f('Tags', 'is_empty')).toEqual(s(r0.id, r3.id));
    expect(await f('Tags', 'is_not_empty')).toEqual(s(r1.id, r2.id));
    expect(await f('Phone', 'is_not_empty')).toEqual([r1.id]);
    expect(await f('Score', 'is_empty')).toEqual([r3.id]);
    expect(await f('Score', 'is_not_empty')).toEqual(s(r0.id, r1.id, r2.id));
  });

  it('sorts number numerically with missing values last in both directions and tie-break by id', async () => {
    const store = createInMemoryDatabaseRowsStore();
    const ws = randomUUID();
    const ds = (
      await store.createDatabase('u', ws, {
        title: 'N',
        properties: [
          { name: 'T', type: 'title' },
          { name: 'N', type: 'number' },
        ],
      })
    ).dataSourceId;
    const r2 = (await store.addRow('u', ws, ds, { N: 2 })).id;
    const r10 = (await store.addRow('u', ws, ds, { N: 10 })).id;
    const r30 = (await store.addRow('u', ws, ds, { N: 30 })).id;
    const m1 = (await store.addRow('u', ws, ds, {})).id;
    const m2 = (await store.addRow('u', ws, ds, {})).id;
    const missing = [...[m1, m2]].sort();
    const asc = await store.listRows('u', ws, ds, { sort: { prop: 'N', order: 'asc' } });
    const desc = await store.listRows('u', ws, ds, { sort: { prop: 'N', order: 'desc' } });
    expect(asc.rows.map((r) => r.values['N'])).toEqual([2, 10, 30, undefined, undefined]);
    expect(asc.rows.map((r) => r.id)).toEqual([r2, r10, r30, ...missing]);
    expect(desc.rows.map((r) => r.id)).toEqual([r30, r10, r2, ...missing]);
  });

  it('exposes pure matchesValidatedFilter consistent with in-memory listRows', () => {
    const filter = validateListRowsQuery(TYPES, {
      filter: { prop: 'Tags', op: 'is_empty', value: '' },
    }).filter;
    expect(filter).toBeDefined();
    if (filter === undefined) return;
    expect(matchesValidatedFilter({}, filter)).toBe(true);
    expect(matchesValidatedFilter({ Tags: [] }, filter)).toBe(true);
    expect(matchesValidatedFilter({ Tags: ['x'] }, filter)).toBe(false);
  });
});
