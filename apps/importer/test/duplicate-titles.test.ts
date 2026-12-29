import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { CPU_LIMIT_MS, measureCpu } from './timing';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const PLAN_1 = '11111111111111111111111111111111';
const PLAN_2 = '22222222222222222222222222222222';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const OTHER_ID = '99998888777766665555444433332222';
const HOME = `Home ${HOME_ID}.html`;
const PLAN_ONE = `Plan ${PLAN_1}.html`;
const PLAN_TWO = `Plan ${PLAN_2}.html`;
const TASKS_CSV = `Tasks ${TASKS_ID}.csv`;
const TASKS_HTML = `Tasks ${TASKS_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const EXPORT_FOLDER = 'Export-01234567-89ab-cdef-0123-456789abcdef';

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-duplicate-titles-'));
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

function run(...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const exitCode = runCli(argv, {
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
  });
  return { exitCode, stdout, stderr };
}

function duplicateTitles(files: Files) {
  return run('duplicate-titles', writeFolder(files));
}

function printed(value: object) {
  return { exitCode: 0, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };
}

function line(title: string, id: string, folder?: string): string {
  const place = folder === undefined ? '' : ` (in: ${folder})`;
  return `Page: ${title} -> https://app.notion.com/p/${id}${place}`;
}

function titled(title: string): string {
  return `<!DOCTYPE html><html><head><title>${title}</title></head><body></body></html>`;
}

function report(groups: readonly [string, readonly [string, string?][]][]) {
  const lines = groups.flatMap(([title, pages]) => [
    `Duplicate: ${title} (pages: ${pages.length})`,
    ...pages.map(([id, folder]) => line(title, id, folder)),
  ]);
  if (lines.length > 0) {
    lines.push('');
  }
  const total = groups.reduce((sum, [, pages]) => sum + pages.length, 0);
  lines.push(
    `Duplicate titles: ${groups.length}`,
    `Pages:        ${total} (including database rows)`,
  );
  return {
    exitCode: 0,
    stdout: `${lines.join('\n')}\n`,
    stderr: '',
  };
}

const EXAMPLE: Files = {
  [HOME]: titled('Home'),
  [TASKS_CSV]: 'Name\n',
  [TASKS_HTML]: titled('Plan'),
  [`Tasks/${PLAN_ONE}`]: titled('Plan'),
  [PLAN_TWO]: titled('Plan'),
};

const EXAMPLE_JSON = {
  duplicateTitles: [
    {
      title: 'Plan',
      pages: [
        { id: PLAN_1, folder: 'Tasks' },
        { id: PLAN_2, folder: '' },
      ],
    },
  ],
};

const SHAPES: [string, (files: Files) => string][] = [
  ['a folder', writeFolder],
  ['a ZIP', (files) => writeZip(entriesOf(files))],
  [
    'a ZIP with a part',
    (files) => writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]),
  ],
];

describe('the example', () => {
  it.each(SHAPES)('prints the exact text, for %s', (_case, write) => {
    expect(run('duplicate-titles', write(EXAMPLE))).toEqual(
      report([['Plan', [[PLAN_1, 'Tasks'], [PLAN_2]]]]),
    );
  });

  it.each(SHAPES)('prints the exact JSON, for %s', (_case, write) => {
    expect(run('duplicate-titles', write(EXAMPLE), '--json')).toEqual(printed(EXAMPLE_JSON));
  });

  it('prints the same JSON with --json before the path, after it, or twice after it', () => {
    const folder = writeFolder(EXAMPLE);

    expect(run('duplicate-titles', '--json', folder)).toEqual(printed(EXAMPLE_JSON));
    expect(run('duplicate-titles', folder, '--json')).toEqual(printed(EXAMPLE_JSON));
    expect(run('duplicate-titles', folder, '--json', '--json')).toEqual(printed(EXAMPLE_JSON));
    expect(run('duplicate-titles', '--json', folder, '--json')).toEqual(printed(EXAMPLE_JSON));
  });

  it('prints only the totals with no blank line when nothing is shared', () => {
    const folder = writeFolder({ [HOME]: titled('Home') });

    expect(run('duplicate-titles', folder)).toEqual({
      exitCode: 0,
      stdout: 'Duplicate titles: 0\nPages:        0 (including database rows)\n',
      stderr: '',
    });
    expect(run('duplicate-titles', folder, '--json')).toEqual(printed({ duplicateTitles: [] }));
  });
});

