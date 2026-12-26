import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const CALL_ID = '0000111122223333444455556666777f';
const OTHER_ID = '99998888777766665555444433332222';
const HOME = `Home ${HOME_ID}.html`;
const TASKS = `Tasks ${TASKS_ID}.csv`;
const PART = 'Export-1-Part-1.zip';
const COMMANDS = ['inspect', 'pages', 'databases', 'properties', 'attachments'];

const EXAMPLE: Files = {
  [HOME]:
    '<title>Home</title><img src="Home/photo.png"><img src="Home/gone.png"><a href="https://file.notion.so/f/plan.pdf?signature=made-up">Plan</a><a href="https://app.notion.com/p/99998888777766665555444433332222">Other</a>',
  'Home/photo.png': 'image',
  [`Home/${TASKS}`]: 'Name,Project,Project (type: relation)\nCall,Site,\n',
  [`Home/Tasks/Call ${CALL_ID}.html`]:
    '<title>Call</title><table class="properties"><tbody><tr class="property-row property-row-relation"><th>Project</th><td>Site</td></tr></tbody></table><div class="page-body"></div>',
};

const EXAMPLE_RESULTS: [string, number, object][] = [
  [
    'inspect',
    2,
    {
      pages: 2,
      databases: 1,
      attachments: 1,
      localLinks: 2,
      missing: [{ page: HOME, target: 'Home/gone.png' }],
      expiring: [{ page: HOME, address: 'https://file.notion.so/f/plan.pdf' }],
      outside: [{ page: HOME, address: `https://app.notion.com/p/${OTHER_ID}` }],
    },
  ],
  [
    'pages',
    0,
    {
      pages: [
        { title: 'Home', id: HOME_ID, folder: '' },
        { title: 'Call', id: CALL_ID, folder: 'Home/Tasks' },
      ],
    },
  ],
  ['databases', 0, { databases: [{ title: 'Tasks', id: TASKS_ID, rows: 1, dataSources: 0 }] }],
  [
    'properties',
    0,
    {
      databases: [
        {
          title: 'Tasks',
          id: TASKS_ID,
          properties: [
            { name: 'Name', type: null },
            { name: 'Project', type: 'relation' },
            { name: 'Project (type: relation)', type: null },
          ],
        },
      ],
    },
  ],
  ['attachments', 0, { attachments: [{ path: 'Home/photo.png', size: 5 }] }],
];

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-json-'));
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

function printed(value: object, exitCode = 0) {
  return { exitCode, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };
}

