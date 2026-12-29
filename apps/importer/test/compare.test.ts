import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { CPU_LIMIT_MS, measureCpu } from './timing';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '44445555666677778888999900001111';
const NOTES_ID = '22223333444455556666777788889999';
const PLAN_ID = '11112222333344445555666677778888';
const BUDGET_ID = '33334444555566667777888899990000';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const HOME = `Home ${HOME_ID}.html`;
const PLAN = `Plan ${PLAN_ID}.html`;
const PART = 'Export-1-Part-1.zip';

const OLD_EXAMPLE: Files = {
  [HOME]: '<title>Home</title><style>p{color:red}</style><p>Welcome</p>',
  [`Old notes ${NOTES_ID}.html`]: '<title>Old notes</title><p>Done</p>',
  [PLAN]: '<title>Plan</title><p>Ship it</p>',
};
const NEW_EXAMPLE: Files = {
  [`Budget ${BUDGET_ID}.html`]: '<title>Budget</title><p>100</p>',
  [HOME]: '<title>Home</title><style>p{color:blue}</style><p>Welcome</p>',
  [`Roadmap ${PLAN_ID}.html`]: '<title>Roadmap</title><p>Ship it</p>',
};

type Change = [change: string, title: string, id: string, previousTitle?: string];

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-compare-'));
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

function writeFullZip(files: Files): string {
  return writeZip(entriesOf(files));
}

function writeZipWithPart(files: Files): string {
  return writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]);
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

function total(changes: readonly Change[], wanted: string): number {
  return changes.filter(([change]) => change === wanted).length;
}

function listed(unchanged: number, ...changes: Change[]) {
  const lines = changes.map(([change, title, id, previousTitle]) => {
    const was = previousTitle === undefined ? '' : ` (was: ${previousTitle})`;
    return `${change} ${title} -> https://app.notion.com/p/${id}${was}\n`;
  });
  return {
    exitCode: 0,
    stdout:
      `${lines.length === 0 ? '' : `${lines.join('')}\n`}` +
      `Added:        ${total(changes, 'Added:')}\n` +
      `Removed:      ${total(changes, 'Removed:')}\n` +
      `Changed:      ${total(changes, 'Changed:')}\n` +
      `Unchanged:    ${unchanged}\n`,
    stderr: '',
  };
}

function printed(unchanged: number, ...changes: Change[]) {
  const pages = changes.map(([change, title, id, previousTitle]) => ({
    change: change.slice(0, -1).toLowerCase(),
    title,
    previousTitle: previousTitle ?? null,
    id,
  }));
  return {
    exitCode: 0,
    stdout: `${JSON.stringify({ pages, unchanged }, null, 2)}\n`,
    stderr: '',
  };
}

function expectComparison(
  oldFiles: Files,
  newFiles: Files,
  unchanged: number,
  ...changes: Change[]
): void {
  const paths = [writeFolder(oldFiles), writeFolder(newFiles)];
  expect(run('compare', ...paths)).toEqual(listed(unchanged, ...changes));
  expect(run('compare', ...paths, '--json')).toEqual(printed(unchanged, ...changes));
}

function expectChanged(one: string, other: string): void {
  expectComparison({ [HOME]: one }, { [HOME]: other }, 0, ['Changed:', 'Home', HOME_ID]);
  expectComparison({ [HOME]: other }, { [HOME]: one }, 0, ['Changed:', 'Home', HOME_ID]);
}

function expectUnchanged(one: string, other: string): void {
  expectComparison({ [HOME]: one }, { [HOME]: other }, 1);
  expectComparison({ [HOME]: other }, { [HOME]: one }, 1);
}

