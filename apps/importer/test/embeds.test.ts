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

const EXAMPLE: Files = {
  [HOME]: [
    '<title>Home</title>',
    embed('https://www.figma.com/design/abc?node-id=1'),
    embed('https://www.loom.com/share/abc'),
    embed('https://WWW.figma.com/board/def'),
    embed('Home/plan.pdf'),
    embed('https://file.notion.so/f/plan.pdf?signature=made-up'),
    '<figure><a class="bookmark source" href="https://example.com/">Example</a></figure>',
    '<a href="https://example.org/">Link</a>',
  ].join('\n'),
  'Home/plan.pdf': 'plan',
  [`Home/Tasks ${TASKS_ID}.csv`]: 'Name\nCall\n',
  [`Home/Tasks/${CALL}`]: `<title>Call</title>\n${embed('https://www.figma.com/design/abc')}`,
};

type Listed = [host: string, title: string, id: string, count: number];

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-embeds-'));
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

function embed(address: string): string {
  return `<figure><div class="source"><a href="${address}">${address}</a></div></figure>`;
}

function listed(...embeds: Listed[]) {
  const lines = embeds.map(
    ([host, title, id, count]) =>
      `Embed: ${host} -> ${title} -> https://app.notion.com/p/${id} (embeds: ${count})\n`,
  );
  const total = embeds.reduce((sum, [, , , count]) => sum + count, 0);
  const websites = new Set(embeds.map(([host]) => host)).size;
  return {
    exitCode: 0,
    stdout:
      (lines.length === 0 ? '' : `${lines.join('')}\n`) +
      `Embeds:       ${total}\nWebsites:     ${websites}\n`,
    stderr: '',
  };
}

function printed(...embeds: Listed[]) {
  const value = { embeds: embeds.map(([host, title, id, count]) => ({ host, title, id, count })) };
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
  it.each(SHAPES)('has a line for each website and page and two totals, for %s', (_case, write) => {
    expect(run('embeds', write(EXAMPLE))).toEqual({
      exitCode: 0,
      stdout:
        'Embed: www.figma.com -> Home -> https://app.notion.com/p/0123456789abcdef0123456789abcdef (embeds: 2)\n' +
        'Embed: www.figma.com -> Call -> https://app.notion.com/p/0000111122223333444455556666777f (embeds: 1)\n' +
        'Embed: www.loom.com -> Home -> https://app.notion.com/p/0123456789abcdef0123456789abcdef (embeds: 1)\n' +
        '\n' +
        'Embeds:       4\n' +
        'Websites:     2\n',
      stderr: '',
    });
  });

  it.each(SHAPES)('is printed as JSON, for %s', (_case, write) => {
    const value = {
      embeds: [
        { host: 'www.figma.com', title: 'Home', id: HOME_ID, count: 2 },
        { host: 'www.figma.com', title: 'Call', id: CALL_ID, count: 1 },
        { host: 'www.loom.com', title: 'Home', id: HOME_ID, count: 1 },
      ],
    };

    expect(run('embeds', write(EXAMPLE), '--json')).toEqual({
      exitCode: 0,
      stdout: `${JSON.stringify(value, null, 2)}\n`,
      stderr: '',
    });
  });

  it.each(SHAPES)('has only two totals of 0 without embeds, for %s', (_case, write) => {
    const path = write({ [HOME]: '<title>Home</title>', 'Home/plan.pdf': 'plan' });

    expect(run('embeds', path)).toEqual({
      exitCode: 0,
      stdout: 'Embeds:       0\nWebsites:     0\n',
      stderr: '',
    });
    expect(run('embeds', path, '--json')).toEqual({
      exitCode: 0,
      stdout: '{\n  "embeds": []\n}\n',
      stderr: '',
    });
  });
});

