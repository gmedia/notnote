import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, usage } from '../src/cli';
import { listEquations } from '../src/equations';
import { findContent, findEquations, type Equation } from '../src/links';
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
  const parent = mkdtempSync(join(tmpdir(), 'notnote-equations-'));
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

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function blockLatex(latex: string): string {
  return `<figure class="equation"><annotation encoding="application/x-tex">${escapeHtml(latex)}</annotation></figure>`;
}

function inlineLatex(latex: string): string {
  return `<span class="notion-text-equation-token"><annotation encoding="application/x-tex">${escapeHtml(latex)}</annotation></span>`;
}

function block(latex: string): Equation {
  return { kind: 'block', latex };
}

function inline(latex: string): Equation {
  return { kind: 'inline', latex };
}

function page(title: string, id: string, folder: string, equations: Equation[]) {
  return { title, id, folder, equations };
}

function line(title: string, id: string, folder = ''): string {
  const place = folder === '' ? '' : ` (in: ${folder})`;
  return `Page: ${title} -> https://app.notion.com/p/${id}${place}`;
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
  blockLatex('E = mc^2') +
  '<p>before ' +
  inlineLatex('x = a\\#b') +
  ' after</p>';

const EXAMPLE_TEXT =
  `${line('Home', HOME_ID)}\n` +
  '  Block equation: E = mc^2\n' +
  '  Inline equation: x = a\\#b\n' +
  '\n' +
  'Equations:    2 (block: 1, inline: 1)\n' +
  'Pages:        1 of 1\n';

describe('the example', () => {
  it.each(SHAPES)('prints the exact text for %s', (_case, write) => {
    expect(run('equations', write({ [HOME]: EXAMPLE_HTML }))).toEqual({
      exitCode: 0,
      stdout: EXAMPLE_TEXT,
      stderr: '',
    });
  });

  it.each(SHAPES)('prints the exact JSON for %s', (_case, write) => {
    expect(run('equations', write({ [HOME]: EXAMPLE_HTML }), '--json')).toEqual(
      printed({
        pages: [page('Home', HOME_ID, '', [block('E = mc^2'), inline('x = a\\#b')])],
      }),
    );
  });

  it('accepts --json before, after and twice', () => {
    const folder = writeFolder({ [HOME]: EXAMPLE_HTML });
    const expected = printed({
      pages: [page('Home', HOME_ID, '', [block('E = mc^2'), inline('x = a\\#b')])],
    });

    expect(run('equations', '--json', folder)).toEqual(expected);
    expect(run('equations', folder, '--json')).toEqual(expected);
    expect(run('equations', '--json', folder, '--json')).toEqual(expected);
    expect(run('equations', folder, '--json', '--json')).toEqual(expected);
  });

  it('prints title, id, folder, equations and kind, latex keys in order without pagesRead', () => {
    const result = run('equations', writeFolder({ [HOME]: EXAMPLE_HTML }), '--json');
    const keys = [
      ...result.stdout.matchAll(/^\s+"(title|id|folder|equations|kind|latex|pagesRead)":/gm),
    ].map(([, key]) => key);

    expect(keys).toEqual(['title', 'id', 'folder', 'equations', 'kind', 'latex', 'kind', 'latex']);
    expect(result.stdout).not.toContain('pagesRead');
  });
});

describe('the page list and document order', () => {
  it.each(SHAPES)(
    'is in findPages code unit order of paths with folders, for %s',
    (_case, write) => {
      const path = write({
        [`\u00e9 ${HOME_ID}.html`]: titled('1') + blockLatex('1'),
        [`b/a ${HOME_ID}.html`]: titled('2') + blockLatex('2'),
        [`b ${HOME_ID}.html`]: titled('3') + blockLatex('3'),
        [`a ${HOME_ID}.html`]: titled('4') + blockLatex('4'),
        [`B ${HOME_ID}.html`]: titled('5') + blockLatex('5'),
        [`b-c/a ${HOME_ID}.html`]: titled('6') + blockLatex('6'),
      });
      const result = run('equations', path, '--json');

      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
        exitCode: 0,
        stderr: '',
      });
      const parsed = JSON.parse(result.stdout) as {
        pages: { title: string; id: string; folder: string; equations: Equation[] }[];
      };
      expect(
        parsed.pages.map(({ title, folder, equations }) => ({ title, folder, equations })),
      ).toEqual([
        { title: '5', folder: '', equations: [block('5')] },
        { title: '4', folder: '', equations: [block('4')] },
        { title: '3', folder: '', equations: [block('3')] },
        { title: '6', folder: 'b-c', equations: [block('6')] },
        { title: '2', folder: 'b', equations: [block('2')] },
        { title: '1', folder: '', equations: [block('1')] },
      ]);
    },
  );

  it('strips an Export-uuid wrapper from folder and keeps page titles decoded', () => {
    const path = writeFolder({
      [`${EXPORT_FOLDER}/Sub/${CALL}`]: titled('Call &amp; Math') + inlineLatex('a+b'),
    });

    expect(run('equations', path)).toEqual({
      exitCode: 0,
      stdout:
        `${line('Call & Math', CALL_ID, 'Sub')}\n` +
        '  Inline equation: a+b\n' +
        '\n' +
        'Equations:    1 (block: 0, inline: 1)\n' +
        'Pages:        1 of 1\n',
      stderr: '',
    });
    expect(listEquations(path)).toEqual({
      pages: [page('Call & Math', CALL_ID, 'Sub', [inline('a+b')])],
      pagesRead: 1,
    });
  });

  it('falls back to the file name title when there is no title tag', () => {
    const result = run('equations', writeFolder({ [HOME]: blockLatex('z') }), '--json');
    expect(JSON.parse(result.stdout)).toEqual({
      pages: [page('Home', HOME_ID, '', [block('z')])],
    });
  });

  it('keeps mixed block and inline equations in document order without deduplicating', () => {
    const html =
      inlineLatex('dup') +
      blockLatex('block-1') +
      inlineLatex('dup') +
      inlineLatex('tail') +
      blockLatex('block-2');
    expect(findEquations(html)).toEqual([
      inline('dup'),
      block('block-1'),
      inline('dup'),
      inline('tail'),
      block('block-2'),
    ]);

    const folder = writeFolder({ [HOME]: html });
    const totals = run('equations', folder);
    expect(totals.exitCode).toBe(0);
    expect(totals.stdout).toContain('Equations:    5 (block: 2, inline: 3)\n');
  });

  it('omits zero-equation pages while counting them in pagesRead and totals', () => {
    const path = writeFolder({
      [HOME]: titled('Home') + blockLatex('x'),
      [CALL]: titled('Call') + '<p>plain</p>',
      [`Road ${ROAD_MAP_ID}.html`]:
        titled('Road') + '<figure class="equation"><math><mi>y</mi></math></figure>',
    });

    expect(run('equations', path)).toEqual({
      exitCode: 0,
      stdout:
        `${line('Home', HOME_ID)}\n` +
        '  Block equation: x\n' +
        '\n' +
        'Equations:    1 (block: 1, inline: 0)\n' +
        'Pages:        1 of 3\n',
      stderr: '',
    });
    expect(listEquations(path).pagesRead).toBe(3);
  });

  it.each(SHAPES)(
    'leaves out databases, system files and non-page files, for %s',
    (_case, write) => {
      const decoy = titled('Decoy') + blockLatex('DECOY');
      const path = write({
        [HOME]: titled('Home') + blockLatex('real'),
        [`Home/Road map ${ROAD_MAP_ID}.html`]: titled('Road &amp; map') + inlineLatex('road'),
        [`Tasks ${TASKS_ID}.csv`]: 'Name\n',
        [`Tasks ${TASKS_ID}.html`]: decoy,
        'index.html': decoy,
        [`${CALL_ID}.html`]: decoy,
        [`Call ${CALL_ID}.md`]: 'Call',
        'Home/picture.png': 'binary',
        [`__MACOSX/${CALL}`]: decoy,
        [`Home/${PART}`]: '',
        '.DS_Store': '',
        'Thumbs.db': '',
      });

      expect(run('equations', path, '--json')).toEqual(
        printed({
          pages: [
            page('Home', HOME_ID, '', [block('real')]),
            page('Road & map', ROAD_MAP_ID, 'Home', [inline('road')]),
          ],
        }),
      );
    },
  );

  it('prints exactly the zero totals with no blank line when no page has equations', () => {
    const folder = writeFolder({
      [HOME]: titled('Home') + '<p>plain</p>',
      [CALL]: titled('Call'),
    });

    expect(run('equations', folder)).toEqual({
      exitCode: 0,
      stdout: 'Equations:    0 (block: 0, inline: 0)\nPages:        0 of 2\n',
      stderr: '',
    });
    expect(run('equations', folder, '--json')).toEqual({
      exitCode: 0,
      stdout: '{\n  "pages": []\n}\n',
      stderr: '',
    });
  });

  it('prints zero of zero when an export has database files but no page files', () => {
    const folder = writeFolder({
      [`Tasks ${TASKS_ID}.csv`]: 'Name\n',
      [`Tasks ${TASKS_ID}.html`]: titled('Tasks') + blockLatex('not-a-page'),
    });

    expect(run('equations', folder)).toEqual({
      exitCode: 0,
      stdout: 'Equations:    0 (block: 0, inline: 0)\nPages:        0 of 0\n',
      stderr: '',
    });
  });
});

