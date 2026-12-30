import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  parsePropertyConfigBody,
  readPropertyConfig,
  rowIdsToLink,
  validateAddPropertyInput,
  validateListRowsQuery,
  validatePropertyConfig,
  validateRowValues,
  validateViewConfigForTypes,
} from '../src/database-rows';
import type { DatabaseRowDto, RelationValueDto } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  LOCK_ROWS_SQL,
  PAGE_CHAINS_SQL,
  SELECT_ROW_FOR_UPDATE_SQL,
  SHARE_DATA_SOURCE_SQL,
  SHARE_WORKSPACE_FOR_LINKS_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import {
  DELETE_LINKS_SQL,
  INSERT_LINKS_SQL,
  LOCK_LINKED_ROWS_SQL,
  RELATION_COLUMNS_SQL,
  ROW_LINKS_SQL,
  VISIBLE_TARGETS_SQL,
} from '../src/postgres-relations';
import { CHAIN_GRANTS_CTE_SQL, MEMBERSHIP_SQL } from '../src/postgres-store';
import {
  RELATION_BAD_CONFIGS,
  RELATION_BAD_FILTERS,
  RELATION_FILTERS,
  RELATION_ROWS,
  badLinks,
} from './relation-cases';

const WS = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c13';
const DS = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c21';
const OWNER = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c01';
const GUEST = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c02';
const TYPES = new Map([
  ['Name', 'title'],
  ['Tasks', 'relation'],
]);
const PAGE = { limit: 200, offset: 0 };
const invalid = expect.objectContaining({ code: 'invalid_body' });

/** Fails instead of returning `undefined`, because the methods of the store are optional. */
function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected a value');
  return value;
}

/** Projects that link to tasks, both in memory. Every read of the clock is a second later. */
async function setup(limit?: 'one' | 'many') {
  let reads = 0;
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: WS, memberIds: [OWNER, GUEST] }],
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, reads++)),
  });
  const properties = [{ name: 'Name', type: 'title' } as const];
  const projects = await store.createDatabase(OWNER, WS, { title: 'P', properties });
  const tasks = await store.createDatabase(OWNER, WS, { title: 'T', properties });
  const src = projects.dataSourceId;
  const config = { dataSourceId: tasks.dataSourceId, ...(limit === undefined ? {} : { limit }) };
  const column = { name: 'Tasks', type: 'relation' as const, config };
  expect(await store.addProperty?.(OWNER, WS, src, column)).toEqual({ ...column, position: 1 });
  const ids = new Map<string, string>();
  for (const Name of ['x', 'y', 'z'])
    ids.set(Name, (await store.addRow(OWNER, WS, tasks.dataSourceId, { Name })).id);
  const id = (name: string): string => must(ids.get(name));
  const link = (...names: string[]) => names.map(id);
  const value = (...names: string[]): RelationValueDto => ({
    items: names.map((title) => ({ rowId: id(title), title })),
    hiddenCount: 0,
  });
  const add = (Name: string, ...names: string[]) =>
    store.addRow(OWNER, WS, src, { Name, Tasks: link(...names) });
  const get = async (row: DatabaseRowDto, user = OWNER) =>
    must(await store.getRow?.(user, WS, src, row.id));
  const patch = async (row: DatabaseRowDto, Tasks: unknown, user = OWNER) =>
    must(await store.updateRow?.(user, WS, src, row.id, { values: { Tasks } }));
  const hide = () => store.putDatabaseGrant?.(OWNER, WS, tasks.id, GUEST, 'none');
  return { store, src, tasks, id, link, value, add, get, patch, hide };
}