describe('the example', () => {
  it.each<[string, (files: Files) => string, (files: Files) => string]>([
    ['two folders', writeFolder, writeFolder],
    ['two ZIP files', writeFullZip, writeFullZip],
    ['a folder and a ZIP with a part', writeFolder, writeZipWithPart],
    ['a ZIP with a part and a folder', writeZipWithPart, writeFolder],
  ])('is printed as text and as JSON, for %s', (_case, writeOld, writeNew) => {
    const paths = [writeOld(OLD_EXAMPLE), writeNew(NEW_EXAMPLE)];
    const value = {
      pages: [
        { change: 'added', title: 'Budget', previousTitle: null, id: BUDGET_ID },
        { change: 'removed', title: 'Old notes', previousTitle: null, id: NOTES_ID },
        { change: 'changed', title: 'Roadmap', previousTitle: 'Plan', id: PLAN_ID },
      ],
      unchanged: 1,
    };
    const json = { exitCode: 0, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };

    expect(run('compare', ...paths)).toEqual({
      exitCode: 0,
      stdout:
        'Added: Budget -> https://app.notion.com/p/33334444555566667777888899990000\n' +
        'Removed: Old notes -> https://app.notion.com/p/22223333444455556666777788889999\n' +
        'Changed: Roadmap -> https://app.notion.com/p/11112222333344445555666677778888 (was: Plan)\n' +
        '\n' +
        'Added:        1\n' +
        'Removed:      1\n' +
        'Changed:      1\n' +
        'Unchanged:    1\n',
      stderr: '',
    });
    expect(run('compare', ...paths, '--json')).toEqual(json);
    expect(run('compare', '--json', ...paths, '--json')).toEqual(json);
  });
});

describe('the list', () => {
  const page = (letter: string) => `${letter.repeat(32)}.html`;
  const id = (letter: string) => letter.repeat(32);

  it('has added, removed and changed pages, each in the order of pages', () => {
    const oldFiles = {
      [`Z ${page('1')}`]: 'old',
      [`a/Y ${page('2')}`]: 'old',
      [`b ${page('3')}`]: 'gone',
      [`a/c ${page('4')}`]: 'gone',
      [`a ${page('5')}`]: 'gone',
      [`m ${page('6')}`]: 'same',
    };
    const newFiles = {
      [`x/k ${page('7')}`]: 'added',
      [`k ${page('8')}`]: 'added',
      [`B ${page('9')}`]: 'added',
      [`c/Z ${page('1')}`]: 'new',
      [`b/Y ${page('2')}`]: 'new',
      [`m ${page('6')}`]: 'same',
    };

    expectComparison(
      oldFiles,
      newFiles,
      1,
      ['Added:', 'B', id('9')],
      ['Added:', 'k', id('8')],
      ['Added:', 'k', id('7')],
      ['Removed:', 'a', id('5')],
      ['Removed:', 'c', id('4')],
      ['Removed:', 'b', id('3')],
      ['Changed:', 'Y', id('2')],
      ['Changed:', 'Z', id('1')],
    );
  });

  it('has the pages of pages, matched by ID in any case', () => {
    const others = (content: string) => ({
      [`Tasks ${TASKS_ID}.csv`]: `Name\n${content}\n`,
      [`Tasks ${TASKS_ID}.html`]: content,
      'index.html': content,
      [`${PLAN_ID}.html`]: content,
      [`__MACOSX/${PLAN}`]: content,
      'photo.png': content,
    });

    expectComparison(
      { ...others('old'), [`Tasks ${id('A')}.HTML`]: 'old', [HOME]: '' },
      { ...others('new'), [`Tasks ${id('a')}.html`]: 'new' },
      0,
      ['Removed:', 'Home', HOME_ID],
      ['Changed:', 'Tasks', id('a')],
    );
  });

  it('has only the totals for a page in another folder with the same content', () => {
    expectComparison(OLD_EXAMPLE, { ...OLD_EXAMPLE, [HOME]: 'x' }, 2, [
      'Changed:',
      'Home',
      HOME_ID,
    ]);
    expectComparison({ [HOME]: 'x', [PLAN]: 'y' }, { [`a/b/${HOME}`]: 'x', [PLAN]: 'y' }, 2);
  });

  it.each([
    ['a folder', writeFolder],
    ['a ZIP', writeFullZip],
  ])('has only the totals for %s that is given twice', (_case, write) => {
    const path = write(OLD_EXAMPLE);

    expect(run('compare', path, path)).toEqual({
      exitCode: 0,
      stdout: 'Added:        0\nRemoved:      0\nChanged:      0\nUnchanged:    3\n',
      stderr: '',
    });
    expect(run('compare', path, path, '--json')).toEqual(printed(3));
  });
});

