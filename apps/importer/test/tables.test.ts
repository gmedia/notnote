import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { NotNoteError } from '@notnote/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import * as rootModule from '../src/index';
import * as tablesModule from '../src/tables';
import { findTables, listTables, type ExportedTablePage, type TableCell } from '../src/tables';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const TOOLS_ID = '11112222333344445555666677778888';
const EMPTY_ID = '22223333444455556666777788889999';
const OTHER_ID = '99998888777766665555444433332222';
const CSV_ID = 'aaaabbbbccccddddeeeeffff00001111';
const HOME = `Home ${HOME_ID}.html`;
const TOOLS = `Sub/Tools ${TOOLS_ID}.html`;
const EMPTY = `Empty ${EMPTY_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const EXPORT_FOLDER = 'Export-01234567-89ab-cdef-0123-456789abcdef';

function C(text: string, header = false, colSpan = 1, rowSpan = 1): TableCell {
  return { text, header, colSpan, rowSpan };
}

function cleanupsPush(cleanup: () => void): void {
  cleanups.push(cleanup);
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-tables-'));
  cleanupsPush(() => rmSync(parent, { recursive: true, force: true }));
  return join(parent, name);
}

function writeFolder(files: Files): string {
  const folder = newPath('export');
  mkdirSync(folder, { recursive: true });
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

function expectNotNoteError(runFn: () => unknown, code: string): void {
  try {
    runFn();
  } catch (error) {
    expect(error).toBeInstanceOf(NotNoteError);
    if (error instanceof NotNoteError) {
      expect(error.code).toBe(code);
    }
    return;
  }
  throw new Error(`Expected NotNoteError with code ${code}`);
}

function inBody(html: string): string {
  return `<div class="page-body">${html}</div>`;
}

function oneTableText(inner: string): string | undefined {
  return findTables(inBody(`<table><tr><td>${inner}</td></tr></table>`))[0]?.rows[0]?.[0]?.text;
}

const WORKED_FILES: Files = {
  [HOME]:
    '<title>Home</title><table class="properties"><tr><th>Prop</th><td>DECOY_PROP</td></tr></table>' +
    inBody(
      '<table id="t&#45;1" class="simple-table"><thead><tr><th>Name</th><th>Info</th></tr></thead>' +
        '<tbody><tr><td>A &amp; B<br>C</td><td>2</td></tr><tr><td>x</td><td colspan="2">wide</td></tr></tbody></table>',
    ),
  [TOOLS]: `<title>Tools</title>${inBody('<table><tr><th>Only</th></tr></table>')}`,
  [EMPTY]: `<title>Empty</title>${inBody('<p>no tables</p>')}`,
};

const WORKED_PAGES: ExportedTablePage[] = [
  {
    title: 'Home',
    id: HOME_ID,
    folder: '',
    tables: [
      {
        id: 't-1',
        rows: [
          [C('Name', true), C('Info', true)],
          [C('A & B\nC'), C('2')],
          [C('x'), C('wide', false, 2)],
        ],
      },
    ],
  },
  {
    title: 'Tools',
    id: TOOLS_ID,
    folder: 'Sub',
    tables: [{ id: null, rows: [[C('Only', true)]] }],
  },
];

const WORKED_STDOUT =
  'Page: Home -> https://app.notion.com/p/0123456789abcdef0123456789abcdef\n' +
  '  Table (3 rows)\n' +
  '    Row: Name | Info\n' +
  '    Row: A & B\\u000aC | 2\n' +
  '    Row: x | wide\n' +
  'Page: Tools -> https://app.notion.com/p/11112222333344445555666677778888 (in: Sub)\n' +
  '  Table (1 rows)\n' +
  '    Row: Only\n' +
  '\n' +
  'Tables:       2\n' +
  'Pages:        2 of 3\n';

describe('module and export contracts', () => {
  it('exports only findTables and listTables at module root and keeps index exports pinned', () => {
    expect(Object.keys(tablesModule)).toEqual(['findTables', 'listTables']);
    expect(findTables.length).toBe(1);
    expect(listTables.length).toBe(1);
    expect(Object.keys(rootModule)).toEqual(['runCli', 'usage']);
  });

  it('returns fresh plain objects with exact key order at every level', () => {
    const folder = writeFolder(WORKED_FILES);
    const first = findTables(inBody('<table><tr><td>x</td></tr></table>'));
    const second = findTables(inBody('<table><tr><td>x</td></tr></table>'));
    expect(first).not.toBe(second);
    expect(first[0]).not.toBe(second[0]);
    expect(Object.keys(first[0] ?? {})).toEqual(['id', 'rows']);
    expect(Object.getPrototypeOf(first[0])).toBe(Object.prototype);
    expect(first).toEqual(second);

    const result = listTables(folder);
    expect(Object.keys(result)).toEqual(['pages', 'pagesRead']);
    expect(Object.keys(result.pages[0] ?? {})).toEqual(['title', 'id', 'folder', 'tables']);
    for (const page of result.pages) {
      expect(Object.getPrototypeOf(page)).toBe(Object.prototype);
      for (const table of page.tables) {
        expect(Object.keys(table)).toEqual(['id', 'rows']);
        for (const row of table.rows) {
          for (const cell of row) {
            expect(Object.keys(cell)).toEqual(['text', 'header', 'colSpan', 'rowSpan']);
            expect(Object.getPrototypeOf(cell)).toBe(Object.prototype);
          }
        }
      }
    }
  });
});

describe('findTables selection and binding', () => {
  it('does not require simple-table or UUID id and ignores non-table simple-table divs', () => {
    const html = inBody(
      '<table id="my table"><tr><td>a</td></tr></table>' +
        '<div class="simple-table"><tr><td>div</td></tr></div>',
    );
    expect(findTables(html)).toEqual([{ id: 'my table', rows: [[C('a')]] }]);
  });

  it('requires a strict page-body class-token ancestor with exact case-sensitive tokens', () => {
    expect(findTables('<table class="page-body"><tr><td>a</td></tr></table>')).toEqual([]);
    expect(
      findTables('<section class="page-body"><table><tr><td>a</td></tr></table></section>'),
    ).toEqual([{ id: null, rows: [[C('a')]] }]);
    for (const cls of ['xpage-body', 'page-body-2', 'Page-Body']) {
      expect(findTables(`<div class="${cls}"><table><tr><td>a</td></tr></table></div>`)).toEqual(
        [],
      );
    }
    expect(
      findTables('<div CLASS="other\tpage-body\nx"><table><tr><td>a</td></tr></table></div>'),
    ).toEqual([{ id: null, rows: [[C('a')]] }]);
    expect(
      findTables('<div class="page&#45;body"><table><tr><td>a</td></tr></table></div>'),
    ).toEqual([{ id: null, rows: [[C('a')]] }]);
  });

  it('excludes properties and collection-content tables on self or ancestor but not cell wrappers', () => {
    const html =
      '<div class="page-body">' +
      '<table class="properties"><tr><td>self-prop</td></tr></table>' +
      '<table class="collection-content"><tr><td>self-cc</td></tr></table>' +
      '<div class="properties"><table><tr><td>under-prop</td></tr></table></div>' +
      '<div class="collection-content"><table><tr><td>under-cc</td></tr></table></div>' +
      '<table class="simple-table"><tr><td><div class="properties">kept</div></td></tr></table>' +
      '</div>' +
      '<table><tr><td>outside</td></tr></table>';
    expect(findTables(html)).toEqual([{ id: null, rows: [[C('kept')]] }]);
  });

  it('binds rows and cells across wrappers and ignores orphan tr/td and outside text', () => {
    const html = inBody(
      '<tr><td>orphan-row</td></tr><td>orphan-cell</td>' +
        '<table>table-text<tbody>body-text' +
        '<div style="display:contents"><thead><div><tr>row-text<td>a</td></tr></div></thead></div>' +
        '<tbody><div><tr><th scope="row">r</th></tr></div></tbody>' +
        '<tfoot><tr><td>b</td></tr></tfoot>' +
        '</tbody></table>',
    );
    expect(findTables(html)).toEqual([
      {
        id: null,
        rows: [[C('a')], [C('r', true)], [C('b')]],
      },
    ]);
  });

  it('marks header iff tag th in thead or tbody and preserves cell-less rows', () => {
    const html = inBody(
      '<table><thead><tr><th>h1</th><td>d1</td></tr></thead>' +
        '<tbody><tr><th>h2</th><td>d2</td></tr><tr></tr></tbody></table>',
    );
    expect(findTables(html)).toEqual([
      {
        id: null,
        rows: [[C('h1', true), C('d1', false)], [C('h2', true), C('d2', false)], []],
      },
    ]);
  });

  it('emits nested qualifying tables in document order with zero leakage and resets non-qualifying tables', () => {
    const html = inBody(
      '<table id="outer"><tr><td>before' +
        '<table id="inner"><tr><td>inner-cell</td></tr></table>' +
        'after<table class="properties"><tr><td>prop-cell</td></tr><tr><td>prop-tr-direct</td></tr></table>' +
        '</td></tr></table>',
    );
    expect(findTables(html)).toEqual([
      {
        id: 'outer',
        rows: [[C('beforeafter')]],
      },
      { id: 'inner', rows: [[C('inner-cell')]] },
    ]);
  });

  it('decodes non-empty table id once without trimming and falls back to null', () => {
    const html = inBody(
      '<table id="t&#45;1"><tr><td>a</td></tr></table>' +
        '<table id=""><tr><td>b</td></tr></table>' +
        '<table id=" "><tr><td>c</td></tr></table>' +
        '<table id="first" id="second"><tr><td>d</td></tr></table>',
    );
    expect(findTables(html)).toEqual([
      { id: 't-1', rows: [[C('a')]] },
      { id: null, rows: [[C('b')]] },
      { id: ' ', rows: [[C('c')]] },
      { id: 'first', rows: [[C('d')]] },
    ]);
  });
});

describe('findTables cell text and entities', () => {
  it('handles br, CRLF, block tags, inline tags, and ASCII-only trimming with NBSP kept', () => {
    expect(oneTableText('<br>x<br>')).toBe('x');
    expect(oneTableText('a<br><br>b')).toBe('a\n\nb');
    expect(oneTableText('a<br/>b')).toBe('a\nb');
    expect(oneTableText('a\r\nb\rc')).toBe('a\nb\nc');
    expect(oneTableText('<p>one</p><p>two</p>')).toBe('onetwo');
    expect(oneTableText('<b>a</b><i>b</i>')).toBe('ab');
    expect(oneTableText(' \t\n&#32;&nbsp;x&#160;\t ')).toBe('\u00a0x\u00a0');
    expect(oneTableText('&#13;a&#13;')).toBe('a');
    expect(oneTableText('a&#13;b&#10;c')).toBe('a\rb\nc');
  });

  it('decodes named and numeric entities once with exact invalid-codepoint replacement', () => {
    expect(oneTableText('&amp;&lt;&gt;&quot;&apos;&nbsp;')).toBe('&<>"\'\u00a0');
    expect(oneTableText('&#65;&#x41;&#X41;')).toBe('AAA');
    expect(oneTableText('&#0;&#xD800;&#55296;&#x110000;')).toBe('\uFFFD\uFFFD\uFFFD\uFFFD');
    expect(oneTableText(`&#${'9'.repeat(400)};`)).toBe('\uFFFD');
    expect(oneTableText('&#128;')).toBe('\u0080');
    expect(oneTableText('&amp;lt;')).toBe('&lt;');
    expect(oneTableText('&lt;table&gt;')).toBe('<table>');
    expect(oneTableText('&amp;#60;')).toBe('&#60;');
    for (const bad of ['&amp', '&AMP;', '&#', '&#xZZ;', '&#-1;', '&#1.5;']) {
      expect(oneTableText(bad)).toBe(bad);
    }
    expect(oneTableText('&am<i></i>p;')).toBe('&amp;');
    expect(oneTableText('&am<!--x-->p;')).toBe('&amp;');
    expect(oneTableText('a<span>if</span>&am<i></i>p;<br>tail')).toBe('aif&amp;\ntail');
  });

  it('skips comments, declarations, raw-text tags, and link attributes', () => {
    expect(oneTableText('a<!-- hidden > <table><tr><td>x -->b')).toBe('ab');
    expect(oneTableText('a<!-- --!>b')).toBe('ab');
    expect(oneTableText('a<!-- unclosed <br> tail')).toBe('a');
    expect(oneTableText('a<!DOCTYPE html><!foo><?xml version="1.0"?>b')).toBe('ab');
    expect(
      oneTableText(
        'a<script>if (x < y) { "<br></td><table>" }</script>b<style>.a>{}</style>c' +
          '<title>t</title><textarea>ta</textarea>d',
      ),
    ).toBe('abcd');
    expect(oneTableText('before<script>unclosed <td>tail')).toBe('before');
    expect(oneTableText('<a href="SECRET" title="SECRET">link</a><img alt="SECRET">')).toBe('link');
  });

  it.each(['script', 'style', 'title', 'textarea'])(
    'skips self-closing %s raw text through its matching closing tag',
    (tag) => {
      expect(
        oneTableText(`a<${tag}/>SECRET<br></td><table><tr><td>hidden</td></tr></table></${tag}>b`),
      ).toBe('ab');
      expect(oneTableText(`before<${tag} />unclosed <br> SECRET`)).toBe('before');
      expect(oneTableText(`<${tag.toUpperCase()}/>SECRET</${tag.toUpperCase()} >after`)).toBe(
        'after',
      );
    },
  );

  it('skips nested katex-html subtrees and keeps annotation text once', () => {
    const html =
      '<td>a<span class="katex"><span class="katex-mathml"><math><semantics><annotation>x+1</annotation>' +
      '</semantics></math></span>' +
      '<span class="katex-html"><table><tr><td>math-table</td></tr></table><span class="base"><span>b</span><br><span/><span>c</span></span></span>' +
      '</span>d</td>';
    expect(findTables(inBody(`<table><tr>${html}</tr></table>`))).toEqual([
      { id: null, rows: [[C('ax+1d')]] },
    ]);
  });
});

