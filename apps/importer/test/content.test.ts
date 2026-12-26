import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const HOME_ID = '0123456789abcdef0123456789abcdef';
const ROAD_MAP_ID = '99998888777766665555444433332222';
const TASKS_ID = 'aaaabbbbccccddddeeeeffff00001111';
const CALL_ID = '11112222333344445555666677778888';
const HOME = `Home ${HOME_ID}.html`;
const CALL = `Call ${CALL_ID}.html`;
const PART = 'Export-1-Part-1.zip';
const EXPORT_FOLDER = 'Export-01234567-89ab-cdef-0123-456789abcdef';
const EXAMPLE_HTML = '<title>Home</title><p>Welcome</p><a href="https://example.com/a">Link</a>';

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-content-'));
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

function titled(title: string): string {
  return `<!DOCTYPE html><html><head><title>${title}</title></head><body></body></html>`;
}

function printed(value: object, exitCode = 0) {
  return { exitCode, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: '' };
}

function page(title: string, id: string, folder: string, content: unknown[]) {
  return { title, id, folder, content };
}

function line(title: string, id: string, folder?: string): string {
  const place = folder === undefined ? '' : ` (in: ${folder})`;
  return `Page: ${title} -> https://app.notion.com/p/${id}${place}`;
}

function contentOf(html: string): unknown[] {
  const result = run('content', writeFolder({ [HOME]: html }), '--json');
  expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
    exitCode: 0,
    stderr: '',
  });
  const parsed = JSON.parse(result.stdout) as { pages: { content: unknown[] }[] };
  return parsed.pages[0]?.content ?? [];
}

const SHAPES: [string, (files: Files) => string][] = [
  ['a folder', writeFolder],
  ['a ZIP', (files) => writeZip(entriesOf(files))],
  [
    'a ZIP with a part',
    (files) => writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]),
  ],
];

const EXAMPLE_CONTENT = [
  ['text', 'Home'],
  ['text', 'Welcome'],
  ['address', 'https://example.com/a'],
  ['text', 'Link'],
];

const EXAMPLE_TEXT =
  `${line('Home', HOME_ID)}\n` +
  '  Text: Home\n' +
  '  Text: Welcome\n' +
  '  Address: https://example.com/a\n' +
  '  Text: Link\n' +
  '\n' +
  'Pieces:       4\n' +
  'Pages:        1 (including database rows)\n';

describe('the example', () => {
  it.each(SHAPES)('prints the text of every piece, for %s', (_case, write) => {
    expect(run('content', write({ [HOME]: EXAMPLE_HTML }))).toEqual({
      exitCode: 0,
      stdout: EXAMPLE_TEXT,
      stderr: '',
    });
  });

  it.each(SHAPES)('prints the same pieces as JSON, for %s', (_case, write) => {
    expect(run('content', write({ [HOME]: EXAMPLE_HTML }), '--json')).toEqual(
      printed({ pages: [page('Home', HOME_ID, '', EXAMPLE_CONTENT)] }),
    );
  });

  it('accepts --json before, after and twice', () => {
    const folder = writeFolder({ [HOME]: EXAMPLE_HTML });
    const expected = printed({ pages: [page('Home', HOME_ID, '', EXAMPLE_CONTENT)] });

    expect(run('content', '--json', folder)).toEqual(expected);
    expect(run('content', folder, '--json')).toEqual(expected);
    expect(run('content', '--json', folder, '--json')).toEqual(expected);
    expect(run('content', folder, '--json', '--json')).toEqual(expected);
  });

  it.each(SHAPES)('uses the same page headers and Pages total as pages, for %s', (_case, write) => {
    const path = write({ [HOME]: EXAMPLE_HTML, [`Home/${CALL}`]: titled('Call') });
    const contentLines = run('content', path).stdout.trimEnd().split('\n');
    const pagesLines = run('pages', path).stdout.trimEnd().split('\n');

    expect(contentLines.filter((text) => text.startsWith('Page: '))).toEqual(
      pagesLines.filter((text) => text.startsWith('Page: ')),
    );
    expect(contentLines.at(-1)).toBe(pagesLines.at(-1));
  });
});

