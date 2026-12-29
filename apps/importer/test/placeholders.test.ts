import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { findFidelityBlockTypes } from '../src/links';
import { CPU_LIMIT_MS, measureCpu } from './timing';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const PLAN_ID = '99998888777766665555444433332222';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const HOME = `Home ${HOME_ID}.html`;
const PLAN = `Plan ${PLAN_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const U1 = '11111111-1111-1111-1111-111111111111';
const U2 = '22222222-2222-2222-2222-222222222222';
const U3 = '33333333-3333-3333-3333-333333333333';
const U4 = '44444444-4444-4444-4444-444444444444';
const U5 = '55555555-5555-5555-5555-555555555555';
const U6 = '66666666-6666-6666-6666-666666666666';
const U7 = '77777777-7777-7777-7777-777777777777';
const MIXED = 'AbCdEf01-2345-6789-aBcD-eF0123456789';
const MANY = 100_000;

const EXAMPLE: Files = {
  [HOME]: `<title>Home</title><div class="page-body"><p id="${U1}">Text</p></div>`,
  [`Home/${PLAN}`]:
    `<title>Plan</title><div class="page-body"><p id="${U2}">Text</p>` +
    `<div id="${U3}" class="new-widget">Widget</div><figure id="${U4}"></figure></div>`,
};

const EXAMPLE_TEXT =
  'Placeholder: div.new-widget -> Plan -> https://app.notion.com/p/99998888777766665555444433332222#33333333333333333333333333333333\n' +
  'Placeholder: figure -> Plan -> https://app.notion.com/p/99998888777766665555444433332222#44444444444444444444444444444444\n' +
  '\n' +
  'Placeholders: 2\n' +
  'Pages:        1 of 2\n';

const EXAMPLE_JSON = {
  placeholders: [
    {
      title: 'Plan',
      id: '99998888777766665555444433332222',
      blockId: '33333333333333333333333333333333',
      element: 'div',
      classes: ['new-widget'],
    },
    {
      title: 'Plan',
      id: '99998888777766665555444433332222',
      blockId: '44444444444444444444444444444444',
      element: 'figure',
      classes: [],
    },
  ],
};

interface Placeholder {
  readonly title: string;
  readonly id: string;
  readonly blockId: string;
  readonly element: string;
  readonly classes: readonly string[];
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-placeholders-'));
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

function page(body: string): Files {
  return { [HOME]: `<title>Home</title><div class="page-body">${body}</div>` };
}

function printed(value: object) {
  return { exitCode: 0, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };
}

function json(path: string, command = 'placeholders') {
  const { exitCode, stdout, stderr } = run(command, path, '--json');
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
  return JSON.parse(stdout);
}

function placeholders(files: Files): Placeholder[] {
  return json(writeFolder(files)).placeholders;
}

function names(files: Files): string[] {
  return placeholders(files).map(({ element, blockId }) => `${element} ${blockId.charAt(0)}`);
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
  it.each(SHAPES)('prints the exact text and JSON, for %s', (_case, write) => {
    const path = write(EXAMPLE);

    expect(run('placeholders', path)).toEqual({ exitCode: 0, stdout: EXAMPLE_TEXT, stderr: '' });
    expect(run('placeholders', path, '--json')).toEqual(printed(EXAMPLE_JSON));
  });

  it('prints the same JSON with --json before the path or twice', () => {
    const folder = writeFolder(EXAMPLE);

    expect(run('placeholders', '--json', folder)).toEqual(printed(EXAMPLE_JSON));
    expect(run('placeholders', '--json', folder, '--json')).toEqual(printed(EXAMPLE_JSON));
  });

  it('does not list a tab block, which the importer now maps natively', () => {
    const files = page(
      `<div id="${U1}" class="tab"><details id="${U2}" class="tab-page">` +
        `<summary>One</summary><p id="${U3}">Text</p></details></div>`,
    );

    expect(run('placeholders', writeFolder(files)).stdout).toBe(
      'Placeholders: 0\nPages:        0 of 1\n',
    );
  });
});

describe('which blocks are listed', () => {
  const MIXTURE = page(
    `<figure id="${U1}"><div id="${U2}" class="new"></div><p id="${U3}">Text</p></figure>` +
      `<div id="${U2}" class="new"></div>` +
      `<header><div id="${U4}" class="new"></div></header>` +
      `<figure id="${U5}"><div class="source"></div></figure>` +
      `<figure id="${U6}"><div id="${U7}" class="new"></div>`,
  );

  it.each(SHAPES)('has as many entries as fidelity counts placeholders, for %s', (_case, write) => {
    const path = write(MIXTURE);
    const listed: Placeholder[] = json(path).placeholders;

    expect(json(path, 'fidelity').blocks).toMatchObject({ total: 7, placeholders: 5 });
    expect(listed).toHaveLength(5);
    expect(listed.map(({ element, blockId }) => [element, blockId.charAt(0)])).toEqual([
      ['figure', '1'],
      ['div', '2'],
      ['div', '2'],
      ['figure', '6'],
      ['div', '7'],
    ]);
    expect(run('placeholders', path).stdout).toMatch(/\n\nPlaceholders: 5\nPages: {8}1 of 1\n$/);
  });

  it.each<[string, string, string[]]>([
    [
      'closed figures inside each other',
      `<figure id="${U1}"><figure id="${U2}"><div id="${U3}"></div></figure></figure>`,
      ['figure 1', 'figure 2', 'div 3'],
    ],
    [
      'unclosed figures inside each other',
      `<figure id="${U1}"><div id="${U2}"><figure id="${U3}"><div id="${U4}">`,
      ['figure 1', 'div 2', 'figure 3', 'div 4'],
    ],
    [
      'a closed figure inside an unclosed one',
      `<figure id="${U1}"><figure id="${U2}"><div id="${U3}"></div></figure><div id="${U4}">`,
      ['figure 1', 'figure 2', 'div 3', 'div 4'],
    ],
    [
      'a self-closed figure',
      `<div id="${U1}"></div><figure id="${U2}"/><div id="${U3}"></div>`,
      ['div 1', 'figure 2', 'div 3'],
    ],
    [
      'a figure that becomes a bookmark after a placeholder in it',
      `<figure id="${U1}"><div id="${U2}"></div><a class="bookmark"></a></figure><li id="${U3}">`,
      ['div 2', 'li 3'],
    ],
    [
      'an unclosed figure that becomes a file',
      `<figure id="${U1}"><div id="${U2}"></div><figcaption>Text</figcaption>`,
      ['div 2'],
    ],
  ])('keeps the order of the start tags for %s', (_case, body, expected) => {
    const files = page(body);

    expect(names(files)).toEqual(expected);
    expect(json(writeFolder(files), 'fidelity').blocks.placeholders).toBe(expected.length);
  });

  it('leaves the order of the types and the output of fidelity as they were', () => {
    const html =
      '<title>Home</title><div class="page-body">' +
      `<figure id="${U1}"><div id="${U2}" class="bookmark"></div></figure>` +
      `<figure id="${U3}" class="source"/>` +
      `<figure id="${U4}"><figcaption>Text</figcaption><figure id="${U5}"><p id="${U6}">Text</p>`;
    const files = { [HOME]: html };
    const folder = writeFolder(files);

    expect(findFidelityBlockTypes(html)).toEqual([
      'bookmark',
      'unsupported',
      'file',
      'paragraph',
      'file',
      'unsupported',
    ]);
    expect(names(files)).toEqual(['figure 1', 'figure 5']);
    expect(run('fidelity', folder)).toEqual({
      exitCode: 0,
      stdout:
        'Unsupported: unsupported (blocks: 2)\n' +
        '\n' +
        'Pages:        1\n' +
        'Sitemap:      0, 0 exported, 0 missing\n' +
        'Blocks:       6\n' +
        'Native:       4 (66.7%)\n' +
        'Placeholders: 2 (33.3%)\n' +
        'Links:        0, 0 resolved, 0 missing\n' +
        'Expiring:     0\n' +
        'Outside:      0\n' +
        'Relations:    0, 0 resolved, 0 missing\n' +
        'Files:        0, 0 retrieved, 0 missing, 0 expiring\n' +
        'Unsupported:  1\n',
      stderr: '',
    });
    expect(run('fidelity', folder, '--json')).toEqual(
      printed({
        pages: 1,
        sitemap: { total: 0, exported: 0, missing: 0 },
        blocks: {
          total: 6,
          native: 4,
          placeholders: 2,
          nativeCoverage: 4 / 6,
          placeholderRate: 2 / 6,
        },
        links: { local: 0, resolved: 0, missing: 0, expiring: 0, outside: 0 },
        relations: { total: 0, resolved: 0, missing: 0 },
        files: { total: 0, retrieved: 0, missing: 0, expiring: 0 },
        unsupported: ['unsupported'],
      }),
    );
  });

  it.each(SHAPES)('lists the pages in the order of pages, for %s', (_case, write) => {
    const body = `<div class="page-body"><div id="${U1}"></div></div>`;
    const path = write({
      [`Zoo ${PLAN_ID}.html`]: `<title>Apple</title>${body}`,
      [`Ant ${HOME_ID}.html`]: `<title>Zebra</title>${body}`,
      [`Ant/Bee ${TASKS_ID}.html`]: `<title>Middle</title>${body}`,
    });
    const pages: Placeholder[] = json(path, 'pages').pages;
    const listed: Placeholder[] = json(path).placeholders;

    expect(pages).toHaveLength(3);
    expect(listed.map(({ title, id }) => [title, id])).toEqual(
      pages.map(({ title, id }) => [title, id]),
    );
  });

  it('skips the page of a database and pages that are not in the list of pages', () => {
    const html = `<title>Hidden</title><div class="page-body"><div id="${U1}"></div></div>`;
    const files = {
      ...EXAMPLE,
      'index.html': html,
      [`Tasks ${TASKS_ID}.csv`]: 'Name\n',
      [`Tasks ${TASKS_ID}.html`]: html,
      [`__MACOSX/${HOME}`]: html,
    };

    expect(run('placeholders', writeFolder(files)).stdout).toBe(EXAMPLE_TEXT);
  });
});

describe('one entry', () => {
  it('has the title and ID of pages, also without a title and with an upper-case ID', () => {
    const body = `<div class="page-body"><div id="${U1}"></div></div>`;
    const folder = writeFolder({
      [`From name ${PLAN_ID.replace('9', 'A')}.html`]: `<title> </title>${body}`,
      [`Other ${HOME_ID}.html`]: `<title>Q&amp;A</title>${body}`,
    });
    const pages: Placeholder[] = json(folder, 'pages').pages;
    const listed: Placeholder[] = json(folder).placeholders;

    expect(listed.map(({ title, id }) => ({ title, id }))).toEqual(
      pages.map(({ title, id }) => ({ title, id })),
    );
    expect(listed.map(({ title }) => title)).toEqual(['From name', 'Q&A']);
    expect(listed[0]?.id).toBe(`a${PLAN_ID.slice(1)}`);
  });

  it.each<[string, string, Omit<Placeholder, 'title' | 'id'>, string]>([
    [
      'an upper-case tag and ID',
      `<DIV ID="${MIXED}" CLASS="New-Widget"></DIV>`,
      { blockId: 'abcdef0123456789abcdef0123456789', element: 'div', classes: ['New-Widget'] },
      'div.New-Widget',
    ],
    [
      'an entity in the ID',
      `<div id="${U1.replace('-', '&#45;')}"></div>`,
      { blockId: '1'.repeat(32), element: 'div', classes: [] },
      'div',
    ],
    [
      'spaces around and between classes',
      `<div id="${U1}" class=" \n b\t\fa  c "></div>`,
      { blockId: '1'.repeat(32), element: 'div', classes: ['b', 'a', 'c'] },
      'div.b.a.c',
    ],
    [
      'a repeated class',
      `<div id="${U1}" class="b a b"></div>`,
      { blockId: '1'.repeat(32), element: 'div', classes: ['b', 'a', 'b'] },
      'div.b.a.b',
    ],
    [
      'an empty class attribute',
      `<h5 id="${U1}" class=" "></h5>`,
      { blockId: '1'.repeat(32), element: 'h5', classes: [] },
      'h5',
    ],
    [
      'an entity in a class, which stays as written',
      `<div id="${U1}" class="to&#45;do-list"></div>`,
      { blockId: '1'.repeat(32), element: 'div', classes: ['to&#45;do-list'] },
      'div.to&#45;do-list',
    ],
    [
      'a figure that is closed after other classes',
      `<figure id="${U1}" class="x y"><p class="z"></p></figure>`,
      { blockId: '1'.repeat(32), element: 'figure', classes: ['x', 'y'] },
      'figure.x.y',
    ],
  ])('is right for %s', (_case, body, entry, name) => {
    const folder = writeFolder(page(body));

    expect(run('placeholders', folder, '--json')).toEqual(
      printed({ placeholders: [{ title: 'Home', id: HOME_ID, ...entry }] }),
    );
    expect(run('placeholders', folder).stdout).toBe(
      `Placeholder: ${name} -> Home -> https://app.notion.com/p/${HOME_ID}#${entry.blockId}\n` +
        '\nPlaceholders: 1\nPages:        1 of 1\n',
    );
  });
});

