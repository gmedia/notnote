import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const CALL_ID = '22223333444455556666777788889999';
const NOTES_ID = '11112222333344445555666677778888';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const HOME = `Home ${HOME_ID}.html`;
const CALL = `Call ${CALL_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}.csv`;
const PART = 'Export-1-Part-1.zip';
const HOME_SHA = 'fd280d2482028b3ab39d3786f43699f69a79d9ff624596350b2cafe321eb2c6f';
const CALL_SHA = 'cf82375ba40d6b99bbc285fcbecc1d9a297d2c174dcbeb7ea7a4e9f9f2a82905';
const UNTYPED_SHA = 'a97390e0f9899f43ef98ad74c64787899959ec064379d0ae8c296d3c4e2f0971';
const TIME_LIMIT_MS = 2000;
const LARGE = 100_000;

interface Entry {
  readonly title: string;
  readonly id: string;
  readonly sha256: string;
}

interface Manifest {
  readonly pages: readonly Entry[];
  readonly databases: readonly Entry[];
}

type Change = [
  kind: 'Page' | 'Database',
  change: 'added' | 'removed' | 'changed',
  title: string,
  id: string,
  previousTitle?: string,
];
type Unchanged = [pages: number, databases: number];

const OLD_MANIFEST: Manifest = {
  pages: [
    { title: 'Home', id: HOME_ID, sha256: HOME_SHA },
    { title: 'Old notes', id: NOTES_ID, sha256: CALL_SHA },
  ],
  databases: [{ title: 'Tasks', id: TASKS_ID, sha256: UNTYPED_SHA }],
};

const NEW_EXPORT: Files = {
  [HOME]: '<title>Home</title><p>Welcome</p>',
  [TASKS]: 'Name,Status\nCall,Open\n',
  [`Tasks ${TASKS_ID}/${CALL}`]:
    '<title>Call</title><table class="properties"><tbody><tr class="property-row property-row-select"><th>Status</th><td>Open</td></tr></tbody></table>',
};

const EXAMPLE_TEXT =
  'Page added: Call -> https://app.notion.com/p/22223333444455556666777788889999\n' +
  'Page removed: Old notes -> https://app.notion.com/p/11112222333344445555666677778888\n' +
  'Database changed: Tasks -> https://app.notion.com/p/aaaabbbbccccddddeeeeffff00001111\n' +
  '\n' +
  'Pages:        1 added, 1 removed, 0 changed, 1 unchanged\n' +
  'Databases:    0 added, 0 removed, 1 changed, 0 unchanged\n';

const EXAMPLE_JSON = {
  pages: [
    { change: 'added', title: 'Call', previousTitle: null, id: CALL_ID },
    { change: 'removed', title: 'Old notes', previousTitle: null, id: NOTES_ID },
  ],
  databases: [{ change: 'changed', title: 'Tasks', previousTitle: null, id: TASKS_ID }],
  unchanged: { pages: 1, databases: 0 },
};

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-compare-manifest-'));
  cleanups.push(() => rmSync(parent, { recursive: true }));
  return join(parent, name);
}

function writeFolder(files: Files, name = 'export'): string {
  const folder = newPath(name);
  mkdirSync(folder);
  for (const [fileName, content] of Object.entries(files)) {
    const file = join(folder, fileName);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return folder;
}

function writeZip(entries: readonly ZipEntry[]): string {
  return writeText(buildZip(entries), 'export.zip');
}

function writeFullZip(files: Files): string {
  return writeZip(entriesOf(files));
}

function writeZipWithPart(files: Files): string {
  return writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]);
}

function writeText(content: string | Buffer, name = 'manifest.json'): string {
  const file = newPath(name);
  writeFileSync(file, content);
  return file;
}

