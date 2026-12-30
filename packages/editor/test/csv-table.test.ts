import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import { CSV_COLUMN_TYPES, parseCsv, planCsvTable } from '../src/index';
import type { CsvColumnType, CsvProblem, CsvSeparator, CsvTablePlan, CsvValue } from '../src/index';

const MAX_CPU_MS = 3_000;
const TIMEOUT_MS = 60_000;
const MEGABYTE = 1_000_000;

const cellsOf = (text: string, separator?: CsvSeparator): (readonly string[])[] =>
  parseCsv(text, separator === undefined ? {} : { separator }).map(({ cells }) => cells);

/** A table with a title and one more column, whose values are always in quotes. */
function planColumn(values: readonly string[], type?: CsvColumnType): CsvTablePlan {
  const lines = values.map((value, index) => `row ${index},"${value.replaceAll('"', '""')}"\n`);
  const types = new Map(type === undefined ? [] : [['Value', type]]);
  return planCsvTable(parseCsv(`Name,Value\n${lines.join('')}`), { types });
}

const typeOf = (plan: CsvTablePlan): CsvColumnType | undefined => plan.columns[1]?.type;
const valuesOf = (plan: CsvTablePlan): (CsvValue | undefined)[] =>
  plan.rows.map(({ values }) => values['Value']);

/** What `planColumn` must list for values of which the undefined ones did not fit. */
const problemsOf = (
  texts: readonly string[],
  values: readonly (CsvValue | undefined)[],
): CsvProblem[] =>
  texts.flatMap((value, index): CsvProblem[] => {
    const place = { line: index + 2, column: 'Value', value };
    if (value !== '' && values[index] === undefined) return [{ kind: 'left_out', ...place }];
    return /^'[=+\-@]/.test(value) ? [{ kind: 'apostrophe_removed', ...place }] : [];
  });

function errorOf(run: () => unknown): NotNoteError {
  try {
    run();
  } catch (error) {
    if (error instanceof NotNoteError) return error;
    throw error;
  }
  throw new Error('Nothing was thrown');
}

function cpuMs(run: () => void): number {
  const start = process.cpuUsage();
  run();
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1_000;
}

