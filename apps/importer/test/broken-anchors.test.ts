import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, entriesOf, type Files } from './zip-helpers';

const unreadable = vi.hoisted(() => ({ paths: new Set<string>() }));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync: vi.fn((...args: Parameters<typeof fs.readFileSync>) => {
      if (typeof args[0] === 'string' && unreadable.paths.has(args[0])) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return fs.readFileSync(...args);
    }),
  };
});

const H_ID = '11111111111111111111111111111111';
const O_ID = '22222222222222222222222222222222';
const GONE_ID = '33333333333333333333333333333333';
const E_ID = '44444444444444444444444444444444';
const H = `Home ${H_ID}.html`;
const O = `Other ${O_ID}.html`;
const GONE = `Gone ${GONE_ID}.html`;
const E = `Esc ${E_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const TIME_LIMIT_MS = 2000;

const CANONICAL_FILES: Files = {
  [H]:
    `<title>H</title><h2 id="sec"></h2><a name="named"></a><style><a href='#fake'></a></style>` +
    [
      '#sec',
      '#missing',
      '#top',
      '#',
      `${O}#there`,
      `${O}#gone`,
      `${GONE}#x`,
      'https://example.com/#ext',
      '#named',
    ]
      .map((href) => `<a href="${href}">x</a>`)
      .join(''),
  [O]: `<title>O</title><p id="there"></p><a href="${H}#missing">a</a><a href="${H}#sec">b</a>`,
};

const CANONICAL_BROKEN = [
  { page: H, target: H, fragment: 'missing' },
  { page: H, target: O, fragment: 'gone' },
  { page: O, target: H, fragment: 'missing' },
];

const cleanups: (() => void)[] = [];