describe('what is listed', () => {
  it('includes database row pages and ignores unique pages, databases and other files', () => {
    const result = duplicateTitles({
      [HOME]: titled('Home'),
      [TASKS_CSV]: 'Name\n',
      [TASKS_HTML]: titled('Plan'),
      [`Tasks/${PLAN_ONE}`]: titled('Plan'),
      [PLAN_TWO]: titled('Plan'),
      'index.html': titled('Plan'),
      'Tasks/picture.png': '',
      [`Notes ${PLAN_2}.md`]: titled('Plan'),
      [`__MACOSX/${PLAN_TWO}`]: titled('Plan'),
      '.DS_Store': '',
      'Thumbs.db': '',
    });

    expect(result).toEqual(report([['Plan', [[PLAN_1, 'Tasks'], [PLAN_2]]]]));
  });

  it('reports no group when the only shared title belongs to one page id', () => {
    const files = {
      [`a/${PLAN_ONE}`]: titled('Plan'),
      [`b/${PLAN_ONE}`]: titled('Plan'),
      [HOME]: titled('Home'),
    };

    expect(duplicateTitles(files)).toEqual(report([]));
  });

  it('strips the folder of the export from the printed folder', () => {
    const files = {
      [`${EXPORT_FOLDER}/${PLAN_ONE}`]: titled('Plan'),
      [`${EXPORT_FOLDER}/Home/${PLAN_TWO}`]: titled('Plan'),
    };

    expect(duplicateTitles(files)).toEqual(report([['Plan', [[PLAN_1], [PLAN_2, 'Home']]]]));
  });
});

describe('a title', () => {
  it.each<[string, string, string, string]>([
    ['decodes entities', `<title>a &amp; b</title>`, `<title>a &#38; b</title>`, 'a & b'],
    [
      'uses the first title before the body',
      `<title>Plan</title><title>SECRET</title>`,
      `<title>Plan</title><body>SECRET</body>`,
      'Plan',
    ],
  ])('%s', (_case, first, second, title) => {
    expect(
      duplicateTitles({ [`First ${PLAN_1}.html`]: first, [`Second ${PLAN_2}.html`]: second }),
    ).toEqual(report([[title, [[PLAN_1], [PLAN_2]]]]));
  });

  it.each<[string, string, string]>([
    ['there is no title', '<head></head><body><h1>SECRET</h1></body>', 'File  name'],
    ['the title is blank', '<title> \t\r\n</title>', 'File  name'],
    ['the title is after the body', '<body><title>SECRET</title></body>', 'File  name'],
  ])('comes from the file name when %s', (_case, html, title) => {
    const files = {
      [`File  name ${PLAN_1}.html`]: html,
      [`File  name ${PLAN_2}.html`]: html,
    };

    expect(duplicateTitles(files)).toEqual(report([[title, [[PLAN_1], [PLAN_2]]]]));
  });

  it.each<[string, string, string]>([
    ['case', 'Plan', 'plan'],
    ['trailing white space', 'Plan', 'Plan '],
    ['inner white space', 'Plan A', 'Plan  A'],
    ['Unicode normalization', 'caf\u00e9', 'cafe\u0301'],
  ])('matches exactly, keeping %s separate', (_case, first, second) => {
    const files = {
      [`First ${PLAN_1}.html`]: titled(first),
      [`Second ${PLAN_2}.html`]: titled(second),
    };

    expect(duplicateTitles(files)).toEqual(report([]));
  });

  it('keeps case, white space and Unicode normalization apart in one export', () => {
    const files = {
      [`a ${PLAN_1}.html`]: titled('Plan'),
      [`b ${PLAN_2}.html`]: titled('Plan'),
      [`c ${OTHER_ID}.html`]: titled('plan'),
      [`d ${HOME_ID}.html`]: titled('Plan '),
      [`e ${TASKS_ID}.html`]: titled('caf\u00e9'),
      [`f ${'33333333333333333333333333333333'}.html`]: titled('cafe\u0301'),
    };

    expect(duplicateTitles(files)).toEqual(report([['Plan', [[PLAN_1], [PLAN_2]]]]));
  });
});