describe('findTables spans, self-closing, unwinding, and EOF', () => {
  it.each([
    ['2', 2],
    [' 3\n', 3],
    ['002', 2],
    ['0', 1],
    ['000', 1],
    ['-2', 1],
    ['+2', 1],
    ['1.5', 1],
    ['1e3', 1],
    ['0x10', 1],
    ['2a', 1],
    ['2 3', 1],
    ['  ', 1],
    ['\u00a02', 1],
    ['9007199254740991', 9007199254740991],
    ['9007199254740992', 1],
    ['&#50;', 2],
  ])('maps colspan %j to %i', (value, expected) => {
    const cell = findTables(inBody(`<table><tr><th colspan="${value}">h</th></tr></table>`))[0]
      ?.rows[0]?.[0];
    expect(cell?.colSpan).toBe(expected);
    expect(cell?.header).toBe(true);
  });

  it('reads first case-insensitive colspan/rowspan attribute and defaults valueless to 1', () => {
    const row = findTables(
      inBody(
        '<table><tr>' +
          '<td COLSPAN="3" ROWSPAN="4">a</td>' +
          '<td colspan="bad" colspan="3">b</td>' +
          '<td colspan="3" colspan="4">c</td>' +
          '<td colspan> d </td>' +
          '<td rowspan="0">e</td>' +
          '</tr></table>',
      ),
    )[0]?.rows[0];
    expect(row).toEqual([C('a', false, 3, 4), C('b'), C('c', false, 3), C('d'), C('e')]);
  });

  it('ignores self-closing table/row/cell and other self-closing or void tags for stack push', () => {
    expect(findTables(inBody('<table/>'))).toEqual([]);
    expect(findTables(inBody('<table><tr><td/>x</td></tr></table>'))).toEqual([
      { id: null, rows: [[]] },
    ]);
    expect(findTables(inBody('<table><tr><td>a<table/><tr/><th/>b</td></tr></table>'))).toEqual([
      { id: null, rows: [[C('ab')]] },
    ]);
    expect(oneTableText('a<span/>b<div/>c<img>d<hr>e')).toBe('abcde');
  });

  it('unwinds end tags by exact name including wrapper unwinds and unmatched end tags', () => {
    expect(findTables(inBody('<table><tr><th>a</td>b</th><td>c</th>d</td></tr></table>'))).toEqual([
      { id: null, rows: [[C('ab', true), C('cd')]] },
    ]);
    expect(
      findTables('<div class="page-body"><div><table><tr><td>x</div>y</table></div>').length,
    ).toBe(1);
    expect(findTables('<div class="page-body"><div><table><tr><td>x</div>y</table></div>')).toEqual(
      [{ id: null, rows: [[C('x')]] }],
    );
    expect(
      findTables(inBody('</td></span></tr></table><table><tr><td>ok</td></tr></table>')),
    ).toEqual([{ id: null, rows: [[C('ok')]] }]);
  });

  it('does not implicitly auto-close on sibling start tags and flushes EOF and empty tables', () => {
    expect(findTables(inBody('<table><tr><td>a<td>b</td>c</tr></table>'))).toEqual([
      { id: null, rows: [[C('ac'), C('b')]] },
    ]);
    expect(findTables('<div class="page-body"><table id="x"><tr><td>a')).toEqual([
      { id: 'x', rows: [[C('a')]] },
    ]);
    expect(findTables(inBody('<table id="e"></table>'))).toEqual([{ id: 'e', rows: [] }]);
  });

  it('handles literal < in text, quoted > in attributes, and malformed unclosed tags without hanging', () => {
    expect(oneTableText('1 < 2 & <3>')).toBe('1 < 2 & <3>');
    expect(oneTableText('<span title="a>b">ok</span>')).toBe('ok');
    expect(oneTableText('clean<td title="unclosed')).toBe('clean');
    expect(oneTableText('clean<span')).toBe('clean');
  });

  it('discards unfinished tags and unclosed quoted attributes at true EOF and keeps prior text', () => {
    expect(findTables('<div class="page-body"><table><tr><td>clean<td title="unclosed')).toEqual([
      { id: null, rows: [[C('clean')]] },
    ]);
    expect(
      findTables('<div class="page-body"><table><tr><td>clean<td title="unclosed <b>tail</b>'),
    ).toEqual([{ id: null, rows: [[C('clean')]] }]);
    expect(findTables('<div class="page-body"><table><tr><td>before<td data-x=\'oops')).toEqual([
      { id: null, rows: [[C('before')]] },
    ]);
    expect(findTables('<div class="page-body"><table><tr><td>before<span')).toEqual([
      { id: null, rows: [[C('before')]] },
    ]);
  });
});

