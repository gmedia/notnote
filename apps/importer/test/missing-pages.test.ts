import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const PLAN_ID = 'fedcba9876543210fedcba9876543210';
const NOTES_ID = '99998888777766665555444433332222';
const CALL_ID = '0000111122223333444455556666777f';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const SPACE_ID = '12121212343434345656565678787878';
const HOME = `Home ${HOME_ID}.html`;
const PLAN = `Plan ${PLAN_ID}.html`;
const NOTES = `Notes ${NOTES_ID}.html`;
const CALL = `Call ${CALL_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}`;
const SPACE = `General/${SPACE_ID}`;
const PART = 'Export-1-Part-1.zip';
const EXPORT_FOLDER = 'Export-01234567-89ab-cdef-0123-456789abcdef';
const TIME_LIMIT_MS = 2000;
const LARGE = 100_000;

const EXAMPLE: Files = {
  'General/12121212343434345656565678787878/Home 0123456789abcdef0123456789abcdef.html':
    '<title>Home</title>',
  'index.html':
    '<a href="General/12121212343434345656565678787878/Home 0123456789abcdef0123456789abcdef.html">Home</a>\n' +
    '<a href="General/12121212343434345656565678787878/Home 0123456789abcdef0123456789abcdef/Plan fedcba9876543210fedcba9876543210.html">Plan</a>\n',
};

const EXAMPLE_TEXT =
  'Missing page: Plan -> https://app.notion.com/p/fedcba9876543210fedcba9876543210 (in: General/12121212343434345656565678787878/Home 0123456789abcdef0123456789abcdef)\n' +
  '\n' +
  'Sitemap:      2, 1 exported, 1 missing\n';

const EXAMPLE_JSON = {
  sitemap: { total: 2, exported: 1, missing: 1 },
  missingPages: [
    {
      title: 'Plan',
      id: 'fedcba9876543210fedcba9876543210',
      folder: 'General/12121212343434345656565678787878/Home 0123456789abcdef0123456789abcdef',
    },
  ],
};

interface MissingPage {
  readonly title: string;
  readonly id: string;
  readonly folder: string;
}

interface Report {
  readonly sitemap: { readonly total: number; readonly exported: number; readonly missing: number };
  readonly missingPages: readonly MissingPage[];
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-missing-pages-'));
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

function printed(value: object) {
  return { exitCode: 0, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };
}

function report(path: string): Report {
  const { exitCode, stdout, stderr } = run('missing-pages', path, '--json');
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  return JSON.parse(stdout) as Report;
}

function missingIn(files: Files): readonly MissingPage[] {
  return report(writeFolder({ [HOME]: '', ...files })).missingPages;
}

function links(...addresses: string[]): string {
  return addresses.map((address) => `<a href="${address}">Name</a>`).join('');
}

function missing(title: string, id: string, folder = ''): MissingPage {
  return { title, id, folder };
}

const SHAPES: [string, (files: Files) => string][] = [
  ['a folder', writeFolder],
  ['a ZIP', (files) => writeZip(entriesOf(files))],
  [
    'a ZIP with a part',
    (files) => writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]),
  ],
];

describe('the example', () => {
  it.each(SHAPES)('names the lost page, for %s', (_case, write) => {
    const path = write(EXAMPLE);

    expect(run('missing-pages', path)).toEqual({ exitCode: 0, stdout: EXAMPLE_TEXT, stderr: '' });
    expect(run('missing-pages', path, '--json')).toEqual(printed(EXAMPLE_JSON));
    expect(run('missing-pages', '--json', path)).toEqual(printed(EXAMPLE_JSON));
  });
});

