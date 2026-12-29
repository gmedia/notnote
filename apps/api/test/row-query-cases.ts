/**
 * Configs shared by `database-row-query.test.ts` and by
 * `test-integration/database-rows.integration.ts`, so a query and a saved view with the same config
 * are compared on the same rows in both stores. All texts sort alike in JavaScript and in Postgres.
 */
export const QUERY_PROPS = [
  { name: 'Name', type: 'title' },
  { name: 'Notes', type: 'text' },
  { name: 'Score', type: 'number' },
  { name: 'Done', type: 'checkbox' },
  { name: 'Kind', type: 'select' },
  { name: 'Day', type: 'date' },
  { name: 'Tags', type: 'multi_select' },
] as const;

export const QUERY_ROWS: readonly Record<string, unknown>[] = [
  {
    Name: 'a',
    Notes: 'red fox',
    Score: 3,
    Done: true,
    Kind: 'todo',
    Day: '2026-01-05',
    Tags: ['x'],
  },
  { Name: 'b', Notes: 'red hen', Score: 1, Done: false, Kind: 'done', Day: '2026-02-01', Tags: [] },
  { Name: 'c', Notes: 'blue fox', Score: 3, Done: true, Kind: 'todo', Day: '2026-01-05' },
  { Name: 'd', Notes: '', Score: 7, Done: false, Day: '2026-03-01', Tags: ['y', 'x'] },
  { Name: 'e', Score: 3, Done: true, Kind: 'done' },
  { Name: 'f', Notes: 'red fox', Kind: 'doing', Day: '2026-01-05' },
  { Name: 'g', Notes: '100%_fox', Score: -2.5, Done: true, Kind: 'todo', Day: '2025-12-31' },
  {
    Name: 'h',
    Notes: 'red fox',
    Score: 3,
    Done: false,
    Kind: 'todo',
    Day: '2026-01-05',
    Tags: ['x'],
  },
  { Name: 'i' },
];

type Filter = { readonly prop: string; readonly op: string; readonly value?: string };
type Sort = { readonly prop: string; readonly order: 'asc' | 'desc' };
export type QueryCase = {
  readonly title: string;
  readonly config: { readonly filters?: readonly Filter[]; readonly sorts?: readonly Sort[] };
  /** Names of the matching rows in alphabetical order, whatever the sorts are. */
  readonly matches: string;
};

const f = (prop: string, op: string, value?: string): Filter =>
  value === undefined ? { prop, op } : { prop, op, value };
const s = (prop: string, order: 'asc' | 'desc'): Sort => ({ prop, order });

export const QUERY_CASES: readonly QueryCase[] = [
  { title: 'an empty config', config: {}, matches: 'abcdefghi' },
  {
    title: 'a range on one column with tied sort values',
    config: {
      filters: [f('Score', 'gte', '1'), f('Score', 'lt', '7')],
      sorts: [s('Score', 'desc')],
    },
    matches: 'abceh',
  },
  {
    title: 'three filters on one text column',
    config: {
      filters: [
        f('Notes', 'contains', 'fox'),
        f('Notes', 'not_contains', 'blue'),
        f('Notes', 'neq', 'red fox'),
      ],
    },
    matches: 'g',
  },
  {
    title: 'filters that exclude each other',
    config: { filters: [f('Score', 'gt', '5'), f('Score', 'lt', '5')] },
    matches: '',
  },
  {
    title: 'five sorts',
    config: {
      sorts: [
        s('Score', 'asc'),
        s('Notes', 'desc'),
        s('Done', 'asc'),
        s('Kind', 'asc'),
        s('Day', 'desc'),
      ],
    },
    matches: 'abcdefghi',
  },
  {
    title: 'filters and sorts on different columns',
    config: {
      filters: [f('Kind', 'eq', 'todo'), f('Day', 'gte', '2026-01-01')],
      sorts: [s('Day', 'asc'), s('Name', 'desc')],
    },
    matches: 'ach',
  },
  {
    title: 'missing and empty text',
    config: { filters: [f('Notes', 'is_empty')], sorts: [s('Notes', 'asc')] },
    matches: 'dei',
  },
  {
    title: 'a value next to an operator without one',
    config: {
      filters: [f('Tags', 'is_not_empty', 'unused'), f('Score', 'is_not_empty')],
      sorts: [s('Score', 'desc')],
    },
    matches: 'adh',
  },
  {
    title: 'pattern characters as plain text',
    config: { filters: [f('Notes', 'contains', '%_')] },
    matches: 'g',
  },
  {
    title: 'a sort that puts missing text first',
    config: {
      filters: [f('Notes', 'neq', 'red fox'), f('Kind', 'neq', 'todo')],
      sorts: [s('Notes', 'desc')],
    },
    matches: 'bdei',
  },
  {
    title: 'one column sorted twice',
    config: {
      filters: [f('Score', 'lte', '7')],
      sorts: [s('Score', 'asc'), s('Score', 'desc'), s('Done', 'desc')],
    },
    matches: 'abcdegh',
  },
  {
    title: 'a prefix and a date limit',
    config: {
      filters: [f('Notes', 'starts_with', 'RED'), f('Day', 'lt', '2026-02-01')],
      sorts: [s('Kind', 'desc'), s('Done', 'desc')],
    },
    matches: 'afh',
  },
  {
    title: 'the most filters that are allowed',
    config: {
      filters: Array.from({ length: 20 }, (_, i) => f('Score', 'gte', String(-3 - i))),
      sorts: [s('Done', 'desc')],
    },
    matches: 'abcdegh',
  },
];