describe('a page in two folders', () => {
  const pair = (first: string, second: string): Files => ({
    [`a/${HOME}`]: first,
    [`b/${HOME}`]: second,
  });
  const ONE = '<title>One</title><p>1</p>';
  const TWO = '<title>Two</title><p>2</p>';
  const THREE = '<title>Three</title><p>3</p>';

  it.each<[string, Files, Files]>([
    ['the same contents', pair(ONE, TWO), pair(ONE, TWO)],
    ['the same contents in another order', pair(ONE, TWO), pair(TWO, ONE)],
    ['one copy less', pair(ONE, ONE), { [HOME]: ONE }],
    ['one copy more', { [HOME]: ONE }, pair(ONE, ONE)],
  ])('is one unchanged page with %s', (_case, oldFiles, newFiles) => {
    expectComparison(oldFiles, newFiles, 1);
  });

  it.each<[string, Files, Files, Change]>([
    ['another first', pair(ONE, TWO), pair(THREE, TWO), ['Changed:', 'Three', HOME_ID, 'One']],
    ['another second', pair(ONE, TWO), pair(ONE, THREE), ['Changed:', 'One', HOME_ID]],
    ['one content less', pair(ONE, TWO), pair(ONE, ONE), ['Changed:', 'One', HOME_ID]],
    ['one content more', { [HOME]: TWO }, pair(ONE, TWO), ['Changed:', 'One', HOME_ID, 'Two']],
    ['no old page', { [PLAN]: '' }, { [PLAN]: '', ...pair(ONE, TWO) }, ['Added:', 'One', HOME_ID]],
    [
      'no new page',
      { [PLAN]: '', ...pair(TWO, ONE) },
      { [PLAN]: '' },
      ['Removed:', 'Two', HOME_ID],
    ],
  ])('is one line with the first title with %s', (_case, oldFiles, newFiles, change) => {
    expectComparison(oldFiles, newFiles, PLAN in oldFiles ? 1 : 0, change);
  });
});

function equation(source: string, picture: string): string {
  return (
    '<figure class="equation"><style>@import url("a.css")</style><div class="equation-container">' +
    '<span class="katex-display"><span class="katex"><span class="katex-mathml"><math>' +
    `<annotation encoding="application/x-tex">${source}</annotation></math></span>` +
    `<span class="katex-html" aria-hidden="true">${picture}</span></span></span></div></figure>`
  );
}

function property(value: string): string {
  return (
    '<table class="properties"><tbody><tr class="property-row property-row-select">' +
    `<th>Status</th><td><span class="selected-value">${value}</span></td></tr></tbody></table>`
  );
}

const FILE_SERVERS = [
  'https://file.notion.so/f/f/1/2/plan.pdf',
  'https://prod-files-secure.s3.us-west-2.amazonaws.com/1/2/plan.pdf',
  'https://s3.us-west-2.amazonaws.com/secure.notion-static.com/2/plan.pdf',
  'http://file.notion.so/f/f/1/2/plan.pdf',
];

