import { readFileSync } from 'node:fs';
import { NotNoteError } from '@notnote/shared';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  createClient,
  DATABASE_PROPERTY_TYPES,
  isKnownProperty,
  NUMBER_FORMATS,
  OPTION_COLORS,
  readRowValue,
  RELATION_LIMITS,
  ROLLUP_FUNCTIONS,
  VIEW_LAYOUT_TYPES,
  type DatabaseProperty,
  type DatabasePropertyChange,
  type DatabasePropertyInput,
  type FormulaValue,
  type NewRowValues,
  type NotNoteClient,
  type OptionsConfig,
  type RelationValue,
  type RollupValue,
  type RowChanges,
  type RowValues,
  type ViewConfig,
  type ViewLayout,
  type WritableRowValue,
} from '../src/index';

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
const SOURCE_ID = '55555555-5555-4555-8555-555555555555';
const TARGET_ID = '66666666-6666-4666-8666-666666666666';
const ROW_ID = '77777777-7777-4777-8777-777777777777';
const VIEW_ID = '88888888-8888-4888-8888-888888888888';
const TIME = '2026-03-01T23:59:59.999Z';

const OPTIONS = { options: [{ name: 'Doing', color: 'blue' }] } as const;
const RELATION = { dataSourceId: TARGET_ID } as const;
const ROLLUP = { relation: 'Tasks', property: 'Cost', function: 'sum' } as const;
const FORMULA = { expression: 'prop("Cost") * 2' } as const;

function clientWith(answer: unknown) {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(answer));
  const client = createClient({ baseUrl: 'https://notnote.example', fetchImpl });
  return { client, fetchImpl };
}

function bodyOf(fetchImpl: ReturnType<typeof clientWith>['fetchImpl']): unknown {
  return JSON.parse(String(fetchImpl.mock.lastCall?.[1]?.body));
}

function codeOf(error: unknown): unknown {
  return error instanceof NotNoteError ? error.code : error;
}

async function outcomeOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => 'accepted', codeOf);
}

