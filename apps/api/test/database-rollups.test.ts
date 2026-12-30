import { once } from 'node:events';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  readPropertyConfig,
  readRollupConfig,
  validateAddPropertyInput,
  validateListRowsQuery,
  validateRowCountFilters,
  validateRowsQuery,
  validateViewConfigForTypes,
} from '../src/database-rows';
import type { DatabaseRowDto } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import { ROLLUPS_SQL } from '../src/postgres-rollups';
import { MEMBERSHIP_SQL } from '../src/postgres-store';
import { computeRollup } from '../src/rollups';
import { createApiServer } from '../src/server';
import {
  ROLLUP_BAD_CONFIGS,
  ROLLUP_BAD_SHAPES,
  ROLLUP_CASES,
  ROLLUP_TARGETS,
  ROLLUP_TARGET_PROPS,
} from './rollup-cases';

const WS = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c13';
const DS = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c21';
const TARGET = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c22';
const OWNER = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c01';
const GUEST = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c02';
const PAGE = { limit: 200, offset: 0 };
const invalid = expect.objectContaining({ code: 'invalid_body' });
const inUse = expect.objectContaining({ code: 'property_in_use' });
const rollup = (property: string, name: string, relation = 'Links') => ({
  relation,
  property,
  function: name,
});

/** Fails instead of returning `undefined`, because the methods of the store are optional. */
function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected a value');
  return value;
}

/** Customers that link to invoices, both in memory. Every read of the clock is a second later. */
async function setup() {
  let reads = 0;
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: WS, memberIds: [OWNER, GUEST] }],
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, reads++)),
  });
  const invoices = await store.createDatabase(OWNER, WS, {
    title: 'I',
    properties: [...ROLLUP_TARGET_PROPS],
  });
  const target = invoices.dataSourceId;
  const relation = { name: 'Links', type: 'relation' as const, config: { dataSourceId: target } };
  const properties = [{ name: 'Name', type: 'title' as const }, relation];
  const customers = await store.createDatabase(OWNER, WS, { title: 'C', properties });
  const src = customers.dataSourceId;
  const ids: string[] = [];
  for (const values of ROLLUP_TARGETS)
    ids.push((await store.addRow(OWNER, WS, target, { ...values })).id);
  const addRollup = async (name: string, config: object, user = OWNER) =>
    must(await store.addProperty?.(user, WS, src, { name, type: 'rollup', config }));
  const add = (...links: readonly (string | undefined)[]) =>
    store.addRow(OWNER, WS, src, { Links: links.map(must) });
  const get = async (row: DatabaseRowDto, user = OWNER) =>
    must(await store.getRow?.(user, WS, src, row.id)).values;
  const configOf = async (name: string) =>
    must(await store.listDataSourceProperties?.(OWNER, WS, src)).find((p) => p.name === name)
      ?.config;
  return { store, invoices, target, src, ids, addRollup, add, get, configOf };
}