describe('the page list', () => {
  it.each(SHAPES)('is in the code unit order of the paths, for %s', (_case, write) => {
    const path = write({
      [`\u00e9 ${HOME_ID}.html`]: titled('1'),
      [`b/a ${HOME_ID}.html`]: titled('2'),
      [`b ${HOME_ID}.html`]: titled('3'),
      [`a ${HOME_ID}.html`]: titled('4'),
      [`B ${HOME_ID}.html`]: titled('5'),
      [`b-c/a ${HOME_ID}.html`]: titled('6'),
    });
    const result = run('content', path, '--json');

    expect(result.stderr).toBe('');
    const parsed = JSON.parse(result.stdout) as {
      pages: { title: string; id: string; folder: string; content: unknown[] }[];
    };
    const metadata = parsed.pages.map(({ title, id, folder }) => ({ title, id, folder }));

    expect(metadata).toEqual([
      { title: '5', id: HOME_ID, folder: '' },
      { title: '4', id: HOME_ID, folder: '' },
      { title: '3', id: HOME_ID, folder: '' },
      { title: '6', id: HOME_ID, folder: 'b-c' },
      { title: '2', id: HOME_ID, folder: 'b' },
      { title: '1', id: HOME_ID, folder: '' },
    ]);
    expect(JSON.parse(run('pages', path, '--json').stdout)).toEqual({ pages: metadata });
    expect(parsed.pages[0]?.content).toEqual([['text', '5']]);
  });

  it.each(SHAPES)(
    'leaves out databases, system files and non-page files, for %s',
    (_case, write) => {
      const path = write({
        [HOME]: titled('Home'),
        [`Home/Road map ${ROAD_MAP_ID}.html`]: titled('Road &amp; map'),
        [`Tasks ${TASKS_ID}.csv`]: 'Name\n',
        [`Tasks ${TASKS_ID}.html`]: titled('Tasks'),
        [`Tasks/Call ${CALL_ID}.html`]: titled('Call'),
        'index.html': titled('Sitemap'),
        [`${CALL_ID}.html`]: titled('No name'),
        [`Call ${CALL_ID}.md`]: 'Call',
        'Home/picture.png': '',
        [`__MACOSX/${CALL}`]: titled('Hidden'),
        [`Home/${PART}`]: '',
        '.DS_Store': '',
        'Thumbs.db': '',
      });
      const result = run('content', path, '--json');

      expect(result.stderr).toBe('');
      const parsed = JSON.parse(result.stdout) as {
        pages: { title: string; id: string; folder: string }[];
      };

      expect(parsed.pages.map(({ title, id, folder }) => ({ title, id, folder }))).toEqual([
        { title: 'Home', id: HOME_ID, folder: '' },
        { title: 'Road & map', id: ROAD_MAP_ID, folder: 'Home' },
        { title: 'Call', id: CALL_ID, folder: 'Tasks' },
      ]);
    },
  );

  it('lists duplicate ids once per file, with lower-case ids, upper-case extensions and folders', () => {
    const path = writeFolder({
      [`${EXPORT_FOLDER}/a/${CALL}`]: titled('Call A'),
      [`${EXPORT_FOLDER}/b/Call ${CALL_ID.toUpperCase()}.HTML`]: titled('Call B'),
    });

    expect(run('content', path, '--json')).toEqual(
      printed({
        pages: [
          page('Call A', CALL_ID, 'a', [['text', 'Call A']]),
          page('Call B', CALL_ID, 'b', [['text', 'Call B']]),
        ],
      }),
    );
  });
});