describe('an embed', () => {
  it.each<[string, string, [string, number][]]>([
    [
      'in upper case tags, with a second class and a port',
      '<DIV CLASS="x source"><A HREF="http://Example.com:8443/a">',
      [['example.com:8443', 1]],
    ],
    ['with a scheme in upper case', embed('HTTPS://example.com/a'), [['example.com', 1]]],
    ['with a default port', embed('https://example.com:443/a'), [['example.com', 1]]],
    [
      'with entities in the address',
      embed('&#104;ttps&#x3a;//example.com&#47;a?b=1&amp;c=2'),
      [['example.com', 1]],
    ],
    [
      'with other letters in the address',
      embed('https://\u043f\u0440\u0438\u043c\u0435\u0440.\u0440\u0444/a'),
      [['xn--e1afmkfd.xn--p1ai', 1]],
    ],
    [
      'with other white space between the classes',
      '<div class="\tx\n\fsource\r"><a href="https://example.com/a">a</a></div>',
      [['example.com', 1]],
    ],
    [
      'without quotes',
      '<div class=source><a href=https://example.com/a>a</a></div>',
      [['example.com', 1]],
    ],
    [
      'after a comment, text and another tag in the block',
      '<div class="source"><!-- </div> -->text<p><a href="https://example.com/a">a</a></p></div>',
      [['example.com', 1]],
    ],
    [
      'in a block in another block',
      '<div><div class="source"><div class="source"><a href="https://example.com/a">a</a></div></div></div>',
      [['example.com', 1]],
    ],
    [
      'next to a second link in the same block',
      '<div class="source"><a href="https://b.example/">b</a><a href="Home/a.pdf">c</a><a href="https://a.example/">a</a></div>',
      [
        ['a.example', 1],
        ['b.example', 1],
      ],
    ],
    [
      'of the same website with http and https',
      embed('http://example.com/a') + embed('https://example.com/a'),
      [['example.com', 2]],
    ],
    [
      'of the same name with and without www',
      embed('https://www.example.com/') + embed('https://example.com/'),
      [
        ['example.com', 1],
        ['www.example.com', 1],
      ],
    ],
    ['of a Notion page', embed(`https://www.notion.so/Page-${CALL_ID}`), [['www.notion.so', 1]]],
    [
      "on Notion's file server without https, which inspect does not print",
      embed('http://file.notion.so/f/plan.pdf'),
      [['file.notion.so', 1]],
    ],
  ])('%s is listed with its website', (_case, html, websites) => {
    const folder = writeFolder({ [HOME]: `<title>Home</title>${html}` });
    const embeds = websites.map(([host, count]): Listed => [host, 'Home', HOME_ID, count]);

    expect(run('embeds', folder)).toEqual(listed(...embeds));
    expect(run('embeds', folder, '--json')).toEqual(printed(...embeds));
  });
});

describe('no embed', () => {
  const LINK = '<a href="https://example.com/a">a</a>';

  it.each([
    ['a relative path', embed('Home/plan.pdf')],
    ['a mail address', embed('mailto:a@example.com')],
    ['a place in the page', embed('#top')],
    ['https:// alone', embed('https://')],
    ['an address that cannot be parsed', embed('https://exa mple.com/')],
    ['an address with one slash', embed('https:/example.com/a')],
    ['an address without a scheme', embed('//example.com/a')],
    ['an address after a space', embed(' https://example.com/a')],
    ['an address with another scheme', embed('ftp://example.com/a')],
    ['an empty address', embed('')],
    ['a link without an address', '<div class="source"><a>https://example.com/a</a></div>'],
    ['a src of a link', '<div class="source"><a src="https://example.com/a">a</a></div>'],
    ['an end tag with an address', '<div class="source"></a href="https://example.com/a"></div>'],
    [
      'another tag with an address',
      '<div class="source"><abbr href="https://example.com/a"></div>',
    ],
    ['a bookmark', '<figure><a class="bookmark source" href="https://example.com/">a</a></figure>'],
    ['a longer class', `<div class="sources">${LINK}</div>`],
    ['a class in upper case', `<div class="Source">${LINK}</div>`],
    ['a block without a class', `<div id="source">${LINK}</div>`],
    ['a span', `<span class="source">${LINK}</span>`],
    ['an image', '<div class="source"><img src="https://example.com/a.png"></div>'],
    ['a link after the block', `<div class="source">text</div>${LINK}`],
    ['a link after the next <div>', `<div class="source"><div class="x">${LINK}</div></div>`],
    [
      'a link in a caption',
      `<figure><div class="source"><a href="a.pdf">a</a></div><figcaption>${LINK}</figcaption></figure>`,
    ],
    ['an embed in a comment', `<!-- ${embed('https://example.com/a')} -->`],
    ['an embed in a script', `<script>"${embed('https://example.com/a')}"</script>`],
  ])('is %s', (_case, html) => {
    const seen = embed('https://seen.example/');
    const folder = writeFolder({ [HOME]: `<title>Home</title>${seen}${html}${seen}` });
    const alone = writeFolder({ [HOME]: `<title>Home</title>${html}` });

    expect(run('embeds', folder)).toEqual(listed(['seen.example', 'Home', HOME_ID, 2]));
    expect(run('embeds', alone)).toEqual(listed());
    expect(run('embeds', alone, '--json')).toEqual(printed());
  });

  it.each([
    'https://file.notion.so/f/plan.pdf?signature=made-up',
    'HTTPS://file.notion.com/f/plan.pdf',
    'https://prod-files-secure.s3.us-west-2.amazonaws.com/plan.pdf',
    'https://s3.us-west-2.amazonaws.com/secure.notion-static.com/plan.pdf',
  ])('is an address that inspect prints as expiring: %s', (address) => {
    const folder = writeFolder({ [HOME]: embed(address) });

    expect(run('inspect', folder).stdout).toMatch(/^Expiring: /);
    expect(run('embeds', folder)).toEqual(listed());
    expect(run('embeds', folder, '--json')).toEqual(printed());
  });
});

