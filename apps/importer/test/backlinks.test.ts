import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { CPU_LIMIT_MS, measureCpu } from './timing';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const PLAN_ID = '11112222333344445555666677778888';
const RULES_ID = '99998888777766665555444433332222';
const CALL_ID = '0000111122223333444455556666777f';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const MISSING_ID = 'dddd0000dddd0000dddd0000dddd0000';
const RULES_ID_WITH_DASHES = '99998888-7777-6666-5555-444433332222';
const BLOCK_ID = '22223333-4444-5555-6666-777788889999';
const HOME = `Home ${HOME_ID}.html`;
const PLAN = `Plan ${PLAN_ID}.html`;
const RULES = `Rules ${RULES_ID}.html`;
const CALL = `Call ${CALL_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const EXPORT_FOLDER = 'Export-01234567-89ab-cdef-0123-456789abcdef';

const TO_HOME = `<a href="Home%20${HOME_ID}.html">Home</a>`;
const TO_PLAN = `<a href="Plan%20${PLAN_ID}.html">Plan</a>`;
const TO_RULES = `<a href="Rules%20${RULES_ID}.html">Rules</a>`;
const TO_CALL = `<a href="Call%20${CALL_ID}.html">Call</a>`;

const EXAMPLE: Files = {
  'Home 0123456789abcdef0123456789abcdef.html':
    '<title>Home</title><figure id="11112222-3333-4444-5555-666677778888" class="link-to-page"><a href="Home/Plan%2011112222333344445555666677778888.html">Plan</a></figure><p>Read the <a href="Home/Rules%2099998888777766665555444433332222.html">rules</a>, then <a href="Home/Rules%2099998888777766665555444433332222.html#start">start</a>.</p>',
  'Home/Plan 11112222333344445555666677778888.html':
    '<title>Plan</title><p>See <a href="https://www.notion.so/Rules-99998888777766665555444433332222?pvs=4">the rules</a></p><figure id="22223333-4444-5555-6666-777788889999" class="link-to-page"><a href="../Home%200123456789abcdef0123456789abcdef.html">Home</a></figure>',
  'Home/Rules 99998888777766665555444433332222.html':
    '<title>Rules</title><p><a href="Rules%2099998888777766665555444433332222.html">Back to top</a></p>',
};

type Listed = [title: string, id: string, pages: number];

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-backlinks-'));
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

function listed(notLinked: number, ...pages: Listed[]) {
  const lines = pages.map(
    ([title, id, count]) =>
      `Linked: ${title} -> https://app.notion.com/p/${id} (pages: ${count})\n`,
  );
  return {
    exitCode: 0,
    stdout:
      (lines.length === 0 ? '' : `${lines.join('')}\n`) +
      `Linked:       ${pages.length}\nNot linked:   ${notLinked}\n`,
    stderr: '',
  };
}

function printed(notLinked: number, ...pages: Listed[]) {
  const value = { backlinks: pages.map(([title, id, count]) => ({ title, id, pages: count })) };
  return {
    exitCode: 0,
    stdout: `${JSON.stringify({ ...value, notLinked }, null, 2)}\n`,
    stderr: '',
  };
}

function writeHome(html: string): string {
  return writeFolder({
    [HOME]: `<title>Home</title>${html}`,
    [CALL]: '<title>Call</title>',
    [PLAN]: '<title>Plan</title>',
    [RULES]: '<title>Rules</title>',
  });
}

function link(address: string): string {
  return `<a href="${address}">Rules</a>`;
}

function subpage(id: string, content: string): string {
  return `<figure class="link-to-page" id="${id}">${content}</figure>`;
}

const SHAPES: [string, (files: Files) => string][] = [
  ['a folder', writeFolder],
  ['a ZIP', (files) => writeZip(entriesOf(files))],
  [
    'a ZIP with a part',
    (files) => writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]),
  ],
];

const PLACES: [string, (content: string) => string][] = [
  [
    'the table of a database',
    (content) => `<table class="collection-content"><tr><td>${content}</td></tr></table>`,
  ],
  [
    'the table of properties',
    (content) => `<table class="properties"><tr><td>${content}</td></tr></table>`,
  ],
  ['the figure of a subpage', (content) => subpage(RULES_ID_WITH_DASHES, content)],
];