describe('parseCsv', () => {
  it.each<[string, string, string[][]]>([
    ['nothing', '', []],
    ['only a byte order mark', '\uFEFF', []],
    ['a byte order mark before a quote', '\uFEFF"a",b', [['a', 'b']]],
    [
      'LF',
      'a,b\nc,d\n',
      [
        ['a', 'b'],
        ['c', 'd'],
      ],
    ],
    [
      'CRLF',
      'a,b\r\nc,d\r\n',
      [
        ['a', 'b'],
        ['c', 'd'],
      ],
    ],
    [
      'CR',
      'a,b\rc,d\r',
      [
        ['a', 'b'],
        ['c', 'd'],
      ],
    ],
    [
      'no line end at the end',
      'a,b\nc,',
      [
        ['a', 'b'],
        ['c', ''],
      ],
    ],
    ['empty lines', 'a\n\nb\n\n', [['a'], [''], ['b'], ['']]],
    ['separators in quotes', '"a,b","c;d"', [['a,b', 'c;d']]],
    ['quotes in quotes', '"say ""hi""","""",""', [['say "hi"', '"', '']]],
    ['line breaks in quotes', '"a\nb\r\nc\rd",e', [['a\nb\r\nc\rd', 'e']]],
    ['a quote inside a value', '5" pipe,a"b"', [['5" pipe', 'a"b"']]],
    ['text after the closing quote', '"a"b,"c" ', [['ab', 'c ']]],
    ['spaces', ' a , b ', [[' a ', ' b ']]],
  ])('reads %s', (_label, text, cells) => {
    expect(cellsOf(text)).toEqual(cells);
  });

  it.each<[string, string, string[]]>([
    ['comma', 'a,b\n1,2', ['a', 'b']],
    ['semicolon', 'a;b\n1;2', ['a', 'b']],
    ['tab', 'a\tb\n1\t2', ['a', 'b']],
    ['semicolon with decimal commas', 'a;b\n1,5;2,5\n3,5;4,5', ['a', 'b']],
    [
      'semicolon with a comma in the names',
      'Last, first;Age\nAni;5\nBudi;6',
      ['Last, first', 'Age'],
    ],
    ['comma with semicolons in texts', 'a,b\nx,y;z\nv;w,u', ['a', 'b']],
    ['comma with other separators in quotes', 'a,"b;c;d"\n1,"2;3;4"', ['a', 'b;c;d']],
    ['comma with lines of different length', 'a,b,c\n1,2\n3', ['a', 'b', 'c']],
    ['none', 'a\nb;c', ['a']],
  ])('finds the separator: %s', (_label, text, header) => {
    expect(cellsOf(text)[0]).toEqual(header);
  });

  it('uses the separator that is given', () => {
    expect(cellsOf('a,b;c', ';')).toEqual([['a,b', 'c']]);
    expect(cellsOf('a,b;c', '\t')).toEqual([['a,b;c']]);
  });

  it('counts the lines in quotes', () => {
    const rows = parseCsv('a,b\r\n"1\r\n2\n3\r4",x\r\nc,d');
    expect(rows.map(({ line }) => line)).toEqual([1, 2, 6]);
  });

  it.each([
    ['"a', 1],
    ['a,b\nc,"d\ne\nf', 2],
    ['a\n"b\r\nc","d', 3],
    ['a\n"b""', 2],
  ])('names the line of the quote that never ends: %j', (text, line) => {
    const error = errorOf(() => parseCsv(text));
    expect(error.code).toBe('csv_open_quote');
    expect(error.message).toBe(`The quote that starts in line ${line} never ends`);
  });

  it.each([
    ['30 columns', ','.repeat(29), undefined],
    ['31 columns', `a\n${','.repeat(30)}`, 'csv_too_many_columns'],
    ['50,000 lines', 'a\n'.repeat(50_000), undefined],
    ['50,001 lines', 'a\n'.repeat(50_001), 'csv_too_many_lines'],
    ['10 MB', 'x'.repeat(10 * MEGABYTE), undefined],
    ['more than 10 MB', 'x'.repeat(10 * MEGABYTE + 1), 'csv_too_large'],
    ['more than 10 MB of bytes', 'é'.repeat(5 * MEGABYTE + 1), 'csv_too_large'],
    ['10 MB of the widest characters', '€'.repeat(3_333_333), undefined],
    ['more than 10 MB of the widest characters', '€'.repeat(3_333_334), 'csv_too_large'],
  ])('limits the size: %s', (_label, text, code) => {
    if (code === undefined) expect(parseCsv(text).length).toBeGreaterThan(0);
    else expect(errorOf(() => parseCsv(text)).code).toBe(code);
  });
});

