export type DeleteCase = {
  readonly name: string;
  readonly status: number;
  /** The names of the remaining columns for `204`, otherwise the error code. */
  readonly result: string | readonly string[];
};

export const DELETE_PROPS = [
  { name: 'First', type: 'text' },
  { name: 'T', type: 'title' },
  { name: 'a/b %2F', type: 'number' },
  { name: 'Filtered', type: 'text' },
  { name: 'Sorted', type: 'select' },
  { name: 'Last', type: 'checkbox' },
] as const;

export const DELETE_ROWS = [
  { First: 'x', T: 'one', 'a/b %2F': 1, Filtered: 'First', Sorted: 'b', Last: true },
  { First: '', T: 'two', 'a/b %2F': 0, Sorted: 'a', Last: false },
  { T: 'three', Filtered: 'Last' },
] as const;

/** The value `First` is not a use of the column `First`. */
export const DELETE_VIEWS = [
  {
    name: 'First',
    config: {
      filters: [
        { prop: 'T', op: 'is_not_empty' },
        { prop: 'Filtered', op: 'neq', value: 'First' },
      ],
      sorts: [],
    },
  },
  {
    name: 'Last',
    config: {
      filters: [],
      sorts: [
        { prop: 'T', order: 'asc' },
        { prop: 'Sorted', order: 'desc' },
      ],
    },
  },
] as const;

const fail = (name: string, status: number, result: string): DeleteCase => ({
  name,
  status,
  result,
});
const gone = (name: string, ...result: readonly string[]): DeleteCase => ({
  name,
  status: 204,
  result,
});

/**
 * Run in order against a data source with the columns, rows and views above. Both stores must give the
 * same answers, so the unit and the Postgres integration test share this list.
 */
export const DELETE_CASES: readonly DeleteCase[] = [
  fail('T', 409, 'title_property_required'),
  fail('Filtered', 409, 'property_in_use'),
  fail('Sorted', 409, 'property_in_use'),
  fail('first', 404, 'property_not_found'),
  fail(' First', 404, 'property_not_found'),
  fail('nul\0', 404, 'property_not_found'),
  gone('a/b %2F', 'First', 'T', 'Filtered', 'Sorted', 'Last'),
  gone('First', 'T', 'Filtered', 'Sorted', 'Last'),
  gone('Last', 'T', 'Filtered', 'Sorted'),
  fail('First', 404, 'property_not_found'),
];
