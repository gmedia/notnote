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

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newPath(name: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-formatting-'));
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

interface ColorCount {
  name: string;
  count: number;
}

interface Formatting {
  bold: number;
  italic: number;
  strikethrough: number;
  underline: number;
  code: number;
  colors: ColorCount[];
}

function formatting(partial: Partial<Formatting> = {}): Formatting {
  return {
    bold: 0,
    italic: 0,
    strikethrough: 0,
    underline: 0,
    code: 0,
    colors: [],
    ...partial,
  };
}

function page(title: string, id: string, folder: string, counts: Formatting) {
  return { title, id, folder, formatting: counts };
}

function line(title: string, id: string, folder?: string): string {
  const place = folder === undefined ? '' : ` (in: ${folder})`;
  return `Page: ${title} -> https://app.notion.com/p/${id}${place}`;
}

function formattingOf(html: string): Formatting {
  const result = run('formatting', writeFolder({ [HOME]: html }), '--json');
  expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
    exitCode: 0,
    stderr: '',
  });
  const parsed = JSON.parse(result.stdout) as { pages: { formatting: Formatting }[] };
  return parsed.pages[0]?.formatting ?? formatting();
}

const SHAPES: [string, (files: Files) => string][] = [
  ['a folder', writeFolder],
  ['a ZIP', (files) => writeZip(entriesOf(files))],
  [
    'a ZIP with a part',
    (files) => writeZip([{ name: PART, content: buildZip(entriesOf(files)), stored: true }]),
  ],
];

const EXAMPLE_HTML =
  '<title>Home</title>' +
  '<p><strong>B</strong><em>I</em><s>S</s><del>D</del><u>U</u><code>C</code>' +
  '<mark class="highlight-pink">P</mark><span data-color="blue">Blue</span></p>';

const EXAMPLE_FORMATTING = formatting({
  bold: 1,
  italic: 1,
  strikethrough: 2,
  underline: 1,
  code: 1,
  colors: [
    { name: 'blue', count: 1 },
    { name: 'pink', count: 1 },
  ],
});

const EXAMPLE_TEXT =
  `${line('Home', HOME_ID)}\n` +
  '  Bold: 1\n' +
  '  Italic: 1\n' +
  '  Strikethrough: 2\n' +
  '  Underline: 1\n' +
  '  Code: 1\n' +
  '  Color blue: 1\n' +
  '  Color pink: 1\n' +
  '\n' +
  'Formatting:   8\n' +
  'Pages:        1 of 1\n';

describe('the example', () => {
  it.each(SHAPES)('prints the exact text for %s', (_case, write) => {
    expect(run('formatting', write({ [HOME]: EXAMPLE_HTML }))).toEqual({
      exitCode: 0,
      stdout: EXAMPLE_TEXT,
      stderr: '',
    });
  });

  it.each(SHAPES)('prints the exact JSON for %s', (_case, write) => {
    expect(run('formatting', write({ [HOME]: EXAMPLE_HTML }), '--json')).toEqual(
      printed({ pages: [page('Home', HOME_ID, '', EXAMPLE_FORMATTING)] }),
    );
  });

  it('accepts --json before, after and twice', () => {
    const folder = writeFolder({ [HOME]: EXAMPLE_HTML });
    const expected = printed({ pages: [page('Home', HOME_ID, '', EXAMPLE_FORMATTING)] });

    expect(run('formatting', '--json', folder)).toEqual(expected);
    expect(run('formatting', folder, '--json')).toEqual(expected);
    expect(run('formatting', '--json', folder, '--json')).toEqual(expected);
    expect(run('formatting', folder, '--json', '--json')).toEqual(expected);
  });

  it('prints page, formatting and color keys in order', () => {
    const result = run('formatting', writeFolder({ [HOME]: EXAMPLE_HTML }), '--json');
    const keys = [
      ...result.stdout.matchAll(
        /^\s+"(title|id|folder|formatting|bold|italic|strikethrough|underline|code|colors|name|count)":/gm,
      ),
    ].map(([, key]) => key);

    expect(keys).toEqual([
      'title',
      'id',
      'folder',
      'formatting',
      'bold',
      'italic',
      'strikethrough',
      'underline',
      'code',
      'colors',
      'name',
      'count',
      'name',
      'count',
    ]);
  });
});

