import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  NOTION_FORMULA_FUNCTIONS,
  mapPageProperties,
  planDatabaseSchema,
  translateNotionFormula,
} from '../src/index.js';
import type { NotionFormulaProperty } from '../src/index.js';

const PROPERTIES: readonly NotionFormulaProperty[] = [
  ['title', 'Name', 'title'],
  ['n1', 'Price', 'number'],
  ['n2', 'Amount', 'number'],
  ['%3AcB%7C', 'Done', 'checkbox'],
  ['s1', 'Status', 'status'],
  ['t1', 'Tags', 'multi_select'],
  ['d1', 'Start', 'date'],
  ['d2', 'Due', 'date'],
  ['x1', 'Say "hi" \\ now', 'rich_text'],
  ['r1', 'Tasks', 'relation'],
  ['r2', 'Total', 'rollup'],
  ['p1', 'Owner', 'people'],
  ['f1', 'Other', 'formula'],
  ['c1', 'Created', 'created_time'],
].map(([id = '', name = '', type = '']) => ({ id, name, type }));

function translate(expression: string): string {
  const result = translateNotionFormula(expression, PROPERTIES);
  return result.ok ? result.expression : `reasons: ${JSON.stringify(result.reasons)}`;
}

function parts(expression: string): string[] {
  const result = translateNotionFormula(expression, PROPERTIES);
  return result.ok ? [] : result.reasons.map(({ part }) => part);
}

