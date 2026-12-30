/**
 * Shared by `database-rollups.test.ts` and by `test-integration/database-rows.integration.ts`, so both
 * stores must compute and refuse the same rollups. The relation column has the name `Links`.
 */
export const ROLLUP_TARGET_PROPS = [
  { name: 'Name', type: 'title' },
  { name: 'Amount', type: 'number' },
  { name: 'Due', type: 'date' },
  { name: 'Paid', type: 'checkbox' },
  { name: 'Tags', type: 'multi_select' },
  { name: 'Kind', type: 'select' },
  { name: 'Made', type: 'created_time' },
] as const;

export const ROLLUP_TARGETS = [
  { Name: 'x', Amount: 0.1, Due: '2026-03-01', Paid: true, Tags: ['a', 'b'], Kind: 'k' },
  { Name: 'y', Amount: 0.2, Due: '2026-01-31', Paid: false, Tags: ['b'] },
  { Name: 'z' },
] as const;

const number = (value: number) => ({ type: 'number', value });
const date = (value: string) => ({ type: 'date', value });
const list = (...value: readonly unknown[]) => ({ type: 'list', value });

/** The values for no link, for a link to `x`, and for links to `y`, `x`, and `z` in this order. */
export const ROLLUP_CASES = [
  ['count', 'Name', number(0), number(1), number(3)],
  ['count_values', 'Amount', number(0), number(1), number(2)],
  ['count_values', 'Tags', number(0), number(2), number(3)],
  ['count_unique', 'Tags', number(0), number(2), number(2)],
  ['count_unique', 'Kind', number(0), number(1), number(1)],
  ['sum', 'Amount', number(0), number(0.1), number(0.3)],
  ['average', 'Amount', null, number(0.1), number(0.15)],
  ['min', 'Amount', null, number(0.1), number(0.1)],
  ['max', 'Amount', null, number(0.1), number(0.2)],
  ['min', 'Due', null, date('2026-03-01'), date('2026-01-31')],
  ['max', 'Due', null, date('2026-03-01'), date('2026-03-01')],
  ['show_values', 'Name', list(), list('x'), list('y', 'x', 'z')],
  ['show_values', 'Amount', list(), list(0.1), list(0.2, 0.1)],
  ['show_values', 'Paid', list(), list(true), list(false, true)],
  ['show_values', 'Tags', list(), list('a', 'b'), list('b', 'a', 'b')],
  ['percent_checked', 'Paid', null, number(100), number(100 / 3)],
] as const;

const config = (relation: unknown, property: unknown, name: unknown) => ({
  relation,
  property,
  function: name,
});

export const ROLLUP_BAD_SHAPES: readonly unknown[] = [
  undefined,
  null,
  [],
  {},
  { relation: 'Links', property: 'Amount' },
  { relation: 'Links', function: 'count' },
  { ...config('Links', 'Amount', 'sum'), limit: 'one' },
  config('Links', 'Amount', 'median'),
  config('Links', 5, 'count'),
  config('', 'Amount', 'count'),
];

/** `Back` is a relation and `Total` a rollup of the target. */
export const ROLLUP_BAD_CONFIGS: readonly unknown[] = [
  ...ROLLUP_BAD_SHAPES,
  config('Nope', 'Amount', 'sum'),
  config('Name', 'Amount', 'sum'),
  config('Links', 'Nope', 'count'),
  ...['count', 'show_values', 'sum'].flatMap((name) =>
    ['Back', 'Total'].map((property) => config('Links', property, name)),
  ),
  ...['Name', 'Due', 'Paid', 'Tags', 'Kind', 'Made'].flatMap((property) =>
    ['sum', 'average'].map((name) => config('Links', property, name)),
  ),
  ...['Name', 'Paid', 'Tags', 'Kind'].flatMap((property) =>
    ['min', 'max'].map((name) => config('Links', property, name)),
  ),
  ...['Name', 'Amount', 'Due', 'Tags', 'Kind', 'Made'].map((property) =>
    config('Links', property, 'percent_checked'),
  ),
];
