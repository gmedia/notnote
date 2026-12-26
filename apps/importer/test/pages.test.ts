import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const ROAD_MAP_ID = '99998888777766665555444433332222';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const CALL_ID = '11112222333344445555666677778888';
const HOME = `Home ${HOME_ID}.html`;
const CALL = `Call ${CALL_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const EXPORT_FOLDER = 'Export-01234567-89ab-cdef-0123-456789abcdef';
const TIME_LIMIT_MS = 2000;

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-pages-'));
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

function pages(files: Files) {
  return run('pages', writeFolder(files));
}

function listed(...lines: string[]) {
  const total = `Pages:        ${lines.length} (including database rows)\n`;
  return {
    exitCode: 0,
    stdout: lines.length === 0 ? total : `${lines.join('\n')}\n\n${total}`,
    stderr: '',
  };
}

function line(title: string, id: string, folder?: string): string {
  const place = folder === undefined ? '' : ` (in: ${folder})`;
  return `Page: ${title} -> https://app.notion.com/p/${id}${place}`;
}

function titled(title: string): string {
  return `<!DOCTYPE html><html><head><title>${title}</title></head><body></body></html>`;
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
  it.each(SHAPES)('has a line for each page and a total, for %s', (_case, write) => {
    const path = write({
      [HOME]: '<title>Home</title>',
      [`Home/Road map for the whole prod ${ROAD_MAP_ID}.html`]:
        '<title>Road map for the whole product &amp; team</title>',
      [`Home/Tasks ${TASKS_ID}.csv`]: 'Name\nCall\n',
      [`Home/Tasks/${CALL}`]: '<title>Call</title>',
    });

    expect(run('pages', path)).toEqual({
      exitCode: 0,
      stdout:
        'Page: Home -> https://app.notion.com/p/0123456789abcdef0123456789abcdef\n' +
        'Page: Road map for the whole product & team -> https://app.notion.com/p/99998888777766665555444433332222 (in: Home)\n' +
        'Page: Call -> https://app.notion.com/p/11112222333344445555666677778888 (in: Home/Tasks)\n' +
        '\n' +
        'Pages:        3 (including database rows)\n',
      stderr: '',
    });
  });

  it.each(SHAPES)('is in the code unit order of the paths, for %s', (_case, write) => {
    const path = write({
      [`\u00e9 ${HOME_ID}.html`]: titled('1'),
      [`b/a ${HOME_ID}.html`]: titled('2'),
      [`b ${HOME_ID}.html`]: titled('3'),
      [`a ${HOME_ID}.html`]: titled('4'),
      [`B ${HOME_ID}.html`]: titled('5'),
      [`b-c/a ${HOME_ID}.html`]: titled('6'),
    });

    expect(run('pages', path)).toEqual(
      listed(
        line('5', HOME_ID),
        line('4', HOME_ID),
        line('3', HOME_ID),
        line('6', HOME_ID, 'b-c'),
        line('2', HOME_ID, 'b'),
        line('1', HOME_ID),
      ),
    );
  });

  it('prints ids in lower case', () => {
    expect(pages({ [`Tasks ${TASKS_ID.toUpperCase()}.HTML`]: titled('Tasks') })).toEqual(
      listed(line('Tasks', TASKS_ID)),
    );
  });
});