describe('listTables and CLI output', () => {
  function shapes(files: Files): [string, string][] {
    const folder = writeFolder(files);
    const zip = writeZip(entriesOf(files));
    const partZip = writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]);
    return [
      ['folder', folder],
      ['zip', zip],
      ['part zip', partZip],
    ];
  }

  it('returns exact worked example and exact text and --json stdout for folder, zip, and part zip', () => {
    for (const [, path] of shapes(WORKED_FILES)) {
      const result = listTables(path);
      expect(result).toEqual({ pages: WORKED_PAGES, pagesRead: 3 });
      expect(Object.keys(result)).toEqual(['pages', 'pagesRead']);

      expect(run('tables', path)).toEqual({
        exitCode: 0,
        stdout: WORKED_STDOUT,
        stderr: '',
      });
      const jsonResult = run('tables', path, '--json');
      expect(jsonResult).toEqual({
        exitCode: 0,
        stdout: `${JSON.stringify({ pages: WORKED_PAGES }, null, 2)}\n`,
        stderr: '',
      });
      const parsed = JSON.parse(jsonResult.stdout) as Record<string, unknown>;
      expect(Object.keys(parsed)).toEqual(['pages']);
    }
  });

  it('preserves findPages filename order and applies title fallback and Export folder stripping', () => {
    const folder = writeFolder({
      [`Zoo ${OTHER_ID}.html`]: `<title>Zoo Title</title>${inBody('<table><tr><td>z</td></tr></table>')}`,
      [`${EXPORT_FOLDER}/Nested/Ant ${HOME_ID}.html`]: `<div class="page-body"><table><tr><td>a</td></tr></table></div>`,
      [`${EXPORT_FOLDER}/Root ${TOOLS_ID}.html`]: `<title>   </title>${inBody('<table><tr><td>r</td></tr></table>')}`,
    });
    const result = listTables(folder);
    expect(result.pages.map((p) => [p.title, p.folder])).toEqual([
      ['Ant', 'Nested'],
      ['Root', ''],
      ['Zoo Title', ''],
    ]);
    expect(run('tables', folder).stdout).toContain(
      `Page: Ant -> https://app.notion.com/p/${HOME_ID} (in: Nested)\n`,
    );
    expect(run('tables', folder).stdout).toContain(
      `Page: Root -> https://app.notion.com/p/${TOOLS_ID}\n`,
    );
  });

  it('excludes database HTML mirrors, sitemap, markdown, and __MACOSX decoys from pages and pagesRead', () => {
    const table = inBody('<table><tr><td>cell</td></tr></table>');
    const folder = writeFolder({
      [`Tasks ${CSV_ID}.csv`]: 'Name\n',
      [`Tasks ${CSV_ID}.html`]: `<title>Tasks</title>${table}`,
      'index.html': table,
      [`Home ${HOME_ID}.md`]: '# md',
      'NotAPage.html': table,
      [`.DS_Store`]: 'x',
      [`__MACOSX/${HOME}`]: table,
      [`Real ${HOME_ID}.html`]: `<title>Real</title>${table}`,
    });
    const result = listTables(folder);
    expect(result.pagesRead).toBe(1);
    expect(result.pages.map((p) => p.title)).toEqual(['Real']);
  });

  it('lists opened empty tables with 0 rows and exits 0 with exact totals when zero qualifying tables exist', () => {
    const emptyTableFolder = writeFolder({
      [HOME]: `<title>Home</title>${inBody('<table></table>')}`,
    });
    expect(run('tables', emptyTableFolder)).toEqual({
      exitCode: 0,
      stdout:
        `Page: Home -> https://app.notion.com/p/${HOME_ID}\n` +
        '  Table (0 rows)\n\nTables:       1\nPages:        1 of 1\n',
      stderr: '',
    });

    const zeroFolder = writeFolder({
      [HOME]: `<title>Home</title>${inBody('<table class="properties"><tr><td>x</td></tr></table>')}`,
    });
    expect(listTables(zeroFolder)).toEqual({ pages: [], pagesRead: 1 });
    expect(run('tables', zeroFolder)).toEqual({
      exitCode: 0,
      stdout: 'Tables:       0\nPages:        0 of 1\n',
      stderr: '',
    });
    expect(run('tables', zeroFolder, '--json')).toEqual({
      exitCode: 0,
      stdout: '{\n  "pages": []\n}\n',
      stderr: '',
    });
  });

  it('accepts --json anywhere after command and repeatable, rejects it before command', () => {
    const folder = writeFolder(WORKED_FILES);
    const expected = run('tables', folder, '--json');
    expect(run('tables', '--json', folder)).toEqual(expected);
    expect(run('tables', folder, '--json', '--json')).toEqual(expected);
    expect(run('tables', '--json', '--json', folder)).toEqual(expected);

    const before = run('--json', 'tables', folder);
    expect(before.exitCode).toBe(1);
    expect(before.stdout).toBe('');
    expect(before.stderr).toBe(`Unknown command: --json\n\n${usage()}\n`);
  });

  it('escapes control characters in text and JSON and round-trips via JSON.parse', () => {
    const folder = writeFolder({
      [HOME]: `${inBody(`<table><tr><td>a<br>b\u0000\u001b\u007f\u0085</td></tr></table>`)}`,
    });
    const text = run('tables', folder);
    expect(text.exitCode).toBe(0);
    expect(text.stderr).toBe('');
    expect(text.stdout).toContain('    Row: a\\u000ab\\u0000\\u001b\\u007f\\u0085\n');
    expect(text.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);

    const json = run('tables', folder, '--json');
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe('');
    expect(json.stdout).toContain('\\u007f');
    expect(json.stdout).toContain('\\u0085');
    expect(json.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect(JSON.parse(json.stdout)).toEqual({
      pages: [
        {
          title: 'Home',
          id: HOME_ID,
          folder: '',
          tables: [
            {
              id: null,
              rows: [[C('a\nb\u0000\u001b\u007f\u0085')]],
            },
          ],
        },
      ],
    });
  });

  it('keeps SECRET out of successful output when placed only in excluded or skipped positions', () => {
    const folder = writeFolder({
      [HOME]:
        '<title>Home</title><table><tr><td>SECRET-outside</td></tr></table>' +
        inBody(
          '<table class="properties"><tr><td>SECRET-prop</td></tr></table>' +
            '<table class="collection-content"><tr><td>SECRET-cc</td></tr></table>' +
            '<table><tr><td>' +
            'VISIBLE<!-- SECRET-comment --><script>SECRET-script</script><style>SECRET-style</style>' +
            '<title>SECRET-title</title><textarea>SECRET-textarea</textarea>' +
            '<span class="katex-html">SECRET-katex</span>' +
            '<a href="SECRET-href" alt="SECRET-alt" title="SECRET-title-attr" data-x="SECRET-data">link</a>' +
            '<span class="katex-mathml"><annotation>eq</annotation></span>' +
            '</td></tr></table>',
        ),
    });
    for (const args of [
      ['tables', folder],
      ['tables', folder, '--json'],
    ]) {
      const result = run(...args);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).not.toContain('SECRET');
      expect(result.stdout).toContain('VISIBLE');
    }
  });
});

