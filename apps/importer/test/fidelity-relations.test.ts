import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const PROJECTS_ID = '99998888777766665555444433332222';
const CALL_ID = '0000111122223333444455556666777f';
const MAIL_ID = '0000111122223333444455556666888f';
const SITE_ID = '0000111122223333444455556666999f';
const MISSING_ID = 'fedcba9876543210fedcba9876543210';
const HOME = `Home ${HOME_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}.csv`;
const PROJECTS = `Projects ${PROJECTS_ID}.csv`;
const CALL = `Tasks/Call ${CALL_ID}.html`;
const MAIL = `Tasks/Mail ${MAIL_ID}.html`;
const SITE = `Projects/Site ${SITE_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const BLOCK = '<p id="11111111-1111-1111-1111-111111111111">Text</p>';

const TO_SITE = link(`../Projects/Site%20${SITE_ID}.html`);
const TO_SITE_ON_NOTION = link(`https://www.notion.so/Site-${SITE_ID}?pvs=4`);
const TO_HOME = link(`../Home%20${HOME_ID}.html`);
const TO_MISSING = link(`https://app.notion.com/p/Old-${MISSING_ID}?pvs=21`);
const TO_MISSING_FILE = link(`Old%20${MISSING_ID}.html`);

const EXAMPLE: Files = {
  'Home 0123456789abcdef0123456789abcdef.html':
    '<div class="page-body"><p id="11111111-1111-1111-1111-111111111111">Text</p></div>',
  'Tasks aaaabbbbccccddddeeeeffff00001111.csv': 'Name,Project',
  'Tasks/Call 0000111122223333444455556666777f.html':
    '<table class="properties"><tr class="property-row-relation"><th>Project</th><td><a href="https://app.notion.com/p/Old-fedcba9876543210fedcba9876543210?pvs=21">Old</a></td></tr></table><div class="page-body"><p id="22222222-2222-2222-2222-222222222222">Text</p></div>',
};

const EXAMPLE_TEXT =
  'Pages:        2\n' +
  'Sitemap:      0, 0 exported, 0 missing\n' +
  'Blocks:       2\n' +
  'Native:       2 (100.0%)\n' +
  'Placeholders: 0 (0.0%)\n' +
  'Links:        0, 0 resolved, 0 missing\n' +
  'Expiring:     0\n' +
  'Outside:      1\n' +
  'Relations:    1, 0 resolved, 1 missing\n' +
  'Files:        0, 0 retrieved, 0 missing, 0 expiring\n' +
  'Unsupported:  0\n';

const EXAMPLE_JSON = {
  pages: 2,
  sitemap: { total: 0, exported: 0, missing: 0 },
  blocks: { total: 2, native: 2, placeholders: 0, nativeCoverage: 1, placeholderRate: 0 },
  links: { local: 0, resolved: 0, missing: 0, expiring: 0, outside: 1 },
  relations: { total: 1, resolved: 0, missing: 1 },
  files: { total: 0, retrieved: 0, missing: 0, expiring: 0 },
  unsupported: [],
};

const EXAMPLE_TARGETS = {
  pageCoverage: { actual: 1, target: 1, passed: true },
  nativeBlockCoverage: { actual: 1, target: 0.95, passed: true },
  placeholderRate: { actual: 0, target: 0.05, passed: true },
  linkResolution: { actual: 1, target: 0.98, passed: true },
  relationIntegrity: { actual: 0, target: 0.98, passed: false },
  fileRetrieval: { actual: 1, target: 0.995, passed: true },
};

const FLAGS = [[], ['--json'], ['--check'], ['--json', '--check']];

interface Report {
  readonly links: object;
  readonly relations: {
    readonly total: number;
    readonly resolved: number;
    readonly missing: number;
  };
  readonly targets: Readonly<Record<string, object>>;
}