describe('config of a relation', () => {
  const dataSourceId = DS;

  it('needs a data source and takes a limit', () => {
    for (const config of [{ dataSourceId }, { dataSourceId, limit: 'one' }] as const) {
      expect(validatePropertyConfig('relation', config)).toEqual(config);
      expect(readPropertyConfig('relation', config)).toEqual(config);
    }
    expect(validatePropertyConfig('relation', { dataSourceId: DS.toUpperCase() })).toEqual({
      dataSourceId,
    });
    for (const config of RELATION_BAD_CONFIGS) {
      const body = { name: 'R', type: 'relation', ...(config === undefined ? {} : { config }) };
      expect(() => validateAddPropertyInput(body), JSON.stringify(config)).toThrow(invalid);
      expect(readPropertyConfig('relation', config)).toEqual({});
    }
    expect(() => parsePropertyConfigBody('relation', { dataSourceId })).toThrow(invalid);
  });

  it('must lead to a data source that the caller may read', async () => {
    const { store, src, tasks, hide } = await setup();
    const column = (name: string, id: string) =>
      ({ name, type: 'relation', config: { dataSourceId: id } }) as const;
    const missing = { code: 'data_source_not_found' };
    const add = async (user: string, id: string) =>
      store.addProperty?.(user, WS, src, column('More', id));
    await expect(add(OWNER, DS)).rejects.toMatchObject(missing);
    await hide();
    await expect(add(GUEST, tasks.dataSourceId)).rejects.toMatchObject(missing);
    const properties = [{ name: 'N', type: 'title' } as const, column('R', tasks.dataSourceId)];
    const create = (user: string) => store.createDatabase(user, WS, { title: 'D', properties });
    await expect(create(GUEST)).rejects.toMatchObject(missing);
    expect((await create(OWNER)).properties[1]).toEqual({ ...properties[1], position: 1 });
    await store.putDatabaseGrant?.(OWNER, WS, tasks.id, GUEST, 'read');
    expect(await add(GUEST, tasks.dataSourceId)).toMatchObject({ name: 'More' });
  });
});

