import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const TASKS_ID = '1123456789abcdef0123456789abcdef';
const HOME = `Home ${HOME_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const SECOND_PART = 'Export-1-Part-2.zip';
const EXPORT_FOLDER = 'Export-01234567-89ab-cdef-0123-456789abcdef';
const ENCRYPTED = 1;
const UNKNOWN_METHOD = 99;

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-attachments-'));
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

function listed(...files: [path: string, bytes: number][]) {
  const lines = files.map(([path, bytes]) => `Attachment: ${path} (bytes: ${bytes})\n`);
  const total = files.reduce((sum, [, bytes]) => sum + bytes, 0);
  return {
    exitCode: 0,
    stdout:
      (lines.length === 0 ? '' : `${lines.join('')}\n`) +
      `Attachments:  ${files.length}\nBytes:        ${total}\n`,
    stderr: '',
  };
}

function attachmentsLine(stdout: string): string | undefined {
  return stdout.split('\n').find((line) => line.startsWith('Attachments:'));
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
  it.each(SHAPES)('has a line for each attachment and two totals, for %s', (_case, write) => {
    const path = write({
      [HOME]: '<title>Home</title>',
      'Home/launch.mp4': 'made-up video',
      'Home/notes.pdf': 'pages',
      'Home/photo.png': 'image',
    });

    expect(run('attachments', path)).toEqual({
      exitCode: 0,
      stdout:
        'Attachment: Home/launch.mp4 (bytes: 13)\n' +
        'Attachment: Home/notes.pdf (bytes: 5)\n' +
        'Attachment: Home/photo.png (bytes: 5)\n' +
        '\n' +
        'Attachments:  3\n' +
        'Bytes:        23\n',
      stderr: '',
    });
  });

  it('leaves out pages, databases, the sitemap, system files and parts in a folder', () => {
    const folder = writeFolder({
      [HOME]: '<title>Home</title>',
      [`Tasks ${TASKS_ID}.csv`]: 'database',
      'index.html': 'sitemap',
      '.DS_Store': 'system',
      '__MACOSX/photo.png': 'system',
      [PART]: 'part',
      'ExportBlock-1-Part-1.zip': 'leftover part',
      'Home/files.zip': 'archive',
      'Home/index.html': 'upload',
      'Home/table.csv': 'a,b',
    });

    expect(run('attachments', folder)).toEqual({
      exitCode: 0,
      stdout:
        'Attachment: ExportBlock-1-Part-1.zip (bytes: 13)\n' +
        'Attachment: Home/files.zip (bytes: 7)\n' +
        'Attachment: Home/index.html (bytes: 6)\n' +
        'Attachment: Home/table.csv (bytes: 3)\n' +
        '\n' +
        'Attachments:  4\n' +
        'Bytes:        29\n',
      stderr: '',
    });
  });

  it.each(SHAPES)('has only two totals of 0 without attachments, for %s', (_case, write) => {
    expect(run('attachments', write({ [HOME]: '<title>Home</title>' }))).toEqual({
      exitCode: 0,
      stdout: 'Attachments:  0\nBytes:        0\n',
      stderr: '',
    });
  });
});

describe('inspect counts the same attachments', () => {
  it.each<[string, Files, [string, number][]]>([
    ['without any', { [HOME]: '', 'index.html': 'sitemap' }, []],
    [
      'with an empty file and the same name in two folders',
      { [HOME]: '', 'a/x.png': '', 'b/x.png': 'image' },
      [
        ['b/x.png', 5],
        ['a/x.png', 0],
      ],
    ],
    [
      'with a sitemap in the folder of the export',
      {
        [`${EXPORT_FOLDER}/${HOME}`]: '',
        [`${EXPORT_FOLDER}/index.html`]: 'sitemap',
        [`${EXPORT_FOLDER}/Home/INDEX.HTML`]: 'upload',
        'index.html': 'other',
      },
      [
        [`${EXPORT_FOLDER}/Home/INDEX.HTML`, 6],
        ['index.html', 5],
      ],
    ],
    [
      'with names that look like pages and databases',
      {
        [HOME]: '',
        [`Tasks ${TASKS_ID}.html`]: 'page of a database',
        [`Tasks ${TASKS_ID}_all.csv`]: 'Name\n',
        [`${HOME_ID}.html`]: 'no title',
        [`Home/Call ${TASKS_ID}.png`]: 'image',
        'Home/Thumbs.db': 'system',
      },
      [
        [`${HOME_ID}.html`, 8],
        [`Home/Call ${TASKS_ID}.png`, 5],
      ],
    ],
  ])('%s', (_case, files, attachments) => {
    for (const [, write] of SHAPES) {
      const path = write(files);
      const result = run('attachments', path);

      expect(result).toEqual(listed(...attachments));
      expect(attachmentsLine(run('inspect', path).stdout)).toBe(attachmentsLine(result.stdout));
    }
  });
});

describe('an uploaded ZIP that is named like an export part', () => {
  function expectOneAttachment(path: string, attachment: string) {
    expect(run('attachments', path)).toEqual(listed([attachment, 7]));
    expect(run('inspect', path)).toEqual({
      exitCode: 0,
      stdout:
        'Pages:        1 (including database rows)\n' +
        'Databases:    0\n' +
        'Attachments:  1\n' +
        'Local links:  1, 0 missing\n',
      stderr: '',
    });
  }

  const html = '<a href="Home/Export-2-Part-1.zip">Archive</a>';

  it.each(SHAPES)('is listed in the folder of a page, for %s', (_case, write) => {
    const path = write({ [HOME]: html, 'Home/Export-2-Part-1.zip': 'archive' });

    expectOneAttachment(path, 'Home/Export-2-Part-1.zip');
  });

  it.each(SHAPES)('is listed below the folder of the export, for %s', (_case, write) => {
    const path = write({
      [`${EXPORT_FOLDER}/${HOME}`]: html,
      [`${EXPORT_FOLDER}/Home/Export-2-Part-1.zip`]: 'archive',
    });

    expectOneAttachment(path, `${EXPORT_FOLDER}/Home/Export-2-Part-1.zip`);
  });
});

describe('the order', () => {
  it.each(SHAPES)('is by size, largest first, and then by path, for %s', (_case, write) => {
    const path = write({
      [HOME]: '',
      '\uff5e.png': 'same',
      '\u{1f600}.png': 'same',
      'z.png': 'the largest',
      'b/a.png': 'same',
      'b.png': 'same',
      'b-c/a.png': 'same',
      'a.png': 'same',
      'B.png': 'same',
      '0.png': '1',
      'c.png': '1234567890',
    });

    expect(run('attachments', path)).toEqual(
      listed(
        ['z.png', 11],
        ['c.png', 10],
        ['B.png', 4],
        ['a.png', 4],
        ['b-c/a.png', 4],
        ['b.png', 4],
        ['b/a.png', 4],
        ['\u{1f600}.png', 4],
        ['\uff5e.png', 4],
        ['0.png', 1],
      ),
    );
  });
});

describe('a path', () => {
  it.each(SHAPES)('is printed as it is in the export, for %s', (_case, write) => {
    const path = write({
      [`${EXPORT_FOLDER}/${HOME}`]: '',
      [`${EXPORT_FOLDER}/Home/%D0%BA.png`]: '1234',
      [`${EXPORT_FOLDER}/Home/a  &amp; e\u0301.png`]: '123',
      [`${EXPORT_FOLDER}/Home/a\u001b[31m\nb.png`]: '12',
    });

    expect(run('attachments', path)).toEqual(
      listed(
        [`${EXPORT_FOLDER}/Home/%D0%BA.png`, 4],
        [`${EXPORT_FOLDER}/Home/a  &amp; e\u0301.png`, 3],
        [`${EXPORT_FOLDER}/Home/a\\u001b[31m\\u000ab.png`, 2],
      ),
    );
  });
});

describe('a size', () => {
  it('needs no permission to read the file in a folder', () => {
    const folder = writeFolder({ [HOME]: '', 'Home/a.png': 'image' });
    chmodSync(join(folder, 'Home/a.png'), 0);
    chmodSync(join(folder, HOME), 0);

    expect(run('attachments', folder)).toEqual(listed(['Home/a.png', 5]));
  });

  const unreadable: ZipEntry[] = [
    { name: HOME, content: '<title>Home</title>', checksum: 1 },
    { name: 'checksum.png', content: 'image', checksum: 1, size: 30 },
    { name: 'method.png', content: 'image', method: UNKNOWN_METHOD, size: 20 },
    { name: 'encrypted.png', content: 'image', flags: ENCRYPTED, size: 10 },
  ];

  it.each<[string, ZipEntry[]]>([
    ['a ZIP', unreadable],
    ['a part', [{ name: PART, content: buildZip(unreadable) }]],
  ])('is the declared one for content in %s that cannot be read', (_case, entries) => {
    expect(run('attachments', writeZip(entries))).toEqual(
      listed(['checksum.png', 30], ['method.png', 20], ['encrypted.png', 10]),
    );
  });

  it('can add up to more than 32 bits', () => {
    const path = writeZip([
      { name: HOME },
      { name: 'a.mp4', size: 3_000_000_000 },
      { name: 'b.mp4', size: 3_000_000_000 },
    ]);

    expect(run('attachments', path)).toEqual({
      exitCode: 0,
      stdout:
        'Attachment: a.mp4 (bytes: 3000000000)\n' +
        'Attachment: b.mp4 (bytes: 3000000000)\n' +
        '\n' +
        'Attachments:  2\n' +
        'Bytes:        6000000000\n',
      stderr: '',
    });
  });

  it('is that of the later part for a path in two parts', () => {
    const path = writeZip([
      { name: SECOND_PART, content: buildZip(entriesOf({ 'a.png': 'later' })) },
      { name: PART, content: buildZip(entriesOf({ [HOME]: '', 'a.png': 'the earlier one' })) },
    ]);

    expect(run('attachments', path)).toEqual(listed(['a.png', 5]));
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
        writeFileSync(path, buildZip(entriesOf({ [HOME]: '', 'a.png': '' })).subarray(0, -1));
        return [path];
      },
      /incomplete or damaged, download it again\n$/,
    ],
    ['no argument', () => [], /^NotNote importer\n/],
    ['two arguments', () => ['a', 'b'], /^NotNote importer\n/],
  ])('are the same as those of pages for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('attachments', ...args);

    expect(result).toEqual(run('pages', ...args));
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
  });

  it('name a file whose size cannot be read, and print no list', () => {
    const folder = writeFolder({ [HOME]: '', 'a.png': 'image', 'Home/a.png': 'image' });
    const parent = join(folder, 'Home');
    chmodSync(parent, 0o400);
    cleanups.push(() => chmodSync(parent, 0o700));

    expect(run('attachments', folder)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'Cannot read Home/a.png: EACCES\n',
    });
  });
});

describe('usage', () => {
  it('lists both forms and says that attachments works', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import attachments <folder>\n  notnote-import attachments <export.zip>\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. ',
    );
  });
});