const CONTEXTS: [string, (content: string) => string][] = [
  ['a paragraph', (content) => `<p>See ${content}</p>`],
  ['a list', (content) => `<ul class="bulleted_list"><li>${content}</li></ul>`],
  ['a callout', (content) => `<aside class="callout"><div>${content}</div></aside>`],
  ['a callout as <figure>', (content) => `<figure class="callout" id="x">${content}</figure>`],
  [
    'a simple table',
    (content) => `<table class="simple-table"><tr><td>${content}</td></tr></table>`,
  ],
];

describe('the list', () => {
  it.each(SHAPES)('has a line for each linked page and two totals, for %s', (_case, write) => {
    expect(run('backlinks', write(EXAMPLE))).toEqual({
      exitCode: 0,
      stdout:
        'Linked: Rules -> https://app.notion.com/p/99998888777766665555444433332222 (pages: 2)\n' +
        'Linked: Home -> https://app.notion.com/p/0123456789abcdef0123456789abcdef (pages: 1)\n' +
        '\n' +
        'Linked:       2\n' +
        'Not linked:   1\n',
      stderr: '',
    });
  });

  it.each(SHAPES)('is printed as JSON, for %s', (_case, write) => {
    const value = {
      backlinks: [
        { title: 'Rules', id: '99998888777766665555444433332222', pages: 2 },
        { title: 'Home', id: '0123456789abcdef0123456789abcdef', pages: 1 },
      ],
      notLinked: 1,
    };

    expect(run('backlinks', write(EXAMPLE), '--json')).toEqual({
      exitCode: 0,
      stdout: `${JSON.stringify(value, null, 2)}\n`,
      stderr: '',
    });
  });

  it.each(SHAPES)('has only the two totals without backlinks, for %s', (_case, write) => {
    const path = write({ [HOME]: '<title>Home</title><p>Text</p>', [`Home/${PLAN}`]: '' });

    expect(run('backlinks', path)).toEqual({
      exitCode: 0,
      stdout: 'Linked:       0\nNot linked:   2\n',
      stderr: '',
    });
    expect(run('backlinks', path, '--json')).toEqual({
      exitCode: 0,
      stdout: '{\n  "backlinks": [],\n  "notLinked": 2\n}\n',
      stderr: '',
    });
  });
});

describe('a link', () => {
  it.each([
    ['to a file next to the page', TO_RULES],
    ['to a file in a folder', link(`Home/Rules%20${RULES_ID}.html`)],
    ['to a file in the folder above', link(`../Rules%20${RULES_ID}.html`)],
    ['to a file in a folder that is not in the export', link(`No/Rules%20${RULES_ID}.html`)],
    ['with a space that is not encoded', link(`Rules ${RULES_ID}.html`)],
    ['with only the ID as the file name', link(`${RULES_ID}.html`)],
    ['with the ending in upper case', link(`Rules%20${RULES_ID}.HTML`)],
    ['with a query', link(`Rules%20${RULES_ID}.html?pvs=4`)],
    ['with a fragment', link(`Rules%20${RULES_ID}.html#start`)],
    ['with a query and a fragment', link(`Rules%20${RULES_ID}.html?a=/b.md#c?d`)],
    ['with entities in the address', link(`Rules&#32;&#x39;${RULES_ID.slice(1)}&#46;html`)],
    ['with an entity in the query', link(`Rules%20${RULES_ID}.html?a&amp;b`)],
    ['to www.notion.so', link(`https://www.notion.so/Rules-${RULES_ID}`)],
    ['to www.notion.so with a workspace', link(`https://www.notion.so/team/Rules-${RULES_ID}`)],
    ['to notion.so', link(`https://notion.so/${RULES_ID}`)],
    ['to app.notion.com', link(`https://app.notion.com/p/${RULES_ID}`)],
    ['to Notion with dashes in the ID', link(`https://www.notion.so/${RULES_ID_WITH_DASHES}`)],
    ['to Notion with a query', link(`https://www.notion.so/Rules-${RULES_ID}?pvs=4&amp;a=b`)],
    ['to a block of a Notion page', link(`https://www.notion.so/Rules-${RULES_ID}#${PLAN_ID}`)],
    ['to Notion in upper case', link(`HTTPS://WWW.NOTION.SO/Rules-${RULES_ID.toUpperCase()}`)],
    ['in upper case tags', `<A CLASS="x" HREF="Rules%20${RULES_ID}.html">Rules</A>`],
    ['with single quotes', `<a href='Rules%20${RULES_ID}.html'>Rules</a>`],
    ['without quotes', `<a href=Rules%20${RULES_ID}.html>Rules</a>`],
    ['without text', `<a href="Rules%20${RULES_ID}.html"></a>`],
    ['that never closes', `<a href="Rules%20${RULES_ID}.html">Rules`],
    [
      'with two addresses',
      `<a href="Rules%20${RULES_ID}.html" href="Plan%20${PLAN_ID}.html">a</a>`,
    ],
  ])('%s counts', (_case, html) => {
    const folder = writeHome(html);

    expect(run('backlinks', folder)).toEqual(listed(3, ['Rules', RULES_ID, 1]));
    expect(run('backlinks', folder, '--json')).toEqual(printed(3, ['Rules', RULES_ID, 1]));
  });

  it('finds an ID with letters in any case', () => {
    const upperCaseId = 'ABCDEF00'.repeat(4);
    const id = upperCaseId.toLowerCase();
    const folder = writeFolder({
      [`Upper ${upperCaseId}.html`]: link(`Lower%20${'fedcba00'.repeat(4)}.html`),
      [`Lower ${'fedcba00'.repeat(4)}.html`]: link(`Upper%20${id}.html`),
      [`Plan ${PLAN_ID}.html`]: link(`https://www.notion.so/${'FEDCBA00'.repeat(4)}`),
      [`Rules ${RULES_ID}.html`]: link(`Upper%20${upperCaseId}.HTML`),
    });

    expect(run('backlinks', folder)).toEqual(
      listed(2, ['Lower', 'fedcba00'.repeat(4), 2], ['Upper', id, 2]),
    );
  });
});