describe('content', () => {
  it('of addresses, link texts, captions and page bodies is not printed', () => {
    const address = 'https://SECRET:SECRET@example.com:8443/SECRET?SECRET=SECRET#SECRET';
    const folder = writeFolder({
      [HOME]:
        `<title>Home</title><body><h1>SECRET</h1><p>SECRET</p><figure><div class="source">` +
        `<a href="${address}">SECRET</a></div><figcaption>SECRET</figcaption></figure></body>`,
    });
    const embeds: Listed = ['example.com:8443', 'Home', HOME_ID, 1];

    expect(run('embeds', folder)).toEqual(listed(embeds));
    expect(run('embeds', folder, '--json')).toEqual(printed(embeds));
  });
});

describe('the pages', () => {
  const html = embed('https://example.com/a');

  it.each(SHAPES)('have the order, titles and ids that pages prints, for %s', (_case, write) => {
    const path = write({
      [`${EXPORT_FOLDER}/${HOME}`]: `<title>The &amp; home</title>${html}`,
      [`${EXPORT_FOLDER}/b/${CALL}`]: `<title>Call</title>${html}`,
      [`${EXPORT_FOLDER}/a/${CALL}`]: `<title>Call</title>${html}`,
      [`${EXPORT_FOLDER}/a/No  title ${'E'.repeat(32)}.HTML`]: html,
      [`${EXPORT_FOLDER}/Tasks ${TASKS_ID}.html`]: `<title>Tasks</title>${html}`,
      [`${EXPORT_FOLDER}/Tasks ${TASKS_ID}_all.csv`]: 'Name\n',
      [`${EXPORT_FOLDER}/index.html`]: html,
      [`${EXPORT_FOLDER}/${HOME_ID}.html`]: html,
      [`__MACOSX/${HOME}`]: html,
    });
    const [pages = ''] = run('pages', path).stdout.split('\n\n');
    const lines = pages
      .split('\n')
      .map((line) =>
        line.replace(/^Page: (.*?)(?: \(in: .*\))?$/, 'Embed: example.com -> $1 (embeds: 1)'),
      );
    const result = run('embeds', path);

    expect(result.stdout.split('\n\n')[0]?.split('\n')).toEqual(lines);
    expect(result).toEqual(
      listed(
        ['example.com', 'The & home', HOME_ID, 1],
        ['example.com', 'Call', CALL_ID, 1],
        ['example.com', 'No  title', 'e'.repeat(32), 1],
        ['example.com', 'Call', CALL_ID, 1],
      ),
    );
  });

  it('do not include the page of a database, which is not read', () => {
    const path = writeZip([
      { name: HOME, content: `<title>Home</title>${html}` },
      { name: `Tasks ${TASKS_ID}.csv`, content: 'Name\n', checksum: 1 },
      { name: `Tasks ${TASKS_ID}.html`, content: html, checksum: 1 },
    ]);

    expect(run('embeds', path)).toEqual(listed(['example.com', 'Home', HOME_ID, 1]));
  });
});

