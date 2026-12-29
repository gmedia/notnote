import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { CPU_LIMIT_MS, measureCpu } from './timing';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const CALL_ID = '0000111122223333444455556666777f';
const HOME = `Home ${HOME_ID}.html`;
const CALL = `Call ${CALL_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const EXPORT_FOLDER = 'Export-01234567-89ab-cdef-0123-456789abcdef';

const CALLOUT = '<aside class="callout"><p>Note</p></aside>';

const EXAMPLE: Files = {
  [HOME]:
    '<title>Home</title><figure class="x callout"><p>Old</p></figure>' +
    '<aside class="callout"><p>New</p></aside>' +
    '<pre class="code code-wrap"><code>pnpm test</code></pre>',
  [`Tasks ${TASKS_ID}.csv`]: 'Name\nCall\n',
  [`Tasks/${CALL}`]:
    '<title>Call</title><ul class="to-do-list"><li>Ring</li></ul>' +
    '<ul class="to-do-list"><li>Write</li></ul><aside class="callout"><p>Note</p></aside>',
};

const KINDS: [className: string, type: string][] = [
  ['bookmark', 'bookmark'],
  ['callout', 'callout'],
  ['code', 'code'],
  ['column-list', 'column_list'],
  ['equation', 'equation'],
  ['simple-table', 'table'],
  ['tab', 'tab'],
  ['table_of_contents', 'table_of_contents'],
  ['to-do-list', 'to_do'],
  ['toggle', 'toggle'],
];

type Listed = [type: string, title: string, id: string, count: number];

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-blocks-'));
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

function listed(...blocks: Listed[]) {
  const lines = blocks.map(
    ([type, title, id, count]) =>
      `Block: ${type} -> ${title} -> https://app.notion.com/p/${id} (blocks: ${count})\n`,
  );
  const total = blocks.reduce((sum, [, , , count]) => sum + count, 0);
  const kinds = new Set(blocks.map(([type]) => type)).size;
  return {
    exitCode: 0,
    stdout:
      (lines.length === 0 ? '' : `${lines.join('')}\n`) +
      `Blocks:       ${total} (text, lists and media not counted)\nKinds:        ${kinds}\n`,
    stderr: '',
  };
}

function printed(...blocks: Listed[]) {
  const value = { blocks: blocks.map(([type, title, id, count]) => ({ type, title, id, count })) };
  return { exitCode: 0, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };
}

const SHAPES: [string, (files: Files) => string][] = [
  ['a folder', writeFolder],
  ['a ZIP', (files) => writeZip(entriesOf(files))],
  [
    'a ZIP with a part',
    (files) => writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]),
  ],
];

describe('the list', () => {
  it.each(SHAPES)('has a line for each kind and page and two totals, for %s', (_case, write) => {
    expect(run('blocks', write(EXAMPLE))).toEqual({
      exitCode: 0,
      stdout:
        'Block: callout -> Home -> https://app.notion.com/p/0123456789abcdef0123456789abcdef (blocks: 2)\n' +
        'Block: callout -> Call -> https://app.notion.com/p/0000111122223333444455556666777f (blocks: 1)\n' +
        'Block: code -> Home -> https://app.notion.com/p/0123456789abcdef0123456789abcdef (blocks: 1)\n' +
        'Block: to_do -> Call -> https://app.notion.com/p/0000111122223333444455556666777f (blocks: 2)\n' +
        '\n' +
        'Blocks:       6 (text, lists and media not counted)\n' +
        'Kinds:        3\n',
      stderr: '',
    });
  });

  it.each(SHAPES)('is printed as JSON, for %s', (_case, write) => {
    const value = {
      blocks: [
        { type: 'callout', title: 'Home', id: HOME_ID, count: 2 },
        { type: 'callout', title: 'Call', id: CALL_ID, count: 1 },
        { type: 'code', title: 'Home', id: HOME_ID, count: 1 },
        { type: 'to_do', title: 'Call', id: CALL_ID, count: 2 },
      ],
    };

    expect(run('blocks', write(EXAMPLE), '--json')).toEqual({
      exitCode: 0,
      stdout: `${JSON.stringify(value, null, 2)}\n`,
      stderr: '',
    });
  });

  it.each(SHAPES)('has only two totals of 0 without blocks, for %s', (_case, write) => {
    const path = write({ [HOME]: '<title>Home</title><p>Text</p>', 'Home/plan.pdf': 'plan' });

    expect(run('blocks', path)).toEqual({
      exitCode: 0,
      stdout: 'Blocks:       0 (text, lists and media not counted)\nKinds:        0\n',
      stderr: '',
    });
    expect(run('blocks', path, '--json')).toEqual({
      exitCode: 0,
      stdout: '{\n  "blocks": []\n}\n',
      stderr: '',
    });
  });
});

