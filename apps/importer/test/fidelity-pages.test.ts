import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const CHILD_ID = '99998888777766665555444433332222';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const CALL_ID = '0000111122223333444455556666777f';
const LOST_ID = 'fedcba9876543210fedcba9876543210';
const SPACE_ID = '12121212343434345656565678787878';
const HOME = `Home ${HOME_ID}.html`;
const CHILD = `Child ${CHILD_ID}.html`;
const LOST = `Lost ${LOST_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}`;
const CALL = `Tasks/Call ${CALL_ID}.html`;
const SPACE = `General/${SPACE_ID}`;
const PART = 'Export-1-Part-1.zip';
const BLOCK = '<p id="11111111-1111-1111-1111-111111111111">Text</p>';
const UNKNOWN_BLOCK = '<div id="22222222-2222-2222-2222-222222222222"></div>';
const NO_PAGES = { total: 0, exported: 0, missing: 0 };
const ONE_EXPORTED = { total: 1, exported: 1, missing: 0 };
const ONE_MISSING = { total: 1, exported: 0, missing: 1 };
const ONE_OF_TWO = { total: 2, exported: 1, missing: 1 };

const EXAMPLE_NUMBERS = Array.from({ length: 50 }, (_, index) => index + 1);
const EXAMPLE_SITEMAP = EXAMPLE_NUMBERS.map(
  (number) => `<a href="${exampleName(number)}">Page ${number}</a>`,
).join('');
const EXAMPLE = exampleIn('');

const EXAMPLE_TEXT =
  'Pages:        49\n' +
  'Sitemap:      50, 49 exported, 1 missing\n' +
  'Blocks:       49\n' +
  'Native:       49 (100.0%)\n' +
  'Placeholders: 0 (0.0%)\n' +
  'Links:        50, 49 resolved, 1 missing\n' +
  'Expiring:     0\n' +
  'Outside:      0\n' +
  'Relations:    0, 0 resolved, 0 missing\n' +
  'Files:        0, 0 retrieved, 0 missing, 0 expiring\n' +
  'Unsupported:  0\n';

const EXAMPLE_JSON = {
  pages: 49,
  sitemap: { total: 50, exported: 49, missing: 1 },
  blocks: { total: 49, native: 49, placeholders: 0, nativeCoverage: 1, placeholderRate: 0 },
  links: { local: 50, resolved: 49, missing: 1, expiring: 0, outside: 0 },
  relations: { total: 0, resolved: 0, missing: 0 },
  files: { total: 0, retrieved: 0, missing: 0, expiring: 0 },
  unsupported: [],
};

const EXAMPLE_TARGETS = {
  pageCoverage: { actual: 0.98, target: 1, passed: false },
  nativeBlockCoverage: { actual: 1, target: 0.95, passed: true },
  placeholderRate: { actual: 0, target: 0.05, passed: true },
  linkResolution: { actual: 0.98, target: 0.98, passed: true },
  relationIntegrity: { actual: 1, target: 0.98, passed: true },
  fileRetrieval: { actual: 1, target: 0.995, passed: true },
};

const FLAGS = [[], ['--json'], ['--check'], ['--json', '--check']];

