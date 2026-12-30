import {
  CHARACTERS_PER_STEP,
  FORMULA_LIMITS,
  FORMULA_TYPES,
  Failure,
  TOO_MANY_STEPS,
  checkNumber,
  dateDifference,
  formatDate,
  parseDate,
  shiftDate,
  startOfDay,
  tidy,
  toText,
} from './values.js';
import type { FormulaType, Value } from './values.js';

export interface CallInfo {
  readonly types: readonly FormulaType[];
  /** The clock of the evaluation as an ISO timestamp. */
  readonly now: string;
}

type Run = (args: readonly Value[], info: CallInfo) => Value | Failure;

export interface FunctionSpec {
  /** The types that each argument can have. */
  readonly params: readonly (readonly FormulaType[])[];
  readonly returns: FormulaType;
  /** How many arguments at the end can be left out. */
  readonly optional: number;
  /** The last parameter can be repeated. */
  readonly repeats: boolean;
  /** `run` gets empty numbers and dates. Without it, one of them makes the result empty. */
  readonly takesEmpty: boolean;
  /** The last argument is a unit of time. */
  readonly unit: boolean;
  readonly run: Run;
}

type Options = Partial<Pick<FunctionSpec, 'optional' | 'repeats' | 'takesEmpty' | 'unit'>>;

function spec(
  returns: FormulaType,
  params: readonly (FormulaType | readonly FormulaType[])[],
  run: Run,
  options: Options = {},
): FunctionSpec {
  return {
    returns,
    params: params.map((param) => (typeof param === 'string' ? [param] : param)),
    optional: 0,
    repeats: false,
    takesEmpty: false,
    unit: false,
    run,
    ...options,
  };
}

/** `checkFormula` proved the types, so these only tell the compiler what an argument is. */
const num = (args: readonly Value[], index: number): number => args[index] as number;
const text = (args: readonly Value[], index: number): string => args[index] as string;
const list = (args: readonly Value[], index: number): readonly string[] =>
  args[index] as readonly string[];

function invalid(message: string): Failure {
  return new Failure('invalid_argument', message);
}

function numeric(run: (a: number, b: number) => number | Failure, count: 1 | 2): FunctionSpec {
  const params: FormulaType[] = count === 1 ? ['number'] : ['number', 'number'];
  return spec('number', params, (args) => {
    const result = run(num(args, 0), num(args, 1));
    return typeof result === 'number' ? checkNumber(result) : result;
  });
}

function divide(run: (a: number, b: number) => number): (a: number, b: number) => number | Failure {
  return (a, b) =>
    b === 0 ? new Failure('division_by_zero', 'A number cannot be divided by zero.') : run(a, b);
}

function power(base: number, exponent: number): number | Failure {
  if (base === 0 && exponent < 0) {
    return new Failure('division_by_zero', 'Zero cannot have a negative power.');
  }
  const result = base ** exponent;
  return Number.isNaN(result)
    ? invalid('A negative number can only have a whole number as its power.')
    : result;
}

/** Skips empty numbers. The result is empty if there is no number at all. */
function aggregate(run: (numbers: readonly number[]) => number): FunctionSpec {
  const calculate: Run = (args) => {
    const numbers = args.filter((value) => typeof value === 'number');
    return numbers.length === 0 ? null : checkNumber(run(numbers));
  };
  return spec('number', ['number'], calculate, { repeats: true, takesEmpty: true });
}

const total = (numbers: readonly number[]): number => numbers.reduce((sum, value) => sum + value);

/** Rounds the decimal digits that a user sees, with a half away from zero. */
function round(value: number, digits: number): number | Failure {
  const places = tidy(digits);
  if (!Number.isInteger(places) || places < 0 || places > 15) {
    return invalid('The number of decimals must be a whole number from 0 to 15.');
  }
  const size = Math.abs(tidy(value));
  if (Number.isInteger(size)) return tidy(value);
  const move = (number: number, by: number): number => {
    const [digitsPart = '0', exponent = '0'] = String(number).split('e');
    return Number(`${digitsPart}e${Number(exponent) + by}`);
  };
  return Math.sign(value) * move(Math.round(move(size, places)), -places);
}

