/**
 * Shared by `database-property-config.test.ts` and by `test-integration/database-rows.integration.ts`,
 * so both stores must change options, rows and views in the same way.
 */
type Option = { readonly name: string; readonly color: string };
const o = (name: string, color = 'default'): Option => ({ name, color });

export const CONFIG_PROPS = [
  { name: 'T', type: 'title' },
  { name: 'Stage', type: 'select', config: { options: [o('open', 'blue'), o('done', 'green')] } },
  { name: 'Tags', type: 'multi_select' },
  { name: 'N', type: 'number', config: { format: 'idr' } },
  { name: 'config', type: 'status', config: { options: [o('open')] } },
] as const;

/** `late` and all tags are not options yet, so the rows add them in this order. */
export const CONFIG_ROWS = [
  { T: 'one', Stage: 'open', Tags: ['y', 'x'], N: 1, config: 'open' },
  { T: 'two', Stage: 'done', Tags: ['y'] },
  { T: 'three', Stage: 'late', Tags: ['z', 'x'] },
  { T: 'open' },
] as const;

/** The filter on `T` has the name of an option as well and must never change. */
export const CONFIG_FILTERS = [
  { prop: 'Stage', op: 'neq', value: 'open' },
  { prop: 'Tags', op: 'contains', value: 'x' },
  { prop: 'T', op: 'neq', value: 'open' },
  { prop: 'config', op: 'is_not_empty' },
] as const;

export const CONFIG_START: Record<string, unknown> = {
  T: {},
  Stage: { options: [o('open', 'blue'), o('done', 'green'), o('late')] },
  Tags: { options: [o('y'), o('x'), o('z')] },
  N: { format: 'idr' },
  config: { options: [o('open')] },
};

export type ConfigCase = {
  readonly title: string;
  readonly column: string;
  readonly body: unknown;
  readonly status: number;
  /** The new config for `200`, otherwise the error code. */
  readonly result: unknown;
  /** The values of the column in all rows and the value of its filter, if the case changes them. */
  readonly values?: readonly unknown[];
  readonly filter?: string;
};

/** `extra` belongs to the request only, and `changes` has `values` and `filter`. */
const done = (title: string, column: string, config: object, extra = {}, changes = {}) => {
  return { title, column, body: { ...config, ...extra }, status: 200, result: config, ...changes };
};
const refused = (
  title: string,
  column: string,
  body: object,
  [status, result]: readonly [number, string] = [400, 'invalid_body'],
) => ({ title, column, body, status, result });
const inUse = [409, 'option_in_use'] as const;
const from = (name: string, to: string) => ({ from: name, to });
const swapped = { options: [o('done', 'red'), o('late'), o('open', 'blue'), o('new', 'pink')] };
const withoutLate = { options: [o('done'), o('open'), o('new')] };
const two = { options: [o('done'), o('open')] };
const longName = 'x'.repeat(200);
const removeFromRows = true;

/** Run in order against a data source with the columns, rows and view above. */
export const CONFIG_CASES: readonly ConfigCase[] = [
  done(
    'swaps names, adds an option, and sets order and colors',
    'Stage',
    swapped,
    { renames: [from('open', 'done'), from('done', 'open')] },
    { values: ['done', 'open', 'late', undefined], filter: 'done' },
  ),
  refused('refuses to remove a used option', 'Stage', withoutLate, inUse),
  refused(
    'refuses the renames in the same request too',
    'Stage',
    { options: [o('closed')], renames: [from('done', 'closed')], removeFromRows: false },
    inUse,
  ),
  done(
    'removes a used option from the rows when asked',
    'Stage',
    withoutLate,
    { removeFromRows },
    { values: ['done', 'open', undefined, undefined] },
  ),
  done('removes an unused option without being asked', 'Stage', two),
  refused('renames no unknown option', 'Stage', { ...two, renames: [from('late', 'open')] }),
  refused('merges no options', 'Stage', { options: [o('done')], renames: [from('open', 'done')] }),
  done(
    'keeps the old name as a new option when it is still listed',
    'Stage',
    { options: [o('done'), o('open'), o('ready')] },
    { renames: [from('open', 'ready')] },
    { values: ['done', 'ready', undefined, undefined] },
  ),
  done(
    'renames an item of a list to the longest name',
    'Tags',
    { options: [o('z'), o(longName, 'gray'), o('y')] },
    { renames: [from('x', longName)] },
    { values: [['y', longName], ['y'], ['z', longName], undefined], filter: longName },
  ),
  done(
    'swaps and removes items of lists in one request',
    'Tags',
    { options: [o('z'), o('y')] },
    { renames: [from('y', 'z'), from('z', 'y')], removeFromRows },
    { values: [['z'], ['z'], ['y'], undefined] },
  ),
  done(
    'removes every option',
    'Tags',
    { options: [] },
    { removeFromRows },
    { values: [[], [], [], undefined] },
  ),
  done(
    'changes a column named config',
    'config',
    { options: [o('shut', 'red')] },
    { renames: [from('open', 'shut')] },
    { values: ['shut', undefined, undefined, undefined] },
  ),
  done('changes a number format', 'N', { format: 'percent' }),
  done('accepts the empty config of a type without settings', 'T', {}),
  refused('refuses a config of another type', 'N', { options: [] }),
  refused('finds no unknown column', 'stage', { options: [] }, [404, 'property_not_found']),
];

/** What a store must hold before the first case. */
export const configState = () => ({
  configs: { ...CONFIG_START },
  rows: CONFIG_ROWS.map((row): Record<string, unknown> => ({ ...row })),
  filters: CONFIG_FILTERS.map((filter): { prop: string; value?: string } => ({ ...filter })),
});

/** Changes `state` to what a store must hold after the case. A refused one changes nothing. */
export function applyCase(state: ReturnType<typeof configState>, change: ConfigCase): void {
  const { column, status, result, values = [], filter } = change;
  if (status !== 200) return;
  state.configs[column] = result;
  for (const [index, row] of state.rows.entries()) {
    if (index >= values.length) continue;
    row[column] = values[index];
    if (row[column] === undefined) delete row[column];
  }
  for (const f of state.filters) if (filter !== undefined && f.prop === column) f.value = filter;
}
