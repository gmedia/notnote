import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { compareParents } from '../src/compare-parents';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '44445555666677778888999900001111';
const CHILD_ID = '55556666777788889999aaaabbbbcccc';
const CALL_ID = '6666777788889999aaaabbbbccccdddd';
const NOTES_ID = '22223333444455556666777788889999';
const PLAN_ID = '11112222333344445555666677778888';
const BUDGET_ID = '33334444555566667777888899990000';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const WORK_ID = '99998888777766665555444433332222';
const DATA_SOURCE_ID = '0123456789abcdef0123456789abcdef';
const ORPHAN_ID = '777788889999aaaabbbbccccddddeeee';
const ADDED_ID = '88889999aaaabbbbccccddddeeeeffff';
const P1_ID = '10101010101010101010101010101010';
const P2_ID = '20202020202020202020202020202020';
const DUP_ID = '30303030303030303030303030303030';
const KEEP_ID = '40404040404040404040404040404040';
const HOME = `Home ${HOME_ID}.html`;
const CHILD = `Child ${CHILD_ID}.html`;
const CALL = `Call ${CALL_ID}.html`;
const PLAN = `Plan ${PLAN_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}.csv`;
const PART = 'Export-1-Part-1.zip';

const OLD_EXAMPLE: Files = {
  [HOME]: '<title>Home</title>',
  [`Home ${HOME_ID}/${CHILD}`]: '<title>Child</title>',
  [TASKS]: 'Name\n',
  [`Tasks/${CALL}`]: '<title>Call</title>',
  [`Old notes ${NOTES_ID}.html`]: '<title>Old notes</title>',
  [PLAN]: '<title>Plan</title>',
};

const NEW_EXAMPLE: Files = {
  [HOME]: '<title>Home</title>',
  [`Home ${HOME_ID}/${CHILD}`]: '<title>Child</title>',
  [TASKS]: 'Name\n',
  [`Tasks/${CALL}`]: '<title>Call</title>',
  [`Budget ${BUDGET_ID}.html`]: '<title>Budget</title>',
  [`Home ${HOME_ID}/${PLAN}`]: '<title>Plan</title>',
};

const EXAMPLE_JSON = {
  pages: [
    {
      change: 'added',
      title: 'Budget',
      id: BUDGET_ID,
      parents: [{ kind: 'workspace' }],
      previousParents: [],
    },
    {
      change: 'removed',
      title: 'Old notes',
      id: NOTES_ID,
      parents: [],
      previousParents: [{ kind: 'workspace' }],
    },
    {
      change: 'changed',
      title: 'Plan',
      id: PLAN_ID,
      parents: [{ kind: 'page', title: 'Home', id: HOME_ID }],
      previousParents: [{ kind: 'workspace' }],
    },
  ],
  unchanged: 3,
};

type Change = [change: 'Added' | 'Removed' | 'Changed', title: string, id: string, detail: string];

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-compare-parents-'));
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

const SHAPES: [string, (files: Files) => string][] = [
  ['a folder', writeFolder],
  ['a ZIP', writeFullZip],
  ['a ZIP with a part', writeZipWithPart],
];

function run(...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(argv, {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });
  return { exitCode, stdout, stderr };
}

function total(changes: readonly Change[], wanted: Change[0]): number {
  return changes.filter(([change]) => change === wanted).length;
}

function listed(unchanged: number, ...changes: Change[]) {
  const lines = changes.map(
    ([change, title, id, detail]) =>
      `${change}: ${title} -> https://app.notion.com/p/${id} ${detail}\n`,
  );
  return {
    exitCode: 0,
    stdout:
      `${lines.length === 0 ? '' : `${lines.join('')}\n`}` +
      `Added:        ${total(changes, 'Added')}\n` +
      `Removed:      ${total(changes, 'Removed')}\n` +
      `Changed:      ${total(changes, 'Changed')}\n` +
      `Unchanged:    ${unchanged}\n`,
    stderr: '',
  };
}