describe('a page is changed', () => {
  it.each([
    ['one other word', '<p>Ship it today</p>', '<p>Ship it tomorrow</p>'],
    [
      'a ticked to-do',
      '<li><div class="checkbox checkbox-off"></div>Call</li>',
      '<li><div class="checkbox checkbox-on"></div>Call</li>',
    ],
    [
      'another link target',
      '<a href="https://example.com/a">Link</a>',
      '<a href="https://example.com/b">Link</a>',
    ],
    ['another local link', '<a href="a.html">Link</a>', '<a href="b.html">Link</a>'],
    [
      'another query on a website',
      '<a href="https://example.com/?signature=1">Link</a>',
      '<a href="https://example.com/?signature=2">Link</a>',
    ],
    [
      'another scheme on a website',
      '<a href="http://example.com/a">Link</a>',
      '<a href="https://example.com/a">Link</a>',
    ],
    ['another image', '<img src="Home/a.png"/>', '<img src="Home/b.png"/>'],
    ['another property value', property('Open'), property('Closed')],
    ['another equation', equation('x^2', '<b>x</b>2'), equation('y^2', '<b>x</b>2')],
    ['a paragraph that ends at another word', '<p>a b</p><p> c</p>', '<p>a</p><p> b c</p>'],
    ['a paragraph split in two', '<p>ab</p>', '<p>a</p><p>b</p>'],
    ['one paragraph less', '<p>a</p><p>a</p>', '<p>a</p>'],
    ['another order', '<p>a</p><p>b</p>', '<p>b</p><p>a</p>'],
    ['a removed blank line', '<code>a\n\nb</code>', '<code>a\nb</code>'],
    ['a text that becomes an address', '<p>a.png</p>', '<img src="a.png"/>'],
    ['a text that becomes a tick', '<p>checkbox-on</p>', '<p class="checkbox-on"></p>'],
    ['a text in a picture', '<svg><text>a</text></svg>', '<svg><text>b</text></svg>'],
    ['another end in the middle of a tag', '<p>a</p><p class="b', '<p>a</p><p class="c'],
    ['a text area that never closes', '<textarea>a', '<textarea>b'],
  ])('with %s', (_case, one, other) => {
    expectChanged(one, other);
    expectChanged(`<p>before</p>${one}`, `<p>before</p>${other}`);
  });

  it.each(FILE_SERVERS)('with another path on the Notion file server of %s', (address) => {
    const other = address.replace('plan', 'other');

    expectChanged(`<a href="${address}?a=1">File</a>`, `<a href="${other}?a=1">File</a>`);
    expectChanged(`<img src="${address}?a=1"/>`, `<img src="${other}?a=1"/>`);
  });

  it.each([
    ['its <title>', { [HOME]: '<title>Old</title>' }, { [HOME]: '<title>New</title>' }],
    [
      'its file name without a <title>',
      { [`Old ${HOME_ID}.html`]: '' },
      { [`New ${HOME_ID}.html`]: '' },
    ],
  ])('with a title that differs in %s', (_case, oldFiles, newFiles) => {
    expectComparison(oldFiles, newFiles, 0, ['Changed:', 'New', HOME_ID, 'Old']);
  });

  it.each([
    ['a formula', '<span class="katex-html">x'],
    ['a profile picture', '<span class="icon user-icon">A'],
    [
      'a profile picture with a closed one in it',
      '<span class="user-icon"><span class="user-icon">A</span>',
    ],
    ['a formula before other spans', '<span class="katex-html"><span>a</span><span>b</span>'],
  ])('with a change after %s that never closes', (_case, start) => {
    expectChanged(`${start}<p>one</p>`, `${start}<p>two</p>`);
    expectChanged(`${start}<img src="a.png"/>`, `${start}<img src="b.png"/>`);
  });

  it.each([
    ['a formula', '<span class="katex-html"><span>x</span><br/></span>'],
    ['a profile picture', '<span class="user-icon"><span class="user-icon-inner">A</span></span>'],
    ['an end tag without a start', '</span></span>'],
  ])('with a change right before or after %s', (_case, span) => {
    expectChanged(`one${span}`, `two${span}`);
    expectChanged(`${span}one`, `${span}two`);
    expectChanged(`one${span}two`, `onetwo${span}`);
  });

  it.each([
    ['a class that only starts like a formula', '<span class="katex-html-x">', '</span>'],
    ['a class that only starts like a picture', '<span class="user-icon-inner">', '</span>'],
    ['the class of a picture on another tag', '<div class="user-icon">', '</div>'],
  ])('with a change in %s', (_case, start, end) => {
    expectChanged(`${start}one${end}`, `${start}two${end}`);
    expectChanged(`<span>${start}one${end}</span>`, `<span>${start}two${end}</span>`);
  });
});