describe('planCsvTable', () => {
  it.each<[string, string[], string[]]>([
    ['unique names', ['a', 'A', ' b '], ['a', 'A', ' b ']],
    ['empty names', ['a', '', ' '], ['a', 'Column 2', 'Column 3']],
    ['an empty name whose number is taken', ['Column 2', ''], ['Column 2', 'Column 3']],
    ['repeated names', ['a', 'a', 'a'], ['a', 'a 2', 'a 3']],
    ['a repeated name whose number is taken', ['a', 'a', 'a 2'], ['a', 'a 3', 'a 2']],
    ['the apostrophe of the export', ["'=a", "'b"], ['=a', "'b"]],
    ['characters that the API rejects', ['a\0', 'b\ud800'], ['a\uFFFD', 'b\uFFFD']],
    ['long names', ['x'.repeat(101)], ['x'.repeat(100)]],
    ['an emoji at the limit', [`${'x'.repeat(98)}👍🏽`], ['x'.repeat(98)]],
    [
      'long names that are equal after the cut',
      ['x'.repeat(101), 'x'.repeat(102)],
      ['x'.repeat(100), `${'x'.repeat(98)} 2`],
    ],
    ['names of the language', ['toString', 'valueOf'], ['toString', 'valueOf']],
  ])('names the columns: %s', (_label, header, names) => {
    const { columns } = planCsvTable([{ line: 1, cells: header }]);
    expect(columns.map(({ name }) => name)).toEqual(names);
    expect(columns.map((column) => column.header)).toEqual(header);
  });

  it.each([
    ['the first text column', 'Id,Name,Notes\n1,Ani,x\n2,Budi,y', 'Name'],
    ['not a column with an empty value', 'Note,Name\n,Ani\ny,Budi', 'Name'],
    ['not a column that a short line leaves empty', 'Name,Note\nAni,x\nBudi', 'Name'],
    ['else the first column', 'Id,Note\n1,x\n2,', 'Id'],
    ['the first column without rows', 'A,B', 'A'],
  ])('chooses the title: %s', (_label, text, name) => {
    const { columns, problems } = planCsvTable(parseCsv(text));
    const titles = columns.filter(({ type }) => type === 'title');
    expect(titles.map((column) => column.name)).toEqual([name]);
    expect(titles[0]?.reason).toContain('title');
    expect(problems).toEqual([]);
  });

  it.each<[CsvColumnType, string, string[], (CsvValue | undefined)[]]>([
    ['number', 'a number', ['1', '-2.50', '', '.5', '1e+21'], [1, -2.5, undefined, 0.5, 1e21]],
    ['number', 'a number', ['0.30000000000000004', ' 7 '], [0.30000000000000004, 7]],
    ['number', 'a decimal comma', ['1,5', '1234,567', '2'], [1.5, 1234.567, 2]],
    ['number', 'none of the commas can separate thousands', ['0,125'], [0.125]],
    ['text', 'thousands or decimals', ['1,5', '1,234', '2'], ['1,5', '1,234', '2']],
    ['text', 'thousands or decimals', ['1,234', '5,678'], ['1,234', '5,678']],
    ['text', 'no other type', ['1,234', 'x'], ['1,234', 'x']],
    ['text', 'no other type', ['1,5', '1.5'], ['1,5', '1.5']],
    ['text', 'no other type', ['1', 'x'], ['1', 'x']],
    ['text', 'no other type', ['08123', '+62812', '12E4'], ['08123', '+62812', '12E4']],
    ['text', 'no other type', ['12345678901234567891'], ['12345678901234567891']],
    ['text', 'no other type', ['1e400'], ['1e400']],
    ['text', 'no other type', ["'-5", '6'], ['-5', '6']],
    ['checkbox', 'true, false', ['true', 'FALSE', 'Yes', 'no'], [true, false, true, false]],
    ['text', 'no other type', ['yes', 'maybe'], ['yes', 'maybe']],
    ['date', 'a date', ['2024-02-29', '2026-12-31'], ['2024-02-29', '2026-12-31']],
    ['date', 'DD/MM/YYYY', ['01/02/2026', '13/02/2026'], ['2026-02-01', '2026-02-13']],
    ['date', 'MM/DD/YYYY', ['01/02/2026', '02/13/2026'], ['2026-01-02', '2026-02-13']],
    ['text', 'no other type', ['01/02/2026', '03/04/2026'], ['01/02/2026', '03/04/2026']],
    ['text', 'no other type', ['13/02/2026', '02/13/2026'], ['13/02/2026', '02/13/2026']],
    ['text', 'no other type', ['2026-02-29', '2100-02-29'], ['2026-02-29', '2100-02-29']],
    ['url', 'a web address', ['https://a.example/b?c=1,2'], ['https://a.example/b?c=1,2']],
    [
      'text',
      'no other type',
      ['ftp://a.example', 'javascript:a'],
      ['ftp://a.example', 'javascript:a'],
    ],
    ['email', 'an email address', ['a@example.com'], ['a@example.com']],
    ['email', 'an email address', ["'-a@example.com"], ['-a@example.com']],
    ['text', 'no other type', ["'@x"], ['@x']],
    ['text', 'no other type', ['@a', 'a@b@c'], ['@a', 'a@b@c']],
    ['select', '2 different short values', ['Open', 'Done', 'Open'], ['Open', 'Done', 'Open']],
    ['text', 'no other type', ['Ani', 'Budi', 'Ani', 'Citra'], ['Ani', 'Budi', 'Ani', 'Citra']],
    ['text', 'no other type', ['x'.repeat(51), 'x'.repeat(51)], ['x'.repeat(51), 'x'.repeat(51)]],
    ['multi_select', '2 repeated options', ['a, b', 'b', 'a'], [['a', 'b'], ['b'], ['a']]],
    ['text', 'no other type', ['Hello, you', 'Bye, all'], ['Hello, you', 'Bye, all']],
    ['text', 'no other type', ['a, a', 'a'], ['a, a', 'a']],
    ['text', 'no values', ['', ''], [undefined, undefined]],
    ['text', 'no other type', [' a;b ', "'=1+1", "'a"], [' a;b ', '=1+1', "'a"]],
  ])('guesses %s (%s) for %j', (type, reason, texts, values) => {
    const plan = planColumn(texts);
    expect(typeOf(plan)).toBe(type);
    expect(plan.columns[1]?.reason).toContain(reason);
    expect(valuesOf(plan)).toEqual(values);
    expect(plan.problems).toEqual(problemsOf(texts, values));
  });

  it('guesses select for at most 20 different values', () => {
    const twice = (count: number): string[] =>
      Array.from({ length: count * 2 }, (_, index) => `v${index % count}`);
    expect(typeOf(planColumn(twice(20)))).toBe('select');
    expect(typeOf(planColumn(twice(21)))).toBe('text');
    expect(typeOf(planColumn(twice(200)))).toBe('text');
  });

  it('guesses multi_select for at most 200 options, the limit of the API', () => {
    const lists = (count: number): string[] =>
      Array.from({ length: count }, (_, index) => `v${index}, v${(index + 1) % count}`);
    expect(typeOf(planColumn(lists(200)))).toBe('multi_select');
    expect(typeOf(planColumn(lists(201)))).toBe('text');
  });

  it.each<[CsvColumnType, string[], (CsvValue | undefined)[]]>([
    ['text', ['1', 'x'.repeat(20_001), 'a\0'], ['1', undefined, undefined]],
    ['title', ['1', 'x'.repeat(500), 'x'.repeat(501)], ['1', 'x'.repeat(500), undefined]],
    ['number', ['007', '1,234', "'-5", 'x', '1e400'], [7, undefined, -5, undefined, undefined]],
    ['number', ['1,5', 'x'], [1.5, undefined]],
    ['number', ['1,5', '1,234', '2'], [undefined, undefined, 2]],
    ['text', ["'=1+1", "'a", "'@x\0"], ['=1+1', "'a", undefined]],
    ['checkbox', ['yes', '1'], [true, undefined]],
    ['date', ['2026-01-02', '01/02/2026', '31/02/2026'], ['2026-01-02', undefined, undefined]],
    ['date', ['31/01/2026', '01/31/2026'], [undefined, undefined]],
    ['select', ['a, b', ' ', 'x'.repeat(201)], ['a, b', undefined, undefined]],
    ['status', ['Open'], ['Open']],
    ['multi_select', ['a', 'a, a', 'a, , b'], [['a'], undefined, undefined]],
    ['multi_select', [Array.from({ length: 21 }, (_, i) => `v${i}`).join(', ')], [undefined]],
    [
      'url',
      ['http://a.example', 'a.example', 'https://'],
      ['http://a.example', undefined, undefined],
    ],
    ['email', ['a@b', 'a b@c', `${'x'.repeat(65)}@b`], ['a@b', undefined, undefined]],
    ['phone', ["'+62 (812) 34-56", '1234', '12345x'], ['+62 (812) 34-56', undefined, undefined]],
  ])('reads the chosen type %s from %j and lists the rest', (type, texts, values) => {
    const plan = planColumn(texts, type);
    expect(plan.columns[1]).toMatchObject({ type, reason: 'The type was chosen' });
    expect(valuesOf(plan)).toEqual(values);
    expect(plan.problems).toEqual(problemsOf(texts, values));
    expect(plan.rows.filter((row) => 'Value' in row.values)).toHaveLength(
      values.filter((value) => value !== undefined).length,
    );
  });

  it('lists problems in the order of the lines', () => {
    const types = new Map<string, CsvColumnType>([
      ['B', 'number'],
      ['C', 'date'],
    ]);
    const { problems } = planCsvTable(parseCsv('A,B,C\n"x\ny",1,a\nz,b,c'), { types });
    expect(problems.map(({ line, column }) => `${line}${column}`)).toEqual(['2C', '4B', '4C']);
  });

  it('moves the title away from a column with a chosen type', () => {
    const plan = (...types: [string, CsvColumnType][]): (string | undefined)[] =>
      planCsvTable(parseCsv('A,B\nx,1\ny,2'), { types: new Map(types) }).columns.map(
        ({ type }) => type,
      );
    expect(plan()).toEqual(['title', 'number']);
    expect(plan(['A', 'text'])).toEqual(['text', 'title']);
    expect(plan(['B', 'title'])).toEqual(['text', 'title']);
  });

  it('takes the chosen types by the names of the plan, not by those of the file', () => {
    const types = new Map<string, CsvColumnType>([
      ['=Total', 'text'],
      ['A 2', 'phone'],
    ]);
    const { columns, rows } = planCsvTable(parseCsv("A,'=Total,A\nx,1,12345"), { types });
    expect(columns.map(({ header, name, type }) => [header, name, type])).toEqual([
      ['A', 'A', 'title'],
      ["'=Total", '=Total', 'text'],
      ['A', 'A 2', 'phone'],
    ]);
    expect(rows[0]?.values).toEqual({ A: 'x', '=Total': '1', 'A 2': '12345' });
  });

  it('says how to get a title if every column has another type', () => {
    const types = new Map<string, CsvColumnType>([['A', 'number']]);
    const { message } = errorOf(() => planCsvTable(parseCsv('A'), { types }));
    expect(message).toContain('choose one, or leave a column without a type');
  });

  it('keeps cells beyond the names and leaves out blank lines', () => {
    const { columns, rows } = planCsvTable(parseCsv('\nA,B\n\nx\ny,1,more\n'));
    expect(columns.map(({ name }) => name)).toEqual(['A', 'B', 'Column 3']);
    expect(rows).toEqual([
      { line: 4, values: { A: 'x' } },
      { line: 5, values: { A: 'y', B: 1, 'Column 3': 'more' } },
    ]);
    expect(planCsvTable(parseCsv('A\nx\n\ny\n')).rows).toHaveLength(3);
  });

  it.each<[string, string, [string, CsvColumnType][]]>([
    ['csv_empty', '', []],
    ['csv_unknown_column', 'A,B', [['C', 'text']]],
    [
      'csv_title_count',
      'A,B',
      [
        ['A', 'title'],
        ['B', 'title'],
      ],
    ],
    ['csv_title_count', 'A', [['A', 'number']]],
    [
      'csv_title_count',
      'A,B',
      [
        ['A', 'number'],
        ['B', 'text'],
      ],
    ],
    ['csv_unknown_column', "'=Total,B", [["'=Total", 'number']]],
  ])('throws %s', (code, text, types) => {
    expect(errorOf(() => planCsvTable(parseCsv(text), { types: new Map(types) })).code).toBe(code);
  });

  it('checks the limits of rows from elsewhere', () => {
    const wide = [{ line: 1, cells: Array.from({ length: 31 }, () => 'a') }];
    expect(errorOf(() => planCsvTable(wide)).code).toBe('csv_too_many_columns');
    const long = Array.from({ length: 50_001 }, () => ({ line: 1, cells: ['a'] }));
    expect(errorOf(() => planCsvTable(long)).code).toBe('csv_too_many_lines');
  });
});