describe('no link', () => {
  it.each([
    ['a fragment', link(`#${RULES_ID}`)],
    ['a fragment that looks like a file', link(`#Rules%20${RULES_ID}.html`)],
    ['a file on another website', link(`https://example.com/${RULES_ID}.html`)],
    ['a file on a website without a scheme', link(`//example.com/${RULES_ID}.html`)],
    ['a page ID on another website', link(`https://example.com/Rules-${RULES_ID}`)],
    ['a website that starts like Notion', link(`https://www.notion.so.example.com/${RULES_ID}`)],
    ['a Notion address without encryption', link(`http://www.notion.so/Rules-${RULES_ID}`)],
    ['a Notion address with the ID in the query', link(`https://www.notion.so/a?p=${RULES_ID}`)],
    ['a Notion address with more after the ID', link(`https://www.notion.so/${RULES_ID}/a`)],
    ['a mail address', link(`mailto:${RULES_ID}.html`)],
    ['an invalid address', link(`https://[/${RULES_ID}.html`)],
    ['a Markdown file', link(`Rules%20${RULES_ID}.md`)],
    ['a file with a longer ending', link(`Rules%20${RULES_ID}.html.zip`)],
    ['a file with a shorter ending', link(`Rules%20${RULES_ID}.htm`)],
    ['a file without an ending', link(`Rules%20${RULES_ID}`)],
    ['a file in a folder with the ID', link(`Rules%20${RULES_ID}.html/a.png`)],
    ['a file with a shorter ID', link(`Rules%20${RULES_ID.slice(1)}.html`)],
    ['a file with text after the ID', link(`Rules%20${RULES_ID}%20.html`)],
    ['a page in the query', link(`a.html?Rules%20${RULES_ID}.html`)],
    ['a page in the fragment', link(`a.html#Rules%20${RULES_ID}.html`)],
    ['an empty address', link('')],
    ['an <a> without an address', `<a name="Rules%20${RULES_ID}.html">Rules</a>`],
    ['an <a> with another attribute', `<a data-href="Rules%20${RULES_ID}.html">Rules</a>`],
    ['an <a> with src', `<a src="Rules%20${RULES_ID}.html">Rules</a>`],
    ['an image', `<img src="Rules%20${RULES_ID}.html"/>`],
    ['a <link>', `<link href="Rules%20${RULES_ID}.html"/>`],
    ['an <area>', `<area href="Rules%20${RULES_ID}.html"/>`],
    ['an end tag with an address', `</a href="Rules%20${RULES_ID}.html">`],
    ['a link in a comment', `<!-- ${TO_RULES} -->`],
    ['a link in a script', `<script>"${TO_RULES}"</script>`],
    ['a link in a style', `<style>${TO_RULES}</style>`],
    ['escaped text', `<p>&lt;a href="Rules%20${RULES_ID}.html"&gt;Rules&lt;/a&gt;</p>`],
    ['an address in ordinary text', `<p>href="Rules%20${RULES_ID}.html"</p>`],
  ])('is %s', (_case, html) => {
    const seen = writeHome(`${TO_PLAN}${html}${TO_CALL}`);
    const alone = writeHome(html);

    expect(run('backlinks', seen)).toEqual(listed(2, ['Call', CALL_ID, 1], ['Plan', PLAN_ID, 1]));
    expect(run('backlinks', alone)).toEqual(listed(4));
    expect(run('backlinks', alone, '--json')).toEqual(printed(4));
  });

  it('is a tag that is cut off at the end of the file', () => {
    const folder = writeHome(`${TO_PLAN}<a href="Rules%20${RULES_ID}.html"`);

    expect(run('backlinks', folder)).toEqual(listed(3, ['Plan', PLAN_ID, 1]));
  });
});