function printed(value: object) {
  return { exitCode: 0, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };
}

describe('the example', () => {
  it.each(SHAPES)('prints the exact text, for %s', (_case, write) => {
    const paths = [write(OLD_EXAMPLE), write(NEW_EXAMPLE)];

    expect(run('compare-parents', ...paths)).toEqual(
      listed(
        3,
        ['Added', 'Budget', BUDGET_ID, '(parents: workspace)'],
        ['Removed', 'Old notes', NOTES_ID, '(was: workspace)'],
        ['Changed', 'Plan', PLAN_ID, `(was: workspace, now: page Home ${HOME_ID})`],
      ),
    );
  });

  it.each(SHAPES)('prints the exact JSON, for %s', (_case, write) => {
    const paths = [write(OLD_EXAMPLE), write(NEW_EXAMPLE)];

    expect(run('compare-parents', ...paths, '--json')).toEqual(printed(EXAMPLE_JSON));
  });

  it('prints the same JSON with --json before, between, after or repeated', () => {
    const oldFolder = writeFolder(OLD_EXAMPLE);
    const newFolder = writeFolder(NEW_EXAMPLE);

    expect(run('compare-parents', '--json', oldFolder, newFolder)).toEqual(printed(EXAMPLE_JSON));
    expect(run('compare-parents', oldFolder, '--json', newFolder)).toEqual(printed(EXAMPLE_JSON));
    expect(run('compare-parents', oldFolder, newFolder, '--json')).toEqual(printed(EXAMPLE_JSON));
    expect(run('compare-parents', oldFolder, '--json', newFolder, '--json')).toEqual(
      printed(EXAMPLE_JSON),
    );
  });
});

describe('parent identity', () => {
  it('keeps a page unchanged when only the page or a parent title changes', () => {
    const oldFolder = writeFolder({
      [HOME]: '<title>Home</title>',
      [`Home ${HOME_ID}/${CHILD}`]: '<title>Child</title>',
      [`Old ${TASKS_ID}.csv`]: 'Name\n',
      [`Old/${CALL}`]: '<title>Call</title>',
      [PLAN]: '<title>Plan</title>',
    });
    const newFolder = writeFolder({
      [HOME]: '<title>Renamed Home</title>',
      [`Home ${HOME_ID}/${CHILD}`]: '<title>Child renamed</title>',
      [`New ${TASKS_ID}.csv`]: 'Name\n',
      [`New/${CALL}`]: '<title>Call renamed</title>',
      [PLAN]: '<title>Plan renamed</title>',
    });

    expect(compareParents(oldFolder, newFolder)).toEqual({ pages: [], unchanged: 4 });
  });

  it('matches pages by ID in any case and prints the lower-case ID', () => {
    const id = 'aBcDeF0123456789aBcDeF0123456789';
    const oldFolder = writeFolder({ [`a/Page ${id.toUpperCase()}.html`]: '<title>Page</title>' });
    const newFolder = writeFolder({ [`b/Page ${id.toLowerCase()}.html`]: '<title>Page</title>' });

    expect(compareParents(oldFolder, newFolder)).toEqual({
      pages: [
        {
          change: 'changed',
          title: 'Page',
          id: id.toLowerCase(),
          parents: [{ kind: 'unknown', folder: 'b' }],
          previousParents: [{ kind: 'unknown', folder: 'a' }],
        },
      ],
      unchanged: 0,
    });
  });

  it('compares parent sets without regard to order or parent titles', () => {
    const oldFolder = writeFolder({
      [`P1 ${P1_ID}.html`]: '<title>Zeta</title>',
      [`P1 ${P1_ID}/Child ${DUP_ID}.html`]: '<title>Child</title>',
      [`P2 ${P2_ID}.html`]: '<title>Alpha</title>',
      [`P2 ${P2_ID}/Child ${DUP_ID}.html`]: '<title>Child</title>',
    });
    const newFolder = writeFolder({
      [`P1 ${P1_ID}.html`]: '<title>Aardvark</title>',
      [`P1 ${P1_ID}/Child ${DUP_ID}.html`]: '<title>Child</title>',
      [`P2 ${P2_ID}.html`]: '<title>Zulu</title>',
      [`P2 ${P2_ID}/Child ${DUP_ID}.html`]: '<title>Child</title>',
    });

    expect(compareParents(oldFolder, newFolder)).toEqual({ pages: [], unchanged: 3 });
  });
});

