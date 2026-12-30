/**
 * Shared by `relative-date-filters.test.ts` and by `test-integration/database-rows.integration.ts`, so
 * both stores must mean the same days on the same clocks.
 */
export const RELATIVE_PROPS = [
  { name: 'Name', type: 'title' },
  { name: 'Day', type: 'date' },
  { name: 'Created', type: 'created_time' },
  { name: 'Edited', type: 'last_edited_time' },
] as const;

/** The first and the last day of every range, written by hand from a calendar. */
export const RELATIVE_CLOCKS = [
  {
    title: 'a Monday, at its first moment',
    now: '2026-03-02T00:00:00.000Z',
    ranges: {
      today: ['2026-03-02', '2026-03-02'],
      yesterday: ['2026-03-01', '2026-03-01'],
      tomorrow: ['2026-03-03', '2026-03-03'],
      this_week: ['2026-03-02', '2026-03-08'],
      last_week: ['2026-02-23', '2026-03-01'],
      next_week: ['2026-03-09', '2026-03-15'],
      this_month: ['2026-03-01', '2026-03-31'],
      last_month: ['2026-02-01', '2026-02-28'],
      next_month: ['2026-04-01', '2026-04-30'],
      this_year: ['2026-01-01', '2026-12-31'],
      past_7_days: ['2026-02-24', '2026-03-02'],
      next_7_days: ['2026-03-02', '2026-03-08'],
      past_30_days: ['2026-02-01', '2026-03-02'],
      next_30_days: ['2026-03-02', '2026-03-31'],
    },
  },
  {
    title: 'a Sunday, at its last moment, in a week of two years',
    now: '2027-01-03T23:59:59.999Z',
    ranges: {
      today: ['2027-01-03', '2027-01-03'],
      yesterday: ['2027-01-02', '2027-01-02'],
      tomorrow: ['2027-01-04', '2027-01-04'],
      this_week: ['2026-12-28', '2027-01-03'],
      last_week: ['2026-12-21', '2026-12-27'],
      next_week: ['2027-01-04', '2027-01-10'],
      this_month: ['2027-01-01', '2027-01-31'],
      last_month: ['2026-12-01', '2026-12-31'],
      next_month: ['2027-02-01', '2027-02-28'],
      this_year: ['2027-01-01', '2027-12-31'],
      past_7_days: ['2026-12-28', '2027-01-03'],
      next_7_days: ['2027-01-03', '2027-01-09'],
      past_30_days: ['2026-12-05', '2027-01-03'],
      next_30_days: ['2027-01-03', '2027-02-01'],
    },
  },
  {
    title: 'the last day of a month that is longer than the next one',
    now: '2026-01-31T12:00:00.000Z',
    ranges: {
      today: ['2026-01-31', '2026-01-31'],
      yesterday: ['2026-01-30', '2026-01-30'],
      tomorrow: ['2026-02-01', '2026-02-01'],
      this_week: ['2026-01-26', '2026-02-01'],
      last_week: ['2026-01-19', '2026-01-25'],
      next_week: ['2026-02-02', '2026-02-08'],
      this_month: ['2026-01-01', '2026-01-31'],
      last_month: ['2025-12-01', '2025-12-31'],
      next_month: ['2026-02-01', '2026-02-28'],
      this_year: ['2026-01-01', '2026-12-31'],
      past_7_days: ['2026-01-25', '2026-01-31'],
      next_7_days: ['2026-01-31', '2026-02-06'],
      past_30_days: ['2026-01-02', '2026-01-31'],
      next_30_days: ['2026-01-31', '2026-03-01'],
    },
  },
  {
    title: 'February 29',
    now: '2028-02-29T20:00:00.000Z',
    ranges: {
      today: ['2028-02-29', '2028-02-29'],
      yesterday: ['2028-02-28', '2028-02-28'],
      tomorrow: ['2028-03-01', '2028-03-01'],
      this_week: ['2028-02-28', '2028-03-05'],
      last_week: ['2028-02-21', '2028-02-27'],
      next_week: ['2028-03-06', '2028-03-12'],
      this_month: ['2028-02-01', '2028-02-29'],
      last_month: ['2028-01-01', '2028-01-31'],
      next_month: ['2028-03-01', '2028-03-31'],
      this_year: ['2028-01-01', '2028-12-31'],
      past_7_days: ['2028-02-23', '2028-02-29'],
      next_7_days: ['2028-02-29', '2028-03-06'],
      past_30_days: ['2028-01-31', '2028-02-29'],
      next_30_days: ['2028-02-29', '2028-03-29'],
    },
  },
  {
    title: 'December 31',
    now: '2026-12-31T23:59:59.999Z',
    ranges: {
      today: ['2026-12-31', '2026-12-31'],
      yesterday: ['2026-12-30', '2026-12-30'],
      tomorrow: ['2027-01-01', '2027-01-01'],
      this_week: ['2026-12-28', '2027-01-03'],
      last_week: ['2026-12-21', '2026-12-27'],
      next_week: ['2027-01-04', '2027-01-10'],
      this_month: ['2026-12-01', '2026-12-31'],
      last_month: ['2026-11-01', '2026-11-30'],
      next_month: ['2027-01-01', '2027-01-31'],
      this_year: ['2026-01-01', '2026-12-31'],
      past_7_days: ['2026-12-25', '2026-12-31'],
      next_7_days: ['2026-12-31', '2027-01-06'],
      past_30_days: ['2026-12-02', '2026-12-31'],
      next_30_days: ['2026-12-31', '2027-01-29'],
    },
  },
] as const;
export type RelativeClock = (typeof RELATIVE_CLOCKS)[number];
type Range = keyof RelativeClock['ranges'];