describe('selectors and contexts', () => {
  it('finds equations in callouts, tables, lists and toggles', () => {
    const html =
      `<div class="callout">${blockLatex('callout')}</div>` +
      `<table class="simple-table"><tbody><tr><td>${inlineLatex('cell')}</td></tr></tbody></table>` +
      `<ul><li>${inlineLatex('item')}</li></ul>` +
      `<details class="toggle"><summary>t</summary>${blockLatex('toggle-body')}</details>`;

    expect(findEquations(html)).toEqual([
      block('callout'),
      inline('cell'),
      inline('item'),
      block('toggle-body'),
    ]);
  });

  it('matches exact class tokens among other tokens and entity-encoded tokens', () => {
    expect(
      findEquations(
        '<figure class="katex-wrapper\tequation\nfoo"><annotation>A</annotation></figure>' +
          '<span class="other notion-text-equation-token">x<annotation>B</annotation></span>' +
          '<figure class="&#101;quation"><annotation>C</annotation></figure>' +
          '<FIGURE CLASS="equation"><ANNOTATION>D</ANNOTATION></FIGURE>',
      ),
    ).toEqual([block('A'), inline('B'), block('C'), block('D')]);
  });

  it.each([
    ['a div.equation', '<div class="equation"><annotation>x</annotation></div>'],
    [
      'a div.notion-text-equation-token',
      '<div class="notion-text-equation-token"><annotation>x</annotation></div>',
    ],
    ['a span.equation', '<span class="equation"><annotation>x</annotation></span>'],
    [
      'an equation-container class on figure',
      '<figure class="equation-container"><annotation>x</annotation></figure>',
    ],
    [
      'a plural token class',
      '<span class="notion-text-equation-tokens"><annotation>x</annotation></span>',
    ],
    [
      'a case-mismatched class token',
      '<figure class="Equation"><annotation>x</annotation></figure>',
    ],
    [
      'a case-mismatched inline class token',
      '<span class="Notion-Text-Equation-Token"><annotation>x</annotation></span>',
    ],
    ['a self-closing figure container', '<figure class="equation" />'],
  ])('ignores %s', (_case, html) => {
    expect(findEquations(html)).toEqual([]);
  });
});