describe('a block', () => {
  it.each<[string, string, [string, number][]]>([
    ...KINDS.map(([className, type]): [string, string, [string, number][]] => [
      `with the class ${className}`,
      `<div class="${className}">a</div>`,
      [[type, 1]],
    ]),
    ['that is a callout as <figure>', '<figure class="callout">a</figure>', [['callout', 1]]],
    ['that is a callout as <aside>', '<aside class="callout">a</aside>', [['callout', 1]]],
    [
      'that is a toggle as <ul>',
      '<ul class="toggle"><li><details open=""><summary>a</summary>b</details></li></ul>',
      [['toggle', 1]],
    ],
    [
      'that is a toggle as <details>',
      '<details class="toggle"><summary>a</summary>b</details>',
      [['toggle', 1]],
    ],
    [
      'in upper case tags, with a second class',
      '<ASIDE CLASS="x callout">a</ASIDE>',
      [['callout', 1]],
    ],
    ['without quotes', '<aside class=callout>a</aside>', [['callout', 1]]],
    ['with single quotes', "<aside class='callout x'>a</aside>", [['callout', 1]]],
    [
      'with other white space between the classes',
      '<aside class="\tx\n\fcallout\r">a</aside>',
      [['callout', 1]],
    ],
    ['with code before callout', '<div class="code callout">a</div>', [['code', 1]]],
    ['with callout before code', '<div class="x callout code">a</div>', [['callout', 1]]],
    ['with the same class twice', '<div class="callout callout">a</div>', [['callout', 1]]],
    ['with two class attributes', '<div class="code" class="callout">a</div>', [['code', 1]]],
    ['that never closes', '<aside class="callout">a', [['callout', 1]]],
    [
      'in a block of the same kind',
      '<aside class="callout"><aside class="callout">a</aside></aside>',
      [['callout', 2]],
    ],
    [
      'in blocks of other kinds',
      '<div class="column-list"><div class="column"><details class="toggle">' +
        '<table class="simple-table"><tr><td>a</td></tr></table></details></div></div>',
      [
        ['column_list', 1],
        ['table', 1],
        ['toggle', 1],
      ],
    ],
    ['that holds two to-dos', '<ul class="to-do-list"><li>a</li><li>b</li></ul>', [['to_do', 1]]],
  ])('%s is listed with its kind', (_case, html, kinds) => {
    const folder = writeFolder({ [HOME]: `<title>Home</title>${html}` });
    const blocks = kinds.map(([type, count]): Listed => [type, 'Home', HOME_ID, count]);

    expect(run('blocks', folder)).toEqual(listed(...blocks));
    expect(run('blocks', folder, '--json')).toEqual(printed(...blocks));
  });
});

