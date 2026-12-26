import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const CHILD_ID = '99998888777766665555444433332222';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const HOME = `Home ${HOME_ID}.html`;
const CHILD = `Child ${CHILD_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const U1 = '11111111-1111-1111-1111-111111111111';
const U2 = '22222222-2222-2222-2222-222222222222';
const U3 = '33333333-3333-3333-3333-333333333333';
const U4 = '44444444-4444-4444-4444-444444444444';
const U5 = '55555555-5555-5555-5555-555555555555';
const U6 = '66666666-6666-6666-6666-666666666666';
const U7 = '77777777-7777-7777-7777-777777777777';
const U8 = '88888888-8888-8888-8888-888888888888';
const TIME_LIMIT_MS = 2000;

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

interface Report {
  readonly pages: number;
  readonly sitemap: {
    readonly total: number;
    readonly exported: number;
    readonly missing: number;
  };
  readonly blocks: {
    readonly total: number;
    readonly native: number;
    readonly placeholders: number;
    readonly nativeCoverage: number;
    readonly placeholderRate: number;
  };
  readonly links: {
    readonly local: number;
    readonly resolved: number;
    readonly missing: number;
    readonly expiring: number;
    readonly outside: number;
  };
  readonly relations: {
    readonly total: number;
    readonly resolved: number;
    readonly missing: number;
  };
  readonly files: {
    readonly total: number;
    readonly retrieved: number;
    readonly missing: number;
    readonly expiring: number;
  };
  readonly unsupported: readonly string[];
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-fidelity-'));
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

function jsonReport(files: Files, ...flags: string[]): Report {
  const result = run('fidelity', writeFolder(files), ...flags, '--json');
  expect(result.stderr).toBe('');
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout) as Report;
}

function counts(files: Files) {
  const report = jsonReport(files);
  return {
    total: report.blocks.total,
    native: report.blocks.native,
    placeholders: report.blocks.placeholders,
    unsupported: report.unsupported,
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

const EXAMPLE_TEXT =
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

const EXAMPLE_JSON = {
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
};

describe('the report', () => {
  it.each(SHAPES)('prints the example as text and JSON for %s', (_case, write) => {
    const path = write(EXAMPLE);

    expect(run('fidelity', path)).toEqual({ exitCode: 0, stdout: EXAMPLE_TEXT, stderr: '' });
    expect(run('fidelity', path, '--json')).toEqual({
      exitCode: 0,
      stdout: `${JSON.stringify(EXAMPLE_JSON, null, 2)}\n`,
      stderr: '',
    });
  });

  it('prints zeros and no unsupported line without blocks', () => {
    const files = page('');

    expect(run('fidelity', writeFolder(files))).toEqual({
      exitCode: 0,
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
        'Unsupported:  0\n',
      stderr: '',
    });
    expect(jsonReport(files)).toEqual({
      pages: 1,
      sitemap: { total: 0, exported: 0, missing: 0 },
      blocks: {
        total: 0,
        native: 0,
        placeholders: 0,
        nativeCoverage: 0,
        placeholderRate: 0,
      },
      links: { local: 0, resolved: 0, missing: 0, expiring: 0, outside: 0 },
      relations: { total: 0, resolved: 0, missing: 0 },
      files: { total: 0, retrieved: 0, missing: 0, expiring: 0 },
      unsupported: [],
    });
  });

  it('has no blank line when every block is native', () => {
    const files = page(`<p id="${U1}">Text</p>`);

    expect(run('fidelity', writeFolder(files))).toEqual({
      exitCode: 0,
      stdout:
        'Pages:        1\n' +
        'Sitemap:      0, 0 exported, 0 missing\n' +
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
    expect(jsonReport(files).unsupported).toEqual([]);
  });

  it('counts placeholder blocks per type and lists the distinct type once', () => {
    const files = page(`<div id="${U1}"></div><div id="${U2}" class="unsupported"></div>`);

    expect(run('fidelity', writeFolder(files))).toEqual({
      exitCode: 0,
      stdout:
        'Unsupported: unsupported (blocks: 2)\n' +
        '\n' +
        'Pages:        1\n' +
        'Sitemap:      0, 0 exported, 0 missing\n' +
        'Blocks:       2\n' +
        'Native:       0 (0.0%)\n' +
        'Placeholders: 2 (100.0%)\n' +
        'Links:        0, 0 resolved, 0 missing\n' +
        'Expiring:     0\n' +
        'Outside:      0\n' +
        'Relations:    0, 0 resolved, 0 missing\n' +
        'Files:        0, 0 retrieved, 0 missing, 0 expiring\n' +
        'Unsupported:  1\n',
      stderr: '',
    });
    expect(jsonReport(files)).toMatchObject({
      blocks: {
        total: 2,
        native: 0,
        placeholders: 2,
        nativeCoverage: 0,
        placeholderRate: 1,
      },
      unsupported: ['unsupported'],
    });
  });

  it('accepts --json before, after and twice', () => {
    const path = writeFolder(EXAMPLE);
    const expected = run('fidelity', path, '--json');

    expect(run('fidelity', '--json', path)).toEqual(expected);
    expect(run('fidelity', '--json', path, '--json')).toEqual(expected);
  });

  it('does not print page content, paths or class names', () => {
    const files = {
      [`SECRET ${HOME_ID}.html`]:
        '<title>SECRET</title><div class="page-body SECRET">' +
        `<p id="${U1}">SECRET</p><div id="${U2}" class="SECRET">SECRET</div>` +
        '<a href="https://file.notion.so/f/SECRET.pdf?signature=SECRET">SECRET</a>' +
        '</div>',
      'SECRET/SECRET.pdf': 'SECRET',
    };

    for (const flags of [[], ['--json']]) {
      const result = run('fidelity', writeFolder(files), ...flags);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).not.toContain('SECRET');
    }
  });
});

describe('blocks', () => {
  it('counts only inside page-body and not the page-body itself', () => {
    const files = {
      [HOME]:
        `<title>Home</title><p id="${U1}">before</p>` +
        `<div id="${U2}" class="page-body"><p id="${U3}">inside</p></div>` +
        `<p id="${U4}">after</p>`,
    };

    expect(counts(files)).toEqual({ total: 1, native: 1, placeholders: 0, unsupported: [] });
  });

  it('excludes article itself but counts blocks inside it', () => {
    const files = {
      [HOME]:
        `<title>Home</title><div class="page-body">` +
        `<article id="${U1}" class="page"><p id="${U2}">Text</p></article>` +
        '</div>',
    };

    expect(counts(files)).toEqual({ total: 1, native: 1, placeholders: 0, unsupported: [] });
  });

  it('needs a canonical dashed UUID id, in any case, and counts duplicates', () => {
    const files = page(
      `<p id="${HOME_ID}">no dashes</p><p id="B;In">not a uuid</p>` +
        `<p id="${U1.toUpperCase()}">upper</p><p id="${U1}">again</p>` +
        `<p id="${U2} extra">not canonical</p>`,
    );

    expect(counts(files)).toEqual({ total: 2, native: 2, placeholders: 0, unsupported: [] });
  });

  it('ignores the header subtree inside a page-body', () => {
    const files = page(
      `<header id="${U1}"><p id="${U2}">hidden</p></header><p id="${U3}">shown</p>`,
    );

    expect(counts(files)).toEqual({ total: 1, native: 1, placeholders: 0, unsupported: [] });
  });

  it.each([
    'span',
    'a',
    'strong',
    'em',
    'b',
    'i',
    'u',
    's',
    'del',
    'ins',
    'mark',
    'small',
    'big',
    'sub',
    'sup',
    'code',
    'kbd',
    'samp',
    'var',
    'abbr',
    'cite',
    'q',
    'dfn',
    'time',
    'data',
    'br',
    'wbr',
    'img',
    'picture',
    'source',
    'input',
    'button',
    'select',
    'option',
    'textarea',
  ])('ignores inline tag <%s> with a UUID id', (tag) => {
    expect(counts(page(`<${tag} id="${U1}">Text</${tag}>`))).toEqual({
      total: 0,
      native: 0,
      placeholders: 0,
      unsupported: [],
    });
  });

  it('ignores svg and MathML descendants with UUID ids but counts nested blocks', () => {
    const files = page(
      `<svg id="${U1}"><g id="${U2}"><path id="${U3}"></path></g></svg>` +
        `<math id="${U4}"><mi id="${U5}">x</mi></math>` +
        `<span id="${U6}"><p id="${U7}">Text</p></span>`,
    );

    expect(counts(files)).toEqual({ total: 1, native: 1, placeholders: 0, unsupported: [] });
  });

  it('ignores inline tags with a recognised block class', () => {
    const files = page(
      `<span id="${U1}" class="callout"></span><a id="${U2}" class="bookmark"></a>` +
        `<code id="${U3}" class="code"></code><span id="${U4}" class="unsupported"></span>`,
    );

    expect(counts(files)).toEqual({ total: 0, native: 0, placeholders: 0, unsupported: [] });
  });

  it('ignores wrappers with a recognised block class but counts their nested blocks', () => {
    const files = page(
      `<div id="${U1}" class="column callout"><p id="${U2}">Text</p></div>` +
        `<td id="${U3}" class="bookmark"></td>` +
        `<details id="${U4}" class="callout"><p id="${U5}">Text</p></details>` +
        `<div id="${U6}" class="column unsupported"></div>`,
    );

    expect(counts(files)).toEqual({ total: 2, native: 2, placeholders: 0, unsupported: [] });
  });

  it.each<[string, string]>([
    ['div.column', `<div id="${U1}" class="column"><p id="${U2}">Text</p></div>`],
    ['div.indented', `<div id="${U1}" class="indented"><p id="${U2}">Text</p></div>`],
    ['div.source', `<div id="${U1}" class="source"><p id="${U2}">Text</p></div>`],
    [
      'div.equation-container',
      `<div id="${U1}" class="equation-container"><p id="${U2}">Text</p></div>`,
    ],
    ['div.bookmark-info', `<div id="${U1}" class="bookmark-info"><p id="${U2}">Text</p></div>`],
    ['div.bookmark-text', `<div id="${U1}" class="bookmark-text"><p id="${U2}">Text</p></div>`],
    ['div.bookmark-href', `<div id="${U1}" class="bookmark-href"><p id="${U2}">Text</p></div>`],
    ['details without toggle', `<details id="${U1}"><p id="${U2}">Text</p></details>`],
    ['summary', `<summary id="${U1}"><p id="${U2}">Text</p></summary>`],
    ['footer', `<footer id="${U1}"><p id="${U2}">Text</p></footer>`],
  ])('does not count the wrapper %s but counts its nested block', (_case, html) => {
    expect(counts(page(html))).toEqual({ total: 1, native: 1, placeholders: 0, unsupported: [] });
  });

  it('does not classify an outer figure from a nested bookmark block or nested figure', () => {
    const files = page(
      `<figure id="${U1}" class="other"><div id="${U2}" class="bookmark">nested</div></figure>` +
        `<figure id="${U3}" class="other"><figure id="${U4}">` +
        `<a class="bookmark" href="#"></a></figure></figure>`,
    );

    expect(counts(files)).toEqual({
      total: 4,
      native: 2,
      placeholders: 2,
      unsupported: ['unsupported'],
    });
  });

  it('ignores figure markers inside ignored elements or counted descendants', () => {
    const files = page(
      `<figure id="${U1}" class="other"><script class="source"></script></figure>` +
        `<figure id="${U2}" class="other"><p id="${U3}">` +
        `<span class="source">x</span></p></figure>`,
    );

    expect(counts(files)).toEqual({
      total: 3,
      native: 1,
      placeholders: 2,
      unsupported: ['unsupported'],
    });
  });

  it('does not count a UUID-bearing figcaption as a block', () => {
    const files = page(
      `<figure id="${U1}" class="image"><figcaption id="${U2}">caption</figcaption></figure>` +
        `<figure id="${U3}"><figcaption id="${U4}">caption</figcaption></figure>`,
    );

    expect(counts(files)).toEqual({ total: 2, native: 2, placeholders: 0, unsupported: [] });
  });

  it('still classifies a figure from a wrapper marker with a UUID', () => {
    const files = page(`<figure id="${U1}"><div id="${U2}" class="source"></div></figure>`);

    expect(counts(files)).toEqual({ total: 1, native: 1, placeholders: 0, unsupported: [] });
  });

  it('counts a table and its rows but not table section or cell wrappers', () => {
    const files = page(
      `<table id="${U1}"><thead id="${U2}"><tr id="${U3}"><th id="${U4}">h</th></tr></thead>` +
        `<tbody id="${U5}"><tr id="${U6}"><td id="${U7}">d</td></tr></tbody>` +
        `<tfoot id="${U8}"></tfoot></table>`,
    );

    expect(counts(files)).toEqual({ total: 3, native: 3, placeholders: 0, unsupported: [] });
  });

  it('counts column-list and ignores the column wrapper around its nested block', () => {
    const files = page(
      `<div id="${U1}" class="column-list"><div id="${U2}" class="column">` +
        `<p id="${U3}">Text</p></div></div>`,
    );

    expect(counts(files)).toEqual({ total: 2, native: 2, placeholders: 0, unsupported: [] });
  });

  it('counts a generic div as a placeholder and still scans its children', () => {
    const files = page(`<div id="${U1}"><p id="${U2}">Text</p></div>`);

    expect(counts(files)).toEqual({
      total: 2,
      native: 1,
      placeholders: 1,
      unsupported: ['unsupported'],
    });
  });

  it('skips collection-content and properties subtrees entirely', () => {
    const files = page(
      `<div id="${U1}" class="collection-content"><table><tr id="${U2}"><td>` +
        `<p id="${U3}">hidden</p></td></tr></table></div>` +
        `<table id="${U4}" class="properties"><tbody><tr id="${U5}"></tr></tbody></table>` +
        `<p id="${U6}">shown</p>`,
    );

    expect(counts(files)).toEqual({ total: 1, native: 1, placeholders: 0, unsupported: [] });
  });

  it('ignores comments, script, style, title, textarea and link tags with UUID ids', () => {
    const files = page(
      `<!-- <p id="${U1}"></p> -->` +
        `<script id="${U1}"><p id="${U2}"></p></script>` +
        `<style id="${U2}"><p id="${U3}"></p></style>` +
        `<title id="${U3}"><p id="${U4}"></p></title>` +
        `<textarea id="${U4}"><p id="${U5}"></p></textarea>` +
        `<link id="${U5}">` +
        `<p id="${U6}">Text</p>`,
    );

    expect(counts(files)).toEqual({ total: 1, native: 1, placeholders: 0, unsupported: [] });
  });

  it('counts nested blocks and unclosed blocks', () => {
    const files = page(
      `<blockquote id="${U1}"><p id="${U2}"><span><figure id="${U3}" class="image">` +
        `</figure></span></p></blockquote><div id="${U4}">`,
    );

    expect(counts(files)).toEqual({
      total: 4,
      native: 3,
      placeholders: 1,
      unsupported: ['unsupported'],
    });
  });

  it.each<[string, string]>([
    ['p', `<p id="${U1}">Text</p>`],
    ['h1', `<h1 id="${U1}">Text</h1>`],
    ['h2', `<h2 id="${U1}">Text</h2>`],
    ['h3', `<h3 id="${U1}">Text</h3>`],
    ['h4', `<h4 id="${U1}">Text</h4>`],
    ['blockquote', `<blockquote id="${U1}">Text</blockquote>`],
    ['hr', `<hr id="${U1}">`],
    ['pre', `<pre id="${U1}">Text</pre>`],
    ['class code', `<div id="${U1}" class="code">Text</div>`],
    ['class equation', `<div id="${U1}" class="equation">Text</div>`],
    ['figure.equation', `<figure id="${U1}" class="equation">Text</figure>`],
    ['class callout', `<aside id="${U1}" class="callout">Text</aside>`],
    ['figure.callout', `<figure id="${U1}" class="callout">Text</figure>`],
    ['class bookmark', `<div id="${U1}" class="bookmark">Text</div>`],
    ['class table_of_contents', `<nav id="${U1}" class="table_of_contents">Text</nav>`],
    ['class toggle', `<div id="${U1}" class="toggle">Text</div>`],
    ['details.toggle', `<details id="${U1}" class="toggle">Text</details>`],
    ['class to-do-list', `<ul id="${U1}" class="to-do-list"><li>a</li></ul>`],
    ['class column-list', `<div id="${U1}" class="column-list">Text</div>`],
    ['class link-to-page', `<figure id="${U1}" class="link-to-page">Text</figure>`],
    ['class image', `<figure id="${U1}" class="image">Text</figure>`],
    ['class video', `<figure id="${U1}" class="video">Text</figure>`],
    ['video tag', `<video id="${U1}">Text</video>`],
    ['class audio', `<figure id="${U1}" class="audio">Text</figure>`],
    ['audio tag', `<audio id="${U1}">Text</audio>`],
    ['class file', `<figure id="${U1}" class="file">Text</figure>`],
    ['class pdf', `<figure id="${U1}" class="pdf">Text</figure>`],
    ['class embed', `<figure id="${U1}" class="embed">Text</figure>`],
    ['ul', `<ul id="${U1}"><li>a</li></ul>`],
    ['ol', `<ol id="${U1}"><li>a</li></ol>`],
    ['class bulleted-list', `<ul id="${U1}" class="bulleted-list"><li>a</li></ul>`],
    ['class numbered-list', `<ol id="${U1}" class="numbered-list"><li>a</li></ol>`],
    ['table', `<table id="${U1}"><tr><td>a</td></tr></table>`],
    ['table.simple-table', `<table id="${U1}" class="simple-table"><tr><td>a</td></tr></table>`],
    ['tr', `<table><tr id="${U1}"><td>a</td></tr></table>`],
    [
      'figure with a bookmark child',
      `<figure id="${U1}"><a class="bookmark source" href="#"></a></figure>`,
    ],
    ['figure with a source child', `<figure id="${U1}"><div class="source"></div></figure>`],
    ['figure with a figcaption', `<figure id="${U1}"><figcaption>x</figcaption></figure>`],
    [
      'figure with an unknown class and a source child',
      `<figure id="${U1}" class="other"><div class="source"></div></figure>`,
    ],
  ])('maps %s to a native block', (_case, html) => {
    expect(counts(page(html))).toEqual({ total: 1, native: 1, placeholders: 0, unsupported: [] });
  });

  it.each<[string, string]>([
    ['a generic div', `<div id="${U1}"></div>`],
    ['class unsupported', `<div id="${U1}" class="unsupported"></div>`],
    ['a bare figure', `<figure id="${U1}"></figure>`],
    ['a figure with an unknown class', `<figure id="${U1}" class="other"></figure>`],
    ['an h5', `<h5 id="${U1}">Text</h5>`],
    ['an li', `<li id="${U1}">Text</li>`],
  ])('maps %s to a placeholder', (_case, html) => {
    expect(counts(page(html))).toEqual({
      total: 1,
      native: 0,
      placeholders: 1,
      unsupported: ['unsupported'],
    });
  });
});

describe('a tab block', () => {
  const TAB =
    `<div id="${U1}" class="tab"><details id="${U2}" class="tab-page">` +
    '<summary>a</summary></details></div>';

  it('is native, and so are the blocks inside its tabs, but a tab is not a block', () => {
    const files = page(
      `<div id="${U1}" class="tab"><details id="${U2}" class="tab-page"><summary>a</summary>` +
        `<details id="${U3}" class="toggle"><summary>b</summary><p id="${U4}">c</p></details>` +
        `</details><details id="${U5}" class="tab-page"><summary>d</summary>` +
        `<div id="${U6}" class="tab"><details id="${U7}" class="tab-page"><summary>e</summary>` +
        `<p id="${U8}">f</p></details></div></details></div>`,
    );

    expect(counts(files)).toEqual({ total: 5, native: 5, placeholders: 0, unsupported: [] });
  });

  it.each([
    ['the class tabs', `<div id="${U3}" class="tabs">a</div>`],
    ['the class Tab', `<div id="${U3}" class="Tab">a</div>`],
    ['the class tab-page', `<div id="${U3}" class="tab-page">a</div>`],
    ['an unknown neighbour', `<div id="${U3}">a</div>`],
  ])('is not %s, which stays a placeholder', (_case, html) => {
    expect(counts(page(`${TAB}${html}`))).toEqual({
      total: 2,
      native: 1,
      placeholders: 1,
      unsupported: ['unsupported'],
    });
  });

  it.each([
    ['in a comment', `<!-- <div id="${U3}" class="tab">a</div> -->`],
    ['in a script', `<script>'<div id="${U3}" class="tab">a</div>'</script>`],
    ['without an id', '<div class="tab">a</div>'],
    ['with an id without dashes', `<div id="${HOME_ID}" class="tab">a</div>`],
  ])('is not counted %s', (_case, html) => {
    expect(counts(page(`${html}${TAB}${html}`))).toEqual({
      total: 1,
      native: 1,
      placeholders: 0,
      unsupported: [],
    });
  });

  it('is not counted outside the page body', () => {
    const files = {
      [HOME]:
        `<title>Home</title><div id="${U3}" class="tab">before</div>` +
        `<div class="page-body">${TAB}</div><div id="${U4}" class="tab">after</div>`,
    };

    expect(counts(files)).toEqual({ total: 1, native: 1, placeholders: 0, unsupported: [] });
  });

  it('does not print the name, icon or attributes of a tab', () => {
    const secrets = 'title="SECRET" style="SECRET" data-id="SECRET"';
    const files = page(
      `<div id="${U1}" class="tab SECRET" data-notion-tab-container="SECRET" ${secrets}>` +
        `<details id="${U2}" class="tab-page SECRET" data-notion-tab-page="SECRET" ${secrets}>` +
        '<summary><span class="icon" data-emoji="SECRET">SECRET</span>SECRET</summary>' +
        `<div class="indented"><p id="${U3}">SECRET</p></div></details></div>`,
    );

    expect(counts(files)).toEqual({ total: 2, native: 2, placeholders: 0, unsupported: [] });
    for (const flags of [[], ['--json'], ['--check'], ['--check', '--json']]) {
      const result = run('fidelity', writeFolder(files), ...flags);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).not.toContain('SECRET');
    }
  });
});

describe('links and page selection', () => {
  const LINK_FIXTURE: Files = {
    [HOME]:
      `<title>Home</title><div class="page-body"><p id="${U1}">Text</p>` +
      `<a href="Home/${CHILD}">child</a><a href="gone.pdf">gone</a>` +
      '<a href="https://file.notion.so/f/x.pdf">file</a>' +
      `<a href="https://www.notion.so/${'9'.repeat(32)}">outside</a>` +
      '</div>',
    [`Home/${CHILD}`]: `<title>Child</title><div class="page-body"><a href="../plan.pdf">plan</a></div>`,
    'plan.pdf': 'plan',
    [`Tasks ${TASKS_ID}.csv`]: 'Name\n',
    [`Tasks ${TASKS_ID}_all.csv`]: 'Name\n',
    [`Tasks ${TASKS_ID}.html`]:
      `<title>Tasks</title><div class="page-body"><p id="${U2}">Hidden</p>` +
      '<a href="db-missing.pdf">db</a></div>',
    'index.html': '<a href="sitemap-missing.pdf">sitemap</a>',
  };

  it.each(SHAPES)(
    'matches inspect and counts blocks only on listed pages, for %s',
    (_case, write) => {
      const path = write(LINK_FIXTURE);
      const fidelity = JSON.parse(run('fidelity', path, '--json').stdout) as Report;
      const inspect = JSON.parse(run('inspect', path, '--json').stdout) as {
        readonly localLinks: number;
        readonly missing: readonly unknown[];
        readonly expiring: readonly unknown[];
        readonly outside: readonly unknown[];
      };

      expect(fidelity.pages).toBe(2);
      expect(fidelity.blocks.total).toBe(1);
      expect(fidelity.links).toEqual({
        local: inspect.localLinks,
        resolved: inspect.localLinks - inspect.missing.length,
        missing: inspect.missing.length,
        expiring: inspect.expiring.length,
        outside: inspect.outside.length,
      });
      expect(fidelity.links.outside).toBe(1);
      expect(fidelity.links.expiring).toBe(1);
    },
  );
});

describe('errors', () => {
  const USAGE = /^NotNote importer\n/;

  it.each<[string, () => string[], RegExp]>([
    ['no path', () => [], USAGE],
    ['an empty path', () => [''], USAGE],
    ['two paths', () => [writeFolder(EXAMPLE), writeFolder(EXAMPLE)], USAGE],
    ['a path and an unknown option', () => [writeFolder(EXAMPLE), '--jsn'], USAGE],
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
  ])('are the same as those of pages for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('fidelity', ...args);

    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(result).toEqual(run('pages', ...args));
    expect(run('fidelity', ...args, '--json')).toEqual(run('pages', ...args, '--json'));
    expect(run('fidelity', '--json', ...args)).toEqual(result);
  });

  it('never reads or errors on an unreadable or damaged attachment', () => {
    const folder = writeFolder({ ...page(`<p id="${U1}">Text</p>`), 'plan.pdf': 'plan' });
    chmodSync(join(folder, 'plan.pdf'), 0);
    expect(run('fidelity', folder).exitCode).toBe(0);

    const zip = writeZip([
      ...entriesOf(page(`<p id="${U1}">Text</p>`)),
      { name: 'plan.pdf', content: 'plan', checksum: 1 },
    ]);
    expect(run('fidelity', zip).exitCode).toBe(0);
  });
});

describe('a large malformed page', () => {
  it('ignores mismatched end tags in under two seconds', () => {
    const files = page(`${'<div>'.repeat(100_000)}${'</span>'.repeat(100_000)}`);
    const folder = writeFolder(files);
    const startedAt = performance.now();
    const result = run('fidelity', folder, '--json');

    expect(performance.now() - startedAt).toBeLessThan(TIME_LIMIT_MS);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toMatchObject({
      pages: 1,
      blocks: { total: 0, native: 0, placeholders: 0 },
      unsupported: [],
    });
  });
});

describe('usage', () => {
  it('lists both fidelity forms after compare and names fidelity in both sentences', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import compare <old> <new>\n  notnote-import compare-parents <old> <new>\n' +
        '  notnote-import compare-layout <old> <new>\n' +
        '  notnote-import compare-checksums <old> <new>\n' +
        '  notnote-import compare-manifest <old> <new>\n' +
        '  notnote-import compare-content <old> <new>\n  notnote-import compare-formatting <old> <new>\n' +
        '  notnote-import fidelity <folder>\n' +
        '  notnote-import fidelity <export.zip>\n' +
        '  notnote-import manifest <folder>\n' +
        '  notnote-import manifest <export.zip>\n' +
        '  notnote-import content <folder>\n' +
        '  notnote-import content <export.zip>\n  notnote-import formatting <folder>\n  notnote-import formatting <export.zip>\n  notnote-import compare-block-types <old> <new>\n  notnote-import compare-equations <old> <new>\n  notnote-import broken-anchors <folder>\n  notnote-import broken-anchors <export.zip>\n  notnote-import code-blocks <folder>\n  notnote-import code-blocks <export.zip>\n  notnote-import compare-code-blocks <old> <new>\n' +
        '  notnote-import plan ',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks or compare-code-blocks to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. ',
    );
  });
});
