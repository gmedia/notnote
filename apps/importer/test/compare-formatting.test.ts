import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const PLAN_ID = '11112222333344445555666677778888';
const OLD_ID = '22223333444455556666777788889999';
const BUDGET_ID = '33334444555566667777888899990000';
const NOTES_ID = '44445555666677778888999900001111';
const KEEP_ID = '55556666777788889999000011112222';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const CALL_ID = '99998888777766665555444433332222';
const HOME = `Home ${HOME_ID}.html`;
const PLAN = `Plan ${PLAN_ID}.html`;
const OLD = `Old ${OLD_ID}.html`;
const BUDGET = `Budget ${BUDGET_ID}.html`;
const NOTES = `Notes ${NOTES_ID}.html`;
const KEEP = `Keep ${KEEP_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const TIME_LIMIT_MS = 2000;

const OLD_EXAMPLE: Files = {
  [HOME]: '<title>Home</title><strong>a</strong><mark class="highlight-pink">b</mark>',
  [PLAN]: '<title>Plan</title><em>x</em>',
  [OLD]: '<title>Old</title><u>gone</u>',
  [KEEP]: '<title>Keep</title><p>same</p>',
  [NOTES]: '<title>Notes</title><s>a</s><code>b</code><mark class="highlight-blue">c</mark>',
};
const NEW_EXAMPLE: Files = {
  [BUDGET]:
    '<title>Budget</title><strong>x</strong><strong>y</strong><span data-color="red">z</span>',
  [HOME]: '<title>Home</title><em>a</em><span data-color="red">b</span>',
  [`Roadmap ${PLAN_ID}.html`]: '<title>Roadmap</title><em>x</em>',
  [KEEP]: '<title>Keep</title><p>same</p>',
  [NOTES]: '<title>Notes</title><s>a</s><del>b</del><code>c</code>',
};

interface JsonValueChange {
  name: string;
  previous: number;
  current: number;
}

interface JsonFormattingDiff {
  marks: JsonValueChange[];
  colors: JsonValueChange[];
}

interface JsonPage {
  change: string;
  title: string;
  previousTitle: string | null;
  id: string;
  formatting: JsonFormattingDiff;
}

interface JsonComparison {
  pages: JsonPage[];
  unchanged: number;
}

interface JsonFormatting {
  bold: number;
  italic: number;
  strikethrough: number;
  underline: number;
  code: number;
  colors: { name: string; count: number }[];
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-compare-formatting-'));
  cleanups.push(() => rmSync(parent, { recursive: true }));
  return join(parent, name);
}

function writeFolder(files: Files): string {
  const folder = newPath('export');
  mkdirSync(folder);
  for (const [name, content] of Object.entries(files)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return folder;
}

function writeZip(entries: readonly ZipEntry[]): string {
  const file = newPath('export.zip');
  writeFileSync(file, buildZip(entries));
  return file;
}

function writeFullZip(files: Files): string {
  return writeZip(entriesOf(files));
}

function writeZipWithPart(files: Files): string {
  return writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]);
}

function run(...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(argv, {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });
  return { exitCode, stdout, stderr };
}

function printed(value: object, exitCode = 0) {
  return { exitCode, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };
}

function changeLine(
  change: 'Added' | 'Removed' | 'Changed',
  title: string,
  id: string,
  previousTitle?: string,
): string {
  const was = previousTitle === undefined ? '' : ` (was: ${previousTitle})`;
  return `${change}: ${title} -> https://app.notion.com/p/${id}${was}`;
}

function totalLines(added: number, removed: number, changed: number, unchanged: number): string {
  return (
    `Added:        ${added}\n` +
    `Removed:      ${removed}\n` +
    `Changed:      ${changed}\n` +
    `Unchanged:    ${unchanged}\n`
  );
}

function textOf(lines: readonly string[], totals: string): string {
  return `${lines.length === 0 ? '' : `${lines.join('\n')}\n\n`}${totals}`;
}

function value(name: string, previous: number, current: number): JsonValueChange {
  return { name, previous, current };
}

function jsonPage(
  change: string,
  title: string,
  previousTitle: string | null,
  id: string,
  marks: JsonValueChange[],
  colors: JsonValueChange[],
): JsonPage {
  return { change, title, previousTitle, id, formatting: { marks, colors } };
}

const EXAMPLE_JSON: JsonComparison = {
  pages: [
    jsonPage('added', 'Budget', null, BUDGET_ID, [value('bold', 0, 2)], [value('red', 0, 1)]),
    jsonPage('removed', 'Old', null, OLD_ID, [value('underline', 1, 0)], []),
    jsonPage(
      'changed',
      'Home',
      null,
      HOME_ID,
      [value('bold', 1, 0), value('italic', 0, 1)],
      [value('pink', 1, 0), value('red', 0, 1)],
    ),
    jsonPage('changed', 'Roadmap', 'Plan', PLAN_ID, [], []),
    jsonPage(
      'changed',
      'Notes',
      null,
      NOTES_ID,
      [value('strikethrough', 1, 2)],
      [value('blue', 1, 0)],
    ),
  ],
  unchanged: 1,
};