describe('the page list', () => {
  it.each(SHAPES)('is in code unit order of the paths, for %s', (_case, write) => {
    const path = write({
      [`\u00e9 ${HOME_ID}.html`]: titled('1') + '<strong>x</strong>',
      [`b/a ${HOME_ID}.html`]: titled('2') + '<strong>x</strong>',
      [`b ${HOME_ID}.html`]: titled('3') + '<strong>x</strong>',
      [`a ${HOME_ID}.html`]: titled('4') + '<strong>x</strong>',
      [`B ${HOME_ID}.html`]: titled('5') + '<strong>x</strong>',
      [`b-c/a ${HOME_ID}.html`]: titled('6') + '<strong>x</strong>',
    });
    const result = run('formatting', path, '--json');

    expect(result.stderr).toBe('');
    const parsed = JSON.parse(result.stdout) as {
      pages: { title: string; id: string; folder: string; formatting: Formatting }[];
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
    expect(parsed.pages[0]?.formatting).toEqual(formatting({ bold: 1 }));
  });

  it('prints pages in order with folders and no blank line between page blocks', () => {
    const folder = writeFolder({
      [HOME]: titled('Home') + '<strong>x</strong>',
      [`Home/${CALL}`]: titled('Call') + '<em>y</em>',
    });

    expect(run('formatting', folder)).toEqual({
      exitCode: 0,
      stdout:
        `${line('Home', HOME_ID)}\n` +
        '  Bold: 1\n' +
        `${line('Call', CALL_ID, 'Home')}\n` +
        '  Italic: 1\n' +
        '\n' +
        'Formatting:   2\n' +
        'Pages:        2 of 2\n',
      stderr: '',
    });
  });

  it.each(SHAPES)(
    'leaves out databases, system files and non-page files, for %s',
    (_case, write) => {
      const path = write({
        [HOME]: titled('Home') + '<strong>x</strong>',
        [`Home/Road map ${ROAD_MAP_ID}.html`]: titled('Road &amp; map') + '<em>x</em>',
        [`Tasks ${TASKS_ID}.csv`]: 'Name\n',
        [`Tasks ${TASKS_ID}.html`]: titled('Tasks') + '<strong>x</strong>',
        [`Tasks/Call ${CALL_ID}.html`]: titled('Call') + '<u>x</u>',
        'index.html': titled('Sitemap') + '<strong>x</strong>',
        [`${CALL_ID}.html`]: titled('No name') + '<strong>x</strong>',
        [`Call ${CALL_ID}.md`]: 'Call <strong>x</strong>',
        'Home/picture.png': '<strong>x</strong>',
        [`__MACOSX/${CALL}`]: titled('Hidden') + '<strong>x</strong>',
        [`Home/${PART}`]: '',
        '.DS_Store': '',
        'Thumbs.db': '',
      });
      const result = run('formatting', path, '--json');

      expect(result.stderr).toBe('');
      const parsed = JSON.parse(result.stdout) as {
        pages: { title: string; id: string; folder: string }[];
      };

      expect(parsed.pages.map(({ title, id, folder }) => ({ title, id, folder }))).toEqual([
        { title: 'Home', id: HOME_ID, folder: '' },
        { title: 'Road & map', id: ROAD_MAP_ID, folder: 'Home' },
        { title: 'Call', id: CALL_ID, folder: 'Tasks' },
      ]);
      expect(run('formatting', path).stdout).toContain('Pages:        3 of 3\n');
    },
  );

  it('lists duplicate ids once per file, with lower-case ids, upper-case extensions and folders', () => {
    const path = writeFolder({
      [`${EXPORT_FOLDER}/a/${CALL}`]: titled('Call A') + '<strong>x</strong>',
      [`${EXPORT_FOLDER}/b/Call ${CALL_ID.toUpperCase()}.HTML`]: titled('Call B') + '<em>x</em>',
    });

    expect(run('formatting', path, '--json')).toEqual(
      printed({
        pages: [
          page('Call A', CALL_ID, 'a', formatting({ bold: 1 })),
          page('Call B', CALL_ID, 'b', formatting({ italic: 1 })),
        ],
      }),
    );
  });

  it.each(SHAPES)(
    'lists only pages with formatting but counts every page read, for %s',
    (_case, write) => {
      const path = write({
        [HOME]: titled('Home') + '<strong>x</strong>',
        [`Call ${CALL_ID}.html`]: titled('Call') + '<p>plain</p>',
        [`Road ${ROAD_MAP_ID}.html`]: titled('Road') + '<mark class="highlight-default">x</mark>',
      });

      expect(run('formatting', path)).toEqual({
        exitCode: 0,
        stdout:
          `${line('Home', HOME_ID)}\n` +
          '  Bold: 1\n' +
          '\n' +
          'Formatting:   1\n' +
          'Pages:        1 of 3\n',
        stderr: '',
      });
      expect(run('formatting', path, '--json')).toEqual(
        printed({ pages: [page('Home', HOME_ID, '', formatting({ bold: 1 }))] }),
      );
    },
  );

  it('prints exactly the zero totals with no blank line when no page has formatting', () => {
    const folder = writeFolder({ [HOME]: titled('Home') + '<p>plain</p>' });

    expect(run('formatting', folder)).toEqual({
      exitCode: 0,
      stdout: 'Formatting:   0\nPages:        0 of 1\n',
      stderr: '',
    });
    expect(run('formatting', folder, '--json')).toEqual({
      exitCode: 0,
      stdout: '{\n  "pages": []\n}\n',
      stderr: '',
    });
  });

  it('prints zero of zero for an export with no pages', () => {
    const folder = writeFolder({
      [`Tasks ${TASKS_ID}.csv`]: 'Name\n',
      [`Tasks ${TASKS_ID}.html`]: titled('Tasks') + '<strong>x</strong>',
    });

    expect(run('formatting', folder)).toEqual({
      exitCode: 0,
      stdout: 'Formatting:   0\nPages:        0 of 0\n',
      stderr: '',
    });
    expect(run('formatting', folder, '--json')).toEqual({
      exitCode: 0,
      stdout: '{\n  "pages": []\n}\n',
      stderr: '',
    });
  });
});

describe('counting', () => {
  it.each([
    ['strong', 'bold'],
    ['em', 'italic'],
    ['s', 'strikethrough'],
    ['del', 'strikethrough'],
    ['u', 'underline'],
    ['code', 'code'],
  ])('counts <%s> as %s', (tag, mark) => {
    expect(formattingOf(`<${tag}>x</${tag}>`)).toEqual(formatting({ [mark]: 1 }));
  });

  it('matches tag and attribute names case-insensitively', () => {
    expect(
      formattingOf('<STRONG>x</STRONG><Em>y</Em><MARK CLASS="highlight-pink">z</MARK>'),
    ).toEqual(formatting({ bold: 1, italic: 1, colors: [{ name: 'pink', count: 1 }] }));
  });

  it('counts nested, adjacent and self-closing start tags separately', () => {
    expect(
      formattingOf(
        '<strong><strong>x</strong></strong><strong>y</strong><em><em>z</em></em><u/><code/>',
      ),
    ).toEqual(formatting({ bold: 3, italic: 2, underline: 1, code: 1 }));
  });

  it('ignores b, i, ins, a and br tags but scans their children', () => {
    expect(
      formattingOf(
        '<b><strong>x</strong></b><i>y</i><ins>z</ins><a href="/x"><em>w</em></a><br><u>v</u>',
      ),
    ).toEqual(formatting({ bold: 1, italic: 1, underline: 1 }));
  });

  it('ignores comments, declarations and the contents of style, script, title and textarea', () => {
    const html = [
      '<!DOCTYPE html>',
      '<!-- <strong>comment</strong> -->',
      '<style><em>style</em></style>',
      '<script><u>script</u></script>',
      '<title><s>title</s></title>',
      '<textarea><del>textarea</del></textarea>',
      '<code>kept</code>',
    ].join('');

    expect(formattingOf(html)).toEqual(formatting({ code: 1 }));
  });

  it('ignores a paired link element and continues after an unpaired link tag', () => {
    expect(formattingOf('<link rel="stylesheet"><strong>kept</strong>')).toEqual(
      formatting({ bold: 1 }),
    );
    expect(
      formattingOf('<link href="x"><em>ignored</em><u>ignored</u></link><code>kept</code>'),
    ).toEqual(formatting({ code: 1 }));
  });

  it('ignores everything inside pre, handles nesting and self-closing forms', () => {
    expect(
      formattingOf(
        '<pre><strong>x</strong><mark class="highlight-pink">y</mark></pre><em>kept</em>',
      ),
    ).toEqual(formatting({ italic: 1 }));
    expect(formattingOf('<pre><pre></pre><strong>still ignored</strong></pre><u>kept</u>')).toEqual(
      formatting({ underline: 1 }),
    );
    expect(formattingOf('<pre/><strong>kept</strong>')).toEqual(formatting({ bold: 1 }));
    expect(formattingOf('<pre/ ><strong>ignored</strong></pre><em>kept</em>')).toEqual(
      formatting({ italic: 1 }),
    );
  });

  it('follows the scanner for malformed markup without repairing it', () => {
    expect(formattingOf('<p <b>malformed</p><strong>x</strong>')).toEqual(formatting({ bold: 1 }));
    expect(formattingOf('<strong>x</strong><em')).toEqual(formatting({ bold: 1 }));
  });
});

describe('colors', () => {
  it.each<[string, string, ColorCount[]]>([
    ['a mark class', '<mark class="highlight-pink">a</mark>', [{ name: 'pink', count: 1 }]],
    [
      'the first highlight token on a mark',
      '<mark class="note highlight-red highlight-blue">a</mark>',
      [{ name: 'red', count: 1 }],
    ],
    [
      'mark class entities decoded before splitting',
      '<mark class="highlight-&#112;ink">a</mark>',
      [{ name: 'pink', count: 1 }],
    ],
    [
      'mark class entity whitespace splitting tokens',
      '<mark class="highlight-a&#32;b">a</mark>',
      [{ name: 'a', count: 1 }],
    ],
    [
      'mark class entities decoded once',
      '<mark class="highlight-a&amp;lt;b">a</mark>',
      [{ name: 'a&lt;b', count: 1 }],
    ],
    [
      'ampersands in a mark class',
      '<mark class="highlight-a&amp;b">a</mark>',
      [{ name: 'a&b', count: 1 }],
    ],
    [
      'non-breaking space not splitting mark tokens',
      '<mark class="highlight-pink\u00a0highlight-blue">a</mark>',
      [{ name: 'pink\u00a0highlight-blue', count: 1 }],
    ],
    [
      'the first duplicate class attribute on a mark',
      '<mark class="highlight-pink" class="highlight-blue">a</mark>',
      [{ name: 'pink', count: 1 }],
    ],
    ['data-color ignored on a mark', '<mark data-color="red">a</mark>', []],
    ['highlight prefix matched case-sensitively', '<mark class="Highlight-pink">a</mark>', []],
    [
      'unknown mark color case preserved',
      '<mark class="highlight-Pink">a</mark>',
      [{ name: 'Pink', count: 1 }],
    ],
    ['default mark color suppressed', '<mark class="highlight-default">a</mark>', []],
    [
      'default_background mark color suppressed',
      '<mark class="highlight-default_background">a</mark>',
      [],
    ],
    ['empty mark color suppressed', '<mark class="highlight-">a</mark>', []],
    [
      'later highlight tokens ignored after a suppressed first one',
      '<mark class="highlight- highlight-pink">a</mark>',
      [],
    ],
    [
      'later highlight tokens ignored after default',
      '<mark class="highlight-default highlight-pink">a</mark>',
      [],
    ],
    ['a span data-color', '<span data-color="red">a</span>', [{ name: 'red', count: 1 }]],
    [
      'span data-color entities decoded',
      '<span data-color="re&#100;">a</span>',
      [{ name: 'red', count: 1 }],
    ],
    [
      'the first duplicate data-color attribute',
      '<span data-color="red" data-color="blue">a</span>',
      [{ name: 'red', count: 1 }],
    ],
    ['a boolean data-color suppressed', '<span data-color>a</span>', []],
    ['highlight class ignored on a span', '<span class="highlight-pink">a</span>', []],
    ['default span color suppressed', '<span data-color="default">a</span>', []],
    [
      'default_background span color suppressed',
      '<span data-color="default_background">a</span>',
      [],
    ],
    ['empty span color suppressed', '<span data-color="">a</span>', []],
    ['data-color ignored on other tags', '<strong data-color="red">a</strong>', []],
    [
      'nested spans counting each color',
      '<span data-color="red"><span data-color="blue">a</span></span>',
      [
        { name: 'blue', count: 1 },
        { name: 'red', count: 1 },
      ],
    ],
    [
      'nested mark and span counting each color',
      '<mark class="highlight-pink"><span data-color="blue">a</span></mark>',
      [
        { name: 'blue', count: 1 },
        { name: 'pink', count: 1 },
      ],
    ],
    [
      'exact color names kept distinct',
      '<mark class="highlight-Pink">a</mark><span data-color="pink">b</span>',
      [
        { name: 'Pink', count: 1 },
        { name: 'pink', count: 1 },
      ],
    ],
    [
      'exact color names aggregated',
      '<mark class="highlight-pink">a</mark><span data-color="pink">b</span>',
      [{ name: 'pink', count: 2 }],
    ],
  ])('reads %s', (_case, html, colors) => {
    expect(formattingOf(html).colors).toEqual(colors);
  });

  it('sorts colors by UTF-16 code unit and aggregates exact names', () => {
    const html = [
      '<mark class="highlight-b">',
      '<mark class="highlight-A">',
      '<mark class="highlight-aa">',
      '<mark class="highlight-B">',
      '<mark class="highlight-a">',
      '<mark class="highlight-\u00e9">',
      '<mark class="highlight-A">',
    ].join('');

    expect(formattingOf(html).colors).toEqual([
      { name: 'A', count: 2 },
      { name: 'B', count: 1 },
      { name: 'a', count: 1 },
      { name: 'aa', count: 1 },
      { name: 'b', count: 1 },
      { name: '\u00e9', count: 1 },
    ]);
  });

  it('lists a color-only page with zero mark defaults in JSON and only the color in text', () => {
    const folder = writeFolder({ [HOME]: titled('Home') + '<span data-color="pink">x</span>' });

    expect(run('formatting', folder)).toEqual({
      exitCode: 0,
      stdout:
        `${line('Home', HOME_ID)}\n` +
        '  Color pink: 1\n' +
        '\n' +
        'Formatting:   1\n' +
        'Pages:        1 of 1\n',
      stderr: '',
    });
    expect(run('formatting', folder, '--json')).toEqual(
      printed({
        pages: [page('Home', HOME_ID, '', formatting({ colors: [{ name: 'pink', count: 1 }] }))],
      }),
    );
  });
});

describe('control characters', () => {
  it('are escaped in exact text and JSON for titles, folders and color names', () => {
    const folder = writeFolder({
      [`a\u001b/${HOME}`]:
        '<title>t&#27;itle</title><mark class="highlight-c&#x1b;olor&#x9b;">x</mark>',
    });
    const text = run('formatting', folder);
    const json = run('formatting', folder, '--json');

    expect(text).toEqual({
      exitCode: 0,
      stdout:
        `Page: t\\u001bitle -> https://app.notion.com/p/${HOME_ID} (in: a\\u001b)\n` +
        '  Color c\\u001bolor\\u009b: 1\n' +
        '\n' +
        'Formatting:   1\n' +
        'Pages:        1 of 1\n',
      stderr: '',
    });
    expect(text.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);

    const expectedJson =
      '{\n' +
      '  "pages": [\n' +
      '    {\n' +
      '      "title": "t\\u001bitle",\n' +
      `      "id": "${HOME_ID}",\n` +
      '      "folder": "a\\u001b",\n' +
      '      "formatting": {\n' +
      '        "bold": 0,\n' +
      '        "italic": 0,\n' +
      '        "strikethrough": 0,\n' +
      '        "underline": 0,\n' +
      '        "code": 0,\n' +
      '        "colors": [\n' +
      '          {\n' +
      '            "name": "c\\u001bolor\\u009b",\n' +
      '            "count": 1\n' +
      '          }\n' +
      '        ]\n' +
      '      }\n' +
      '    }\n' +
      '  ]\n' +
      '}\n';

    expect(json).toEqual({ exitCode: 0, stdout: expectedJson, stderr: '' });
    expect(json.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect(JSON.parse(json.stdout)).toEqual({
      pages: [
        page(
          't\u001bitle',
          HOME_ID,
          'a\u001b',
          formatting({ colors: [{ name: 'c\u001bolor\u009b', count: 1 }] }),
        ),
      ],
    });
  });
});

describe('privacy', () => {
  it('never prints SECRET from body text, links, attributes or attachments, but counts pink', () => {
    const folder = writeFolder({
      [HOME]:
        '<title>Home</title><body>' +
        '<p>SECRET</p>' +
        '<a href="https://example.com/SECRET">SECRET</a>' +
        '<span title="SECRET" id="SECRET" class="SECRET">SECRET</span>' +
        '<img alt="SECRET" src="SECRET.png">' +
        '<mark class="highlight-pink SECRET">x</mark>' +
        '<span data-color="pink" id="SECRET">y</span>' +
        '</body>',
      'SECRET.png': 'SECRET',
    });

    for (const flags of [[], ['--json'], ['--json', '--json']]) {
      const result = run('formatting', ...flags, folder);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).not.toContain('SECRET');
      expect(result.stderr).not.toContain('SECRET');
      if (flags.length > 0) {
        expect(result.stdout).toContain('"name": "pink"');
        expect(result.stdout).toContain('"count": 2');
      } else {
        expect(result.stdout).toContain('  Color pink: 2\n');
      }
    }
  });

  it('prints an unknown color name such as SECRET_COLOR exactly', () => {
    const folder = writeFolder({
      [HOME]: titled('Home') + '<mark class="highlight-SECRET_COLOR">x</mark>',
    });

    expect(run('formatting', folder)).toEqual({
      exitCode: 0,
      stdout:
        `${line('Home', HOME_ID)}\n` +
        '  Color SECRET_COLOR: 1\n' +
        '\n' +
        'Formatting:   1\n' +
        'Pages:        1 of 1\n',
      stderr: '',
    });
    expect(run('formatting', folder, '--json')).toEqual(
      printed({
        pages: [
          page('Home', HOME_ID, '', formatting({ colors: [{ name: 'SECRET_COLOR', count: 1 }] })),
        ],
      }),
    );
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
    const result = run('formatting', ...args);

    expect(result).toEqual(run('content', ...args));
    expect(result).toEqual(run('pages', ...args));
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: expect.stringMatching(message) });
    expect(run('formatting', ...args, '--json')).toEqual(result);
    expect(run('formatting', '--json', ...args)).toEqual(result);
  }

  it.each(CASES)('match content and pages for %s', (_case, prepare, message) => {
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

    expect(run('formatting', folder)).toEqual(expected);
    expect(run('formatting', folder, '--json')).toEqual(expected);
    expect(run('formatting', '--json', folder)).toEqual(expected);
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

    expect(run('formatting', path)).toEqual(expected);
    expect(run('formatting', path, '--json')).toEqual(expected);
    expect(run('formatting', '--json', path)).toEqual(expected);
  });
});