/** One line for each row of the table, with `null` if the row is a reason. */
const ROWS: readonly (readonly [name: string, source: string, expected: string | null])[] = [
  ['and', 'and(true, false, prop("Done"))', 'true and false and prop("Done")'],
  ['or', 'or(true, prop("Done"))', 'true or prop("Done")'],
  ['not', 'prop("Done").not()', 'not prop("Done")'],
  ['if', 'if(true, 1, 2)', 'if(true, 1, 2)'],
  ['ifs', 'ifs(true, 1, false, 2, 3)', 'ifs(true, 1, false, 2, 3)'],
  ['empty', 'empty(prop("Price"))', 'empty(prop("Price")) or prop("Price") == 0'],
  ['length', 'prop("Tags").length()', 'length(prop("Tags"))'],
  ['substring', 'substring("Notion", 3)', 'substring("Notion", 3)'],
  ['contains', '"Notion".contains("ot")', 'contains("Notion", "ot")'],
  ['test', 'test("Notion", "Not")', 'contains("Notion", "Not")'],
  ['match', 'match("Notion", "Not")', null],
  ['replace', 'replace("Notion", "N", "M")', 'replace("Notion", "N", "M")'],
  ['replaceAll', 'replaceAll("Notion", "N", "M")', 'replaceAll("Notion", "N", "M")'],
  ['lower', 'lower("A")', 'lower("A")'],
  ['upper', 'upper("a")', 'upper("a")'],
  ['repeat', 'repeat("0", 4)', null],
  ['link', 'link("Notion", "https://example.com")', null],
  ['style', 'style("Notion", "b")', null],
  ['unstyle', 'unstyle("Text")', null],
  ['format', 'format(1234)', 'format(1234)'],
  ['add', 'add(5, 10)', '5 + 10'],
  ['subtract', 'subtract(5, 1 - 2)', '5 - (1 - 2)'],
  ['multiply', 'multiply(1 + 2, 3)', '(1 + 2) * 3'],
  ['mod', 'mod(5, 10)', '5 % 10'],
  ['pow', 'pow(-5, 2)', '(-5) ^ 2'],
  ['divide', '5.divide(10)', '5 / 10'],
  ['min', 'min(1, 2, 3)', 'min(1, 2, 3)'],
  ['max', 'max(1, 2, 3)', 'max(1, 2, 3)'],
  ['sum', 'sum(1, 2, 3)', 'sum(1, 2, 3)'],
  ['median', 'median(1, 2, 4)', null],
  ['mean', 'mean(1, 2, 3)', 'mean(1, 2, 3)'],
  ['abs', '(-10).abs()', 'abs(-10)'],
  ['round', 'round(0.4)', null],
  ['ceil', 'ceil(0.4)', 'ceil(0.4)'],
  ['floor', 'floor(0.4)', 'floor(0.4)'],
  ['sqrt', 'sqrt(4)', 'sqrt(4)'],
  ['cbrt', 'cbrt(9)', null],
  ['exp', 'exp(1)', null],
  ['ln', 'ln(10)', null],
  ['log10', 'log10(10)', null],
  ['log2', 'log2(4)', null],
  ['sign', 'sign(-10)', null],
  ['pi', 'pi() * 2', '3.141592653589793 * 2'],
  ['e', 'e()', '2.718281828459045'],
  ['toNumber', 'toNumber("2")', 'toNumber("2")'],
  ['now', 'now()', null],
  ['today', 'today()', null],
  ['minute', 'minute(prop("Due"))', null],
  ['hour', 'hour(prop("Due"))', null],
  ['day', 'day(prop("Due"))', 'day(prop("Due"))'],
  ['date', 'date(prop("Due"))', 'date(prop("Due"))'],
  ['week', 'week(prop("Due"))', null],
  ['month', 'month(prop("Due"))', 'month(prop("Due"))'],
  ['year', 'year(prop("Due"))', 'year(prop("Due"))'],
  ['dateAdd', 'dateAdd(prop("Due"), 1, "days")', 'dateAdd(prop("Due"), 1, "days")'],
  [
    'dateSubtract',
    'prop("Due").dateSubtract(1, "months")',
    'dateSubtract(prop("Due"), 1, "months")',
  ],
  [
    'dateBetween',
    'dateBetween(prop("Due"), prop("Start"), "weeks")',
    'dateBetween(prop("Due"), prop("Start"), "weeks")',
  ],
  ['dateRange', 'dateRange(prop("Start"), prop("Due"))', null],
  ['dateStart', 'dateStart(prop("Due"))', 'prop("Due")'],
  ['dateEnd', 'dateEnd(prop("Due"))', null],
  ['timestamp', 'timestamp(prop("Due"))', null],
  ['fromTimestamp', 'fromTimestamp(1689024900000)', null],
  [
    'formatDate',
    'formatDate(prop("Due"), "dddd, D MMM YYYY")',
    'formatDate(prop("Due"), "dddd, D MMM YYYY")',
  ],
  ['formatNumber', 'formatNumber(1, "usd", 0)', null],
  ['parseDate', 'parseDate("2022-01-01")', null],
  ['name', 'name(1)', null],
  ['email', 'email(1)', null],
  ['at', 'at(prop("Tags"), 1)', null],
  ['first', 'first(prop("Tags"))', null],
  ['last', 'last(prop("Tags"))', null],
  ['slice', 'slice(prop("Tags"), 1)', null],
  ['concat', 'concat("a", "b", "c")', 'concat("a", "b", "c")'],
  ['sort', 'sort(prop("Tags"))', null],
  ['reverse', 'reverse(prop("Tags"))', null],
  ['join', 'prop("Tags").join(", ")', 'join(prop("Tags"), ", ")'],
  ['split', 'split("a,b", ",")', null],
  ['unique', 'unique(prop("Tags"))', null],
  ['includes', 'prop("Tags").includes("Finance")', 'contains(prop("Tags"), "Finance")'],
  ['find', 'find(prop("Tags"), current == "b")', null],
  ['findIndex', 'findIndex(prop("Tags"), current == "b")', null],
  ['filter', 'filter(prop("Tags"), current == "b")', null],
  ['some', 'some(prop("Tags"), current.length > 2)', null],
  ['every', 'every(prop("Tags"), current == "b")', null],
  ['map', 'map(prop("Tags"), current + index)', null],
  ['flat', 'flat(prop("Tags"))', null],
  ['id', 'id()', null],
  ['equal', 'equal(1, 2)', '1 == 2'],
  ['unequal', 'unequal("a", "b")', '"a" != "b"'],
  ['let', 'let(person, "Alan", "Hello, " + person)', null],
  ['lets', 'lets(a, 1, b, 2, a + b)', null],
  ['trim', '" notion ".trim()', 'trim(" notion ")'],
];

