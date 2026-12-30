/**
 * Shared by `database-relations.test.ts` and by `test-integration/database-rows.integration.ts`, so
 * both stores must check, filter, and refuse the same links in the same way.
 */
const ID = '6f1f2f0e-6c0b-4d57-9f0a-0d6b8a4a1c99';

export const RELATION_BAD_CONFIGS: readonly unknown[] = [
  undefined,
  null,
  [],
  {},
  { limit: 'one' },
  { dataSourceId: 'x' },
  { dataSourceId: null },
  { dataSourceId: ID, limit: 'two' },
  { dataSourceId: ID, limit: null },
  { dataSourceId: ID, options: [] },
];

/** Projects by name with the names of the tasks that they link to, in order. */
export const RELATION_ROWS = [
  { name: 'a', tasks: ['y', 'x'] },
  { name: 'b', tasks: ['x'] },
  { name: 'c', tasks: [] },
] as const;

/** `task` is the name of the linked task that `contains` looks for. */
export const RELATION_FILTERS = [
  { op: 'contains', task: 'x', matches: 'ab' },
  { op: 'contains', task: 'y', matches: 'a' },
  { op: 'contains', task: 'z', matches: '' },
  { op: 'is_empty', matches: 'c' },
  { op: 'is_not_empty', matches: 'ab' },
] as const;

export const RELATION_BAD_FILTERS = [
  ...['eq', 'neq', 'not_contains', 'starts_with', 'ends_with', 'gt', 'gte', 'lt', 'lte'].map(
    (op) => ({ prop: 'Tasks', op, value: ID }),
  ),
  ...['', 'x', ID.slice(1)].map((value) => ({ prop: 'Tasks', op: 'contains', value })),
];

/** Values that no relation column takes. `good` is a valid target and `source` a row elsewhere. */
export const badLinks = (good: string, source: string): readonly unknown[] => [
  good,
  5,
  true,
  { items: [{ rowId: good, title: '' }], hiddenCount: 0 },
  ['x'],
  [null],
  [good, good.toUpperCase()],
  [ID],
  [good, ID],
  [source],
  Array.from({ length: 101 }, (_, i) => ID.slice(0, -3) + String(i).padStart(3, '0')),
];