describe('a place that does not count', () => {
  const table = (attributes: string, content = TO_RULES) =>
    `<table ${attributes}><tr><td>${content}</td></tr></table>`;
  const figure = (attributes: string, content = TO_RULES) =>
    `<figure ${attributes}>${content}</figure>`;
  const innerTable = '<table class="simple-table"><tr><td>a</td></tr></table>';

  it.each([
    ...PLACES.map(([name, place]): [string, string] => [name, place(TO_RULES)]),
    ['a database table with other classes', table('class="x\n collection-content\ty"')],
    ['a property table with other classes', table('class="x properties"')],
    ['a table in upper case tags', `<TABLE CLASS="properties"><TD>${TO_RULES}</TD></TABLE>`],
    ['a table with a table before the link', table('class="properties"', innerTable + TO_RULES)],
    ['a simple table in a table', table('class="collection-content"', table('', TO_RULES))],
    [
      'a table in a table of the same kind',
      table('class="properties"', table('class="properties"')),
    ],
    [
      'a table with a subpage of another ID',
      table('class="properties"', subpage(BLOCK_ID, TO_RULES)),
    ],
    ['a figure without an ID', figure('class="link-to-page"')],
    ['a figure with an empty ID', figure('class="link-to-page" id=""')],
    ['a figure with an ID without a value', figure('class="link-to-page" id')],
    ['a figure with the ID without dashes', figure(`class="link-to-page" id="${RULES_ID}"`)],
    ['a figure with other classes', figure(`class="x link-to-page y" id="${RULES_ID}"`)],
    [
      'a figure with entities in the ID',
      figure(`class="link-to-page" id="&#57;${RULES_ID.slice(1)}"`),
    ],
    ['a figure with two IDs', figure(`class="link-to-page" id="${RULES_ID}" id="${BLOCK_ID}"`)],
    [
      'a figure in upper case tags',
      `<FIGURE ID="${RULES_ID}" CLASS="link-to-page">${TO_RULES}</FIGURE>`,
    ],
    [
      'a figure with a Notion address',
      subpage(RULES_ID, link(`https://www.notion.so/${RULES_ID_WITH_DASHES}`)),
    ],
    ['a figure with other tags', subpage(RULES_ID, `<p><span>a</span>${TO_RULES}</p>`)],
    ['a figure with another figure', subpage(RULES_ID, figure('class="x" id="y"'))],
    ['a figure with a figure before the link', subpage(RULES_ID, figure('', '') + TO_RULES)],
    ['a subpage in a callout', figure('class="callout"', subpage(RULES_ID, TO_RULES))],
    ['a subpage in a figure with another ID', subpage(BLOCK_ID, subpage(RULES_ID, TO_RULES))],
  ])('is %s', (_case, html) => {
    const seen = writeHome(`${TO_PLAN}${html}${TO_CALL}`);
    const alone = writeHome(html);

    expect(run('backlinks', seen)).toEqual(listed(2, ['Call', CALL_ID, 1], ['Plan', PLAN_ID, 1]));
    expect(run('backlinks', alone)).toEqual(listed(4));
    expect(run('backlinks', alone, '--json')).toEqual(printed(4));
  });

  it('matches the ID of a figure in any case', () => {
    const id = 'abcdef00'.repeat(4);
    const folder = writeFolder({
      [HOME]: `<title>Home</title>${TO_PLAN}${subpage('ABCDEF00-abcd-EF00-abcd-ef00abcdEF00', link(`Letters%20${id}.html`))}`,
      [`Letters ${id}.html`]: '',
      [PLAN]: '<title>Plan</title>',
    });

    expect(run('backlinks', folder)).toEqual(listed(2, ['Plan', PLAN_ID, 1]));
  });

  it.each([
    ['a table', '<table class="properties"><tr><td>'],
    ['a figure', '<figure class="link-to-page">'],
  ])('reaches to the end of the page if it is %s that never closes', (_case, start) => {
    const folder = writeHome(`${TO_PLAN}${start}${TO_RULES}`);

    expect(run('backlinks', folder)).toEqual(listed(3, ['Plan', PLAN_ID, 1]));
  });
});