afterEach(() => {
  unreadable.paths.clear();
  vi.mocked(readFileSync).mockClear();
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newParent(): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-broken-anchors-'));
  cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
  return parent;
}

function writeFolder(files: Files, name = 'export'): string {
  const folder = join(newParent(), name);
  mkdirSync(folder, { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    const file = join(folder, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return folder;
}

function writeZip(bytes: Buffer, name = 'export.zip'): string {
  const path = join(newParent(), name);
  writeFileSync(path, bytes);
  return path;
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

function anchors(hrefs: readonly string[], extra = ''): string {
  return `${extra}${hrefs.map((href) => `<a href="${href}">x</a>`).join('')}`;
}

describe('canonical fixture', () => {
  const containers: Array<[string, () => string, string]> = [
    ['folder', () => writeFolder(CANONICAL_FILES), ''],
    ['plain ZIP', () => writeZip(buildZip(entriesOf(CANONICAL_FILES))), ''],
    [
      'part-ZIP stored',
      () =>
        writeZip(
          buildZip([
            {
              name: PART,
              content: buildZip(entriesOf(CANONICAL_FILES)),
              stored: true,
            },
          ]),
        ),
      `${PART}/`,
    ],
    [
      'part-ZIP deflated',
      () =>
        writeZip(
          buildZip([
            {
              name: PART,
              content: buildZip(entriesOf(CANONICAL_FILES)),
            },
          ]),
        ),
      `${PART}/`,
    ],
  ];

  const expectedFor = (prefix: string) => {
    const broken = CANONICAL_BROKEN.map(({ page, target, fragment }) => ({
      page: `${prefix}${page}`,
      target: `${prefix}${target}`,
      fragment,
    }));
    const text = [
      ...broken.map(
        ({ page, target, fragment }) => `Broken anchor: ${page} -> ${target} #${fragment}`,
      ),
      '',
      'Pages:        2',
      'Links:        8',
      'Broken:       3',
      '',
    ].join('\n');
    return { broken, text };
  };

  it.each(containers)('prints exact text for %s', (_label, makePath, prefix) => {
    const path = makePath();
    expect(run('broken-anchors', path)).toEqual({
      exitCode: 0,
      stdout: expectedFor(prefix).text,
      stderr: '',
    });
    expect(run('broken-anchors', path, '--json').exitCode).toBe(0);
    expect(JSON.parse(run('broken-anchors', path, '--json').stdout)).toEqual({
      pages: 2,
      links: 8,
      broken: expectedFor(prefix).broken,
    });
  });

  it.each(containers)('prints exact --json for %s', (_label, makePath, prefix) => {
    const path = makePath();
    const expected = `${JSON.stringify({ pages: 2, links: 8, broken: expectedFor(prefix).broken }, null, 2)}\n`;
    expect(run('broken-anchors', path, '--json')).toEqual({
      exitCode: 0,
      stdout: expected,
      stderr: '',
    });
  });

  it('prefixes part-ZIP page and target names on relative, same-page and non-page target links', () => {
    const subId = '66666666666666666666666666666666';
    const deepPage = `sub/Deep ${subId}.html`;
    const inner = buildZip(
      entriesOf({
        [deepPage]: anchors([
          `../${O}?q=1#goneHere`,
          `../plain.html#missingInPlain`,
          '?q=1#sameGone',
          '../../outside.html#esc',
        ]),
        [O]: '<p id="ok"></p>',
        'plain.html': '<p>plain</p>',
      }),
    );
    const outer = writeZip(buildZip([{ name: PART, content: inner }]), 'nested-part.zip');
    const result = run('broken-anchors', outer, '--json');
    expect(result).toMatchObject({ exitCode: 0, stderr: '' });
    expect(JSON.parse(result.stdout)).toEqual({
      pages: 2,
      links: 3,
      broken: [
        { page: `${PART}/${deepPage}`, target: `${PART}/${O}`, fragment: 'goneHere' },
        { page: `${PART}/${deepPage}`, target: `${PART}/plain.html`, fragment: 'missingInPlain' },
        { page: `${PART}/${deepPage}`, target: `${PART}/${deepPage}`, fragment: 'sameGone' },
      ],
    });
    expect(result.stdout).not.toContain('outside');
  });

  it('keeps duplicate relative names from two parts and the outer archive distinct', () => {
    const sharedId = '55555555555555555555555555555555';
    const outerId = '77777777777777777777777777777777';
    const sharedPage = `Shared ${sharedId}.html`;
    const outerPage = `Outer ${outerId}.html`;
    const part1 = 'Export-1-Part-1.zip';
    const part2 = 'Export-1-Part-2.zip';
    const outer = writeZip(
      buildZip([
        {
          name: part1,
          content: buildZip(
            entriesOf({
              [sharedPage]: anchors(['plain.html#onlyInPart1', 'plain.html#part1Broken']),
              'plain.html': '<p id="onlyInPart1"></p>',
            }),
          ),
        },
        {
          name: part2,
          content: buildZip(
            entriesOf({
              [sharedPage]: anchors(['plain.html#onlyInPart2', 'plain.html#part2Broken']),
              'plain.html': '<p id="onlyInPart2"></p>',
            }),
          ),
          stored: true,
        },
        { name: 'plain.html', content: '<p id="outerOnly"></p>' },
        { name: outerPage, content: anchors(['plain.html#outerOnly']) },
      ]),
      'two-parts.zip',
    );
    const broken = [
      {
        page: `${part1}/${sharedPage}`,
        target: `${part1}/plain.html`,
        fragment: 'part1Broken',
      },
      {
        page: `${part2}/${sharedPage}`,
        target: `${part2}/plain.html`,
        fragment: 'part2Broken',
      },
    ];
    const expectedJson = `${JSON.stringify({ pages: 3, links: 5, broken }, null, 2)}\n`;
    expect(run('broken-anchors', outer, '--json')).toEqual({
      exitCode: 0,
      stdout: expectedJson,
      stderr: '',
    });
    expect(run('broken-anchors', outer)).toEqual({
      exitCode: 0,
      stdout: [
        `Broken anchor: ${broken[0].page} -> ${broken[0].target} #part1Broken`,
        `Broken anchor: ${broken[1].page} -> ${broken[1].target} #part2Broken`,
        '',
        'Pages:        3',
        'Links:        5',
        'Broken:       2',
        '',
      ].join('\n'),
      stderr: '',
    });
  });

  it('resolves percent-encoded target paths and query strings before #', () => {
    const encodedO = encodeURIComponent(O);
    const folder = writeFolder({
      [H]: `<a href="${encodedO}#gone">a</a><a href="${encodedO}?q=1#there">b</a>`,
      [O]: '<p id="there"></p>',
    });
    const result = run('broken-anchors', folder, '--json');
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      pages: 2,
      links: 2,
      broken: [{ page: H, target: O, fragment: 'gone' }],
    });
  });

  it('exposes listBrokenAnchors returning JSON-serializable results', async () => {
    const { listBrokenAnchors } = await import('../src/broken-anchors');
    const folder = writeFolder(CANONICAL_FILES);
    const result = listBrokenAnchors(folder);
    expect(JSON.parse(JSON.stringify(result))).toEqual({
      pages: 2,
      links: 8,
      broken: CANONICAL_BROKEN,
    });
    expect(result).toEqual(JSON.parse(JSON.stringify(result)));
  });
});

describe('--json placement, zero broken and control characters', () => {
  it('accepts --json before, after, or repeated and rejects it before the command', () => {
    const folder = writeFolder(CANONICAL_FILES);
    const expected = run('broken-anchors', folder, '--json');
    for (const args of [
      ['broken-anchors', '--json', folder],
      ['broken-anchors', '--json', folder, '--json'],
      ['broken-anchors', '--json', '--json', folder, '--json'],
    ]) {
      expect(run(...args)).toEqual(expected);
    }
    expect(run('--json', 'broken-anchors', folder)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `Unknown command: --json\n\n${usage()}\n`,
    });
    expect(run('--help')).toEqual({ exitCode: 0, stdout: `${usage()}\n`, stderr: '' });
  });

  it('prints only totals when nothing is broken', () => {
    const folder = writeFolder({
      [H]: '<p id="ok"></p><a href="#ok">a</a><a href="#top">b</a>',
    });
    expect(run('broken-anchors', folder)).toEqual({
      exitCode: 0,
      stdout: 'Pages:        1\nLinks:        2\nBroken:       0\n',
      stderr: '',
    });
    expect(run('broken-anchors', folder, '--json')).toEqual({
      exitCode: 0,
      stdout: `${JSON.stringify({ pages: 1, links: 2, broken: [] }, null, 2)}\n`,
      stderr: '',
    });
  });

  it('escapes Cc controls in text and JSON without losing them in parsed fragments', () => {
    const folder = writeFolder({
      [H]: anchors(['#x%0Ay', '#z&#10;w', '#%C2%9B', '#%7F']),
    });
    const text = run('broken-anchors', folder);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toBe(
      [
        `Broken anchor: ${H} -> ${H} #x\\u000ay`,
        `Broken anchor: ${H} -> ${H} #z\\u000aw`,
        `Broken anchor: ${H} -> ${H} #\\u007f`,
        `Broken anchor: ${H} -> ${H} #\\u009b`,
        '',
        'Pages:        1',
        'Links:        4',
        'Broken:       4',
        '',
      ].join('\n'),
    );

    const json = run('broken-anchors', folder, '--json');
    expect(json.stdout).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    expect(json.stdout).toContain('\\u009b');
    const parsed = JSON.parse(json.stdout);
    expect(parsed.broken.map((entry: { fragment: string }) => entry.fragment)).toEqual([
      'x\ny',
      'z\nw',
      '\u007f',
      '\u009b',
    ]);
  });
});

describe('tag, attribute, target and fragment rules', () => {
  it('only counts <a> start-tag hrefs and ignores non-hrefs, comments, declarations and raw text', () => {
    const folder = writeFolder({
      [H]: [
        '<!DOCTYPE html>',
        '<!-- <a href="#commentMissing">x</a> -->',
        '<!custom <a href="#declMissing">x</a> >',
        '<script><a href="#scriptMissing">x</a><p id="scriptId"></p></script>',
        '<style><a href="#styleMissing">x</a><p id="fakeStyleId"></p></style>',
        '<title><a href="#titleMissing">x</a></title>',
        '<textarea><a href="#textareaMissing">x</a></textarea>',
        '<link href="#linkMissing">',
        '<area href="#areaMissing">',
        '<use href="#useMissing"></use>',
        '<img src="#srcMissing">',
        '<div href="#divHrefMissing"></div>',
        '</a href="#closingMissing">',
        '<a href="#realMissing">real</a>',
      ].join(''),
    });
    expect(run('broken-anchors', folder, '--json')).toEqual({
      exitCode: 0,
      stdout: `${JSON.stringify(
        {
          pages: 1,
          links: 1,
          broken: [{ page: H, target: H, fragment: 'realMissing' }],
        },
        null,
        2,
      )}\n`,
      stderr: '',
    });
  });

  it('keeps the first href and first id attribute and decodes entities once', () => {
    const folder = writeFolder({
      [H]:
        '<p id="one" id="two"></p><p id="sec"></p>' +
        anchors([
          '#one',
          '#two',
          '#missingFirst',
          '&#35;entityMissing',
          '#&amp;sec',
          '#a&amp;b',
          '#a&amp;b',
        ]).replace('href="#missingFirst"', 'href="#missingFirst" href="#ignoredSecond"'),
    });
    const result = JSON.parse(run('broken-anchors', folder, '--json').stdout);
    expect(result.pages).toBe(1);
    expect(result.links).toBe(6);
    expect(result.broken).toEqual([
      { page: H, target: H, fragment: '&sec' },
      { page: H, target: H, fragment: 'a&b' },
      { page: H, target: H, fragment: 'entityMissing' },
      { page: H, target: H, fragment: 'missingFirst' },
      { page: H, target: H, fragment: 'two' },
    ]);
  });

  it('matches non-empty id on any tag, a name only on <a>, and top case-insensitively', () => {
    const extra = 'plain.html';
    const folder = writeFolder({
      [H]: anchors([
        `${extra}#anyTag`,
        `${extra}#divName`,
        `${extra}#anchorName`,
        '#emptyNamed',
        '#TOP',
        '#Top',
        `${extra}#top`,
        `${extra}#extraFrag`,
        `missing.html#top`,
        '#%3A~%3Atext%3Dencoded',
        '#foo:~:text=mid',
        '#:~:text=skipme',
      ]),
      [extra]: '<div id="anyTag" name="divName"></div><a name="anchorName"></a><a name=""></a>',
    });
    const result = run('broken-anchors', folder, '--json');
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      pages: 1,
      links: 10,
      broken: [
        { page: H, target: H, fragment: ':~:text=encoded' },
        { page: H, target: H, fragment: 'emptyNamed' },
        { page: H, target: H, fragment: 'foo:~:text=mid' },
        { page: H, target: extra, fragment: 'divName' },
        { page: H, target: extra, fragment: 'extraFrag' },
      ],
    });
  });

  it('skips external, protocol-relative, scheme, empty-fragment, text-directive, missing and non-html targets', () => {
    const folder = writeFolder({
      [H]: anchors([
        'plain',
        O,
        '?q=1',
        'https://example.com/#ext',
        'http://example.com/#ext',
        '//example.com/#ext',
        'mailto:a@b#frag',
        'javascript:void#frag',
        'HTTPS://example.com/#ext',
        '#',
        `${O}#`,
        '?q=1#',
        '#:~:text=hello',
        `${O}#:~:text=hello`,
        'missing.html#x',
        'photo.png#x',
      ]),
      [O]: '<p id="ok"></p>',
      'photo.png': 'binary',
    });
    expect(run('broken-anchors', folder, '--json')).toEqual({
      exitCode: 0,
      stdout: `${JSON.stringify({ pages: 2, links: 0, broken: [] }, null, 2)}\n`,
      stderr: '',
    });
  });

  it('treats #id and ?q=1#id as same-page and resolves relative, dotted and NFC paths', () => {
    const subPage = `sub/Deep ${O_ID}.html`;
    const sibling = `sub/Sib ${H_ID}.html`;
    const C_ID = '5'.repeat(32);
    const decomposed = `Cafe\u0301 ${C_ID}.html`;
    const folder = writeFolder({
      [H]: anchors([`sub/Deep%20${O_ID}.html#miss`, `Cafe%CC%81%20${C_ID}.html#missC`]),
      [subPage]: anchors([
        `../Home%20${H_ID}.html#up`,
        '?q=1#sameMiss',
        `./Sib%20${H_ID}.html#sibMiss`,
      ]),
      [sibling]: '',
      [decomposed]: '<p id="café"></p>',
    });
    const result = run('broken-anchors', folder, '--json');
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      pages: 4,
      links: 5,
      broken: [
        { page: H, target: decomposed.normalize('NFC'), fragment: 'missC' },
        { page: H, target: subPage, fragment: 'miss' },
        { page: subPage, target: H, fragment: 'up' },
        { page: subPage, target: subPage, fragment: 'sameMiss' },
        { page: subPage, target: sibling, fragment: 'sibMiss' },
      ],
    });
  });

  it('uses only findPages sources and allows non-page html targets', () => {
    const dbId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const dbHtml = `Tasks ${dbId}.html`;
    const indexHtml = 'index.html';
    const folder = writeFolder({
      [indexHtml]: `<a href="#indexBroken">x</a><p id="ok"></p>`,
      [dbHtml]: `<a href="#dbBroken">x</a>`,
      [`Tasks ${dbId}.csv`]: 'Name\n',
      [H]: `<a href="${indexHtml}#indexBroken">x</a><a href="${indexHtml}#ok">y</a><a href="${dbHtml}#dbBroken">z</a>`,
    });
    expect(JSON.parse(run('broken-anchors', folder, '--json').stdout)).toEqual({
      pages: 1,
      links: 3,
      broken: [
        { page: H, target: dbHtml, fragment: 'dbBroken' },
        { page: H, target: indexHtml, fragment: 'indexBroken' },
      ],
    });
  });

  it('dedupes per source page and sorts broken by code units on page, target, fragment', () => {
    const pA = `A ${H_ID}.html`;
    const pB = `B ${O_ID}.html`;
    const folder = writeFolder({
      [pA]: anchors(['#10', '#2', '#Z', '#a', '#%F0%90%80%80', '#%FF', '#2', '#2']),
      [pB]: anchors(['#2', '#a']),
    });
    const result = JSON.parse(run('broken-anchors', folder, '--json').stdout);
    expect(result.pages).toBe(2);
    expect(result.links).toBe(8);
    expect(result.broken).toEqual([
      { page: pA, target: pA, fragment: '10' },
      { page: pA, target: pA, fragment: '2' },
      { page: pA, target: pA, fragment: 'Z' },
      { page: pA, target: pA, fragment: 'a' },
      { page: pA, target: pA, fragment: '\u{10000}' },
      { page: pA, target: pA, fragment: '\ufffd' },
      { page: pB, target: pB, fragment: '2' },
      { page: pB, target: pB, fragment: 'a' },
    ]);
  });
});

