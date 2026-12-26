import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const PROJECTS_ID = '99998888777766665555444433332222';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const WORK_ID = '11112222333344445555666677778888';
const PRIVATE_ID = 'fedcba9876543210fedcba9876543210';
const HOME = `Home ${HOME_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}.csv`;
const ALL_TASKS = `Tasks ${TASKS_ID}_all.csv`;
const WORK = `Tasks ${TASKS_ID}_Work ${WORK_ID}.csv`;
const ALL_WORK = `Tasks ${TASKS_ID}_Work ${WORK_ID}_all.csv`;
const PRIVATE = `Tasks ${TASKS_ID}_Private ${PRIVATE_ID}.csv`;
const PART = 'Export-1-Part-1.zip';

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-databases-'));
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

function databases(files: Files) {
  return run('databases', writeFolder({ [HOME]: '', ...files }));
}

function listed(...lines: string[]) {
  const total = `Databases:    ${lines.length}\n`;
  return {
    exitCode: 0,
    stdout: lines.length === 0 ? total : `${lines.join('\n')}\n\n${total}`,
    stderr: '',
  };
}

function line(title: string, id: string, rows: string): string {
  return `Database: ${title} -> https://app.notion.com/p/${id} (${rows})`;
}

function csv(rows: number): string {
  return `Name\n${'A\n'.repeat(rows)}`;
}

const SHAPES: [string, (files: Files) => string][] = [
  ['a folder', writeFolder],
  ['a ZIP', (files) => writeZip(entriesOf(files))],
  [
    'a ZIP with a part',
    (files) => writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]),
  ],
];

describe('the list', () => {
  it.each(SHAPES)('has a line for each of two databases and a total, for %s', (_case, write) => {
    const path = write({
      [HOME]: '',
      'index.html': '',
      [`Home/Tasks ${TASKS_ID}.csv`]: 'Name\nCall\n',
      [`Home/Tasks ${TASKS_ID}.html`]: '',
      [`Projects ${PROJECTS_ID}.csv`]: 'Name,Notes\nA,"one\ntwo"\nB,\nC,',
      'Home/data.csv': csv(9),
      [`__MACOSX/Hidden ${WORK_ID}.csv`]: csv(9),
    });

    expect(run('databases', path)).toEqual({
      exitCode: 0,
      stdout:
        'Database: Projects -> https://app.notion.com/p/99998888777766665555444433332222 (rows: 3)\n' +
        'Database: Tasks -> https://app.notion.com/p/aaaabbbbccccddddeeeeffff00001111 (rows: 1)\n' +
        '\n' +
        'Databases:    2\n',
      stderr: '',
    });
  });

  it.each(SHAPES)('is only the total without a database, for %s', (_case, write) => {
    expect(run('databases', write({ [HOME]: '', 'data.csv': csv(1) }))).toEqual({
      exitCode: 0,
      stdout: 'Databases:    0\n',
      stderr: '',
    });
  });

  it('prints the id in lower case and the title as it is written', () => {
    const result = databases({
      [`v1.2  My "Tasks", ${HOME_ID} \u00e9 ${TASKS_ID.toUpperCase()}.CSV`]: csv(1),
    });

    expect(result).toEqual(
      listed(line(`v1.2  My "Tasks", ${HOME_ID} \u00e9`, TASKS_ID, 'rows: 1')),
    );
  });

  it('is sorted by title, then id, in code unit order', () => {
    const result = databases({
      [`a/b ${WORK_ID}.csv`]: csv(1),
      [`b/a ${WORK_ID.replace('1', 'f')}.csv`]: csv(2),
      [`c/a ${HOME_ID}.csv`]: csv(3),
      [`d/\u00e9 ${PRIVATE_ID}.csv`]: csv(4),
      [`e/B ${TASKS_ID}.csv`]: csv(5),
      [`f/a b ${PROJECTS_ID}.csv`]: csv(6),
    });

    expect(result).toEqual(
      listed(
        line('B', TASKS_ID, 'rows: 5'),
        line('a', HOME_ID, 'rows: 3'),
        line('a', WORK_ID.replace('1', 'f'), 'rows: 2'),
        line('a b', PROJECTS_ID, 'rows: 6'),
        line('b', WORK_ID, 'rows: 1'),
        line('\u00e9', PRIVATE_ID, 'rows: 4'),
      ),
    );
  });

  it('escapes control characters in titles', () => {
    expect(databases({ [`a\u001b[31m\nb ${TASKS_ID}.csv`]: csv(1) })).toEqual(
      listed(line('a\\u001b[31m\\u000ab', TASKS_ID, 'rows: 1')),
    );
  });

  it('prints no cell content', () => {
    const { exitCode, stdout, stderr } = databases({ [TASKS]: 'Secret\nsecret\n"SECRET\n"' });

    expect(exitCode).toBe(0);
    expect(stdout + stderr).not.toMatch(/secret/i);
  });

  it('leaves out CSV files that are not named like a database', () => {
    const result = databases({
      [TASKS]: csv(1),
      [`${WORK_ID}.csv`]: csv(1),
      [`Work ${WORK_ID}_copy.csv`]: csv(1),
      [`Work ${WORK_ID}_ALL.csv`]: csv(1),
      [`Work ${WORK_ID}_${PRIVATE_ID}.csv`]: csv(1),
      [`Work ${WORK_ID.slice(1)}.csv`]: csv(1),
    });

    expect(result).toEqual(listed(line('Tasks', TASKS_ID, 'rows: 1')));
  });
});