describe('inspect counts the same pages', () => {
  it.each<[string, Files, string[]]>([
    [
      'without the page of a database',
      {
        [HOME]: titled('Home'),
        [`Tasks ${TASKS_ID}.html`]: titled('Tasks'),
        [`Home/Tasks ${TASKS_ID.toUpperCase()}_all.csv`]: 'Name\n',
      },
      [line('Home', HOME_ID)],
    ],
    [
      'with the same page in two folders',
      { [`a/${CALL}`]: titled('Call'), [`b/${CALL}`]: titled('Call') },
      [line('Call', CALL_ID, 'a'), line('Call', CALL_ID, 'b')],
    ],
    [
      'with only the page of a database',
      { [`Tasks ${TASKS_ID}.html`]: titled('Tasks'), [`Tasks ${TASKS_ID}.csv`]: 'Name\n' },
      [],
    ],
    [
      'without files that are not pages',
      {
        [HOME]: titled('Home'),
        'index.html': titled('Sitemap'),
        [`${CALL_ID}.html`]: titled('No name'),
        [`Call ${CALL_ID}.md`]: 'Call',
        [`Home/Call ${CALL_ID}.png`]: '',
        [`__MACOSX/${CALL}`]: titled('Hidden'),
      },
      [line('Home', HOME_ID)],
    ],
  ])('%s', (_case, files, lines) => {
    const folder = writeFolder(files);
    const result = run('pages', folder);

    expect(result).toEqual(listed(...lines));
    expect(run('inspect', folder).stdout.split('\n')).toContain(
      result.stdout.trimEnd().split('\n').at(-1),
    );
  });
});

describe('a title', () => {
  it.each([
    ['with entities', '<title>a &amp; b &#38; c &#x26; &lt;d&gt;</title>', 'a & b & c & <d>'],
    ['with an unknown entity', '<title>caf&eacute;</title>', 'caf&eacute;'],
    ['in upper case tags', '<TITLE>Name</TITLE>', 'Name'],
    ['with attributes', '<title lang="en" data-x=">">Name</title >', 'Name'],
    ['with a tag inside', '<title>a <b>b</b></title>', 'a <b>b</b>'],
    ['with white space around it', '<title> Name </title>', ' Name '],
    [
      'with other letters',
      '<title>\u00e9 \u65e5\u672c \u{1f600}</title>',
      '\u00e9 \u65e5\u672c \u{1f600}',
    ],
    ['after a comment', '<!-- <title>SECRET</title> --><title>Name</title>', 'Name'],
    ['after a script', '<script>"<title>SECRET</title>"</script><title>Name</title>', 'Name'],
    ['after a style', '<style>/*<title>SECRET</title>*/</style><title>Name</title>', 'Name'],
    ['before a second title', '<title>Name</title><title>SECRET</title>', 'Name'],
    ['before the body', '<title>Name</title><body><h1>SECRET</h1><p>SECRET</p></body>', 'Name'],
  ])('%s is the text of the first <title>', (_case, html, title) => {
    expect(pages({ [`File name ${HOME_ID}.html`]: html })).toEqual(listed(line(title, HOME_ID)));
  });

  it.each([
    ['there is none', '<head></head><body><h1>SECRET</h1></body>'],
    ['the page is empty', ''],
    ['it is never closed', '<title>SECRET<body>SECRET</body>'],
    ['its tag is never closed', '<title SECRET'],
    ['it is empty', '<title></title><title>SECRET</title>'],
    ['it is white space', '<title> \t\r\n</title><title>SECRET</title>'],
    ['it is a no-break space', '<title>&nbsp;&#160;&#xa0;\u00a0</title><title>SECRET</title>'],
    ['it is in a comment', '<!-- <title>SECRET</title> --><body></body>'],
    ['it is in a script', '<script><title>SECRET</title></script><body></body>'],
    ['it is in a style', '<style><title>SECRET</title></style><body></body>'],
    ['it is in an SVG in the body', '<BODY class="x"><svg><title>SECRET</title></svg></BODY>'],
  ])('comes from the file name when %s', (_case, html) => {
    expect(pages({ [`File  name ${CALL_ID} ${HOME_ID}.html`]: html })).toEqual(
      listed(line(`File  name ${CALL_ID}`, HOME_ID)),
    );
  });

  it('comes from the file name for a million unfinished tags, in under two seconds', () => {
    const folder = writeFolder({ [HOME]: '<title '.repeat(1_000_000) });
    const startedAt = performance.now();
    const result = run('pages', folder);

    expect(performance.now() - startedAt).toBeLessThan(TIME_LIMIT_MS);
    expect(result).toEqual(listed(line('Home', HOME_ID)));
  });
});