describe('links in memory', () => {
  it('answers the links in stored order in every method and never stores them as values', async () => {
    const { store, src, link, value, add, get, patch } = await setup();
    const row = await add('a', 'y', 'x');
    expect(row.values).toEqual({ Name: 'a', Tasks: value('y', 'x') });
    const plain = await store.addRow(OWNER, WS, src, { Name: 'b' });
    expect(plain.values).toEqual({ Name: 'b', Tasks: value() });
    expect((await patch(row, link('x', 'z', 'y'))).values['Tasks']).toEqual(value('x', 'z', 'y'));
    const items = [{ rowId: plain.id, values: { Tasks: link('z') } }];
    const [changed] = must(await store.bulkUpdateRows?.(OWNER, WS, src, { items }));
    expect(changed?.values).toEqual({ Name: 'b', Tasks: value('z') });
    const added = must(
      await store.bulkAddRows?.(OWNER, WS, src, { items: [{ values: { Tasks: link('x') } }] }),
    );
    expect(added[0]?.values).toEqual({ Tasks: value('x') });

    const all = [await get(row), must(changed), ...added].sort((a, b) => (a.id < b.id ? -1 : 1));
    const view = must(await store.createView?.(OWNER, WS, src, { name: 'V' }));
    const query = { filters: [], sorts: [], page: PAGE };
    expect((await store.listRows(OWNER, WS, src, {})).rows).toEqual(all);
    expect((await store.queryRows?.(OWNER, WS, src, query))?.rows).toEqual(all);
    expect(await store.listViewRows?.(OWNER, WS, src, view.id)).toEqual(all);
    for (const { values } of store.snapshot().rows) expect(values).not.toHaveProperty('Tasks');

    for (const none of [null, []]) {
      await patch(row, link('x'));
      expect((await patch(row, none)).values['Tasks']).toEqual(value());
    }
  });

  it('refuses every other value and changes nothing', async () => {
    const { store, src, id, value, add, get } = await setup();
    const row = await add('a', 'x');
    for (const Tasks of badLinks(id('y'), row.id)) {
      const values = { Name: 'new', Tasks };
      const label = JSON.stringify(Tasks);
      const good = { rowId: row.id, values: { Name: 'b' } };
      const other = await store.addRow(OWNER, WS, src, {});
      for (const run of [
        async () => store.addRow(OWNER, WS, src, values),
        async () => store.bulkAddRows?.(OWNER, WS, src, { items: [{ values: {} }, { values }] }),
        async () => store.updateRow?.(OWNER, WS, src, row.id, { values }),
      ])
        await expect(run(), label).rejects.toEqual(invalid);
      const items = [good, { rowId: other.id, values }];
      await expect(store.bulkUpdateRows?.(OWNER, WS, src, { items })).rejects.toMatchObject({
        code: 'invalid_body',
        index: 1,
      });
      await store.deleteRow?.(OWNER, WS, src, other.id);
    }
    expect((await store.listRows(OWNER, WS, src, {})).rows).toEqual([await get(row)]);
    expect((await get(row)).values).toEqual({ Name: 'a', Tasks: value('x') });
  });

  it('takes 100 links, or one with the limit one', async () => {
    const { store, src, tasks, link, add, patch } = await setup();
    const items = Array.from({ length: 50 }, () => ({ values: {} }));
    const made: string[] = [];
    for (let i = 0; i < 2; i += 1)
      for (const row of must(await store.bulkAddRows?.(OWNER, WS, tasks.dataSourceId, { items })))
        made.push(row.id);
    const row = await add('a');
    expect((await patch(row, made)).values['Tasks']).toMatchObject({
      items: made.map((rowId) => ({ rowId, title: '' })),
    });
    await expect(patch(row, [...made, ...link('x')])).rejects.toEqual(invalid);
    expect(src).not.toBe(tasks.dataSourceId);

    const one = await setup('one');
    const single = await one.add('a', 'x');
    expect((await one.patch(single, one.link('y'))).values['Tasks']).toEqual(one.value('y'));
    await expect(one.patch(single, one.link('x', 'y'))).rejects.toEqual(invalid);
  });

  it('counts hidden links, keeps them, and never tells which rows they lead to', async () => {
    const { store, src, id, link, value, add, get, patch, hide } = await setup();
    const row = await add('a', 'x', 'y');
    await hide();
    const hidden = { items: [], hiddenCount: 2 };
    expect((await get(row, GUEST)).values['Tasks']).toEqual(hidden);
    expect((await patch(row, [], GUEST)).values['Tasks']).toEqual(hidden);
    await expect(patch(row, link('z'), GUEST)).rejects.toEqual(invalid);
    expect((await get(row)).values['Tasks']).toEqual(value('x', 'y'));
    const count = (op: 'contains' | 'is_empty' | 'is_not_empty') =>
      store.countRows?.(GUEST, WS, src, { filters: [{ prop: 'Tasks', op, value: id('x') }] });
    expect(await count('contains')).toBe(0);
    expect(await count('is_empty')).toBe(0);
    expect(await count('is_not_empty')).toBe(1);
  });

  it('filters alike in every method and refuses sorts and other operators', async () => {
    const { store, src, id, add } = await setup();
    for (const { name, tasks } of RELATION_ROWS) await add(name, ...tasks);
    const names = (rows: readonly DatabaseRowDto[]) =>
      rows.map((row) => String(row.values['Name'])).sort();
    for (const { op, matches, ...rest } of RELATION_FILTERS) {
      const value = 'task' in rest ? id(rest.task).toUpperCase() : '';
      const filter = { prop: 'Tasks', op, value };
      const listed = await store.listRows(OWNER, WS, src, { filter });
      expect(names(listed.rows), op).toEqual([...matches]);
      const query = { filters: [filter], sorts: [], page: PAGE };
      const queried = must(await store.queryRows?.(OWNER, WS, src, query));
      expect(names(queried.rows), op).toEqual([...matches]);
      expect(await store.countRows?.(OWNER, WS, src, query)).toBe(matches.length);
    }
    const bad = expect.objectContaining({ code: 'invalid_query' });
    for (const filter of RELATION_BAD_FILTERS) {
      expect(() => validateListRowsQuery(TYPES, { filter }), filter.op).toThrow(bad);
      expect(() => validateViewConfigForTypes(TYPES, { filters: [filter] })).toThrow(invalid);
    }
    const sort = { prop: 'Tasks', order: 'asc' };
    expect(() => validateListRowsQuery(TYPES, { sort })).toThrow(bad);
  });

  it('removes only links with a row or column, and copies them with a row', async () => {
    const { store, src, tasks, id, value, add, get } = await setup();
    await store.addProperty?.(OWNER, WS, src, { name: 'Edited', type: 'last_edited_time' });
    const self = { name: 'Next', type: 'relation', config: { dataSourceId: src } };
    await store.addProperty?.(OWNER, WS, src, self);
    const first = await add('a', 'x', 'y');
    const Next = [first.id];
    await store.updateRow?.(OWNER, WS, src, first.id, { values: { Next } });
    const before = await get(first);
    expect(before.values['Next']).toEqual({
      items: [{ rowId: first.id, title: 'a' }],
      hiddenCount: 0,
    });
    const copy = must(await store.duplicateRow?.(OWNER, WS, src, first.id));
    const { Next: next, Tasks } = before.values;
    expect(copy.values).toMatchObject({ Name: 'a (copy)', Next: next, Tasks });

    await store.deleteRow?.(OWNER, WS, tasks.dataSourceId, id('x'));
    expect(await get(first)).toEqual({
      ...before,
      values: { ...before.values, Tasks: value('y') },
    });
    await store.renameProperty?.(OWNER, WS, src, 'Tasks', { name: 'Work' });
    const renamed = await get(first);
    expect(renamed.values).toMatchObject({ Work: value('y'), Edited: before.values['Edited'] });
    await store.deleteProperty?.(OWNER, WS, src, 'Work');
    expect((await get(first)).values).toEqual({
      Name: 'a',
      Next: next,
      Edited: before.values['Edited'],
    });
    const again = { name: 'Work', type: 'relation', config: { dataSourceId: tasks.dataSourceId } };
    await store.addProperty?.(OWNER, WS, src, again);
    expect((await get(first)).values['Work']).toEqual(value());
  });
});