describe('a link in another place', () => {
  it.each(CONTEXTS)('counts in %s, also after a place that does not count', (_case, context) => {
    const expected = listed(3, ['Rules', RULES_ID, 1]);

    expect(run('backlinks', writeHome(context(TO_RULES)))).toEqual(expected);
    for (const [, place] of PLACES) {
      const before = place(TO_RULES);
      expect(run('backlinks', writeHome(before + context(TO_RULES)))).toEqual(expected);
      expect(run('backlinks', writeHome(context(before + TO_RULES)))).toEqual(expected);
    }
  });

  it.each([
    ['a link-to-page figure with another ID', subpage(BLOCK_ID, TO_RULES)],
    ['a link-to-page figure with the ID of another page', subpage(PLAN_ID, TO_RULES)],
    [
      'a link-to-page figure whose second ID is that of the page',
      `<figure class="link-to-page" id="${BLOCK_ID}" id="${RULES_ID}">${TO_RULES}</figure>`,
    ],
    ['a figure without a class', `<figure id="${RULES_ID}">${TO_RULES}</figure>`],
    ['a figure with a longer class', `<figure class="link-to-pages">${TO_RULES}</figure>`],
    ['a figure with a class in upper case', `<figure class="Link-to-page">${TO_RULES}</figure>`],
    ['another tag with the class of a subpage', `<div class="link-to-page">${TO_RULES}</div>`],
    [
      'another tag with the class of a database',
      `<div class="collection-content">${TO_RULES}</div>`,
    ],
    ['another tag with the class of properties', `<div class="properties">${TO_RULES}</div>`],
    ['a table with a longer class', `<table class="collection-contents">${TO_RULES}</table>`],
    ['a table with a class in upper case', `<table class="Properties">${TO_RULES}</table>`],
    ['a table without a class', `<table id="properties"><td>${TO_RULES}</td></table>`],
    ['a page with end tags without a start', `</table></figure></table>${TO_RULES}`],
    [
      'a page with end tags without a start before a place',
      `</table></figure><table class="properties"></table>${subpage(RULES_ID, '')}${TO_RULES}`,
    ],
    [
      'a page with a place in a comment',
      `<!-- <table class="properties"><figure class="link-to-page"> -->${TO_RULES}`,
    ],
  ])('counts in %s', (_case, html) => {
    expect(run('backlinks', writeHome(html))).toEqual(listed(3, ['Rules', RULES_ID, 1]));
  });
});