describe('the export of the web app', () => {
  // `buildCsv` in `apps/web/src/csv-export.ts` wrote this text from the names and values below.
  const exported =
    "\uFEFFName,'=Total,Done,Tags,Status,Due,Site,Mail,Notes\r\n" +
    'Café 🎉,-1.5,true,"red, big",Open,2026-01-31,"https://example.com/a?b=1,2",a@example.com,\'=1+1\r\n' +
    '"say ""hi"", you",1e+21,false,red,Done,2026-02-01,http://example.org/,b@example.com,"line 1\r\nline 2\n\nline 4"\r\n' +
    '\'-5,0.30000000000000004,true,"\'-new, big",Open,,,, a;b \r\n';
  const types = {
    Name: 'title',
    '=Total': 'number',
    Done: 'checkbox',
    Tags: 'multi_select',
    Status: 'select',
    Due: 'date',
    Site: 'url',
    Mail: 'email',
    Notes: 'text',
  };

  it('gives the same names and values again, and lists each apostrophe that it removed', () => {
    const { columns, rows, problems } = planCsvTable(parseCsv(exported));
    expect(Object.fromEntries(columns.map(({ name, type }) => [name, type]))).toEqual(types);
    expect(columns.map(({ name }) => name)).toEqual(Object.keys(types));
    expect(rows.map(({ values }) => values)).toEqual([
      {
        Name: 'Café 🎉',
        '=Total': -1.5,
        Done: true,
        Tags: ['red', 'big'],
        Status: 'Open',
        Due: '2026-01-31',
        Site: 'https://example.com/a?b=1,2',
        Mail: 'a@example.com',
        Notes: '=1+1',
      },
      {
        Name: 'say "hi", you',
        '=Total': 1e21,
        Done: false,
        Tags: ['red'],
        Status: 'Done',
        Due: '2026-02-01',
        Site: 'http://example.org/',
        Mail: 'b@example.com',
        Notes: 'line 1\r\nline 2\n\nline 4',
      },
      {
        Name: '-5',
        '=Total': 0.30000000000000004,
        Done: true,
        Tags: ['-new', 'big'],
        Status: 'Open',
        Notes: ' a;b ',
      },
    ]);
    const kind = 'apostrophe_removed';
    expect(problems).toEqual([
      { kind, line: 2, column: 'Notes', value: "'=1+1" },
      { kind, line: 7, column: 'Name', value: "'-5" },
      { kind, line: 7, column: 'Tags', value: "'-new, big" },
    ]);
  });
});