function charactersBetween(first: number, last: number): string {
  return String.fromCharCode(
    ...Array.from({ length: last - first + 1 }, (_, index) => first + index),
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

describe('the result', () => {
  describe.each(SHAPES)('for %s', (_shape, write) => {
    it.each(EXAMPLE_RESULTS)('of %s is printed as JSON', (command, exitCode, value) => {
      expect(run(command, write(EXAMPLE), '--json')).toEqual(printed(value, exitCode));
    });
  });

  it('is indented by two spaces and ends with one line break', () => {
    expect(run('attachments', writeFolder(EXAMPLE), '--json').stdout).toBe(
      '{\n' +
        '  "attachments": [\n' +
        '    {\n' +
        '      "path": "Home/photo.png",\n' +
        '      "size": 5\n' +
        '    }\n' +
        '  ]\n' +
        '}\n',
    );
  });

  it.each([
    ['inspect', /"(?:target|address)": "(.*)"/g, 6],
    ['pages', /"id": "(.*)"/g, 3],
    ['databases', /"id": "(.*)"/g, 2],
    ['properties', /"name": "(.*)"/g, 4],
    ['attachments', /"path": "(.*)"/g, 3],
  ])('of %s has the order of the text output', (command, field, count) => {
    const links = ['z.png', 'a.png', 'https://file.notion.so/f/z', 'https://file.notion.so/f/a'];
    const folder = writeFolder({
      [`b/Zoo ${HOME_ID}.html`]: links.map((link) => `<a href="${link}">Link</a>`).join(''),
      [`a/Road ${CALL_ID}.html`]: `<a href="https://app.notion.com/p/${'f'.repeat(32)}">Link</a>`,
      [`c/Ant ${'e'.repeat(32)}.html`]: '<img src="gone.png">',
      [`a/Tasks ${TASKS_ID}.csv`]: 'Zone,Area\n',
      [`b/Ideas ${OTHER_ID}.csv`]: 'Votes,Mood\n',
      'a/small.png': '1',
      'b/large.png': '12345',
      'c/medium.png': '123',
    });
    const [list = ''] = run(command, folder).stdout.split('\n\n');
    const values = [...run(command, folder, '--json').stdout.matchAll(field)].map(
      ([, value = '']) => value,
    );

    expect(values).toHaveLength(count);
    expect(list.split('\n')).toEqual(values.map((value) => expect.stringContaining(value)));
  });
});

describe('the flag', () => {
  it.each(EXAMPLE_RESULTS)(
    'of %s may stand before or after the path, and more than once',
    (command, exitCode, value) => {
      const folder = writeFolder(EXAMPLE);

      expect(run(command, folder, '--json')).toEqual(printed(value, exitCode));
      expect(run(command, '--json', folder)).toEqual(printed(value, exitCode));
      expect(run(command, '--json', folder, '--json')).toEqual(printed(value, exitCode));
      expect(run(command, folder, '--json', '--json')).toEqual(printed(value, exitCode));
    },
  );

  it.each(COMMANDS)('guard: as the first argument, before %s, is an unknown command', (command) => {
    expect(run('--json', command, writeFolder(EXAMPLE))).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Unknown command: --json\n\n${usage()}\n`,
    });
  });
});

describe('a property without a type', () => {
  it('is null, and differs from a name that ends like a type', () => {
    const folder = writeFolder(EXAMPLE);
    const lines = run('properties', folder).stdout.split('\n');
    const { stdout } = run('properties', folder, '--json');

    expect(lines[1]).toBe(`Property: Tasks ${TASKS_ID} -> Project (type: relation)`);
    expect(lines[2]).toBe(lines[1]);
    expect(stdout).toContain('"name": "Project",\n          "type": "relation"\n');
    expect(stdout).toContain('"name": "Project (type: relation)",\n          "type": null\n');
  });
});

describe('control characters', () => {
  const DELETE_AND_C1 = charactersBetween(0x7f, 0x9f);
  const ALL = `${charactersBetween(0, 0x1f)}${DELETE_AND_C1}`;

  it('in a name are unchanged after JSON.parse and never printed as they are', () => {
    const folder = writeFolder({ [HOME]: '', [TASKS]: `"a${ALL}b"\n` });
    const { exitCode, stdout, stderr } = run('properties', folder, '--json');

    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
    expect(ALL).toHaveLength(65);
    expect(JSON.parse(stdout)).toEqual({
      databases: [{ title: 'Tasks', id: TASKS_ID, properties: [{ name: `a${ALL}b`, type: null }] }],
    });
    expect(stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
  });

  it('from U+007F to U+009F are printed as lower-case escapes', () => {
    const folder = writeFolder({ [HOME]: `<title>a${DELETE_AND_C1}b</title>` });
    const escapes = Array.from(
      DELETE_AND_C1,
      (character) => `\\u00${character.charCodeAt(0).toString(16)}`,
    ).join('');

    expect(escapes).toMatch(/^\\u007f\\u0080.*\\u009b.*\\u009f$/);
    expect(run('pages', folder, '--json').stdout).toContain(`"title": "a${escapes}b"`);
  });

  it('in a title differ from the text of their escape', () => {
    const real = writeFolder({ [HOME]: '<title>a&#27;b</title>' });
    const written = writeFolder({ [HOME]: '<title>a\\u001bb</title>' });

    expect(run('pages', real)).toEqual(run('pages', written));
    expect(run('pages', real, '--json')).toEqual(
      printed({ pages: [{ title: 'a\u001bb', id: HOME_ID, folder: '' }] }),
    );
    expect(run('pages', written, '--json')).toEqual(
      printed({ pages: [{ title: 'a\\u001bb', id: HOME_ID, folder: '' }] }),
    );
  });
});

describe('an empty list', () => {
  it.each([
    ['databases', { databases: [] }],
    ['properties', { databases: [] }],
    ['attachments', { attachments: [] }],
  ])('is printed by %s for an export with one page', (command, value) => {
    expect(run(command, writeFolder({ [HOME]: '' }), '--json')).toEqual(printed(value));
  });

  it('is printed by pages for an export with only a database and its page', () => {
    const folder = writeFolder({ [TASKS]: 'Name\n', [`Tasks ${TASKS_ID}.html`]: '' });

    expect(run('pages', folder, '--json')).toEqual(printed({ pages: [] }));
  });
});

describe('inspect', () => {
  const NOTHING = {
    pages: 1,
    databases: 0,
    attachments: 0,
    localLinks: 0,
    missing: [],
    expiring: [],
    outside: [],
  };
  const EXPIRING = 'https://file.notion.so/f/plan.pdf';
  const OUTSIDE = `https://app.notion.com/p/${OTHER_ID}`;

  it.each([
    ['0 if nothing is found', '', 0, NOTHING],
    [
      '2 for a missing file',
      'gone.png',
      2,
      { ...NOTHING, localLinks: 1, missing: [{ page: HOME, target: 'gone.png' }] },
    ],
    [
      '2 for an expiring link',
      EXPIRING,
      2,
      { ...NOTHING, expiring: [{ page: HOME, address: EXPIRING }] },
    ],
    [
      '2 for an outside link',
      OUTSIDE,
      2,
      { ...NOTHING, outside: [{ page: HOME, address: OUTSIDE }] },
    ],
  ])('prints all seven fields and exits with %s', (_case, link, exitCode, value) => {
    const folder = writeFolder({ [HOME]: link === '' ? '' : `<a href="${link}">Link</a>` });

    expect(run('inspect', folder, '--json')).toEqual(printed(value, exitCode));
    expect(run('inspect', folder).exitCode).toBe(exitCode);
  });
});

describe('errors', () => {
  type ErrorCase = [string, () => string[], RegExp];

  const USAGE = /^NotNote importer\n/;

  const NEW_ERRORS: ErrorCase[] = [
    ['no path', () => [], USAGE],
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
  ];

  const OLD_ERRORS: ErrorCase[] = [
    ['an empty path', () => [''], USAGE],
    ['two paths', () => [writeFolder(EXAMPLE), writeFolder(EXAMPLE)], USAGE],
    ['a path and an unknown option', () => [writeFolder(EXAMPLE), '--jsn'], USAGE],
  ];

  function expectSameError(command: string, prepare: () => string[], message: RegExp): void {
    const args = prepare();
    const result = run(command, ...args);

    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(run(command, ...args, '--json')).toEqual(result);
    expect(run(command, '--json', ...args)).toEqual(result);
  }

  describe.each(COMMANDS)('of %s', (command) => {
    it.each(NEW_ERRORS)('are the same without the flag for %s', (_case, prepare, message) => {
      expectSameError(command, prepare, message);
    });

    it.each(OLD_ERRORS)(
      'guard: are the same without the flag for %s',
      (_case, prepare, message) => {
        expectSameError(command, prepare, message);
      },
    );
  });
});

describe('content', () => {
  it.each(COMMANDS)('of cells, page bodies and signatures is not printed by %s', (command) => {
    const folder = writeFolder({
      [HOME]:
        '<title>Home</title><body><p>SECRET</p><a href="https://file.notion.so/f/plan.pdf?signature=SECRET">SECRET</a></body>',
      [TASKS]: 'Name,Project\nSECRET,"SECRET"\n',
      [`Tasks/Call ${CALL_ID}.html`]:
        '<title>Call</title><table class="properties"><tbody><tr class="property-row property-row-relation"><th>Project</th><td>SECRET</td></tr></tbody></table><div class="page-body">SECRET</div>',
      'photo.png': 'SECRET',
    });
    const { stdout, stderr } = run(command, folder, '--json');

    expect(stderr).toBe('');
    expect(stdout).toMatch(/^\{\n[^]+\n\}\n$/);
    expect(stdout).not.toContain('SECRET');
  });
});

describe('usage', () => {
  it('has a line about --json, and the other lines are as before', () => {
    expect(usage()).toBe(
      [
        'NotNote importer',
        '',
        'Usage:',
        '  notnote-import inspect <folder>',
        '  notnote-import inspect <export.zip>',
        '  notnote-import pages <folder>',
        '  notnote-import pages <export.zip>',
        '  notnote-import equations <folder>',
        '  notnote-import equations <export.zip>',
        '  notnote-import databases <folder>',
        '  notnote-import databases <export.zip>',
        '  notnote-import data-sources <folder>',
        '  notnote-import data-sources <export.zip>',
        '  notnote-import properties <folder>',
        '  notnote-import properties <export.zip>',
        '  notnote-import relations <folder>',
        '  notnote-import relations <export.zip>',
        '  notnote-import missing-relations <folder>',
        '  notnote-import missing-relations <export.zip>',
        '  notnote-import attachments <folder>',
        '  notnote-import attachments <export.zip>',
        '  notnote-import checksums <folder>',
        '  notnote-import checksums <export.zip>',
        '  notnote-import verify-checksums <folder> <list>',
        '  notnote-import verify-checksums <export.zip> <list>',
        '  notnote-import embeds <folder>',
        '  notnote-import embeds <export.zip>',
        '  notnote-import people <folder>',
        '  notnote-import people <export.zip>',
        '  notnote-import blocks <folder>',
        '  notnote-import blocks <export.zip>',
        '  notnote-import backlinks <folder>',
        '  notnote-import backlinks <export.zip>',
        '  notnote-import row-pages <folder>',
        '  notnote-import row-pages <export.zip>',
        '  notnote-import page-parents <folder>',
        '  notnote-import page-parents <export.zip>',
        '  notnote-import page-tree <folder>',
        '  notnote-import page-tree <export.zip>',
        '  notnote-import missing-pages <folder>',
        '  notnote-import missing-pages <export.zip>',
        '  notnote-import placeholders <folder>',
        '  notnote-import placeholders <export.zip>',
        '  notnote-import duplicate-titles <folder>',
        '  notnote-import duplicate-titles <export.zip>',
        '  notnote-import compare <old> <new>',
        '  notnote-import compare-parents <old> <new>',
        '  notnote-import compare-layout <old> <new>',
        '  notnote-import compare-checksums <old> <new>',
        '  notnote-import compare-manifest <old> <new>',
        '  notnote-import compare-content <old> <new>',
        '  notnote-import compare-formatting <old> <new>',
        '  notnote-import fidelity <folder>',
        '  notnote-import fidelity <export.zip>',
        '  notnote-import manifest <folder>',
        '  notnote-import manifest <export.zip>',
        '  notnote-import content <folder>',
        '  notnote-import content <export.zip>',
        '  notnote-import formatting <folder>',
        '  notnote-import formatting <export.zip>',
        '  notnote-import compare-block-types <old> <new>',
        '  notnote-import compare-equations <old> <new>',
        '  notnote-import broken-anchors <folder>',
        '  notnote-import broken-anchors <export.zip>',
        '  notnote-import plan   --source notion --workspace <id>',
        '  notnote-import extract --job <id>',
        '  notnote-import verify  --job <id>',
        '',
        'For compare, compare-parents, compare-layout, compare-checksums, compare-content, compare-formatting, compare-block-types and compare-equations, <old> and <new> are each a folder or a ZIP file, and the older export comes first.',
        '',
        'For compare-manifest, <old> and <new> are each a folder, a ZIP file or a .json file saved with manifest --json, and the older one comes first.',
        '',
        'verify-checksums checks an export against a saved checksums list (text from checksums or .json from checksums --json) and exits 0 when every attachment matches and none is unlisted, 2 on a mismatch, and 1 on an error.',
        '',
        'checksums needs --json if the path of a file is - or holds a control character.',
        '',
        'Add --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors or equations to print the result as JSON.',
        '',
        'Add --check to fidelity to compare the report with the default targets and exit 2 when any target is missed.',
        '',
        'Add --check to compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content and compare-block-types to print the usual report and exit 0 when there are no differences, 2 on differences and 1 on an error.',
        '',
        'compare-content is experimental: its name and output may change.',
        '',
        'content is experimental: its name and output may change.',
        '',
        'Only inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors and equations work so far. The other commands follow in Phase 0/1.',
      ].join('\n'),
    );
  });
});