describe('the number', () => {
  it('has several links from one page once, in whatever form', () => {
    const forms = [
      TO_RULES,
      TO_RULES,
      link(`Rules%20${RULES_ID}.HTML?a#b`),
      link(`https://www.notion.so/Rules-${RULES_ID}`),
      link(`https://app.notion.com/p/${RULES_ID_WITH_DASHES}`),
      subpage(BLOCK_ID, TO_RULES),
    ];

    expect(run('backlinks', writeHome(forms.join('')))).toEqual(listed(3, ['Rules', RULES_ID, 1]));
  });

  it.each(SHAPES)('is that of the other pages that link to a page, for %s', (_case, write) => {
    const path = write({
      [HOME]: `<title>Home</title>${TO_RULES}${TO_PLAN}`,
      [PLAN]: `<title>Plan</title>${TO_RULES}`,
      [CALL]: `<title>Call</title>${TO_RULES}${TO_PLAN}${TO_HOME}`,
      [RULES]: `<title>Rules</title>${TO_PLAN}`,
    });
    const pages: Listed[] = [
      ['Plan', PLAN_ID, 3],
      ['Rules', RULES_ID, 3],
      ['Home', HOME_ID, 1],
    ];

    expect(run('backlinks', path)).toEqual(listed(1, ...pages));
    expect(run('backlinks', path, '--json')).toEqual(printed(1, ...pages));
  });

  it.each([
    ['the page itself', TO_HOME],
    ['the page itself in Notion', link(`https://www.notion.so/Home-${HOME_ID}`)],
    ['a database', link(`Tasks%20${TASKS_ID}.html`)],
    ['a database in Notion', link(`https://www.notion.so/${TASKS_ID}`)],
    ['a page that is not in the export', link(`Missing%20${MISSING_ID}.html`)],
    ['a page in Notion that is not in the export', link(`https://www.notion.so/${MISSING_ID}`)],
  ])('does not have a link to %s', (_case, html) => {
    const files = { [PLAN]: '<title>Plan</title>', [`Tasks ${TASKS_ID}.csv`]: 'Name\n' };
    const database = { ...files, [`Tasks ${TASKS_ID}.html`]: '<title>Tasks</title>' };
    const alone = writeFolder({ ...database, [HOME]: html });
    const seen = writeFolder({ ...database, [HOME]: html + TO_PLAN });

    expect(run('backlinks', alone)).toEqual(listed(2));
    expect(run('backlinks', seen)).toEqual(listed(1, ['Plan', PLAN_ID, 1]));
  });

  it.each(SHAPES)('has only links from pages that pages prints, for %s', (_case, write) => {
    const path = write({
      [HOME]: '<title>Home</title>',
      [PLAN]: `<title>Plan</title>${TO_HOME}`,
      'index.html': TO_HOME + TO_PLAN,
      [`Tasks ${TASKS_ID}.csv`]: `Name\n${TO_PLAN}\n`,
      [`Tasks ${TASKS_ID}.html`]: TO_HOME + TO_PLAN,
      [`${RULES_ID}.html`]: TO_HOME + TO_PLAN,
      [`__MACOSX/${CALL}`]: TO_HOME + TO_PLAN,
    });

    expect(run('backlinks', path)).toEqual(listed(1, ['Home', HOME_ID, 1]));
  });
});

