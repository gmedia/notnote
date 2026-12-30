export const FORMULA_TYPES = ['number', 'text', 'checkbox', 'date', 'text_list'] as const;

export type FormulaType = (typeof FORMULA_TYPES)[number];

/** The names of the types in messages for users. */
export const TYPE_LABELS: Readonly<Record<FormulaType, string>> = {
  number: 'number',
  text: 'text',
  checkbox: 'checkbox',
  date: 'date',
  text_list: 'list of text',
};

export const FORMULA_LIMITS = { sourceLength: 10_000, nesting: 100, steps: 100_000 } as const;

/** One step pays for this many characters that an operator or a function reads or makes. */
export const CHARACTERS_PER_STEP = 10;

export const FORMULA_ERROR_CODES = [
  'division_by_zero',
  'number_out_of_range',
  'invalid_argument',
  'invalid_date',
  'invalid_value',
  'too_many_steps',
] as const;

export type FormulaErrorCode = (typeof FORMULA_ERROR_CODES)[number];

/** A value that cannot be computed. It ends the evaluation and never throws. */
export class Failure {
  constructor(
    readonly code: FormulaErrorCode,
    readonly message: string,
  ) {}
}

/** Dates are milliseconds since 1970 in UTC. Empty is `null` for numbers and dates, `''` for text. */
export type Value = number | string | boolean | readonly string[] | null;

export const TOO_MANY_STEPS = new Failure(
  'too_many_steps',
  'This formula needs too many steps for this row.',
);

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const MIN_DATE = Date.parse('0000-01-01T00:00:00.000Z');
const MAX_DATE = Date.parse('9999-12-31T23:59:59.999Z');

/** Rounds away the noise of binary fractions: 15 significant digits, and whole numbers stay exact. */
export function tidy(value: number): number {
  if (Number.isInteger(value) || Math.abs(value) >= 1e15) return value + 0;
  return Number(value.toPrecision(15));
}

export function checkNumber(value: number): number | Failure {
  return Number.isFinite(value)
    ? value + 0
    : new Failure('number_out_of_range', 'The result is too large for a number.');
}

export function checkDate(time: number): number | Failure {
  return time >= MIN_DATE && time <= MAX_DATE
    ? time
    : new Failure('invalid_date', 'The date is outside the years 0 to 9999.');
}

const ISO_DATE =
  /^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d\d):(\d\d))?)?$/;

/** Reads `YYYY-MM-DD` with an optional ISO time. A time without an offset is in UTC. */
export function parseDate(source: string): number | Failure {
  const match = ISO_DATE.exec(source);
  const part = (index: number): number => Number(match?.[index] ?? 0);
  const day = calendarTime(part(1), part(2) - 1, part(3));
  if (
    match === null ||
    new Date(day).toISOString().slice(0, 10) !== source.slice(0, 10) ||
    part(4) > 23 ||
    part(5) > 59 ||
    part(6) > 59 ||
    part(9) > 23 ||
    part(10) > 59
  ) {
    return new Failure('invalid_date', 'This is not a valid date.');
  }
  const milliseconds = Number((match[7] ?? '').padEnd(3, '0').slice(0, 3));
  const offset = (part(9) * 60 + part(10)) * (match[8] === '-' ? -1 : 1);
  return checkDate(
    day + (part(4) * 60 + part(5) - offset) * MINUTE + part(6) * 1000 + milliseconds,
  );
}

function calendarTime(year: number, month: number, day: number): number {
  return new Date(0).setUTCFullYear(year, month, day);
}

export function startOfDay(time: number): number {
  return Math.floor(time / DAY) * DAY;
}