function writeManifest(manifest: object, name?: string): string {
  return writeText(`${JSON.stringify(manifest, null, 2)}\n`, name);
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

function saveManifest(path: string): string {
  const { exitCode, stdout } = run('manifest', path, '--json');
  expect(exitCode).toBe(0);
  return writeText(stdout);
}

function printed(value: object) {
  return { exitCode: 0, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };
}

function listed([pages, databases]: Unchanged, ...changes: Change[]) {
  const lines = changes.map(([kind, change, title, id, previousTitle]) => {
    const was = previousTitle === undefined ? '' : ` (was: ${previousTitle})`;
    return `${kind} ${change}: ${title} -> https://app.notion.com/p/${id}${was}\n`;
  });
  const total = (kind: string, change: string) =>
    changes.filter((entry) => entry[0] === kind && entry[1] === change).length;
  const totals = (kind: string, unchanged: number) =>
    `${total(kind, 'added')} added, ${total(kind, 'removed')} removed, ` +
    `${total(kind, 'changed')} changed, ${unchanged} unchanged\n`;
  return {
    exitCode: 0,
    stdout:
      `${lines.length === 0 ? '' : `${lines.join('')}\n`}` +
      `Pages:        ${totals('Page', pages)}` +
      `Databases:    ${totals('Database', databases)}`,
    stderr: '',
  };
}

function listedAsJson([pages, databases]: Unchanged, ...changes: Change[]) {
  const entries = (wanted: string) =>
    changes
      .filter(([kind]) => kind === wanted)
      .map(([, change, title, id, previousTitle]) => ({
        change,
        title,
        previousTitle: previousTitle ?? null,
        id,
      }));
  return printed({
    pages: entries('Page'),
    databases: entries('Database'),
    unchanged: { pages, databases },
  });
}

function expectComparison(paths: readonly string[], unchanged: Unchanged, ...changes: Change[]) {
  expect(run('compare-manifest', ...paths)).toEqual(listed(unchanged, ...changes));
  expect(run('compare-manifest', ...paths, '--json')).toEqual(listedAsJson(unchanged, ...changes));
}

function entry(title: string, id: string, hash: string): Entry {
  return { title, id: id.repeat(32), sha256: hash.repeat(64) };
}

describe('the example', () => {
  it.each<[string, (files: Files) => string]>([
    ['a folder', writeFolder],
    ['a ZIP', writeFullZip],
    ['a ZIP with a part', writeZipWithPart],
  ])('is printed as text and as JSON, with the new export as %s', (_case, write) => {
    const paths = [writeManifest(OLD_MANIFEST, 'old.json'), write(NEW_EXPORT)] as const;
    const json = printed(EXAMPLE_JSON);

    expect(run('compare-manifest', ...paths)).toEqual({
      exitCode: 0,
      stdout: EXAMPLE_TEXT,
      stderr: '',
    });
    expect(run('compare-manifest', '--json', ...paths)).toEqual(json);
    expect(run('compare-manifest', paths[0], '--json', paths[1])).toEqual(json);
    expect(run('compare-manifest', ...paths, '--json')).toEqual(json);
    expect(run('compare-manifest', '--json', ...paths, '--json')).toEqual(json);
  });
});

describe('a side', () => {
  const OLD_EXPORT: Files = {
    [HOME]: '<title>Home</title><p>Hello</p>',
    [`Old notes ${NOTES_ID}.html`]: '<title>Old\u001b notes\u009b</title>',
    [`Plans ${TASKS_ID.toUpperCase()}.csv`]: 'Name\n',
  };
  const CHANGES: Change[] = [
    ['Page', 'added', 'Call', CALL_ID],
    ['Page', 'removed', 'Old\\u001b notes\\u009b', NOTES_ID],
    ['Page', 'changed', 'Home', HOME_ID],
    ['Database', 'changed', 'Tasks', TASKS_ID, 'Plans'],
  ];

  it.each<[string, (files: Files) => string]>([
    ['a folder', writeFolder],
    ['a ZIP', writeFullZip],
    ['a ZIP with a part', writeZipWithPart],
  ])('can be %s or its manifest, with the same result', (_case, write) => {
    const [oldExport, newExport] = [write(OLD_EXPORT), write(NEW_EXPORT)];
    const [oldManifest, newManifest] = [saveManifest(oldExport), saveManifest(newExport)];
    const json = run('compare-manifest', oldExport, newExport, '--json');

    expect(json.exitCode).toBe(0);
    for (const paths of [
      [oldExport, newExport],
      [oldExport, newManifest],
      [oldManifest, newExport],
      [oldManifest, newManifest],
    ]) {
      expect(run('compare-manifest', ...paths)).toEqual(listed([0, 0], ...CHANGES));
      expect(run('compare-manifest', ...paths, '--json')).toEqual(json);
    }
  });

  it('is a manifest with .json in any letter case, and an export if x.json is a folder', () => {
    const manifest = saveManifest(writeFolder(NEW_EXPORT));
    const upperCase = join(dirname(manifest), 'NEW.JsOn');
    renameSync(manifest, upperCase);
    const folder = writeFolder(NEW_EXPORT, 'x.json');

    expectComparison([upperCase, folder], [2, 1]);
    expectComparison([folder, upperCase], [2, 1]);
  });

  it('is not a manifest with another name', () => {
    const path = writeManifest(OLD_MANIFEST, 'old.json.txt');

    expect(run('compare-manifest', path, path)).toEqual(run('manifest', path));
    expect(run('manifest', path).exitCode).toBe(1);
  });
});

describe('an entry', () => {
  it.each<[string, Entry, Entry, Unchanged, ...Change[]]>([
    [
      'another hash',
      entry('Home', '1', 'a'),
      entry('Home', '1', 'b'),
      [0, 0],
      ['Page', 'changed', 'Home', '1'.repeat(32)],
      ['Database', 'changed', 'Home', '1'.repeat(32)],
    ],
    [
      'another hash and title',
      entry('Home', '1', 'a'),
      entry('Start', '1', 'b'),
      [0, 0],
      ['Page', 'changed', 'Start', '1'.repeat(32), 'Home'],
      ['Database', 'changed', 'Start', '1'.repeat(32), 'Home'],
    ],
    [
      'only another title',
      entry('Home', '1', 'a'),
      entry('Start', '1', 'a'),
      [1, 0],
      ['Database', 'changed', 'Start', '1'.repeat(32), 'Home'],
    ],
    [
      'an empty old title',
      entry('', '1', 'a'),
      entry('Start', '1', 'b'),
      [0, 0],
      ['Page', 'changed', 'Start', '1'.repeat(32), ''],
      ['Database', 'changed', 'Start', '1'.repeat(32), ''],
    ],
    [
      'only the title in another Unicode form',
      entry('Caf\u00e9', '1', 'a'),
      entry('Cafe\u0301', '1', 'a'),
      [1, 0],
      ['Database', 'changed', 'Cafe\u0301', '1'.repeat(32), 'Caf\u00e9'],
    ],
    [
      'another ID and the same hash and title',
      entry('Home', '1', 'a'),
      entry('Home', '2', 'a'),
      [0, 0],
      ['Page', 'added', 'Home', '2'.repeat(32)],
      ['Page', 'removed', 'Home', '1'.repeat(32)],
      ['Database', 'added', 'Home', '2'.repeat(32)],
      ['Database', 'removed', 'Home', '1'.repeat(32)],
    ],
  ])('with %s is compared by ID', (_case, oldEntry, newEntry, unchanged, ...changes) => {
    const paths = [oldEntry, newEntry].map((only) =>
      writeManifest({ pages: [only], databases: [only] }),
    );

    expectComparison(paths, unchanged, ...changes);
  });

  it('is compared in its own list when a page becomes a database', () => {
    const only = entry('Home', '1', 'a');
    const page = writeManifest({ pages: [only], databases: [] });
    const database = writeManifest({ pages: [], databases: [only] });

    expectComparison(
      [page, database],
      [0, 0],
      ['Page', 'removed', 'Home', only.id],
      ['Database', 'added', 'Home', only.id],
    );
    expectComparison(
      [database, page],
      [0, 0],
      ['Page', 'added', 'Home', only.id],
      ['Database', 'removed', 'Home', only.id],
    );
  });
});

describe('the list', () => {
  it('has pages before databases, each added, removed, changed, then by ID', () => {
    const oldEntries = [
      entry('A', '8', 'a'),
      entry('B', '1', 'a'),
      entry('C', '5', 'a'),
      entry('D', '2', 'a'),
      entry('E', '0', 'a'),
    ];
    const newEntries = [
      entry('F', 'f', 'a'),
      entry('G', '3', 'a'),
      entry('E', '0', 'a'),
      entry('C', '5', 'b'),
      entry('D', '2', 'b'),
    ];
    const changes = (kind: Change[0]): Change[] => [
      [kind, 'added', 'G', '3'.repeat(32)],
      [kind, 'added', 'F', 'f'.repeat(32)],
      [kind, 'removed', 'B', '1'.repeat(32)],
      [kind, 'removed', 'A', '8'.repeat(32)],
      [kind, 'changed', 'D', '2'.repeat(32)],
      [kind, 'changed', 'C', '5'.repeat(32)],
    ];
    const write = (list: readonly Entry[]) =>
      writeManifest({ databases: list, pages: list.toReversed() });

    for (const paths of [
      [write(oldEntries), write(newEntries)],
      [write(oldEntries.toReversed()), write(newEntries.toReversed())],
    ]) {
      expectComparison(paths, [1, 1], ...changes('Page'), ...changes('Database'));
    }
  });

  it.each<[string, () => string]>([
    ['a folder', () => writeFolder(NEW_EXPORT)],
    ['a ZIP', () => writeFullZip(NEW_EXPORT)],
    ['a manifest', () => saveManifest(writeFolder(NEW_EXPORT))],
  ])('has only the totals for %s that is given twice', (_case, prepare) => {
    const path = prepare();

    expect(run('compare-manifest', path, path)).toEqual({
      exitCode: 0,
      stdout:
        'Pages:        0 added, 0 removed, 0 changed, 2 unchanged\n' +
        'Databases:    0 added, 0 removed, 0 changed, 1 unchanged\n',
      stderr: '',
    });
    expect(run('compare-manifest', path, path, '--json')).toEqual(listedAsJson([2, 1]));
  });
});

describe('a manifest of a deleted export', () => {
  it('gives the pages and the unchanged total of compare', () => {
    const oldExport = writeFolder({
      'Home 44445555666677778888999900001111.html':
        '<title>Home</title><style>p{color:red}</style><p>Welcome</p>',
      'Old notes 22223333444455556666777788889999.html': '<title>Old notes</title><p>Done</p>',
      'Plan 11112222333344445555666677778888.html': '<title>Plan</title><p>Ship it</p>',
    });
    const newExport = writeFolder({
      'Budget 33334444555566667777888899990000.html': '<title>Budget</title><p>100</p>',
      'Home 44445555666677778888999900001111.html':
        '<title>Home</title><style>p{color:blue}</style><p>Welcome</p>',
      'Roadmap 11112222333344445555666677778888.html': '<title>Roadmap</title><p>Ship it</p>',
    });
    const compared = JSON.parse(run('compare', oldExport, newExport, '--json').stdout);
    const manifest = saveManifest(oldExport);
    rmSync(oldExport, { recursive: true });
    const result = run('compare-manifest', manifest, newExport, '--json');

    expect(result).toEqual({ exitCode: 0, stdout: expect.any(String), stderr: '' });
    const { pages, databases, unchanged } = JSON.parse(result.stdout);
    expect(compared.pages).toHaveLength(3);
    expect(pages).toHaveLength(3);
    expect(pages).toEqual(expect.arrayContaining(compared.pages));
    expect(databases).toEqual([]);
    expect(unchanged).toEqual({ pages: compared.unchanged, databases: 0 });
  });
});

describe('a file that is not a manifest', () => {
  const HOME_ENTRY = { title: 'SECRET', id: HOME_ID, sha256: HOME_SHA };
  const VALID = JSON.stringify({ pages: [HOME_ENTRY], databases: [HOME_ENTRY] });
  const withPages = (...pages: unknown[]) => JSON.stringify({ pages, databases: [] });
  const withDatabases = (...databases: unknown[]) => JSON.stringify({ pages: [], databases });
  const REPEATED = [HOME_ENTRY, { ...HOME_ENTRY, id: CALL_ID }, { ...HOME_ENTRY, title: 'Other' }];

  it.each<[string, string | Buffer]>([
    ['is empty', ''],
    ['is half a file', VALID.slice(0, VALID.length / 2)],
    ['starts with SECRET', `SECRET${VALID}`],
    ['has two byte order marks', `\ufeff\ufeff${VALID}`],
    ['is UTF-16 with a byte order mark', Buffer.from(`\ufeff${VALID}`, 'utf16le')],
    ['is UTF-16 without a byte order mark', Buffer.from(VALID, 'utf16le')],
    ['is big-endian UTF-16', Buffer.from(`\ufeff${VALID}`, 'utf16le').swap16()],
    ['is the text report', `Page: SECRET -> ${HOME_ID} (sha256: ${HOME_SHA})\n`],
    ['is null', 'null'],
    ['is a text', '"SECRET"'],
    ['is a list', JSON.stringify([HOME_ENTRY])],
    ['is an empty object', '{}'],
    ['has no list of pages', JSON.stringify({ databases: [HOME_ENTRY] })],
    ['has no list of databases', JSON.stringify({ pages: [HOME_ENTRY] })],
    ['has pages that are an object', JSON.stringify({ pages: { SECRET: 1 }, databases: [] })],
    ['has databases that are null', JSON.stringify({ pages: [HOME_ENTRY], databases: null })],
    ['has an ID twice in its pages', withPages(...REPEATED)],
    ['has an ID twice in its databases', withDatabases(...REPEATED)],
    ['is the JSON of a comparison', JSON.stringify(EXAMPLE_JSON)],
  ])('gives one error if it %s', (_case, content) => {
    expectRefused(content);
  });

  it.each<[string, unknown]>([
    ['is null', null],
    ['is a text', 'SECRET'],
    ['is a list', ['SECRET', HOME_ID, HOME_SHA]],
    ['has no title', { ...HOME_ENTRY, title: undefined, SECRET: 1 }],
    ['has a number as title', { ...HOME_ENTRY, title: 1, SECRET: 1 }],
    ['has null as title', { ...HOME_ENTRY, title: null }],
    ['has no ID', { ...HOME_ENTRY, id: undefined }],
    ['has a list as ID', { ...HOME_ENTRY, id: [HOME_ID] }],
    ['has a short ID', { ...HOME_ENTRY, id: HOME_ID.slice(1) }],
    ['has a long ID', { ...HOME_ENTRY, id: `${HOME_ID}0` }],
    ['has an upper-case ID', { ...HOME_ENTRY, id: HOME_ID.toUpperCase() }],
    ['has an ID with a line break', { ...HOME_ENTRY, id: `${HOME_ID}\n` }],
    ['has an ID that is not hex', { ...HOME_ENTRY, id: `g${HOME_ID.slice(1)}` }],
    ['has no hash', { ...HOME_ENTRY, sha256: undefined }],
    ['has a list as hash', { ...HOME_ENTRY, sha256: [HOME_SHA] }],
    ['has a short hash', { ...HOME_ENTRY, sha256: HOME_SHA.slice(1) }],
    ['has a long hash', { ...HOME_ENTRY, sha256: `${HOME_SHA}0` }],
    ['has an upper-case hash', { ...HOME_ENTRY, sha256: HOME_SHA.toUpperCase() }],
  ])('gives one error if an entry %s', (_case, bad) => {
    const good = { ...HOME_ENTRY, id: CALL_ID };

    expectRefused(withPages(good, bad));
    expectRefused(withDatabases(good, bad));
  });

  function expectRefused(content: string | Buffer): void {
    const bad = writeText(content, 'b\nad.json');
    const good = writeManifest(OLD_MANIFEST);
    const shown = bad.replaceAll('\n', '\\u000a');
    const result = {
      exitCode: 1,
      stdout: '',
      stderr: `Cannot read ${shown}: it is not a manifest, save one with manifest --json\n`,
    };

    expect(result.stderr).not.toContain('SECRET');
    for (const paths of [
      [bad, good],
      [good, bad],
    ]) {
      expect(run('compare-manifest', ...paths)).toEqual(result);
      expect(run('compare-manifest', ...paths, '--json')).toEqual(result);
    }
  }

  it('is not one with a byte order mark, unknown fields, an empty title or empty lists', () => {
    const marked = writeText(`\ufeff${JSON.stringify(OLD_MANIFEST)}`);
    const extended = writeManifest({
      version: 'SECRET',
      pages: OLD_MANIFEST.pages.map((page) => ({ ...page, SECRET: 'SECRET' })),
      databases: OLD_MANIFEST.databases.map((database) => ({ rows: ['SECRET'], ...database })),
    });
    const empty = writeManifest({ pages: [], databases: [] });
    const untitled = writeText(withPages({ ...HOME_ENTRY, title: '' }));

    expectComparison([marked, extended], [2, 1]);
    expectComparison([extended, marked], [2, 1]);
    expectComparison([empty, empty], [0, 0]);
    expectComparison([empty, untitled], [0, 0], ['Page', 'added', '', HOME_ID]);
    expectComparison(
      [extended, empty],
      [0, 0],
      ['Page', 'removed', 'Home', HOME_ID],
      ['Page', 'removed', 'Old notes', NOTES_ID],
      ['Database', 'removed', 'Tasks', TASKS_ID],
    );
  });
});

describe('control characters', () => {
  it('are escaped in the new and in the old title', () => {
    const manifest = (title: string, hash: string) => {
      const only = entry(title, '1', hash);
      return writeManifest({ pages: [only], databases: [only] });
    };
    const paths = [manifest('a\u001b[31m\nb\u007f', 'a'), manifest('c\u009b\u0007\r', 'b')];
    const id = '1'.repeat(32);
    const [title, previousTitle] = ['c\\u009b\\u0007\\u000d', 'a\\u001b[31m\\u000ab\\u007f'];
    const json = run('compare-manifest', ...paths, '--json');
    const change = { change: 'changed', title: 'c\u009b\u0007\r', id };

    expect(run('compare-manifest', ...paths)).toEqual(
      listed(
        [0, 0],
        ['Page', 'changed', title, id, previousTitle],
        ['Database', 'changed', title, id, previousTitle],
      ),
    );
    expect(json).toEqual({ exitCode: 0, stdout: expect.any(String), stderr: '' });
    expect(json.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect(JSON.parse(json.stdout)).toEqual({
      pages: [{ ...change, previousTitle: 'a\u001b[31m\nb\u007f' }],
      databases: [{ ...change, previousTitle: 'a\u001b[31m\nb\u007f' }],
      unchanged: { pages: 0, databases: 0 },
    });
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
    const args = prepare(writeManifest(OLD_MANIFEST));
    const result = { exitCode: 1, stdout: '', stderr: `${usage()}\n` };

    expect(run('compare-manifest', ...args)).toEqual(result);
    expect(run('compare-manifest', ...args, '--json')).toEqual(result);
  });

  const PROBLEMS: [string, () => string, RegExp][] = [
    [
      'a path that does not exist',
      () => join(writeFolder({}), 'no\npe.json'),
      /^Cannot inspect .+\\u000ape\.json: it does not exist\n$/,
    ],
    ['an empty folder', () => writeFolder({}), /^No Notion page found in /],
    ['a Markdown export', () => writeFolder({ [`Home ${HOME_ID}.md`]: '' }), /Markdown export/],
    [
      'a damaged ZIP',
      () => writeText(buildZip(entriesOf(NEW_EXPORT)).subarray(0, -1), 'export.zip'),
      /incomplete or damaged, download it again\n$/,
    ],
    [
      'a page in a folder that cannot be read',
      () => {
        const folder = writeFolder(NEW_EXPORT);
        chmodSync(join(folder, HOME), 0);
        return folder;
      },
      /^Cannot read Home .+\.html: EACCES\n$/,
    ],
    [
      'a database in a ZIP with a wrong CRC-32',
      () => writeZip([...entriesOf({ [HOME]: '' }), { name: TASKS, content: 'x', checksum: 1 }]),
      /incomplete or damaged \(Tasks .+\.csv\), download it again\n$/,
    ],
  ];

  it.each(PROBLEMS)('are the same as those of manifest for %s', (_case, prepare, message) => {
    const bad = prepare();
    const good = writeManifest(OLD_MANIFEST);
    const result = run('manifest', bad);

    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    for (const paths of [
      [bad, good],
      [good, bad],
    ]) {
      expect(run('compare-manifest', ...paths)).toEqual(result);
      expect(run('compare-manifest', ...paths, '--json')).toEqual(result);
    }
  });

  it('name the reason for a manifest that cannot be read', () => {
    const bad = writeManifest(OLD_MANIFEST);
    const good = writeManifest(OLD_MANIFEST);
    chmodSync(bad, 0);
    const result = { exitCode: 1, stdout: '', stderr: `Cannot read ${bad}: EACCES\n` };

    expect(run('compare-manifest', bad, good)).toEqual(result);
    expect(run('compare-manifest', good, bad, '--json')).toEqual(result);
  });

  it('are only those of the old side if both are bad', () => {
    const good = writeManifest(OLD_MANIFEST);
    const allBad = [
      writeText('SECRET'),
      writeText('{}'),
      writeFolder({}),
      join(writeFolder({}), 'missing.json'),
    ];

    for (const bad of allBad) {
      const result = run('compare-manifest', bad, good);
      expect(result).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: expect.stringMatching(/^(Cannot|No) .+\n$/),
      });
      expect(result.stderr).toContain(bad);
      for (const other of allBad) {
        expect(run('compare-manifest', bad, other)).toEqual(result);
      }
    }
  });
});