describe('the pages', () => {
  it.each(SHAPES)('have the order, titles and ids that pages prints, for %s', (_case, write) => {
    const noTitleId = 'E'.repeat(32);
    const html = TO_HOME + TO_CALL + link(`No%20%20title%20${noTitleId}.HTML`);
    const path = write({
      [`${EXPORT_FOLDER}/${HOME}`]: `<title>The &amp; home</title>${html}`,
      [`${EXPORT_FOLDER}/b/${CALL}`]: `<title>Second</title>${html}`,
      [`${EXPORT_FOLDER}/a/${CALL}`]: `<title>First</title>${html}`,
      [`${EXPORT_FOLDER}/a/No  title ${noTitleId}.HTML`]: html,
      [`${EXPORT_FOLDER}/Tasks ${TASKS_ID}.html`]: `<title>Tasks</title>${html}`,
      [`${EXPORT_FOLDER}/Tasks ${TASKS_ID}_all.csv`]: 'Name\n',
      [`${EXPORT_FOLDER}/index.html`]: html,
      [`__MACOSX/${HOME}`]: html,
    });
    const [pages = ''] = run('pages', path).stdout.split('\n\n');
    const lines = pages
      .split('\n')
      .filter((line) => !line.startsWith('Page: Second '))
      .map((line) => line.replace(/^Page: (.*?)(?: \(in: .*\))?$/, 'Linked: $1 (pages: 2)'));
    const result = run('backlinks', path);

    expect(result.stdout.split('\n\n')[0]?.split('\n')).toEqual(lines);
    expect(result).toEqual(
      listed(
        0,
        ['The & home', HOME_ID, 2],
        ['First', CALL_ID, 2],
        ['No  title', noTitleId.toLowerCase(), 2],
      ),
    );
  });

  it.each(SHAPES)('have one line for a page in two folders, for %s', (_case, write) => {
    const path = write({
      [HOME]: `<title>Home</title>${TO_CALL}`,
      [PLAN]: '<title>Plan</title>',
      [RULES]: '<title>Rules</title>',
      [`a/${CALL}`]: `<title>First</title>${TO_HOME}${TO_PLAN}${TO_CALL}`,
      [`b/${CALL}`]: `<title>Second</title>${TO_HOME}${TO_RULES}${TO_CALL}`,
    });
    const pages: Listed[] = [
      ['Home', HOME_ID, 1],
      ['Plan', PLAN_ID, 1],
      ['Rules', RULES_ID, 1],
      ['First', CALL_ID, 1],
    ];

    expect(run('backlinks', path)).toEqual(listed(0, ...pages));
    expect(run('backlinks', path, '--json')).toEqual(printed(0, ...pages));
  });

  it('count once as not linked if they are in two folders', () => {
    const folder = writeFolder({ [HOME]: '', [`a/${CALL}`]: TO_CALL, [`b/${CALL}`]: TO_CALL });

    expect(run('backlinks', folder)).toEqual(listed(2));
  });

  it('do not include the page of a database, which is not read', () => {
    const path = writeZip([
      { name: HOME, content: `<title>Home</title>${TO_PLAN}` },
      { name: PLAN, content: '<title>Plan</title>' },
      { name: `Tasks ${TASKS_ID}.csv`, content: 'Name\n', checksum: 1 },
      { name: `Tasks ${TASKS_ID}.html`, content: TO_HOME, checksum: 1 },
    ]);

    expect(run('backlinks', path)).toEqual(listed(1, ['Plan', PLAN_ID, 1]));
  });
});

describe('the order', () => {
  it.each(SHAPES)('is by number, then as in pages, for %s', (_case, write) => {
    const id = (digit: string) => digit.repeat(32);
    const to = (...digits: string[]) =>
      digits.map((digit) => link(`${digit}%20${id(digit)}.html`)).join('');
    const path = write({
      [`e ${id('1')}.html`]: `<title>One</title>${to('2', '3', '4', '5')}`,
      [`d ${id('2')}.html`]: `<title>Two</title>${to('3', '4', '5')}`,
      [`c ${id('3')}.html`]: `<title>Three</title>${to('5')}`,
      [`b ${id('4')}.html`]: '<title>Four</title>',
      [`a ${id('5')}.html`]: `<title>Five</title>${to('2')}`,
    });
    const pages: Listed[] = [
      ['Five', id('5'), 3],
      ['Four', id('4'), 2],
      ['Three', id('3'), 2],
      ['Two', id('2'), 2],
    ];

    expect(run('backlinks', path)).toEqual(listed(1, ...pages));
    expect(run('backlinks', path, '--json')).toEqual(printed(1, ...pages));
  });
});

describe('content', () => {
  it.each(SHAPES)('other than titles and ids is not printed, for %s', (_case, write) => {
    const secrets = 'id="SECRET" class="SECRET" title="SECRET" style="SECRET" data-id="SECRET"';
    const secretLink = (address: string) => `<a ${secrets} href="${address}">SECRET</a>`;
    const path = write({
      [`SECRET/SECRET ${HOME_ID}.html`]:
        '<title>Home</title><body class="SECRET"><h1>SECRET</h1><p>SECRET</p>' +
        secretLink(`SECRET/SECRET%20${RULES_ID}.html?SECRET=SECRET#SECRET`) +
        secretLink(`https://www.notion.so/SECRET/SECRET-${PLAN_ID}?SECRET=SECRET#SECRET`) +
        secretLink(`SECRET%20${MISSING_ID}.html?SECRET#SECRET`) +
        secretLink('https://SECRET.example/SECRET?SECRET#SECRET') +
        `<figure id="SECRET" class="link-to-page SECRET">${secretLink(`SECRET%20${CALL_ID}.html`)}` +
        '</figure><table class="properties SECRET"><tr><td>SECRET</td></tr></table></body>',
      [`SECRET/SECRET/SECRET ${RULES_ID}.html`]: '<title>Rules</title><p>SECRET</p>',
      [`SECRET/SECRET ${PLAN_ID}.html`]: '<title>Plan</title><p>SECRET</p>',
      [`SECRET/SECRET ${CALL_ID}.html`]: '<title>Call</title><p>SECRET</p>',
      'SECRET/SECRET.png': 'SECRET',
    });
    const pages: Listed[] = [
      ['Call', CALL_ID, 1],
      ['Plan', PLAN_ID, 1],
      ['Rules', RULES_ID, 1],
    ];

    expect(run('backlinks', path)).toEqual(listed(1, ...pages));
    expect(run('backlinks', path, '--json')).toEqual(printed(1, ...pages));
  });
});

