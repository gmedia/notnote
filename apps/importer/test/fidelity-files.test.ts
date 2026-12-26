import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const CHILD_ID = '99998888777766665555444433332222';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const CALL_ID = '0000111122223333444455556666777f';
const MISSING_ID = 'fedcba9876543210fedcba9876543210';
const HOME = `Home ${HOME_ID}.html`;
const CHILD = `Home/Child ${CHILD_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}`;
const PART = 'Export-1-Part-1.zip';
const BLOCK = '<p id="11111111-1111-1111-1111-111111111111">Text</p>';
const UNKNOWN_BLOCK = '<div id="22222222-2222-2222-2222-222222222222"></div>';
const EXPIRING = 'https://file.notion.so/f/f/a/b/lost.png?expirationTimestamp=1';
const NO_FILES = { total: 0, retrieved: 0, missing: 0, expiring: 0 };
const ONE_RETRIEVED = { total: 1, retrieved: 1, missing: 0, expiring: 0 };
const ONE_MISSING = { total: 1, retrieved: 0, missing: 1, expiring: 0 };
const ONE_EXPIRING = { total: 1, retrieved: 0, missing: 0, expiring: 1 };

const EXAMPLE: Files = {
  'Home 0123456789abcdef0123456789abcdef.html':
    '<title>Home</title><div class="page-body"><p id="11111111-1111-1111-1111-111111111111">Text</p><img src="Home/kept.png"><img src="https://file.notion.so/f/f/a/b/lost.png?expirationTimestamp=1"></div>',
  'Home/kept.png': 'x',
};

const EXAMPLE_TEXT =
  'Pages:        1\n' +
  'Sitemap:      0, 0 exported, 0 missing\n' +
  'Blocks:       1\n' +
  'Native:       1 (100.0%)\n' +
  'Placeholders: 0 (0.0%)\n' +
  'Links:        1, 1 resolved, 0 missing\n' +
  'Expiring:     1\n' +
  'Outside:      0\n' +
  'Relations:    0, 0 resolved, 0 missing\n' +
  'Files:        2, 1 retrieved, 0 missing, 1 expiring\n' +
  'Unsupported:  0\n';

const EXAMPLE_JSON = {
  pages: 1,
  sitemap: { total: 0, exported: 0, missing: 0 },
  blocks: { total: 1, native: 1, placeholders: 0, nativeCoverage: 1, placeholderRate: 0 },
  links: { local: 1, resolved: 1, missing: 0, expiring: 1, outside: 0 },
  relations: { total: 0, resolved: 0, missing: 0 },
  files: { total: 2, retrieved: 1, missing: 0, expiring: 1 },
  unsupported: [],
};

const EXAMPLE_TARGETS = {
  pageCoverage: { actual: 1, target: 1, passed: true },
  nativeBlockCoverage: { actual: 1, target: 0.95, passed: true },
  placeholderRate: { actual: 0, target: 0.05, passed: true },
  linkResolution: { actual: 1, target: 0.98, passed: true },
  relationIntegrity: { actual: 1, target: 0.98, passed: true },
  fileRetrieval: { actual: 0.5, target: 0.995, passed: false },
};

const FLAGS = [[], ['--json'], ['--check'], ['--json', '--check']];

interface Report {
  readonly links: object;
  readonly files: object;
  readonly targets: Readonly<Record<string, object>>;
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-fidelity-files-'));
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

function printed(value: object, exitCode: number) {
  return { exitCode, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };
}

function checked(path: string): Report {
  return JSON.parse(run('fidelity', path, '--check', '--json').stdout) as Report;
}

function filesOf(files: Files): object {
  return checked(writeFolder(files)).files;
}

function link(address: string): string {
  return `<a href="${address}">Name</a>`;
}

function page(...addresses: string[]): string {
  return `<title>Name</title><div class="page-body">${BLOCK}${addresses.map(link).join('')}</div>`;
}

function withImages(retrieved: number, missing: number): Files {
  const kept = Array.from({ length: retrieved }, (_, index) => `kept-${index}.png`);
  const lost = Array.from({ length: missing }, (_, index) => `lost-${index}.png`);
  return {
    [HOME]: page(...kept, ...lost),
    ...Object.fromEntries(kept.map((name) => [name, 'image'])),
  };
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
  it.each(SHAPES)('misses only fileRetrieval, for %s', (_case, write) => {
    const path = write(EXAMPLE);

    expect(run('fidelity', path, '--check')).toEqual({
      exitCode: 2,
      stdout: `${EXAMPLE_TEXT}Missed: fileRetrieval 50.0% < 99.5%\n`,
      stderr: '',
    });
    expect(run('fidelity', path, '--check', '--json')).toEqual(
      printed({ ...EXAMPLE_JSON, targets: EXAMPLE_TARGETS }, 2),
    );
  });

  it.each(SHAPES)('exits 0 without --check, for %s', (_case, write) => {
    const path = write(EXAMPLE);

    expect(run('fidelity', path)).toEqual({ exitCode: 0, stdout: EXAMPLE_TEXT, stderr: '' });
    expect(run('fidelity', path, '--json')).toEqual(printed(EXAMPLE_JSON, 0));
  });
});

