/**
 * Shared by `database-row-times.test.ts` and by `test-integration/database-rows.integration.ts`, so
 * both stores must filter and sort the same times in the same way.
 */
export const TIME_PROPS = [
  { name: 'Name', type: 'title' },
  { name: 'Kind', type: 'select' },
  { name: 'Created', type: 'created_time' },
  { name: 'Edited', type: 'last_edited_time' },
] as const;

/** Rows at both borders of 2026-03-01. `b` and `e` were created in the same millisecond. */
export const TIME_ROWS = [
  { Name: 'a', Created: '2026-03-01T00:00:00.000Z', Edited: '2026-03-05T12:00:00.000Z' },
  { Name: 'b', Created: '2026-03-01T23:59:59.999Z', Edited: '2026-03-05T23:59:59.999Z' },
  { Name: 'c', Created: '2026-02-28T23:59:59.999Z', Edited: '2026-03-06T00:00:00.000Z' },
  { Name: 'd', Created: '2026-03-02T00:00:00.000Z', Edited: '2026-03-07T08:30:00.120Z' },
  { Name: 'e', Created: '2026-03-01T23:59:59.999Z', Edited: '2026-03-05T00:00:00.000Z' },
] as const;

/** `matches` has the names of the rows in alphabetical order. */
export const TIME_FILTERS = [
  { prop: 'Created', op: 'eq', value: '2026-03-01', matches: 'abe' },
  { prop: 'Created', op: 'gt', value: '2026-03-01', matches: 'd' },
  { prop: 'Created', op: 'gte', value: '2026-03-01', matches: 'abde' },
  { prop: 'Created', op: 'lt', value: '2026-03-01', matches: 'c' },
  { prop: 'Created', op: 'lte', value: '2026-03-01', matches: 'abce' },
  { prop: 'Created', op: 'gt', value: '2026-02-28', matches: 'abde' },
  { prop: 'Created', op: 'lte', value: '2026-02-28', matches: 'c' },
  { prop: 'Created', op: 'eq', value: '2026-03-03', matches: '' },
  { prop: 'Edited', op: 'eq', value: '2026-03-05', matches: 'abe' },
  { prop: 'Edited', op: 'gt', value: '2026-03-05', matches: 'cd' },
  { prop: 'Edited', op: 'lt', value: '2026-03-06', matches: 'abe' },
  { prop: 'Edited', op: 'gte', value: '0001-01-01', matches: 'abcde' },
  { prop: 'Edited', op: 'lte', value: '9999-12-31', matches: 'abcde' },
] as const;

/** Tied rows are in one group and follow the ascending row ID. */
export const TIME_SORTS = [
  { prop: 'Created', order: 'asc', groups: ['c', 'a', 'be', 'd'] },
  { prop: 'Created', order: 'desc', groups: ['d', 'be', 'a', 'c'] },
  { prop: 'Edited', order: 'asc', groups: ['e', 'a', 'b', 'c', 'd'] },
  { prop: 'Edited', order: 'desc', groups: ['d', 'c', 'b', 'a', 'e'] },
] as const;

/** Filters that every endpoint refuses for a time column. */
export const TIME_BAD_FILTERS = [
  ...[
    'neq',
    'contains',
    'not_contains',
    'starts_with',
    'ends_with',
    'is_empty',
    'is_not_empty',
  ].map((op) => ({ prop: 'Created', op, value: '2026-03-01' })),
  ...['', '2026-02-30', '0000-01-01', '2026-03-01T00:00:00.000Z', 'this_week'].map((value) => ({
    prop: 'Edited',
    op: 'gte',
    value,
  })),
] as const;