describe('rows', () => {
  it.each([
    ['', 0],
    ['\ufeff', 0],
    ['Name', 0],
    ['Name\n', 0],
    ['Name\nA', 1],
    ['Name\r\nA\r\n', 1],
    ['Name\n"a\nb"\n"c\r\nd"', 2],
    ['Name\n"a ""b\n"" c"\nd', 2],
    ['"Na\nme"\nA', 1],
    ['\ufeff"Na\nme"\nA', 1],
    ['Name\nA\n\nB', 3],
  ])('of %j are %i', (content, rows) => {
    expect(databases({ [TASKS]: content })).toEqual(
      listed(line('Tasks', TASKS_ID, `rows: ${rows}`)),
    );
  });

  it('are exact for 100,000 rows with a line break inside quotes', () => {
    expect(databases({ [TASKS]: `Name\n${'"a\nb"\n'.repeat(100_000)}` })).toEqual(
      listed(line('Tasks', TASKS_ID, 'rows: 100000')),
    );
  });
});

describe('several files for one database', () => {
  it.each([
    ['next to its twin', { [TASKS]: csv(1), [ALL_TASKS]: csv(4) }],
    ['in a later folder', { [`a/${TASKS}`]: csv(1), [`b/${ALL_TASKS}`]: csv(4) }],
    ['in an earlier folder', { [`a/${ALL_TASKS}`]: csv(4), [`b/${TASKS}`]: csv(1) }],
  ])('counts only the _all.csv %s', (_case, files: Files) => {
    expect(databases(files)).toEqual(listed(line('Tasks', TASKS_ID, 'rows: 4')));
  });

  it('counts a copy in another folder once and takes the first path', () => {
    const result = databases({
      [`b/Old tasks ${TASKS_ID}.csv`]: csv(1),
      [`a/New tasks ${TASKS_ID.toUpperCase()}.csv`]: csv(2),
    });

    expect(result).toEqual(listed(line('New tasks', TASKS_ID, 'rows: 2')));
  });

  it.each<[string, Files, string]>([
    ['one data source', { [WORK]: csv(2) }, 'rows: 2'],
    ['one data source with an _all.csv', { [WORK]: csv(2), [ALL_WORK]: csv(5) }, 'rows: 5'],
    ['one data source and a plain file', { [WORK]: csv(2), [TASKS]: csv(4) }, 'rows: 4'],
    [
      'one data source and a plain _all.csv',
      { [ALL_WORK]: csv(2), [TASKS]: csv(4), [ALL_TASKS]: csv(6) },
      'rows: 6',
    ],
    ['two data sources', { [WORK]: csv(2), [PRIVATE]: csv(1) }, 'rows: 3, data sources: 2'],
    [
      'two data sources and a plain file',
      { [WORK]: csv(2), [PRIVATE]: csv(1), [TASKS]: csv(9), [ALL_TASKS]: csv(9) },
      'rows: 3, data sources: 2',
    ],
    [
      'two data sources, one with an _all.csv',
      { [WORK]: csv(2), [ALL_WORK]: csv(5), [PRIVATE]: csv(1) },
      'rows: 6, data sources: 2',
    ],
    [
      'three data sources in different folders',
      {
        [`a/${WORK}`]: csv(2),
        [`b/${PRIVATE}`]: csv(1),
        [`c/Tasks ${TASKS_ID}_all ${PROJECTS_ID}.csv`]: csv(4),
      },
      'rows: 7, data sources: 3',
    ],
    [
      'a data source without a name',
      { [`Tasks ${TASKS_ID}_ ${WORK_ID}.csv`]: csv(2), [PRIVATE]: csv(1) },
      'rows: 3, data sources: 2',
    ],
    [
      'ids in upper case',
      { [WORK.toUpperCase().replace('TASKS', 'Tasks')]: csv(2), [PRIVATE]: csv(1) },
      'rows: 3, data sources: 2',
    ],
  ])('prints one line for %s', (_case, files, rows) => {
    expect(databases(files)).toEqual(listed(line('Tasks', TASKS_ID, rows)));
  });
});