describe('computing a rollup', () => {
  const numbers = (...digits: string[]) =>
    digits.map((text) => ({ value: Number(text), digits: text }));
  const compute = (
    name: string,
    type: string | undefined,
    links: Parameters<typeof computeRollup>[2],
  ) => computeRollup(readRollupConfig(rollup('P', name)), type, links);

  it('adds decimals exactly, also with more digits than a JavaScript number', () => {
    const sum = (...digits: string[]) => compute('sum', 'number', numbers(...digits));
    expect(sum(...Array<string>(10).fill('0.1'))).toEqual({ type: 'number', value: 1 });
    expect(sum('1e21', '-1e21', '1.5E-7', '-2')).toEqual({ type: 'number', value: -1.99999985 });
    expect(sum('9007199254740993', '-9007199254740992')).toEqual({ type: 'number', value: 1 });
    expect(compute('average', 'number', numbers('1', '0', '0'))).toEqual({
      type: 'number',
      value: 1 / 3,
    });
    expect(compute('average', 'number', numbers('5e-324', '5e-324'))).toMatchObject({
      value: 5e-324,
    });
    // JSON has no infinity, and a wrong number is never answered.
    expect(sum('1e308', '1e308')).toBeNull();
    expect(compute('average', 'number', numbers('1e308', '1e308'))).toMatchObject({ value: 1e308 });
  });

  it('answers the number that is nearest to an average', () => {
    // As multiples of the smallest number, 2 ** -1074, every JavaScript number is an integer.
    const bits = new DataView(new ArrayBuffer(8));
    const multiple = (raw: bigint) => {
      const exponent = raw >> 52n;
      const fraction = raw & (2n ** 52n - 1n);
      return exponent === 0n ? fraction : (fraction + 2n ** 52n) << (exponent - 1n);
    };
    const distance = (a: bigint, b: bigint) => (a < b ? b - a : a - b);
    for (const size of [0, 1, 17, 30, 160, 307, 320, 330])
      for (const units of [1n, 2n, 9_007_199_254_740_993n, 12_345_678_901_234_567_891n])
        for (const count of [2, 3, 7, 64, 99, 100]) {
          const digits = `${units}e-${size}`;
          const links = [digits, ...Array<string>(count - 1).fill('0')];
          const found = compute('average', 'number', numbers(...links))?.value;
          if (typeof found !== 'number') throw new Error(`No number for ${digits} / ${count}`);
          bits.setFloat64(0, found);
          const raw = bits.getBigUint64(0);
          const divisor = 10n ** BigInt(size) * BigInt(count);
          const exact = units << 1074n;
          const error = distance(multiple(raw) * divisor, exact);
          for (const other of raw === 0n ? [1n] : [raw - 1n, raw + 1n])
            expect(error <= distance(multiple(other) * divisor, exact), digits).toBe(true);
          const negative = compute('average', 'number', numbers(`-${digits}`, ...links.slice(1)));
          expect(negative?.value === -found, digits).toBe(true);
        }
  });

  it('finds the smallest and the largest number, whatever their order, size, or notation', () => {
    for (const [min, middle, max] of [
      ['9007199254740993', '9007199254740995', '9007199254740997'],
      ['-1e21', '-2.5', '-1.5E-7'],
      ['0.10', '0.2', '1e1'],
      ['-9007199254740993.5', '0', '9007199254740993.5'],
    ] as const)
      for (const order of [
        [min, middle, max],
        [max, middle, min],
        [middle, max, min],
        [middle, min, max],
      ]) {
        const links = numbers(...order);
        expect(compute('min', 'number', links)).toEqual({ type: 'number', value: Number(min) });
        expect(compute('max', 'number', links)).toEqual({ type: 'number', value: Number(max) });
      }
    const many = Array.from({ length: 200_000 }, (_, value) => ({ value }));
    expect(compute('min', 'number', many)).toEqual({ type: 'number', value: 0 });
    expect(compute('max', 'number', many)).toEqual({ type: 'number', value: 199_999 });
    for (const name of ['min', 'max']) expect(compute(name, 'number', [])).toBeNull();
  });

  it('ignores stored values of a wrong type', () => {
    const links = ['5', null, true, {}, Number.NaN, 4].map((value) => ({ value }));
    expect(compute('sum', 'number', links)).toEqual({ type: 'number', value: 4 });
    expect(compute('average', 'number', links)).toEqual({ type: 'number', value: 4 });
    expect(compute('max', 'date', [{ value: 'soon' }, { value: 5 }])).toBeNull();
    expect(compute('count_values', 'text', [{ value: '' }, { value: 'a' }])?.value).toBe(1);
    expect(compute('percent_checked', 'checkbox', [{ value: 'true' }])?.value).toBe(0);
  });

  it('has no value for a config that is not valid or a column that is gone', () => {
    for (const config of ROLLUP_BAD_SHAPES)
      expect(computeRollup(readRollupConfig(config), 'number', [])).toBeNull();
    for (const type of [undefined, 'relation', 'rollup', 'formula', 'people'])
      expect(compute('count', type, [])).toBeNull();
    expect(compute('sum', 'text', [{ value: 'a' }])).toBeNull();
  });
});