describe('the totals', () => {
  it('counts a page in two folders twice', () => {
    const html = `<title>Home</title><div class="page-body"><div id="${U1}"></div></div>`;
    const entry = `Placeholder: div -> Home -> https://app.notion.com/p/${HOME_ID}#${'1'.repeat(32)}\n`;

    expect(run('placeholders', writeFolder({ [`A/${HOME}`]: html, [`B/${HOME}`]: html }))).toEqual({
      exitCode: 0,
      stdout: `${entry}${entry}\nPlaceholders: 2\nPages:        2 of 2\n`,
      stderr: '',
    });
  });

  it('prints only the totals, or an empty list, without placeholders', () => {
    const folder = writeFolder({ ...page(`<p id="${U1}">Text</p>`), [PLAN]: '' });

    expect(run('placeholders', folder)).toEqual({
      exitCode: 0,
      stdout: 'Placeholders: 0\nPages:        0 of 2\n',
      stderr: '',
    });
    expect(run('placeholders', folder, '--json')).toEqual(printed({ placeholders: [] }));
  });
});

describe('what is printed', () => {
  it.each(SHAPES)('has no text, address, attribute or file name, for %s', (_case, write) => {
    const path = write({
      [`SECRET ${HOME_ID}.html`]:
        '<title>Home</title><div class="page-body">SECRET' +
        `<div id="${U1}" class="new" style="SECRET" data-name="SECRET" title="SECRET">SECRET` +
        '<a href="https://example.com/SECRET">SECRET</a><img src="SECRET/SECRET.png"></div>' +
        `<figure id="${U2}"><!-- SECRET --><p>SECRET</p></figure></div>`,
      'SECRET/SECRET.png': 'SECRET',
    });
    const text = run('placeholders', path);
    const asJson = run('placeholders', path, '--json');

    expect(text.stdout).toMatch(/\n\nPlaceholders: 2\nPages: {8}1 of 1\n$/);
    expect(JSON.parse(asJson.stdout).placeholders).toHaveLength(2);
    expect(text.stdout + text.stderr + asJson.stdout + asJson.stderr).not.toContain('SECRET');
  });

  it('has escapes for control characters in titles and classes, as in pages', () => {
    const folder = writeFolder({
      [HOME]:
        '<title>Ho\u001b\n\u009bme</title><div class="page-body">' +
        `<div id="${U1}" class="ne\u001bw wid\u009bget"></div></div>`,
    });
    const text = run('placeholders', folder).stdout;
    const asJson = run('placeholders', folder, '--json').stdout;

    expect(text).toBe(
      'Placeholder: div.ne\\u001bw.wid\\u009bget -> Ho\\u001b\\u000a\\u009bme -> ' +
        `https://app.notion.com/p/${HOME_ID}#${'1'.repeat(32)}\n` +
        '\nPlaceholders: 1\nPages:        1 of 1\n',
    );
    expect(run('pages', folder).stdout).toContain('Ho\\u001b\\u000a\\u009bme');
    expect(asJson.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect(asJson).toContain('"ne\\u001bw"');
    expect(asJson).toContain('"wid\\u009bget"');
    expect(JSON.parse(asJson).placeholders).toEqual([
      {
        title: 'Ho\u001b\n\u009bme',
        id: HOME_ID,
        blockId: '1'.repeat(32),
        element: 'div',
        classes: ['ne\u001bw', 'wid\u009bget'],
      },
    ]);
  });
});

describe('errors', () => {
  const USAGE = /^NotNote importer\n/;

  it.each<[string, () => string[], RegExp]>([
    ['no path', () => [], USAGE],
    ['an empty path', () => [''], USAGE],
    ['two paths', () => [writeFolder(EXAMPLE), writeFolder(EXAMPLE)], USAGE],
    ['a path and an unknown option', () => [writeFolder(EXAMPLE), '--jsn'], USAGE],
    ['only an unknown option', () => ['--jsn'], /^Cannot inspect --jsn: it does not exist\n$/],
    ['a missing path', () => [newPath('no\npe')], /\\u000ape: it does not exist\n$/],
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
      'a page that cannot be read',
      () => {
        const folder = writeFolder(EXAMPLE);
        chmodSync(join(folder, `Home/${PLAN}`), 0);
        return [folder];
      },
      /^Cannot read Home\/Plan .+\.html: EACCES\n$/,
    ],
    [
      'a page in a ZIP with a wrong checksum',
      () => [writeZip([{ name: HOME }, { name: PLAN, content: 'SECRET', checksum: 1 }])],
      /incomplete or damaged \(Plan .+\.html\), download it again\n$/,
    ],
  ])('are the same as those of pages for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('placeholders', ...args);

    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(result).toEqual(run('pages', ...args));
    expect(run('placeholders', ...args, '--json')).toEqual(run('pages', ...args, '--json'));
    expect(run('placeholders', '--json', ...args)).toEqual(run('pages', '--json', ...args));
  });

  it('ignores damaged files that are not pages', () => {
    const path = writeZip([
      ...entriesOf(EXAMPLE),
      { name: 'index.html', content: 'x', checksum: 1 },
      { name: `Tasks ${TASKS_ID}.csv`, content: 'x', checksum: 1 },
      { name: `Tasks ${TASKS_ID}.html`, content: 'x', checksum: 1 },
      { name: 'Home/picture.png', content: 'x', checksum: 1 },
    ]);

    expect(run('placeholders', path)).toEqual({ exitCode: 0, stdout: EXAMPLE_TEXT, stderr: '' });
  });
});

