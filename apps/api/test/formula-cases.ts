/**
 * Shared by `database-formulas.test.ts` and by `test-integration/database-rows.integration.ts`, so both
 * stores must compute, refuse, and rename the same formulas.
 */
export const FORMULA_PROPS = [
  { name: 'Name', type: 'title' },
  { name: 'Notes', type: 'text' },
  { name: 'Price', type: 'number' },
  { name: 'Paid', type: 'checkbox' },
  { name: 'Kind', type: 'select' },
  { name: 'Stage', type: 'status' },
  { name: 'Tags', type: 'multi_select' },
  { name: 'Due', type: 'date' },
  { name: 'Site', type: 'url' },
  { name: 'Mail', type: 'email' },
  { name: 'Phone', type: 'phone' },
  { name: 'Made', type: 'created_time' },
  { name: 'Edited', type: 'last_edited_time' },
] as const;

export const FORMULA_ROW = {
  Name: 'x',
  Notes: 'n',
  Price: 0.1,
  Paid: true,
  Kind: 'k',
  Stage: 's',
  Tags: ['a', 'b'],
  Due: '2026-01-31',
  Site: 'https://example.com',
  Mail: 'a@example.com',
  Phone: '12345',
} as const;

const value = (type: string, result: unknown) => ({ type, value: result });
const error = (code: string) => ({ type: 'error', code });

/** The expression and its values for `FORMULA_ROW` and for a row without values. */
export const FORMULA_CASES = [
  ['prop("Name")', value('text', 'x'), value('text', '')],
  ['prop("Notes") + prop("Kind") + prop("Stage")', value('text', 'nks'), value('text', '')],
  ['prop("Price") + 0.2', value('number', 0.3), value('number', null)],
  ['prop("Paid")', value('checkbox', true), value('checkbox', false)],
  ['prop("Tags")', value('list', ['a', 'b']), value('list', [])],
  [
    'prop("Due").dateAdd(1, "months")',
    value('date', '2026-02-28T00:00:00.000Z'),
    value('date', null),
  ],
  ['length(prop("Site"))', value('number', 19), value('number', 0)],
  ['prop("Mail").contains("@")', value('checkbox', true), value('checkbox', false)],
  ['prop("Phone").toNumber() / 5', value('number', 2469), value('number', null)],
  // A new row is made and edited at the time of its answer.
  ['prop("Made") == now()', value('checkbox', true), value('checkbox', true)],
  ['prop("Edited") == now()', value('checkbox', true), value('checkbox', true)],
  ['1 / length(prop("Name"))', value('number', 1), error('division_by_zero')],
  ['sqrt(0 - prop("Price"))', error('invalid_argument'), value('number', null)],
] as const;

export const FORMULA_BAD_SHAPES: readonly unknown[] = [
  undefined,
  null,
  [],
  {},
  { expression: 5 },
  { expression: null },
  { expression: '1', format: 'plain' },
  { expression: `"${String.fromCharCode(0)}"` },
  { expression: '"\ud800"' },
];

/** `Links` is a relation, `Sum` a rollup, and `Good` a formula of the same data source. */
export const FORMULA_BAD_EXPRESSIONS = [
  ['', [[0, 'not complete']]],
  ['1 +', [[3, 'not complete']]],
  ['1 = 1', [[2, 'Use "=="']]],
  ['1 + '.repeat(2_501) + '1', [[10_000, 'at most 10000 characters']]],
  ['1 + true', [[4, 'needs number']]],
  ['prop("price")', [[0, 'no column "price"']]],
  [
    'prop("Nope") + unknown(1)',
    [
      [0, 'no column "Nope"'],
      [15, 'no function "unknown"'],
    ],
  ],
  ['prop("Links")', [[0, 'cannot use the column "Links" because of its type']]],
  ['1 + prop("Sum")', [[4, 'cannot use the column "Sum" because of its type']]],
  ['prop("Good")', [[0, 'cannot use the column "Good" because of its type']]],
] as const;

/** Uses `Price` twice, next to texts that only look like it. */
export const FORMULA_RENAME_START =
  'format( prop ( "Price" ) ) + "prop(\\"Price\\")" + "Price" + PROP("Price").format() + prop("Notes")';

/** The new names of `Price`, one after the other, with the expression that follows from them. */
export const FORMULA_RENAMES = [
  ['Notes 2', '"Notes 2"'],
  ['a"b\\c', '"a\\"b\\\\c"'],
  ['prop("Price")', '"prop(\\"Price\\")"'],
  ['$& $1 "', '"$& $1 \\""'],
  ['Line\nbreak', '"Line\nbreak"'],
  ['Price', '"Price"'],
].map(
  ([name = '', literal = '']) =>
    [
      name,
      `format( prop ( ${literal} ) ) + "prop(\\"Price\\")" + "Price" + PROP(${literal}).format() + prop("Notes")`,
    ] as const,
);

/** Configs that can be in the database only without the API. They have the error `invalid_formula`. */
export const FORMULA_STALE_CONFIGS: readonly object[] = [
  {},
  { expression: 5 },
  { expression: '1 +' },
  { expression: 'prop("Gone")' },
  { expression: 'prop("F")' },
  { expression: '1', more: true },
];