describe('performance', () => {
  it('handles a page with 100,000 formatting tags in under two seconds', () => {
    const folder = writeFolder({
      [HOME]: titled('Home') + '<strong>x</strong>'.repeat(100_000),
    });
    const startedAt = performance.now();
    const result = run('formatting', folder);

    expect(performance.now() - startedAt).toBeLessThan(2000);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('  Bold: 100000\n');
    expect(result.stdout).toContain('\nFormatting:   100000\nPages:        1 of 1\n');
  });
});

describe('usage', () => {
  it('lists both forms after content and both sentences without an experimental note', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import content <folder>\n' +
        '  notnote-import content <export.zip>\n' +
        '  notnote-import formatting <folder>\n' +
        '  notnote-import formatting <export.zip>\n  notnote-import compare-block-types <old> <new>\n  notnote-import compare-equations <old> <new>\n  notnote-import broken-anchors <folder>\n  notnote-import broken-anchors <export.zip>\n  notnote-import code-blocks <folder>\n  notnote-import code-blocks <export.zip>\n  notnote-import compare-code-blocks <old> <new>\n' +
        '  notnote-import plan   --source notion --workspace <id>\n',
    );
    expect(stdout).toContain(
      '\nAdd --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks or compare-code-blocks to print the result as JSON.\n',
    );
    expect(stdout).toContain(
      '\nOnly inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, compare-formatting, fidelity, manifest, content, formatting, compare-block-types, compare-equations, broken-anchors, equations, code-blocks and compare-code-blocks work so far. ',
    );
    expect(stdout).not.toContain('formatting is experimental');
  });
});