interface Report {
  readonly sitemap: object;
  readonly targets: Readonly<Record<string, object>>;
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-fidelity-pages-'));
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

function sitemapOf(files: Files): object {
  return checked(writeFolder(files)).sitemap;
}

function link(address: string): string {
  return `<a href="${address}">Name</a>`;
}

function links(...addresses: string[]): string {
  return addresses.map(link).join('');
}

function page(...addresses: string[]): string {
  return `<title>Name</title><div class="page-body">${BLOCK}${links(...addresses)}</div>`;
}

function exampleId(number: number): string {
  return String(number).padStart(32, '0');
}

function exampleName(number: number): string {
  return `Page ${number} ${exampleId(number)}.html`;
}

function exampleIn(folder: string): Files {
  const pages = EXAMPLE_NUMBERS.slice(0, -1).map((number) => [
    `${folder}${exampleName(number)}`,
    `<title>Page ${number}</title><div class="page-body">` +
      `<p id="${exampleId(number).slice(-8)}-1111-1111-1111-111111111111">Text</p></div>`,
  ]);
  return { ...Object.fromEntries(pages), 'index.html': EXAMPLE_SITEMAP };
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
  it.each(SHAPES)('misses only pageCoverage, for %s', (_case, write) => {
    const path = write(EXAMPLE);

    expect(run('fidelity', path, '--check')).toEqual({
      exitCode: 2,
      stdout: `${EXAMPLE_TEXT}Missed: pageCoverage 98.0% < 100.0%\n`,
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

describe('the report', () => {
  it.each<[string, Files, string, object]>([
    ['without a sitemap', {}, '0, 0 exported, 0 missing', NO_PAGES],
    ['with an empty sitemap', { 'index.html': '' }, '0, 0 exported, 0 missing', NO_PAGES],
    [
      'with a complete sitemap',
      { 'index.html': links(HOME) },
      '1, 1 exported, 0 missing',
      ONE_EXPORTED,
    ],
    [
      'with a lost page',
      { 'index.html': links(HOME, LOST) },
      '2, 1 exported, 1 missing',
      ONE_OF_TWO,
    ],
  ])('has the line after Pages and the field after pages %s', (_case, files, line, field) => {
    const path = writeFolder({ [HOME]: page(), ...files });

    for (const flags of [[], ['--check']]) {
      expect(run('fidelity', path, ...flags).stdout).toMatch(
        new RegExp(`^Pages:        1\nSitemap:      ${line}\nBlocks:       1\n`),
      );
      const report = JSON.parse(run('fidelity', path, ...flags, '--json').stdout) as Report;
      expect(Object.keys(report).slice(0, 3)).toEqual(['pages', 'sitemap', 'blocks']);
      expect(report.sitemap).toEqual(field);
      expect(Object.keys(report.sitemap)).toEqual(['total', 'exported', 'missing']);
    }
  });
});

describe('the target', () => {
  it.each<[string, Files, object]>([
    ['every listed page is there', { 'index.html': links(HOME) }, ONE_EXPORTED],
    ['the sitemap lists no page', { 'index.html': links('plan.pdf'), 'plan.pdf': '' }, NO_PAGES],
    ['there is no sitemap', {}, NO_PAGES],
  ])('passes with 1 if %s', (_case, files, expected) => {
    const path = writeFolder({ [HOME]: page(), ...files });

    expect(run('fidelity', path, '--check')).toEqual({ ...run('fidelity', path), exitCode: 0 });
    expect(checked(path)).toMatchObject({
      sitemap: expected,
      targets: { pageCoverage: { actual: 1, target: 1, passed: true } },
    });
  });

  it('is the first one when all six are missed', () => {
    const path = writeFolder({
      [HOME]: page('lost.png') + `<div class="page-body">${UNKNOWN_BLOCK}</div>`,
      [`${TASKS}.csv`]: 'Name,Project\n',
      [CALL]:
        '<table class="properties"><tr class="property-row property-row-relation">' +
        `<th>Project</th><td>${link(`Old%20${LOST_ID}.html`)}</td></tr></table>`,
      'index.html': links(LOST),
    });
    const result = run('fidelity', path, '--check');

    expect(result.exitCode).toBe(2);
    expect(result.stdout.split('\n').slice(-7)).toEqual([
      'Missed: pageCoverage 0.0% < 100.0%',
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
    expect(run('fidelity', path).exitCode).toBe(0);
    expect(run('fidelity', path, '--json').exitCode).toBe(0);
  });
});

describe('a sitemap', () => {
  it.each(SHAPES)('is found above the folders of all pages, for %s', (_case, write) => {
    const path = write(exampleIn(`${SPACE}/`));
    const plain = run('fidelity', path);

    expect(plain.exitCode).toBe(0);
    expect(plain.stdout).toContain('\nSitemap:      50, 49 exported, 1 missing\n');
    expect(run('fidelity', path, '--check')).toEqual({
      exitCode: 2,
      stdout: `${plain.stdout}Missed: pageCoverage 98.0% < 100.0%\n`,
      stderr: '',
    });
  });

  it.each<[string, Files]>([
    [
      'after the only top-level page was lost',
      { [`Lost/${CHILD}`]: page(), 'index.html': links(LOST, `Lost/${CHILD}`) },
    ],
    [
      'in a folder around the export',
      {
        [`Export/${SPACE}/${HOME}`]: page(),
        'Export/index.html': links(`${SPACE}/${HOME}`, `${SPACE}/${LOST}`),
      },
    ],
    [
      'next to a folder that holds a page',
      { [`One/${HOME}`]: page(), 'Two/Three/index.html': links(HOME, LOST) },
    ],
    [
      'next to a database',
      {
        [`${TASKS}.csv`]: 'Name\n',
        [CALL]: page(),
        'index.html': links(CALL, `Tasks/${LOST}`),
      },
    ],
    [
      'with an upper-case ending',
      { [`${SPACE}/${HOME}`]: page(), 'index.HTML': links(HOME, LOST) },
    ],
  ])('is found %s', (_case, files) => {
    expect(sitemapOf(files)).toEqual(ONE_OF_TWO);
  });

  it.each<[string, Files, string]>([
    ['below a page', { [HOME]: page() }, 'Home/index.html'],
    ['far below a page', { [HOME]: page() }, 'Home/One/Two/index.html'],
    ['below a database', { [`${TASKS}.csv`]: 'Name\n', [CALL]: page() }, 'Tasks/index.html'],
    ['below a page in a folder', { [`${SPACE}/${HOME}`]: page() }, `${SPACE}/Home/index.html`],
  ])('is not an index.html %s, which is not read', (_case, files, name) => {
    const path = writeFolder({ ...files, [name]: links(LOST) });
    const expected = run('fidelity', writeFolder(files), '--check');

    expect(expected.stdout).toContain('\nSitemap:      0, 0 exported, 0 missing\n');
    expect(run('fidelity', path, '--check')).toEqual(expected);
    chmodSync(join(path, name), 0);
    expect(run('fidelity', path, '--check')).toEqual(expected);
  });

  it.each([
    ['another name', 'sitemap.html'],
    ['an upper-case name', 'INDEX.html'],
    ['a copy made by macOS', '__MACOSX/index.html'],
  ])('is not a file with %s', (_case, name) => {
    expect(sitemapOf({ [`${SPACE}/${HOME}`]: page(), [name]: links(LOST) })).toEqual(NO_PAGES);
  });
});

describe('a listed page', () => {
  const TITLES = [
    'Lost',
    'C# notes',
    'Why? Because',
    '100% done',
    '50%25 off',
    'Caf\u00e9',
    'Cafe\u0301',
    'This & that',
  ];
  const FORMS: [string, (name: string) => string][] = [
    ['as written', (name) => name.replaceAll('&', '&amp;')],
    ['percent-encoded', encodeURIComponent],
    ['percent-encoded with a fragment', (name) => `${encodeURIComponent(name)}#top`],
    ['percent-encoded in a folder', (name) => `My%20space/${encodeURIComponent(name)}?pvs=4`],
  ];

  it.each(TITLES.flatMap((title) => FORMS.map(([form, write]) => [title, form, write] as const)))(
    'is counted with the title %s, %s',
    (title, _form, write) => {
      const name = `${title} ${LOST_ID}.html`;
      const files = { [HOME]: page(), 'index.html': links(write(name)) };

      expect(sitemapOf(files)).toEqual(ONE_MISSING);
      expect(sitemapOf({ ...files, [name]: page() })).toEqual(ONE_EXPORTED);
    },
  );

  it.each([
    ['spaces as %20', `Lost%20${LOST_ID}.html`],
    ['a title that starts with # in a folder', `General/#1 plan ${LOST_ID}.html`],
    ['an encoded title that starts with #', `%231%20plan%20${LOST_ID}.html`],
    ['a title with a colon in a folder', `General/Note: plan ${LOST_ID}.html`],
    ['an encoded title with a colon', `Note%3A%20plan%20${LOST_ID}.html`],
    ['a fragment', `${LOST}#top`],
    ['a query', `${LOST}?pvs=4`],
    ['a path with a dot', `./${LOST}`],
    ['a path from the root', `/${LOST}`],
    ['an upper-case ID', `Lost ${LOST_ID.toUpperCase()}.html`],
    ['an upper-case ending', `Lost ${LOST_ID}.HTML`],
  ])('is counted by a link with %s', (_case, address) => {
    const files = { [HOME]: page(), 'index.html': links(address) };

    expect(sitemapOf(files)).toEqual(ONE_MISSING);
    expect(sitemapOf({ ...files, [LOST]: page() })).toEqual(ONE_EXPORTED);
  });

  it.each([
    ['in another folder', `One/Two/${LOST}`],
    ['with another title', `Found ${LOST_ID}.html`],
    ['with an upper-case ID', `Lost ${LOST_ID.toUpperCase()}.html`],
    ['with an upper-case ending', `Lost ${LOST_ID}.HTML`],
  ])('is exported as a page file %s', (_case, name) => {
    expect(sitemapOf({ [HOME]: page(), [name]: page(), 'index.html': links(LOST) })).toEqual(
      ONE_EXPORTED,
    );
  });

  it.each([
    ['a folder with its ID', `Lost ${LOST_ID}/${CHILD}`],
    ['a folder that is only its ID', `${LOST_ID}/${CHILD}`],
    ['a file without a title', `${LOST_ID}.html`],
    ['a Markdown file', `Lost ${LOST_ID}.md`],
    ['an image with its ID', `Lost ${LOST_ID}.png`],
    ['a copy made by macOS', `__MACOSX/${LOST}`],
  ])('is not exported as %s', (_case, name) => {
    expect(sitemapOf({ [HOME]: page(), [name]: page(), 'index.html': links(LOST) })).toEqual(
      ONE_MISSING,
    );
  });

  it('can be a database row', () => {
    expect(
      sitemapOf({
        [HOME]: page(),
        [`${TASKS}.csv`]: 'Name\n',
        [CALL]: page(),
        'index.html': links(CALL, `Tasks/${LOST}`),
      }),
    ).toEqual(ONE_OF_TWO);
  });

  it('can be a database that was lost with its CSV files', () => {
    expect(sitemapOf({ [HOME]: page(), 'index.html': links(`${TASKS}.html`) })).toEqual(
      ONE_MISSING,
    );
  });
});

describe('what is not a listed page', () => {
  it.each([
    ['one CSV file', [`${TASKS}.csv`]],
    ['two CSV files', [`${TASKS}.csv`, `${TASKS}_all.csv`]],
    ['the CSV file of a data source', [`${TASKS}_Source ${CHILD_ID}.csv`]],
    ['a page and a CSV file', [`${TASKS}.html`, `${TASKS}.csv`]],
  ])('is a database in the export with %s', (_case, names) => {
    expect(
      sitemapOf({
        [HOME]: page(),
        ...Object.fromEntries(names.map((name) => [name, 'Name\n'])),
        'index.html': links(`${TASKS}.html`, `Tasks%20${TASKS_ID.toUpperCase()}.html`),
      }),
    ).toEqual(NO_PAGES);
  });

  it.each([
    ['a CSV file', `${TASKS}.csv`],
    ['an HTML file without an ID', 'upload.html'],
    ['an HTML file without a title', `${LOST_ID}.html`],
    ['a Markdown file', `Lost ${LOST_ID}.md`],
    ['an image', `Lost ${LOST_ID}.png`],
    ['a file in a folder with an ID', `Lost ${LOST_ID}/plan.pdf`],
    ['another website', `https://example.com/Lost%20${LOST_ID}.html`],
    ['an address without a scheme', `//example.com/Lost%20${LOST_ID}.html`],
    ['a page on notion.so', `https://www.notion.so/Lost-${LOST_ID}`],
    ['a page on app.notion.com', `https://app.notion.com/p/Lost-${LOST_ID}?pvs=4`],
    ['an anchor', '#top'],
  ])('is %s', (_case, address) => {
    expect(sitemapOf({ [HOME]: page(), 'index.html': links(address) })).toEqual(NO_PAGES);
  });

  it('is a lost page that only another page links to', () => {
    const path = writeFolder({ [HOME]: page(LOST), 'index.html': links(HOME) });

    expect(checked(path)).toMatchObject({
      sitemap: ONE_EXPORTED,
      links: { local: 2, resolved: 1, missing: 1 },
      targets: { pageCoverage: { passed: true }, linkResolution: { passed: false } },
    });
  });
});

describe('the count', () => {
  it('has a page once, however often a sitemap lists it', () => {
    expect(
      sitemapOf({
        [HOME]: page(),
        'index.html': links(
          ...[HOME, `Home%20${HOME_ID}.html`, `Other/${HOME}`],
          ...[LOST, `Renamed ${LOST_ID}.html`, `Lost ${LOST_ID.toUpperCase()}.html`],
        ),
      }),
    ).toEqual(ONE_OF_TWO);
  });

  it.each([
    ['next to the pages', ''],
    ['above the folders of the pages', `${SPACE}/`],
  ])('joins the pages of two sitemaps %s', (_case, folder) => {
    expect(
      sitemapOf({
        [`Part 1/${folder}${HOME}`]: page(),
        'Part 1/index.html': links(HOME, LOST),
        [`Part 2/${folder}${CHILD}`]: page(),
        'Part 2/index.html': links(HOME, CHILD),
      }),
    ).toEqual({ total: 3, exported: 2, missing: 1 });
  });

  it('ignores a page that no sitemap lists', () => {
    const files = { [HOME]: page(), 'index.html': links(HOME, LOST) };
    const { sitemap, targets } = checked(writeFolder(files));
    const more = checked(writeFolder({ ...files, [CHILD]: page() }));

    expect(sitemap).toEqual(ONE_OF_TWO);
    expect(more.sitemap).toEqual(sitemap);
    expect(more.targets).toEqual(targets);
  });
});

describe('a sitemap above the folders of all pages', () => {
  const FILES: Files = {
    [`${SPACE}/${HOME}`]: page(),
    'index.html': links(`${SPACE}/${HOME}`, LOST, 'lost.png', 'https://file.notion.so/f/a.png'),
  };
  const INSPECTION = {
    pages: 1,
    databases: 0,
    attachments: 1,
    localLinks: 0,
    missing: [],
    expiring: [],
    outside: [],
  };

  it.each(SHAPES)('changes no other line and no other command, for %s', (_case, write) => {
    const path = write(FILES);

    expect(run('fidelity', path)).toEqual({
      exitCode: 0,
      stdout:
        'Pages:        1\n' +
        'Sitemap:      2, 1 exported, 1 missing\n' +
        'Blocks:       1\n' +
        'Native:       1 (100.0%)\n' +
        'Placeholders: 0 (0.0%)\n' +
        'Links:        0, 0 resolved, 0 missing\n' +
        'Expiring:     0\n' +
        'Outside:      0\n' +
        'Relations:    0, 0 resolved, 0 missing\n' +
        'Files:        0, 0 retrieved, 0 missing, 0 expiring\n' +
        'Unsupported:  0\n',
      stderr: '',
    });
    expect(run('inspect', path, '--json')).toEqual(printed(INSPECTION, 0));
    expect(run('attachments', path).stdout).toContain('Attachment: index.html (bytes: ');
  });

  it.each<[string, () => string, RegExp]>([
    [
      'cannot be read',
      () => {
        const folder = writeFolder(FILES);
        chmodSync(join(folder, 'index.html'), 0);
        return folder;
      },
      /^Cannot read index\.html: EACCES\n$/,
    ],
    [
      'is damaged in a ZIP',
      () =>
        writeZip([
          { name: `${SPACE}/${HOME}`, content: page() },
          { name: 'index.html', content: links(LOST), checksum: 1 },
        ]),
      /incomplete or damaged \(index\.html\), download it again\n$/,
    ],
  ])('stops fidelity but not inspect if it %s', (_case, prepare, message) => {
    const path = prepare();

    for (const flags of FLAGS) {
      expect(run('fidelity', path, ...flags)).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: expect.stringMatching(message),
      });
    }
    expect(run('inspect', path, '--json')).toEqual(printed(INSPECTION, 0));
  });
});

describe('a link in a page to a name with # or ?', () => {
  const NAMES: [string, string, object][] = [
    [`C# notes ${CHILD_ID}.html`, 'C', { total: 0, retrieved: 0, missing: 0, expiring: 0 }],
    [`Why? Because ${CHILD_ID}.html`, 'Why', { total: 0, retrieved: 0, missing: 0, expiring: 0 }],
    ['C# notes.pdf', 'C', { total: 1, retrieved: 1, missing: 0, expiring: 0 }],
    ['why? because.pdf', 'why', { total: 1, retrieved: 1, missing: 0, expiring: 0 }],
  ];

  it.each(NAMES)('still finds %s in inspect, Links: and Files:', (name, _cut, files) => {
    for (const address of [name, encodeURIComponent(name)]) {
      const path = writeFolder({ [HOME]: page(address), [name]: page() });

      expect(JSON.parse(run('inspect', path, '--json').stdout)).toMatchObject({
        localLinks: 1,
        missing: [],
      });
      expect(checked(path)).toMatchObject({
        links: { local: 1, resolved: 1, missing: 0 },
        files,
      });
    }
  });

  it.each(NAMES)('still names the same missing file for a lost %s', (name, cut) => {
    for (const [address, target] of [
      [name, cut],
      [encodeURIComponent(name), name],
    ] as const) {
      const path = writeFolder({ [HOME]: page(address) });

      expect(JSON.parse(run('inspect', path, '--json').stdout)).toMatchObject({
        localLinks: 1,
        missing: [{ page: HOME, target }],
      });
      expect(checked(path)).toMatchObject({
        links: { local: 1, resolved: 0, missing: 1 },
      });
    }
  });
});

describe('privacy', () => {
  it.each(SHAPES)('prints no title, ID or link, for %s', (_case, write) => {
    const path = write({
      [`SECRET/${SPACE_ID}/SECRET ${HOME_ID}.html`]: `<title>SECRET</title><div class="page-body">${BLOCK}SECRET</div>`,
      [`SECRET/${SPACE_ID}/SECRET ${TASKS_ID}.csv`]: 'SECRET\n',
      'index.html':
        '<title>SECRET</title>' +
        `<a href="SECRET/${SPACE_ID}/SECRET ${HOME_ID}.html">SECRET</a>` +
        `<a href="SECRET/${SPACE_ID}/SECRET%23SECRET%20${LOST_ID}.html">SECRET</a>` +
        `<a href="SECRET/${SPACE_ID}/SECRET ${TASKS_ID}.html">SECRET</a>` +
        `<a href="https://www.notion.so/SECRET-${CHILD_ID}">SECRET</a>`,
    });

    for (const flags of FLAGS) {
      const { exitCode, stdout, stderr } = run('fidelity', path, ...flags);
      expect({ exitCode, stderr }).toEqual({
        exitCode: flags.includes('--check') ? 2 : 0,
        stderr: '',
      });
      if (flags.includes('--json')) {
        expect(JSON.parse(stdout)).toMatchObject({ sitemap: ONE_OF_TWO });
      } else {
        expect(stdout).toContain('\nSitemap:      2, 1 exported, 1 missing\n');
      }
      expect(stdout).not.toMatch(
        new RegExp(
          `SECRET|${[HOME_ID, CHILD_ID, TASKS_ID, LOST_ID, SPACE_ID].join('|')}|\\.html|notion\\.so`,
          'i',
        ),
      );
    }
  });
});
