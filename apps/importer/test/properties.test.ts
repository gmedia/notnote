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
  const parent = mkdtempSync(join(tmpdir(), 'notnote-properties-'));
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

function properties(files: Files) {
  return run('properties', writeFolder({ [HOME]: '', ...files }));
}

function listed(databases: number, ...lines: string[]) {
  const totals = `Databases:    ${databases}\nProperties:   ${lines.length}\nWith type:    0\n`;
  return {
    exitCode: 0,
    stdout: lines.length === 0 ? totals : `${lines.join('\n')}\n\n${totals}`,
    stderr: '',
  };
}

function line(title: string, id: string, name: string): string {
  return `Property: ${title} ${id} -> ${name}`;
}

function tasks(...names: string[]) {
  return listed(1, ...names.map((name) => line('Tasks', TASKS_ID, name)));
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
  it.each(SHAPES)('has a line for each property and two totals, for %s', (_case, write) => {
    const path = write({
      [HOME]: '',
      [TASKS]: 'Name,Project\nCall,Site\n',
      [ALL_TASKS]: 'Name,Project,"Weight, kg"\nCall,Site,5\n',
      [`Home/Projects ${PROJECTS_ID}.csv`]: 'Name,Total\nSite,3\n',
    });

    expect(run('properties', path)).toEqual({
      exitCode: 0,
      stdout:
        'Property: Projects 99998888777766665555444433332222 -> Name\n' +
        'Property: Projects 99998888777766665555444433332222 -> Total\n' +
        'Property: Tasks aaaabbbbccccddddeeeeffff00001111 -> Name\n' +
        'Property: Tasks aaaabbbbccccddddeeeeffff00001111 -> Project\n' +
        'Property: Tasks aaaabbbbccccddddeeeeffff00001111 -> Weight, kg\n' +
        '\n' +
        'Databases:    2\n' +
        'Properties:   5\n' +
        'With type:    0\n',
      stderr: '',
    });
  });

  it.each(SHAPES)('is only the totals without a database, for %s', (_case, write) => {
    expect(run('properties', write({ [HOME]: '', 'data.csv': 'Name\nA\n' }))).toEqual({
      exitCode: 0,
      stdout: 'Databases:    0\nProperties:   0\nWith type:    0\n',
      stderr: '',
    });
  });

  it('has the databases sorted by title, then id, and the names as in the header', () => {
    const result = properties({
      [`a/b ${WORK_ID}.csv`]: 'z,a\n',
      [`b/a ${PRIVATE_ID.toUpperCase()}.csv`]: 'Name\n',
      [`c/a ${HOME_ID}.csv`]: 'Name\n',
      [`d/B ${TASKS_ID}.csv`]: 'name,Name\n',
    });

    expect(result).toEqual(
      listed(
        4,
        line('B', TASKS_ID, 'name'),
        line('B', TASKS_ID, 'Name'),
        line('a', HOME_ID, 'Name'),
        line('a', PRIVATE_ID, 'Name'),
        line('b', WORK_ID, 'z'),
        line('b', WORK_ID, 'a'),
      ),
    );
  });

  it('counts a database without names', () => {
    expect(properties({ [TASKS]: '', [`Projects ${PROJECTS_ID}.csv`]: 'Name\n' })).toEqual(
      listed(2, line('Projects', PROJECTS_ID, 'Name')),
    );
  });

  it('escapes control characters in titles and names', () => {
    expect(
      properties({ [`a\u001b[31m\nb ${TASKS_ID}.csv`]: 'c\u001b[0m\u0007,"d\r\ne"\n' }),
    ).toEqual(
      listed(
        1,
        line('a\\u001b[31m\\u000ab', TASKS_ID, 'c\\u001b[0m\\u0007'),
        line('a\\u001b[31m\\u000ab', TASKS_ID, 'd\\u000d\\u000ae'),
      ),
    );
  });
});

describe('several files for one database', () => {
  it.each<[string, Files]>([
    ['next to its twin', { [TASKS]: 'Name\n', [ALL_TASKS]: 'Name,Due\n' }],
    ['in a later folder', { [`a/${TASKS}`]: 'Name\n', [`b/${ALL_TASKS}`]: 'Name,Due\n' }],
    ['in an earlier folder', { [`a/${ALL_TASKS}`]: 'Name,Due\n', [`b/${TASKS}`]: 'Name\n' }],
  ])('reads only the _all.csv %s', (_case, files) => {
    expect(properties(files)).toEqual(tasks('Name', 'Due'));
  });

  it.each(SHAPES)('reads data sources by path and prints a name once, for %s', (_case, write) => {
    const path = write({
      [HOME]: '',
      [`b/${WORK}`]: 'Hidden\n',
      [`b/${ALL_WORK}`]: 'Estimate,Name,Due\n',
      [`a/${PRIVATE}`]: 'Name,Mood,Name\n',
      [TASKS]: 'Plain\n',
    });

    expect(run('properties', path)).toEqual(tasks('Name', 'Mood', 'Estimate', 'Due'));
  });
});

