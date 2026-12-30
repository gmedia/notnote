import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import {
  FORMULA_ERROR_CODES,
  FORMULA_FUNCTION_NAMES,
  FormulaSyntaxError,
  checkFormula,
  evaluateFormula,
  parseFormula,
} from '../src/index';
import type { FormulaColumn, FormulaResult, FormulaRow } from '../src/index';

const COLUMNS: readonly FormulaColumn[] = [
  { id: 'n', name: 'Price', type: 'number' },
  { id: 'n0', name: 'No number', type: 'number' },
  { id: 't', name: 'Name', type: 'title' },
  { id: 't0', name: 'No text', type: 'text' },
  { id: 'c', name: 'Done', type: 'checkbox' },
  { id: 'c0', name: 'No check', type: 'checkbox' },
  { id: 'd', name: 'Due', type: 'date' },
  { id: 'd0', name: 'No date', type: 'date' },
  { id: 'made', name: 'Created', type: 'created_time' },
  { id: 'l', name: 'Tags', type: 'multi_select' },
  { id: 'l0', name: 'No tags', type: 'multi_select' },
  { id: 'r', name: 'Tasks', type: 'relation' },
  { id: 'x1', name: 'Twice', type: 'text' },
  { id: 'x2', name: 'Twice', type: 'number' },
];
const ROW: FormulaRow = {
  n: 12.5,
  t: 'Red apple',
  c: true,
  d: '2026-01-31',
  made: '2026-03-01T23:30:15.250Z',
  l: ['Home', 'Work'],
};
const CONTEXT = { now: '2026-12-29T15:45:30.123Z' };

function evaluate(source: string, row: FormulaRow = ROW, now = CONTEXT.now): FormulaResult {
  const checked = checkFormula(parseFormula(source), COLUMNS);
  if (!checked.ok) throw new Error(`${source}: ${checked.errors[0]?.message ?? ''}`);
  return evaluateFormula(checked, row, { now });
}

function show(source: string): string {
  const result = evaluate(source);
  return result.ok ? `${result.type}:${result.text}` : `error:${result.error.code}`;
}

function issues(source: string): string[] {
  const checked = checkFormula(parseFormula(source), COLUMNS);
  return checked.ok ? [] : checked.errors.map((issue) => `${issue.position} ${issue.message}`);
}

function syntaxError(source: string): FormulaSyntaxError {
  try {
    parseFormula(source);
  } catch (error) {
    if (error instanceof FormulaSyntaxError && error instanceof NotNoteError) return error;
    throw error;
  }
  throw new Error(`No error for ${source.slice(0, 80)}`);
}

const N0 = 'prop("No number")';
const T0 = 'prop("No text")';
const D0 = 'prop("No date")';
const L0 = 'prop("No tags")';
const DUE = 'prop("Due")';
const CREATED = 'prop("Created")';
const TAGS = 'prop("Tags")';