/** Formulas as people write them in Notion, with the translation or the parts of the reasons. */
const FORMULAS: readonly (readonly [source: string, expected: string | readonly string[]])[] = [
  ['prop("Price") * prop("Amount")', 'prop("Price") * prop("Amount")'],
  ['prop("Price") * (1 + 0.11)', 'prop("Price") * (1 + 0.11)'],
  ['if(prop("Done"), "✅", "⏳")', 'if(prop("Done"), "✅", "⏳")'],
  ['prop("Status") == "Done" ? 100 : 0', 'prop("Status") == "Done" ? 100 : 0'],
  [
    'ifs(prop("Price") > 100, "High", prop("Price") > 50, "Medium", "Low")',
    'ifs(prop("Price") > 100, "High", prop("Price") > 50, "Medium", "Low")',
  ],
  [
    'if(empty(prop("Due")), "No date", formatDate(prop("Due"), "MMMM D, YYYY"))',
    'if(empty(prop("Due")), "No date", formatDate(prop("Due"), "MMMM D, YYYY"))',
  ],
  [
    'dateBetween(prop("Due"), prop("Start"), "days") + " days"',
    'format(dateBetween(prop("Due"), prop("Start"), "days")) + " days"',
  ],
  ['"Rp " + prop("Price")', '"Rp " + format(prop("Price"))'],
  [
    'prop("Tags").includes("Urgent") && !prop("Done")',
    'contains(prop("Tags"), "Urgent") and not prop("Done")',
  ],
  ['not empty(prop("Name"))', 'not empty(prop("Name"))'],
  ['prop("Name").lower().replaceAll(" ", "-")', 'replaceAll(lower(prop("Name")), " ", "-")'],
  ['prop("Due").dateAdd(1, "weeks")', 'dateAdd(prop("Due"), 1, "weeks")'],
  [
    '/* weekend */ day(prop("Due")) >= 6 || prop("Status") !== "Open"',
    'day(prop("Due")) >= 6 or prop("Status") != "Open"',
  ],
  ['slice("▓▓▓▓▓", 0, floor(prop("Amount") / 20))', ['slice']],
  ['round(prop("Amount") / prop("Price") * 100) / 100', ['round']],
  ['prop("Due") < now() and not prop("Done")', ['now']],
  [
    'prop("Tasks").filter(current.prop("Status") == "Done").length()',
    ['prop("Tasks")', '.prop()', 'filter'],
  ],
  ['let(total, prop("Total"), total / prop("Amount"))', ['prop("Total")', 'let']],
  ['prop("Owner").map(current.email()).join(", ")', ['prop("Owner")', 'email', 'map']],
  ['style("Late", "b", "red") + today()', ['style', 'today']],
  ['if(prop("Done"), prop("Price"), "")', ['if']],
];