describe('a folder', () => {
  it.each<[string, string, string | undefined]>([
    ['is left out for a page at the top', '', undefined],
    ['is the path in the export', `Home ${HOME_ID}/b  c/`, `Home ${HOME_ID}/b  c`],
    ['is left out if it is the folder of the export', `${EXPORT_FOLDER}/`, undefined],
    ['starts after the folder of the export', `${EXPORT_FOLDER}/Home/a/`, 'Home/a'],
    [
      'starts after a folder of the export in upper case digits',
      `${EXPORT_FOLDER.toUpperCase().replace('EXPORT', 'Export')}/Home/`,
      'Home',
    ],
    ['keeps such a name deeper down', `Home/${EXPORT_FOLDER}/`, `Home/${EXPORT_FOLDER}`],
    ['keeps a second such name', `${EXPORT_FOLDER}/${EXPORT_FOLDER}/`, EXPORT_FOLDER],
    ['keeps a longer name', `${EXPORT_FOLDER}-Part-1/`, `${EXPORT_FOLDER}-Part-1`],
    ['keeps a name without a full id', 'Export-1/', 'Export-1'],
  ])('%s', (_case, start, folder) => {
    expect(pages({ [`${start}${CALL}`]: titled('Call') })).toEqual(
      listed(line('Call', CALL_ID, folder)),
    );
  });
});

describe('control characters', () => {
  it('are escaped in titles, file names and folders', () => {
    const result = pages({
      [`a\u001b[31m\nb/${CALL}`]: titled('c\u001b[31m\nd&#27;&#x9b;'),
      [`c/e\u0007 ${HOME_ID}.html`]: '',
    });

    expect(result).toEqual(
      listed(
        line('c\\u001b[31m\\u000ad\\u001b\\u009b', CALL_ID, 'a\\u001b[31m\\u000ab'),
        line('e\\u0007', HOME_ID, 'c'),
      ),
    );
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
        writeFileSync(path, buildZip(entriesOf({ [HOME]: '', [CALL]: '' })).subarray(0, -1));
        return [path];
      },
      /incomplete or damaged, download it again\n$/,
    ],
    ['no argument', () => [], /^NotNote importer\n/],
    ['two arguments', () => ['a', 'b'], /^NotNote importer\n/],
  ])('are the same as those of databases for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('pages', ...args);

    expect(result).toEqual(run('databases', ...args));
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
  });

  it('name a page in a folder that cannot be read, and print no list', () => {
    const folder = writeFolder({ [HOME]: titled('Home'), [`Home/${CALL}`]: titled('Call') });
    chmodSync(join(folder, 'Home', CALL), 0);

    expect(run('pages', folder)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Cannot read Home/${CALL}: EACCES\n`,
    });
  });

  const damagedCall = { name: CALL, content: titled('SECRET'), checksum: 1 };

  it.each<[string, ZipEntry[], string]>([
    ['a ZIP', [damagedCall], CALL],
    ['a part', [{ name: PART, content: buildZip([damagedCall]) }], `${PART}/${CALL}`],
  ])('name a page in %s with a wrong CRC-32, and print no list', (_case, entries, name) => {
    const path = writeZip([{ name: HOME, content: titled('Home') }, ...entries]);

    expect(run('pages', path)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Cannot inspect ${path}: the file is incomplete or damaged (${name}), download it again\n`,
    });
  });

  it('do not come from a damaged file that is not listed', () => {
    const path = writeZip([
      { name: HOME, content: titled('Home') },
      { name: 'index.html', content: 'sitemap', checksum: 1 },
      { name: `Tasks ${TASKS_ID}.csv`, content: 'Name\n', checksum: 1 },
      { name: `Tasks ${TASKS_ID}.html`, content: titled('Tasks'), checksum: 1 },
    ]);

    expect(run('pages', path)).toEqual(listed(line('Home', HOME_ID)));
  });
});

describe('usage', () => {
  it('lists both forms and says that pages works', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import pages <folder>\n  notnote-import pages <export.zip>\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. ',
    );
  });
});