describe('negative and nested markup', () => {
  const NEGATIVES: [string, string][] = [
    [
      'a bare div.equation-container wrapper',
      '<div class="equation-container"><annotation>DECOY</annotation></div>',
    ],
    ['a bare annotation outside containers', '<p><annotation>DECOY</annotation></p>'],
    [
      'figure markup inside script',
      '<script>const s = "<figure class=\\"equation\\"><annotation>DECOY</annotation></figure>";</script>',
    ],
    [
      'figure markup inside style',
      '<style>.x::after { content: "<span class=notion-text-equation-token><annotation>DECOY</annotation></span>"; }</style>',
    ],
    [
      'a normal HTML comment',
      '<!-- <figure class="equation"><annotation>DECOY</annotation></figure> -->',
    ],
    [
      'a comment closed with --!>',
      '<!-- <span class="notion-text-equation-token"><annotation>DECOY</annotation></span> --!>',
    ],
    [
      'entity-escaped code inside pre and code',
      '<pre class="code"><code>&lt;figure class="equation"&gt;&lt;annotation&gt;DECOY&lt;/annotation&gt;&lt;/figure&gt;</code></pre>',
    ],
    [
      'entity-escaped span in paragraph text',
      '<p>&lt;span class="notion-text-equation-token"&gt;&lt;annotation&gt;DECOY&lt;/annotation&gt;&lt;/span&gt;</p>',
    ],
    [
      'a container without an annotation',
      '<figure class="equation"><span class="katex-html">x</span><math><mi>x</mi></math></figure>',
    ],
  ];

  it.each(NEGATIVES)('produces no equation for %s alone', (_case, html) => {
    expect(findEquations(html)).toEqual([]);
  });

  it.each(NEGATIVES)('does not add an extra equation around real ones for %s', (_case, html) => {
    const result = findEquations(blockLatex('before') + html + inlineLatex('after'));
    expect(result).toEqual([block('before'), inline('after')]);
  });

  it('never prints decoy text from negative markup in text or JSON', () => {
    const html = NEGATIVES.map(([, markupHtml]) => markupHtml).join('');
    const folder = writeFolder({ [HOME]: html + blockLatex('real') });
    for (const args of [[folder], [folder, '--json']]) {
      const result = run('equations', ...args);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('DECOY');
      expect(result.stderr).not.toContain('DECOY');
    }
  });

  it('treats nested div.equation-container wrappers as wrappers producing one equation', () => {
    const html =
      '<figure class="equation"><div class="equation-container"><div class="equation-container">' +
      '<annotation>nested</annotation>' +
      '</div></div></figure>' +
      '<div class="equation-container"><div class="equation-container">' +
      '<annotation>orphan</annotation>' +
      '</div></div>';

    expect(findEquations(html)).toEqual([block('nested')]);
  });

  it('keeps only the outermost overlapping selector container and its first annotation', () => {
    expect(
      findEquations(
        '<figure class="equation">' +
          '<span class="notion-text-equation-token"><annotation>inner-inline</annotation></span>' +
          '</figure>',
      ),
    ).toEqual([block('inner-inline')]);

    expect(
      findEquations(
        '<span class="notion-text-equation-token">' +
          '<figure class="equation"><annotation>outer-inline</annotation></figure>' +
          '</span>',
      ),
    ).toEqual([inline('outer-inline')]);

    expect(
      findEquations(
        '<figure class="equation"><annotation>first</annotation>' +
          '<figure class="equation"><annotation>second</annotation></figure>' +
          '</figure>',
      ),
    ).toEqual([block('first')]);

    expect(
      findEquations(
        '<figure class="equation">' +
          '<span class="notion-text-equation-token"><annotation>from-nested</annotation></span>' +
          '<span class="notion-text-equation-token">other</span>' +
          '</figure>',
      ),
    ).toEqual([block('from-nested')]);
  });

  it('handles self-closing, unclosed and misnested tags without hanging or crashing', () => {
    expect(findEquations('<figure class="equation"><annotation/>')).toEqual([block('')]);
    expect(findEquations('<figure class="equation"><annotation>x')).toEqual([]);
    expect(findEquations('<figure class="equation"><div><annotation>y</annotation></div>')).toEqual(
      [block('y')],
    );
    expect(findEquations('<figure class="equation"><annotation>z</figure>')).toEqual([block('z')]);
    expect(
      findEquations(
        '<span class="notion-text-equation-token">a<annotation>b<br>c<!-- secret --><i>d</i></annotation></span>',
      ),
    ).toEqual([inline('bcd')]);
    expect(
      findEquations(
        '<figure class="equation"><annotation>a<script><b></script>b</annotation></figure>',
      ),
    ).toEqual([block('ab')]);
  });
});