describe('repeated ids and order', () => {
  it('keeps the first title and folder in path order and ignores the later one', () => {
    const files = {
      [`a/${PLAN_ONE}`]: titled('Two'),
      [`b/${PLAN_ONE}`]: titled('One'),
      [`c/${PLAN_TWO}`]: titled('Two'),
    };

    expect(duplicateTitles(files)).toEqual(
      report([
        [
          'Two',
          [
            [PLAN_1, 'a'],
            [PLAN_2, 'c'],
          ],
        ],
      ]),
    );
  });

  it('sorts groups by title and pages by id in code-unit order', () => {
    const first = '0000000000000000000000000000000a';
    const second = '0000000000000000000000000000000b';
    const third = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const fourth = 'ffffffffffffffffffffffffffffffff';
    const fifth = '55555555555555555555555555555555';
    const sixth = '66666666666666666666666666666666';
    const files = {
      [`z/Plan ${fourth}.html`]: titled('b'),
      [`y/Plan ${third}.html`]: titled('b'),
      [`x/Plan ${second}.html`]: titled('B'),
      [`w/Plan ${first}.html`]: titled('B'),
      [`v/Plan ${sixth}.html`]: titled('a'),
      [`u/Plan ${fifth}.html`]: titled('a'),
    };

    expect(duplicateTitles(files)).toEqual(
      report([
        [
          'B',
          [
            [first, 'w'],
            [second, 'x'],
          ],
        ],
        [
          'a',
          [
            [fifth, 'u'],
            [sixth, 'v'],
          ],
        ],
        [
          'b',
          [
            [third, 'y'],
            [fourth, 'z'],
          ],
        ],
      ]),
    );
    expect(run('duplicate-titles', writeFolder(files), '--json')).toEqual(
      printed({
        duplicateTitles: [
          {
            title: 'B',
            pages: [
              { id: first, folder: 'w' },
              { id: second, folder: 'x' },
            ],
          },
          {
            title: 'a',
            pages: [
              { id: fifth, folder: 'u' },
              { id: sixth, folder: 'v' },
            ],
          },
          {
            title: 'b',
            pages: [
              { id: third, folder: 'y' },
              { id: fourth, folder: 'z' },
            ],
          },
        ],
      }),
    );
  });
});