describe('E decoding fixture', () => {
  const E_BROKEN = [
    { page: E, target: E, fragment: ' ' },
    { page: E, target: E, fragment: 'a b' },
    { page: E, target: E, fragment: 'a b%zz' },
    { page: E, target: E, fragment: '\ufffd' },
  ];
  const E_TEXT = [
    `Broken anchor: ${E} -> ${E} # `,
    `Broken anchor: ${E} -> ${E} #a b`,
    `Broken anchor: ${E} -> ${E} #a b%zz`,
    `Broken anchor: ${E} -> ${E} #\ufffd`,
    '',
    'Pages:        1',
    'Links:        5',
    'Broken:       4',
    '',
  ].join('\n');

  it.each([
    ['#a%20b', '#%FF', '#a b', '#%20', '#present%20space', '#a%20b%zz'],
    ['#a b', '#%FF', '#a%20b', '#%20', '#present%20space', '#a%20b%zz'],
  ])('produces exact text and JSON with hrefs %j', (...hrefs) => {
    const folder = writeFolder({
      [E]: `<title>Esc</title><p id="present space">P</p><p id="a%20b">R</p>${anchors(hrefs)}`,
    });
    const text = run('broken-anchors', folder);
    expect(text).toEqual({ exitCode: 0, stdout: E_TEXT, stderr: '' });
    const lines = text.stdout.split('\n');
    expect(lines[0]?.endsWith('# ')).toBe(true);
    expect(lines[3]?.endsWith('\ufffd')).toBe(true);

    const json = run('broken-anchors', folder, '--json');
    expect(json).toEqual({
      exitCode: 0,
      stdout: `${JSON.stringify({ pages: 1, links: 5, broken: E_BROKEN }, null, 2)}\n`,
      stderr: '',
    });
  });

  it('handles lone percent signs, multibyte splits and BOM stripping like TextDecoder', () => {
    const folder = writeFolder({
      [E]: anchors(['#%', '#%2', '#%GG', '#%E2%82', '#%EF%BB%BFtop', `#top`]),
    });
    const parsed = JSON.parse(run('broken-anchors', folder, '--json').stdout);
    expect(parsed.pages).toBe(1);
    expect(parsed.links).toBe(5);
    expect(parsed.broken).toEqual([
      { page: E, target: E, fragment: '%' },
      { page: E, target: E, fragment: '%2' },
      { page: E, target: E, fragment: '%GG' },
      { page: E, target: E, fragment: '\ufffd' },
    ]);
  });
});