describe('verbatim LaTeX', () => {
  it('decodes named, decimal and hexadecimal entities once and keeps whitespace and backslashes', () => {
    const body = '  x &lt; y &amp; z &gt; w &#65; &#x1F600; &#X41; \\# &amp;lt; \n\\\\  ';
    const html = `<figure class="equation"><annotation>${body}</annotation></figure>`;

    const latex = findEquations(html)[0]?.latex;
    expect(latex).toBe('  x < y & z > w A 😀 A \\# &lt; \n\\\\  ');
  });

  it('uses only the first annotation descendant regardless of encoding or math wrapper', () => {
    expect(
      findEquations(
        '<figure class="equation"><div><annotation encoding="text/plain">first</annotation></div>' +
          '<annotation encoding="application/x-tex">second</annotation></figure>',
      ),
    ).toEqual([block('first')]);
  });

  it('keeps an empty annotation as an empty string and skips containers lacking annotation', () => {
    expect(
      findEquations(
        '<figure class="equation"><annotation></annotation></figure>' +
          '<figure class="equation"><annotation   ></annotation></figure>' +
          '<span class="notion-text-equation-token"><math><mi>x</mi></math></span>',
      ),
    ).toEqual([block(''), block('')]);
  });

  it('leaves findContent behavior unchanged on an equation fixture', () => {
    const html =
      '<figure class="equation"><span class="katex"><span class="katex-mathml"><math><mi>x</mi><mi>y</mi></math></span>' +
      '<span class="katex-html">visual</span></span><annotation>x+y</annotation></figure>';
    expect(findContent(html)).toEqual([
      ['text', 'x'],
      ['text', 'y'],
      ['text', 'x+y'],
    ]);
    expect(findEquations(html)).toEqual([block('x+y')]);
  });
});

