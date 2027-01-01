import { describe, expect, it } from 'vitest';
import { CSV_BYTE_ORDER_MARK, buildCsv, csvFileName } from '../src/index.js';

const body = (columns: readonly string[], ...rows: Array<Record<string, unknown>>): string => {
  const csv = buildCsv(
    columns,
    rows.map((values) => ({ values })),
  );
  expect(csv.startsWith(CSV_BYTE_ORDER_MARK)).toBe(true);
  return csv.slice(1);
};

describe('buildCsv', () => {
  it('starts with the UTF-8 byte order mark and keeps accents and emoji', () => {
    const bytes = new TextEncoder().encode(buildCsv(['Name'], [{ values: { Name: 'Café 🎉' } }]));
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(bytes)).toBe('Name\r\nCafé 🎉\r\n');
  });

  it('writes only the header for an empty table', () => {
    expect(body(['Name', 'Notes'])).toBe('Name,Notes\r\n');
  });

  it('keeps the column order and writes each type of value', () => {
    const columns = ['Tags', 'Done', 'Open', 'Count', 'Name', 'Missing'];
    const row = { Name: 'A', Count: 1.5, Done: true, Open: false, Tags: ['x', 'y'], Hidden: 'no' };
    expect(body(columns, row)).toBe(
      'Tags,Done,Open,Count,Name,Missing\r\n"x, y",true,false,1.5,A,\r\n',
    );
  });

  it.each([
    ['a comma', 'a,b', '"a,b"'],
    ['a quote', 'say "hi"', '"say ""hi"""'],
    ['a line feed', 'a\nb', '"a\nb"'],
    ['a carriage return', 'a\rb', '"a\rb"'],
    ['CRLF', 'a\r\nb', '"a\r\nb"'],
    ['none of them', ' a;b ', ' a;b '],
  ])('quotes a field only if needed: %s', (_label, value, field) => {
    expect(body(['Name'], { Name: value })).toBe(`Name\r\n${field}\r\n`);
    expect(body([value])).toBe(`${field}\r\n`);
  });

  it.each([
    ['=1+1', "'=1+1"],
    ['+1', "'+1"],
    ['-5', "'-5"],
    ['@SUM(A1)', "'@SUM(A1)"],
    ['\tx', "'\tx"],
    ['\rx', `"'\rx"`],
    ['=A1,"b"', `"'=A1,""b"""`],
  ])('makes the text %j harmless in cells, labels and column names', (text, field) => {
    expect(body(['Name'], { Name: text })).toBe(`Name\r\n${field}\r\n`);
    expect(body(['Tags'], { Tags: [text] })).toBe(`Tags\r\n${field}\r\n`);
    expect(body([text])).toBe(`${field}\r\n`);
  });

  it('leaves numbers and text with a later formula character unchanged', () => {
    expect(body(['A', 'B', 'C'], { A: -5, B: 'a=b', C: 0 })).toBe('A,B,C\r\n-5,a=b,0\r\n');
    expect(body(['A', 'B'], { A: 1234.5, B: -0.25 })).toBe('A,B\r\n1234.5,-0.25\r\n');
  });

  it('writes linked titles and computed values, never hidden links or errors', () => {
    const relation = {
      items: [
        { rowId: 'r1', title: '=Alpha' },
        { rowId: 'r2', title: 'Beta' },
      ],
      hiddenCount: 2,
    };
    const columns = ['Links', 'Sum', 'Count', 'Text', 'Bad', 'List', 'Empty'];
    const row = {
      Links: relation,
      Sum: { type: 'number', value: 12.5 },
      Count: { type: 'number', value: 0 },
      Text: { type: 'text', value: '=1+1' },
      Bad: { type: 'error', code: 'division_by_zero' },
      List: { type: 'list', value: ['a', 2, true] },
      Empty: null,
    };
    expect(body(columns, row)).toBe(
      'Links,Sum,Count,Text,Bad,List,Empty\r\n"\'=Alpha, Beta",12.5,0,\'=1+1,,"a, 2, TRUE",\r\n',
    );
  });
});

describe('csvFileName', () => {
  it.each([
    ['Tasks', 'Tasks.csv'],
    ['Café 🎉', 'Café 🎉.csv'],
    ['a/b\\c:d*e?f"g<h>i|j', 'a_b_c_d_e_f_g_h_i_j.csv'],
    ['a\u0000b\nc\u007fd\u202ee', 'a_b_c_d_e.csv'],
    ['../secret', '_secret.csv'],
    ['  v1.2. ', 'v1.2.csv'],
    ['', 'database.csv'],
    [' .. ', 'database.csv'],
  ])('turns %j into %j', (title, name) => {
    expect(csvFileName(title)).toBe(name);
  });

  it('keeps at most 100 characters and never half an emoji', () => {
    expect(csvFileName('x'.repeat(101))).toBe(`${'x'.repeat(100)}.csv`);
    expect(csvFileName(`${'x'.repeat(99)}🎉`)).toBe(`${'x'.repeat(99)}.csv`);
    expect(csvFileName(`${'x'.repeat(99)} y`)).toBe(`${'x'.repeat(99)}.csv`);
  });
});