describe('the sitemap total', () => {
  const FILES: Files = {
    [`Part 1/${HOME}`]: '',
    [`Part 1/${TASKS}.csv`]: 'Name\n',
    [`Part 1/Tasks/${CALL}`]: '',
    'Part 1/index.html': links(
      ...[HOME, PLAN, PLAN, `Home/C# notes ${'1'.repeat(32)}.html`],
      ...[`Home/Why? Because ${'2'.repeat(32)}.html`, `Home/100% done ${'3'.repeat(32)}.html`],
      ...[`Home/Caf\u00e9 ${'4'.repeat(32)}.html`, `Home/Road%20map%20${'5'.repeat(32)}.html`],
      ...[`Home/Upper ${'ABCDEF01'.repeat(4)}.html`, `${TASKS}.html`],
      ...[`Tasks/${CALL}`, `Tasks/Lost call ${'6'.repeat(32)}.html`],
    ),
    [`Part 2/${NOTES}`]: '',
    'Part 2/index.html': links(NOTES, `Again ${PLAN_ID}.html`, `Last ${'7'.repeat(32)}.html`),
  };

  it.each(SHAPES)(
    'is that of fidelity, with an entry for each missing page, %s',
    (_case, write) => {
      const path = write(FILES);
      const fidelity = JSON.parse(run('fidelity', path, '--json').stdout) as Report;
      const { sitemap, missingPages } = report(path);

      expect(sitemap).toEqual(fidelity.sitemap);
      expect(sitemap).toEqual({ total: 12, exported: 3, missing: 9 });
      expect(missingPages).toHaveLength(sitemap.missing);
      expect(missingPages).toEqual([
        missing('Plan', PLAN_ID, 'Part 1'),
        missing('C# notes', '1'.repeat(32), 'Part 1/Home'),
        missing('Why? Because', '2'.repeat(32), 'Part 1/Home'),
        missing('100% done', '3'.repeat(32), 'Part 1/Home'),
        missing('Caf\u00e9', '4'.repeat(32), 'Part 1/Home'),
        missing('Road map', '5'.repeat(32), 'Part 1/Home'),
        missing('Upper', 'abcdef01'.repeat(4), 'Part 1/Home'),
        missing('Lost call', '6'.repeat(32), 'Part 1/Tasks'),
        missing('Last', '7'.repeat(32), 'Part 2'),
      ]);
    },
  );

  it('is the same line as in fidelity', () => {
    const path = writeFolder(FILES);
    const last = run('missing-pages', path).stdout.trimEnd().split('\n').at(-1);

    expect(last).toBe('Sitemap:      12, 3 exported, 9 missing');
    expect(run('fidelity', path).stdout.split('\n')).toContain(last);
  });

  it.each<[string, Files, Report['sitemap']]>([
    ['every listed page is there', { 'index.html': links(HOME) }, sitemapTotals(1)],
    ['the sitemap is empty', { 'index.html': '' }, sitemapTotals(0)],
    ['there is no sitemap', {}, sitemapTotals(0)],
    ['a lost page is only linked from a page', { [NOTES]: links(PLAN) }, sitemapTotals(0)],
    ['the sitemap lies below a page', { 'Home/index.html': links(PLAN) }, sitemapTotals(0)],
  ])('is the only line if %s', (_case, files, sitemap) => {
    const path = writeFolder({ [HOME]: '', ...files });

    expect(run('missing-pages', path)).toEqual({
      exitCode: 0,
      stdout: `Sitemap:      ${sitemap.total}, ${sitemap.exported} exported, 0 missing\n`,
      stderr: '',
    });
    expect(run('missing-pages', path, '--json')).toEqual(printed({ sitemap, missingPages: [] }));
  });
});

function sitemapTotals(exported: number): Report['sitemap'] {
  return { total: exported, exported, missing: 0 };
}

describe('a title', () => {
  it.each([
    ['C# notes', 'C%23 notes'],
    ['#1 plan', '%231 plan'],
    ['Why? Because', 'Why%3F Because'],
    ['100% done', '100%25 done'],
    ['50%25 off', '50%2525 off'],
    ['Caf\u00e9', 'Caf%C3%A9'],
    ['Cafe\u0301', 'Cafe%CC%81'],
    ['This & that', 'This %26 that'],
    [' two  spaces ', '%20two  spaces%20'],
    [`Copy ${NOTES_ID}`, `Copy%20${NOTES_ID}`],
  ])('%s is read as written and percent-encoded', (title, encoded) => {
    const written = `Home/${title.replaceAll('&', '&amp;')} ${PLAN_ID}.html`;
    const address = `Home/${encoded.replaceAll(' ', '%20')}%20${PLAN_ID}.html`;

    for (const link of [written, address, `${address}#top`, `${address}?pvs=4`]) {
      expect(missingIn({ 'index.html': links(link) })).toEqual([missing(title, PLAN_ID, 'Home')]);
    }
  });

  it('has no ID and no ending in upper case', () => {
    const file = `Plan ${PLAN_ID.toUpperCase()}.HTML`;

    expect(missingIn({ 'index.html': links(file) })).toEqual([missing('Plan', PLAN_ID)]);
  });

  it('is that of the file, not the text of the link', () => {
    expect(missingIn({ 'index.html': `<a href="${PLAN}">Other</a>` })).toEqual([
      missing('Plan', PLAN_ID),
    ]);
  });
});