const EXAMPLE_TEXT = textOf(
  [
    changeLine('Added', 'Budget', BUDGET_ID),
    '  Bold: 0 -> 2',
    '  Color red: 0 -> 1',
    changeLine('Removed', 'Old', OLD_ID),
    '  Underline: 1 -> 0',
    changeLine('Changed', 'Home', HOME_ID),
    '  Bold: 1 -> 0',
    '  Italic: 0 -> 1',
    '  Color pink: 1 -> 0',
    '  Color red: 0 -> 1',
    changeLine('Changed', 'Roadmap', PLAN_ID, 'Plan'),
    changeLine('Changed', 'Notes', NOTES_ID),
    '  Strikethrough: 1 -> 2',
    '  Color blue: 1 -> 0',
  ],
  totalLines(1, 1, 3, 1),
);

describe('the example', () => {
  it.each<[string, (files: Files) => string, (files: Files) => string]>([
    ['two folders', writeFolder, writeFolder],
    ['two ZIP files', writeFullZip, writeFullZip],
    ['a folder and a ZIP with a part', writeFolder, writeZipWithPart],
    ['a ZIP with a part and a folder', writeZipWithPart, writeFolder],
  ])('is printed as text and as JSON, for %s', (_case, writeOld, writeNew) => {
    const paths = [writeOld(OLD_EXAMPLE), writeNew(NEW_EXAMPLE)];
    const expected = printed(EXAMPLE_JSON);

    expect(run('compare-formatting', ...paths)).toEqual({
      exitCode: 0,
      stdout: EXAMPLE_TEXT,
      stderr: '',
    });
    expect(run('compare-formatting', ...paths, '--json')).toEqual(expected);
    expect(run('compare-formatting', '--json', ...paths)).toEqual(expected);
    expect(run('compare-formatting', paths[0] ?? '', '--json', paths[1] ?? '')).toEqual(expected);
    expect(run('compare-formatting', '--json', ...paths, '--json')).toEqual(expected);
    expect(run('compare-formatting', ...paths, '--json', '--json')).toEqual(expected);
  });

  it('prints the JSON keys in the documented order', () => {
    const oldFolder = writeFolder({ [KEEP]: '<title>Keep</title><p>same</p>' });
    const newFolder = writeFolder({
      [KEEP]: '<title>Keep</title><p>same</p>',
      [BUDGET]:
        '<title>Budget</title><strong>x</strong><strong>y</strong><span data-color="red">z</span>',
    });
    const result = run('compare-formatting', oldFolder, newFolder, '--json');
    const keys = [
      ...result.stdout.matchAll(
        /^\s+"(pages|change|title|previousTitle|id|formatting|marks|colors|name|previous|current|unchanged)":/gm,
      ),
    ].map(([, key]) => key);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(keys).toEqual([
      'pages',
      'change',
      'title',
      'previousTitle',
      'id',
      'formatting',
      'marks',
      'name',
      'previous',
      'current',
      'colors',
      'name',
      'previous',
      'current',
      'unchanged',
    ]);
  });
});