describe('privacy, outside paths, bad args and errors', () => {
  it('never prints SECRET from titles, body, non-href attributes, external hrefs or unlinked files', () => {
    const folder = writeFolder({
      [H]:
        '<title>SECRET</title><p data-x="SECRET">SECRET body</p>' +
        '<a href="https://example.com/SECRET?q=SECRET#SECRET">ext</a>' +
        '<a href="#missingHere">local</a>',
      [`Secret ${O_ID}.html`]: '<p>SECRET unlinked</p>',
      'notes.txt': 'SECRET attachment',
    });
    const text = run('broken-anchors', folder);
    const json = run('broken-anchors', folder, '--json');
    for (const out of [text.stdout, text.stderr, json.stdout, json.stderr]) {
      expect(out).not.toContain('SECRET');
    }
    expect(JSON.parse(json.stdout)).toEqual({
      pages: 2,
      links: 1,
      broken: [{ page: H, target: H, fragment: 'missingHere' }],
    });
  });

  it('never reads or prints outside paths for ../../outside.html#x', () => {
    const parent = newParent();
    writeFileSync(join(parent, 'outside.html'), '<p id="x">outside</p>');
    const folder = join(parent, 'export');
    mkdirSync(join(folder, 'sub'), { recursive: true });
    writeFileSync(
      join(folder, H),
      anchors(['../../outside.html#x', '../../outside.html#outsideFrag', '/../../outside.html#x']),
    );
    writeFileSync(join(folder, 'sub', `N ${O_ID}.html`), anchors(['../../outside.html#x']));

    vi.mocked(readFileSync).mockClear();
    for (const args of [
      ['broken-anchors', folder],
      ['broken-anchors', folder, '--json'],
    ]) {
      const result = run(...args);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('outside');
      expect(JSON.parse(run('broken-anchors', folder, '--json').stdout)).toEqual({
        pages: 2,
        links: 0,
        broken: [],
      });
      for (const [arg] of vi.mocked(readFileSync).mock.calls) {
        expect(String(arg).startsWith(folder)).toBe(true);
      }
    }
  });

  it.each([
    ['no arguments', []],
    ['empty path', ['']],
    ['two paths', ['a', 'b']],
    ['extra option after path', ['a', '--jsn']],
    ['option before path', ['--jsn', 'a']],
    ['--check', ['a', '--check']],
    ['--check only', ['--check']],
  ])('rejects bad args: %s with and without --json', (_label, extra) => {
    for (const argv of [
      ['broken-anchors', ...extra],
      ['broken-anchors', '--json', ...extra, '--json'],
    ]) {
      expect(run(...argv)).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `${usage()}\n`,
      });
    }
  });

  it('treats a single-dash argument as a path', () => {
    expect(run('broken-anchors', '-x')).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'Cannot inspect -x: it does not exist\n',
    });
  });

  it('reports exact NotNoteError messages with empty stdout for invalid exports', () => {
    const missing = join(newParent(), 'missing-export');
    const plainFile = join(newParent(), 'plain.txt');
    writeFileSync(plainFile, 'hello');

    const emptyFolder = writeFolder({});
    const mdFolder = writeFolder({
      'Page 0123456789abcdef0123456789abcdef.md': '# md',
    });
    const partOnlyFolder = writeFolder({});
    writeFileSync(join(partOnlyFolder, PART), buildZip(entriesOf({ [H]: '<p>x</p>' })));

    const damagedZip = writeZip(Buffer.from('not a zip at all'));
    const badCrcEntries = entriesOf({ [H]: '<p>x</p>' }).map((entry) => ({
      ...entry,
      checksum: 123,
    }));
    const badCrc = writeZip(buildZip(badCrcEntries), 'crc.zip');

    const damagedInnerCrcZip = writeZip(
      buildZip([{ name: PART, content: buildZip(badCrcEntries) }]),
      'part-crc.zip',
    );
    const damagedPartZip = writeZip(
      buildZip([{ name: PART, content: Buffer.from('broken part bytes') }]),
      'damaged-part.zip',
    );

    const cases: Array<[string, string]> = [
      [missing, `Cannot inspect ${missing}: it does not exist`],
      [plainFile, `Cannot inspect ${plainFile}: it is not a folder`],
      [emptyFolder, `No Notion page found in ${emptyFolder}: no file is named "<title> <id>.html"`],
      [
        mdFolder,
        `No Notion page found in ${mdFolder}: this is a Markdown export, export it from Notion as HTML`,
      ],
      [
        partOnlyFolder,
        `No Notion page found in ${partOnlyFolder}: unzip the Export-...-Part-....zip files first`,
      ],
      [
        damagedZip,
        `Cannot inspect ${damagedZip}: the file is incomplete or damaged, download it again`,
      ],
      [
        badCrc,
        `Cannot inspect ${badCrc}: the file is incomplete or damaged (${H}), download it again`,
      ],
      [
        damagedInnerCrcZip,
        `Cannot inspect ${damagedInnerCrcZip}: the file is incomplete or damaged (${PART}/${H}), download it again`,
      ],
      [
        damagedPartZip,
        `Cannot inspect ${damagedPartZip}: the file is incomplete or damaged (${PART}), download it again`,
      ],
    ];

    for (const [path, message] of cases) {
      for (const args of [
        ['broken-anchors', path],
        ['broken-anchors', '--json', path],
      ]) {
        const result = run(...args);
        expect({ path: args, result }).toEqual({
          path: args,
          result: { exitCode: 1, stdout: '', stderr: `${message}\n` },
        });
      }
    }
  });

  it('wraps unreadable source and shared target pages as EACCES NotNoteError messages', () => {
    const extra = 'shared-extra.html';
    const folder = writeFolder({
      [H]: anchors([`${extra}#frag`]),
      [O]: '<p>x</p>',
      [extra]: '<p id="frag"></p>',
    });

    unreadable.paths.add(join(folder, O));
    for (const args of [
      ['broken-anchors', folder],
      ['broken-anchors', folder, '--json'],
    ]) {
      expect(run(...args)).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `Cannot read ${O}: EACCES\n`,
      });
    }

    unreadable.paths.clear();
    unreadable.paths.add(join(folder, extra));
    for (const args of [
      ['broken-anchors', folder],
      ['broken-anchors', folder, '--json'],
    ]) {
      expect(run(...args)).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `Cannot read ${extra}: EACCES\n`,
      });
    }
  });

  it('resolves top-only target links without reading unreadable or damaged targets', () => {
    const extra = 'shared-extra.html';
    const folder = writeFolder({
      [H]: `<title>H</title>${anchors([`${extra}#top`, `${extra}#TOP`, '#missing'])}`,
      [extra]: '<p>x</p>',
    });
    const extraPath = join(folder, extra);
    unreadable.paths.add(extraPath);

    for (const args of [
      ['broken-anchors', folder, '--json'],
      ['broken-anchors', folder],
    ]) {
      vi.mocked(readFileSync).mockClear();
      const result = run(...args);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      expect(vi.mocked(readFileSync).mock.calls.some(([p]) => p === extraPath)).toBe(false);
    }
    expect(JSON.parse(run('broken-anchors', folder, '--json').stdout)).toEqual({
      pages: 1,
      links: 3,
      broken: [{ page: H, target: H, fragment: 'missing' }],
    });
    unreadable.paths.clear();

    const damagedTargetZip = writeZip(
      buildZip([
        { name: H, content: `<title>H</title>${anchors([`${extra}#top`, `${extra}#TOP`])}` },
        { name: extra, content: '<p>x</p>', checksum: 123 },
      ]),
      'top-only-damaged-target.zip',
    );
    for (const args of [
      ['broken-anchors', damagedTargetZip],
      ['broken-anchors', damagedTargetZip, '--json'],
    ]) {
      expect(run(...args)).toEqual({
        exitCode: 0,
        stdout: expect.any(String),
        stderr: '',
      });
    }
    expect(JSON.parse(run('broken-anchors', damagedTargetZip, '--json').stdout)).toEqual({
      pages: 1,
      links: 2,
      broken: [],
    });
  });
});

