/**
 * Cases shared by `database-text-option-filters.test.ts` (in-memory store) and by
 * `test-integration/database-rows.integration.ts` (real rows), so both stores select the same rows.
 */
export type FilterCaseRow = {
  readonly key: string;
  /** Left out when the row does not have the filtered property. */
  readonly value?: unknown;
  /** The API rejects this value, so a test has to store it directly. */
  readonly raw?: true;
};
export type FilterCase = {
  readonly op: string;
  readonly value: string;
  /** Keys of the matching rows, in the order of `rows`. */
  readonly matches: readonly string[];
};
export type FilterCaseGroup = {
  readonly type: string;
  readonly rows: readonly FilterCaseRow[];
  readonly filters: readonly FilterCase[];
};

const endsWith = (value: string, ...matches: string[]): FilterCase => ({
  op: 'ends_with',
  value,
  matches,
});

const NO_TEXT: readonly FilterCaseRow[] = [
  { key: 'missing' },
  { key: 'null', value: null, raw: true },
  { key: 'number', value: 5, raw: true },
  { key: 'list', value: ['a.pdf'], raw: true },
];

function textGroup(type: 'title' | 'text'): FilterCaseGroup {
  return {
    type,
    rows: [
      { key: 'upper', value: 'Big REPORT.PDF' },
      { key: 'lower', value: 'notes.pdf' },
      { key: 'start', value: '.pdf notes' },
      { key: 'percent', value: '100%' },
      { key: 'underscore', value: 'a_b' },
      { key: 'letter', value: 'axb' },
      { key: 'backslash', value: 'C:\\dir\\' },
      { key: 'space', value: 'notes.pdf ' },
      { key: 'sigma', value: 'ΟΔΟΣ' },
      { key: 'dottedI', value: 'ALİ' },
      { key: 'emoji', value: 'done 🎉' },
      { key: 'empty', value: '', ...(type === 'title' ? { raw: true } : {}) },
      ...NO_TEXT,
    ],
    filters: [
      endsWith('.pdf', 'upper', 'lower'),
      endsWith('.PDF', 'upper', 'lower'),
      endsWith('big report.pdf', 'upper'),
      endsWith('a big report.pdf'),
      endsWith('.pdf ', 'space'),
      endsWith('%', 'percent'),
      endsWith('%b'),
      endsWith('_b', 'underscore'),
      endsWith('b', 'underscore', 'letter'),
      endsWith('\\', 'backslash'),
      endsWith('Σ', 'sigma'),
      endsWith('οσ', 'sigma'),
      endsWith('lİ', 'dottedI'),
      endsWith('li', 'dottedI'),
      endsWith('🎉', 'emoji'),
      endsWith('5'),
      endsWith('"]'),
      endsWith('null'),
    ],
  };
}

const OPTION_ROWS: readonly FilterCaseRow[] = [
  { key: 'both', value: ['blue', 'red'] },
  { key: 'upper', value: ['Red'] },
  { key: 'longer', value: ['dark red'] },
  { key: 'spaces', value: [' red '] },
  { key: 'pattern', value: ['100%_\\'] },
  { key: 'quote', value: ['a"b'] },
  { key: 'none', value: [] },
  { key: 'missing' },
  { key: 'null', value: null, raw: true },
  { key: 'text', value: 'red', raw: true },
  { key: 'number', value: 5, raw: true },
  { key: 'object', value: { red: 'red' }, raw: true },
  { key: 'mixed', value: ['red', 5], raw: true },
  { key: 'nullItem', value: ['red', null], raw: true },
  { key: 'nested', value: [['red']], raw: true },
  { key: 'partlyNested', value: ['red', ['red']], raw: true },
];

/** `not_contains` must match exactly the rows that `contains` does not. */
const option = (value: string, ...matches: string[]): FilterCase[] => [
  { op: 'contains', value, matches },
  {
    op: 'not_contains',
    value,
    matches: OPTION_ROWS.map((row) => row.key).filter((key) => !matches.includes(key)),
  },
];

export const FILTER_CASES: readonly FilterCaseGroup[] = [
  textGroup('title'),
  textGroup('text'),
  {
    type: 'url',
    rows: [
      { key: 'upper', value: 'https://a.example/x.PDF' },
      { key: 'lower', value: 'https://b.example/x.pdf' },
      { key: 'query', value: 'https://a.example/x.pdf?a_b=100%25' },
      ...NO_TEXT,
    ],
    filters: [endsWith('.pdf', 'upper', 'lower'), endsWith('%25', 'query'), endsWith('_pdf')],
  },
  {
    type: 'email',
    rows: [
      { key: 'upper', value: 'Ana@Mail.Example' },
      { key: 'lower', value: 'budi@mail.example' },
      { key: 'other', value: 'citra@mail.example.com' },
      ...NO_TEXT,
    ],
    filters: [endsWith('@MAIL.example', 'upper', 'lower'), endsWith('%.com'), endsWith('citra')],
  },
  {
    type: 'phone',
    rows: [
      { key: 'plain', value: '0811000022' },
      { key: 'spaced', value: '+62 811 (22)' },
      { key: 'other', value: '0822000011' },
      ...NO_TEXT,
    ],
    filters: [endsWith('22', 'plain'), endsWith('(22)', 'spaced'), endsWith('_1')],
  },
  {
    type: 'multi_select',
    rows: OPTION_ROWS,
    filters: [
      ...option('red', 'both'),
      ...option('blue', 'both'),
      ...option('Red', 'upper'),
      ...option('RED'),
      ...option('re'),
      ...option(' red ', 'spaces'),
      ...option('100%_\\', 'pattern'),
      ...option('%'),
      ...option('a"b', 'quote'),
      ...option('["Red"]'),
      ...option('5'),
      ...option(''),
      ...option('x'.repeat(2000)),
    ],
  },
];