describe('the list', () => {
  const page = (letter: string) => `${letter.repeat(32)}.html`;
  const id = (letter: string) => letter.repeat(32);

  it('has added, removed and changed pages, each in the order of lower-case IDs', () => {
    const oldFiles = {
      [`Z ${page('1')}`]: '<strong>x</strong>',
      [`a/Y ${page('2')}`]: '<em>x</em>',
      [`b ${page('3')}`]: '<u>x</u>',
      [`a/c ${page('4')}`]: '<s>x</s>',
      [`a ${page('5')}`]: '<code>x</code>',
      [`m ${page('6')}`]: '<p>same</p>',
    };
    const newFiles = {
      [`x/k ${page('7')}`]: '<strong>x</strong>',
      [`k ${page('8')}`]: '<em>x</em>',
      [`B ${page('9')}`]: '<mark class="highlight-pink">x</mark>',
      [`c/Z ${page('1')}`]: '<em>x</em>',
      [`b/Y ${page('2')}`]: '<strong>x</strong>',
      [`m ${page('6')}`]: '<p>same</p>',
    };
    const paths = [writeFolder(oldFiles), writeFolder(newFiles)];
    const expectedJson: JsonComparison = {
      pages: [
        jsonPage('added', 'k', null, id('7'), [value('bold', 0, 1)], []),
        jsonPage('added', 'k', null, id('8'), [value('italic', 0, 1)], []),
        jsonPage('added', 'B', null, id('9'), [], [value('pink', 0, 1)]),
        jsonPage('removed', 'b', null, id('3'), [value('underline', 1, 0)], []),
        jsonPage('removed', 'c', null, id('4'), [value('strikethrough', 1, 0)], []),
        jsonPage('removed', 'a', null, id('5'), [value('code', 1, 0)], []),
        jsonPage('changed', 'Z', null, id('1'), [value('bold', 1, 0), value('italic', 0, 1)], []),
        jsonPage('changed', 'Y', null, id('2'), [value('bold', 0, 1), value('italic', 1, 0)], []),
      ],
      unchanged: 1,
    };
    const expectedText = textOf(
      [
        changeLine('Added', 'k', id('7')),
        '  Bold: 0 -> 1',
        changeLine('Added', 'k', id('8')),
        '  Italic: 0 -> 1',
        changeLine('Added', 'B', id('9')),
        '  Color pink: 0 -> 1',
        changeLine('Removed', 'b', id('3')),
        '  Underline: 1 -> 0',
        changeLine('Removed', 'c', id('4')),
        '  Strikethrough: 1 -> 0',
        changeLine('Removed', 'a', id('5')),
        '  Code: 1 -> 0',
        changeLine('Changed', 'Z', id('1')),
        '  Bold: 1 -> 0',
        '  Italic: 0 -> 1',
        changeLine('Changed', 'Y', id('2')),
        '  Bold: 0 -> 1',
        '  Italic: 1 -> 0',
      ],
      totalLines(3, 3, 2, 1),
    );

    expect(run('compare-formatting', ...paths)).toEqual({
      exitCode: 0,
      stdout: expectedText,
      stderr: '',
    });
    expect(run('compare-formatting', ...paths, '--json')).toEqual(printed(expectedJson));
  });

  it('matches IDs in any case, includes row pages and leaves out non-page files', () => {
    const others = (content: string) => ({
      [`Tasks ${TASKS_ID}.csv`]: `Name\n${content}\n`,
      [`Tasks ${TASKS_ID}.html`]: content,
      'index.html': content,
      [`${PLAN_ID}.html`]: content,
      [`__MACOSX/${PLAN}`]: content,
      [`Home/${PART}`]: content,
      'photo.png': content,
    });
    const row = `Tasks/Call ${CALL_ID}.html`;
    const oldFiles = {
      ...others('old'),
      [`Tasks ${id('A')}.HTML`]: '<strong>x</strong>',
      [HOME]: '<em>x</em>',
      [row]: '<u>x</u>',
    };
    const newFiles = {
      ...others('new'),
      [`Tasks ${id('a')}.html`]: '<em>x</em>',
      [row]: '<u>x</u>',
    };
    const expectedJson: JsonComparison = {
      pages: [
        jsonPage('removed', 'Home', null, HOME_ID, [value('italic', 1, 0)], []),
        jsonPage(
          'changed',
          'Tasks',
          null,
          id('a'),
          [value('bold', 1, 0), value('italic', 0, 1)],
          [],
        ),
      ],
      unchanged: 1,
    };

    expect(
      run('compare-formatting', writeFolder(oldFiles), writeFolder(newFiles), '--json'),
    ).toEqual(printed(expectedJson));
  });

  it('does not compare the folder of a page', () => {
    const oldFolder = writeFolder({ [HOME]: '<strong>x</strong>', [PLAN]: '<em>y</em>' });
    const newFolder = writeFolder({
      [`a/b/${HOME}`]: '<strong>x</strong>',
      [PLAN]: '<em>y</em>',
    });

    expect(run('compare-formatting', oldFolder, newFolder)).toEqual({
      exitCode: 0,
      stdout: totalLines(0, 0, 0, 2),
      stderr: '',
    });
    expect(run('compare-formatting', oldFolder, newFolder, '--json')).toEqual(
      printed({ pages: [], unchanged: 2 }),
    );
  });

  it.each<[string, (files: Files) => string]>([
    ['a folder', writeFolder],
    ['a ZIP', writeFullZip],
  ])('has only the totals for %s that is given twice', (_case, write) => {
    const path = write(OLD_EXAMPLE);

    expect(run('compare-formatting', path, path)).toEqual({
      exitCode: 0,
      stdout: totalLines(0, 0, 0, 5),
      stderr: '',
    });
    expect(run('compare-formatting', path, path, '--json')).toEqual(
      printed({ pages: [], unchanged: 5 }),
    );
  });

  it('prints only zero totals for an export with no pages', () => {
    const files: Files = {
      [`Tasks ${TASKS_ID}.csv`]: 'Name\n',
      [`Tasks ${TASKS_ID}.html`]: '<title>Tasks</title><strong>x</strong>',
    };
    const paths = [writeFolder(files), writeFolder(files)];

    expect(run('compare-formatting', ...paths)).toEqual({
      exitCode: 0,
      stdout: totalLines(0, 0, 0, 0),
      stderr: '',
    });
    expect(run('compare-formatting', ...paths, '--json')).toEqual(
      printed({ pages: [], unchanged: 0 }),
    );
  });
});