describe('a folder', () => {
  it.each([
    ['is empty for a page at the top', 'index.html', PLAN, ''],
    [
      'is the path in the link',
      'index.html',
      `Home ${HOME_ID}/b  c/${PLAN}`,
      `Home ${HOME_ID}/b  c`,
    ],
    ['is decoded with the title', 'index.html', `My%20space/Plan%20${PLAN_ID}.html`, 'My space'],
    ['keeps accents as they are', 'index.html', `Cafe\u0301/${PLAN}`, 'Cafe\u0301'],
    ['starts at the export, not at the sitemap', 'Part 1/index.html', `a/${PLAN}`, 'Part 1/a'],
    ['starts after the folder of the export', `${EXPORT_FOLDER}/index.html`, `a/${PLAN}`, 'a'],
    ['leaves out the folder of the export', `${EXPORT_FOLDER}/index.html`, PLAN, ''],
    ['has no ./', 'index.html', `./a/./${PLAN}`, 'a'],
    ['has no ../', 'One/index.html', `../Two/a/../${PLAN}`, 'Two'],
    ['has no / at its start', 'index.html', `/General/${PLAN}`, 'General'],
    ['is empty for a page at the top after a /', 'index.html', `/${PLAN}`, ''],
    ['starts at the export after a /', 'Part 1/index.html', `/General/${PLAN}`, 'General'],
    [
      'leaves out the folder of the export after a /',
      `${EXPORT_FOLDER}/index.html`,
      `/${EXPORT_FOLDER}/General/${PLAN}`,
      'General',
    ],
    ['is that of the page for a link that ends with /', 'index.html', `a/${PLAN}/`, 'a'],
  ])('%s', (_case, sitemap, link, folder) => {
    const path = writeFolder({ [`Home/${HOME}`]: '', [sitemap]: links(link) });
    const place = folder === '' ? '' : ` (in: ${folder})`;

    expect(report(path).missingPages).toEqual([missing('Plan', PLAN_ID, folder)]);
    expect(run('missing-pages', path).stdout).toBe(
      `Missing page: Plan -> https://app.notion.com/p/${PLAN_ID}${place}\n\n` +
        'Sitemap:      1, 0 exported, 1 missing\n',
    );
  });

  it.each(['', 'Part 1/', `${EXPORT_FOLDER}/`])(
    'is the one that pages prints for a page next to it, in "%s"',
    (start) => {
      const path = writeFolder({
        [`${start}${SPACE}/${HOME}`]: '',
        [`${start}index.html`]: links(
          ...[`${SPACE}/${HOME}`, `${SPACE}/${PLAN}`, `/${start}${SPACE}/${NOTES}`],
        ),
      });
      const { pages } = JSON.parse(run('pages', path, '--json').stdout) as {
        readonly pages: readonly MissingPage[];
      };
      const folder = pages[0]?.folder;

      expect(pages).toHaveLength(1);
      expect(report(path).missingPages).toEqual([
        { title: 'Plan', id: PLAN_ID, folder },
        { title: 'Notes', id: NOTES_ID, folder },
      ]);
    },
  );
});