function limitedText(length: number, make: () => string): string | Failure {
  return length > FORMULA_LIMITS.steps * CHARACTERS_PER_STEP ? TOO_MANY_STEPS : make();
}

function replaceAll(source: string, search: string, replacement: string): string | Failure {
  if (search === '') return source;
  const parts = source.split(search);
  const length = source.length + (parts.length - 1) * (replacement.length - search.length);
  return limitedText(length, () => parts.join(replacement));
}

function joinItems(items: readonly string[], separator: string): string | Failure {
  const length = items.reduce((sum, item) => sum + item.length + separator.length, 0);
  return limitedText(length, () => items.join(separator));
}

function toNumber(value: Value | undefined): number | Failure | null {
  if (typeof value !== 'string') return value === null ? null : Number(value);
  const source = value.trim();
  if (source === '') return null;
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(source)
    ? checkNumber(Number(source))
    : invalid('This text is not a number.');
}

const concat = spec('text', ['text'], (args) => args.join(''), { repeats: true });

function datePart(run: (date: Date) => number): FunctionSpec {
  return spec('number', ['date'], (args) => run(new Date(num(args, 0))));
}

function shift(direction: 1 | -1): FunctionSpec {
  const run: Run = (args) => shiftDate(num(args, 0), direction * num(args, 1), text(args, 2));
  return spec('date', ['date', 'number', 'text'], run, { unit: true });
}

/** Functions by their name in lower case. `if` and `ifs` are not here, `checkFormula` handles them. */
export const FUNCTIONS: ReadonlyMap<string, FunctionSpec> = new Map([
  [
    'empty',
    spec(
      'checkbox',
      [FORMULA_TYPES],
      ([value]) => value === null || value === '' || (Array.isArray(value) && value.length === 0),
      { takesEmpty: true },
    ),
  ],
  [
    'length',
    spec(
      'number',
      [['text', 'text_list']],
      (args) => Array.from(args[0] as string | readonly string[]).length,
    ),
  ],
  ['lower', spec('text', ['text'], (args) => text(args, 0).toLowerCase())],
  ['upper', spec('text', ['text'], (args) => text(args, 0).toUpperCase())],
  ['trim', spec('text', ['text'], (args) => text(args, 0).trim())],
  [
    'contains',
    spec('checkbox', [['text', 'text_list'], 'text'], (args) => {
      const search = text(args, 1);
      return search !== '' && (args[0] as string | readonly string[]).includes(search);
    }),
  ],
  [
    'replace',
    spec('text', ['text', 'text', 'text'], (args) =>
      text(args, 1) === ''
        ? text(args, 0)
        : text(args, 0).replace(text(args, 1), () => text(args, 2)),
    ),
  ],
  [
    'replaceall',
    spec('text', ['text', 'text', 'text'], (args) =>
      replaceAll(text(args, 0), text(args, 1), text(args, 2)),
    ),
  ],
  [
    'substring',
    spec(
      'text',
      ['text', 'number', 'number'],
      (args) => {
        const from = Math.max(0, Math.floor(tidy(num(args, 1))));
        const to = args.length > 2 ? Math.max(0, Math.floor(tidy(num(args, 2)))) : undefined;
        return Array.from(text(args, 0)).slice(from, to).join('');
      },
      { optional: 1 },
    ),
  ],
  ['concat', concat],
  ['join', spec('text', ['text_list', 'text'], (args) => joinItems(list(args, 0), text(args, 1)))],
  [
    'format',
    spec(
      'text',
      [FORMULA_TYPES],
      ([value = null], { types }) =>
        Array.isArray(value) ? joinItems(value, ', ') : toText(value, types[0] ?? 'text'),
      { takesEmpty: true },
    ),
  ],
  ['tonumber', spec('number', [['text', 'number', 'checkbox']], ([value]) => toNumber(value))],
  ['abs', numeric((a) => Math.abs(a), 1)],
  [
    'round',
    spec(
      'number',
      ['number', 'number'],
      (args) => round(num(args, 0), args.length > 1 ? num(args, 1) : 0),
      { optional: 1 },
    ),
  ],
  ['floor', numeric((a) => Math.floor(tidy(a)), 1)],
  ['ceil', numeric((a) => Math.ceil(tidy(a)), 1)],
  [
    'sqrt',
    numeric((a) => (a < 0 ? invalid('A negative number has no square root.') : Math.sqrt(a)), 1),
  ],
  ['min', aggregate((numbers) => numbers.reduce((a, b) => Math.min(a, b)))],
  ['max', aggregate((numbers) => numbers.reduce((a, b) => Math.max(a, b)))],
  ['sum', aggregate(total)],
  ['mean', aggregate((numbers) => total(numbers) / numbers.length)],
  ['now', spec('date', [], (_args, { now }) => parseDate(now))],
  [
    'today',
    spec('date', [], (_args, { now }) => {
      const time = parseDate(now);
      return typeof time === 'number' ? startOfDay(time) : time;
    }),
  ],
  ['dateadd', shift(1)],
  ['datesubtract', shift(-1)],
  [
    'datebetween',
    spec(
      'number',
      ['date', 'date', 'text'],
      (args) => dateDifference(num(args, 0), num(args, 1), text(args, 2)),
      { unit: true },
    ),
  ],
  ['year', datePart((date) => date.getUTCFullYear())],
  ['month', datePart((date) => date.getUTCMonth() + 1)],
  ['date', datePart((date) => date.getUTCDate())],
  ['day', datePart((date) => date.getUTCDay() || 7)],
  [
    'formatdate',
    spec('text', ['date', 'text'], (args) =>
      limitedText(text(args, 1).length * 9, () => formatDate(num(args, 0), text(args, 1))),
    ),
  ],
]);