describe('duplicate copies', () => {
  it('unions their parents and keeps the first title in listPageParents order', () => {
    const keep = `Keep ${KEEP_ID}.html`;
    const oldFolder = writeFolder({ [keep]: '<title>Keep</title>' });
    const newFolder = writeFolder({
      [keep]: '<title>Keep</title>',
      [`a/Two ${DUP_ID}.html`]: '<title>Two</title>',
      [`z/One ${DUP_ID}.html`]: '<title>One</title>',
    });

    expect(compareParents(oldFolder, newFolder)).toEqual({
      pages: [
        {
          change: 'added',
          title: 'One',
          id: DUP_ID,
          parents: [
            { kind: 'unknown', folder: 'a' },
            { kind: 'unknown', folder: 'z' },
          ],
          previousParents: [],
        },
      ],
      unchanged: 1,
    });
    expect(run('compare-parents', oldFolder, newFolder)).toEqual(
      listed(1, ['Added', 'One', DUP_ID, '(parents: unknown a; unknown z)']),
    );
  });

  it('unions their parents on both sides when a copy set changes', () => {
    const oldFolder = writeFolder({
      [`a/Two ${DUP_ID}.html`]: '<title>Two</title>',
      [`z/One ${DUP_ID}.html`]: '<title>One</title>',
    });
    const newFolder = writeFolder({ [`a/One ${DUP_ID}.html`]: '<title>One</title>' });

    expect(compareParents(oldFolder, newFolder)).toEqual({
      pages: [
        {
          change: 'changed',
          title: 'One',
          id: DUP_ID,
          parents: [{ kind: 'unknown', folder: 'a' }],
          previousParents: [
            { kind: 'unknown', folder: 'a' },
            { kind: 'unknown', folder: 'z' },
          ],
        },
      ],
      unchanged: 0,
    });
  });
});

