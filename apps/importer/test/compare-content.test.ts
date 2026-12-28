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
const DUP_ID = '66667777888899990000111122223333';
const HOME = `Home ${HOME_ID}.html`;
const PLAN = `Plan ${PLAN_ID}.html`;
const OLD = `Old ${OLD_ID}.html`;
const BUDGET = `Budget ${BUDGET_ID}.html`;
const NOTES = `Notes ${NOTES_ID}.html`;
const KEEP = `Keep ${KEEP_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const MAX_LARGE_RUN_MS = 6_000;
const MAX_SCALING_RATIO = 40;

const OLD_EXAMPLE: Files = {
  [HOME]: '<title>Home</title><p>a</p><p>b</p>',
  [PLAN]: '<p>Ship</p>',
  [OLD]: '<title>Old</title><p>gone</p>',
  [NOTES]: '<title>Notes</title><p>a</p>',
  [KEEP]: '<title>Keep</title><p>same</p>',
};
const NEW_EXAMPLE: Files = {
  [BUDGET]: '<title>Budget</title><p>100</p>',
  [HOME]: '<title>Home</title><p>b</p><p>a</p>',
  [`Roadmap ${PLAN_ID}.html`]: '<p>Ship</p>',
  [NOTES]: '<title>Notes</title><p>b</p>',
  [KEEP]: '<title>Keep</title><p>same</p>',
};

type Piece = [kind: string, value: string];

interface JsonContentDiff {
  added: Piece[];
  removed: Piece[];
  reordered: boolean;
}

interface JsonPage {
  change: string;
  title: string;
  previousTitle: string | null;
  id: string;
  content: JsonContentDiff;
}

interface JsonComparison {
  pages: JsonPage[];
  unchanged: number;
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-compare-content-'));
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

function jsonPage(
  change: string,
  title: string,
  previousTitle: string | null,
  id: string,
  added: Piece[],
  removed: Piece[],
  reordered: boolean,
): JsonPage {
  return { change, title, previousTitle, id, content: { added, removed, reordered } };
}

const EXAMPLE_JSON: JsonComparison = {
  pages: [
    jsonPage(
      'added',
      'Budget',
      null,
      BUDGET_ID,
      [
        ['text', 'Budget'],
        ['text', '100'],
      ],
      [],
      false,
    ),
    jsonPage(
      'removed',
      'Old',
      null,
      OLD_ID,
      [],
      [
        ['text', 'Old'],
        ['text', 'gone'],
      ],
      false,
    ),
    jsonPage('changed', 'Home', null, HOME_ID, [], [], true),
    jsonPage('changed', 'Roadmap', 'Plan', PLAN_ID, [], [], false),
    jsonPage('changed', 'Notes', null, NOTES_ID, [['text', 'b']], [['text', 'a']], false),
  ],
  unchanged: 1,
};

const EXAMPLE_TEXT = textOf(
  [
    changeLine('Added', 'Budget', BUDGET_ID),
    '  Text added: Budget',
    '  Text added: 100',
    changeLine('Removed', 'Old', OLD_ID),
    '  Text removed: Old',
    '  Text removed: gone',
    changeLine('Changed', 'Home', HOME_ID),
    '  Content reordered',
    changeLine('Changed', 'Roadmap', PLAN_ID, 'Plan'),
    changeLine('Changed', 'Notes', NOTES_ID),
    '  Text added: b',
    '  Text removed: a',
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

    expect(run('compare-content', ...paths)).toEqual({
      exitCode: 0,
      stdout: EXAMPLE_TEXT,
      stderr: '',
    });
    expect(run('compare-content', ...paths, '--json')).toEqual(expected);
    expect(run('compare-content', '--json', ...paths)).toEqual(expected);
    expect(run('compare-content', paths[0] ?? '', '--json', paths[1] ?? '')).toEqual(expected);
    expect(run('compare-content', '--json', ...paths, '--json')).toEqual(expected);
    expect(run('compare-content', ...paths, '--json', '--json')).toEqual(expected);
  });
});

describe('the list', () => {
  const page = (letter: string) => `${letter.repeat(32)}.html`;
  const id = (letter: string) => letter.repeat(32);

  it('has added, removed and changed pages, each in the order of lower-case IDs', () => {
    const oldFiles = {
      [`Z ${page('1')}`]: 'old',
      [`a/Y ${page('2')}`]: 'old',
      [`b ${page('3')}`]: 'gone',
      [`a/c ${page('4')}`]: 'gone',
      [`a ${page('5')}`]: 'gone',
      [`m ${page('6')}`]: 'same',
    };
    const newFiles = {
      [`x/k ${page('7')}`]: 'added',
      [`k ${page('8')}`]: 'added',
      [`B ${page('9')}`]: 'added',
      [`c/Z ${page('1')}`]: 'new',
      [`b/Y ${page('2')}`]: 'new',
      [`m ${page('6')}`]: 'same',
    };
    const paths = [writeFolder(oldFiles), writeFolder(newFiles)];
    const expectedJson: JsonComparison = {
      pages: [
        jsonPage('added', 'k', null, id('7'), [['text', 'added']], [], false),
        jsonPage('added', 'k', null, id('8'), [['text', 'added']], [], false),
        jsonPage('added', 'B', null, id('9'), [['text', 'added']], [], false),
        jsonPage('removed', 'b', null, id('3'), [], [['text', 'gone']], false),
        jsonPage('removed', 'c', null, id('4'), [], [['text', 'gone']], false),
        jsonPage('removed', 'a', null, id('5'), [], [['text', 'gone']], false),
        jsonPage('changed', 'Z', null, id('1'), [['text', 'new']], [['text', 'old']], false),
        jsonPage('changed', 'Y', null, id('2'), [['text', 'new']], [['text', 'old']], false),
      ],
      unchanged: 1,
    };
    const expectedText = textOf(
      [
        changeLine('Added', 'k', id('7')),
        '  Text added: added',
        changeLine('Added', 'k', id('8')),
        '  Text added: added',
        changeLine('Added', 'B', id('9')),
        '  Text added: added',
        changeLine('Removed', 'b', id('3')),
        '  Text removed: gone',
        changeLine('Removed', 'c', id('4')),
        '  Text removed: gone',
        changeLine('Removed', 'a', id('5')),
        '  Text removed: gone',
        changeLine('Changed', 'Z', id('1')),
        '  Text added: new',
        '  Text removed: old',
        changeLine('Changed', 'Y', id('2')),
        '  Text added: new',
        '  Text removed: old',
      ],
      totalLines(3, 3, 2, 1),
    );

    expect(run('compare-content', ...paths)).toEqual({
      exitCode: 0,
      stdout: expectedText,
      stderr: '',
    });
    expect(run('compare-content', ...paths, '--json')).toEqual(printed(expectedJson));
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
      [`Tasks ${id('A')}.HTML`]: 'old',
      [HOME]: 'old',
      [row]: 'same',
    };
    const newFiles = {
      ...others('new'),
      [`Tasks ${id('a')}.html`]: 'new',
      [row]: 'same',
    };
    const expectedJson: JsonComparison = {
      pages: [
        jsonPage('removed', 'Home', null, HOME_ID, [], [['text', 'old']], false),
        jsonPage('changed', 'Tasks', null, id('a'), [['text', 'new']], [['text', 'old']], false),
      ],
      unchanged: 1,
    };

    expect(run('compare-content', writeFolder(oldFiles), writeFolder(newFiles), '--json')).toEqual(
      printed(expectedJson),
    );
  });

  it('does not compare the folder of a page', () => {
    const oldFolder = writeFolder({ [HOME]: 'x', [PLAN]: 'y' });
    const newFolder = writeFolder({ [`a/b/${HOME}`]: 'x', [PLAN]: 'y' });

    expect(run('compare-content', oldFolder, newFolder)).toEqual({
      exitCode: 0,
      stdout: totalLines(0, 0, 0, 2),
      stderr: '',
    });
    expect(run('compare-content', oldFolder, newFolder, '--json')).toEqual(
      printed({ pages: [], unchanged: 2 }),
    );
  });

  it.each<[string, (files: Files) => string]>([
    ['a folder', writeFolder],
    ['a ZIP', writeFullZip],
  ])('has only the totals for %s that is given twice', (_case, write) => {
    const path = write(OLD_EXAMPLE);

    expect(run('compare-content', path, path)).toEqual({
      exitCode: 0,
      stdout: totalLines(0, 0, 0, 5),
      stderr: '',
    });
    expect(run('compare-content', path, path, '--json')).toEqual(
      printed({ pages: [], unchanged: 5 }),
    );
  });

  it('prints only zero totals for an export with no pages', () => {
    const files: Files = {
      [`Tasks ${TASKS_ID}.csv`]: 'Name\n',
      [`Tasks ${TASKS_ID}.html`]: '<title>Tasks</title>',
    };
    const paths = [writeFolder(files), writeFolder(files)];

    expect(run('compare-content', ...paths)).toEqual({
      exitCode: 0,
      stdout: totalLines(0, 0, 0, 0),
      stderr: '',
    });
    expect(run('compare-content', ...paths, '--json')).toEqual(
      printed({ pages: [], unchanged: 0 }),
    );
  });
});

describe('duplicate page files', () => {
  const pair = (first: string, second: string): Files => ({
    [`a/${HOME}`]: first,
    [`b/${HOME}`]: second,
  });
  const ONE = '<title>One</title><p>1</p>';
  const TWO = '<title>Two</title><p>2</p>';
  const THREE = '<title>Three</title><p>3</p>';
  const ONE_PIECES: Piece[] = [
    ['text', 'One'],
    ['text', '1'],
  ];
  const TWO_PIECES: Piece[] = [
    ['text', 'Two'],
    ['text', '2'],
  ];
  const THREE_PIECES: Piece[] = [
    ['text', 'Three'],
    ['text', '3'],
  ];

  it.each<[string, Files, Files]>([
    ['the same contents', pair(ONE, TWO), pair(ONE, TWO)],
    ['the same contents in another order', pair(ONE, TWO), pair(TWO, ONE)],
    ['one copy less', pair(ONE, ONE), { [HOME]: ONE }],
    ['one copy more', { [HOME]: ONE }, pair(ONE, ONE)],
  ])('is one unchanged page with %s', (_case, oldFiles, newFiles) => {
    const paths = [writeFolder(oldFiles), writeFolder(newFiles)];

    expect(run('compare-content', ...paths)).toEqual({
      exitCode: 0,
      stdout: totalLines(0, 0, 0, 1),
      stderr: '',
    });
    expect(run('compare-content', ...paths, '--json')).toEqual(
      printed({ pages: [], unchanged: 1 }),
    );
  });

  it.each<[string, Files, Files, JsonPage]>([
    [
      'another first',
      pair(ONE, TWO),
      pair(THREE, TWO),
      jsonPage('changed', 'Three', 'One', HOME_ID, THREE_PIECES, ONE_PIECES, false),
    ],
    [
      'another second',
      pair(ONE, TWO),
      pair(ONE, THREE),
      jsonPage('changed', 'One', null, HOME_ID, THREE_PIECES, TWO_PIECES, false),
    ],
    [
      'one content less',
      pair(ONE, TWO),
      pair(ONE, ONE),
      jsonPage('changed', 'One', null, HOME_ID, [], TWO_PIECES, false),
    ],
    [
      'one content more',
      { [HOME]: TWO },
      pair(ONE, TWO),
      jsonPage('changed', 'One', 'Two', HOME_ID, ONE_PIECES, [], false),
    ],
    [
      'no old page',
      { [PLAN]: '<title>Plan</title>' },
      { [PLAN]: '<title>Plan</title>', ...pair(ONE, TWO) },
      jsonPage('added', 'One', null, HOME_ID, [...ONE_PIECES, ...TWO_PIECES], [], false),
    ],
    [
      'no new page',
      { [PLAN]: '<title>Plan</title>', ...pair(TWO, ONE) },
      { [PLAN]: '<title>Plan</title>' },
      jsonPage('removed', 'Two', null, HOME_ID, [], [...ONE_PIECES, ...TWO_PIECES], false),
    ],
  ])(
    'is one page with the first title and sorted versions with %s',
    (_case, oldFiles, newFiles, page) => {
      const paths = [writeFolder(oldFiles), writeFolder(newFiles)];
      const expected = {
        pages: [page],
        unchanged: PLAN in oldFiles && PLAN in newFiles ? 1 : 0,
      };

      expect(run('compare-content', ...paths, '--json')).toEqual(printed(expected));
    },
  );
});

describe('content pieces', () => {
  function compareHtml(one: string, other: string): JsonComparison {
    const result = run(
      'compare-content',
      writeFolder({ [HOME]: one }),
      writeFolder({ [HOME]: other }),
      '--json',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    return JSON.parse(result.stdout) as JsonComparison;
  }

  it('treats repeated pieces as a multiset, with excess pieces in order', () => {
    const result = compareHtml('<p>a</p><p>a</p><p>b</p>', '<p>b</p><p>a</p>');

    expect(result).toEqual({
      pages: [jsonPage('changed', 'Home', null, HOME_ID, [], [['text', 'a']], false)],
      unchanged: 0,
    });
  });

  it('sets reordered for an order-only change with repeated pieces', () => {
    const result = compareHtml('<p>a</p><p>b</p><p>a</p>', '<p>a</p><p>a</p><p>b</p>');

    expect(result).toEqual({
      pages: [jsonPage('changed', 'Home', null, HOME_ID, [], [], true)],
      unchanged: 0,
    });
  });

  it('sets reordered false when pieces are also added or removed', () => {
    const result = compareHtml('<p>a</p><p>b</p><p>c</p>', '<p>c</p><p>b</p><p>d</p>');

    expect(result).toEqual({
      pages: [jsonPage('changed', 'Home', null, HOME_ID, [['text', 'd']], [['text', 'a']], false)],
      unchanged: 0,
    });
  });

  it('treats a text, an address and a tick with the same value as different pieces', () => {
    const address = compareHtml('<p>x</p>', '<img src="x"/>');
    const tick = compareHtml('<div class="checkbox-on"></div>', '<div class="checkbox-off"></div>');

    expect(address.pages[0]?.content).toEqual({
      added: [['address', 'x']],
      removed: [['text', 'x']],
      reordered: false,
    });
    expect(tick.pages[0]?.content).toEqual({
      added: [['tick', 'checkbox-off']],
      removed: [['tick', 'checkbox-on']],
      reordered: false,
    });
  });

  it('has empty lists for a title-only change through the file name', () => {
    const oldFolder = writeFolder({ [`Old ${HOME_ID}.html`]: '<p>x</p>' });
    const newFolder = writeFolder({ [`New ${HOME_ID}.html`]: '<p>x</p>' });
    const expected = {
      pages: [jsonPage('changed', 'New', 'Old', HOME_ID, [], [], false)],
      unchanged: 0,
    };

    expect(run('compare-content', oldFolder, newFolder, '--json')).toEqual(printed(expected));
    expect(run('compare-content', oldFolder, newFolder)).toEqual({
      exitCode: 0,
      stdout: textOf([changeLine('Changed', 'New', HOME_ID, 'Old')], totalLines(0, 0, 1, 0)),
      stderr: '',
    });
  });

  it('reports a changed <title> as a title change and as text pieces', () => {
    const result = compareHtml('<title>Old</title><p>x</p>', '<title>New</title><p>x</p>');

    expect(result).toEqual({
      pages: [
        jsonPage('changed', 'New', 'Old', HOME_ID, [['text', 'New']], [['text', 'Old']], false),
      ],
      unchanged: 0,
    });
  });

  it('prints a page with no pieces as a page line without details', () => {
    const oldFolder = writeFolder({ [HOME]: '' });
    const newFolder = writeFolder({ [HOME]: '', [PLAN]: '' });
    const added = {
      pages: [jsonPage('added', 'Plan', null, PLAN_ID, [], [], false)],
      unchanged: 1,
    };

    expect(run('compare-content', oldFolder, newFolder, '--json')).toEqual(printed(added));
    expect(run('compare-content', oldFolder, newFolder)).toEqual({
      exitCode: 0,
      stdout: textOf([changeLine('Added', 'Plan', PLAN_ID)], totalLines(1, 0, 0, 1)),
      stderr: '',
    });

    const removed = {
      pages: [jsonPage('removed', 'Plan', null, PLAN_ID, [], [], false)],
      unchanged: 1,
    };
    expect(run('compare-content', newFolder, oldFolder, '--json')).toEqual(printed(removed));
  });

  it('treats a Notion file signature change as unchanged', () => {
    const oldFolder = writeFolder({
      [HOME]:
        '<title>Home</title><p>File</p><a href="https://file.notion.so/f/plan.pdf?signature=one#part">File</a>',
    });
    const newFolder = writeFolder({
      [HOME]:
        '<title>Home</title><p>File</p><a href="https://file.notion.so/f/plan.pdf?signature=two#other">File</a>',
    });

    expect(run('compare-content', oldFolder, newFolder, '--json')).toEqual(
      printed({ pages: [], unchanged: 1 }),
    );
  });
});

describe('privacy', () => {
  it('never prints skipped markup, CSV values, attachments or Notion signatures', () => {
    const page = (visible: string, suffix: string) =>
      `<title>Home</title><style>.SECRET_STYLE_${suffix}{}</style>` +
      `<script>SECRET_SCRIPT_${suffix}</script>` +
      `<link href="https://example.com/SECRET_LINK_${suffix}">` +
      `<!-- SECRET_COMMENT_${suffix} -->` +
      `<span class="katex-html">SECRET_KATEX_${suffix}</span>` +
      `<span class="user-icon">SECRET_ICON_${suffix}</span>` +
      `<p>${visible}</p>` +
      `<a href="https://file.notion.so/f/plan.pdf?signature=SECRET_SIG_${suffix}">File</a>`;
    const oldFolder = writeFolder({
      [HOME]: page('Shown', 'one'),
      [PLAN]:
        '<title>Plan</title><style>SECRET_STYLE_one</style><p>Stable</p>' +
        '<a href="https://file.notion.so/f/plan.pdf?signature=SECRET_SIG_one">File</a>',
      [`Tasks ${TASKS_ID}.csv`]: 'Name\nSECRET_CSV_ONE\n',
      [`Tasks ${TASKS_ID}.html`]: '<title>Tasks</title>',
      [`Tasks/Row ${CALL_ID}.html`]: '<title>Row</title><p>SECRET_ROW</p>',
      'photo.png': 'SECRET_ATTACHMENT_ONE',
    });
    const newFolder = writeFolder({
      [HOME]: page('Visible', 'two'),
      [PLAN]:
        '<title>Plan</title><style>SECRET_STYLE_two</style><p>Stable</p>' +
        '<a href="https://file.notion.so/f/plan.pdf?signature=SECRET_SIG_two">File</a>',
      [`Tasks ${TASKS_ID}.csv`]: 'Name\nSECRET_CSV_TWO\n',
      [`Tasks ${TASKS_ID}.html`]: '<title>Tasks 2</title>',
      [`Tasks/Row ${CALL_ID}.html`]: '<title>Row</title><p>SECRET_ROW</p>',
      'photo.png': 'SECRET_ATTACHMENT_TWO',
    });

    for (const flags of [[], ['--json']]) {
      const result = run('compare-content', ...flags, oldFolder, newFolder);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).not.toContain('SECRET');
      expect(result.stdout).not.toContain('Tasks 2');
      expect(result.stdout).toContain('Visible');
      expect(result.stdout).toContain('Shown');
    }
    expect(run('compare-content', oldFolder, newFolder, '--json')).toEqual(
      printed({
        pages: [
          jsonPage(
            'changed',
            'Home',
            null,
            HOME_ID,
            [['text', 'Visible']],
            [['text', 'Shown']],
            false,
          ),
        ],
        unchanged: 2,
      }),
    );
  });

  it('yields plain tuples and never markup for hostile input', () => {
    const hostile = (word: string) =>
      [
        '<title>Home</title>',
        '<script>SECRET_SCRIPT</script>',
        '<style>SECRET_STYLE</style>',
        '<link href="https://example.com/SECRET_LINK">',
        '<!-- SECRET_COMMENT -->',
        `<p>${word} &amp; more</p>`,
        '<div class="checkbox-on">Done</div>',
        '<a href="https://example.com/a?x=1&amp;y=2">Link</a>',
        '<p <b>malformed</p>',
      ].join('');
    const oldFolder = writeFolder({ [HOME]: hostile('Safe') });
    const newFolder = writeFolder({ [HOME]: hostile('Other') });
    const text = run('compare-content', oldFolder, newFolder);
    const json = run('compare-content', oldFolder, newFolder, '--json');

    expect(text.exitCode).toBe(0);
    expect(text.stderr).toBe('');
    expect(text.stdout).toContain('  Text added: Other & more\n');
    expect(text.stdout).toContain('  Text removed: Safe & more\n');
    for (const secret of ['SECRET_SCRIPT', 'SECRET_STYLE', 'SECRET_LINK', 'SECRET_COMMENT']) {
      expect(text.stdout).not.toContain(secret);
    }
    for (const markup of ['<script', '<style', '<link', '<!--', '<b']) {
      expect(text.stdout).not.toContain(markup);
    }
    expect(JSON.parse(json.stdout)).toEqual({
      pages: [
        jsonPage(
          'changed',
          'Home',
          null,
          HOME_ID,
          [['text', 'Other & more']],
          [['text', 'Safe & more']],
          false,
        ),
      ],
      unchanged: 0,
    });
  });
});

describe('control characters', () => {
  it('are escaped in text and JSON for titles, previous titles, text and addresses', () => {
    const oldFolder = writeFolder({
      [HOME]: '<title>a\u001b[31m\nb&#27;</title><p>x&#7;y</p>',
      [`c\u0007 ${PLAN_ID}.html`]: '',
    });
    const newFolder = writeFolder({
      [HOME]:
        '<title>d\u001b[32m\ne&#x9b;\u007f</title><p>z&#x9b;w</p>' +
        '<a href="https://example.com/&#x9b;">Link</a>',
    });
    const text = run('compare-content', oldFolder, newFolder);
    const json = run('compare-content', oldFolder, newFolder, '--json');
    const oldTitle = 'a\u001b[31m\nb\u001b';
    const newTitle = 'd\u001b[32m\ne\u009b\u007f';

    expect(text.exitCode).toBe(0);
    expect(text.stderr).toBe('');
    expect(text.stdout).toContain('Removed: c\\u0007 -> ');
    expect(text.stdout).toContain(
      `Changed: d\\u001b[32m\\u000ae\\u009b\\u007f -> https://app.notion.com/p/${HOME_ID} (was: a\\u001b[31m\\u000ab\\u001b)\n`,
    );
    expect(text.stdout).toContain('  Text added: d\\u001b[32m\\u000ae\\u009b\\u007f\n');
    expect(text.stdout).toContain('  Text removed: a\\u001b[31m\\u000ab\\u001b\n');
    expect(text.stdout).toContain('  Text added: z\\u009bw\n');
    expect(text.stdout).toContain('  Text removed: x\\u0007y\n');
    expect(text.stdout).toContain('  Address added: https://example.com/\\u009b\n');
    expect(text.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);

    expect({ exitCode: json.exitCode, stderr: json.stderr }).toEqual({
      exitCode: 0,
      stderr: '',
    });
    expect(JSON.parse(json.stdout)).toEqual({
      pages: [
        jsonPage('removed', 'c\u0007', null, PLAN_ID, [], [], false),
        jsonPage(
          'changed',
          newTitle,
          oldTitle,
          HOME_ID,
          [
            ['text', newTitle],
            ['text', 'z\u009bw'],
            ['address', 'https://example.com/\u009b'],
            ['text', 'Link'],
          ],
          [
            ['text', oldTitle],
            ['text', 'x\u0007y'],
          ],
          false,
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

    expect(run('compare-content', ...args)).toEqual(result);
    expect(run('compare-content', ...args, '--json')).toEqual(result);
    expect(run('compare-content', '--json', ...args)).toEqual(result);
  });

  it('prints usage for --json alone', () => {
    expect(run('compare-content', '--json')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `${usage()}\n`,
    });
  });

  it('rejects a manifest .json file as not a folder', () => {
    const manifest = newPath('manifest.json');
    writeFileSync(manifest, '{}');
    const good = writeFolder(OLD_EXAMPLE);

    expect(run('compare-content', manifest, good)).toEqual({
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

  it.each(PROBLEMS)('are the same as those of pages for %s', (_case, prepare, message) => {
    const bad = prepare();
    const good = writeFolder(OLD_EXAMPLE);
    const result = run('pages', bad);

    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    for (const paths of [
      [bad, good],
      [good, bad],
    ]) {
      expect(run('compare-content', ...paths)).toEqual(result);
      expect(run('compare-content', ...paths, '--json')).toEqual(result);
    }
  });

  it.each(PROBLEMS)('are only those of the old export for %s', (_case, prepare) => {
    const bad = prepare();
    const missing = join(writeFolder({}), 'missing');

    expect(run('compare-content', bad, missing)).toEqual(run('pages', bad));
    expect(run('compare-content', missing, bad)).toEqual(run('pages', missing));
  });
});

describe('parity with compare', () => {
  it('reports the same four counts on title changes, duplicates and content changes', () => {
    const oldFiles: Files = {
      [HOME]: '<title>Home</title><p>a</p><p>b</p>',
      [PLAN]: '<p>Ship</p>',
      [`a/Dup ${DUP_ID}.html`]: '<title>One</title><p>1</p>',
      [`b/Dup ${DUP_ID}.html`]: '<title>Two</title><p>2</p>',
      [OLD]: '<title>Old</title><p>gone</p>',
    };
    const newFiles: Files = {
      [HOME]: '<title>Home</title><p>b</p><p>a</p>',
      [`Roadmap ${PLAN_ID}.html`]: '<p>Ship</p>',
      [`a/Dup ${DUP_ID}.html`]: '<title>One</title><p>1</p>',
      [`b/Dup ${DUP_ID}.html`]: '<title>Three</title><p>3</p>',
      [BUDGET]: '<title>Budget</title><p>100</p>',
    };
    const paths = [writeFolder(oldFiles), writeFolder(newFiles)];
    const content = run('compare-content', ...paths, '--json');
    const page = run('compare', ...paths, '--json');

    expect(content.exitCode).toBe(0);
    expect(page.exitCode).toBe(0);
    const contentResult = JSON.parse(content.stdout) as JsonComparison;
    const pageResult = JSON.parse(page.stdout) as {
      pages: { change: string; title: string; previousTitle: string | null; id: string }[];
      unchanged: number;
    };
    const count = (changes: readonly { change: string }[], wanted: string) =>
      changes.filter(({ change }) => change === wanted).length;

    expect({
      added: count(contentResult.pages, 'added'),
      removed: count(contentResult.pages, 'removed'),
      changed: count(contentResult.pages, 'changed'),
      unchanged: contentResult.unchanged,
    }).toEqual({
      added: count(pageResult.pages, 'added'),
      removed: count(pageResult.pages, 'removed'),
      changed: count(pageResult.pages, 'changed'),
      unchanged: pageResult.unchanged,
    });
    const contentMetadata = contentResult.pages
      .map(({ change, title, previousTitle, id }) => ({ change, title, previousTitle, id }))
      .sort(byChangeAndId);
    const pageMetadata = pageResult.pages.toSorted(byChangeAndId);

    expect(contentMetadata).toEqual(pageMetadata);
  });

  function byChangeAndId(
    a: { change: string; id: string },
    b: { change: string; id: string },
  ): number {
    const keyA = `${a.change}:${a.id}`;
    const keyB = `${b.change}:${b.id}`;
    return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
  }
});

describe('a large page', () => {
  it('with 100,000 pieces and one changed piece stays within warm scaling budget', () => {
    const oldFolder = writeFolder({ [HOME]: '<p>x</p>'.repeat(100_000) });
    const newFolder = writeFolder({ [HOME]: `${'<p>x</p>'.repeat(99_999)}<p>y</p>` });
    const smallOld = writeFolder({ [HOME]: '<p>x</p>'.repeat(10_000) });
    const smallNew = writeFolder({ [HOME]: `${'<p>x</p>'.repeat(9_999)}<p>y</p>` });
    const expectedText = textOf(
      [changeLine('Changed', 'Home', HOME_ID), '  Text added: y', '  Text removed: x'],
      totalLines(0, 0, 1, 0),
    );
    const expectedJson = {
      pages: [jsonPage('changed', 'Home', null, HOME_ID, [['text', 'y']], [['text', 'x']], false)],
      unchanged: 0,
    };

    const timedRun = (oldDir: string, newDir: string, json: boolean): number => {
      const started = performance.now();
      const out = json
        ? run('compare-content', oldDir, newDir, '--json')
        : run('compare-content', oldDir, newDir);
      const elapsed = performance.now() - started;
      if (json) {
        expect({ exitCode: out.exitCode, stderr: out.stderr }).toEqual({
          exitCode: 0,
          stderr: '',
        });
        expect(JSON.parse(out.stdout)).toEqual(expectedJson);
      } else {
        expect(out).toEqual({ exitCode: 0, stdout: expectedText, stderr: '' });
      }
      return elapsed;
    };
    const bestOfThree = (oldDir: string, newDir: string, json: boolean): number => {
      timedRun(oldDir, newDir, json);
      return Math.min(
        timedRun(oldDir, newDir, json),
        timedRun(oldDir, newDir, json),
        timedRun(oldDir, newDir, json),
      );
    };

    const smallText = bestOfThree(smallOld, smallNew, false);
    const largeText = bestOfThree(oldFolder, newFolder, false);
    const smallJson = bestOfThree(smallOld, smallNew, true);
    const largeJson = bestOfThree(oldFolder, newFolder, true);

    expect(smallText).toBeGreaterThan(15);
    expect(smallJson).toBeGreaterThan(15);
    expect(largeText).toBeLessThan(MAX_LARGE_RUN_MS);
    expect(largeJson).toBeLessThan(MAX_LARGE_RUN_MS);
    expect(largeText / smallText).toBeLessThan(MAX_SCALING_RATIO);
    expect(largeJson / smallJson).toBeLessThan(MAX_SCALING_RATIO);
  }, 60_000);
});

describe('usage', () => {
  it('lists compare-content after compare-manifest, explains the paths and marks it experimental', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import compare-checksums <old> <new>\n' +
        '  notnote-import compare-manifest <old> <new>\n' +
        '  notnote-import compare-content <old> <new>\n  notnote-import compare-formatting <old> <new>\n' +
        '  notnote-import fidelity <folder>\n',
    );
    expect(stdout).toContain(
      '\nFor compare, compare-parents, compare-layout, compare-checksums, compare-content, compare-formatting, compare-block-types and compare-equations, <old> and <new> are each a folder or a ZIP file, and the older export comes first.\n',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors or equations to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors and equations work so far. ',
    );
    expect(stdout).toContain(
      '\ncompare-content is experimental: its name and output may change.\n\ncontent is experimental: its name and output may change.\n',
    );
  });
});