describe('performance', () => {
  it('processes 100,000 fragment links under 2,000 ms in text and JSON separately', () => {
    const ids = Array.from({ length: 50_000 }, (_, i) => `<p id="ok${i}"></p>`).join('');
    const links = anchors([
      ...Array.from({ length: 50_000 }, (_, i) => `#ok${i}`),
      ...Array.from({ length: 50_000 }, (_, i) => `#missing${i}`),
    ]);
    const folder = writeFolder({ [H]: `${ids}${links}` });

    const textStart = performance.now();
    const text = run('broken-anchors', folder);
    const textMs = performance.now() - textStart;
    expect(text.exitCode).toBe(0);
    expect(textMs).toBeLessThan(TIME_LIMIT_MS);
    expect(
      text.stdout.endsWith('Pages:        1\nLinks:        100000\nBroken:       50000\n'),
    ).toBe(true);

    const jsonStart = performance.now();
    const json = run('broken-anchors', folder, '--json');
    const jsonMs = performance.now() - jsonStart;
    expect(json.exitCode).toBe(0);
    expect(jsonMs).toBeLessThan(TIME_LIMIT_MS);
    const parsed = JSON.parse(json.stdout);
    expect(parsed.pages).toBe(1);
    expect(parsed.links).toBe(100_000);
    expect(parsed.broken).toHaveLength(50_000);
  });
});