describe('content pieces', () => {
  it('decodes entities in text and addresses', () => {
    expect(
      contentOf(
        '<title>a &amp; b &#38; c &#x26; &lt;d&gt;</title><p>&eacute;</p><a href="https://example.com/a?x=1&amp;y=2">Link</a>',
      ),
    ).toEqual([
      ['text', 'a & b & c & <d>'],
      ['text', '&eacute;'],
      ['address', 'https://example.com/a?x=1&y=2'],
      ['text', 'Link'],
    ]);
  });

  it('skips style, script, link, comments, katex-html and user-icon', () => {
    expect(
      contentOf(
        '<title>Home</title>' +
          '<style>.x{}</style>' +
          '<script>bad()</script>' +
          '<link href="https://example.com/ignored">' +
          '<!-- ignored -->' +
          '<p>Shown</p>' +
          '<span class="katex-html">hidden</span>' +
          '<span class="user-icon">hidden</span>' +
          '<img class="user-icon" src="https://example.com/avatar.png">' +
          '<span>Kept</span>' +
          '<a href="https://file.notion.so/f/plan.pdf?signature=made-up#part">Plan</a>',
      ),
    ).toEqual([
      ['text', 'Home'],
      ['text', 'Shown'],
      ['text', 'Kept'],
      ['address', 'https://file.notion.so/f/plan.pdf'],
      ['text', 'Plan'],
    ]);
  });

  it('prints ticks in document order', () => {
    expect(
      contentOf(
        '<div class="checkbox-on"></div><div class="checkbox-off done"></div><span class="checkbox-on">x</span>',
      ),
    ).toEqual([
      ['tick', 'checkbox-on'],
      ['tick', 'checkbox-off'],
      ['tick', 'checkbox-on'],
      ['text', 'x'],
    ]);
  });

  it('includes title and properties text', () => {
    expect(
      contentOf(
        '<title>Home</title>' +
          '<table class="properties"><tbody><tr class="property-row"><th>Project</th><td>Site</td></tr></tbody></table>' +
          '<div class="page-body"><p>Body</p></div>',
      ),
    ).toEqual([
      ['text', 'Home'],
      ['text', 'Project'],
      ['text', 'Site'],
      ['text', 'Body'],
    ]);
  });

  it('is empty for a page without pieces, in text and JSON', () => {
    const folder = writeFolder({ [HOME]: '' });

    expect(run('content', folder)).toEqual({
      exitCode: 0,
      stdout:
        `${line('Home', HOME_ID)}\n` +
        '\n' +
        'Pieces:       0\n' +
        'Pages:        1 (including database rows)\n',
      stderr: '',
    });
    expect(run('content', folder, '--json')).toEqual(
      printed({ pages: [page('Home', HOME_ID, '', [])] }),
    );
    expect(contentOf('')).toEqual([]);
    expect(contentOf('<script>hidden</script>')).toEqual([]);
  });

  it('prints only the totals for an export with no pages', () => {
    const folder = writeFolder({
      [`Tasks ${TASKS_ID}.csv`]: 'Name\n',
      [`Tasks ${TASKS_ID}.html`]: titled('Tasks'),
    });

    expect(run('content', folder)).toEqual({
      exitCode: 0,
      stdout: 'Pieces:       0\nPages:        0 (including database rows)\n',
      stderr: '',
    });
    expect(run('content', folder, '--json')).toEqual(printed({ pages: [] }));
  });

  it('keeps whitespace pieces and escapes them in text', () => {
    const folder = writeFolder({ [HOME]: '<p>a\nb\tc</p>' });

    expect(run('content', folder)).toEqual({
      exitCode: 0,
      stdout:
        `${line('Home', HOME_ID)}\n` +
        '  Text: a\\u000ab\\u0009c\n' +
        '\n' +
        'Pieces:       1\n' +
        'Pages:        1 (including database rows)\n',
      stderr: '',
    });
    expect(JSON.parse(run('content', folder, '--json').stdout)).toEqual({
      pages: [page('Home', HOME_ID, '', [['text', 'a\nb\tc']])],
    });
  });
});