describe('the list', () => {
  it('is in the order of the sitemap, not of the titles, IDs or folders', () => {
    const files = [`b/${PLAN}`, `c/${CALL}`, HOME, `a/${NOTES}`];

    expect(missingIn({ 'index.html': links(...files) }).map(({ title }) => title)).toEqual([
      'Plan',
      'Call',
      'Notes',
    ]);
  });

  it('has a page once, as in its first link', () => {
    const sitemap = links(
      ...[`First/${PLAN}`, CALL, `Second/Renamed%20${PLAN_ID}.html`],
      ...[`Plan ${PLAN_ID.toUpperCase()}.html`, `First/${PLAN}#top`],
    );

    expect(missingIn({ 'index.html': sitemap })).toEqual([
      missing('Plan', PLAN_ID, 'First'),
      missing('Call', CALL_ID),
    ]);
  });

  it('has a page of two sitemaps once, as in the first one', () => {
    const path = writeFolder({
      [`Part 1/${HOME}`]: '',
      'Part 1/index.html': links(`b/${PLAN}`),
      [`Part 2/${NOTES}`]: '',
      'Part 2/index.html': links(CALL, `a/${PLAN}`),
    });

    expect(report(path).missingPages).toEqual([
      missing('Plan', PLAN_ID, 'Part 1/b'),
      missing('Call', CALL_ID, 'Part 2'),
    ]);
  });

  it('leaves out a page that is there under another name', () => {
    expect(missingIn({ [`a/Renamed ${PLAN_ID}.html`]: '', 'index.html': links(PLAN) })).toEqual([]);
  });

  it('has a lost row but not the database, which is there', () => {
    expect(
      missingIn({
        [`${TASKS}_all.csv`]: 'Name\n',
        'index.html': links(`${TASKS}.html`, `Tasks/${CALL}`),
      }),
    ).toEqual([missing('Call', CALL_ID, 'Tasks')]);
  });
});

describe('privacy', () => {
  it.each(SHAPES)('prints only the title, ID and folder of a missing page, %s', (_case, write) => {
    const path = write({
      [`SECRET ${HOME_ID}.html`]: `<title>SECRET</title><p>SECRET</p>${links(`SECRET ${CALL_ID}.html`)}`,
      [`SECRET ${TASKS_ID}.csv`]: 'SECRET\n',
      'SECRET.png': 'SECRET',
      'index.html':
        '<title>SECRET</title><p>SECRET</p>' +
        `<a href="Home/Plan%20${PLAN_ID}.html?SECRET#SECRET" title="SECRET">SECRET</a>` +
        `<a href="SECRET ${HOME_ID}.html">SECRET</a><a href="SECRET ${TASKS_ID}.html">SECRET</a>` +
        '<a href="SECRET.png">SECRET</a><img src="SECRET/lost.png" alt="SECRET">' +
        `<a href="https://www.notion.so/SECRET-${NOTES_ID}">SECRET</a>`,
    });

    expect(run('missing-pages', path)).toEqual({
      exitCode: 0,
      stdout:
        `Missing page: Plan -> https://app.notion.com/p/${PLAN_ID} (in: Home)\n\n` +
        'Sitemap:      2, 1 exported, 1 missing\n',
      stderr: '',
    });
    expect(run('missing-pages', path, '--json')).toEqual(
      printed({
        sitemap: { total: 2, exported: 1, missing: 1 },
        missingPages: [missing('Plan', PLAN_ID, 'Home')],
      }),
    );
  });
});

describe('control characters', () => {
  it.each([
    ['raw', 'a\u001b[31m\u009b', 'b\u001b\u009b'],
    ['as entities', 'a&#27;[31m&#x9b;', 'b&#x1b;&#155;'],
    ['percent-encoded', 'a%1B[31m%C2%9B', 'b%1B%C2%9B'],
  ])('are escaped in a title and a folder, %s', (form, folder, title) => {
    const space = form === 'percent-encoded' ? '%20' : ' ';
    const path = writeFolder({
      [HOME]: '',
      'index.html': links(`${folder}/${title}${space}${PLAN_ID}.html`),
    });
    const json = run('missing-pages', path, '--json').stdout;

    expect(run('missing-pages', path).stdout).toBe(
      `Missing page: b\\u001b\\u009b -> https://app.notion.com/p/${PLAN_ID} (in: a\\u001b[31m\\u009b)\n\n` +
        'Sitemap:      1, 0 exported, 1 missing\n',
    );
    expect(json).toContain('"title": "b\\u001b\\u009b"');
    expect(json).toContain('"folder": "a\\u001b[31m\\u009b"');
    expect((JSON.parse(json) as Report).missingPages).toEqual([
      missing('b\u001b\u009b', PLAN_ID, 'a\u001b[31m\u009b'),
    ]);
  });
});