describe('the order', () => {
  it.each(SHAPES)('is by website in code unit order, then as in pages, for %s', (_case, write) => {
    const hosts = ['b.example', 'a_b.example', 'a1.example', 'a.example', 'a-b.example'];
    const html = hosts.map((host) => embed(`https://${host}/`)).join('');
    const path = write({
      [`c ${HOME_ID}.html`]: `<title>1</title>${html}`,
      [`b ${HOME_ID}.html`]: `<title>3</title>${html}`,
      [`a ${HOME_ID}.html`]: `<title>2</title>${embed('https://b.example/')}${html}`,
    });
    const embeds = ['a-b.example', 'a.example', 'a1.example', 'a_b.example', 'b.example'].flatMap(
      (host): Listed[] => [
        [host, '2', HOME_ID, host === 'b.example' ? 2 : 1],
        [host, '3', HOME_ID, 1],
        [host, '1', HOME_ID, 1],
      ],
    );

    expect(run('embeds', path)).toEqual(listed(...embeds));
    expect(run('embeds', path, '--json')).toEqual(printed(...embeds));
  });
});

describe('control characters', () => {
  it('are escaped in titles and file names', () => {
    const folder = writeFolder({
      [CALL]: `<title>c\u001b[31m\nd&#27;&#x9b;</title>${embed('https://example.com/')}`,
      [`e\u0007 ${HOME_ID}.html`]: embed('https://example.com/'),
    });

    expect(run('embeds', folder)).toEqual(
      listed(
        ['example.com', 'c\\u001b[31m\\u000ad\\u001b\\u009b', CALL_ID, 1],
        ['example.com', 'e\\u0007', HOME_ID, 1],
      ),
    );

    const json = run('embeds', folder, '--json');
    const expected = printed(
      ['example.com', 'c\u001b[31m\nd\u001b\u009b', CALL_ID, 1],
      ['example.com', 'e\u0007', HOME_ID, 1],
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
        chmodSync(join(folder, 'Home/Tasks', CALL), 0);
        return [folder];
      },
      /^Cannot read Home\/Tasks\/Call .+\.html: EACCES\n$/,
    ],
    [
      'a page in a ZIP with a wrong CRC-32',
      () => [writeZip([...entriesOf({ [HOME]: '' }), { name: CALL, content: 'x', checksum: 1 }])],
      /incomplete or damaged \(Call .+\.html\), download it again\n$/,
    ],
  ])('are the same as those of pages for %s', (_case, prepare, message) => {
    const args = prepare();
    const result = run('embeds', ...args);

    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(result).toEqual(run('pages', ...args));
    expect(run('embeds', ...args, '--json')).toEqual(run('pages', ...args, '--json'));
    expect(run('embeds', '--json', ...args)).toEqual(result);
  });
});

describe('a large page', () => {
  const numbers = Array.from({ length: 20_000 }, (_, index) => String(index).padStart(5, '0'));

  it.each<[string, string, Listed[]]>([
    ['a million unfinished links in a block', `<div class="source">${'<a '.repeat(1_000_000)}`, []],
    [
      '20,000 embeds of one website',
      numbers.map((number) => embed(`https://example.com/${number}`)).join(''),
      [['example.com', 'Home', HOME_ID, 20_000]],
    ],
    [
      '20,000 embeds of different websites',
      numbers.map((number) => embed(`https://a${number}.example/`)).join(''),
      numbers.map((number) => [`a${number}.example`, 'Home', HOME_ID, 1]),
    ],
  ])(
    'with %s stays within the CPU time limit',
    (_case, html, embeds) => {
      const folder = writeFolder({ [HOME]: html });
      const { result, cpuMs } = measureCpu(() => run('embeds', folder));

      expect(cpuMs).toBeLessThan(CPU_LIMIT_MS);
      expect(result).toEqual(listed(...embeds));
    },
    60_000,
  );
});

describe('usage', () => {
  it('lists both forms after attachments and says that embeds works', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import checksums <export.zip>\n  notnote-import verify-checksums <folder> <list>\n  notnote-import verify-checksums <export.zip> <list>\n  notnote-import embeds <folder>\n  notnote-import embeds <export.zip>\n',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors or equations to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors and equations work so far. ',
    );
  });
});