const OPERATOR_CASES: readonly (readonly [string, string])[] = [
  ['1 + 2', 'number:3'],
  ['"a" + "b"', 'text:ab'],
  [`"a" + ${T0}`, 'text:a'],
  ['5 - 7', 'number:-2'],
  ['-prop("Price")', 'number:-12.5'],
  ['-0', 'number:0'],
  ['3 * 4', 'number:12'],
  ['7 / 2', 'number:3.5'],
  ['-7 % 3', 'number:-1'],
  ['2 ^ 10', 'number:1024'],
  ['2 ^ -1', 'number:0.5'],
  ...['+', '-', '*', '/', '%', '^'].flatMap((operator) => [
    [`${N0} ${operator} 2`, 'number:'] as const,
    [`0 ${operator} ${N0}`, 'number:'] as const,
  ]),
  [`-${N0}`, 'number:'],
  [`${N0} / 0`, 'number:'],
  ['1 / 0', 'error:division_by_zero'],
  ['1 % 0', 'error:division_by_zero'],
  ['0 ^ -1', 'error:division_by_zero'],
  ['(-8) ^ 0.5', 'error:invalid_argument'],
  ['1e308 * 10', 'error:number_out_of_range'],
  ['-1e308 - 1e308', 'error:number_out_of_range'],
  ['1 == 1', 'checkbox:true'],
  ['"a" == "A"', 'checkbox:false'],
  ['true != false', 'checkbox:true'],
  [`${DUE} == ${DUE}`, 'checkbox:true'],
  [`${N0} == 0`, 'checkbox:false'],
  [`${N0} == ${N0}`, 'checkbox:true'],
  [`${T0} == ""`, 'checkbox:true'],
  [`${D0} != ${DUE}`, 'checkbox:true'],
  ['1 < 2', 'checkbox:true'],
  ['2 <= 2', 'checkbox:true'],
  ['"b" > "a"', 'checkbox:true'],
  ['1 >= 2', 'checkbox:false'],
  [`${CREATED} > ${DUE}`, 'checkbox:true'],
  ...['<', '<=', '>', '>='].flatMap((operator) => [
    [`${N0} ${operator} ${N0}`, 'checkbox:false'] as const,
    [`"a" ${operator} ${T0}`, 'checkbox:false'] as const,
    [`${D0} ${operator} ${DUE}`, 'checkbox:false'] as const,
  ]),
  ['true and prop("Done")', 'checkbox:true'],
  ['true and prop("No check")', 'checkbox:false'],
  ['false and 1 / 0 == 1', 'checkbox:false'],
  ['true and 1 / 0 == 1', 'error:division_by_zero'],
  ['false or true', 'checkbox:true'],
  ['prop("No check") or false', 'checkbox:false'],
  ['true or 1 / 0 == 1', 'checkbox:true'],
  ['not prop("No check")', 'checkbox:true'],
  ['prop("Done") ? "yes" : "no"', 'text:yes'],
  [`prop("No check") ? 1 : ${N0}`, 'number:'],
];

