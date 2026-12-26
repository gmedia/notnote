import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { checkFidelity, type ExportFidelity } from '../src/fidelity';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const HOME = `Home ${HOME_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const U1 = '11111111-1111-1111-1111-111111111111';
const U2 = '22222222-2222-2222-2222-222222222222';
const U3 = '33333333-3333-3333-3333-333333333333';

const EXAMPLE: Files = {
  [HOME]:
    `<title>Home</title><div class="page-body">` +
    `<p id="${U1}">Text</p><h1 id="${U2}">Title</h1>` +
    `<div id="${U3}">Unknown</div>` +
    '<a href="plan.pdf">plan</a><a href="missing.pdf">missing</a>' +
    '<a href="https://file.notion.so/f/plan.pdf?x=1">expiring</a>' +
    '</div>',
  'plan.pdf': 'plan',
};

const EXAMPLE_REPORT =
  'Unsupported: unsupported (blocks: 1)\n' +
  '\n' +
  'Pages:        1\n' +
  'Sitemap:      0, 0 exported, 0 missing\n' +
  'Blocks:       3\n' +
  'Native:       2 (66.7%)\n' +
  'Placeholders: 1 (33.3%)\n' +
  'Links:        2, 1 resolved, 1 missing\n' +
  'Expiring:     1\n' +
  'Outside:      0\n' +
  'Relations:    0, 0 resolved, 0 missing\n' +
  'Files:        3, 1 retrieved, 1 missing, 1 expiring\n' +
  'Unsupported:  1\n';

const FAILING_TEXT =
  EXAMPLE_REPORT +
  'Missed: nativeBlockCoverage 66.7% < 95.0%\n' +
  'Missed: placeholderRate 33.3% > 5.0%\n' +
  'Missed: linkResolution 50.0% < 98.0%\n' +
  'Missed: fileRetrieval 33.3% < 99.5%\n';

const FAILING_JSON = {
  pages: 1,
  sitemap: { total: 0, exported: 0, missing: 0 },
  blocks: {
    total: 3,
    native: 2,
    placeholders: 1,
    nativeCoverage: 2 / 3,
    placeholderRate: 1 / 3,
  },
  links: { local: 2, resolved: 1, missing: 1, expiring: 1, outside: 0 },
  relations: { total: 0, resolved: 0, missing: 0 },
  files: { total: 3, retrieved: 1, missing: 1, expiring: 1 },
  unsupported: ['unsupported'],
  targets: {
    pageCoverage: { actual: 1, target: 1, passed: true },
    nativeBlockCoverage: { actual: 2 / 3, target: 0.95, passed: false },
    placeholderRate: { actual: 1 / 3, target: 0.05, passed: false },
    linkResolution: { actual: 0.5, target: 0.98, passed: false },
    relationIntegrity: { actual: 1, target: 0.98, passed: true },
    fileRetrieval: { actual: 1 / 3, target: 0.995, passed: false },
  },
};

const PASSING_TEXT =
  'Unsupported: unsupported (blocks: 1)\n' +
  '\n' +
  'Pages:        50\n' +
  'Sitemap:      0, 0 exported, 0 missing\n' +
  'Blocks:       20\n' +
  'Native:       19 (95.0%)\n' +
  'Placeholders: 1 (5.0%)\n' +
  'Links:        50, 49 resolved, 1 missing\n' +
  'Expiring:     0\n' +
  'Outside:      0\n' +
  'Relations:    0, 0 resolved, 0 missing\n' +
  'Files:        0, 0 retrieved, 0 missing, 0 expiring\n' +
  'Unsupported:  1\n';

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-fidelity-check-'));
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

function blockId(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
}

function pageName(title: string, index: number): string {
  return `${title} ${index.toString(16).padStart(32, '0')}.html`;
}

function fixtureWith(
  native: number,
  placeholders: number,
  existing: number,
  missing: number,
): Files {
  const blocks =
    Array.from({ length: native }, (_, index) => `<p id="${blockId(index)}">Text</p>`).join('') +
    Array.from(
      { length: placeholders },
      (_, index) => `<div id="${blockId(native + index)}"></div>`,
    ).join('');
  const existingLinks = Array.from(
    { length: existing },
    (_, index) => `<a href="${pageName('Page', index)}">page ${index}</a>`,
  ).join('');
  const missingLinks = Array.from(
    { length: missing },
    (_, index) => `<a href="${pageName('Missing', index)}">missing ${index}</a>`,
  ).join('');
  const files: Record<string, string> = {
    [HOME]:
      `<title>Home</title><div class="page-body">` +
      `${blocks}${existingLinks}${missingLinks}` +
      '</div>',
  };
  for (let index = 0; index < existing; index += 1) {
    files[pageName('Page', index)] = '';
  }
  return files;
}

const SHAPES: [string, (files: Files) => string][] = [
  ['a folder', writeFolder],
  ['a ZIP', (files) => writeZip(entriesOf(files))],
  [
    'a ZIP with a part',
    (files) => writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]),
  ],
];

describe('the example report', () => {
  it.each(SHAPES)('fails with missed targets for %s', (_case, write) => {
    const path = write(EXAMPLE);
    const failing = { exitCode: 2, stdout: FAILING_TEXT, stderr: '' };

    expect(run('fidelity', '--check', path)).toEqual(failing);
    expect(run('fidelity', path, '--check')).toEqual(failing);
    expect(run('fidelity', '--check', path, '--check')).toEqual(failing);

    const failingJson = {
      exitCode: 2,
      stdout: `${JSON.stringify(FAILING_JSON, null, 2)}\n`,
      stderr: '',
    };
    expect(run('fidelity', '--json', '--check', path)).toEqual(failingJson);
    expect(run('fidelity', '--check', path, '--json')).toEqual(failingJson);
    expect(run('fidelity', '--json', '--check', path, '--check', '--json')).toEqual(failingJson);
  });
});

describe('a passing export', () => {
  it.each(SHAPES)('prints plain fidelity text and exits 0 for %s', (_case, write) => {
    const path = write(fixtureWith(19, 1, 49, 1));

    expect(run('fidelity', path)).toEqual({ exitCode: 0, stdout: PASSING_TEXT, stderr: '' });
    expect(run('fidelity', '--check', path)).toEqual({
      exitCode: 0,
      stdout: PASSING_TEXT,
      stderr: '',
    });
    expect(run('fidelity', path, '--check')).toEqual({
      exitCode: 0,
      stdout: PASSING_TEXT,
      stderr: '',
    });
    expect(run('fidelity', '--check', path, '--check')).toEqual({
      exitCode: 0,
      stdout: PASSING_TEXT,
      stderr: '',
    });

    const result = run('fidelity', '--json', '--check', path);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([
      'pages',
      'sitemap',
      'blocks',
      'links',
      'relations',
      'files',
      'unsupported',
      'targets',
    ]);
    expect(parsed.targets).toEqual({
      pageCoverage: { actual: 1, target: 1, passed: true },
      nativeBlockCoverage: { actual: 0.95, target: 0.95, passed: true },
      placeholderRate: { actual: 0.05, target: 0.05, passed: true },
      linkResolution: { actual: 0.98, target: 0.98, passed: true },
      relationIntegrity: { actual: 1, target: 0.98, passed: true },
      fileRetrieval: { actual: 1, target: 0.995, passed: true },
    });
  });
});

describe('an export with a tab block', () => {
  const TAB_EXAMPLE: Files = {
    [HOME]:
      `<title>Home</title><div class="page-body"><p id="${U1}">Intro</p>` +
      `<div id="${U2}" class="tab" data-notion-tab-container="">` +
      `<details id="${U3}" open="" class="tab-page"><summary>Overview</summary>` +
      '<div class="indented"><p id="44444444-4444-4444-4444-444444444444">Scope</p></div></details>' +
      '<details id="55555555-5555-5555-5555-555555555555" open="" class="tab-page">' +
      '<summary>Risks</summary><div class="indented">' +
      '<p id="66666666-6666-6666-6666-666666666666">Delay</p></div></details>' +
      '</div></div>',
  };

  it.each(SHAPES)('passes with every block native for %s', (_case, write) => {
    expect(run('fidelity', write(TAB_EXAMPLE), '--check')).toEqual({
      exitCode: 0,
      stdout:
        'Pages:        1\n' +
        'Sitemap:      0, 0 exported, 0 missing\n' +
        'Blocks:       4\n' +
        'Native:       4 (100.0%)\n' +
        'Placeholders: 0 (0.0%)\n' +
        'Links:        0, 0 resolved, 0 missing\n' +
        'Expiring:     0\n' +
        'Outside:      0\n' +
        'Relations:    0, 0 resolved, 0 missing\n' +
        'Files:        0, 0 retrieved, 0 missing, 0 expiring\n' +
        'Unsupported:  0\n',
      stderr: '',
    });
  });
});

describe('just below the targets', () => {
  it('misses all three targets even when a rounded percentage equals the target', () => {
    const path = writeFolder(fixtureWith(18, 2, 48, 1));
    const result = run('fidelity', path, '--check');

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Missed: nativeBlockCoverage 90.0% < 95.0%\n');
    expect(result.stdout).toContain('Missed: placeholderRate 10.0% > 5.0%\n');
    expect(result.stdout).toContain('Missed: linkResolution 98.0% < 98.0%\n');

    const json = JSON.parse(run('fidelity', path, '--check', '--json').stdout) as {
      readonly targets: unknown;
    };
    expect(json.targets).toEqual({
      pageCoverage: { actual: 1, target: 1, passed: true },
      nativeBlockCoverage: { actual: 0.9, target: 0.95, passed: false },
      placeholderRate: { actual: 0.1, target: 0.05, passed: false },
      linkResolution: { actual: 48 / 49, target: 0.98, passed: false },
      relationIntegrity: { actual: 1, target: 0.98, passed: true },
      fileRetrieval: { actual: 1, target: 0.995, passed: true },
    });
  });
});

describe('zero cases', () => {
  it('fails only nativeBlockCoverage when there are no blocks or links', () => {
    const path = writeFolder({ [HOME]: '<title>Home</title><div class="page-body"></div>' });

    expect(run('fidelity', path, '--check')).toEqual({
      exitCode: 2,
      stdout:
        'Pages:        1\n' +
        'Sitemap:      0, 0 exported, 0 missing\n' +
        'Blocks:       0\n' +
        'Native:       0 (0.0%)\n' +
        'Placeholders: 0 (0.0%)\n' +
        'Links:        0, 0 resolved, 0 missing\n' +
        'Expiring:     0\n' +
        'Outside:      0\n' +
        'Relations:    0, 0 resolved, 0 missing\n' +
        'Files:        0, 0 retrieved, 0 missing, 0 expiring\n' +
        'Unsupported:  0\n' +
        'Missed: nativeBlockCoverage 0.0% < 95.0%\n',
      stderr: '',
    });

    const json = JSON.parse(run('fidelity', path, '--check', '--json').stdout) as {
      readonly targets: unknown;
    };
    expect(json.targets).toEqual({
      pageCoverage: { actual: 1, target: 1, passed: true },
      nativeBlockCoverage: { actual: 0, target: 0.95, passed: false },
      placeholderRate: { actual: 0, target: 0.05, passed: true },
      linkResolution: { actual: 1, target: 0.98, passed: true },
      relationIntegrity: { actual: 1, target: 0.98, passed: true },
      fileRetrieval: { actual: 1, target: 0.995, passed: true },
    });
  });

  it('passes with one native block and no links', () => {
    const path = writeFolder({
      [HOME]: `<title>Home</title><div class="page-body"><p id="${U1}">Text</p></div>`,
    });
    const plain = run('fidelity', path);

    expect(plain.exitCode).toBe(0);
    expect(run('fidelity', path, '--check')).toEqual(plain);

    const json = JSON.parse(run('fidelity', path, '--check', '--json').stdout) as {
      readonly targets: unknown;
    };
    expect(json.targets).toEqual({
      pageCoverage: { actual: 1, target: 1, passed: true },
      nativeBlockCoverage: { actual: 1, target: 0.95, passed: true },
      placeholderRate: { actual: 0, target: 0.05, passed: true },
      linkResolution: { actual: 1, target: 0.98, passed: true },
      relationIntegrity: { actual: 1, target: 0.98, passed: true },
      fileRetrieval: { actual: 1, target: 0.995, passed: true },
    });
  });
});

function synthetic(
  nativeCoverage: number,
  placeholderRate: number,
  local: number,
  resolved: number,
): ExportFidelity {
  return {
    pages: 1,
    sitemap: { total: 0, exported: 0, missing: 0 },
    blocks: { total: 1, native: 1, placeholders: 0, nativeCoverage, placeholderRate },
    links: { local, resolved, missing: local - resolved, expiring: 0, outside: 0 },
    relations: { total: 0, resolved: 0, missing: 0 },
    files: { total: 0, retrieved: 0, missing: 0, expiring: 0 },
    unsupported: [],
    unsupportedBlocks: [],
  };
}

describe('checkFidelity', () => {
  it('passes exactly at the targets', () => {
    expect(checkFidelity(synthetic(0.95, 0.05, 50, 49))).toEqual({
      pageCoverage: { actual: 1, target: 1, passed: true },
      nativeBlockCoverage: { actual: 0.95, target: 0.95, passed: true },
      placeholderRate: { actual: 0.05, target: 0.05, passed: true },
      linkResolution: { actual: 0.98, target: 0.98, passed: true },
      relationIntegrity: { actual: 1, target: 0.98, passed: true },
      fileRetrieval: { actual: 1, target: 0.995, passed: true },
    });
  });

  it('fails just below a minimum and just above the maximum', () => {
    expect(checkFidelity(synthetic(0.9499, 0.0501, 1000, 979))).toEqual({
      pageCoverage: { actual: 1, target: 1, passed: true },
      nativeBlockCoverage: { actual: 0.9499, target: 0.95, passed: false },
      placeholderRate: { actual: 0.0501, target: 0.05, passed: false },
      linkResolution: { actual: 0.979, target: 0.98, passed: false },
      relationIntegrity: { actual: 1, target: 0.98, passed: true },
      fileRetrieval: { actual: 1, target: 0.995, passed: true },
    });
  });

  it('passes just above a minimum and just below the maximum', () => {
    expect(checkFidelity(synthetic(0.9501, 0.0499, 1000, 981))).toEqual({
      pageCoverage: { actual: 1, target: 1, passed: true },
      nativeBlockCoverage: { actual: 0.9501, target: 0.95, passed: true },
      placeholderRate: { actual: 0.0499, target: 0.05, passed: true },
      linkResolution: { actual: 0.981, target: 0.98, passed: true },
      relationIntegrity: { actual: 1, target: 0.98, passed: true },
      fileRetrieval: { actual: 1, target: 0.995, passed: true },
    });
  });

  it('treats zero blocks and zero local links as specified', () => {
    expect(checkFidelity(synthetic(0, 0, 0, 0))).toEqual({
      pageCoverage: { actual: 1, target: 1, passed: true },
      nativeBlockCoverage: { actual: 0, target: 0.95, passed: false },
      placeholderRate: { actual: 0, target: 0.05, passed: true },
      linkResolution: { actual: 1, target: 0.98, passed: true },
      relationIntegrity: { actual: 1, target: 0.98, passed: true },
      fileRetrieval: { actual: 1, target: 0.995, passed: true },
    });
  });
});

describe('arguments', () => {
  it.each([
    ['--check alone', ['--check']],
    ['--check with --json', ['--json', '--check']],
    ['--check with json after', ['--check', '--json']],
    ['--check with two paths', ['--check', 'a', 'b']],
    ['--check with two paths after', ['a', 'b', '--check']],
    ['--check with an unknown option', ['--check', '--jsn']],
    ['--check with an unknown option and json', ['--json', '--check', '--jsn']],
  ])('prints usage and exits 1 for %s', (_case, args) => {
    expect(run('fidelity', ...args)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `${usage()}\n`,
    });
  });
});

describe('errors', () => {
  const USAGE = /^NotNote importer\n/;
  const ERRORS: [string, () => string[], RegExp][] = [
    ['no path', () => [], USAGE],
    ['an empty path', () => [''], USAGE],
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
      'a page in a folder that cannot be read',
      () => {
        const folder = writeFolder(EXAMPLE);
        chmodSync(join(folder, HOME), 0);
        return [folder];
      },
      /^Cannot read Home .+\.html: EACCES\n$/,
    ],
    [
      'a page in a ZIP with a wrong CRC-32',
      () => [writeZip([{ name: HOME, content: '<p>Text</p>', checksum: 1 }])],
      /incomplete or damaged \(Home .+\.html\), download it again\n$/,
    ],
  ];

  it.each(ERRORS)('match fidelity and pages for %s', (_case, prepare, message) => {
    const args = prepare();
    const plain = run('fidelity', ...args);

    expect(plain).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(run('pages', ...args)).toEqual(plain);
    expect(run('fidelity', ...args, '--json')).toEqual(run('pages', ...args, '--json'));

    for (const flags of [['--check'], ['--json', '--check'], ['--check', '--json']]) {
      const result = run('fidelity', ...args, ...flags);
      expect(result).toEqual(plain);
      expect(result.stdout).not.toContain('Missed:');
      expect(result.stdout).not.toContain('targets');
    }
    expect(run('fidelity', '--check', ...args)).toEqual(plain);
    expect(run('fidelity', '--json', '--check', ...args)).toEqual(plain);
  });

  it('never reads or errors on an unreadable or damaged attachment', () => {
    const files = fixtureWith(1, 0, 0, 0);
    const folder = writeFolder({ ...files, 'plan.pdf': 'plan' });
    chmodSync(join(folder, 'plan.pdf'), 0);
    expect(run('fidelity', folder, '--check')).toEqual(run('fidelity', folder));

    const zip = writeZip([...entriesOf(files), { name: 'plan.pdf', content: 'plan', checksum: 1 }]);
    expect(run('fidelity', zip, '--check')).toEqual(run('fidelity', zip));
  });
});

describe('privacy', () => {
  it('does not print page content, paths or class names with --check', () => {
    const files = {
      [`SECRET ${HOME_ID}.html`]:
        '<title>SECRET</title><div class="page-body SECRET">' +
        `<p id="${U1}">SECRET</p><div id="${U2}" class="SECRET">SECRET</div>` +
        '<a href="https://file.notion.so/f/SECRET.pdf?signature=SECRET">SECRET</a>' +
        '</div>',
      'SECRET/SECRET.pdf': 'SECRET',
    };

    for (const flags of [['--check'], ['--json', '--check']]) {
      const result = run('fidelity', writeFolder(files), ...flags);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toBe('');
      expect(result.stdout).not.toContain('SECRET');
    }
  });
});

describe('usage', () => {
  it('mentions --check for fidelity and the seven compare commands after the --json sentence', () => {
    const help = usage();
    const jsonSentence =
      'Add --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks or compare-code-blocks to print the result as JSON.';
    const checkSentence =
      'Add --check to fidelity to compare the report with the default targets and exit 2 when any target is missed.';
    const compareCheckSentence =
      'Add --check to compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content and compare-block-types to print the usual report and exit 0 when there are no differences, 2 on differences and 1 on an error.';

    expect(help).toContain(
      `${jsonSentence}\n\n${checkSentence}\n\n${compareCheckSentence}\n\ncompare-content is experimental: its name and output may change.\n\ncontent is experimental: its name and output may change.\n\nOnly `,
    );
    expect(help.match(/--check/g)).toHaveLength(2);
  });
});