describe('control characters', () => {
  it('are escaped in text and JSON for titles, folders, text and addresses', () => {
    const folder = writeFolder({
      [`a\u001b/${HOME}`]:
        '<title>t&#27;itle</title><p>a&#7;b</p><a href="https://example.com/&#x9b;">Link</a>',
    });
    const text = run('content', folder);
    const json = run('content', folder, '--json');

    expect(text).toEqual({
      exitCode: 0,
      stdout:
        `${line('t\\u001bitle', HOME_ID, 'a\\u001b')}\n` +
        '  Text: t\\u001bitle\n' +
        '  Text: a\\u0007b\n' +
        '  Address: https://example.com/\\u009b\n' +
        '  Text: Link\n' +
        '\n' +
        'Pieces:       4\n' +
        'Pages:        1 (including database rows)\n',
      stderr: '',
    });
    expect(text.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect({ exitCode: json.exitCode, stderr: json.stderr }).toEqual({ exitCode: 0, stderr: '' });
    expect(JSON.parse(json.stdout)).toEqual({
      pages: [
        page('t\u001bitle', HOME_ID, 'a\u001b', [
          ['text', 't\u001bitle'],
          ['text', 'a\u0007b'],
          ['address', 'https://example.com/\u009b'],
          ['text', 'Link'],
        ]),
      ],
    });
    expect(json.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect(json.stdout).toContain('\\u001b');
    expect(json.stdout).toContain('\\u009b');
  });
});

describe('errors', () => {
  type ErrorCase = [string, () => string[], RegExp];

  const USAGE = /^NotNote importer\n/;

  const CASES: ErrorCase[] = [
    ['no argument', () => [], USAGE],
    ['two arguments', () => ['a', 'b'], USAGE],
    ['an empty path', () => [''], USAGE],
    ['a path and an unknown option', () => [writeFolder({ [HOME]: '' }), '--jsn'], USAGE],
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
        writeFileSync(path, buildZip(entriesOf({ [HOME]: '', [CALL]: '' })).subarray(0, -1));
        return [path];
      },
      /incomplete or damaged, download it again\n$/,
    ],
  ];

  function expectSameError(prepare: () => string[], message: RegExp): void {
    const args = prepare();
    const result = run('content', ...args);

    expect(result).toEqual(run('pages', ...args));
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(run('content', ...args, '--json')).toEqual(result);
    expect(run('content', '--json', ...args)).toEqual(result);
  }

  it.each(CASES)('match pages for %s', (_case, prepare, message) => {
    expectSameError(prepare, message);
  });

  it('name a page in a folder that cannot be read, with and without --json', () => {
    const folder = writeFolder({ [HOME]: titled('Home'), [`Home/${CALL}`]: titled('Call') });
    chmodSync(join(folder, 'Home', CALL), 0);
    const expected = {
      exitCode: 1,
      stdout: '',
      stderr: `Cannot read Home/${CALL}: EACCES\n`,
    };

    expect(run('content', folder)).toEqual(expected);
    expect(run('content', folder, '--json')).toEqual(expected);
    expect(run('content', '--json', folder)).toEqual(expected);
  });

  const damagedCall = { name: CALL, content: titled('SECRET'), checksum: 1 };

  it.each<[string, ZipEntry[], string]>([
    ['a ZIP', [damagedCall], CALL],
    ['a part', [{ name: PART, content: buildZip([damagedCall]) }], `${PART}/${CALL}`],
  ])('name a damaged page in %s, with and without --json', (_case, entries, name) => {
    const path = writeZip([{ name: HOME, content: titled('Home') }, ...entries]);
    const expected = {
      exitCode: 1,
      stdout: '',
      stderr: `Cannot inspect ${path}: the file is incomplete or damaged (${name}), download it again\n`,
    };

    expect(run('content', path)).toEqual(expected);
    expect(run('content', path, '--json')).toEqual(expected);
    expect(run('content', '--json', path)).toEqual(expected);
  });
});