describe('NOTION_FORMULA_FUNCTIONS', () => {
  it('has a test for every row', () => {
    expect(ROWS.map(([name]) => name)).toEqual([...NOTION_FORMULA_FUNCTIONS.keys()]);
  });

  it.each(ROWS)('has a translation or a reason for %s', (name, source, expected) => {
    if (expected === null) expect(parts(source)).toContain(name);
    else expect(translate(source)).toBe(expected);
  });

  it('uses only functions that the formulas of NotNote have', () => {
    const read = (file: string): string =>
      readFileSync(new URL(`../../db-engine/src/formula/${file}`, import.meta.url), 'utf8');
    const table = read('functions.ts').split('export const FUNCTIONS')[1]?.split('\n]);')[0] ?? '';
    const choices = read('check.ts').split('FORMULA_FUNCTION_NAMES')[1]?.split('...')[0] ?? '';
    const names = new Set([
      ...[...table.matchAll(/\[\s*'(\w+)',\s*[a-zA-Z]/g)].map((match) => match[1]),
      ...[...choices.matchAll(/'(\w+)'/g)].map((match) => match[1]),
    ]);
    expect(names.size).toBeGreaterThan(30);

    const used = [...NOTION_FORMULA_FUNCTIONS.values()].flatMap((rule) =>
      rule.kind === 'call' || rule.kind === 'choice' ? [rule.name] : [],
    );
    const written = [...ROWS, ...FORMULAS]
      .map((row) => row.at(-1))
      .flatMap((text) => (typeof text === 'string' ? [...text.matchAll(/([a-zA-Z]+)\(/g)] : []))
      .map((match) => match[1] ?? '')
      .filter((name) => name !== 'prop');
    expect(written).toContain('format');
    for (const name of [...used, ...written]) expect(names).toContain(name.toLowerCase());
  });
});

describe('functions with several types', () => {
  const readme = readFileSync(
    new URL('../../db-engine/src/formula/README.md', import.meta.url),
    'utf8',
  );
  const cells = readme.split('\n').map((line) => line.split('|').map((cell) => cell.trim()));

  // The examples are from the Notion documentation, the other columns from the README of NotNote.
  it.each([
    [
      'toNumber(true) = 1',
      'toNumber(prop("Done"))',
      'toNumber(prop("Done"))',
      '`toNumber(text, number or checkbox)`',
      '`true` is 1',
    ],
    [
      'length([1, 2, 3]) = 3',
      'prop("Tags").length()',
      'length(prop("Tags"))',
      '`length(text or list)`',
      'or items',
    ],
    [
      'empty([]) = true',
      'empty(prop("Tags"))',
      'empty(prop("Tags"))',
      '`empty(value)`',
      '`true`, also for a list without items',
    ],
    [
      'includes(["a", "b", "c"], "b") = true',
      'prop("Tags").includes("b")',
      'contains(prop("Tags"), "b")',
      '`contains(text or list, search)`',
      'the list has this item',
    ],
  ])('has the result of %s in NotNote', (_example, source, expected, name, result) => {
    expect(translate(source)).toBe(expected);
    const row = cells.find((columns) => columns[1] === name);
    expect(row?.slice(2).join(' ')).toContain(result);
  });

  it('uses the date column for dateStart, because the import writes the start of a range', () => {
    expect(translate('dateStart(prop("Due"))')).toBe('prop("Due")');
    const { columns } = planDatabaseSchema({
      properties: { Name: { type: 'title' }, Due: { type: 'date' } },
    });
    const date = { start: '2026-09-15', end: '2026-09-18', time_zone: null };
    const page = {
      properties: { Name: { type: 'title', title: [] }, Due: { type: 'date', date } },
    };
    expect(mapPageProperties(page, columns).values).toEqual(new Map([['Due', '2026-09-15']]));
  });
});

describe('translateNotionFormula', () => {
  it.each(FORMULAS)('translates or explains %s', (source, expected) => {
    if (typeof expected === 'string') expect(translate(source)).toBe(expected);
    else expect(parts(source)).toEqual(expected);
  });

  it('keeps names inside quoted texts and escapes texts', () => {
    expect(translate('"pi() && prop(\\"Price\\") \\\\ \\n" + prop("Say \\"hi\\" \\\\ now")')).toBe(
      '"pi() && prop(\\"Price\\") \\\\ \\n" + prop("Say \\"hi\\" \\\\ now")',
    );
  });

  it('turns references by ID into names, with and without URL encoding', () => {
    const reference = (id: string): string =>
      `{{notion:block_property:${id}:00000000-0000-0000-0000-000000000000:x}}`;
    expect(translate(`${reference('n1')} * 2`)).toBe('prop("Price") * 2');
    expect(translate(`!${reference('%3AcB%7C')}`)).toBe('not prop("Done")');
    expect(translate(`!${reference(':cB|')}`)).toBe('not prop("Done")');
    expect(parts(`${reference('gone')} + 1`)).toEqual([reference('gone')]);
    expect(parts(reference('r1'))).toEqual(['prop("Tasks")']);
    expect(parts('{{notion:user:n1}}')).toEqual(['{{notion:user:n1}}']);
  });

  it.each([
    ['Tasks', 'r1', 'relation'],
    ['Total', 'r2', 'rollup'],
    ['Owner', 'p1', 'people'],
  ])('explains the type of %s by name and by ID, also without a column', (name, id, type) => {
    const message = `NotNote formulas cannot use a property of the type ${type}`;
    const expected = { ok: false, reasons: [{ part: `prop("${name}")`, message }] };
    for (const properties of [PROPERTIES, [{ id, name, type, columnName: null }]]) {
      for (const source of [`prop("${name}")`, `{{notion:block_property:${id}:x:y}}`]) {
        expect(translateNotionFormula(source, properties)).toEqual(expected);
      }
    }
  });

  it('finds a name only with prop and an ID only with a reference', () => {
    const message = 'the database has no such property';
    for (const part of ['prop("n1")', 'prop("gone")', '{{notion:block_property:Price}}']) {
      const expected = { ok: false, reasons: [{ part, message }] };
      expect(translateNotionFormula(part, PROPERTIES)).toEqual(expected);
    }
  });

  it('uses the name of the column and explains a property without one', () => {
    const property = { id: 'a', name: ' A ', type: 'number' };
    const run = (columnName: string | null) =>
      translateNotionFormula('prop(" A ") + 1', [{ ...property, columnName }]);
    expect(run('A')).toEqual({ ok: true, expression: 'prop("A") + 1' });
    expect(run(null)).toMatchObject({ ok: false, reasons: [{ part: 'prop(" A ")' }] });
  });

  it.each([
    ['2 ^ 3 ^ 2', '2 ^ 3 ^ 2'],
    ['(2 ^ 3) ^ 2', '(2 ^ 3) ^ 2'],
    ['-2 ^ 2', '-2 ^ 2'],
    ['(-2) ^ 2', '(-2) ^ 2'],
    ['2 ^ -1', '2 ^ (-1)'],
    ['1 - (2 - 3) - 4', '1 - (2 - 3) - 4'],
    ['((1 + 2)) * 3', '(1 + 2) * 3'],
    ['!prop("Done") == true', '(not prop("Done")) == true'],
    ['!(1 == 2)', 'not 1 == 2'],
    ['true || false && true', 'true or false and true'],
    ['(true ? 1 : 2) + 1', '(true ? 1 : 2) + 1'],
    ['1 + 2 + "a"', 'format(1 + 2) + "a"'],
  ])('keeps the order of operations of %s', (source, expected) => {
    expect(translate(source)).toBe(expected);
  });

  it.each([
    ['not prop("Status") == "Done"', 'not'],
    ['prop("Name") < "b"', '<'],
    ['prop("Name") == 1', '=='],
    ['prop("Due") + 1', '+'],
    ['+prop("Name")', '+'],
    ['[1, 2]', '[ ]'],
    ['prop("Missing")', 'prop("Missing")'],
    ['prop("Other")', 'prop("Other")'],
    ['prop("Created")', 'prop("Created")'],
    ['empty(prop("Done"))', 'empty'],
    ['empty(1 + 1)', 'empty'],
    ['format(prop("Due"))', 'format'],
    ['toNumber(prop("Due"))', 'toNumber'],
    ['contains("a", "")', 'contains'],
    ['contains(prop("Tags"), "a")', 'contains'],
    ['test("a", "\\\\d")', 'test'],
    ['replaceAll("a.b", ".", "")', 'replaceAll'],
    ['replace("a", "a", "$&")', 'replace'],
    ['substring("abc", -1)', 'substring'],
    ['dateAdd(prop("Due"), 1, "hours")', 'dateAdd'],
    ['dateBetween(prop("Due"), prop("Start"), "seconds")', 'dateBetween'],
    ['formatDate(prop("Due"), "HH:mm")', 'formatDate'],
    ['formatDate(prop("Due"), "Do MMM")', 'formatDate'],
    ['formatDate(prop("Due"), prop("Name"))', 'formatDate'],
    ['if("a", 1, 2)', 'if'],
    ['ifs(true, 1)', 'ifs'],
    ['pi(1)', 'pi'],
    ['add(1)', 'add'],
    ['unheardOf(1)', 'unheardOf'],
    ['current', 'current'],
    ['1e999', '1e999'],
    ['"open', '"open'],
    ['1 +', 'end of the formula'],
    ['', 'end of the formula'],
    ['1 = 1', '='],
  ])('has a reason that names the part of %s', (source, part) => {
    expect(parts(source)).toEqual([part]);
  });

  it('lists every reason once', () => {
    expect(parts('round(1) + round(2) + ln(prop("Total"))')).toEqual([
      'round',
      'prop("Total")',
      'ln',
    ]);
  });
});

describe('limits', () => {
  const nest = (levels: number): string => `${'('.repeat(levels)}1${')'.repeat(levels)}`;

  it('allows 100 levels of nesting and has a reason for more', () => {
    expect(translate(nest(100))).toBe('1');
    for (const source of [nest(101), nest(1000), '-'.repeat(1000), 'abs('.repeat(1000)]) {
      expect(parts(source)).toEqual(['nesting']);
    }
    // The dots of methods are not nested, but the calls they become are.
    expect(parts(`"a"${'.trim()'.repeat(101)}`)).toEqual(['nesting']);
  });

  it.each<[string, (levels: number) => string]>([
    ['the right side of +', (levels) => `${'1 + ('.repeat(levels)}1 + 1${')'.repeat(levels)}`],
    ['add()', (levels) => `${'add(1, '.repeat(levels)}1${')'.repeat(levels)}`],
    ['the right side of ^', (levels) => `${'1 ^ '.repeat(levels)}1`],
    ['not', (levels) => `${'not '.repeat(levels)}true`],
    ['the results of ? :', (levels) => `${'true ? 1 : '.repeat(levels)}1`],
    ['if()', (levels) => `${'if(true, 1, '.repeat(levels)}1${')'.repeat(levels)}`],
    ['ifs()', (levels) => `${'ifs(true, 1, '.repeat(levels)}1${')'.repeat(levels)}`],
    ['methods', (levels) => `"a"${'.trim()'.repeat(levels)}`],
  ])('counts the levels of %s', (_name, nested) => {
    expect(parts(nested(100))).toEqual([]);
    expect(parts(nested(101))).toEqual(['nesting']);
  });

  it('does not count a long chain or many arguments as nesting, as in NotNote', () => {
    const readme = new URL('../../db-engine/src/formula/README.md', import.meta.url);
    expect(readFileSync(readme, 'utf8')).toContain(
      'A long chain such as `a + b + c` is not nested.',
    );
    const ifs = `ifs(${'true, 1, '.repeat(500)}2)`;
    expect(translate(ifs)).toBe(ifs);
    expect(translate(`true${' and true'.repeat(500)}`)).toBe(`true${' and true'.repeat(500)}`);
  });

  it('reads 10,000 characters and has a reason for more', () => {
    const sum = `1${'+1'.repeat(4999)}`;
    expect(parts(`${sum} `)).not.toEqual([]);
    expect(translate(`${'1+'.repeat(2000)}1`)).toBe(`${'1 + '.repeat(2000)}1`);
    expect(parts(`"${'a'.repeat(9998)}"`)).toEqual([]);
    expect(parts(' '.repeat(10_001))).toHaveLength(1);
    for (const piece of ['{{', '/*', '"', '\\', 'a.', '{{notion:block_property:x}}', '[']) {
      expect(parts(piece.repeat(10_000).slice(0, 10_000)).length).toBeGreaterThan(0);
    }
  });

  it.each([
    ['{{notion:block_property:a}}', '{{notion:block_property:a}}', 'not expected'],
    ['{{notion:block_property:n1}}', 'notion:block_property:n1', 'not expected'],
    ['{{notion:block_property:n1}', '{{notion:block_property:n1}', 'is missing'],
    ['[', 'nesting', 'more than 100 levels'],
    ['[1, ', 'nesting', 'more than 100 levels'],
  ])('has a reason and never throws for a long text of %s', (piece, part, message) => {
    const source = piece.repeat(Math.floor(10_000 / piece.length));
    const result = translateNotionFormula(source, PROPERTIES);
    const reasons = result.ok ? [] : result.reasons;
    expect(reasons.some((reason) => reason.part.startsWith(part))).toBe(true);
    expect(reasons.some((reason) => reason.message.includes(message))).toBe(true);
  });

  it('translates a long text of references by ID', () => {
    const source = Array.from({ length: 300 }, () => '{{notion:block_property:n1}}').join(' + ');
    expect(translate(source)).toBe(Array.from({ length: 300 }, () => 'prop("Price")').join(' + '));
  });

  it('has a result for 2,000 random texts', () => {
    const PIECES =
      'prop("Price") prop("Name") prop("Done") {{notion:block_property:n1}} {{ }} " \\ ( ) ( ) [ ] , . ? : + - * / % ^ == != < >= ! && || not and or true if( empty( let( map( current round( dateAdd( format( 1 .5 "a" /* */ é 😀 \ud800 \0'.split(
        ' ',
      );
    let state = 446;
    const random = (limit: number): number => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      return Math.floor((state / 4_294_967_296) * limit);
    };
    let translated = 0;
    for (let round = 0; round < 2000; round += 1) {
      const source = Array.from({ length: 1 + random(12) }, () => PIECES[random(PIECES.length)]);
      const result = translateNotionFormula(source.join(random(2) === 0 ? ' ' : ''), PROPERTIES);
      if (result.ok) translated += 1;
      else expect(result.reasons.every(({ part, message }) => part && message)).toBe(true);
    }
    expect(translated).toBeGreaterThan(20);
    expect(translated).toBeLessThan(1000);
  });
});

describe('planDatabaseSchema with formulas', () => {
  const formula = (id: string, expression: string) => ({
    id,
    type: 'formula',
    formula: { expression },
  });

  it('plans a translated formula after the columns and keeps the others in skipped', () => {
    const plan = planDatabaseSchema({
      properties: {
        ' Sum ': formula('f1', 'prop("Price ") + {{notion:block_property:n%3A:x:y}}'),
        Rounded: formula('f2', 'round(prop("Price "))'),
        Owner: { id: 'p', type: 'people' },
        Nested: formula('f3', 'prop(" Sum ") * 2'),
        'Price ': { id: 'n', type: 'number' },
        Amount: { id: 'n%3A', type: 'number' },
        Task: { id: 'title', type: 'title' },
        Amount2: formula('f4', '1'),
        'Amount ': formula('f5', '1'),
      },
    });
    expect(plan.columns).toEqual([
      { sourceName: 'Task', name: 'Task', type: 'title' },
      { sourceName: 'Price ', name: 'Price', type: 'number' },
      { sourceName: 'Amount', name: 'Amount', type: 'number' },
      {
        sourceName: ' Sum ',
        name: 'Sum',
        type: 'formula',
        expression: 'prop("Price") + prop("Amount")',
      },
      { sourceName: 'Amount2', name: 'Amount2', type: 'formula', expression: '1' },
    ]);
    const reason = 'unsupported_type';
    const notionType = 'formula';
    const because = (part: string) => [{ part, message: expect.any(String) }];
    expect(plan.skipped).toEqual([
      { sourceName: 'Rounded', notionType, reason, formulaReasons: because('round') },
      { sourceName: 'Owner', notionType: 'people', reason },
      { sourceName: 'Nested', notionType, reason, formulaReasons: because('prop(" Sum ")') },
      {
        sourceName: 'Amount ',
        notionType,
        reason: 'duplicate_name',
        formulaReasons: because('prop("Amount ")'),
      },
    ]);
  });

  it('adds the reasons to every skipped formula with a text and to nothing else', () => {
    const { skipped } = planDatabaseSchema({
      properties: {
        Task: { type: 'title' },
        Owner: { type: 'people' },
        'Task ': formula('f1', '1'),
        'No text': { type: 'formula', formula: {} },
        Rounded: formula('f2', 'round(1.5)'),
        ' ': formula('f3', '1'),
        'Rounded ': formula('f4', 'let(a, 1, a) + prop("Owner")'),
      },
    });
    const fields = ['sourceName', 'notionType', 'reason'];
    expect(skipped.map((entry) => [entry.sourceName, Object.keys(entry)])).toEqual([
      ['Owner', fields],
      ['Task ', [...fields, 'formulaReasons']],
      ['No text', fields],
      ['Rounded', [...fields, 'formulaReasons']],
      [' ', [...fields, 'formulaReasons']],
      ['Rounded ', [...fields, 'formulaReasons']],
    ]);
    const named = skipped.flatMap((entry) =>
      'formulaReasons' in entry ? entry.formulaReasons.map(({ part }) => part) : [],
    );
    expect(named).toEqual(['prop("Task ")', 'round', 'prop(" ")', 'let', 'prop("Owner")']);
  });

  it('has no value to write to a row', () => {
    const { columns } = planDatabaseSchema({
      properties: { Task: { type: 'title' }, One: formula('f', '1') },
    });
    const page = {
      properties: {
        Task: { type: 'title', title: [] },
        One: { type: 'formula', formula: { type: 'number', number: 1 } },
      },
    };
    expect(columns).toHaveLength(2);
    expect(mapPageProperties(page, columns)).toEqual({
      values: new Map(),
      empty: ['Task'],
      missing: [],
      invalid: [],
      lossy: [],
    });
  });

  it('never takes the place of a column with values', () => {
    const numbers = Array.from({ length: 30 }, (_, index) => [`N${index}`, { type: 'number' }]);
    const plan = planDatabaseSchema({
      properties: {
        Sum: formula('f', 'prop("N0") + 1'),
        Late: formula('g', 'prop("N29") + 1'),
        Task: { type: 'title' },
        ...Object.fromEntries(numbers),
      },
    });
    expect(plan.columns).toHaveLength(30);
    expect(plan.columns.every(({ type }) => type !== 'formula')).toBe(true);
    expect(plan.skipped).toMatchObject([
      { sourceName: 'Sum', reason: 'column_limit', formulaReasons: [{ part: 'prop("Sum")' }] },
      { sourceName: 'Late', reason: 'unsupported_type', formulaReasons: [{ part: 'prop("N29")' }] },
      { sourceName: 'N29', reason: 'column_limit' },
    ]);
  });
});