const FUNCTION_CASES: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  if: [
    ['if(prop("Price") > 10, "high", "low")', 'text:high'],
    ['if(false, 1 / 0, 2)', 'number:2'],
    ['if(1 / 0 == 1, 1, 2)', 'error:division_by_zero'],
  ],
  ifs: [
    ['ifs(false, 1, true, 2, 3)', 'number:2'],
    ['ifs(false, 1 / 0, false, 2, 3)', 'number:3'],
    [`ifs(true, ${TAGS}, ${L0})`, 'text_list:Home, Work'],
  ],
  empty: [
    ...[N0, T0, D0, L0].map((value) => [`empty(${value})`, 'checkbox:true'] as const),
    ...['0', 'false', '" "', DUE, TAGS].map((v) => [`empty(${v})`, 'checkbox:false'] as const),
  ],
  length: [
    ['prop("Name").length()', 'number:9'],
    ['length("a😀")', 'number:2'],
    [`length(${TAGS})`, 'number:2'],
    [`length(${T0}) + length(${L0})`, 'number:0'],
  ],
  lower: [
    ['lower("ABC")', 'text:abc'],
    [`lower(${T0})`, 'text:'],
  ],
  upper: [
    ['upper("abc")', 'text:ABC'],
    [`upper(${T0})`, 'text:'],
  ],
  trim: [
    ['trim("  a b ")', 'text:a b'],
    [`trim(${T0})`, 'text:'],
  ],
  contains: [
    ['contains("abc", "bc")', 'checkbox:true'],
    ['contains("abc", "B")', 'checkbox:false'],
    [`contains(${TAGS}, "Home")`, 'checkbox:true'],
    [`contains(${TAGS}, "Hom")`, 'checkbox:false'],
    [`contains("abc", ${T0})`, 'checkbox:false'],
    [`contains(${T0}, "a")`, 'checkbox:false'],
  ],
  replace: [
    ['replace("a.a.", ".", "$&")', 'text:a$&a.'],
    [`replace("abc", ${T0}, "x")`, 'text:abc'],
    [`replace("abc", "b", ${T0})`, 'text:ac'],
  ],
  replaceAll: [
    ['replaceAll("a.a.", ".", "$&")', 'text:a$&a$&'],
    [`replaceAll("abc", ${T0}, "x")`, 'text:abc'],
  ],
  substring: [
    ['substring("abcdef", 1, 3)', 'text:bc'],
    ['substring("a😀bc", 2)', 'text:bc'],
    ['substring("abc", -5, 99)', 'text:abc'],
    ['substring("abc", 2, 1)', 'text:'],
    [`substring("abc", ${N0})`, 'text:'],
  ],
  concat: [
    ['concat("a", "b", "c")', 'text:abc'],
    [`concat("a", ${T0})`, 'text:a'],
  ],
  join: [
    [`join(${TAGS}, " / ")`, 'text:Home / Work'],
    [`${L0}.join(", ")`, 'text:'],
  ],
  format: [
    ['format(1.50)', 'text:1.5'],
    ['format(true)', 'text:true'],
    [`format(${DUE})`, 'text:2026-01-31'],
    [`format(${CREATED})`, 'text:2026-03-01 23:30'],
    [`format(${TAGS})`, 'text:Home, Work'],
    [`format(${N0}) + format(${D0}) + format(${L0})`, 'text:'],
  ],
  toNumber: [
    ['toNumber(" -1.5e2 ")', 'number:-150'],
    ['toNumber(true)', 'number:1'],
    ['toNumber(2)', 'number:2'],
    [`toNumber(${T0})`, 'number:'],
    [`toNumber(${N0})`, 'number:'],
    ['toNumber("12 kg")', 'error:invalid_argument'],
    ['toNumber("Infinity")', 'error:invalid_argument'],
    ['toNumber("1e999")', 'error:number_out_of_range'],
  ],
  abs: [
    ['abs(-3)', 'number:3'],
    [`abs(${N0})`, 'number:'],
  ],
  round: [
    ['round(2.5)', 'number:3'],
    ['round(-2.5)', 'number:-3'],
    ['round(-0.4)', 'number:0'],
    ['round(1.005, 2)', 'number:1.01'],
    ['round(0.0000001234, 8)', 'number:1.2e-7'],
    ['round(123456.789, 15)', 'number:123456.789'],
    ['round(1e300, 15)', 'number:1e+300'],
    ['round(-1e300)', 'number:-1e+300'],
    ['round(99999999999999.5)', 'number:100000000000000'],
    ['round(99999999999999.4, 15)', 'number:99999999999999.4'],
    ['round(999999999999999.5, 1)', 'number:1000000000000000'],
    ['round(-5e-324, 15)', 'number:0'],
    [`round(${N0}, 1)`, 'number:'],
    [`round(1.5, ${N0})`, 'number:'],
    ['round(1.5, 16)', 'error:invalid_argument'],
    ['round(1.5, 0.5)', 'error:invalid_argument'],
  ],
  floor: [
    ['floor(-1.5)', 'number:-2'],
    ['floor((0.1 + 0.7) * 10)', 'number:8'],
    [`floor(${N0})`, 'number:'],
  ],
  ceil: [
    ['ceil(1.2)', 'number:2'],
    [`ceil(${N0})`, 'number:'],
  ],
  sqrt: [
    ['sqrt(9)', 'number:3'],
    [`sqrt(${N0})`, 'number:'],
    ['sqrt(-1)', 'error:invalid_argument'],
  ],
  min: [
    [`min(3, ${N0}, 2)`, 'number:2'],
    [`min(${N0})`, 'number:'],
  ],
  max: [
    [`max(3, ${N0}, 2)`, 'number:3'],
    [`max(${N0})`, 'number:'],
  ],
  sum: [
    [`sum(3, ${N0}, 2)`, 'number:5'],
    [`sum(${N0}, ${N0})`, 'number:'],
    ['sum(1e308, 1e308)', 'error:number_out_of_range'],
  ],
  mean: [
    [`mean(3, ${N0}, 2)`, 'number:2.5'],
    [`mean(${N0})`, 'number:'],
  ],
  now: [['now()', 'date:2026-12-29 15:45']],
  today: [['today()', 'date:2026-12-29']],
  dateAdd: [
    [`dateAdd(${DUE}, 1, "month")`, 'date:2026-02-28'],
    [`dateAdd(${DUE}, 1, "quarters")`, 'date:2026-04-30'],
    [`dateAdd(${DUE}, 2, "Years")`, 'date:2028-01-31'],
    [`dateAdd(${DUE}, 1, "weeks")`, 'date:2026-02-07'],
    [`dateAdd(${DUE}, 90, "minutes")`, 'date:2026-01-31 01:30'],
    [`dateAdd(${D0}, 1, "days")`, 'date:'],
    [`dateAdd(${DUE}, ${N0}, "days")`, 'date:'],
    [`dateAdd(${DUE}, 0.5, "days")`, 'error:invalid_argument'],
    [`dateAdd(${DUE}, 1, ${T0})`, 'error:invalid_argument'],
    [`dateAdd(${DUE}, 9000, "years")`, 'error:invalid_date'],
    [`dateAdd(${DUE}, 1e300, "months")`, 'error:invalid_date'],
  ],
  dateSubtract: [
    [`dateSubtract(${DUE}, 2, "months")`, 'date:2025-11-30'],
    [`dateSubtract(${DUE}, 25, "hours")`, 'date:2026-01-29 23:00'],
    [`dateSubtract(${D0}, 1, "days")`, 'date:'],
  ],
  dateBetween: [
    [`dateBetween(${CREATED}, ${DUE}, "days")`, 'number:29'],
    [`dateBetween(${DUE}, ${CREATED}, "days")`, 'number:-29'],
    [`dateBetween(${CREATED}, ${DUE}, "months")`, 'number:1'],
    [`dateBetween(${DUE}, ${CREATED}, "months")`, 'number:-1'],
    [`dateBetween(dateAdd(${DUE}, 27, "months"), ${DUE}, "years")`, 'number:2'],
    [`dateBetween(${D0}, ${DUE}, "days")`, 'number:'],
    [`dateBetween(${DUE}, ${DUE}, prop("Name"))`, 'error:invalid_argument'],
  ],
  year: [
    [`year(${DUE})`, 'number:2026'],
    [`year(${D0})`, 'number:'],
  ],
  month: [
    [`month(${DUE})`, 'number:1'],
    [`month(${D0})`, 'number:'],
  ],
  date: [
    [`date(${DUE})`, 'number:31'],
    [`date(${D0})`, 'number:'],
  ],
  day: [
    [`day(${DUE})`, 'number:6'],
    [`day(${CREATED})`, 'number:7'],
    [`day(${D0})`, 'number:'],
  ],
  formatDate: [
    [`formatDate(${CREATED}, "YYYY MMMM MMM MM M DD D")`, 'text:2026 March Mar 03 3 01 1'],
    [`formatDate(${CREATED}, "dddd, ddd HH:mm:ss")`, 'text:Sunday, Sun 23:30:15'],
    [`formatDate(${D0}, "YYYY")`, 'text:'],
    [`formatDate(${DUE}, ${T0})`, 'text:'],
  ],
};