describe('the config of a property', () => {
  function read(type: string, config: unknown): Promise<unknown> {
    const { client } = clientWith({ properties: [{ name: 'Column', type, position: 0, config }] });
    return outcomeOf(client.databases.reorderProperties(WORKSPACE_ID, SOURCE_ID, ['Column']));
  }

  it.each([
    ...['title', 'text', 'checkbox', 'date', 'url', 'email', 'phone'].map((type) => [type, {}]),
    ['created_time', {}],
    ['last_edited_time', {}],
    ...['select', 'multi_select', 'status'].flatMap((type) => [
      [type, OPTIONS],
      [type, { options: [] }],
    ]),
    ...NUMBER_FORMATS.map((format) => ['number', { format }]),
    ['relation', RELATION],
    ['relation', { ...RELATION, limit: 'one' }],
    ['relation', { ...RELATION, limit: 'many' }],
    ...ROLLUP_FUNCTIONS.map((name) => ['rollup', { ...ROLLUP, function: name }]),
    ['formula', FORMULA],
    ['formula', { expression: '' }],
    // What the API answers for a stored config that is not valid any more.
    ['relation', {}],
    ['rollup', {}],
    ['formula', {}],
    // An older API has no config, and a newer one can have other types.
    ['select', undefined],
    ['people', { limit: 1 }],
    ['people', [1]],
    ['people', undefined],
  ] as [string, unknown][])('is accepted for %s: %j', async (type, config) => {
    await expect(read(type, config)).resolves.toBe('accepted');
  });

  it.each([
    ['text', null],
    ['title', []],
    ['created_time', 'x'],
    ['select', {}],
    ['select', { options: {} }],
    ['status', { options: ['Doing'] }],
    ['status', { options: [{ name: 'Doing' }] }],
    ['multi_select', { options: [{ name: 'Doing', color: 'teal' }] }],
    ['multi_select', { options: [{ name: 1, color: 'red' }] }],
    ['number', {}],
    ['number', { format: 'yen' }],
    ['relation', { limit: 'one' }],
    ['relation', { dataSourceId: 1 }],
    ['relation', { ...RELATION, limit: 2 }],
    ['rollup', { relation: 'Tasks', property: 'Cost' }],
    ['rollup', { ...ROLLUP, function: 'median' }],
    ['rollup', { ...ROLLUP, relation: null }],
    ['rollup', { ...ROLLUP, property: 1 }],
    ['formula', { expression: null }],
    ['formula', { text: '1' }],
  ] as [string, unknown][])('is refused for %s: %j', async (type, config) => {
    await expect(read(type, config)).resolves.toBe('invalid_response');
  });

  it('is sent with a new property, and left out when it is not given', async () => {
    const { client, fetchImpl } = clientWith({ name: 'Column', type: 'text', position: 1 });
    const inputs: readonly DatabasePropertyInput[] = [
      { name: 'Column', type: 'text' },
      { name: 'Column', type: 'status', config: OPTIONS },
      { name: 'Column', type: 'number', config: { format: 'idr' } },
      { name: 'Column', type: 'relation', config: { ...RELATION, limit: 'one' } },
      { name: 'Column', type: 'rollup', config: ROLLUP },
      { name: 'Column', type: 'formula', config: FORMULA },
    ];
    for (const input of inputs) {
      await client.databases.addProperty(WORKSPACE_ID, SOURCE_ID, input);
      expect(bodyOf(fetchImpl)).toEqual(input);
    }
    await client.databases.addProperty(WORKSPACE_ID, SOURCE_ID, {
      name: 'Column',
      type: 'select',
      config: undefined,
    });
    expect(bodyOf(fetchImpl)).toEqual({ name: 'Column', type: 'select' });
  });

  it('is changed as a whole, with renamed and removed options', async () => {
    const { client, fetchImpl } = clientWith({ name: 'a/b', type: 'text', position: 1 });
    const changes: readonly DatabasePropertyChange[] = [
      { ...OPTIONS, renames: [{ from: 'Busy', to: 'Doing' }], removeFromRows: true },
      OPTIONS,
      { format: 'percent' },
      ROLLUP,
      FORMULA,
    ];
    for (const change of changes) {
      await client.databases.updateProperty(WORKSPACE_ID, SOURCE_ID, 'a/b', change);
      expect(bodyOf(fetchImpl)).toEqual(change);
    }
    const [url, init] = fetchImpl.mock.lastCall ?? [];
    expect(init?.method).toBe('PUT');
    expect(String(url).endsWith(`/data-sources/${SOURCE_ID}/properties/a%2Fb/config`)).toBe(true);
  });

  it('has a known type only when the property has one', () => {
    const property = { name: 'Column', position: 0 };
    for (const type of DATABASE_PROPERTY_TYPES) {
      expect(isKnownProperty({ ...property, type })).toBe(true);
    }
    expect(isKnownProperty({ ...property, type: 'people' })).toBe(false);
  });

  it.each(['', '.', '..', '\ud800'])('is not changed for the name %j', async (name) => {
    const { client, fetchImpl } = clientWith(null);
    const change = client.databases.updateProperty(WORKSPACE_ID, SOURCE_ID, name, FORMULA);

    await expect(outcomeOf(change)).resolves.toBe('invalid_property_name');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

const VALID_VALUES: readonly (readonly [string, unknown])[] = [
  ...['title', 'text', 'select', 'status', 'date', 'url', 'email', 'phone'].map(
    (type) => [type, 'x'] as const,
  ),
  ['created_time', TIME],
  ['last_edited_time', TIME],
  ['number', -1.5],
  ['checkbox', false],
  ['multi_select', ['a', 'b']],
  ['multi_select', []],
  ['relation', { items: [], hiddenCount: 0 }],
  ['relation', { items: [{ rowId: ROW_ID, title: '' }], hiddenCount: 2 }],
  ['rollup', null],
  ['rollup', { type: 'number', value: 0 }],
  ['rollup', { type: 'date', value: '2026-03-01' }],
  ['rollup', { type: 'list', value: ['a', 1, true] }],
  ['formula', { type: 'number', value: 1.5 }],
  ['formula', { type: 'number', value: null }],
  ['formula', { type: 'text', value: '' }],
  ['formula', { type: 'checkbox', value: false }],
  ['formula', { type: 'date', value: TIME }],
  ['formula', { type: 'date', value: null }],
  ['formula', { type: 'list', value: ['a'] }],
  ['formula', { type: 'error', code: 'division_by_zero' }],
];

/** Each has the form of a known value and breaks it, so no type can explain it. */
const BROKEN_VALUES: readonly (readonly [string, unknown])[] = [
  ['multi_select', ['a', 1]],
  ['relation', { hiddenCount: 0 }],
  ['relation', { items: {}, hiddenCount: 0 }],
  ['relation', { items: [ROW_ID], hiddenCount: 0 }],
  ['relation', { items: [{ rowId: ROW_ID }], hiddenCount: 0 }],
  ['relation', { items: [{ rowId: 1, title: 'x' }], hiddenCount: 0 }],
  ['relation', { items: [], hiddenCount: -1 }],
  ['relation', { items: [], hiddenCount: '1' }],
  ['rollup', { type: 'number' }],
  ['rollup', { type: 'number', value: '1' }],
  ['rollup', { type: 'date', value: 1 }],
  ['rollup', { type: 'list', value: [null] }],
  ['formula', { type: 'text', value: null }],
  ['formula', { type: 'checkbox', value: 'true' }],
  ['formula', { type: 'date', value: false }],
  ['formula', { type: 'list', value: 'a' }],
  ['formula', { type: 'error', value: 'x' }],
];

/** Fine for another type, but not for this one. */
const MISPLACED_VALUES: readonly (readonly [string, unknown])[] = [
  ['title', null],
  ['date', 1],
  ['created_time', { type: 'date', value: TIME }],
  ['number', '1'],
  ['checkbox', 'true'],
  ['multi_select', 'a'],
  ['relation', [ROW_ID]],
  ['relation', { items: [] }],
  ['relation', null],
  ['rollup', { type: 'number', value: null }],
  ['rollup', { type: 'text', value: 'x' }],
  ['rollup', 1],
  ['formula', null],
  ['formula', { type: 'list', value: [1] }],
  ['formula', { type: 'other', value: 1 }],
];

describe('the values of a row', () => {
  const property = (type: string) => ({ name: 'Column', type });

  function read(value: unknown): ReturnType<NotNoteClient['rows']['get']> {
    const { client } = clientWith({ id: ROW_ID, pageId: ROW_ID, values: { Column: value } });
    return client.rows.get(WORKSPACE_ID, SOURCE_ID, ROW_ID);
  }

  it.each(VALID_VALUES)('are accepted and read for %s: %j', async (type, value) => {
    const row = await read(value);
    expect(row.values).toEqual({ Column: value });
    expect(readRowValue(row, property(type))).toEqual(value);
  });

  it.each(BROKEN_VALUES)('are refused for a broken %s: %j', async (type, value) => {
    await expect(outcomeOf(read(value))).resolves.toBe('invalid_response');
    expect(() => readRowValue({ values: { Column: value } }, property(type))).toThrow(NotNoteError);
  });

  it.each(MISPLACED_VALUES)('are not read as %s when they are %j', async (type, value) => {
    const row = await read(value);
    let error: unknown;
    try {
      readRowValue(row, property(type));
    } catch (thrown) {
      error = thrown;
    }
    expect(codeOf(error)).toBe('invalid_response');
  });

  it.each([
    [[{ userId: ROW_ID }]],
    [[1, 2]],
    [{ text: 'x' }],
    [{ type: 'place', value: { lat: 1 } }],
    [{ items: [{ url: 'https://files.example/a' }] }],
  ])('of a type that is not known are passed on: %j', async (value) => {
    const row = await read(value);
    expect(readRowValue(row, property('people'))).toEqual(value);
  });

  it('are undefined without a value, also for a name that every object has', () => {
    const row = { values: {} };
    expect(readRowValue(row, property('text'))).toBeUndefined();
    expect(readRowValue(row, { name: 'toString', type: 'text' })).toBeUndefined();
  });

  it('are sent with row IDs for a relation, and with null to remove one', async () => {
    const { client, fetchImpl } = clientWith({ id: ROW_ID, pageId: ROW_ID, values: {} });
    const added: NewRowValues = { Name: 'Plan', Tasks: [ROW_ID] };
    await client.rows.add(WORKSPACE_ID, SOURCE_ID, added);
    expect(bodyOf(fetchImpl)).toEqual({ values: added });

    const changed: RowChanges = { Tasks: null, Cost: 1, Done: false };
    await client.rows.update(WORKSPACE_ID, SOURCE_ID, ROW_ID, changed);
    expect(bodyOf(fetchImpl)).toEqual({ values: changed });
  });
});

describe('the layout of a view', () => {
  const NO_ROWS_CHANGE = { filters: [], sorts: [] };
  const LAYOUTS: readonly ViewLayout[] = [
    { type: 'table' },
    { type: 'list', hidden: [], widths: {}, wrap: false },
    { type: 'board', groupBy: 'Status' },
    { type: 'board', groupBy: 'Done', hidden: ['Cost'], widths: { Name: 240 }, wrap: true },
  ];
  const WRONG_LAYOUTS: readonly unknown[] = [
    null,
    'table',
    {},
    { type: 'gallery' },
    { type: 'board' },
    { type: 'board', groupBy: 1 },
    { type: 'table', groupBy: 'Status' },
    { type: 'table', hidden: 'Cost' },
    { type: 'table', hidden: [1] },
    { type: 'table', widths: [100] },
    { type: 'table', widths: { Name: '100' } },
    { type: 'table', widths: { Name: 99.5 } },
    { type: 'table', wrap: 'yes' },
  ];
  const viewOf = (layout: unknown) => ({
    id: VIEW_ID,
    dataSourceId: SOURCE_ID,
    name: 'Board',
    config: { ...NO_ROWS_CHANGE, layout },
    position: 0,
  });

  it.each(LAYOUTS)('is sent and accepted: %j', async (layout) => {
    const { client, fetchImpl } = clientWith(viewOf(layout));
    const input = { name: 'Board', config: { ...NO_ROWS_CHANGE, layout } };
    const calls = [
      () => client.views.create(WORKSPACE_ID, SOURCE_ID, input),
      () => client.views.update(WORKSPACE_ID, SOURCE_ID, VIEW_ID, input),
    ];
    for (const call of calls) {
      await expect(call()).resolves.toEqual(viewOf(layout));
      expect(bodyOf(fetchImpl)).toEqual(input);
    }
  });

  it('is left out of the request when it is not given', async () => {
    const { client, fetchImpl } = clientWith(viewOf({ type: 'table' }));
    const config: ViewConfig = { ...NO_ROWS_CHANGE, layout: undefined };
    await client.views.update(WORKSPACE_ID, SOURCE_ID, VIEW_ID, { name: 'Board', config });
    expect(bodyOf(fetchImpl)).toEqual({ name: 'Board', config: NO_ROWS_CHANGE });
  });

  it.each(WRONG_LAYOUTS)('is refused in an answer and before a request: %j', async (layout) => {
    const { client, fetchImpl } = clientWith({ views: [viewOf(layout)] });
    const list = client.views.list(WORKSPACE_ID, SOURCE_ID);
    await expect(outcomeOf(list)).resolves.toBe('invalid_response');

    const input = { name: 'Board', config: { ...NO_ROWS_CHANGE, layout: layout as ViewLayout } };
    const create = client.views.create(WORKSPACE_ID, SOURCE_ID, input);
    await expect(outcomeOf(create)).resolves.toBe('invalid_query');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('is refused with a key that the API does not have', async () => {
    const { client, fetchImpl } = clientWith(viewOf({ type: 'table' }));
    const layout = { type: 'table', color: 'red' } as ViewLayout;
    const input = { name: 'Board', config: { ...NO_ROWS_CHANGE, layout } };
    const create = client.views.create(WORKSPACE_ID, SOURCE_ID, input);
    await expect(outcomeOf(create)).resolves.toBe('invalid_query');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('constants of columns', () => {
  const source = readFileSync(
    new URL('../../../apps/api/src/database-rows.ts', import.meta.url),
    'utf8',
  );

  // The API may be ahead of this package.
  it.each([
    ['DATABASE_PROPERTY_TYPES', DATABASE_PROPERTY_TYPES],
    ['OPTION_COLORS', OPTION_COLORS],
    ['NUMBER_FORMATS', NUMBER_FORMATS],
    ['RELATION_LIMITS', RELATION_LIMITS],
    ['ROLLUP_FUNCTIONS', ROLLUP_FUNCTIONS],
    ['VIEW_LAYOUT_TYPES', VIEW_LAYOUT_TYPES],
  ] as const)('%s has only what the API knows', (name, values) => {
    const text = source.split(`export const ${name} = [`)[1]?.split(']')[0] ?? '';
    const known = text.split("'").filter((_part, index) => index % 2 === 1);
    expect(known).toEqual(expect.arrayContaining([...values]));
  });
});

// Checked by the compiler, not at run time.
describe('types', () => {
  it('follow the type of the property', () => {
    const configOf = (property: DatabaseProperty) => {
      if (isKnownProperty(property) && property.type === 'select') {
        expectTypeOf(property.config).toEqualTypeOf<OptionsConfig | undefined>();
      }
      if (isKnownProperty(property) && property.type === 'relation') {
        expectTypeOf(property.config?.dataSourceId).toEqualTypeOf<string | undefined>();
      }
      return property.config;
    };
    expectTypeOf(configOf).returns.toBeUnknown();

    const row: { readonly values: RowValues } = { values: {} };
    const relation = readRowValue(row, { name: 'Tasks', type: 'relation' });
    const rollup = readRowValue(row, { name: 'Total', type: 'rollup' });
    const formula = readRowValue(row, { name: 'Twice', type: 'formula' });
    const time = readRowValue(row, { name: 'Created', type: 'created_time' });
    const other = readRowValue(row, { name: 'Owner', type: 'people' });
    expectTypeOf(relation).toEqualTypeOf<RelationValue | undefined>();
    expectTypeOf(rollup).toEqualTypeOf<RollupValue | undefined>();
    expectTypeOf(formula).toEqualTypeOf<FormulaValue | undefined>();
    expectTypeOf(time).toEqualTypeOf<string | undefined>();
    expectTypeOf(other).toBeUnknown();
  });

  it('refuse computed values and missing configs', () => {
    expectTypeOf<RelationValue>().not.toExtend<WritableRowValue>();
    expectTypeOf<NonNullable<RollupValue>>().not.toExtend<WritableRowValue>();
    expectTypeOf<FormulaValue>().not.toExtend<WritableRowValue>();
    expectTypeOf<RowValues>().not.toExtend<RowChanges>();
    expectTypeOf<{ a: null }>().toExtend<RowChanges>();
    expectTypeOf<{ a: null }>().not.toExtend<NewRowValues>();
    expectTypeOf<{ name: 'T'; type: 'relation' }>().not.toExtend<DatabasePropertyInput>();
    expectTypeOf<{ name: 'T'; type: 'text' }>().toExtend<DatabasePropertyInput>();
    expectTypeOf<{ dataSourceId: string }>().not.toExtend<DatabasePropertyChange>();
  });
});