describe('a header', () => {
  it.each<[string, string[]]>([
    ['', []],
    ['\ufeff', []],
    ['Name', ['Name']],
    ['Name,Due\r\nA,B\r\n', ['Name', 'Due']],
    ['\ufeff"Name",Due\n', ['Name', 'Due']],
    ['"a ""b"", c",d\n', ['a "b", c', 'd']],
    ['"Na\nme",Due\nA,B', ['Na\\u000ame', 'Due']],
    ['Name,,Due,\n', ['Name', 'Due']],
    ['Name,"",Due\n', ['Name', 'Due']],
    ['Name,Due\rA,B\r', ['Name', 'Due']],
    [' Name , ,"Due "\n', [' Name ', ' ', 'Due ']],
    ['5" pipe,Name\nA,B\n', ['5" pipe', 'Name']],
    ['"Name"x,Due\n', ['Namex', 'Due']],
    ['\nA,B\n', []],
  ])('of %j has the names %j', (content, names) => {
    expect(properties({ [TASKS]: content })).toEqual(tasks(...names));
  });

  it.each([
    ['in cells', 'Name,Due\nSECRET,"SECRET"\n'],
    ['after a line break in quotes', 'Name,Due\n"a\nSECRET","b\r\nSECRET"\n'],
    ['after a header with a line break in quotes', '"Name",Due\n"SECRET\nSECRET",SECRET'],
    ['after a lone carriage return', 'Name,Due\rSECRET,SECRET\r'],
  ])('ends before the cells, with SECRET %s', (_case, content) => {
    expect(properties({ [TASKS]: content })).toEqual(tasks('Name', 'Due'));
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
  ])('are the same as those of databases for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('properties', ...args);

    expect(result).toEqual(run('databases', ...args));
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
  });

  it('name the first CSV by path that cannot be read, as databases does', () => {
    const zoo = `a/Zoo ${WORK_ID}.csv`;
    const ant = `c/Ant ${PRIVATE_ID}.csv`;
    const folder = writeFolder({ [HOME]: '', [TASKS]: 'Name\n', [zoo]: 'Name\n', [ant]: 'Name\n' });
    chmodSync(join(folder, zoo), 0);
    chmodSync(join(folder, ant), 0);

    const result = run('properties', folder);

    expect(result).toEqual(run('databases', folder));
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: `Cannot read ${zoo}: EACCES\n` });
  });

  const damagedTasks = { name: TASKS, content: 'Name\nSECRET\n', checksum: 1 };

  it.each<[string, ZipEntry[], string]>([
    ['a ZIP', [damagedTasks], TASKS],
    ['a part', [{ name: PART, content: buildZip([damagedTasks]) }], `${PART}/${TASKS}`],
  ])('name a database CSV in %s with a wrong CRC-32, and print no list', (_case, entries, name) => {
    const path = writeZip([
      { name: HOME },
      { name: `Projects ${PROJECTS_ID}.csv`, content: 'Name\n' },
      ...entries,
    ]);

    expect(run('properties', path)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Cannot inspect ${path}: the file is incomplete or damaged (${name}), download it again\n`,
    });
  });

  it.each(SHAPES)('name a CSV with a quote that is never closed, for %s', (_case, write) => {
    const path = write({
      [HOME]: '',
      [`Projects ${PROJECTS_ID}.csv`]: 'Name\n',
      [TASKS]: 'Name,"Due\nA,SECRET\n',
    });
    const { exitCode, stdout, stderr } = run('properties', path);

    expect({ exitCode, stdout }).toEqual({ exitCode: 1, stdout: '' });
    expect(stderr).toMatch(/^Cannot read .*: a quote in its header is not closed\n$/);
    expect(stderr).toContain(TASKS);
    expect(stderr).not.toContain('SECRET');
    expect(run('databases', path)).toMatchObject({ exitCode: 0, stderr: '' });
  });
});

describe('usage', () => {
  it('lists both forms and says that properties works', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import properties <folder>\n  notnote-import properties <export.zip>\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. ',
    );
  });
});