describe('rollups in memory', () => {
  it.each(ROLLUP_CASES)('computes %s of %s', async (name, property, none, one, several) => {
    const { ids, addRollup, add, get } = await setup();
    const [x, y, z] = ids;
    const config = rollup(property, name);
    expect(await addRollup('R', config)).toEqual({
      name: 'R',
      type: 'rollup',
      position: 2,
      config,
    });
    for (const [links, value] of [
      [[], none],
      [[x], one],
      [[y, x, z], several],
    ] as const) {
      const row = await add(...links);
      expect(row.values['R']).toEqual(value);
      expect(await get(row)).toEqual(row.values);
    }
  });

  it('refuses every config that cannot be computed, for a new column and for a change', async () => {
    const { store, invoices, target, src, addRollup, configOf } = await setup();
    const back = { name: 'Back', type: 'relation', config: { dataSourceId: src } };
    await store.addProperty?.(OWNER, WS, target, back);
    const total = { name: 'Total', type: 'rollup', config: rollup('Name', 'count', 'Back') };
    await store.addProperty?.(OWNER, WS, target, total);
    const good = rollup('Amount', 'sum');
    await addRollup('Good', good);
    for (const config of ROLLUP_BAD_CONFIGS) {
      const body = { name: 'R', type: 'rollup', ...(config === undefined ? {} : { config }) };
      const label = JSON.stringify(config);
      await expect(store.addProperty?.(OWNER, WS, src, body), label).rejects.toEqual(invalid);
      const change = store.updatePropertyConfig?.(OWNER, WS, src, 'Good', config);
      await expect(change, label).rejects.toEqual(invalid);
    }
    for (const config of ROLLUP_BAD_SHAPES)
      expect(readPropertyConfig('rollup', config)).toEqual({});
    expect(() => validateAddPropertyInput({ name: 'R', type: 'rollup' })).toThrow(invalid);
    expect(await configOf('Good')).toEqual(good);
    const next = rollup('Made', 'max');
    expect(await store.updatePropertyConfig?.(OWNER, WS, src, 'Good', next)).toMatchObject({
      config: next,
    });

    // A closed target looks like a missing one, so nothing tells which columns it has.
    await store.putDatabaseGrant?.(OWNER, WS, invoices.id, GUEST, 'none');
    for (const property of ['Amount', 'Nope'])
      await expect(addRollup('G', rollup(property, 'count'), GUEST)).rejects.toMatchObject({
        code: 'data_source_not_found',
      });
  });

  it('can be part of a new database, in any order', async () => {
    const { store, target } = await setup();
    const properties = [
      { name: 'Sum', type: 'rollup', config: rollup('Amount', 'sum') } as const,
      { name: 'Links', type: 'relation', config: { dataSourceId: target } } as const,
      { name: 'Name', type: 'title' } as const,
    ] as const;
    const create = (list: Parameters<typeof store.createDatabase>[2]['properties']) =>
      store.createDatabase(OWNER, WS, { title: 'D', properties: list });
    expect((await create([...properties])).properties[0]?.config).toEqual(properties[0].config);
    await expect(create([properties[0], properties[2]])).rejects.toEqual(invalid);
  });

  it('shows different numbers to users who see different rows', async () => {
    const { store, invoices, ids, addRollup, add, get } = await setup();
    await addRollup('Sum', rollup('Amount', 'sum'));
    await addRollup('Max', rollup('Amount', 'max'));
    const row = await add(...ids);
    expect(await get(row, GUEST)).toEqual(await get(row));
    await store.putDatabaseGrant?.(OWNER, WS, invoices.id, GUEST, 'none');
    expect(await get(row, GUEST)).toMatchObject({ Sum: { type: 'number', value: 0 }, Max: null });
    expect(await get(row)).toMatchObject({ Sum: { value: 0.3 }, Max: { value: 0.2 } });
  });

  it('leaves no way to hide a single linked row in memory, so both stores agree', async () => {
    const server = createApiServer();
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('No TCP address');
      const send = async (method: string, path: string, body?: object) => {
        const res = await fetch(`http://127.0.0.1:${address.port}/v1${path}`, {
          method,
          headers: { authorization: 'Bearer stub:alice', 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: res.status, json: JSON.parse(await res.text()) as unknown };
      };
      const made = async (path: string, body: object) => {
        const { status, json } = await send('POST', path, body);
        expect(status, path).toBe(201);
        return json as { id: string; dataSourceId: string; pageId: string };
      };
      const ws = '/workspaces/' + (await made('/workspaces', { name: 'W', slug: 'w' })).id;
      const properties = [{ name: 'Name', type: 'title' }];
      const { dataSourceId } = await made(ws + '/databases', { title: 'I', properties });
      const row = await made(`${ws}/data-sources/${dataSourceId}/rows`, { values: {} });
      const missing = { status: 404, json: { error: { code: 'page_not_found' } } };
      const grant = `${ws}/pages/${row.pageId}/grants/${GUEST}`;
      expect(await send('PUT', grant, { level: 'none' })).toMatchObject(missing);
      expect(await send('POST', `/pages/${row.pageId}/trash`)).toMatchObject(missing);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('cannot be written, filtered, or sorted, and is never stored', async () => {
    const { store, src, ids, addRollup, add, get } = await setup();
    await addRollup('Sum', rollup('Amount', 'sum'));
    const row = await add(ids[0]);
    for (const Sum of [null, 5, { type: 'number', value: 5 }]) {
      const values = { Name: 'new', Sum };
      const items = [{ rowId: row.id, values }];
      for (const run of [
        async () => store.addRow(OWNER, WS, src, values),
        async () => store.bulkAddRows?.(OWNER, WS, src, { items: [{ values }] }),
        async () => store.updateRow?.(OWNER, WS, src, row.id, { values }),
        async () => store.bulkUpdateRows?.(OWNER, WS, src, { items }),
      ])
        await expect(run()).rejects.toMatchObject({ code: 'invalid_body' });
    }
    expect(await get(row)).toEqual(row.values);
    for (const { values } of store.snapshot().rows) expect(values).not.toHaveProperty('Sum');
    const copy = must(await store.duplicateRow?.(OWNER, WS, src, row.id));
    expect(copy.values).toEqual(row.values);

    const types = new Map([['Sum', 'rollup']]);
    const bad = expect.objectContaining({ code: 'invalid_query' });
    for (const op of ['eq', 'gt', 'contains', 'is_empty', 'is_not_empty']) {
      const filter = { prop: 'Sum', op, value: '1' };
      expect(() => validateListRowsQuery(types, { filter })).toThrow(bad);
      expect(() => validateViewConfigForTypes(types, { filters: [filter] })).toThrow(bad);
    }
    const sort = { prop: 'Sum', order: 'asc' } as const;
    expect(() => validateListRowsQuery(types, { sort })).toThrow(bad);
    expect(() => validateViewConfigForTypes(types, { sorts: [sort] })).toThrow(bad);
    const query = { filters: [], sorts: [], page: PAGE };
    const filters = [{ prop: 'Sum', op: 'eq', value: '1' } as const];
    expect(() => validateRowsQuery(types, { ...query, filters })).toThrow(bad);
    expect(() => validateRowsQuery(types, { ...query, sorts: [sort] })).toThrow(bad);
    expect(() => validateRowCountFilters(types, filters)).toThrow(bad);
    // The shape of a body and the other columns keep their code.
    const shape = [{ prop: 'Sum', op: 'median', value: '1' }];
    expect(() => validateViewConfigForTypes(types, { filters: shape })).toThrow(invalid);
    const unknown = [{ prop: 'Nope', op: 'eq', value: '1' }];
    expect(() => validateViewConfigForTypes(types, { filters: unknown })).toThrow(invalid);
    expect((await store.queryRows?.(OWNER, WS, src, query))?.rows).toContainEqual(row);
  });

  it('follows renames of both columns and refuses to delete them', async () => {
    const { store, target, src, ids, addRollup, add, get, configOf } = await setup();
    await addRollup('Sum', rollup('Amount', 'sum'));
    // The same name in the wrong data source is another column.
    await store.addProperty?.(OWNER, WS, src, { name: 'Amount', type: 'number' });
    const row = await add(...ids);
    await store.renameProperty?.(OWNER, WS, src, 'Amount', { name: 'Own' });
    expect(await configOf('Sum')).toEqual(rollup('Amount', 'sum'));
    await store.deleteProperty?.(OWNER, WS, src, 'Own');
    await store.renameProperty?.(OWNER, WS, src, 'Links', { name: 'Invoices' });
    await store.renameProperty?.(OWNER, WS, target, 'Amount', { name: 'Total' });
    await store.renameProperty?.(OWNER, WS, target, 'Due', { name: 'Amount' });
    expect(await configOf('Sum')).toEqual(rollup('Total', 'sum', 'Invoices'));
    expect((await get(row))['Sum']).toEqual({ type: 'number', value: 0.3 });
    for (const [ds, name] of [
      [src, 'Invoices'],
      [target, 'Total'],
    ] as const)
      await expect(store.deleteProperty?.(OWNER, WS, ds, name)).rejects.toEqual(inUse);
    await store.deleteProperty?.(OWNER, WS, src, 'Sum');
    await store.deleteProperty?.(OWNER, WS, target, 'Total');
    await store.deleteProperty?.(OWNER, WS, src, 'Invoices');
    expect(await get(row)).toEqual({});
  });

  it('shows the new values of all rows of a bulk change in a database linked to itself', async () => {
    const { store, target, ids } = await setup();
    const next = { name: 'Next', type: 'relation', config: { dataSourceId: target } };
    await store.addProperty?.(OWNER, WS, target, next);
    const sum = { name: 'Sum', type: 'rollup', config: rollup('Amount', 'sum', 'Next') };
    await store.addProperty?.(OWNER, WS, target, sum);
    const [x, y] = ids.map(must);
    const items = [
      { rowId: x, values: { Next: [x, y] } },
      { rowId: y, values: { Amount: 7 } },
    ];
    const updated = must(await store.bulkUpdateRows?.(OWNER, WS, target, { items }));
    expect(updated[0]?.values['Sum']).toEqual({ type: 'number', value: 7.1 });
  });
});

describe('rollups in Postgres', () => {
  const uuid = (n: number) => `6f1f2f0e-6c0b-4d57-9f0a-${String(n).padStart(12, '0')}`;

  async function list(columns: readonly object[]) {
    const queries: { sql: string; params: readonly unknown[] }[] = [];
    const types = { Name: 'title', Sum: 'rollup', Max: 'rollup' };
    const rows = Array.from({ length: 200 }, (_, n) => ({
      id: uuid(n),
      page_id: uuid(1000 + n),
      values: { Name: 'a' },
    }));
    const answers = new Map<string, readonly unknown[]>([
      [MEMBERSHIP_SQL, [{}]],
      [DATA_SOURCE_ID_SQL, [{ id: DS, access_level: null }]],
      [DATA_SOURCE_PROPERTIES_SQL, Object.entries(types).map(([name, type]) => ({ name, type }))],
      [ROLLUPS_SQL, columns],
    ]);
    const client = {
      query: async (sql: string, params: readonly unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: answers.get(sql) ?? (/^SELECT r\.id/.test(sql) ? rows : []) };
      },
      release: () => undefined,
    };
    const pool = { connect: async () => client } as unknown as Pool;
    const store = createPostgresDatabaseRowsStore({ pool });
    return { found: (await store.listRows(OWNER, WS, DS, {})).rows, queries };
  }

  const links = Array.from({ length: 4000 }, (_, i) => ({
    rowId: uuid(Math.floor(i / 20)),
    value: 0.1,
    digits: '0.1',
  }));
  const column = (name: string, fn: string, more: object = {}) => ({
    name,
    config: rollup('Amount', fn),
    relation_config: { dataSourceId: TARGET },
    property_type: 'number',
    links,
    ...more,
  });

  it('reads all rollups of 200 rows with 20 links each in one additional query', async () => {
    const { found, queries } = await list([column('Sum', 'sum'), column('Max', 'max')]);
    expect(found).toHaveLength(200);
    const [Sum, Max] = [2, 0.1].map((value) => ({ type: 'number', value }));
    for (const { values } of found) expect(values).toEqual({ Name: 'a', Sum, Max });
    // BEGIN, workspace, membership, data source, columns, rows, rollups, COMMIT.
    expect(queries).toHaveLength(8);
    const { params } = must(queries.find(({ sql }) => sql === ROLLUPS_SQL));
    expect(params).toEqual([WS, DS, found.map((row) => row.id), OWNER]);
  });

  it.each([
    { config: {} },
    { config: { ...rollup('Amount', 'sum'), function: 'median' } },
    { config: { ...rollup('Amount', 'sum'), limit: 'one' } },
    { relation_config: null, property_type: null, links: null },
    { relation_config: { dataSourceId: 'x' } },
    { property_type: null, links: null },
    { property_type: 'text' },
  ])('answers null for the stored column %j', async (broken) => {
    const { found } = await list([column('Sum', 'sum', broken)]);
    // `Max` was renamed after the columns were read, so the statement does not find it any more.
    expect(found[0]?.values).toEqual({ Name: 'a', Sum: null, Max: null });
  });
});