describe('CLI errors and usage', () => {
  it('prints usage with exact status and empty stdout on wrong argument count', () => {
    const folder = writeFolder(WORKED_FILES);
    const wrong = [
      ['tables'],
      ['tables', ''],
      ['tables', folder, 'extra'],
      ['tables', folder, '--jsn'],
      ['tables', '', '--json'],
      ['tables', '--json'],
    ];
    for (const argv of wrong) {
      expect(run(...argv)).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `${usage()}\n`,
      });
    }
    expect(run('tables', '--jsn')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'Cannot inspect --jsn: it does not exist\n',
    });
  });

  it('has the exact tables usage lines and updated JSON/working command sentences', () => {
    const text = usage();
    expect(text).toContain(
      '  notnote-import broken-anchors <folder>\n' +
        '  notnote-import broken-anchors <export.zip>\n' +
        '  notnote-import tables <folder>\n' +
        '  notnote-import tables <export.zip>\n' +
        '  notnote-import plan   --source notion --workspace <id>',
    );
    expect(text).toContain('broken-anchors, tables or equations');
    expect(text).toContain('broken-anchors, tables and equations');
  });

  it('handles the full NotNoteError exit 1 and empty stdout matrix identically with --json', () => {
    const nonZip = newPath('file.txt');
    writeFileSync(nonZip, 'hello');
    const badZipPath = newPath('bad.zip');
    writeFileSync(badZipPath, buildZip(entriesOf(WORKED_FILES)).subarray(0, -1));

    const cases: [() => string, RegExp][] = [
      [() => `${writeFolder({})}/no\npe`, /^Cannot inspect .+\\u000ape: it does not exist\n$/],
      [() => nonZip, /it is not a folder\n$/],
      [() => writeFolder({}), /no file is named "<title> <id>\.html"\n$/],
      [
        () => writeFolder({ [`Home ${HOME_ID}.md`]: '# markdown' }),
        /Markdown export, export it from Notion as HTML\n$/,
      ],
      [
        () => writeFolder({ [PART]: 'not-a-real-part' }),
        /unzip the Export-\.\.\.-Part-\.\.\.\.zip files first\n$/,
      ],
      [() => badZipPath, /incomplete or damaged/],
    ];

    for (const [makePath, pattern] of cases) {
      const path = makePath();
      const plain = run('tables', path);
      expect(plain.exitCode).toBe(1);
      expect(plain.stdout).toBe('');
      expect(plain.stderr).toMatch(pattern);
      expect(run('tables', '--json', path)).toEqual(plain);
      expect(run('tables', path, '--json')).toEqual(plain);
    }

    const mdFolder = writeFolder({ [`Home ${HOME_ID}.md`]: '' });
    expectNotNoteError(() => listTables(mdFolder), 'no_html_page');
    const emptyFolder = writeFolder({});
    expectNotNoteError(() => listTables(emptyFolder), 'no_html_page');
    const partFolder = writeFolder({ [PART]: '' });
    expectNotNoteError(() => listTables(partFolder), 'no_html_page');
    expectNotNoteError(() => listTables(nonZip), 'export_not_a_folder');
    expectNotNoteError(() => listTables(badZipPath), 'export_damaged');
  });
});