/** Operators with numbers on both sides. */
export const ARITHMETIC: ReadonlyMap<string, FunctionSpec> = new Map([
  ['negate', numeric((a) => -a, 1)],
  ['+', numeric((a, b) => a + b, 2)],
  ['-', numeric((a, b) => a - b, 2)],
  ['*', numeric((a, b) => a * b, 2)],
  [
    '/',
    numeric(
      divide((a, b) => a / b),
      2,
    ),
  ],
  [
    '%',
    numeric(
      divide((a, b) => a % b),
      2,
    ),
  ],
  ['^', numeric(power, 2)],
]);

export const TEXT_PLUS: FunctionSpec = concat;

export const NOT: FunctionSpec = spec('checkbox', ['checkbox'], ([value]) => value !== true);

const shown = (value: Value | undefined): Value =>
  typeof value === 'number' ? tidy(value) : (value ?? null);

/** Empty is equal only to empty. */
function equality(expected: boolean): FunctionSpec {
  const types = ['number', 'text', 'checkbox', 'date'] as const;
  const run: Run = ([left, right]) => (shown(left) === shown(right)) === expected;
  return spec('checkbox', [types, types], run, { takesEmpty: true });
}

/** Empty is never smaller or larger, so the result is false if one side is empty. */
function ordering(test: (order: number) => boolean): FunctionSpec {
  const types = ['number', 'text', 'date'] as const;
  const run: Run = (args) => {
    const left = shown(args[0]);
    const right = shown(args[1]);
    if (left === null || right === null || left === '' || right === '') return false;
    return test(left === right ? 0 : left < right ? -1 : 1);
  };
  return spec('checkbox', [types, types], run, { takesEmpty: true });
}

export const COMPARISONS: ReadonlyMap<string, FunctionSpec> = new Map([
  ['==', equality(true)],
  ['!=', equality(false)],
  ['<', ordering((order) => order < 0)],
  ['<=', ordering((order) => order <= 0)],
  ['>', ordering((order) => order > 0)],
  ['>=', ordering((order) => order >= 0)],
]);