describe('no block', () => {
  it.each([
    ['a longer class', '<aside class="callouts">a</aside>'],
    ['a class in upper case', '<aside class="Callout">a</aside>'],
    ['a column', '<div class="column">a</div>'],
    ['the container of an equation', '<div class="equation-container">a</div>'],
    ['the header of a table', '<th class="simple-table-header">a</th>'],
    ['an inline equation', '<span class="notion-text-equation-token">a</span>'],
    ['a class that every object has', '<div class="constructor">a</div>'],
    ['a kind that is not a class', '<div class="to_do column_list table">a</div>'],
    ['a class after a no-break space', '<aside class="x\u00a0callout">a</aside>'],
    ['an empty class', '<aside class="">a</aside>'],
    ['<code> without a class', '<code>a</code>'],
    ['<details> without a class', '<details><summary>a</summary>b</details>'],
    ['another attribute', '<aside id="callout" data-class="callout">callout</aside>'],
    ['an end tag with a class', '</aside class="callout">'],
    ['a class in ordinary text', '<p>class="callout"</p>'],
    ['a block in a comment', `<!-- ${CALLOUT} -->`],
    ['a block in a script', `<script>"${CALLOUT}"</script>`],
    ['a block in a style', `<style>${CALLOUT}</style>`],
    ['a tag that is escaped', '<p>&lt;aside class="callout"&gt;a&lt;/aside&gt;</p>'],
  ])('is %s', (_case, html) => {
    const seen = writeFolder({ [HOME]: `<title>Home</title>${CALLOUT}${html}${CALLOUT}` });
    const alone = writeFolder({ [HOME]: `<title>Home</title>${html}` });

    expect(run('blocks', seen)).toEqual(listed(['callout', 'Home', HOME_ID, 2]));
    expect(run('blocks', alone)).toEqual(listed());
    expect(run('blocks', alone, '--json')).toEqual(printed());
  });

  it('is a tag that a code block shows', () => {
    const sample = '&lt;aside class="callout"&gt;a&lt;/aside&gt;';
    const folder = writeFolder({
      [HOME]: `<title>Home</title><pre class="code"><code>${sample}</code></pre>`,
    });

    expect(run('blocks', folder)).toEqual(listed(['code', 'Home', HOME_ID, 1]));
  });

  it('is a tag that is cut off at the end of the file', () => {
    const folder = writeFolder({ [HOME]: `<title>Home</title>${CALLOUT}<aside class="callout"` });

    expect(run('blocks', folder)).toEqual(listed(['callout', 'Home', HOME_ID, 1]));
  });
});

describe('content', () => {
  it.each(SHAPES)('of blocks and page bodies is not printed, for %s', (_case, write) => {
    const secrets = 'id="SECRET" title="SECRET" style="SECRET" data-id="SECRET"';
    const path = write({
      [`SECRET/${HOME}`]:
        '<title>Home</title><body class="SECRET"><h1>SECRET</h1><p>SECRET</p>' +
        `<aside class="SECRET callout SECRET" ${secrets}><p>SECRET</p></aside>` +
        `<pre class="code SECRET" ${secrets}><code class="SECRET">SECRET</code></pre>` +
        `<figure class="SECRET equation" ${secrets}><span>SECRET</span></figure>` +
        `<table class="simple-table SECRET" ${secrets}><tr><td>SECRET</td></tr></table>` +
        `<ul class="to-do-list SECRET" ${secrets}><li>SECRET</li></ul>` +
        `<a class="bookmark SECRET" href="https://SECRET.example/SECRET?SECRET#SECRET" ${secrets}>` +
        'SECRET</a><p>SECRET</p></body>',
      'SECRET/SECRET.png': 'SECRET',
    });
    const blocks = ['bookmark', 'callout', 'code', 'equation', 'table', 'to_do'].map(
      (type): Listed => [type, 'Home', HOME_ID, 1],
    );

    expect(run('blocks', path)).toEqual(listed(...blocks));
    expect(run('blocks', path, '--json')).toEqual(printed(...blocks));
  });
});