const IMAGE = '<img src="https://example.com/a.png" class="icon user-icon"/>';
const LETTER =
  '<span class="icon text-icon user-icon"><span class="user-icon-inner">A</span></span>';

describe('a page is unchanged', () => {
  it.each([
    ['a style', '<style>p{color:red}</style>', '<style>p{color:blue}</style>'],
    [
      'a script',
      '<script src="a.js">"<p>a</p>"</script>',
      '<script src="b.js">"<p>b</p>"</script>',
    ],
    [
      'a link',
      '<link rel="stylesheet" href="a.css"/>',
      '<link rel="stylesheet" href="b.css"></link>',
    ],
    ['a comment', '<!-- <p>a</p> -->', '<!-- <p>b</p> -->'],
  ])('with %s that is new or different', (_case, one, other) => {
    expectUnchanged(`${one}<p>Welcome</p>`, `${other}<p>Welcome</p>`);
    expectUnchanged(`${one}<p>Welcome</p>`, '<p>Welcome</p>');
    expectUnchanged(`<p>Wel${one}come</p>`, `<p>Wel${other}come</p>`);
    expectUnchanged(`<p>Wel${one}come</p>`, '<p>Welcome</p>');
  });

  it.each(FILE_SERVERS)('with another signature of %s', (address) => {
    const signed = (signature: string) =>
      `<a href="${address}?id=1&amp;signature=${signature}#${signature}">File</a>` +
      `<img src="${address}?signature=${signature}"/>`;

    expectUnchanged(signed('one'), signed('two'));
    expectUnchanged(signed('one'), `<a href="${address}">File</a><img src="${address}"/>`);
  });

  it.each(['http:', 'HTTP:', 'HTTPS:'])('with %s in the address of a Notion file', (scheme) => {
    const file = (start: string) =>
      `<a href="${start}//file.notion.so/a?signature=${start}">File</a>` +
      `<img src="${start}//file.notion.so/a.png?signature=${start}"/>`;

    expectUnchanged(file(scheme), file('https:'));
  });

  it.each([
    [
      'other attributes of an <svg> icon',
      '<svg width="16" fill="red"><path d="M1 1"></path></svg>Text',
      '<svg viewBox="0 0 9 9"><path d="M2 2" class="x"></path></svg>Text',
    ],
    [
      'a callout as <figure> or <aside>',
      '<figure class="callout" style="display:flex"><div>Text</div></figure>',
      '<aside class="callout"><div style="display:contents"><div>Text</div></div></aside>',
    ],
    ['another class', '<p class="a">Text</p>', '<p class="b c">Text</p>'],
    ['another style attribute', '<p style="color:red">Text</p>', '<p>Text</p>'],
    ['another tag', '<h1 id="1">Text</h1>', '<h2 id="2">Text</h2>'],
    [
      'another picture of an equation',
      equation('x^2', '<span class="base"><img src="a.svg"/>x2</span>'),
      equation('x^2', '<span><span>x</span><span class="checkbox-on">2</span></span>'),
    ],
    ['another profile image', IMAGE, IMAGE.replace('a.png', 'b.png')],
    ['another profile letter', LETTER, LETTER.replace('>A<', '>B<')],
    ['a profile picture as a letter or as an image', LETTER, IMAGE],
    ["' or &#x27; in a text", "<p>It's</p>", '<p>It&#x27;s</p>'],
    [
      "' or &#x27; in an address",
      '<a href="https://example.com/?a=\'">Link</a>',
      '<a href="https://example.com/?a=&#x27;">Link</a>',
    ],
    ['another end of a comment that never closes', '<p>a</p><!-- b', '<p>a</p><!-- c'],
    ['another end of a style that never closes', '<p>a</p><style>b', '<p>a</p><style>c'],
  ])('with %s', (_case, one, other) => {
    expectUnchanged(one, other);
    expectUnchanged(`<p>Ask ${one} first</p>`, `<p>Ask ${other} first</p>`);
  });
});