describe('what is not a file', () => {
  it.each([
    ['a page', CHILD],
    ['a page with an upper-case ending', `Home/Child ${CHILD_ID.toUpperCase()}.HTML`],
    ['a database CSV', `${TASKS}.csv`],
    ['a database CSV with all rows', `${TASKS}_all.csv`],
    ['a data source CSV', `${TASKS}_Source ${CHILD_ID}.csv`],
    ['a database page', `${TASKS}.html`],
    ['the sitemap', 'index.html'],
  ])('is %s, in the export or not', (_case, name) => {
    const home = { [HOME]: page(name) };
    const without = checked(writeFolder(home));
    const present = checked(writeFolder({ ...home, [name]: '' }));

    expect(without.links).toMatchObject({ local: 1, resolved: 0, missing: 1 });
    expect(without.files).toEqual(NO_FILES);
    expect(present.links).toMatchObject({ local: 1, resolved: 1, missing: 0 });
    expect(present.files).toEqual(NO_FILES);
  });

  it.each([
    ['another website', 'https://example.com/picture.png'],
    ['a page on Notion', `https://www.notion.so/Old-${MISSING_ID}`],
    ['a file server without encryption', 'http://file.notion.so/f/picture.png'],
    ['a file server with a port', 'https://file.notion.so:8443/f/picture.png'],
    ['a host with a similar name', 'https://file.notion.so.example.com/f/picture.png'],
    ['an address without a scheme', '//file.notion.so/f/picture.png'],
    ['an email address', 'mailto:name@example.com'],
    ['embedded data', 'data:image/png;base64,AAAA'],
    ['an anchor', '#top'],
    ['the page itself', '?query'],
  ])('is %s', (_case, address) => {
    expect(filesOf({ [HOME]: page(address) })).toEqual(NO_FILES);
  });

  it('is a file in the export that no page uses', () => {
    expect(filesOf({ [HOME]: page(), 'unused.png': '', 'Home/unused.pdf': '' })).toEqual(NO_FILES);
  });

  it.each([
    ['composed', 'Caf\u00e9'],
    ['decomposed', 'Cafe\u0301'],
  ])('is the sitemap in a topmost folder with a %s accent', (_case, folder) => {
    const home = { [`${folder}/${HOME}`]: page('index.html') };

    expect(filesOf(home)).toEqual(NO_FILES);
    expect(filesOf({ ...home, [`${folder}/index.html`]: '' })).toEqual(NO_FILES);
  });
});

describe('what is a file', () => {
  it.each([
    ['an image', 'Home/picture.png'],
    ['an HTML file without a title', `${CHILD_ID}.html`],
    ['an HTML file without an ID', 'upload.html'],
    ['a CSV file without an ID', 'data.csv'],
    ['an index.html below the sitemap', 'Home/index.html'],
    ['a Markdown file', `Notes ${CHILD_ID}.md`],
  ])('is %s, in the export or not', (_case, name) => {
    const home = { [HOME]: page(name) };

    expect(filesOf(home)).toEqual(ONE_MISSING);
    expect(filesOf({ ...home, [name]: '' })).toEqual(ONE_RETRIEVED);
  });

  it.each([
    ['a folder', 'Home/'],
    ['a path from the root', '/plan.pdf'],
    ['a path out of the export', '../plan.pdf'],
  ])('is a link to %s, which is missing', (_case, address) => {
    expect(filesOf({ [HOME]: page(address), 'plan.pdf': '', 'Home/kept.png': '' })).toEqual(
      ONE_MISSING,
    );
  });

  it.each([
    ['file.notion.so', 'https://file.notion.so/f/lost.png?signature=1'],
    ['file.notion.com', 'https://file.notion.com/f/lost.png'],
    [
      'a bucket host',
      'https://prod-files-secure.s3.us-west-2.amazonaws.com/a/lost.png?X-Amz-Expires=3600',
    ],
    [
      'a bucket path',
      'https://s3.us-west-2.amazonaws.com/secure.notion-static.com/a/lost.png?X-Amz-Expires=3600',
    ],
  ])('is an address on %s, which is expiring', (_case, address) => {
    const path = writeFolder({ [HOME]: page(address) });
    const { expiring } = JSON.parse(run('inspect', path, '--json').stdout) as {
      readonly expiring: readonly unknown[];
    };

    expect(expiring).toHaveLength(1);
    expect(checked(path).files).toEqual(ONE_EXPIRING);
  });

  it('is also a file that only the sitemap or a database page uses', () => {
    expect(
      filesOf({
        [HOME]: page(),
        [`${TASKS}.csv`]: 'Name\n',
        [`${TASKS}.html`]: page('database.png', 'https://file.notion.so/f/database.png'),
        'index.html': link('sitemap.png') + link('https://file.notion.so/f/sitemap.png'),
        'sitemap.png': '',
      }),
    ).toEqual({ total: 4, retrieved: 1, missing: 1, expiring: 2 });
  });

  it('is not looked for in an attachment', () => {
    expect(filesOf({ [HOME]: page('upload.html'), 'upload.html': link('lost.png') })).toEqual(
      ONE_RETRIEVED,
    );
  });
});