describe('formula operators and functions', () => {
  it.each(OPERATOR_CASES)('%s gives %s', (source, expected) => {
    expect(show(source)).toBe(expected);
  });

  it.each(Object.values(FUNCTION_CASES).flat())('%s gives %s', (source, expected) => {
    expect(show(source)).toBe(expected);
  });

  it('has cases for every function and matches names without case', () => {
    const names = Object.keys(FUNCTION_CASES).map((name) => name.toLowerCase());
    expect(names.sort()).toEqual([...FORMULA_FUNCTION_NAMES]);
    expect(show('NOT TRUE OR REPLACEALL("aa", "a", "b") == Prop("Name").LOWER()')).toBe(
      'checkbox:false',
    );
  });
});

describe('formula syntax', () => {
  it.each([
    ['-2.abs()', '-(2.abs())', '(-2).abs()'],
    ['2 ^ 3 ^ 2', '2 ^ (3 ^ 2)', '(2 ^ 3) ^ 2'],
    ['-2 ^ 2', '-(2 ^ 2)', '(-2) ^ 2'],
    ['-5 % 3', '(-5) % 3', undefined],
    ['8 / 4 / 2', '(8 / 4) / 2', '8 / (4 / 2)'],
    ['2 * 3 % 4', '(2 * 3) % 4', '2 * (3 % 4)'],
    ['5 - 2 - 1', '(5 - 2) - 1', '5 - (2 - 1)'],
    ['2 + 3 * 4', '2 + (3 * 4)', '(2 + 3) * 4'],
    ['1 + 1 > 1', '(1 + 1) > 1', undefined],
    ['false == 2 < 1', 'false == (2 < 1)', undefined],
    ['1 != 2 == false', '(1 != 2) == false', undefined],
    ['not 1 == 2', 'not (1 == 2)', undefined],
    ['not false and false', '(not false) and false', 'not (false and false)'],
    ['true or false and false', 'true or (false and false)', '(true or false) and false'],
    ['true or false ? 1 : 2', '(true or false) ? 1 : 2', undefined],
    ['true ? 1 : false ? 2 : 3', 'true ? 1 : (false ? 2 : 3)', undefined],
    ['true == not false', 'true == (not false)', undefined],
  ])('reads %s as %s', (source, same, different) => {
    expect(show(source)).toBe(show(same));
    if (different !== undefined) expect(show(source)).not.toBe(show(different));
  });

  it.each(['or', 'and', 'not', 'true', 'prop', '+', '-', '?', '(', '.'])(
    'reads "%s" in quotes as text',
    (word) => {
      expect(show(`"${word}" + "${word}"`)).toBe(`text:${word}${word}`);
    },
  );

  it('reads escapes, short numbers and spaces', () => {
    expect(show('"a\\"b\\\\c\\n\\td"')).toBe('text:a"b\\c\n\td');
    expect(show('"a\nb"')).toBe('text:a\nb');
    expect(show(' .5+1e1\n+ 2.25 ')).toBe('number:12.75');
  });

  it.each([
    ['', 0, 'not complete'],
    ['1 +', 3, 'not complete'],
    ['1 2', 2, '"2" is not expected'],
    ['(1', 2, 'A ")" is missing'],
    ['true ? 1', 8, 'A ":" is missing'],
    ['abs(1', 5, 'to close "abs"'],
    ['"abc', 0, 'no closing quote'],
    ['"a\\q"', 2, 'After "\\"'],
    ['Price', 0, 'Write prop("Price")'],
    ['prop(Price)', 5, 'in double quotes'],
    ['"a".length', 10, 'A "(" is missing after "length"'],
    ['1 = 1', 2, 'Use "=="'],
    ['1 + 😀', 4, '"😀" is not allowed'],
    ['1e999', 0, 'too large'],
  ])('reports %j at %i', (source, position, message) => {
    const error = syntaxError(source);
    expect(error).toMatchObject({ code: 'formula_syntax', position });
    expect(error.message).toContain(message);
  });
});