describe('content', () => {
  it('other than titles and IDs is not printed', () => {
    const secret = (word: string) =>
      `<title>Home</title><body class="SECRET-${word}"><p class="SECRET ${word}">SECRET ${word}</p>` +
      `<a href="https://example.com/SECRET?${word}">SECRET</a><img src="SECRET/${word}.png"/>` +
      `<a href="https://file.notion.so/SECRET/${word}?signature=SECRET">SECRET</a></body>`;

    expectComparison(
      { [`SECRET/SECRET ${HOME_ID}.html`]: secret('one') },
      { [`SECRET/SECRET ${HOME_ID}.html`]: secret('two') },
      0,
      ['Changed:', 'Home', HOME_ID],
    );
  });
});

describe('control characters', () => {
  it('are escaped in the new and in the old title', () => {
    const paths = [
      writeFolder({
        [HOME]: '<title>a\u001b[31m\nb&#27;</title>',
        [`c\u0007 ${PLAN_ID}.html`]: '',
      }),
      writeFolder({ [HOME]: '<title>d\u001b[32m\ne&#x9b;\u007f</title>' }),
    ];
    const json = printed(
      0,
      ['Removed:', 'c\u0007', PLAN_ID],
      ['Changed:', 'd\u001b[32m\ne\u009b\u007f', HOME_ID, 'a\u001b[31m\nb\u001b'],
    );

    expect(run('compare', ...paths)).toEqual(
      listed(
        0,
        ['Removed:', 'c\\u0007', PLAN_ID],
        ['Changed:', 'd\\u001b[32m\\u000ae\\u009b\\u007f', HOME_ID, 'a\\u001b[31m\\u000ab\\u001b'],
      ),
    );
    expect(run('compare', ...paths, '--json')).toEqual({
      ...json,
      stdout: json.stdout.replace('\u009b', '\\u009b').replace('\u007f', '\\u007f'),
    });
  });
});

describe('errors', () => {
  it.each<[string, (path: string) => string[]]>([
    ['no path', () => []],
    ['one path', (path) => [path]],
    ['an empty old path', (path) => ['', path]],
    ['an empty new path', (path) => [path, '']],
    ['three paths', (path) => [path, path, path]],
    ['two paths and an empty one', (path) => [path, path, '']],
    ['two paths and an unknown option', (path) => [path, path, '--jsn']],
    ['one path and an unknown option', (path) => [path, '--jsn']],
    ['an unknown option and one path', (path) => ['--jsn', path]],
  ])('print the help text for %s', (_case, prepare) => {
    const args = prepare(writeFolder(OLD_EXAMPLE));
    const result = { exitCode: 1, stdout: '', stderr: `${usage()}\n` };

    expect(run('compare', ...args)).toEqual(result);
    expect(run('compare', ...args, '--json')).toEqual(result);
  });

  const PROBLEMS: [string, () => string, RegExp][] = [
    [
      'a path that does not exist',
      () => join(writeFolder({}), 'no\npe'),
      /^Cannot inspect .+\\u000ape: it does not exist\n$/,
    ],
    ['an empty folder', () => writeFolder({}), /^No Notion page found in /],
    ['a Markdown export', () => writeFolder({ [`Home ${HOME_ID}.md`]: '' }), /Markdown export/],
    [
      'a damaged ZIP',
      () => {
        const path = newPath('export.zip');
        writeFileSync(path, buildZip(entriesOf(OLD_EXAMPLE)).subarray(0, -1));
        return path;
      },
      /incomplete or damaged, download it again\n$/,
    ],
    [
      'a page in a folder that cannot be read',
      () => {
        const folder = writeFolder(OLD_EXAMPLE);
        chmodSync(join(folder, PLAN), 0);
        return folder;
      },
      /^Cannot read Plan .+\.html: EACCES\n$/,
    ],
    [
      'a page in a ZIP with a wrong CRC-32',
      () => writeZip([...entriesOf({ [HOME]: '' }), { name: PLAN, content: 'x', checksum: 1 }]),
      /incomplete or damaged \(Plan .+\.html\), download it again\n$/,
    ],
  ];

  it.each(PROBLEMS)('are the same as those of pages for %s', (_case, prepare, message) => {
    const bad = prepare();
    const good = writeFolder(OLD_EXAMPLE);
    const result = run('pages', bad);

    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    for (const paths of [
      [bad, good],
      [good, bad],
    ]) {
      expect(run('compare', ...paths)).toEqual(result);
      expect(run('compare', ...paths, '--json')).toEqual(result);
    }
  });

  it.each(PROBLEMS)('are only those of the old export for %s', (_case, prepare) => {
    const bad = prepare();
    const missing = join(writeFolder({}), 'missing');

    expect(run('compare', bad, missing)).toEqual(run('pages', bad));
    expect(run('compare', missing, bad)).toEqual(run('pages', missing));
  });
});