describe('the count', () => {
  it('has a local file once, however many pages use it', () => {
    const path = writeFolder({
      [HOME]: page('Home/kept.png', './Home/kept.png', 'Home/lost.png'),
      [CHILD]: page('kept.png', '../Home/kept.png?again', 'lost.png'),
      'Home/kept.png': '',
    });

    expect(checked(path)).toMatchObject({
      links: { local: 4, resolved: 2, missing: 2 },
      files: { total: 2, retrieved: 1, missing: 1, expiring: 0 },
      targets: { linkResolution: { actual: 0.5 }, fileRetrieval: { actual: 0.5 } },
    });
  });

  it('has an address once, whatever its signature', () => {
    const path = writeFolder({
      [HOME]: page(`${EXPIRING}&amp;signature=1`, `${EXPIRING}&amp;signature=2#page`),
      [CHILD]: page(`${EXPIRING}&amp;signature=3`),
    });

    expect(checked(path)).toMatchObject({ links: { expiring: 2 }, files: ONE_EXPIRING });
  });

  it('keeps files with the same name in different folders apart', () => {
    expect(
      filesOf({
        [HOME]: page('picture.png', 'https://file.notion.so/a/picture.png'),
        [CHILD]: page('picture.png', 'https://file.notion.so/b/picture.png'),
        'Home/picture.png': '',
      }),
    ).toEqual({ total: 4, retrieved: 1, missing: 1, expiring: 2 });
  });
});

describe('the lookup', () => {
  it.each([
    ['percent-encoding', 'Home/my%20plan%20%231.pdf', 'Home/my plan #1.pdf'],
    ['a name that holds a percent sign', 'my%20plan.pdf', 'my%20plan.pdf'],
    ['a query and a fragment', 'plan.pdf?download=1#page=2', 'plan.pdf'],
    ['an entity', 'this &amp; that.pdf', 'this & that.pdf'],
    ['a composed link to a decomposed name', 'caf\u00e9.png', 'cafe\u0301.png'],
    ['a decomposed link to a composed name', 'cafe\u0301.png', 'caf\u00e9.png'],
    ['a system file', 'Thumbs.db', 'Thumbs.db'],
  ])('finds a file by %s', (_case, address, name) => {
    const path = writeFolder({ [HOME]: page(address), [name]: '' });

    expect(checked(path)).toMatchObject({
      links: { local: 1, resolved: 1, missing: 0 },
      files: ONE_RETRIEVED,
    });
  });

  it('never finds an expiring address, even next to a file with its name', () => {
    expect(filesOf({ [HOME]: page(EXPIRING), 'lost.png': '', 'f/f/a/b/lost.png': '' })).toEqual(
      ONE_EXPIRING,
    );
  });

  it('does not open the file', () => {
    const path = writeZip([
      { name: HOME, content: page('damaged.png') },
      { name: 'damaged.png', content: 'image', checksum: 1 },
    ]);

    expect(checked(path).files).toEqual(ONE_RETRIEVED);
  });
});