describe('formula types', () => {
  it.each([
    ['1 + "a"', '2 "+" cannot be used with number and text. Use format() to make text of a value.'],
    ['true + 1', '0 "+" needs number here, not checkbox.'],
    ['1 == "1"', '2 "==" cannot be used with number and text. Both sides must have the same type.'],
    [`${TAGS} == 1`, '0 "==" needs number or text or checkbox or date here, not list of text.'],
    ['true < 1', '0 "<" needs number or text or date here, not checkbox.'],
    ['1 and true', '0 "and" needs checkbox here, not number.'],
    ['not 1', '4 "not" needs checkbox here, not number.'],
    ['-"a"', '1 "-" needs number here, not text.'],
    ['1 ? 2 : 3', '0 "if" needs checkbox here, not number.'],
    ['if(true, 1, "a")', '12 All results must have the same type, not number and text.'],
    ['if(true, 1)', '0 "if" needs a condition and two results.'],
    [
      'ifs(true, 1)',
      '0 "ifs" needs pairs of a condition and a result, and one more result at the end.',
    ],
    ['foo(1)', '0 There is no function "foo".'],
    ['toString()', '0 There is no function "toString".'],
    ['abs()', '0 "abs" needs 1 value, not 0.'],
    ['round(1, 2, 3)', '0 "round" needs 1 or 2 values, not 3.'],
    ['sum()', '0 "sum" needs at least 1 value, not 0.'],
    ['"a".abs()', '0 "abs" needs number here, not text.'],
    ['prop("price")', '0 There is no column "price".'],
    ['prop("Twice")', '0 More than one column has the name "Twice". Rename one of them.'],
    ['prop("Tasks")', '0 A formula cannot use the column "Tasks" because of its type.'],
  ])('refuses %s', (source, issue) => {
    expect(issues(source)).toEqual([issue]);
  });

  it('refuses an unknown unit and reports several errors in the order of the source', () => {
    expect(issues('dateAdd(now(), 1, "fortnights")')[0]).toContain('18 The unit must be "years"');
    expect(issues('abs("a") + upper(1) + foo()').map((issue) => issue.split(' ')[0])).toEqual([
      '4',
      '17',
      '22',
    ]);
  });

  it('checks a part again when the error inside it is fixed', () => {
    expect(issues('abs(foo(), 1)')).toEqual([
      '0 "abs" needs 1 value, not 2.',
      '4 There is no function "foo".',
    ]);
    expect(issues('upper(abs("a"))')).toEqual(['10 "abs" needs number here, not text.']);
    expect(issues('upper(abs(1))')).toEqual(['6 "upper" needs text here, not number.']);
  });
});