describe('duplicate page files', () => {
  const pair = (first: string, second: string): Files => ({
    [`a/${HOME}`]: first,
    [`b/${HOME}`]: second,
  });
  const ONE = '<title>One</title><strong>x</strong>';
  const TWO = '<title>Two</title><em>x</em>';
  const THREE = '<title>Three</title><strong>x</strong>';

  it.each<[string, Files, Files]>([
    ['the same contents', pair(ONE, TWO), pair(ONE, TWO)],
    ['the same contents in another order', pair(ONE, TWO), pair(TWO, ONE)],
    ['one copy less', pair(ONE, ONE), { [HOME]: ONE }],
    ['one copy more', { [HOME]: ONE }, pair(ONE, ONE)],
  ])('is one unchanged page with %s', (_case, oldFiles, newFiles) => {
    const paths = [writeFolder(oldFiles), writeFolder(newFiles)];

    expect(run('compare-formatting', ...paths)).toEqual({
      exitCode: 0,
      stdout: totalLines(0, 0, 0, 1),
      stderr: '',
    });
    expect(run('compare-formatting', ...paths, '--json')).toEqual(
      printed({ pages: [], unchanged: 1 }),
    );
  });

  it.each<[string, Files, Files, JsonPage]>([
    [
      'another first',
      pair(ONE, TWO),
      pair(THREE, TWO),
      jsonPage('changed', 'Three', 'One', HOME_ID, [], []),
    ],
    [
      'another second',
      pair(ONE, TWO),
      pair(ONE, THREE),
      jsonPage('changed', 'One', null, HOME_ID, [value('bold', 1, 2), value('italic', 1, 0)], []),
    ],
    [
      'one content less',
      pair(ONE, TWO),
      pair(ONE, ONE),
      jsonPage('changed', 'One', null, HOME_ID, [value('italic', 1, 0)], []),
    ],
    [
      'one content more',
      { [HOME]: TWO },
      pair(ONE, TWO),
      jsonPage('changed', 'One', 'Two', HOME_ID, [value('bold', 0, 1)], []),
    ],
    [
      'no old page',
      { [PLAN]: '<title>Plan</title>' },
      { [PLAN]: '<title>Plan</title>', ...pair(ONE, TWO) },
      jsonPage('added', 'One', null, HOME_ID, [value('bold', 0, 1), value('italic', 0, 1)], []),
    ],
    [
      'no new page',
      { [PLAN]: '<title>Plan</title>', ...pair(TWO, ONE) },
      { [PLAN]: '<title>Plan</title>' },
      jsonPage('removed', 'Two', null, HOME_ID, [value('bold', 1, 0), value('italic', 1, 0)], []),
    ],
  ])(
    'is one page with the first title and sorted versions with %s',
    (_case, oldFiles, newFiles, page) => {
      const paths = [writeFolder(oldFiles), writeFolder(newFiles)];
      const expected = {
        pages: [page],
        unchanged: PLAN in oldFiles && PLAN in newFiles ? 1 : 0,
      };

      expect(run('compare-formatting', ...paths, '--json')).toEqual(printed(expected));
    },
  );
});