describe('any text', () => {
  it.each([
    ['many cells', `${'v10001,'.repeat(29)}v10002\n`.repeat(47_000)],
    ['one cell full of quotes', `a\n"${'""'.repeat(4_999_990)}"`],
    ['quotes that never pair up', `a\n"${'""a'.repeat(3_333_330)}"`],
    ['a quote that never ends', `a\n"${'\r\n'.repeat(4_999_990)}`],
  ])(
    'parses 10 MB in less than 3 seconds of CPU time: %s',
    (_label, text) => {
      expect(text.length).toBeGreaterThan(9.8 * MEGABYTE);
      const run = (): void => {
        if (text.startsWith('a\n"\r')) expect(errorOf(() => parseCsv(text)).message).toContain('2');
        else expect(parseCsv(text).length).toBeGreaterThan(1);
      };
      expect(cpuMs(run)).toBeLessThan(MAX_CPU_MS);
    },
    TIMEOUT_MS,
  );

  it(
    'parses a typical table of 10 MB in less than 3 seconds of CPU time and plans it',
    () => {
      const note = 'A longer note, with a comma and ""quotes"", '.repeat(3);
      const line = (index: number): string =>
        `Task ${index},${index}.5,yes,Open,"red, big",31/01/2026,https://example.com/${index},"${note}"\n`;
      const lines = Array.from({ length: 49_000 }, (_, index) => line(index));
      const text = `Name,Cost,Done,Status,Tags,Due,Site,Note\n${lines.join('')}`.slice(
        0,
        10 * MEGABYTE,
      );
      expect(text.length).toBeGreaterThan(9.8 * MEGABYTE);
      const whole = text.slice(0, text.lastIndexOf('\nTask') + 1);
      expect(cpuMs(() => parseCsv(whole))).toBeLessThan(MAX_CPU_MS);
      const { columns, problems } = planCsvTable(parseCsv(whole));
      expect(columns.map(({ type }) => type).join()).toBe(
        'title,number,checkbox,select,multi_select,date,url,text',
      );
      expect(problems).toHaveLength(0);
    },
    TIMEOUT_MS,
  );

  it(
    'throws only the documented error for 2,000 random texts',
    () => {
      let state = 1;
      const random = (limit: number): number => {
        state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
        return (state >>> 12) % limit;
      };
      const parts = [
        'a',
        'b',
        '"',
        '""',
        '"',
        ',',
        ',',
        ';',
        '\t',
        '\r',
        '\n',
        '\r\n',
        '\uFEFF',
      ].concat(
        [
          "'",
          '=',
          '-5',
          '1,5',
          '1.5',
          '007',
          'yes',
          'x, y',
          '2026-01-02',
          '13/01/2026',
          '01/13/2026',
        ],
        ['https://a.example', 'a@b.c', '\0', '\ud800', '🎉', ' ', '1e400', 'x'.repeat(60)],
      );
      const otherTypes = CSV_COLUMN_TYPES.filter((type) => type !== 'title');
      const codes = new Set<string>();
      let planned = 0;
      for (let round = 0; round < 2_000; round += 1) {
        const text = Array.from({ length: random(40) }, () => parts[random(parts.length)]).join('');
        const label = JSON.stringify(text);
        try {
          const rows = parseCsv(text);
          const { columns, problems } = planCsvTable(rows);
          planned += 1;
          expect(
            columns.filter(({ type }) => type === 'title'),
            label,
          ).toHaveLength(1);
          expect(new Set(columns.map(({ name }) => name)).size, label).toBe(columns.length);
          const free = columns.filter(({ type }) => type !== 'title').map(({ name }) => name);
          const types = new Map(
            free.map((name) => [name, otherTypes[random(otherTypes.length)] ?? 'text'] as const),
          );
          const chosen = planCsvTable(rows, { types });
          // Every value that is not empty is either in its row or in the list of problems.
          const isBlank = (cells: readonly string[]): boolean =>
            cells.length === 1 && cells[0] === '';
          const [, ...body] = rows.filter(({ cells }) => columns.length === 1 || !isBlank(cells));
          const filled = body.flatMap(({ cells }) => cells.filter((cell) => cell !== ''));
          const kept = chosen.rows.flatMap(({ values }) => Object.keys(values));
          const leftOut = chosen.problems.filter(({ kind }) => kind === 'left_out');
          expect(kept.length + leftOut.length, label).toBe(filled.length);
          expect(
            problems.every(({ value }) => value !== ''),
            label,
          ).toBe(true);
        } catch (error) {
          if (!(error instanceof NotNoteError)) throw error;
          codes.add(error.code);
        }
      }
      expect([...codes].sort()).toEqual(['csv_empty', 'csv_open_quote']);
      expect(planned).toBeGreaterThan(500);
    },
    TIMEOUT_MS,
  );
});