describe('control characters', () => {
  it('escapes C0/C1 controls as lowercase uXXXX on one text line and preserves real characters in JSON', () => {
    const latex = 'a\nb\tc\rd\x1be\u009bf\\n';
    const folder = writeFolder({
      [`t\x1b ${HOME}`]: `<title>t\x1b</title><figure class="equation"><annotation>${escapeHtml(latex)}&#10;</annotation></figure>`,
    });
    const text = run('equations', folder);
    const json = run('equations', folder, '--json');

    expect(text).toEqual({
      exitCode: 0,
      stdout:
        `Page: t\\u001b -> https://app.notion.com/p/${HOME_ID}\n` +
        '  Block equation: a\\u000ab\\u0009c\\u000dd\\u001be\\u009bf\\n\\u000a\n' +
        '\n' +
        'Equations:    1 (block: 1, inline: 0)\n' +
        'Pages:        1 of 1\n',
      stderr: '',
    });
    expect(text.stdout.split('\n')).toHaveLength(6);
    expect(text.stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);

    const parsed = JSON.parse(json.stdout) as {
      pages: { equations: { kind: string; latex: string }[] }[];
    };
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe('');
    expect(parsed.pages[0]?.equations[0]?.latex).toBe(`${latex}\n`);
    expect(parsed.pages[0]?.equations[0]?.latex).toContain('\n');
  });
});