interface RelationsReport {
  readonly relations: readonly {
    readonly targets: readonly { readonly links: number }[];
    readonly unknownDatabase: number;
    readonly notInExport: number;
  }[];
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-fidelity-relations-'));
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

function link(address: string): string {
  return `<a href="${address}">Name</a>`;
}

function row(property: string, cell: string, type = 'relation'): string {
  return `<tr class="property-row property-row-${type}"><th>${property}</th><td>${cell}</td></tr>`;
}

function page(rows: string, body = BLOCK): string {
  return `<table class="properties"><tbody>${rows}</tbody></table><div class="page-body">${body}</div>`;
}

function withCall(rows: string, files: Files = {}): Files {
  return {
    [HOME]: page(''),
    [TASKS]: 'Name,Project,Other\n',
    [CALL]: page(rows),
    [PROJECTS]: 'Name\n',
    [SITE]: page(''),
    ...files,
  };
}

function withLinks(resolved: number, missing: number): Files {
  const ids = Array.from({ length: resolved }, (_, index) => index.toString(16).padStart(32, 'a'));
  const missingIds = Array.from({ length: missing }, (_, index) =>
    index.toString(16).padStart(32, 'b'),
  );
  const links = [
    ...ids.map((id) => link(`../Projects/Page%20${id}.html`)),
    ...missingIds.map((id) => link(`https://app.notion.com/p/Old-${id}?pvs=21`)),
  ];
  return withCall(
    row('Project', links.join(', ')),
    Object.fromEntries(ids.map((id) => [`Projects/Page ${id}.html`, page('')])),
  );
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
  it.each(SHAPES)('misses only relationIntegrity, for %s', (_case, write) => {
    const path = write(EXAMPLE);

    expect(run('fidelity', path, '--check')).toEqual({
      exitCode: 2,
      stdout: `${EXAMPLE_TEXT}Missed: relationIntegrity 0.0% < 98.0%\n`,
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

describe('the count', () => {
  it.each<[string, Files, Report['relations']]>([
    [
      'a known database, an unknown database and a missing page',
      withCall(row('Project', TO_SITE + TO_HOME + TO_MISSING)),
      { total: 3, resolved: 2, missing: 1 },
    ],
    [
      'one page in two forms, two rows and two properties',
      withCall(
        row('Project', TO_SITE + TO_SITE_ON_NOTION + TO_MISSING + TO_MISSING_FILE) +
          row('Other', TO_SITE + TO_MISSING),
        { [MAIL]: page(row('Project', TO_SITE_ON_NOTION)) },
      ),
      { total: 5, resolved: 3, missing: 2 },
    ],
    [
      'a database that is linked as a page',
      withCall(row('Project', link(`../Projects%20${PROJECTS_ID}.html`))),
      { total: 1, resolved: 0, missing: 1 },
    ],
    [
      'empty cells and links to no page',
      withCall(
        row('Project', '') + row('Other', link('#top') + link(`https://example.com/${SITE_ID}`)),
      ),
      { total: 0, resolved: 0, missing: 0 },
    ],
    [
      'a property with another type',
      withCall(row('Project', TO_MISSING, 'text')),
      { total: 0, resolved: 0, missing: 0 },
    ],
    [
      'an export without a database',
      { [HOME]: page(row('Project', TO_MISSING)) },
      { total: 0, resolved: 0, missing: 0 },
    ],
  ])('is the one of relations for %s', (_case, files, expected) => {
    const path = writeFolder(files);
    const { relations } = JSON.parse(run('relations', path, '--json').stdout) as RelationsReport;
    const missing = relations.reduce((sum, { notInExport }) => sum + notInExport, 0);
    const resolved = relations
      .flatMap(({ targets, unknownDatabase }) => [
        ...targets.map(({ links }) => links),
        unknownDatabase,
      ])
      .reduce((sum, links) => sum + links, 0);

    expect(checked(path).relations).toEqual(expected);
    expect({ total: resolved + missing, resolved, missing }).toEqual(expected);
    expect(run('relations', path).stdout).toContain(
      `\nLinks:        ${expected.total}, ${expected.missing} not in this export\n`,
    );
    expect(run('fidelity', path).stdout).toContain(
      `\nRelations:    ${expected.total}, ${expected.resolved} resolved, ${expected.missing} missing\nFiles:`,
    );
  });

  it('goes by the page ID, while Links goes by the path', () => {
    const path = writeFolder(withCall(row('Project', link(`Gone/Site%20${SITE_ID}.html`))));

    expect(checked(path)).toMatchObject({
      links: { local: 1, resolved: 0, missing: 1 },
      relations: { total: 1, resolved: 1, missing: 0 },
      targets: { linkResolution: { passed: false }, relationIntegrity: { passed: true } },
    });
  });
});

describe('the target', () => {
  it('passes with 49 of 50 links', () => {
    const path = writeFolder(withLinks(49, 1));
    const result = run('fidelity', path, '--check');

    expect(result).toEqual({ ...run('fidelity', path), exitCode: 0 });
    expect(result.stdout).toContain('\nRelations:    50, 49 resolved, 1 missing\n');
    expect(checked(path).targets).toMatchObject({
      linkResolution: { actual: 1, passed: true },
      relationIntegrity: { actual: 0.98, target: 0.98, passed: true },
    });
  });

  it('fails with 48 of 49 links', () => {
    const path = writeFolder(withLinks(48, 1));
    const plain = run('fidelity', path);

    expect(plain.exitCode).toBe(0);
    expect(plain.stdout).toContain('\nRelations:    49, 48 resolved, 1 missing\n');
    expect(run('fidelity', path, '--check')).toEqual({
      exitCode: 2,
      stdout: `${plain.stdout}Missed: relationIntegrity 98.0% < 98.0%\n`,
      stderr: '',
    });
    expect(checked(path).targets).toMatchObject({
      linkResolution: { actual: 1, passed: true },
      relationIntegrity: { actual: 48 / 49, target: 0.98, passed: false },
    });
  });

  it('passes without relation links', () => {
    const path = writeFolder(withCall(row('Project', '')));

    expect(run('fidelity', path, '--check')).toEqual({ ...run('fidelity', path), exitCode: 0 });
    expect(checked(path).targets.relationIntegrity).toEqual({
      actual: 1,
      target: 0.98,
      passed: true,
    });
  });

  it('comes after the other three when all four are missed', () => {
    const path = writeFolder({
      ...withCall(row('Project', TO_MISSING_FILE)),
      [HOME]: page('', '<div id="33333333-3333-3333-3333-333333333333"></div>'),
    });
    const result = run('fidelity', path, '--check');

    expect(result.exitCode).toBe(2);
    expect(result.stdout.split('\n').slice(-5)).toEqual([
      'Missed: nativeBlockCoverage 66.7% < 95.0%',
      'Missed: placeholderRate 33.3% > 5.0%',
      'Missed: linkResolution 0.0% < 98.0%',
      'Missed: relationIntegrity 0.0% < 98.0%',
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

describe('a damaged CSV file', () => {
  const OPEN_QUOTE = withCall(row('Project', TO_SITE), { [TASKS]: 'Name,"Project\n' });

  function unreadable(files: Files, name: string): string {
    const folder = writeFolder(files);
    chmodSync(join(folder, name), 0);
    return folder;
  }

  it.each<[string, () => string, RegExp]>([
    [
      'an open quote in a folder',
      () => writeFolder(OPEN_QUOTE),
      /^Cannot read Tasks .+\.csv: a quote in its header is not closed\n$/,
    ],
    [
      'an open quote in a ZIP',
      () => writeZip(entriesOf(OPEN_QUOTE)),
      /^Cannot read Tasks .+\.csv: a quote in its header is not closed\n$/,
    ],
    [
      'an open quote and a page that cannot be read',
      () => unreadable(OPEN_QUOTE, HOME),
      /^Cannot read Tasks .+\.csv: a quote in its header is not closed\n$/,
    ],
    [
      'a file that cannot be read',
      () => unreadable(withCall(row('Project', TO_SITE)), TASKS),
      /^Cannot read Tasks .+\.csv: EACCES\n$/,
    ],
    [
      'a wrong CRC-32 in a ZIP',
      () =>
        writeZip([
          { name: HOME, content: page('') },
          { name: TASKS, content: 'Name', checksum: 1 },
        ]),
      /incomplete or damaged \(Tasks .+\.csv\), download it again\n$/,
    ],
  ])('gives the error of relations for %s', (_case, prepare, message) => {
    const path = prepare();
    const expected = run('relations', path);

    expect(expected).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(run('relations', path, '--json')).toEqual(expected);
    for (const flags of FLAGS) {
      expect(run('fidelity', path, ...flags)).toEqual(expected);
    }
  });
});

describe('privacy', () => {
  it.each(SHAPES)('prints no content, path, name or ID, for %s', (_case, write) => {
    const path = write({
      [`SECRET ${HOME_ID}.html`]: '<title>SECRET</title><div class="page-body">SECRET</div>',
      [`SECRET/SECRET ${TASKS_ID}.csv`]: 'SECRET,SECRET relation\nSECRET,SECRET\n',
      [`SECRET/SECRET/SECRET ${CALL_ID}.html`]:
        '<title>SECRET</title>' +
        page(
          row(
            'SECRET relation',
            `SECRET<a href="https://www.notion.so/SECRET-${MISSING_ID}?SECRET">SECRET</a>`,
          ),
          `${BLOCK}SECRET`,
        ),
    });

    for (const flags of FLAGS) {
      const { exitCode, stdout, stderr } = run('fidelity', path, ...flags);
      expect({ exitCode, stderr }).toEqual({
        exitCode: flags.includes('--check') ? 2 : 0,
        stderr: '',
      });
      if (flags.includes('--json')) {
        expect(JSON.parse(stdout)).toMatchObject({
          relations: { total: 1, resolved: 0, missing: 1 },
        });
      } else {
        expect(stdout).toContain('\nRelations:    1, 0 resolved, 1 missing\n');
      }
      expect(stdout).not.toMatch(
        new RegExp(`SECRET|${[HOME_ID, TASKS_ID, CALL_ID, MISSING_ID].join('|')}`, 'i'),
      );
    }
  });
});