describe('control characters and privacy', () => {
  it('escapes control characters in titles and folders, in text and JSON', () => {
    const folder = writeFolder({
      [`Ta\u001bsks/Plan ${PLAN_1}.html`]: titled('Plan\n\u009b\u007fName'),
      [`Home \u0007/Plan ${PLAN_2}.html`]: titled('Plan\n\u009b\u007fName'),
    });
    const text = run('duplicate-titles', folder);
    const json = run('duplicate-titles', folder, '--json');

    expect(text).toEqual({
      exitCode: 0,
      stdout:
        'Duplicate: Plan\\u000a\\u009b\\u007fName (pages: 2)\n' +
        `Page: Plan\\u000a\\u009b\\u007fName -> https://app.notion.com/p/${PLAN_1} (in: Ta\\u001bsks)\n` +
        `Page: Plan\\u000a\\u009b\\u007fName -> https://app.notion.com/p/${PLAN_2} (in: Home \\u0007)\n` +
        '\n' +
        'Duplicate titles: 1\n' +
        'Pages:        2 (including database rows)\n',
      stderr: '',
    });
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe('');
    expect(json.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect(json.stdout).toContain('Plan\\n\\u009b\\u007fName');
    expect(JSON.parse(json.stdout)).toEqual({
      duplicateTitles: [
        {
          title: 'Plan\n\u009b\u007fName',
          pages: [
            { id: PLAN_1, folder: 'Ta\u001bsks' },
            { id: PLAN_2, folder: 'Home \u0007' },
          ],
        },
      ],
    });
  });

  it('does not print page content, CSV cells or attachment names', () => {
    const folder = writeFolder({
      [HOME]: '<title>Home</title><div class="page-body">SECRET</div>',
      [TASKS_CSV]: 'Name,Status\nSECRET,SECRET\n',
      [`Tasks/${PLAN_ONE}`]:
        '<title>Plan</title><div class="page-body">SECRET</div><img src="SECRET.png">',
      [PLAN_TWO]: '<title>Plan</title><div class="page-body">SECRET</div>',
      'Tasks/SECRET.png': 'SECRET',
    });
    const text = run('duplicate-titles', folder);
    const json = run('duplicate-titles', folder, '--json');

    expect(text).toEqual(report([['Plan', [[PLAN_1, 'Tasks'], [PLAN_2]]]]));
    expect(json).toEqual(printed(EXAMPLE_JSON));
    expect(text.stdout + text.stderr + json.stdout + json.stderr).not.toContain('SECRET');
  });
});

describe('errors', () => {
  const damaged = (name: string): ZipEntry => ({ name, content: 'SECRET', checksum: 1 });

  function unreadable(name: string): string {
    const folder = writeFolder(EXAMPLE);
    chmodSync(join(folder, name), 0);
    return folder;
  }

  it.each<[string, () => string[], RegExp]>([
    ['no argument', () => [], /^NotNote importer\n/],
    ['an empty path', () => [''], /^NotNote importer\n/],
    ['two paths', () => [writeFolder(EXAMPLE), writeFolder(EXAMPLE)], /^NotNote importer\n/],
    ['a path and an extra argument', () => [writeFolder(EXAMPLE), '--jsn'], /^NotNote importer\n/],
    ['only an unknown option', () => ['--jsn'], /^Cannot inspect --jsn: it does not exist\n$/],
    [
      'a path that does not exist',
      () => [join(writeFolder({}), 'no\npe')],
      /^Cannot inspect .+\\u000ape: it does not exist\n$/,
    ],
    ['an empty folder', () => [writeFolder({})], /^No Notion page found in /],
    ['a Markdown export', () => [writeFolder({ [`Home ${HOME_ID}.md`]: '' })], /Markdown export/],
    [
      'a damaged ZIP',
      () => {
        const path = newPath('export.zip');
        writeFileSync(path, buildZip(entriesOf(EXAMPLE)).subarray(0, -1));
        return [path];
      },
      /incomplete or damaged, download it again\n$/,
    ],
    [
      'a path that is neither a folder nor a ZIP',
      () => {
        const path = newPath('export.txt');
        writeFileSync(path, 'not an export');
        return [path];
      },
      /: it is not a folder\n$/,
    ],
    [
      'a damaged page in a ZIP',
      () => [writeZip([{ name: HOME }, damaged(`Tasks/${PLAN_ONE}`)])],
      /incomplete or damaged \(Tasks\/Plan .+\), download it again\n$/,
    ],
    [
      'a damaged page in a part',
      () => [
        writeZip([
          { name: PART, content: buildZip([{ name: HOME }, damaged(`Tasks/${PLAN_ONE}`)]) },
        ]),
      ],
      /incomplete or damaged \(.*Tasks\/Plan .+\), download it again\n$/,
    ],
    ['an unreadable page', () => [unreadable(`Tasks/${PLAN_ONE}`)], /^Cannot read .+: EACCES\n$/],
  ])('are the same as those of pages for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('duplicate-titles', ...args);

    expect(result).toEqual(run('pages', ...args));
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(run('duplicate-titles', ...args, '--json')).toEqual(result);
    expect(run('duplicate-titles', '--json', ...args)).toEqual(result);
  });

  it('prints usage with --json alone', () => {
    const result = run('duplicate-titles', '--json');

    expect(result).toEqual(run('pages', '--json'));
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: `${usage()}\n` });
  });

  it('treats --json before the command as an unknown command', () => {
    const result = run('--json', 'duplicate-titles', writeFolder(EXAMPLE));

    expect(result).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: expect.stringMatching(/^Unknown command: --json\n\n/),
    });
  });

  it('does not error on a malformed or damaged CSV', () => {
    const folder = writeFolder({
      [HOME]: titled('Home'),
      [TASKS_CSV]: 'Name,"SECRET\n',
      [`Tasks/${PLAN_ONE}`]: titled('Plan'),
      [PLAN_TWO]: titled('Plan'),
    });

    expect(run('duplicate-titles', folder)).toEqual(
      report([['Plan', [[PLAN_1, 'Tasks'], [PLAN_2]]]]),
    );
  });

  it('finishes a title search for a million unfinished tags within the CPU time limit', () => {
    const folder = writeFolder({
      [`Home ${PLAN_1}.html`]: '<title '.repeat(1_000_000),
      [`Home ${PLAN_2}.html`]: '<title '.repeat(1_000_000),
    });
    const { result, cpuMs } = measureCpu(() => run('duplicate-titles', folder));

    expect(cpuMs).toBeLessThan(CPU_LIMIT_MS);
    expect(result).toEqual(report([['Home', [[PLAN_1], [PLAN_2]]]]));
  }, 60_000);
});

describe('usage', () => {
  it('lists both forms after page-tree, and names duplicate-titles in both sentences', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import page-tree <folder>\n' +
        '  notnote-import page-tree <export.zip>\n  notnote-import missing-pages <folder>\n  notnote-import missing-pages <export.zip>\n' +
        '  notnote-import placeholders <folder>\n' +
        '  notnote-import placeholders <export.zip>\n' +
        '  notnote-import duplicate-titles <folder>\n' +
        '  notnote-import duplicate-titles <export.zip>\n' +
        '  notnote-import compare <old> <new>\n  notnote-import compare-parents <old> <new>\n',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors or equations to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors and equations work so far. ',
    );
  });
});