describe('formula values', () => {
  it('rounds the noise of fractions only where it can be seen', () => {
    expect(evaluate('0.1 + 0.2')).toEqual({ ok: true, type: 'number', value: 0.3, text: '0.3' });
    expect(show('format(0.1 + 0.2)')).toBe('text:0.3');
    expect(show('0.1 + 0.2 == 0.3')).toBe('checkbox:true');
    expect(show('0.1 + 0.2 > 0.3')).toBe('checkbox:false');
    expect(show('1 / 3 * 3')).toBe('number:1');
    expect(show('9007199254740991')).toBe('number:9007199254740991');
  });

  it('returns dates as timestamps and empty values as null', () => {
    expect(evaluate('now()')).toMatchObject({ value: CONTEXT.now });
    expect(evaluate(DUE)).toMatchObject({ value: '2026-01-31T00:00:00.000Z' });
    expect(evaluate(D0)).toEqual({ ok: true, type: 'date', value: null, text: '' });
    expect(evaluate(L0)).toMatchObject({ value: [] });
  });

  it('uses only the clock of the context', () => {
    const source = 'dateBetween(now(), today(), "minutes")';
    expect(evaluate(source, ROW, '2026-05-01T01:00:00+02:00')).toMatchObject({ value: 1380 });
    expect(evaluate(source)).toEqual(evaluate(source));
    expect(evaluate('now()', ROW, 'soon')).toMatchObject({ error: { code: 'invalid_date' } });
  });

  it.each([
    [{ n: '12' }, 'prop("Price")', 'invalid_value'],
    [{ n: Number.NaN }, 'prop("Price")', 'number_out_of_range'],
    [{ t: 5 }, 'prop("Name")', 'invalid_value'],
    [{ l: ['a', 1] }, TAGS, 'invalid_value'],
    [{ d: '2026-02-30' }, DUE, 'invalid_date'],
    [{ d: '2026-01-01T24:00Z' }, DUE, 'invalid_date'],
    [{ d: 'tomorrow' }, DUE, 'invalid_date'],
  ])('gives an error value for the stored row %j', (row, source, code) => {
    expect(evaluate(`empty(${source})`, row)).toMatchObject({ error: { code, position: 6 } });
  });
});

describe('formula limits', () => {
  it('limits the length of the source', () => {
    expect(show(`1${' '.repeat(9_999)}`)).toBe('number:1');
    expect(syntaxError(' '.repeat(10_001)).code).toBe('formula_too_long');
  });

  it.each([
    ['(', '1', ')'],
    ['abs(', '1', ')'],
    ['-', '1', ''],
    ['not ', 'true', ''],
    ['1 ^ ', '1', ''],
    ['true ? 1 : ', '1', ''],
    ['true or true and 1 == 1 + 1 * 1 ^ (', '1', ')'],
  ])('allows 100 levels of %j and not more', (open, middle, close) => {
    const levels = open.includes('^ (') ? 50 : 100;
    const nest = (count: number): string => open.repeat(count) + middle + close.repeat(count);
    expect(() => parseFormula(nest(levels))).not.toThrow();
    expect(syntaxError(nest(levels + 1)).code).toBe('formula_too_deep');
    expect(syntaxError(nest(Math.floor(10_000 / (open + close).length) - 1)).code).toBe(
      'formula_too_deep',
    );
  });

  it('does not overflow the stack with long chains', () => {
    expect(show(`1${'+1'.repeat(4_999)}`)).toBe('number:5000');
    expect(show(`"a"${'.trim()'.repeat(1_400)}`)).toBe('text:a');
    expect(show(`sum(1${',1'.repeat(4_000)})`)).toBe('number:4001');
  });

  it('stops after 100,000 steps', () => {
    const growing = `"aaaaaaaaaa"${'.replaceAll("a", "aaaaaaaaaa")'.repeat(12)}`;
    expect(show(growing)).toBe('error:too_many_steps');
    const row = { t: 'a'.repeat(20_000) };
    expect(evaluate('length(prop("Name"))', row)).toMatchObject({ value: 20_000 });
    const copies = `concat(prop("Name")${',prop("Name")'.repeat(60)})`;
    expect(evaluate(copies, row)).toMatchObject({ error: { code: 'too_many_steps' } });
  });

  it('has a case for each error code', () => {
    const cases = [...OPERATOR_CASES, ...Object.values(FUNCTION_CASES).flat()].map((c) => c[1]);
    const covered = new Set([...cases, 'error:invalid_value', 'error:too_many_steps']);
    for (const code of FORMULA_ERROR_CODES) expect(covered).toContain(`error:${code}`);
  });
});

