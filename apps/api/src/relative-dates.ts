const RELATIVE_DAYS = ['today', 'yesterday', 'tomorrow'] as const;
const RELATIVE_DATE_RANGES = [
  ...RELATIVE_DAYS,
  'this_week',
  'last_week',
  'next_week',
  'this_month',
  'last_month',
  'next_month',
  'this_year',
  'past_7_days',
  'next_7_days',
  'past_30_days',
  'next_30_days',
] as const;
export type RelativeDateRange = (typeof RELATIVE_DATE_RANGES)[number];
/** Two calendar days `YYYY-MM-DD`. Both belong to the range. */
export type DayRange = { readonly first: string; readonly last: string };

export function isRelativeDateRange(value: unknown): value is RelativeDateRange {
  return RELATIVE_DATE_RANGES.some((range) => range === value);
}

/** The days of a range, seen from the day in UTC of `now`. Weeks start on Monday. */
export function relativeDateRange(range: RelativeDateRange, now: Date): DayRange {
  const [year, month, date] = [now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()];
  // `Date.UTC` carries over: day 0 is the last one of the month before, and month 12 is January.
  const days = (first: readonly [number, number], last: readonly [number, number]): DayRange => {
    const day = (at: readonly [number, number]): string =>
      new Date(Date.UTC(year, ...at)).toISOString().slice(0, 10);
    return { first: day(first), last: day(last) };
  };
  const fromToday = (first: number, last: number): DayRange =>
    days([month, date + first], [month, date + last]);
  const wholeMonth = (index: number): DayRange => days([index, 1], [index + 1, 0]);
  const monday = -((now.getUTCDay() + 6) % 7);
  switch (range) {
    case 'today':
      return fromToday(0, 0);
    case 'yesterday':
      return fromToday(-1, -1);
    case 'tomorrow':
      return fromToday(1, 1);
    case 'this_week':
      return fromToday(monday, monday + 6);
    case 'last_week':
      return fromToday(monday - 7, monday - 1);
    case 'next_week':
      return fromToday(monday + 7, monday + 13);
    case 'this_month':
      return wholeMonth(month);
    case 'last_month':
      return wholeMonth(month - 1);
    case 'next_month':
      return wholeMonth(month + 1);
    case 'this_year':
      return days([0, 1], [11, 31]);
    case 'past_7_days':
      return fromToday(-6, 0);
    case 'next_7_days':
      return fromToday(0, 6);
    case 'past_30_days':
      return fromToday(-29, 0);
    case 'next_30_days':
      return fromToday(0, 29);
  }
}

/** The day that `today`, `yesterday`, or `tomorrow` means. Every other value stays as it is. */
export function resolveRelativeDay(value: string, now: Date): string {
  const day = RELATIVE_DAYS.find((known) => known === value);
  return day === undefined ? value : relativeDateRange(day, now).first;
}