describe('errors and exit codes', () => {
  const USAGE_STDERR = `${usage()}\n`;

  it.each<[string, string[]]>([
    ['no arguments', []],
    ['only --json', ['--json']],
    ['an empty path', ['']],
    ['two paths', ['first', 'second']],
    ['a path and an extra argument', ['__PATH__', 'extra']],
    ['an extra argument before the path with --json', ['extra', '__PATH__', '--json']],
  ])('exits 1 with usage on stderr for %s', (_case, template) => {
    const folder = writeFolder({ [HOME]: blockLatex('x') });
    const args = template.map((arg) => (arg === '__PATH__' ? folder : arg));
    for (const flags of [[], ['--json']]) {
      const result = run('equations', ...args, ...flags);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe(USAGE_STDERR);
      expect(result.stderr).toContain('Usage:');
    }
  });

  it('exits 1 with non-empty stderr and empty stdout for nonexistent and Markdown-only paths', () => {
    const missing = join(newPath('parent'), 'does\nnot-exist');
    const mdFolder = writeFolder({ [`Home ${HOME_ID}.md`]: '# Home' });
    const mdZip = writeZip([{ name: `Home ${HOME_ID}.md`, content: '# Home' }]);
    const emptyFolder = writeFolder({});

    for (const path of [missing, mdFolder, mdZip, emptyFolder]) {
      for (const args of [[path], ['--json', path], [path, '--json']]) {
        const result = run('equations', ...args);
        expect(result.exitCode).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr.length).toBeGreaterThan(0);
        expect(result.stderr).not.toContain('Usage:');
      }
    }
  });

  it('exits 0 with empty stderr on valid folder or ZIP input even with zero equations', () => {
    const emptyHtml = titled('Empty') + '<p>text</p>';
    for (const path of [
      writeFolder({ [HOME]: emptyHtml }),
      writeZip(entriesOf({ [HOME]: emptyHtml })),
    ]) {
      const result = run('equations', path);
      expect(result).toEqual({
        exitCode: 0,
        stdout: 'Equations:    0 (block: 0, inline: 0)\nPages:        0 of 1\n',
        stderr: '',
      });
    }
  });
});

describe('usage', () => {
  it('lists both equations forms after pages and includes equations in working lists only', () => {
    const { exitCode, stdout } = run('--help');

    expect(exitCode).toBe(0);
    expect(stdout).toBe(`${usage()}\n`);
    expect(stdout).toContain(
      '\n  notnote-import pages <folder>\n' +
        '  notnote-import pages <export.zip>\n' +
        '  notnote-import equations <folder>\n' +
        '  notnote-import equations <export.zip>\n' +
        '  notnote-import databases <folder>\n',
    );

    const jsonSentence = stdout.split('\n').find((text) => text.startsWith('Add --json to '));
    const onlySentence = stdout.split('\n').find((text) => text.startsWith('Only '));

    expect(jsonSentence).toBeDefined();
    expect(onlySentence).toBeDefined();
    expect(jsonSentence).toContain('broken-anchors or equations to print');
    expect(onlySentence).toContain('broken-anchors and equations work so far');
    expect(jsonSentence).toBe(
      'Add --json to inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, fidelity, manifest, content, formatting, compare-block-types, broken-anchors or equations to print the result as JSON.',
    );
    expect(onlySentence).toBe(
      'Only inspect, pages, databases, data-sources, properties, relations, missing-relations, attachments, checksums, verify-checksums, embeds, people, blocks, backlinks, row-pages, page-parents, page-tree, duplicate-titles, compare, compare-parents, compare-layout, compare-checksums, compare-manifest, compare-content, fidelity, manifest, content, formatting, compare-block-types, broken-anchors and equations work so far. The other commands follow in Phase 0/1.',
    );
    expect(stdout).toContain('  notnote-import plan   --source notion --workspace <id>\n');
    expect(stdout).toContain('  notnote-import extract --job <id>\n');
    expect(stdout).toContain('  notnote-import verify  --job <id>\n');
  });
});