describe('formula robustness', () => {
  let seed = 416;
  const random = (limit: number): number => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((seed / 2 ** 32) * limit);
  };
  const pick = (values: readonly string[]): string => values[random(values.length)] ?? '';
  const LEAVES = ['0', '1.5', '-3', '1e308', '"a"', '""', '"days"', 'true', 'now()'].concat(
    COLUMNS.map((column) => `prop("${column.name}")`),
  );
  const OPERATORS = '+ - * / % ^ == != < <= > >= and or'.split(' ');
  const PIECES = [...LEAVES, ...OPERATORS, ...FORMULA_FUNCTION_NAMES, ...'()(),.?:"\\='];

  function build(depth: number): string {
    if (depth === 0 || random(5) === 0) return pick(LEAVES);
    const inner = (): string => build(depth - 1);
    const kind = random(4);
    if (kind === 0) return `(${inner()} ${pick(OPERATORS)} ${inner()})`;
    if (kind === 1) return `(${inner()} ? ${inner()} : ${inner()})`;
    const args = Array.from({ length: random(4) }, inner);
    return `${pick(FORMULA_FUNCTION_NAMES)}(${args.join(', ')})`;
  }

  it('never throws or hangs for 2,000 random sources', () => {
    const counts = { syntax: 0, types: 0, computed: 0 };
    for (let index = 0; index < 2_000; index += 1) {
      const source =
        index % 2 === 0
          ? build(1 + random(3))
          : Array.from({ length: random(30) }, () => pick(PIECES)).join(pick(['', ' ']));
      try {
        const checked = checkFormula(parseFormula(source), COLUMNS);
        if (!checked.ok) {
          counts.types += 1;
          expect(checked.errors.length, source).toBeGreaterThan(0);
          continue;
        }
        counts.computed += 1;
        for (const row of [ROW, {}]) {
          const result = evaluateFormula(checked, row, CONTEXT);
          if (!result.ok) {
            expect(result.error.code, source).not.toBe('invalid_value');
            continue;
          }
          expect(result.type).toBe(checked.type);
          expect(result.text, source).not.toMatch(/NaN|Infinity|undefined|null/);
          const kind = Array.isArray(result.value) ? 'text_list' : typeof result.value;
          const kinds = { number: 'number', text: 'string', checkbox: 'boolean', date: 'string' };
          if (result.value !== null) {
            expect(kind, source).toBe({ ...kinds, text_list: 'text_list' }[result.type]);
          }
        }
      } catch (error) {
        if (!(error instanceof NotNoteError)) throw error;
        counts.syntax += 1;
      }
    }
    expect(Math.min(...Object.values(counts))).toBeGreaterThan(100);
  }, 60_000);

  it('computes 1,000 rows with 50 nodes in less than 1 second of CPU time', () => {
    const source = `prop("Price")${' * 2 + prop("Price")'.repeat(12)} + 0`;
    const ast = parseFormula(source);
    expect(ast.nodes.length).toBeGreaterThanOrEqual(50);
    const checked = checkFormula(ast, COLUMNS);
    if (!checked.ok) throw new Error('The formula must pass');
    const start = process.cpuUsage();
    let total = 0;
    for (let index = 0; index < 1_000; index += 1) {
      const result = evaluateFormula(checked, { n: index / 1_000 }, CONTEXT);
      if (result.ok && typeof result.value === 'number') total += result.value;
    }
    const { user, system } = process.cpuUsage(start);
    expect(total).toBeGreaterThan(0);
    expect((user + system) / 1_000).toBeLessThan(1_000);
  });
});