describe('usage', () => {
  it('lists broken-anchors forms after compare-block-types and updates only --json and Only sentences', () => {
    const text = usage();
    expect(text).toContain(
      '  notnote-import compare-block-types <old> <new>\n' +
        '  notnote-import compare-equations <old> <new>\n' +
        '  notnote-import broken-anchors <folder>\n' +
        '  notnote-import broken-anchors <export.zip>\n  notnote-import code-blocks <folder>\n  notnote-import code-blocks <export.zip>\n  notnote-import compare-code-blocks <old> <new>\n' +
        '  notnote-import plan   --source notion --workspace <id>',
    );
    expect(text).toContain(
      'formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks or compare-code-blocks to print the result as JSON.',
    );
    expect(text).toContain(
      'formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far.',
    );
    expect(text).toContain(
      'For compare, compare-parents, compare-layout, compare-checksums, compare-content, compare-formatting, compare-block-types, compare-equations and compare-code-blocks, <old> and <new> are each a folder or a ZIP file, and the older export comes first.',
    );
    expect(text).not.toContain('broken-anchors is experimental');
    expect(text).toContain('compare-content is experimental: its name and output may change.');
    expect(text).toContain('content is experimental: its name and output may change.');
  });

  it('exports resolveLink from inspect', async () => {
    const inspect = await import('../src/inspect');
    expect(typeof inspect.resolveLink).toBe('function');
  });
});