describe('the target', () => {
  it('passes with 199 of 200 files', () => {
    const path = writeFolder(withImages(199, 1));
    const result = run('fidelity', path, '--check');

    expect(result).toEqual({ ...run('fidelity', path), exitCode: 0 });
    expect(result.stdout).toContain('\nFiles:        200, 199 retrieved, 1 missing, 0 expiring\n');
    expect(checked(path).targets.fileRetrieval).toEqual({
      actual: 0.995,
      target: 0.995,
      passed: true,
    });
  });

  it('fails with 198 of 199 files', () => {
    const path = writeFolder(withImages(198, 1));
    const plain = run('fidelity', path);

    expect(plain.exitCode).toBe(0);
    expect(plain.stdout).toContain('\nFiles:        199, 198 retrieved, 1 missing, 0 expiring\n');
    expect(run('fidelity', path, '--check')).toEqual({
      exitCode: 2,
      stdout: `${plain.stdout}Missed: fileRetrieval 99.5% < 99.5%\n`,
      stderr: '',
    });
    expect(checked(path).targets.fileRetrieval).toEqual({
      actual: 198 / 199,
      target: 0.995,
      passed: false,
    });
  });

  it('passes without files', () => {
    const path = writeFolder({ [HOME]: page() });
    const result = run('fidelity', path, '--check');

    expect(result).toEqual({ ...run('fidelity', path), exitCode: 0 });
    expect(result.stdout).toContain('\nFiles:        0, 0 retrieved, 0 missing, 0 expiring\n');
    expect(checked(path).targets.fileRetrieval).toEqual({ actual: 1, target: 0.995, passed: true });
  });

  it('is missed for one of two images, however many page links work', () => {
    const pages = Array.from(
      { length: 60 },
      (_, index) => `Home/Page ${index.toString(16).padStart(32, 'a')}.html`,
    );
    const path = writeFolder({
      [HOME]: page('kept.png', 'lost.png', ...pages),
      'kept.png': '',
      ...Object.fromEntries(pages.map((name) => [name, page()])),
    });
    const plain = run('fidelity', path);

    expect(run('fidelity', path, '--check')).toEqual({
      exitCode: 2,
      stdout: `${plain.stdout}Missed: fileRetrieval 50.0% < 99.5%\n`,
      stderr: '',
    });
    expect(checked(path)).toMatchObject({
      links: { local: 62, resolved: 61, missing: 1 },
      files: { total: 2, retrieved: 1, missing: 1, expiring: 0 },
      targets: { linkResolution: { actual: 61 / 62, passed: true } },
    });
  });

  it('is the last one when all five are missed', () => {
    const path = writeFolder({
      [HOME]: page('lost.png') + `<div class="page-body">${UNKNOWN_BLOCK}</div>`,
      [`${TASKS}.csv`]: 'Name,Project\n',
      [`Tasks/Call ${CALL_ID}.html`]:
        '<table class="properties"><tr class="property-row property-row-relation">' +
        `<th>Project</th><td>${link(`Old%20${MISSING_ID}.html`)}</td></tr></table>`,
    });
    const result = run('fidelity', path, '--check');

    expect(result.exitCode).toBe(2);
    expect(result.stdout.split('\n').slice(-6)).toEqual([
      'Missed: nativeBlockCoverage 50.0% < 95.0%',
      'Missed: placeholderRate 50.0% > 5.0%',
      'Missed: linkResolution 0.0% < 98.0%',
      'Missed: relationIntegrity 0.0% < 98.0%',
      'Missed: fileRetrieval 0.0% < 99.5%',
      '',
    ]);
    expect(Object.keys(checked(path).targets)).toEqual([
      'pageCoverage',
      'nativeBlockCoverage',
      'placeholderRate',
      'linkResolution',
      'relationIntegrity',
      'fileRetrieval',
    ]);
  });
});

describe('privacy', () => {
  it.each(SHAPES)('prints no file name, address or page text, for %s', (_case, write) => {
    const path = write({
      [`SECRET/SECRET ${HOME_ID}.html`]:
        '<title>SECRET</title><div class="page-body">SECRET' +
        '<img src="SECRET/SECRET-kept.png" alt="SECRET"><img src="SECRET/SECRET-lost.png">' +
        '<img src="https://file.notion.so/SECRET/SECRET.png?signature=SECRET#SECRET">' +
        '<a href="https://example.com/SECRET">SECRET</a></div>',
      'SECRET/SECRET/SECRET-kept.png': 'SECRET',
      'SECRET/SECRET/SECRET-unused.png': 'SECRET',
    });

    for (const flags of FLAGS) {
      const { exitCode, stdout, stderr } = run('fidelity', path, ...flags);
      expect({ exitCode, stderr }).toEqual({
        exitCode: flags.includes('--check') ? 2 : 0,
        stderr: '',
      });
      if (flags.includes('--json')) {
        expect(JSON.parse(stdout)).toMatchObject({
          files: { total: 3, retrieved: 1, missing: 1, expiring: 1 },
        });
      } else {
        expect(stdout).toContain('\nFiles:        3, 1 retrieved, 1 missing, 1 expiring\n');
      }
      expect(stdout).not.toMatch(new RegExp(`SECRET|${HOME_ID}|notion\\.so|\\.png`, 'i'));
    }
  });
});