describe('privacy', () => {
  const COMMANDS: [string, boolean][] = [
    ['inspect', false],
    ['pages', false],
    ['databases', false],
    ['data-sources', false],
    ['properties', false],
    ['relations', false],
    ['attachments', false],
    ['checksums', false],
    ['embeds', false],
    ['people', false],
    ['blocks', false],
    ['backlinks', false],
    ['row-pages', false],
    ['page-parents', false],
    ['page-tree', false],
    ['duplicate-titles', false],
    ['compare', true],
    ['compare-parents', true],
    ['compare-layout', true],
    ['compare-checksums', true],
    ['compare-manifest', true],
    ['compare-content', true],
    ['fidelity', false],
    ['manifest', false],
    ['content', false],
  ];

  it('prints page content only from content and compare-content', () => {
    const folder = writeFolder({
      [HOME]:
        '<title>Home</title><body><p>SECRET</p><a href="https://example.com/SECRET">SECRET</a></body>',
      [`Tasks ${TASKS_ID}.csv`]: 'Name\nSECRET\n',
      [`Tasks ${TASKS_ID}.html`]: titled('Tasks'),
      [`Tasks/Call ${CALL_ID}.html`]: '<title>Call</title><p>SECRET</p>',
      'photo.png': 'SECRET',
    });
    const changed = writeFolder({
      [HOME]:
        '<title>Home</title><body><p>Public</p><a href="https://example.com/Public">Public</a></body>',
      [`Tasks ${TASKS_ID}.csv`]: 'Name\nPublic\n',
      [`Tasks ${TASKS_ID}.html`]: titled('Tasks'),
      [`Tasks/Call ${CALL_ID}.html`]: '<title>Call</title><p>Public</p>',
      'photo.png': 'Public',
    });

    for (const [command, twoPaths] of COMMANDS) {
      const args =
        command === 'compare-content' ? [folder, changed] : twoPaths ? [folder, folder] : [folder];
      for (const flags of [[], ['--json']]) {
        const result = run(command, ...flags, ...args);

        expect(result.exitCode).toBe(0);
        if (command === 'content' || command === 'compare-content') {
          expect(result.stdout).toContain('SECRET');
        } else {
          expect(result.stdout).not.toContain('SECRET');
          expect(result.stderr).not.toContain('SECRET');
        }
      }
    }
  });
});

describe('hostile input', () => {
  it('yields plain text and JSON pieces, never skipped markup', () => {
    const html = [
      '<title>Home</title>',
      '<script>SECRET_SCRIPT</script>',
      '<style>SECRET_STYLE</style>',
      '<link href="https://example.com/SECRET_LINK">',
      '<!-- SECRET_COMMENT -->',
      '<p>Safe text &amp; more</p>',
      '<div class="checkbox-on">Done</div>',
      '<a href="https://example.com/a?x=1&amp;y=2">Link</a>',
      '<p <b>malformed</p>',
    ].join('');
    const folder = writeFolder({ [HOME]: html });
    const expectedContent = [
      ['text', 'Home'],
      ['text', 'Safe text & more'],
      ['tick', 'checkbox-on'],
      ['text', 'Done'],
      ['address', 'https://example.com/a?x=1&y=2'],
      ['text', 'Link'],
      ['text', 'malformed'],
    ];
    const text = run('content', folder);

    expect(text.exitCode).toBe(0);
    expect(text.stderr).toBe('');
    expect(text.stdout).toContain('  Text: Safe text & more\n');
    expect(text.stdout).toContain('  Text: malformed\n');
    for (const secret of ['SECRET_SCRIPT', 'SECRET_STYLE', 'SECRET_LINK', 'SECRET_COMMENT']) {
      expect(text.stdout).not.toContain(secret);
    }
    for (const markup of ['<script', '<style', '<link', '<!--', '<b']) {
      expect(text.stdout).not.toContain(markup);
    }
    expect(run('content', folder, '--json')).toEqual(
      printed({ pages: [page('Home', HOME_ID, '', expectedContent)] }),
    );
  });
});

describe('usage', () => {
  it('lists both forms, both sentences and the experimental note', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import manifest <export.zip>\n' +
        '  notnote-import content <folder>\n' +
        '  notnote-import content <export.zip>\n  notnote-import formatting <folder>\n  notnote-import formatting <export.zip>\n  notnote-import compare-block-types <old> <new>\n  notnote-import compare-equations <old> <new>\n  notnote-import broken-anchors <folder>\n  notnote-import broken-anchors <export.zip>\n  notnote-import code-blocks <folder>\n  notnote-import code-blocks <export.zip>\n  notnote-import compare-code-blocks <old> <new>\n' +
        '  notnote-import plan   --source notion --workspace <id>\n',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks or compare-code-blocks to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\ncompare-content is experimental: its name and output may change.\n\ncontent is experimental: its name and output may change.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. ',
    );
  });
});