describe('formatting changes', () => {
  function compareHtml(one: string, other: string): JsonComparison {
    const result = run(
      'compare-formatting',
      writeFolder({ [HOME]: one }),
      writeFolder({ [HOME]: other }),
      '--json',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    return JSON.parse(result.stdout) as JsonComparison;
  }

  it('has empty arrays for a title-only change through the file name', () => {
    const oldFolder = writeFolder({ [`Old ${HOME_ID}.html`]: '<p>x</p>' });
    const newFolder = writeFolder({ [`New ${HOME_ID}.html`]: '<p>x</p>' });
    const expected = {
      pages: [jsonPage('changed', 'New', 'Old', HOME_ID, [], [])],
      unchanged: 0,
    };

    expect(run('compare-formatting', oldFolder, newFolder, '--json')).toEqual(printed(expected));
    expect(run('compare-formatting', oldFolder, newFolder)).toEqual({
      exitCode: 0,
      stdout: textOf([changeLine('Changed', 'New', HOME_ID, 'Old')], totalLines(0, 0, 1, 0)),
      stderr: '',
    });
  });

  it('reports a changed <title> as a title change with empty arrays', () => {
    const result = compareHtml('<title>Old</title><p>x</p>', '<title>New</title><p>x</p>');

    expect(result).toEqual({
      pages: [jsonPage('changed', 'New', 'Old', HOME_ID, [], [])],
      unchanged: 0,
    });
  });

  it('prints a page with no formatting as a page line without details', () => {
    const oldFolder = writeFolder({ [HOME]: '<p>plain</p>' });
    const newFolder = writeFolder({ [HOME]: '<p>plain</p>', [PLAN]: '<p>plain</p>' });
    const added = {
      pages: [jsonPage('added', 'Plan', null, PLAN_ID, [], [])],
      unchanged: 1,
    };

    expect(run('compare-formatting', oldFolder, newFolder, '--json')).toEqual(printed(added));
    expect(run('compare-formatting', oldFolder, newFolder)).toEqual({
      exitCode: 0,
      stdout: textOf([changeLine('Added', 'Plan', PLAN_ID)], totalLines(1, 0, 0, 1)),
      stderr: '',
    });

    const removed = {
      pages: [jsonPage('removed', 'Plan', null, PLAN_ID, [], [])],
      unchanged: 1,
    };
    expect(run('compare-formatting', newFolder, oldFolder, '--json')).toEqual(printed(removed));
  });

  it('prints marks in canonical order and colors sorted by UTF-16 name', () => {
    const oldFolder = writeFolder({ [KEEP]: '<p>same</p>' });
    const newFolder = writeFolder({
      [KEEP]: '<p>same</p>',
      [HOME]:
        '<title>Home</title><em>a</em><code>b</code><strong>c</strong><u>d</u><del>e</del>' +
        '<mark class="highlight-pink">f</mark><mark class="highlight-B">g</mark>' +
        '<mark class="highlight-a">h</mark><mark class="highlight-A">i</mark>',
    });

    expect(run('compare-formatting', oldFolder, newFolder)).toEqual({
      exitCode: 0,
      stdout: textOf(
        [
          changeLine('Added', 'Home', HOME_ID),
          '  Bold: 0 -> 1',
          '  Italic: 0 -> 1',
          '  Strikethrough: 0 -> 1',
          '  Underline: 0 -> 1',
          '  Code: 0 -> 1',
          '  Color A: 0 -> 1',
          '  Color B: 0 -> 1',
          '  Color a: 0 -> 1',
          '  Color pink: 0 -> 1',
        ],
        totalLines(1, 0, 0, 1),
      ),
      stderr: '',
    });
  });
});

describe('formatting counts', () => {
  const COMPLEX_HTML = [
    '<title>Home</title>',
    '<strong>a</strong><em>b</em><s>c</s><del>d</del><u>e</u><code>f</code>',
    '<strong><strong>x</strong></strong><em><em>y</em></em><u/><code/>',
    '<pre><strong>ignored</strong><mark class="highlight-pink">ignored</mark></pre>',
    '<!-- <strong>ignored</strong> -->',
    '<style><em>ignored</em></style>',
    '<script><u>ignored</u></script>',
    '<textarea><del>ignored</del></textarea>',
    '<link href="x"><em>ignored</em></link>',
    '<mark class="highlight-pink">a</mark>',
    '<mark class="note highlight-red highlight-blue">b</mark>',
    '<mark class="highlight-&#112;ink">c</mark>',
    '<mark class="highlight-a&#32;b">d</mark>',
    '<mark class="highlight-a&amp;lt;b">e</mark>',
    '<mark class="highlight-default">f</mark>',
    '<mark class="highlight-">g</mark>',
    '<mark class="highlight-Pink">h</mark>',
    '<span data-color="re&#100;">i</span>',
    '<span data-color="blue">j</span>',
    '<span data-color="default">k</span>',
    '<span data-color="default_background">l</span>',
    '<span data-color="">m</span>',
    '<span data-color>n</span>',
    '<span class="highlight-pink">o</span>',
    '<mark class="highlight-b">p</mark><mark class="highlight-A">q</mark>' +
      '<mark class="highlight-aa">r</mark><mark class="highlight-B">s</mark>' +
      '<mark class="highlight-a">t</mark><mark class="highlight-\u00e9">u</mark>' +
      '<mark class="highlight-A">v</mark>',
  ].join('');

  it('matches formatting for marks, colors, ignored contexts, decoding and sorting', () => {
    const oldFolder = writeFolder({ [KEEP]: '<title>Keep</title><p>plain</p>' });
    const newFolder = writeFolder({
      [KEEP]: '<title>Keep</title><p>plain</p>',
      [HOME]: COMPLEX_HTML,
    });
    const formattingResult = run('formatting', newFolder, '--json');

    expect({ exitCode: formattingResult.exitCode, stderr: formattingResult.stderr }).toEqual({
      exitCode: 0,
      stderr: '',
    });
    const formattingPages = JSON.parse(formattingResult.stdout) as {
      pages: { id: string; formatting: JsonFormatting }[];
    };
    const counts = formattingPages.pages.find(({ id }) => id === HOME_ID)?.formatting;
    if (counts === undefined) {
      throw new Error('formatting did not list Home');
    }

    expect(counts.bold).toBe(3);
    expect(counts.italic).toBe(3);
    expect(counts.strikethrough).toBe(2);
    expect(counts.underline).toBe(2);
    expect(counts.code).toBe(2);
    expect(counts.colors).toEqual([
      { name: 'A', count: 2 },
      { name: 'B', count: 1 },
      { name: 'Pink', count: 1 },
      { name: 'a', count: 2 },
      { name: 'a&lt;b', count: 1 },
      { name: 'aa', count: 1 },
      { name: 'b', count: 1 },
      { name: 'blue', count: 1 },
      { name: 'pink', count: 2 },
      { name: 'red', count: 2 },
      { name: '\u00e9', count: 1 },
    ]);

    const markNames = ['bold', 'italic', 'strikethrough', 'underline', 'code'] as const;
    const expectedMarks = markNames
      .filter((name) => counts[name] > 0)
      .map((name) => value(name, 0, counts[name]));
    const expectedColors = counts.colors.map(({ name, count }) => value(name, 0, count));
    const added = run('compare-formatting', oldFolder, newFolder, '--json');

    expect(added).toEqual(
      printed({
        pages: [jsonPage('added', 'Home', null, HOME_ID, expectedMarks, expectedColors)],
        unchanged: 1,
      }),
    );

    const removed = run('compare-formatting', newFolder, oldFolder, '--json');
    const expectedRemovedMarks = markNames
      .filter((name) => counts[name] > 0)
      .map((name) => value(name, counts[name], 0));
    const expectedRemovedColors = counts.colors.map(({ name, count }) => value(name, count, 0));

    expect(removed).toEqual(
      printed({
        pages: [
          jsonPage('removed', 'Home', null, HOME_ID, expectedRemovedMarks, expectedRemovedColors),
        ],
        unchanged: 1,
      }),
    );
  });
});

describe('privacy', () => {
  it('never prints SECRET from body text, links, attributes or attachments', () => {
    const page = (color: string, suffix: string) =>
      `<title>Home</title><body>` +
      `<p>SECRET</p>` +
      `<a href="https://example.com/SECRET_${suffix}">SECRET</a>` +
      `<span title="SECRET_${suffix}" id="SECRET_${suffix}" class="SECRET_${suffix}">SECRET</span>` +
      `<img alt="SECRET_${suffix}" src="SECRET_${suffix}.png">` +
      `<mark class="highlight-${color} SECRET_${suffix}">x</mark>` +
      `<span data-color="${color}" id="SECRET_${suffix}">y</span>` +
      `</body>`;
    const oldFolder = writeFolder({
      [HOME]: page('pink', 'one'),
      [PLAN]: '<title>Plan</title><p>Stable</p>',
      [`Tasks ${TASKS_ID}.csv`]: 'Name\nSECRET_CSV_ONE\n',
      [`Tasks ${TASKS_ID}.html`]: '<title>Tasks</title>',
      [`Tasks/Row ${CALL_ID}.html`]: '<title>Row</title><p>SECRET_ROW</p>',
      'SECRET_ATTACHMENT_ONE.png': 'SECRET',
    });
    const newFolder = writeFolder({
      [HOME]: page('red', 'two'),
      [PLAN]: '<title>Plan</title><p>Stable</p>',
      [`Tasks ${TASKS_ID}.csv`]: 'Name\nSECRET_CSV_TWO\n',
      [`Tasks ${TASKS_ID}.html`]: '<title>Tasks 2</title>',
      [`Tasks/Row ${CALL_ID}.html`]: '<title>Row</title><p>SECRET_ROW</p>',
      'SECRET_ATTACHMENT_TWO.png': 'SECRET',
    });

    for (const flags of [[], ['--json'], ['--json', '--json']]) {
      const result = run('compare-formatting', ...flags, oldFolder, newFolder);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).not.toContain('SECRET');
      expect(result.stderr).not.toContain('SECRET');
      expect(result.stdout).toContain('Home');
    }
    expect(run('compare-formatting', oldFolder, newFolder)).toEqual({
      exitCode: 0,
      stdout: textOf(
        [changeLine('Changed', 'Home', HOME_ID), '  Color pink: 2 -> 0', '  Color red: 0 -> 2'],
        totalLines(0, 0, 1, 2),
      ),
      stderr: '',
    });
    expect(run('compare-formatting', oldFolder, newFolder, '--json')).toEqual(
      printed({
        pages: [
          jsonPage('changed', 'Home', null, HOME_ID, [], [value('pink', 2, 0), value('red', 0, 2)]),
        ],
        unchanged: 2,
      }),
    );
  });

  it('prints an unknown color name such as SECRET_COLOR exactly', () => {
    const oldFolder = writeFolder({ [KEEP]: '<title>Keep</title><p>same</p>' });
    const newFolder = writeFolder({
      [KEEP]: '<title>Keep</title><p>same</p>',
      [HOME]: '<title>Home</title><mark class="highlight-SECRET_COLOR">x</mark>',
    });

    expect(run('compare-formatting', oldFolder, newFolder)).toEqual({
      exitCode: 0,
      stdout: textOf(
        [changeLine('Added', 'Home', HOME_ID), '  Color SECRET_COLOR: 0 -> 1'],
        totalLines(1, 0, 0, 1),
      ),
      stderr: '',
    });
    expect(run('compare-formatting', oldFolder, newFolder, '--json')).toEqual(
      printed({
        pages: [jsonPage('added', 'Home', null, HOME_ID, [], [value('SECRET_COLOR', 0, 1)])],
        unchanged: 1,
      }),
    );
  });
});