describe('the list', () => {
  it('prints added, removed and changed pages, each in ascending lower-case ID order', () => {
    const id1 = '1'.repeat(32);
    const id2 = '2'.repeat(32);
    const id3 = '3'.repeat(32);
    const id4 = '4'.repeat(32);
    const id5 = '5'.repeat(32);
    const id6 = '6'.repeat(32);
    const id7 = '7'.repeat(32);
    const oldFolder = writeFolder({
      [`Keep ${id7}.html`]: '<title>Keep</title>',
      [`x/Three ${id3.toUpperCase()}.html`]: '<title>Three</title>',
      [`x/Five ${id5}.html`]: '<title>Five</title>',
      [`Two ${id1}.html`]: '<title>Two</title>',
      [`One ${id2}.html`]: '<title>One</title>',
    });
    const newFolder = writeFolder({
      [`Keep ${id7}.html`]: '<title>Keep</title>',
      [`A ${id6}.html`]: '<title>A</title>',
      [`Z ${id4.toUpperCase()}.html`]: '<title>Z</title>',
      [`m/Two ${id1}.html`]: '<title>Two</title>',
      [`m/One ${id2}.html`]: '<title>One</title>',
    });

    expect(run('compare-parents', oldFolder, newFolder)).toEqual(
      listed(
        1,
        ['Added', 'Z', id4, '(parents: workspace)'],
        ['Added', 'A', id6, '(parents: workspace)'],
        ['Removed', 'Three', id3, '(was: unknown x)'],
        ['Removed', 'Five', id5, '(was: unknown x)'],
        ['Changed', 'Two', id1, '(was: workspace, now: unknown m)'],
        ['Changed', 'One', id2, '(was: workspace, now: unknown m)'],
      ),
    );
    const json = JSON.parse(run('compare-parents', oldFolder, newFolder, '--json').stdout);
    expect(json).toMatchObject({ unchanged: 1 });
    expect(
      json.pages.map(({ change, title, id }: { change: string; title: string; id: string }) => [
        change,
        title,
        id,
      ]),
    ).toEqual([
      ['added', 'Z', id4],
      ['added', 'A', id6],
      ['removed', 'Three', id3],
      ['removed', 'Five', id5],
      ['changed', 'Two', id1],
      ['changed', 'One', id2],
    ]);
  });

  it('shows workspace, unknown and database parents and a move between them', () => {
    const oldFolder = writeFolder({
      [HOME]: '<title>Home</title>',
      [`Elsewhere/Orphan ${ORPHAN_ID}.html`]: '<title>Orphan</title>',
      [TASKS]: 'Name\n',
      [`Tasks/${CALL}`]: '<title>Call</title>',
    });
    const newFolder = writeFolder({
      [HOME]: '<title>Home</title>',
      [`Orphan ${ORPHAN_ID}.html`]: '<title>Orphan</title>',
      [TASKS]: 'Name\n',
      [CALL]: '<title>Call</title>',
      [`Elsewhere/Added ${ADDED_ID}.html`]: '<title>Added</title>',
    });

    expect(run('compare-parents', oldFolder, newFolder)).toEqual(
      listed(
        1,
        ['Added', 'Added', ADDED_ID, '(parents: unknown Elsewhere)'],
        ['Changed', 'Call', CALL_ID, `(was: database Tasks ${TASKS_ID}, now: workspace)`],
        ['Changed', 'Orphan', ORPHAN_ID, '(was: unknown Elsewhere, now: workspace)'],
      ),
    );
    expect(run('compare-parents', oldFolder, newFolder, '--json')).toEqual(
      printed({
        pages: [
          {
            change: 'added',
            title: 'Added',
            id: ADDED_ID,
            parents: [{ kind: 'unknown', folder: 'Elsewhere' }],
            previousParents: [],
          },
          {
            change: 'changed',
            title: 'Call',
            id: CALL_ID,
            parents: [{ kind: 'workspace' }],
            previousParents: [{ kind: 'database', title: 'Tasks', id: TASKS_ID }],
          },
          {
            change: 'changed',
            title: 'Orphan',
            id: ORPHAN_ID,
            parents: [{ kind: 'workspace' }],
            previousParents: [{ kind: 'unknown', folder: 'Elsewhere' }],
          },
        ],
        unchanged: 1,
      }),
    );
  });

  it('prints shared-folder parents in page-parents order and joins them with "; "', () => {
    const home = { [HOME]: '<title>Home</title>' };
    const shared = {
      [`Tasks ${TASKS_ID}_Work ${DATA_SOURCE_ID}.csv`]: 'Name\n',
      [`Tasks/Work ${WORK_ID}.csv`]: 'Name\n',
      [`Tasks/Work/${CALL}`]: '<title>Call</title>',
    };
    const oldAdded = writeFolder(home);
    const newAdded = writeFolder({ ...home, ...shared });

    expect(run('compare-parents', oldAdded, newAdded)).toEqual(
      listed(1, [
        'Added',
        'Call',
        CALL_ID,
        `(parents: database Tasks ${TASKS_ID}; database Work ${WORK_ID})`,
      ]),
    );
    expect(run('compare-parents', oldAdded, newAdded, '--json')).toEqual(
      printed({
        pages: [
          {
            change: 'added',
            title: 'Call',
            id: CALL_ID,
            parents: [
              { kind: 'database', title: 'Tasks', id: TASKS_ID },
              { kind: 'database', title: 'Work', id: WORK_ID },
            ],
            previousParents: [],
          },
        ],
        unchanged: 1,
      }),
    );

    const oldRemoved = writeFolder({ ...home, ...shared });
    const newRemoved = writeFolder(home);

    expect(run('compare-parents', oldRemoved, newRemoved)).toEqual(
      listed(1, [
        'Removed',
        'Call',
        CALL_ID,
        `(was: database Tasks ${TASKS_ID}; database Work ${WORK_ID})`,
      ]),
    );
    expect(run('compare-parents', oldRemoved, newRemoved, '--json')).toEqual(
      printed({
        pages: [
          {
            change: 'removed',
            title: 'Call',
            id: CALL_ID,
            parents: [],
            previousParents: [
              { kind: 'database', title: 'Tasks', id: TASKS_ID },
              { kind: 'database', title: 'Work', id: WORK_ID },
            ],
          },
        ],
        unchanged: 1,
      }),
    );
  });

  it('prints only the totals when there are no changes, and zero totals for no pages', () => {
    const path = writeFolder(NEW_EXAMPLE);

    expect(run('compare-parents', path, path)).toEqual({
      exitCode: 0,
      stdout: 'Added:        0\nRemoved:      0\nChanged:      0\nUnchanged:    5\n',
      stderr: '',
    });
    expect(run('compare-parents', path, path, '--json')).toEqual(
      printed({ pages: [], unchanged: 5 }),
    );

    const empty = { [`Tasks ${TASKS_ID}.html`]: '<title>Tasks</title>', [TASKS]: 'Name\n' };
    const emptyPaths = [writeFolder(empty), writeFolder(empty)];

    expect(run('compare-parents', ...emptyPaths)).toEqual({
      exitCode: 0,
      stdout: 'Added:        0\nRemoved:      0\nChanged:      0\nUnchanged:    0\n',
      stderr: '',
    });
    expect(run('compare-parents', ...emptyPaths, '--json')).toEqual(
      printed({ pages: [], unchanged: 0 }),
    );
  });
});