describe('a tab block', () => {
  const TAB = '<div class="tab"><details class="tab-page"><summary>a</summary></details></div>';
  const TAB_EXAMPLE: Files = {
    [HOME]:
      '<title>Home</title><div class="page-body">' +
      '<p id="11111111-1111-1111-1111-111111111111">Intro</p>' +
      '<div id="22222222-2222-2222-2222-222222222222" class="tab" data-notion-tab-container="">' +
      '<details id="33333333-3333-3333-3333-333333333333" open="" class="tab-page">' +
      '<summary>Overview</summary><div class="indented">' +
      '<p id="44444444-4444-4444-4444-444444444444">Scope</p></div></details>' +
      '<details id="55555555-5555-5555-5555-555555555555" open="" class="tab-page">' +
      '<summary>Risks</summary><div class="indented">' +
      '<p id="66666666-6666-6666-6666-666666666666">Delay</p></div></details>' +
      '</div></div>',
  };

  it.each(SHAPES)('is listed once, whatever its number of tabs, for %s', (_case, write) => {
    const path = write(TAB_EXAMPLE);
    const value = { blocks: [{ type: 'tab', title: 'Home', id: HOME_ID, count: 1 }] };

    expect(run('blocks', path)).toEqual({
      exitCode: 0,
      stdout:
        'Block: tab -> Home -> https://app.notion.com/p/0123456789abcdef0123456789abcdef (blocks: 1)\n' +
        '\n' +
        'Blocks:       1 (text, lists and media not counted)\n' +
        'Kinds:        1\n',
      stderr: '',
    });
    expect(run('blocks', path, '--json')).toEqual({
      exitCode: 0,
      stdout: `${JSON.stringify(value, null, 2)}\n`,
      stderr: '',
    });
  });

  it('can hold a toggle and another tab block, which are listed too', () => {
    const folder = writeFolder({
      [HOME]:
        '<title>Home</title><div class="tab"><details class="tab-page"><summary>a</summary>' +
        '<details class="toggle"><summary>b</summary><p>c</p></details></details>' +
        `<details class="tab-page"><summary>d</summary>${TAB}</details></div>`,
    });

    expect(run('blocks', folder)).toEqual(
      listed(['tab', 'Home', HOME_ID, 2], ['toggle', 'Home', HOME_ID, 1]),
    );
  });

  it.each([
    ['the class tabs', '<div class="tabs">a</div>'],
    ['the class Tab', '<div class="Tab">a</div>'],
    ['the class tab-page', '<div class="tab-page">a</div>'],
    ['a single tab', '<details class="tab-page"><summary>a</summary>b</details>'],
    ['a tab block in a comment', `<!-- ${TAB} -->`],
    ['a tab block in a script', `<script>'${TAB}'</script>`],
  ])('is not %s', (_case, html) => {
    const folder = writeFolder({ [HOME]: `<title>Home</title>${html}${TAB}${html}` });

    expect(run('blocks', folder)).toEqual(listed(['tab', 'Home', HOME_ID, 1]));
    expect(run('blocks', folder, '--json')).toEqual(printed(['tab', 'Home', HOME_ID, 1]));
  });

  it.each(SHAPES)(
    'does not print the name, icon or attributes of a tab, for %s',
    (_case, write) => {
      const secrets = 'id="SECRET" title="SECRET" style="SECRET" data-id="SECRET"';
      const path = write({
        [HOME]:
          `<title>Home</title><div class="tab SECRET" data-notion-tab-container="SECRET" ${secrets}>` +
          `<details class="tab-page SECRET" data-notion-tab-page="SECRET" ${secrets}>` +
          '<summary><span class="icon" data-emoji="SECRET">SECRET</span>SECRET</summary>' +
          '<div class="indented"><p>SECRET</p></div></details></div>',
      });

      expect(run('blocks', path)).toEqual(listed(['tab', 'Home', HOME_ID, 1]));
      expect(run('blocks', path, '--json')).toEqual(printed(['tab', 'Home', HOME_ID, 1]));
    },
  );
});

describe('the pages', () => {
  it.each(SHAPES)('have the order, titles and ids that pages prints, for %s', (_case, write) => {
    const path = write({
      [`${EXPORT_FOLDER}/${HOME}`]: `<title>The &amp; home</title>${CALLOUT}`,
      [`${EXPORT_FOLDER}/b/${CALL}`]: `<title>Call</title>${CALLOUT}`,
      [`${EXPORT_FOLDER}/a/${CALL}`]: `<title>Call</title>${CALLOUT}`,
      [`${EXPORT_FOLDER}/a/No  title ${'E'.repeat(32)}.HTML`]: CALLOUT,
      [`${EXPORT_FOLDER}/Tasks ${TASKS_ID}.html`]: `<title>Tasks</title>${CALLOUT}`,
      [`${EXPORT_FOLDER}/Tasks ${TASKS_ID}_all.csv`]: 'Name\n',
      [`${EXPORT_FOLDER}/index.html`]: CALLOUT,
      [`${EXPORT_FOLDER}/${HOME_ID}.html`]: CALLOUT,
      [`__MACOSX/${HOME}`]: CALLOUT,
    });
    const [pages = ''] = run('pages', path).stdout.split('\n\n');
    const lines = pages
      .split('\n')
      .map((line) =>
        line.replace(/^Page: (.*?)(?: \(in: .*\))?$/, 'Block: callout -> $1 (blocks: 1)'),
      );
    const result = run('blocks', path);

    expect(result.stdout.split('\n\n')[0]?.split('\n')).toEqual(lines);
    expect(result).toEqual(
      listed(
        ['callout', 'The & home', HOME_ID, 1],
        ['callout', 'Call', CALL_ID, 1],
        ['callout', 'No  title', 'e'.repeat(32), 1],
        ['callout', 'Call', CALL_ID, 1],
      ),
    );
  });

  it('do not include the page of a database, which is not read', () => {
    const path = writeZip([
      { name: HOME, content: `<title>Home</title>${CALLOUT}` },
      { name: `Tasks ${TASKS_ID}.csv`, content: 'Name\n', checksum: 1 },
      { name: `Tasks ${TASKS_ID}.html`, content: CALLOUT, checksum: 1 },
    ]);

    expect(run('blocks', path)).toEqual(listed(['callout', 'Home', HOME_ID, 1]));
  });
});