describe('two manifests with 100,000 pages each', () => {
  const pages = (title: string, hash: string, start = 0): Entry[] =>
    Array.from({ length: LARGE }, (_page, index) => ({
      title: `${title} ${index}`,
      id: (start + index).toString(16).padStart(32, '0'),
      sha256: hash.repeat(64),
    }));

  it.each<[string, Entry[], string]>([
    [
      'the same pages',
      pages('Old', 'a'),
      'Pages:        0 added, 0 removed, 0 changed, 100000 unchanged\n',
    ],
    [
      'every page changed',
      pages('New', 'b'),
      'Pages:        0 added, 0 removed, 100000 changed, 0 unchanged\n',
    ],
    [
      'no page in common',
      pages('New', 'a', LARGE),
      'Pages:        100000 added, 100000 removed, 0 changed, 0 unchanged\n',
    ],
  ])('take under two seconds with %s', (_case, newPages, totals) => {
    const paths = [
      writeManifest({ pages: pages('Old', 'a'), databases: [] }),
      writeManifest({ pages: newPages, databases: [] }),
    ];
    const startedAt = performance.now();
    const result = run('compare-manifest', ...paths);

    expect(performance.now() - startedAt).toBeLessThan(TIME_LIMIT_MS);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(totals);
  });
});

describe('usage', () => {
  it('lists compare-manifest after compare-checksums, names it twice and explains the paths', () => {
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
      ' and the older export comes first.\n\nFor compare-manifest, <old> and <new> are each a folder, a ZIP file or a .json file saved with manifest --json, and the older one comes first.\n\n',
    );
    expect(stdout).toMatch(
      /\nAdd --json to .*, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks or compare-code-blocks to print /,
    );
    expect(stdout).toMatch(
      /\nOnly .*, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far\. /,
    );
  });
});