describe('links in Postgres', () => {
  const COLUMN = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c31';
  const TARGET = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c22';
  const uuid = (kind: number, n: number) =>
    `6f1f2f0e-6c0b-4d57-9f0a-${String(kind).padStart(4, '0')}${String(n).padStart(8, '0')}`;
  const rowOf = (n: number) => ({ id: uuid(1, n), page_id: uuid(2, n), values: { Name: 'a' } });
  type Link = { source: number; target: number; position: number; title: string | null };

  function fake(rowCount: number, links: readonly Link[], limit = 'many') {
    const queries: { sql: string; params: readonly unknown[] }[] = [];
    const rows = Array.from({ length: rowCount }, (_, n) => rowOf(n));
    const chain = [{ page_id: uuid(2, 0), depth: 0, level: null, database_level: null }];
    const config = { dataSourceId: TARGET, limit };
    const answers = new Map<string, readonly unknown[]>([
      [MEMBERSHIP_SQL, [{}]],
      [DATA_SOURCE_ID_SQL, [{ id: DS, access_level: null }]],
      [DATA_SOURCE_PROPERTIES_SQL, [...TYPES].map(([name, type]) => ({ name, type }))],
      [SELECT_ROW_FOR_UPDATE_SQL, rows.slice(0, 1)],
      [LOCK_ROWS_SQL, rows],
      [CHAIN_GRANTS_CTE_SQL, chain],
      [PAGE_CHAINS_SQL, rows.map((row) => ({ page_id: row.page_id, page_chain: chain }))],
      [RELATION_COLUMNS_SQL, [{ id: COLUMN, name: 'Tasks', config }]],
      [
        VISIBLE_TARGETS_SQL,
        [7, 8, 9].map((n) => ({ id: uuid(3, n), data_source_id: n === 9 ? DS : TARGET })),
      ],
      [
        ROW_LINKS_SQL,
        links.map(({ source, target, position, title }) => ({
          id: uuid(4, position),
          name: 'Tasks',
          source_row_id: uuid(1, source),
          target_row_id: uuid(3, target),
          position,
          title,
        })),
      ],
    ]);
    const client = {
      query: async (sql: string, params: readonly unknown[] = []) => {
        queries.push({ sql, params });
        const isUpdate = sql.startsWith('UPDATE rows');
        const found = isUpdate ? rows.filter((row) => row.id === params[2]) : undefined;
        return { rows: found ?? answers.get(sql) ?? (/^SELECT r\.id/.test(sql) ? rows : []) };
      },
      release: () => undefined,
    };
    const pool = { connect: async () => client } as unknown as Pool;
    const paramsOf = (sql: string) => queries.find((query) => query.sql === sql)?.params;
    return { store: createPostgresDatabaseRowsStore({ pool }), queries, paramsOf };
  }

  it('reads 200 rows with 20 links each in one additional query', async () => {
    const links = Array.from({ length: 4000 }, (_, i): Link => {
      const position = i % 20;
      return { source: Math.floor(i / 20), target: position, position, title: 't' + position };
    });
    const { store, queries, paramsOf } = fake(200, links);
    const { rows } = await store.listRows(OWNER, WS, DS, {});
    expect(rows).toHaveLength(200);
    const items = Array.from({ length: 20 }, (_, n) => ({ rowId: uuid(3, n), title: 't' + n }));
    for (const row of rows)
      expect(row.values).toEqual({ Name: 'a', Tasks: { items, hiddenCount: 0 } });
    expect(queries.filter(({ sql }) => sql.includes('relations'))).toHaveLength(1);
    expect(paramsOf(ROW_LINKS_SQL)).toEqual([WS, DS, rows.map((row) => row.id), OWNER]);
    // BEGIN, workspace, membership, data source, columns, rows, links, COMMIT.
    expect(queries).toHaveLength(8);
  });

  it('locks the workspace first and all rows in one statement before it reads them', async () => {
    const { store, queries, paramsOf } = fake(1, []);
    const Tasks = [uuid(3, 8), uuid(3, 7)];
    await store.updateRow?.(OWNER, WS, DS, uuid(1, 0), { values: { Tasks } });
    const order = [
      SHARE_WORKSPACE_FOR_LINKS_SQL,
      SHARE_DATA_SOURCE_SQL,
      LOCK_LINKED_ROWS_SQL,
      SELECT_ROW_FOR_UPDATE_SQL,
      VISIBLE_TARGETS_SQL,
      INSERT_LINKS_SQL,
    ].map((sql) => queries.findIndex((query) => query.sql === sql));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
    expect(LOCK_LINKED_ROWS_SQL).toContain('ORDER BY id ASC FOR UPDATE');
    expect(paramsOf(LOCK_LINKED_ROWS_SQL)).toEqual([WS, [uuid(1, 0), ...Tasks]]);
    const written = queries.find(({ sql }) => sql.startsWith('UPDATE rows'));
    expect(written?.params[3]).toBe('{"Name":"a"}');
  });

  it('keeps hidden links and their positions, and counts them for the limit', async () => {
    const links = [
      { source: 0, target: 1, position: 0, title: null },
      { source: 0, target: 2, position: 1, title: 'open' },
      { source: 0, target: 3, position: 2, title: null },
    ];
    const Tasks = [uuid(3, 8), uuid(3, 7)];
    const many = fake(1, links);
    const changed = await many.store.updateRow?.(OWNER, WS, DS, uuid(1, 0), { values: { Tasks } });
    expect(many.paramsOf(DELETE_LINKS_SQL)).toEqual([WS, [uuid(4, 1)]]);
    const [source, column] = [uuid(1, 0), COLUMN];
    const inserted = [WS, [column, column], [source, source], Tasks, [1, 3]];
    expect(many.paramsOf(INSERT_LINKS_SQL)).toEqual(inserted);
    const items = [{ rowId: uuid(3, 2), title: 'open' }];
    expect(changed?.values['Tasks']).toEqual({ items, hiddenCount: 2 });

    const one = fake(1, links.slice(0, 1), 'one');
    const body = { values: { Tasks: Tasks.slice(0, 1) } };
    const single = async () => one.store.updateRow?.(OWNER, WS, DS, uuid(1, 0), body);
    await expect(single()).rejects.toEqual(invalid);
    expect(one.queries.at(-1)?.sql).toBe('ROLLBACK');
    expect(one.queries.some(({ sql }) => /^(INSERT|UPDATE|DELETE)/.test(sql))).toBe(false);
  });

  it('refuses the row of another data source with its position in a bulk change', async () => {
    const { store, queries } = fake(2, []);
    const items = [7, 9].map((n, i) => ({ rowId: uuid(1, i), values: { Tasks: [uuid(3, n)] } }));
    const run = async () => store.bulkUpdateRows?.(OWNER, WS, DS, { items });
    await expect(run()).rejects.toMatchObject({ code: 'invalid_body', index: 1 });
    expect(queries.some(({ sql }) => /^(INSERT|UPDATE|DELETE)/.test(sql))).toBe(false);
  });
});

it('finds the rows to lock in any body, and only in lists of relation columns', () => {
  const Tasks = [DS.toUpperCase(), WS, DS, 5];
  for (const body of [undefined, null, [], 'x', {}, { values: 5 }, { items: [null, {}, 5] }])
    expect(rowIdsToLink(body)).toEqual([]);
  expect(rowIdsToLink({ values: { Tasks, Tags: [OWNER] } })).toEqual([DS, WS, OWNER]);
  expect(rowIdsToLink({ items: [{ values: { Tasks, Tags: [OWNER] } }] }, TYPES)).toEqual([DS, WS]);
  expect(rowIdsToLink({ values: { Tasks: Array(101).fill(DS) } })).toEqual([]);
  expect(validateRowValues({ Tasks: [DS.toUpperCase()] }, TYPES)).toEqual({
    values: {},
    pageTitle: '',
    links: new Map([['Tasks', [DS]]]),
  });
});