describe('the order', () => {
  it.each(SHAPES)('is by kind in code unit order, then as in pages, for %s', (_case, write) => {
    const html = KINDS.map(([className]) => `<div class="${className}">a</div>`)
      .reverse()
      .join('');
    const path = write({
      [`c ${HOME_ID}.html`]: `<title>1</title>${html}`,
      [`b ${HOME_ID}.html`]: `<title>3</title>${html}`,
      [`a ${HOME_ID}.html`]: `<title>2</title>${CALLOUT}${html}`,
    });
    const blocks = [
      'bookmark',
      'callout',
      'code',
      'column_list',
      'equation',
      'tab',
      'table',
      'table_of_contents',
      'to_do',
      'toggle',
    ].flatMap((type): Listed[] => [
      [type, '2', HOME_ID, type === 'callout' ? 2 : 1],
      [type, '3', HOME_ID, 1],
      [type, '1', HOME_ID, 1],
    ]);

    expect(run('blocks', path)).toEqual(listed(...blocks));
    expect(run('blocks', path, '--json')).toEqual(printed(...blocks));
  });
});

describe('control characters', () => {
  it('are escaped in titles and file names', () => {
    const folder = writeFolder({
      [CALL]: `<title>c\u001b[31m\nd&#27;&#x9b;</title>${CALLOUT}`,
      [`e\u0007 ${HOME_ID}.html`]: CALLOUT,
    });

    expect(run('blocks', folder)).toEqual(
      listed(
        ['callout', 'c\\u001b[31m\\u000ad\\u001b\\u009b', CALL_ID, 1],
        ['callout', 'e\\u0007', HOME_ID, 1],
      ),
    );

    const json = run('blocks', folder, '--json');
    const expected = printed(
      ['callout', 'c\u001b[31m\nd\u001b\u009b', CALL_ID, 1],
      ['callout', 'e\u0007', HOME_ID, 1],
    );
    expect(json).toEqual({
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
        chmodSync(join(folder, 'Tasks', CALL), 0);
        return [folder];
      },
      /^Cannot read Tasks\/Call .+\.html: EACCES\n$/,
    ],
    [
      'a page in a ZIP with a wrong CRC-32',
      () => [writeZip([...entriesOf({ [HOME]: '' }), { name: CALL, content: 'x', checksum: 1 }])],
      /incomplete or damaged \(Call .+\.html\), download it again\n$/,
    ],
  ])('are the same as those of pages for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('blocks', ...args);

    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(result).toEqual(run('pages', ...args));
    expect(run('blocks', ...args, '--json')).toEqual(run('pages', ...args, '--json'));
    expect(run('blocks', '--json', ...args)).toEqual(result);
  });
});

describe('a large page', () => {
  it.each([
    ['200,000 callouts', '<aside class="callout"></aside>'],
    ['200,000 callouts that never close', '<aside class="callout">'],
  ])(
    'with %s stays within the CPU time limit',
    (_case, html) => {
      const folder = writeFolder({ [HOME]: html.repeat(200_000) });
      const { result, cpuMs } = measureCpu(() => run('blocks', folder));

      expect(cpuMs).toBeLessThan(CPU_LIMIT_MS);
      expect(result).toEqual(listed(['callout', 'Home', HOME_ID, 200_000]));
    },
    60_000,
  );
});

describe('usage', () => {
  it('lists both forms after people and says that blocks works', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import people <export.zip>\n  notnote-import blocks <folder>\n  notnote-import blocks <export.zip>\n',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors or equations to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors and equations work so far. ',
    );
  });
});