describe('control characters', () => {
  it('are escaped in titles and file names', () => {
    const folder = writeFolder({
      [CALL]: `<title>c\u001b[31m\nd&#27;&#x9b;</title>${TO_HOME}`,
      [`e\u0007 ${HOME_ID}.html`]: TO_CALL,
    });

    expect(run('backlinks', folder)).toEqual(
      listed(0, ['c\\u001b[31m\\u000ad\\u001b\\u009b', CALL_ID, 1], ['e\\u0007', HOME_ID, 1]),
    );

    const expected = printed(
      0,
      ['c\u001b[31m\nd\u001b\u009b', CALL_ID, 1],
      ['e\u0007', HOME_ID, 1],
    );
    expect(run('backlinks', folder, '--json')).toEqual({
      ...expected,
      stdout: expected.stdout.replace('\u009b', '\\u009b'),
    });
  });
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
        chmodSync(join(folder, 'Home', PLAN), 0);
        return [folder];
      },
      /^Cannot read Home\/Plan .+\.html: EACCES\n$/,
    ],
    [
      'a page in a ZIP with a wrong CRC-32',
      () => [writeZip([...entriesOf({ [HOME]: '' }), { name: CALL, content: 'x', checksum: 1 }])],
      /incomplete or damaged \(Call .+\.html\), download it again\n$/,
    ],
  ])('are the same as those of pages for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('backlinks', ...args);

    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(result).toEqual(run('pages', ...args));
    expect(run('backlinks', ...args, '--json')).toEqual(run('pages', ...args, '--json'));
    expect(run('backlinks', '--json', ...args)).toEqual(result);
  });
});

describe('a large page', () => {
  const notionLink = `<a href="https://www.notion.so/Rules-${RULES_ID_WITH_DASHES}?pvs=4">`;

  it.each([
    ['100,000 links', TO_RULES],
    ['100,000 links that never close', `<a href="Rules%20${RULES_ID}.html">`],
    ['100,000 links to Notion', `${notionLink}Rules</a>`],
    ['100,000 links to Notion that never close', notionLink],
    [
      '100,000 links in figures that never close',
      `<figure class="link-to-page" id="${BLOCK_ID}">${TO_RULES}`,
    ],
  ])(
    'with %s stays within the CPU time limit',
    (_case, html) => {
      const folder = writeHome(html.repeat(100_000));
      const { result, cpuMs } = measureCpu(() => run('backlinks', folder));

      expect(cpuMs).toBeLessThan(CPU_LIMIT_MS);
      expect(result).toEqual(listed(3, ['Rules', RULES_ID, 1]));
    },
    60_000,
  );

  it('with an address of 5,000,000 digits stays within the CPU time limit', () => {
    const folder = writeHome(link(`${'0'.repeat(5_000_000)}g.html`) + TO_RULES);
    const { result, cpuMs } = measureCpu(() => run('backlinks', folder));

    expect(cpuMs).toBeLessThan(CPU_LIMIT_MS);
    expect(result).toEqual(listed(3, ['Rules', RULES_ID, 1]));
  }, 60_000);
});

describe('usage', () => {
  it('lists both forms after blocks and says that backlinks works', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import blocks <export.zip>\n  notnote-import backlinks <folder>\n  notnote-import backlinks <export.zip>\n',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors or equations to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors and equations work so far. ',
    );
  });
});