describe('what is printed', () => {
  it('escapes control characters in text and JSON', () => {
    const oldFolder = writeFolder({
      [`Home \u0007 ${HOME_ID}.html`]: '<title>Home\u0007</title>',
      [`Home \u0007 ${HOME_ID}/Child ${CHILD_ID}.html`]: '<title>Child\u000a\u009b\u007f</title>',
      [`Old \u001b ${NOTES_ID}.html`]: '<title>Old\u001b</title>',
    });
    const newFolder = writeFolder({
      [`Home \u0007 ${HOME_ID}.html`]: '<title>Home\u0007</title>',
      [`Child ${CHILD_ID}.html`]: '<title>Child\u000a\u009b\u007f</title>',
      [`New \u001b ${BUDGET_ID}.html`]: '<title>New\u001b</title>',
    });

    expect(run('compare-parents', oldFolder, newFolder)).toEqual(
      listed(
        1,
        ['Added', 'New\\u001b', BUDGET_ID, '(parents: workspace)'],
        ['Removed', 'Old\\u001b', NOTES_ID, '(was: workspace)'],
        [
          'Changed',
          'Child\\u000a\\u009b\\u007f',
          CHILD_ID,
          `(was: page Home\\u0007 ${HOME_ID}, now: workspace)`,
        ],
      ),
    );

    const value = {
      pages: [
        {
          change: 'added',
          title: 'New\u001b',
          id: BUDGET_ID,
          parents: [{ kind: 'workspace' }],
          previousParents: [],
        },
        {
          change: 'removed',
          title: 'Old\u001b',
          id: NOTES_ID,
          parents: [],
          previousParents: [{ kind: 'workspace' }],
        },
        {
          change: 'changed',
          title: 'Child\u000a\u009b\u007f',
          id: CHILD_ID,
          parents: [{ kind: 'workspace' }],
          previousParents: [{ kind: 'page', title: 'Home\u0007', id: HOME_ID }],
        },
      ],
      unchanged: 1,
    };
    const json = run('compare-parents', oldFolder, newFolder, '--json');

    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe('');
    expect(JSON.parse(json.stdout)).toEqual(value);
    expect(json.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect(json.stdout).toContain('New\\u001b');
    expect(json.stdout).toContain('Child\\n\\u009b\\u007f');
    expect(json.stdout).toContain('Home\\u0007');
  });

  it.each(SHAPES)('does not print page bodies or CSV cells, for %s', (_case, write) => {
    const base = {
      [HOME]: '<title>Home</title><div class="page-body">SECRET</div>',
      [TASKS]: 'Name,Status\nSECRET,SECRET\n',
      [`Tasks/${CALL}`]:
        '<title>Call</title><table class="properties">' +
        '<tr class="property-row property-row-text"><th>Status</th><td>SECRET</td></tr>' +
        '</table><div class="page-body">SECRET</div>',
    };
    const orphan = '<title>Orphan</title><div class="page-body">SECRET</div>';
    const oldFolder = write({ ...base, [`Elsewhere/Orphan ${ORPHAN_ID}.html`]: orphan });
    const newFolder = write({ ...base, [`Elsewhere2/Orphan ${ORPHAN_ID}.html`]: orphan });
    const text = run('compare-parents', oldFolder, newFolder);
    const json = run('compare-parents', oldFolder, newFolder, '--json');

    expect(text).toEqual(
      listed(2, [
        'Changed',
        'Orphan',
        ORPHAN_ID,
        '(was: unknown Elsewhere, now: unknown Elsewhere2)',
      ]),
    );
    expect(json).toEqual(
      printed({
        pages: [
          {
            change: 'changed',
            title: 'Orphan',
            id: ORPHAN_ID,
            parents: [{ kind: 'unknown', folder: 'Elsewhere2' }],
            previousParents: [{ kind: 'unknown', folder: 'Elsewhere' }],
          },
        ],
        unchanged: 2,
      }),
    );
    expect(text.stdout + text.stderr + json.stdout + json.stderr).not.toContain('SECRET');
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

    expect(run('compare-parents', ...args)).toEqual(result);
    expect(run('compare-parents', ...args, '--json')).toEqual(result);
    expect(run('compare', ...args)).toEqual(result);
  });

  it('prints usage with --json alone', () => {
    const result = run('compare-parents', '--json');

    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: `${usage()}\n` });
    expect(result).toEqual(run('compare', '--json'));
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

  it.each(PROBLEMS)(
    'are the same as those of pages and compare for %s',
    (_case, prepare, message) => {
      const bad = prepare();
      const good = writeFolder(OLD_EXAMPLE);
      const result = run('pages', bad);

      expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
      for (const paths of [
        [bad, good],
        [good, bad],
      ]) {
        expect(run('compare-parents', ...paths)).toEqual(result);
        expect(run('compare-parents', ...paths, '--json')).toEqual(result);
        expect(run('compare', ...paths)).toEqual(result);
      }
    },
  );

  it.each(PROBLEMS)('are only those of the old export for %s', (_case, prepare) => {
    const bad = prepare();
    const missing = join(writeFolder({}), 'missing');

    expect(run('compare-parents', bad, missing)).toEqual(run('pages', bad));
    expect(run('compare-parents', missing, bad)).toEqual(run('pages', missing));
  });
});

describe('usage', () => {
  it('lists compare-parents after compare, explains the paths and says it works', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import compare <old> <new>\n' +
        '  notnote-import compare-parents <old> <new>\n' +
        '  notnote-import compare-layout <old> <new>\n',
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
  });
});