const beside = (day: string, days: number): string =>
  new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);
const BORDERS = RELATIVE_CLOCKS.flatMap(({ ranges }) =>
  Object.values(ranges).flatMap(([first, last]) => [
    beside(first, -1),
    first,
    last,
    beside(last, 1),
  ]),
);

/**
 * One row for each border of a range and for the days beside it, created at the first moment of its day
 * and edited at the last one. The row `none` has no `Day`.
 */
export const RELATIVE_ROWS: readonly {
  readonly Name: string;
  readonly Day?: string;
  readonly Created: string;
  readonly Edited: string;
}[] = [
  { Name: 'none', Created: '2020-01-01T00:00:00.000Z', Edited: '2020-01-01T00:00:00.000Z' },
  ...[...new Set(BORDERS)].sort().map((day) => ({
    Name: day,
    Day: day,
    Created: day + 'T00:00:00.000Z',
    Edited: day + 'T23:59:59.999Z',
  })),
];

type RelativeFilter = {
  readonly prop: 'Day' | 'Created' | 'Edited';
  readonly op: 'within' | 'eq' | 'gt' | 'gte' | 'lt' | 'lte';
  readonly value: Range;
};
const RANGES = Object.keys(RELATIVE_CLOCKS[0].ranges) as Range[];
export const RELATIVE_FILTERS: readonly RelativeFilter[] = (
  ['Day', 'Created', 'Edited'] as const
).flatMap((prop) => [
  ...RANGES.map((value) => ({ prop, op: 'within' as const, value })),
  ...(['eq', 'gt', 'gte', 'lt', 'lte'] as const).flatMap((op) =>
    (['today', 'yesterday', 'tomorrow'] as const).map((value) => ({ prop, op, value })),
  ),
]);

/** The names of the matching rows, in alphabetical order. */
export function relativeMatches(
  { ranges }: RelativeClock,
  { prop, op, value }: RelativeFilter,
): string[] {
  const [first, last] = ranges[value];
  const matches = (day: string): boolean => {
    if (op === 'gt') return day > first;
    if (op === 'gte') return day >= first;
    if (op === 'lt') return day < first;
    if (op === 'lte') return day <= first;
    return day >= first && day <= last;
  };
  return RELATIVE_ROWS.filter((row) => {
    const stored = row[prop];
    return stored !== undefined && matches(stored.slice(0, 10));
  })
    .map(({ Name }) => Name)
    .sort();
}

/** Filters that every endpoint refuses. */
export const RELATIVE_BAD_FILTERS = [
  ...['Day', 'Created', 'Edited'].flatMap((prop) => [
    ...['', 'Today', ' today', 'this_quarter', 'past_14_days', '2026-03-02'].map((value) => ({
      prop,
      op: 'within',
      value,
    })),
    ...['this_week', 'next_7_days', 'TODAY', 'now'].flatMap((value) =>
      ['eq', 'gt', 'gte', 'lt', 'lte'].map((op) => ({ prop, op, value })),
    ),
    { prop, op: 'neq', value: 'today' },
    { prop, op: 'contains', value: 'today' },
  ]),
  { prop: 'Name', op: 'within', value: 'today' },
];