describe('errors', () => {
  it.each<[string, () => string[], RegExp]>([
    ['no path', () => [], /^NotNote importer\n/],
    ['an empty path', () => [''], /^NotNote importer\n/],
    ['two paths', () => [writeFolder(EXAMPLE), 'b'], /^NotNote importer\n/],
    ['--jsn', () => ['--jsn'], /^Cannot inspect --jsn: it does not exist\n$/],
    ['a path and --jsn', () => [writeFolder(EXAMPLE), '--jsn'], /^NotNote importer\n/],
    [
      'a missing path',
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
  ])('are those of pages for %s', (_case, prepare, message) => {
    const args = prepare();

    for (const flags of [[], ['--json']]) {
      const result = run('missing-pages', ...args, ...flags);
      expect(result).toEqual(run('pages', ...args, ...flags));
      expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    }
  });

  it.each<[string, () => string, RegExp]>([
    [
      'cannot be read',
      () => {
        const folder = writeFolder(EXAMPLE);
        chmodSync(join(folder, 'index.html'), 0);
        return folder;
      },
      /^Cannot read index\.html: EACCES\n$/,
    ],
    [
      'is damaged in a ZIP',
      () =>
        writeZip([
          { name: HOME, content: '' },
          { name: 'index.html', content: links(PLAN), checksum: 1 },
        ]),
      /incomplete or damaged \(index\.html\), download it again\n$/,
    ],
  ])('are those of fidelity if the sitemap %s', (_case, prepare, message) => {
    const path = prepare();

    for (const flags of [[], ['--json']]) {
      const result = run('missing-pages', path, ...flags);
      expect(result).toEqual(run('fidelity', path, ...flags));
      expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    }
  });
});

describe('a large sitemap', () => {
  it.each([[[]], [['--json']]])('takes under two seconds for 100,000 missing pages %j', (flags) => {
    const id = (index: number) => index.toString(16).padStart(32, '0');
    const names = Array.from(
      { length: LARGE },
      (_, index) => `${SPACE}/Home ${HOME_ID}/Page ${index} ${id(index)}.html`,
    );
    const path = writeFolder({ [HOME]: '', 'index.html': links(...names) });
    const startedAt = performance.now();
    const { exitCode, stdout } = run('missing-pages', path, ...flags);

    expect(performance.now() - startedAt).toBeLessThan(TIME_LIMIT_MS);
    expect(exitCode).toBe(0);
    if (flags.length > 0) {
      expect((JSON.parse(stdout) as Report).missingPages).toHaveLength(LARGE);
    } else {
      expect(stdout.endsWith(`\n\nSitemap:      ${LARGE}, 0 exported, ${LARGE} missing\n`)).toBe(
        true,
      );
    }
  });
});

describe('a long link', () => {
  it.each(['missing-pages', 'fidelity'])('takes %s under two seconds', (command) => {
    const slashes = '/'.repeat(1_000_000);
    const sitemap = links(`a${slashes}${PLAN}`, `b/${CALL}${slashes}`);
    const path = writeFolder({ [HOME]: '', 'index.html': sitemap });
    const startedAt = performance.now();
    const { exitCode, stdout } = run(command, path);

    expect(performance.now() - startedAt).toBeLessThan(TIME_LIMIT_MS);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('Sitemap:      2, 0 exported, 2 missing\n');
    expect(report(path).missingPages).toEqual([
      missing('Plan', PLAN_ID, 'a'),
      missing('Call', CALL_ID, 'b'),
    ]);
  });
});

describe('usage', () => {
  it('lists both forms after page-tree and says that missing-pages works', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import page-tree <export.zip>\n' +
        '  notnote-import missing-pages <folder>\n' +
        '  notnote-import missing-pages <export.zip>\n' +
        '  notnote-import compare <old> <new>\n',
    );
    expect(stdout).toMatch(/\nAdd --json to .+, page-tree, missing-pages, compare, .+ as JSON\.\n/);
    expect(stdout).toMatch(
      /\nOnly inspect, .+, page-tree, missing-pages, compare, .+ work so far\./,
    );
  });
});