describe('control characters', () => {
  it('are escaped in text and JSON for titles, previous titles and color names', () => {
    const oldFolder = writeFolder({
      [HOME]:
        '<title>a\u001b[31m\nb&#27;</title><mark class="highlight-c&#x1b;olor&#x9b;">x</mark>',
      [`c\u0007 ${PLAN_ID}.html`]: '',
    });
    const newFolder = writeFolder({
      [HOME]: '<title>d\u001b[32m\ne&#x9b;\u007f</title><span data-color="red&#x1b;">y</span>',
    });
    const text = run('compare-formatting', oldFolder, newFolder);
    const json = run('compare-formatting', oldFolder, newFolder, '--json');
    const oldTitle = 'a\u001b[31m\nb\u001b';
    const newTitle = 'd\u001b[32m\ne\u009b\u007f';

    expect(text.exitCode).toBe(0);
    expect(text.stderr).toBe('');
    expect(text.stdout).toContain('Removed: c\\u0007 -> ');
    expect(text.stdout).toContain(
      `Changed: d\\u001b[32m\\u000ae\\u009b\\u007f -> https://app.notion.com/p/${HOME_ID} (was: a\\u001b[31m\\u000ab\\u001b)\n`,
    );
    expect(text.stdout).toContain('  Color c\\u001bolor\\u009b: 1 -> 0\n');
    expect(text.stdout).toContain('  Color red\\u001b: 0 -> 1\n');
    expect(text.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);

    expect({ exitCode: json.exitCode, stderr: json.stderr }).toEqual({
      exitCode: 0,
      stderr: '',
    });
    expect(JSON.parse(json.stdout)).toEqual({
      pages: [
        jsonPage('removed', 'c\u0007', null, PLAN_ID, [], []),
        jsonPage(
          'changed',
          newTitle,
          oldTitle,
          HOME_ID,
          [],
          [value('c\u001bolor\u009b', 1, 0), value('red\u001b', 0, 1)],
        ),
      ],
      unchanged: 0,
    });
    expect(json.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect(json.stdout).toContain('\\u001b');
    expect(json.stdout).toContain('\\u009b');
    expect(json.stdout).toContain('\\u007f');
  });
});

describe('errors', () => {
  it.each<[string, (path: string) => string[]]>([
    ['no path', () => []],
    ['one path', (path) => [path]],
    ['an empty old path', (path) => ['', path]],
    ['an empty new path', (path) => [path, '']],
    ['three paths', (path) => [path, path, path]],
    ['two paths and an empty one', (path) => [path, path, '']],
    ['two paths and an unknown option', (path) => [path, path, '--jsn']],
    ['one path and an unknown option', (path) => [path, '--jsn']],
    ['an unknown option and one path', (path) => ['--jsn', path]],
  ])('print the help text for %s', (_case, prepare) => {
    const args = prepare(writeFolder(OLD_EXAMPLE));
    const result = { exitCode: 1, stdout: '', stderr: `${usage()}\n` };

    expect(run('compare-formatting', ...args)).toEqual(result);
    expect(run('compare-formatting', ...args, '--json')).toEqual(result);
    expect(run('compare-formatting', '--json', ...args)).toEqual(result);
  });

  it('prints usage for --json alone', () => {
    expect(run('compare-formatting', '--json')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `${usage()}\n`,
    });
  });

  it('rejects a manifest .json file as not a folder', () => {
    const manifest = newPath('manifest.json');
    writeFileSync(manifest, '{}');
    const good = writeFolder(OLD_EXAMPLE);

    expect(run('compare-formatting', manifest, good)).toEqual(
      run('compare-content', manifest, good),
    );
    expect(run('compare-formatting', manifest, good)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Cannot inspect ${manifest}: it is not a folder\n`,
    });
  });

  const PROBLEMS: [string, () => string, RegExp][] = [
    [
      'a path that does not exist',
      () => join(writeFolder({}), 'no\npe'),
      /^Cannot inspect .+\\u000ape: it does not exist\n$/,
    ],
    ['an empty folder', () => writeFolder({}), /^No Notion page found in /],
    ['a Markdown export', () => writeFolder({ [`Home ${HOME_ID}.md`]: '' }), /Markdown export/],
    [
      'a damaged ZIP',
      () => {
        const path = newPath('export.zip');
        writeFileSync(path, buildZip(entriesOf(OLD_EXAMPLE)).subarray(0, -1));
        return path;
      },
      /incomplete or damaged, download it again\n$/,
    ],
    [
      'a page in a folder that cannot be read',
      () => {
        const folder = writeFolder(OLD_EXAMPLE);
        chmodSync(join(folder, PLAN), 0);
        return folder;
      },
      /^Cannot read Plan .+\.html: EACCES\n$/,
    ],
    [
      'a page in a ZIP with a wrong CRC-32',
      () => writeZip([...entriesOf({ [HOME]: '' }), { name: PLAN, content: 'x', checksum: 1 }]),
      /incomplete or damaged \(Plan .+\.html\), download it again\n$/,
    ],
  ];

  it.each(PROBLEMS)('match compare-content for %s, with and without --json', (_case, prepare) => {
    const bad = prepare();
    const good = writeFolder(OLD_EXAMPLE);

    expect(run('compare-formatting', bad, good)).toEqual(run('compare-content', bad, good));
    expect(run('compare-formatting', good, bad)).toEqual(run('compare-content', good, bad));
    for (const flags of [[], ['--json']]) {
      const result = run('compare-formatting', ...flags, bad, good);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).not.toBe('');
    }
  });

  it.each(PROBLEMS)('report only the old export error for %s', (_case, prepare) => {
    const bad = prepare();
    const missing = join(writeFolder({}), 'missing');

    for (const flags of [[], ['--json']]) {
      expect(run('compare-formatting', ...flags, bad, missing)).toEqual(run('pages', bad));
      expect(run('compare-formatting', ...flags, missing, bad)).toEqual(run('pages', missing));
    }
  });

  const damagedPlan = { name: PLAN, content: '<title>Plan</title>', checksum: 1 };

  it.each<[string, ZipEntry[], string]>([
    ['a ZIP', [damagedPlan], PLAN],
    ['a part-ZIP', [{ name: PART, content: buildZip([damagedPlan]) }], `${PART}/${PLAN}`],
  ])('name a damaged page in %s, with and without --json', (_case, entries, name) => {
    const path = writeZip([{ name: HOME, content: '<title>Home</title>' }, ...entries]);
    const good = writeFolder(OLD_EXAMPLE);
    const expected = {
      exitCode: 1,
      stdout: '',
      stderr: `Cannot inspect ${path}: the file is incomplete or damaged (${name}), download it again\n`,
    };

    expect(run('compare-formatting', path, good)).toEqual(expected);
    expect(run('compare-formatting', path, good, '--json')).toEqual(expected);
    expect(run('compare-formatting', '--json', path, good)).toEqual(expected);
    expect(run('compare-formatting', good, path)).toEqual(expected);
    expect(run('compare-formatting', good, path, '--json')).toEqual(expected);
    expect(run('compare-formatting', path, good)).toEqual(run('compare-content', path, good));
  });
});

describe('formatting-only changes', () => {
  it('are reported here while compare-content sees no change', () => {
    const paths = [
      writeFolder({ [HOME]: '<title>Home</title><strong>a</strong>' }),
      writeFolder({ [HOME]: '<title>Home</title><em>a</em>' }),
    ];
    const formatting = run('compare-formatting', ...paths, '--json');
    const content = run('compare-content', ...paths, '--json');

    expect(formatting.exitCode).toBe(0);
    expect(content.exitCode).toBe(0);
    expect(JSON.parse(formatting.stdout)).toEqual({
      pages: [
        jsonPage(
          'changed',
          'Home',
          null,
          HOME_ID,
          [value('bold', 1, 0), value('italic', 0, 1)],
          [],
        ),
      ],
      unchanged: 0,
    });
    expect(JSON.parse(content.stdout)).toEqual({ pages: [], unchanged: 1 });
  });
});

describe('performance', () => {
  it('handles 100,000 formatting tags and a changed page under two seconds in text and JSON', () => {
    const big = `<title>Home</title>${'<strong>x</strong>'.repeat(100_000)}`;
    const oldFolder = writeFolder({
      [HOME]: big,
      [PLAN]: '<title>Plan</title><em>x</em>',
    });
    const newFolder = writeFolder({
      [HOME]: big,
      [PLAN]: '<title>Plan</title><strong>x</strong>',
    });
    const expectedText = textOf(
      [changeLine('Changed', 'Plan', PLAN_ID), '  Bold: 0 -> 1', '  Italic: 1 -> 0'],
      totalLines(0, 0, 1, 1),
    );

    const startedAt = performance.now();
    const text = run('compare-formatting', oldFolder, newFolder);
    expect(performance.now() - startedAt).toBeLessThan(TIME_LIMIT_MS);
    expect(text).toEqual({ exitCode: 0, stdout: expectedText, stderr: '' });

    const jsonStartedAt = performance.now();
    const json = run('compare-formatting', oldFolder, newFolder, '--json');
    expect(performance.now() - jsonStartedAt).toBeLessThan(TIME_LIMIT_MS);
    expect({ exitCode: json.exitCode, stderr: json.stderr }).toEqual({
      exitCode: 0,
      stderr: '',
    });
    expect(JSON.parse(json.stdout)).toEqual({
      pages: [
        jsonPage(
          'changed',
          'Plan',
          null,
          PLAN_ID,
          [value('bold', 0, 1), value('italic', 1, 0)],
          [],
        ),
      ],
      unchanged: 1,
    });
  });
});

describe('usage', () => {
  it('lists compare-formatting after compare-content, explains the paths and has no experimental note', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import compare-manifest <old> <new>\n' +
        '  notnote-import compare-content <old> <new>\n' +
        '  notnote-import compare-formatting <old> <new>\n' +
        '  notnote-import fidelity <folder>\n',
    );
    expect(stdout).toContain(
      '\nFor compare, compare-parents, compare-layout, compare-checksums, compare-content, compare-formatting, compare-block-types, compare-equations and compare-code-blocks, <old> and <new> are each a folder or a ZIP file, and the older export comes first.\n',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks or compare-code-blocks to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. ',
    );
    expect(stdout).not.toContain('compare-formatting is experimental');
    expect(stdout).toContain(
      '\ncompare-content is experimental: its name and output may change.\n',
    );
    expect(stdout).toContain('\ncontent is experimental: its name and output may change.\n');
  });
});