describe('a large malformed page', () => {
  it.each<[string, string, number]>([
    ['unclosed figures', `<figure id="${U1}">`.repeat(MANY), MANY],
    ['mismatched end tags', `${'<div>'.repeat(MANY)}${'</span>'.repeat(MANY)}`, 0],
    [
      'mismatched end tags after placeholders',
      `${`<div id="${U1}">`.repeat(MANY)}${'</span>'.repeat(MANY)}`,
      MANY,
    ],
  ])(
    'with %s stays within the CPU time limit, as text and JSON',
    (_case, body, expected) => {
      const folder = writeFolder(page(body));

      for (const flags of [[], ['--json']]) {
        const { result, cpuMs } = measureCpu(() => run('placeholders', folder, ...flags));
        const { exitCode, stdout, stderr } = result;

        expect(cpuMs).toBeLessThan(CPU_LIMIT_MS);
        expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
        if (flags.length === 0) {
          expect(
            stdout.endsWith(
              `Placeholders: ${expected}\nPages:        ${expected === 0 ? 0 : 1} of 1\n`,
            ),
          ).toBe(true);
        } else {
          expect(JSON.parse(stdout).placeholders).toHaveLength(expected);
        }
      }
    },
    60_000,
  );
});

describe('usage', () => {
  it('lists both forms after page-tree, and names placeholders in both sentences', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import page-tree <folder>\n' +
        '  notnote-import page-tree <export.zip>\n  notnote-import missing-pages <folder>\n  notnote-import missing-pages <export.zip>\n' +
        '  notnote-import placeholders <folder>\n' +
        '  notnote-import placeholders <export.zip>\n',
    );
    expect(stdout).toContain('page-tree, missing-pages, placeholders, duplicate-titles, compare,');
  });
});
