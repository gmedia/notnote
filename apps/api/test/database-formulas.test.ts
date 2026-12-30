import { once } from 'node:events';
import { checkFormula, parseFormula } from '@notnote/db-engine';
import type { Pool } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readPropertyConfig,
  validateAddPropertyInput,
  validateListRowsQuery,
  validateRowCountFilters,
  validateRowsQuery,
  validateStoredViewRowsQuery,
  validateViewConfigForTypes,
} from '../src/database-rows';
import type { DatabaseRowDto } from '../src/database-rows';
import { renameInFormula, withFormulaValues } from '../src/formulas';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import { FORMULAS_SQL } from '../src/postgres-formulas';
import { MEMBERSHIP_SQL } from '../src/postgres-store';
import { requireRollupType } from '../src/rollups';
import { createApiServer } from '../src/server';
import {
  FORMULA_BAD_EXPRESSIONS,
  FORMULA_BAD_SHAPES,
  FORMULA_CASES,
  FORMULA_PROPS,
  FORMULA_RENAMES,
  FORMULA_RENAME_START,
  FORMULA_ROW,
  FORMULA_STALE_CONFIGS,
} from './formula-cases';

vi.mock('@notnote/db-engine', async (load) => {
  const engine = await load<typeof import('@notnote/db-engine')>();
  return {
    ...engine,
    parseFormula: vi.fn(engine.parseFormula),
    checkFormula: vi.fn(engine.checkFormula),
  };
});
beforeEach(() => void vi.clearAllMocks());

const WS = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c13';
const DS = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c21';
const OWNER = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c01';
const PAGE = { limit: 200, offset: 0 };
const invalid = expect.objectContaining({ code: 'invalid_body' });
const inUse = expect.objectContaining({ code: 'property_in_use' });
const stale = { type: 'error', code: 'invalid_formula' };
const formula = (name: string, expression: string) => ({
  name,
  type: 'formula' as const,
  config: { expression },
});
const issuesOf = (found: (typeof FORMULA_BAD_EXPRESSIONS)[number][1]) =>
  found.map(([position, message]) => ({ position, message: expect.stringContaining(message) }));

/** Fails instead of returning `undefined`, because the methods of the store are optional. */
function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected a value');
  return value;
}

/** One data source with every column that a formula can use. Every read of the clock is a second later. */
async function setup() {
  let reads = 0;
  const store = createInMemoryDatabaseRowsStore({
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, reads++)),
  }) as Required<ReturnType<typeof createInMemoryDatabaseRowsStore>>;
  const { dataSourceId: src } = await store.createDatabase(OWNER, WS, {
    title: 'D',
    properties: [...FORMULA_PROPS],
  });
  const addFormula = (name: string, expression: string) =>
    store.addProperty(OWNER, WS, src, formula(name, expression));
  const add = (values: object) => store.addRow(OWNER, WS, src, { ...values });
  const get = async (row: DatabaseRowDto) => (await store.getRow(OWNER, WS, src, row.id)).values;
  const configOf = async (name: string) =>
    (await store.listDataSourceProperties(OWNER, WS, src)).find((p) => p.name === name)?.config;
  return { store, src, addFormula, add, get, configOf };
}

describe('renaming a column inside of an expression', () => {
  it('changes only the names in prop, whatever they contain', () => {
    let [name, expression] = ['Price', FORMULA_RENAME_START];
    for (const [next, expected] of FORMULA_RENAMES) {
      expression = renameInFormula(expression, name, next);
      expect(expression).toBe(expected);
      name = next;
    }
    expect(expression).toBe(FORMULA_RENAME_START);
  });

  it('leaves other names and expressions that do not parse as they are', () => {
    for (const expression of ['prop("price")', 'prop("Price ")', '"Price"', 'prop("Price") +', ''])
      expect(renameInFormula(expression, 'Price', 'Cost')).toBe(expression);
  });

  it('refuses a name that makes the expression too long, instead of breaking it', () => {
    const expression = 'prop("P") + '.repeat(800) + '1';
    expect(() => renameInFormula(expression, 'P', 'x'.repeat(100))).toThrow(invalid);
    expect(renameInFormula(expression, 'Q', 'x'.repeat(100))).toBe(expression);
  });
});