describe('a large page', () => {
  it.each([
    ['100,000 callouts', '<aside class="callout"></aside>'],
    ['100,000 profile pictures that never close', '<span class="user-icon">'],
    ['100,000 profile pictures', '<span class="user-icon">A</span>'],
    ['100,000 comments in one word', 'a<!---->'],
  ])(
    'with %s stays within the CPU time limit',
    (_case, html) => {
      const folder = writeFolder({ [HOME]: html.repeat(100_000) });
      const { result, cpuMs } = measureCpu(() => run('compare', folder, folder));

      expect(cpuMs).toBeLessThan(CPU_LIMIT_MS);
      expect(result).toEqual(listed(1));
    },
    60_000,
  );
});

describe('usage', () => {
  it('lists compare after backlinks, explains the paths and says that compare works', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import backlinks <export.zip>\n  notnote-import row-pages <folder>\n  notnote-import row-pages <export.zip>\n  notnote-import page-parents <folder>\n  notnote-import page-parents <export.zip>\n  notnote-import page-tree <folder>\n  notnote-import page-tree <export.zip>\n  notnote-import missing-pages <folder>\n  notnote-import missing-pages <export.zip>\n  notnote-import placeholders <folder>\n  notnote-import placeholders <export.zip>\n  notnote-import duplicate-titles <folder>\n  notnote-import duplicate-titles <export.zip>\n  notnote-import compare <old> <new>\n  notnote-import compare-parents <old> <new>\n  notnote-import compare-layout <old> <new>\n  notnote-import compare-checksums <old> <new>\n  notnote-import compare-manifest <old> <new>\n  notnote-import compare-content <old> <new>\n  notnote-import compare-formatting <old> <new>\n  notnote-import fidelity <folder>\n  notnote-import fidelity <export.zip>\n  notnote-import manifest <folder>\n  notnote-import manifest <export.zip>\n  notnote-import content <folder>\n  notnote-import content <export.zip>\n  notnote-import formatting <folder>\n  notnote-import formatting <export.zip>\n  notnote-import compare-block-types <old> <new>\n  notnote-import compare-equations <old> <new>\n  notnote-import broken-anchors <folder>\n  notnote-import broken-anchors <export.zip>\n  notnote-import plan ',
    );
    expect(stdout).toContain(
      '\nFor compare, compare-parents, compare-layout, compare-checksums, compare-content, compare-formatting, compare-block-types and compare-equations, <old> and <new> are each a folder or a ZIP file, and the older export comes first.\n',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors or equations to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, missing-pages, placeholders, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors and equations work so far. ',
    );
  });
});
