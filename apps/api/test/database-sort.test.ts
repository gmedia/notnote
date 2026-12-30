import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DATABASE_PROPERTY_TYPES,
  buildListRowsSql,
  buildViewRowsSql,
  validateListRowsQuery,
  validateStoredViewRowsQuery,
  validateViewConfigForTypes,
} from '../src/database-rows';
import type { CreateDatabasePropertyInput, RowValues } from '../src/database-rows';
import { compareRows, createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import { SORT_CASES } from './database-sort-cases';

const BASE =
  'SELECT r.id, r.page_id, r.values FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2';
const ORDERS = ['asc', 'desc'] as const;
const EACH = SORT_CASES.flatMap((sortCase) =>
  ORDERS.map((order) => ({ type: sortCase.type, order, sortCase })),
);

async function seeded(properties: CreateDatabasePropertyInput[], items: readonly RowValues[]) {
  let next = 999_999_999_999;
  const store = createInMemoryDatabaseRowsStore({
    createId: () => {
      next -= 1;
      return '00000000-0000-4000-8000-' + String(next);
    },
  });
  const ws = randomUUID();
  const ds = (await store.createDatabase('u', ws, { title: 'D', properties })).dataSourceId;
  for (const values of items) await store.addRow('u', ws, ds, values);
  return { store, ws, ds };
}

describe('sorting by a single-value type', () => {
  it('has a case for every type with stored values except multi_select', () => {
    const other = [
      'multi_select',
      'created_time',
      'last_edited_time',
      'relation',
      'rollup',
      'formula',
    ];
    expect(SORT_CASES.map((c) => c.type).sort()).toEqual(
      DATABASE_PROPERTY_TYPES.filter((type) => !other.includes(type)).sort(),
    );
  });

  it.each(EACH)('builds the $type $order SQL for a list and for a view', ({ order, sortCase }) => {
    const types = new Map([['V', sortCase.type]]);
    const sort = { prop: 'V', order };
    const expected = {
      sql: `${BASE} ORDER BY ${sortCase.sql[order]}, r.id ASC LIMIT 200`,
      params: ['ws', 'ds', 'V'],
    };
    expect(buildListRowsSql('ws', 'ds', validateListRowsQuery(types, { sort }), null)).toEqual(
      expected,
    );
    const config = validateViewConfigForTypes(types, { sorts: [sort] });
    expect(config.sorts).toEqual([sort]);
    expect(buildViewRowsSql('ws', 'ds', validateStoredViewRowsQuery(types, config), null)).toEqual(
      expected,
    );
  });

  it.each(EACH)('orders $type $order in memory for any input order', ({ order, sortCase }) => {
    const { sorts } = validateStoredViewRowsQuery(new Map([['V', sortCase.type]]), {
      sorts: [{ prop: 'V', order }],
    });
    const rows = sortCase.rows.map((row) => ({
      id: row.key,
      values: (Object.hasOwn(row, 'value') ? { V: row.value } : {}) as RowValues,
    }));
    const expected = sortCase.expected[order].flatMap((group) => [...group].sort());
    for (const input of [rows, rows.toReversed()])
      expect(input.toSorted((a, b) => compareRows(a, b, sorts)).map((row) => row.id)).toEqual(
        expected,
      );
  });

  it('rejects multi_select in a query, a new view and a stored view', () => {
    const types = new Map([['Tags', 'multi_select']]);
    const sort = { prop: 'Tags', order: 'asc' };
    const code = (value: string) => expect.objectContaining({ code: value });
    expect(() => validateListRowsQuery(types, { sort })).toThrow(code('invalid_query'));
    expect(() => validateStoredViewRowsQuery(types, { sorts: [sort] })).toThrow(
      code('invalid_query'),
    );
    expect(() => validateViewConfigForTypes(types, { sorts: [sort] })).toThrow(
      code('invalid_body'),
    );
  });
});

describe('several sorts and paging', () => {
  const PROPS: CreateDatabasePropertyInput[] = [
    { name: 'Name', type: 'title' },
    { name: 'Notes', type: 'text' },
    { name: 'Due', type: 'date' },
    { name: 'Done', type: 'checkbox' },
  ];

  it('mixes a date sort and a text sort that place missing values differently', async () => {
    const { store, ws, ds } = await seeded(PROPS, [
      { Name: 'a', Due: '2026-01-02', Notes: 'x' },
      { Name: 'b', Notes: 'x' },
      { Name: 'c', Due: '2026-01-02' },
      { Name: 'd', Due: '2026-03-01', Notes: 'x' },
      { Name: 'e' },
      { Name: 'f', Due: '2026-01-02', Notes: 'y' },
    ]);
    const sorts = [
      { prop: 'Due', order: 'desc' },
      { prop: 'Notes', order: 'desc' },
    ];
    const view = await store.createView?.('u', ws, ds, { name: 'V', config: { sorts } });
    const rows = await store.listViewRows?.('u', ws, ds, view?.id ?? '');
    if (rows === undefined || 'rows' in rows) throw new Error('a plain row list was expected');
    expect(rows.map((row) => row.values['Name'])).toEqual(['d', 'c', 'f', 'a', 'e', 'b']);

    const types = new Map(PROPS.map((p) => [p.name, p.type]));
    expect(
      buildViewRowsSql('ws', 'ds', validateStoredViewRowsQuery(types, { sorts }), null),
    ).toEqual({
      sql:
        BASE +
        " ORDER BY CASE WHEN jsonb_typeof(r.values -> $3) = 'string'" +
        " THEN substring((r.values ->> $3) from '^[0-9]{4}-[0-9]{2}-[0-9]{2}$') END DESC NULLS LAST," +
        ' (r.values ->> $4) DESC, r.id ASC LIMIT 200',
      params: ['ws', 'ds', 'Due', 'Notes'],
    });
  });

  it('pages over a date sort without repeating or missing a row', async () => {
    const days = ['2026-02-01', undefined, '2025-12-31', '2026-02-01', undefined, '2026-01-15'];
    const { store, ws, ds } = await seeded(
      PROPS,
      days.map((day, i) => ({ Name: 'r' + String(i), ...(day === undefined ? {} : { Due: day }) })),
    );
    for (const [order, names] of [
      ['asc', ['r2', 'r5', 'r3', 'r0', 'r4', 'r1']],
      ['desc', ['r3', 'r0', 'r5', 'r2', 'r4', 'r1']],
    ] as const) {
      const sort = { prop: 'Due', order };
      for (const limit of [1, 2, 4, 6]) {
        const read: unknown[] = [];
        let offset: number | null = 0;
        while (offset !== null) {
          const page = await store.listRows('u', ws, ds, { sort, page: { limit, offset } });
          read.push(...page.rows.map((row) => row.values['Name']));
          offset = page.nextOffset ?? null;
        }
        expect(read, `${order} ${String(limit)}`).toEqual(names);
      }
    }
    const query = { sort: { prop: 'Due', order: 'asc' }, page: { limit: 2, offset: 4 } };
    const built = buildListRowsSql(
      'ws',
      'ds',
      validateListRowsQuery(new Map([['Due', 'date']]), query),
      null,
    );
    expect(built.sql.endsWith(' ASC NULLS LAST, r.id ASC LIMIT $4 OFFSET $5')).toBe(true);
    expect(built.params).toEqual(['ws', 'ds', 'Due', 3, 4]);
  });
});