/** `months` or `time` says how long one unit is. */
const UNITS: ReadonlyMap<string, { readonly months: number; readonly time: number }> = new Map([
  ['year', { months: 12, time: 0 }],
  ['quarter', { months: 3, time: 0 }],
  ['month', { months: 1, time: 0 }],
  ['week', { months: 0, time: 7 * DAY }],
  ['day', { months: 0, time: DAY }],
  ['hour', { months: 0, time: 60 * MINUTE }],
  ['minute', { months: 0, time: MINUTE }],
]);

export const UNIT_MESSAGE =
  'The unit must be "years", "quarters", "months", "weeks", "days", "hours" or "minutes".';

function findUnit(name: string): { readonly months: number; readonly time: number } | undefined {
  const key = name.toLowerCase();
  return UNITS.get(key.endsWith('s') ? key.slice(0, -1) : key);
}

export function isDateUnit(name: string): boolean {
  return findUnit(name) !== undefined;
}

/** Keeps the day of the month, or takes the last day of a shorter month. */
function addMonths(time: number, amount: number): number {
  const date = new Date(time);
  const month = date.getUTCMonth() + amount;
  const lastDay = new Date(calendarTime(date.getUTCFullYear(), month + 1, 0)).getUTCDate();
  const day = Math.min(date.getUTCDate(), lastDay);
  return calendarTime(date.getUTCFullYear(), month, day) + time - startOfDay(time);
}

export function shiftDate(time: number, amount: number, unitName: string): number | Failure {
  const unit = findUnit(unitName);
  if (unit === undefined) return new Failure('invalid_argument', UNIT_MESSAGE);
  const count = tidy(amount);
  if (!Number.isInteger(count)) {
    return new Failure('invalid_argument', 'The amount to add to a date must be a whole number.');
  }
  return checkDate(
    unit.months > 0 ? addMonths(time, count * unit.months) : time + count * unit.time,
  );
}

/** Counts the whole units from `start` to `end`. The result is negative if `end` is earlier. */
export function dateDifference(end: number, start: number, unitName: string): number | Failure {
  const unit = findUnit(unitName);
  if (unit === undefined) return new Failure('invalid_argument', UNIT_MESSAGE);
  if (unit.months === 0) return Math.trunc((end - start) / unit.time) + 0;
  const from = new Date(start);
  const to = new Date(end);
  let months =
    (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + to.getUTCMonth() - from.getUTCMonth();
  const reached = addMonths(start, months);
  if (months > 0 && reached > end) months -= 1;
  if (months < 0 && reached < end) months += 1;
  return Math.trunc(months / unit.months) + 0;
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;
const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

export function formatDate(time: number, pattern: string): string {
  const date = new Date(time);
  const month = MONTHS[date.getUTCMonth()] ?? '';
  const weekday = WEEKDAYS[date.getUTCDay()] ?? '';
  const pad = (value: number, length = 2): string => String(value).padStart(length, '0');
  const tokens: ReadonlyMap<string, string> = new Map([
    ['YYYY', pad(date.getUTCFullYear(), 4)],
    ['MMMM', month],
    ['MMM', month.slice(0, 3)],
    ['MM', pad(date.getUTCMonth() + 1)],
    ['M', String(date.getUTCMonth() + 1)],
    ['DD', pad(date.getUTCDate())],
    ['D', String(date.getUTCDate())],
    ['dddd', weekday],
    ['ddd', weekday.slice(0, 3)],
    ['HH', pad(date.getUTCHours())],
    ['mm', pad(date.getUTCMinutes())],
    ['ss', pad(date.getUTCSeconds())],
  ]);
  return pattern.replace(
    /YYYY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|mm|ss/g,
    (token) => tokens.get(token) ?? token,
  );
}

/** The text of a value, as `format` returns it and as a cell shows it. */
export function toText(value: Value, type: FormulaType): string {
  if (value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return String(value);
  if (typeof value !== 'number') return value.join(', ');
  if (type !== 'date') return String(tidy(value));
  return formatDate(value, value === startOfDay(value) ? 'YYYY-MM-DD' : 'YYYY-MM-DD HH:mm');
}