describe('formulas in memory', () => {
  it.each(FORMULA_CASES)('computes %s', async (expression, full, empty) => {
    const { store, src, addFormula, add } = await setup();
    const added = { ...formula('F', expression), position: 13 };
    expect(await addFormula('F', expression)).toEqual(added);
    expect(await store.listDataSourceProperties(OWNER, WS, src)).toContainEqual(added);
    expect((await add(FORMULA_ROW)).values['F']).toEqual(full);
    expect((await add({})).values['F']).toEqual(empty);
  });

  it('refuses every other config, for a new column, a change, and a new database', async () => {
    const { store, src, addFormula, configOf } = await setup();
    await store.addProperty(OWNER, WS, src, {
      name: 'Links',
      type: 'relation',
      config: { dataSourceId: src },
    });
    await store.addProperty(OWNER, WS, src, {
      name: 'Sum',
      type: 'rollup',
      config: { relation: 'Links', property: 'Price', function: 'sum' },
    });
    await addFormula('Good', '1');
    const title = { name: 'Name', type: 'title' as const };
    for (const config of FORMULA_BAD_SHAPES) {
      const body = { name: 'R', type: 'formula', ...(config === undefined ? {} : { config }) };
      expect(() => validateAddPropertyInput(body)).toThrow(invalid);
      const change = store.updatePropertyConfig(OWNER, WS, src, 'Good', config);
      await expect(change).rejects.toEqual(invalid);
      expect(readPropertyConfig('formula', config)).toEqual({});
    }
    for (const [expression, found] of FORMULA_BAD_EXPRESSIONS) {
      const error = { code: 'invalid_body', issues: issuesOf(found) };
      const properties = [title, formula('R', expression)];
      for (const run of [
        async () => addFormula('R', expression),
        async () => store.updatePropertyConfig(OWNER, WS, src, 'Good', { expression }),
      ])
        await expect(run(), expression.slice(0, 40)).rejects.toMatchObject(error);
      const create = store.createDatabase(OWNER, WS, { title: 'N', properties });
      await expect(create, expression.slice(0, 40)).rejects.toEqual(invalid);
    }
    await expect(addFormula('Self', 'prop("Self")')).rejects.toEqual(invalid);
    expect(await configOf('Good')).toEqual({ expression: '1' });
    expect(await configOf('R')).toBeUndefined();
    const next = { expression: 'prop("Price") * 2' };
    const changed = await store.updatePropertyConfig(OWNER, WS, src, 'Good', next);
    expect(changed).toMatchObject({ name: 'Good', type: 'formula', config: next });

    const properties = [formula('F', 'prop("Name")'), title];
    const made = await store.createDatabase(OWNER, WS, { title: 'N', properties });
    expect(made.properties[0]?.config).toEqual({ expression: 'prop("Name")' });
  });

  it('has the same value in every answer with rows and never stores it', async () => {
    const { store, src, addFormula, add, get } = await setup();
    await addFormula('F', 'prop("Price") * 2');
    const F = { type: 'number', value: 4 };
    const row = await add({ Price: 2 });
    expect(row.values['F']).toEqual(F);
    expect(await get(row)).toEqual(row.values);
    const view = await store.createView(OWNER, WS, src, { name: 'V' });
    const query = { filters: [], sorts: [], page: PAGE };
    for (const { rows } of [
      await store.listRows(OWNER, WS, src, {}),
      await store.listRows(OWNER, WS, src, { page: PAGE }),
      await store.queryRows(OWNER, WS, src, query),
      { rows: must(await store.listViewRows(OWNER, WS, src, view.id)) },
    ])
      expect(rows).toEqual([row]);
    const values = { Price: 2 };
    const items = [{ rowId: row.id, values }];
    for (const changed of [
      await store.updateRow(OWNER, WS, src, row.id, { values }),
      await store.duplicateRow(OWNER, WS, src, row.id),
      ...(await store.bulkAddRows(OWNER, WS, src, { items: [{ values }, { values }] })),
      ...(await store.bulkUpdateRows(OWNER, WS, src, { items })),
    ])
      expect(changed.values['F']).toEqual(F);
    for (const { values: stored } of store.snapshot().rows) expect(stored).not.toHaveProperty('F');
  });

  it('uses the time of a change, and one time for all rows of an answer', async () => {
    const { store, src, addFormula, add } = await setup();
    await addFormula('Now', 'now()');
    const row = await add({});
    const items = [{ values: {} }, { values: {} }];
    const timeOf = ({ values }: DatabaseRowDto) => values['Now'];
    for (const changed of [
      row,
      await store.updateRow(OWNER, WS, src, row.id, { values: { Price: 1 } }),
      ...(await store.bulkAddRows(OWNER, WS, src, { items })),
      ...(await store.bulkUpdateRows(OWNER, WS, src, {
        items: [{ rowId: row.id, values: { Price: 2 } }],
      })),
    ])
      expect(timeOf(changed)).toEqual({ type: 'date', value: changed.values['Edited'] });
    const { rows } = await store.listRows(OWNER, WS, src, {});
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((each) => JSON.stringify(timeOf(each)))).size).toBe(1);
    expect(timeOf(must(rows[0]))).not.toEqual(timeOf(row));
  });

  it('cannot be written, filtered, sorted, grouped by, or rolled up', async () => {
    const { store, src, addFormula, add, get } = await setup();
    await addFormula('F', '1');
    const row = await add({});
    for (const F of [null, 1, { type: 'number', value: 1 }]) {
      const values = { Name: 'new', F };
      for (const run of [
        async () => add(values),
        async () => store.bulkAddRows(OWNER, WS, src, { items: [{ values }] }),
        async () => store.updateRow(OWNER, WS, src, row.id, { values }),
        async () => store.bulkUpdateRows(OWNER, WS, src, { items: [{ rowId: row.id, values }] }),
      ])
        await expect(run()).rejects.toMatchObject({ code: 'invalid_body' });
    }
    expect(await get(row)).toEqual(row.values);

    const types = new Map([['F', 'formula']]);
    const bad = expect.objectContaining({ code: 'invalid_query' });
    const sort = { prop: 'F', order: 'asc' } as const;
    const query = { filters: [], sorts: [], page: PAGE };
    for (const op of ['eq', 'gt', 'contains', 'is_empty', 'is_not_empty'] as const) {
      const filters = [{ prop: 'F', op, value: '1' }];
      expect(() => validateListRowsQuery(types, { filter: must(filters[0]) })).toThrow(bad);
      expect(() => validateViewConfigForTypes(types, { filters })).toThrow(bad);
      expect(() => validateRowsQuery(types, { ...query, filters })).toThrow(bad);
      expect(() => validateRowCountFilters(types, filters)).toThrow(bad);
      expect(() => validateStoredViewRowsQuery(types, { filters })).toThrow(bad);
    }
    expect(() => validateListRowsQuery(types, { sort })).toThrow(bad);
    expect(() => validateViewConfigForTypes(types, { sorts: [sort] })).toThrow(bad);
    expect(() => validateRowsQuery(types, { ...query, sorts: [sort] })).toThrow(bad);
    expect(() => validateStoredViewRowsQuery(types, { sorts: [sort] })).toThrow(bad);
    const layout = { type: 'board', groupBy: 'F' };
    expect(() => validateViewConfigForTypes(types, { layout })).toThrow(invalid);
    for (const name of ['count', 'show_values'] as const) {
      const rollup = { relation: 'Links', property: 'F', function: name };
      expect(() => requireRollupType(rollup, 'formula')).toThrow(invalid);
    }
  });

  it('follows renames in its own data source and refuses to delete a used column', async () => {
    const { store, src, addFormula, add, get, configOf } = await setup();
    const other = await store.createDatabase(OWNER, WS, {
      title: 'O',
      properties: [...FORMULA_PROPS, formula('F', 'prop("Price")')],
    });
    await addFormula('F', FORMULA_RENAME_START);
    const row = await add(FORMULA_ROW);
    let name = 'Price';
    for (const [next, expression] of FORMULA_RENAMES) {
      await store.renameProperty(OWNER, WS, src, name, { name: next });
      expect(await configOf('F')).toEqual({ expression });
      expect((await get(row))['F']).toEqual(row.values['F']);
      await expect(store.deleteProperty(OWNER, WS, src, next)).rejects.toEqual(inUse);
      name = next;
    }
    const [untouched] = await store.listDatabases(OWNER, WS).then((all) => all.slice(1));
    expect(untouched).toEqual(other);

    await store.renameProperty(OWNER, WS, src, 'F', { name: 'G' });
    expect((await get(row))['G']).toEqual(row.values['F']);
    // The name `Paid` is in no formula, and `Price` only in a text once the formula is changed.
    await store.deleteProperty(OWNER, WS, src, 'Paid');
    await store.updatePropertyConfig(OWNER, WS, src, 'G', { expression: '"prop(\\"Price\\")"' });
    await store.deleteProperty(OWNER, WS, src, 'Price');
    await store.deleteProperty(OWNER, WS, src, 'G');
    expect(await get(row)).not.toHaveProperty('G');
  });

  it('changes nothing when a new name makes a formula too long', async () => {
    const { store, src, addFormula, configOf } = await setup();
    await addFormula('Short', 'prop("Price")');
    const long = 'prop("Price") + '.repeat(600) + '1';
    await addFormula('Long', long);
    const before = await store.listDataSourceProperties(OWNER, WS, src);
    const rename = store.renameProperty(OWNER, WS, src, 'Price', { name: 'x'.repeat(100) });
    await expect(rename).rejects.toEqual(invalid);
    expect(await store.listDataSourceProperties(OWNER, WS, src)).toEqual(before);
    expect(await configOf('Long')).toEqual({ expression: long });
  });

  it('stays valid when the options of a column change', async () => {
    const { store, src, addFormula, add, get } = await setup();
    await addFormula('F', 'prop("Kind") == "k"');
    const row = await add(FORMULA_ROW);
    expect(row.values['F']).toEqual({ type: 'checkbox', value: true });
    const options = [{ name: 'new', color: 'blue' }];
    const renames = [{ from: 'k', to: 'new' }];
    await store.updatePropertyConfig(OWNER, WS, src, 'Kind', { options, renames });
    expect((await get(row))['F']).toEqual({ type: 'checkbox', value: false });
    const none = { options: [], removeFromRows: true };
    await store.updatePropertyConfig(OWNER, WS, src, 'Kind', none);
    expect((await get(row))['F']).toEqual({ type: 'checkbox', value: false });
  });

  it('sends the positions of the engine over HTTP', async () => {
    const server = createApiServer();
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('No TCP address');
      const send = async (path: string, body: object) => {
        const res = await fetch(`http://127.0.0.1:${address.port}/v1/workspaces${path}`, {
          method: 'POST',
          headers: { authorization: 'Bearer stub:alice', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: res.status, json: JSON.parse(await res.text()) as unknown };
      };
      const ws = (await send('', { name: 'W', slug: 'w' })).json as { id: string };
      const properties = [
        { name: 'Name', type: 'title' },
        formula('F', 'prop("Nope") + unknown(1)'),
      ];
      const { status, json } = await send(`/${ws.id}/databases`, { title: 'D', properties });
      expect(status).toBe(400);
      const message = 'The formula of F is not valid at position 0: There is no column "Nope".';
      const issues = [
        { position: 0, message: 'There is no column "Nope".' },
        { position: 15, message: 'There is no function "unknown".' },
      ];
      expect(json).toEqual({ error: { code: 'invalid_body', message, issues } });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('formulas in Postgres', () => {
  const uuid = (n: number) => `6f1f2f0e-6c0b-4d57-9f0a-${String(n).padStart(12, '0')}`;
  const NOW = new Date('2026-05-01T12:00:00.000Z');
  const ROWS = Array.from({ length: 200 }, (_, n) => ({
    id: uuid(n),
    page_id: uuid(1000 + n),
    values: { ...FORMULA_ROW, Price: n },
  }));

  async function list(formulas: readonly { name: string; config: unknown }[], names?: string[]) {
    const queries: { sql: string; params: readonly unknown[] }[] = [];
    const types = [
      ...FORMULA_PROPS.filter(({ type }) => !type.endsWith('_time')),
      ...(names ?? formulas.map(({ name }) => name)).map((name) => ({ name, type: 'formula' })),
    ];
    const answers = new Map<string, readonly unknown[]>([
      [MEMBERSHIP_SQL, [{}]],
      [DATA_SOURCE_ID_SQL, [{ id: DS, access_level: null }]],
      [DATA_SOURCE_PROPERTIES_SQL, types],
      [FORMULAS_SQL, formulas.map((column) => ({ ...column, now: NOW }))],
    ]);
    const client = {
      query: async (sql: string, params: readonly unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: answers.get(sql) ?? (/^SELECT r\.id/.test(sql) ? ROWS : []) };
      },
      release: () => undefined,
    };
    const pool = { connect: async () => client } as unknown as Pool;
    const store = createPostgresDatabaseRowsStore({ pool });
    return { found: (await store.listRows(OWNER, WS, DS, {})).rows, queries };
  }

  const FIVE = [
    formula('Double', 'prop("Price") * 2'),
    formula('Label', 'if(prop("Paid"), upper(prop("Name")) + "-" + format(prop("Price")), "open")'),
    formula('Late', 'prop("Due") < now() and not contains(prop("Tags"), "done")'),
    formula('Next', 'dateAdd(prop("Due"), 1, "months")'),
    formula('Text', 'join(prop("Tags"), ", ") + formatDate(today(), "YYYY-MM-DD")'),
  ];

  it('reads and checks 5 formulas once for 200 rows, with one time', async () => {
    const { found, queries } = await list([...FIVE, formula('Now', 'now()')]);
    expect(found).toHaveLength(200);
    for (const [n, { values }] of found.entries())
      expect(values).toEqual({
        ...FORMULA_ROW,
        Price: n,
        Double: { type: 'number', value: n * 2 },
        Label: { type: 'text', value: `X-${n}` },
        Late: { type: 'checkbox', value: true },
        Next: { type: 'date', value: '2026-02-28T00:00:00.000Z' },
        Text: { type: 'text', value: 'a, b2026-05-01' },
        Now: { type: 'date', value: NOW.toISOString() },
      });
    expect(parseFormula).toHaveBeenCalledTimes(6);
    expect(checkFormula).toHaveBeenCalledTimes(6);
    // BEGIN, workspace, membership, data source, columns, rows, formulas, COMMIT.
    expect(queries).toHaveLength(8);
    expect(queries.find(({ sql }) => sql === FORMULAS_SQL)?.params).toEqual([WS, DS]);
    expect((await list([])).queries).toHaveLength(7);
  });

  it('adds less than 100 ms of CPU time for 200 rows with 5 formulas', () => {
    const rows = ROWS.map(({ id, page_id: pageId, values }) => ({ id, pageId, values }));
    const types = new Map([...FORMULA_PROPS, ...FIVE].map(({ name, type }) => [name, type]));
    const configs = new Map(FIVE.map(({ name, config }) => [name, config]));
    // Other work of the process can only add to a run, so the fastest one is the closest.
    const runs = Array.from({ length: 5 }, () => {
      const start = process.cpuUsage();
      expect(withFormulaValues(rows, types, configs, NOW.toISOString())).toHaveLength(200);
      const { user, system } = process.cpuUsage(start);
      return (user + system) / 1000;
    });
    expect(Math.min(...runs)).toBeLessThan(100);
  });

  it.each(FORMULA_STALE_CONFIGS)('has an error value for the stored config %j', async (config) => {
    const { found } = await list([{ name: 'F', config }, formula('Good', '1')]);
    expect(found).toHaveLength(200);
    for (const { values } of found)
      expect([values['F'], values['Good']]).toEqual([stale, { type: 'number', value: 1 }]);
  });

  it('has an error value while a rename is between the columns and the formulas', async () => {
    const { found } = await list([formula('F', 'prop("Cost")'), formula('New', '1')], ['F', 'Old']);
    for (const { values } of found) {
      expect([values['F'], values['Old']]).toEqual([stale, stale]);
      expect(values).not.toHaveProperty('New');
    }
  });

  it('has the error of the engine for a stored value of a wrong type', () => {
    const rows = [{ id: DS, pageId: DS, values: { Price: 'five', Due: 'soon' } }];
    const types = new Map([...FORMULA_PROPS].map(({ name, type }) => [name, String(type)]));
    for (const name of ['Price', 'Due']) types.set('of ' + name, 'formula');
    const configs = new Map(
      ['Price', 'Due'].map((name) => ['of ' + name, { expression: `prop("${name}")` }]),
    );
    const [row] = withFormulaValues(rows, types, configs, NOW.toISOString());
    expect(row?.values).toMatchObject({
      'of Price': { type: 'error', code: 'invalid_value' },
      'of Due': { type: 'error', code: 'invalid_date' },
    });
  });
});