describe('inspect uses the same rule', () => {
  it.each<[string, Files, number]>([
    ['no database', {}, 0],
    ['two databases', { [TASKS]: '', [`Projects ${PROJECTS_ID}_all.csv`]: '' }, 2],
    ['two data sources', { [WORK]: '', [PRIVATE]: '' }, 1],
    [
      'everything at once',
      {
        [TASKS]: '',
        [ALL_TASKS]: '',
        [WORK]: '',
        [ALL_WORK]: '',
        [PRIVATE]: '',
        [`Projects ${PROJECTS_ID}.csv`]: '',
        [`${WORK_ID}.csv`]: '',
        [`__MACOSX/Hidden ${WORK_ID}.csv`]: '',
      },
      2,
    ],
  ])('and gives the same total for %s', (_case, files, total) => {
    const folder = writeFolder({ [HOME]: '', ...files });

    for (const command of ['inspect', 'databases']) {
      const { exitCode, stdout } = run(command, folder);
      expect(exitCode).toBe(0);
      expect(stdout.split('\n')).toContain(`Databases:    ${total}`);
    }
  });

  it('and takes the page with the first id for the page of the database', () => {
    const folder = writeFolder({
      [HOME]: `<a href="https://app.notion.com/p/${TASKS_ID}">Tasks</a>`,
      [WORK]: '',
      [PRIVATE]: '',
      [`Tasks ${TASKS_ID}.html`]: '',
      [`Work ${WORK_ID}.html`]: '',
    });

    expect(run('inspect', folder)).toEqual({
      exitCode: 0,
      stdout:
        'Pages:        2 (including database rows)\n' +
        'Databases:    1\n' +
        'Attachments:  0\n' +
        'Local links:  0, 0 missing\n',
      stderr: '',
    });
  });

  it('and does not name a link to the first id as outside', () => {
    const folder = writeFolder({
      [HOME]: `<a href="https://app.notion.com/p/${TASKS_ID}">Tasks</a>`,
      [ALL_WORK]: '',
    });

    expect(run('inspect', folder)).toMatchObject({ exitCode: 0, stderr: '' });
  });

  it('guard: and does not name a link to the second id as outside', () => {
    const folder = writeFolder({
      [HOME]: `<a href="https://app.notion.com/p/${WORK_ID}">Work</a>`,
      [ALL_WORK]: '',
    });

    expect(run('inspect', folder)).toMatchObject({ exitCode: 0, stderr: '' });
  });
});

describe('errors', () => {
  it.each<[string, () => string[], RegExp]>([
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
        writeFileSync(path, buildZip(entriesOf({ [HOME]: '', [TASKS]: '' })).subarray(0, -1));
        return [path];
      },
      /incomplete or damaged, download it again\n$/,
    ],
    ['no argument', () => [], /^NotNote importer\n/],
    ['two arguments', () => ['a', 'b'], /^NotNote importer\n/],
  ])('are the same as those of inspect for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('databases', ...args);

    expect(result).toEqual(run('inspect', ...args));
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
  });

  it('name a database CSV in a folder that cannot be read, and print no list', () => {
    const folder = writeFolder({
      [HOME]: '',
      [`Home/${TASKS}`]: csv(1),
      [`Projects ${PROJECTS_ID}.csv`]: csv(1),
    });
    chmodSync(join(folder, 'Home', TASKS), 0);

    expect(run('databases', folder)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Cannot read Home/${TASKS}: EACCES\n`,
    });
  });

  const damagedTasks = { name: TASKS, content: csv(1), checksum: 1 };

  it.each<[string, ZipEntry[], string]>([
    ['a ZIP', [damagedTasks], TASKS],
    ['a part', [{ name: PART, content: buildZip([damagedTasks]) }], `${PART}/${TASKS}`],
  ])('name a database CSV in %s with a wrong CRC-32, and print no list', (_case, entries, name) => {
    const path = writeZip([
      { name: HOME },
      { name: `Projects ${PROJECTS_ID}.csv`, content: csv(1) },
      ...entries,
    ]);

    expect(run('databases', path)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Cannot inspect ${path}: the file is incomplete or damaged (${name}), download it again\n`,
    });
  });

  it('do not come from a damaged file that is not counted', () => {
    const path = writeZip([
      { name: HOME, content: 'page', checksum: 1 },
      damagedTasks,
      { name: ALL_TASKS, content: csv(2) },
    ]);

    expect(run('databases', path)).toEqual(listed(line('Tasks', TASKS_ID, 'rows: 2')));
  });

  it('guard: do not come from inspect for a database CSV with a wrong CRC-32', () => {
    expect(run('inspect', writeZip([{ name: HOME }, damagedTasks]))).toMatchObject({
      exitCode: 0,
      stderr: '',
    });
  });
});

describe('usage', () => {
  it('lists both forms and says that inspect, databases and properties work', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import databases <folder>\n  notnote-import databases <export.zip>\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. ',
    );
  });
});
