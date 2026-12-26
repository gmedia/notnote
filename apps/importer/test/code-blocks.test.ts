import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { NotNoteError } from '@notnote/shared';
import { afterEach, describe, expect, it } from 'vitest';
import * as codeBlocksModule from '../src/code-blocks';
import {
  findCodeBlocks,
  listCodeBlocks,
  type CodeBlock,
  type ExportCodeBlocks,
  type ExportedCodePage,
} from '../src/code-blocks';
import * as rootModule from '../src/index';
import { buildZip, entriesOf, type Files, type ZipEntry } from './zip-helpers';

const G = '0'.repeat(32);
const N = '99998888777766665555444433332222';
const E = '1'.repeat(32);
const D = '22223333444455556666777788889999';
const PART = 'Export-1-Part-1.zip';

const EX_IN =
  "<pre id='b1' class='code'><code class='language-Python'>print(&quot;hi&quot;)</code></pre>" +
  "<pre class='code'><code class='language-Plain Text'>plain</code></pre>";
const EX_OUT: CodeBlock[] = [
  { id: 'b1', language: 'python', text: 'print("hi")' },
  { id: null, language: 'plain text', text: 'plain' },
];

function Q(x: string): string {
  return `<pre class='code'>${x}</pre>`;
}

function P(x: string): string {
  return Q(`<code>${x}</code>`);
}

function B(id: string | null, language: string | null, text: string | null): CodeBlock {
  return { id, language, text };
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function newTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'notnote-code-blocks-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFiles(folder: string, files: Files): void {
  mkdirSync(folder, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

function expectNotNoteError(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(NotNoteError);
    if (error instanceof NotNoteError) {
      expect(error.code).toBe(code);
    }
    return;
  }
  throw new Error(`Expected NotNoteError with code ${code}`);
}

describe('exports and contracts', () => {
  it('exports only findCodeBlocks and listCodeBlocks with arity 1 and keeps root keys pinned', () => {
    expect(Object.keys(codeBlocksModule)).toEqual(['findCodeBlocks', 'listCodeBlocks']);
    expect(findCodeBlocks.length).toBe(1);
    expect(listCodeBlocks.length).toBe(1);
    expect(Object.keys(rootModule)).toEqual(['runCli', 'usage']);
  });

  it('returns fresh plain objects with keys in order and exact example output', () => {
    const first = findCodeBlocks(P('x'));
    const second = findCodeBlocks(P('x'));
    expect(first).not.toBe(second);
    expect(first[0]).not.toBe(second[0]);
    expect(Object.keys(first[0])).toEqual(['id', 'language', 'text']);
    expect(Object.getPrototypeOf(first[0])).toBe(Object.prototype);

    const repeated = findCodeBlocks(P('a') + P('a'));
    expect(repeated).toHaveLength(2);
    expect(repeated[0]).toEqual(repeated[1]);
    expect(repeated[0]).not.toBe(repeated[1]);

    expect(findCodeBlocks(EX_IN)).toEqual(EX_OUT);
    expect(EX_OUT).toEqual([B('b1', 'python', 'print("hi")'), B(null, 'plain text', 'plain')]);
  });
});

describe('qualifying pre tags', () => {
  it('matches exact case-sensitive W-delimited code token on first class after decode', () => {
    expect(findCodeBlocks(Q('<code>x</code>'))).toEqual([B(null, null, 'x')]);
    expect(findCodeBlocks("<pre class='code code-wrap'><code>x</code></pre>")).toEqual([
      B(null, null, 'x'),
    ]);
    expect(findCodeBlocks("<pre class='code-wrap code'><code>x</code></pre>")).toEqual([
      B(null, null, 'x'),
    ]);
    expect(findCodeBlocks("<pre class='CODE'><code>x</code></pre>")).toEqual([]);
    expect(findCodeBlocks("<pre class='Code'><code>x</code></pre>")).toEqual([]);
    expect(findCodeBlocks("<pre class='code-wrap'><code>x</code></pre>")).toEqual([]);
    expect(findCodeBlocks('<pre><code>x</code></pre>')).toEqual([]);
    expect(findCodeBlocks('<p><code class="language-python">inline</code></p>')).toEqual([]);

    expect(findCodeBlocks("<PRE CLASS='code'><CODE>x</CODE></PRE>")).toEqual([B(null, null, 'x')]);
    expect(findCodeBlocks("<pre class = 'code'><code>x</code></pre>")).toEqual([
      B(null, null, 'x'),
    ]);
    expect(findCodeBlocks("<pre class='a>b code'><code>x</code></pre>")).toEqual([
      B(null, null, 'x'),
    ]);
    expect(findCodeBlocks("<pre class='c&#111;de'><code>x</code></pre>")).toEqual([
      B(null, null, 'x'),
    ]);
    expect(findCodeBlocks("<pre class='code&#32;x'><code>x</code></pre>")).toEqual([
      B(null, null, 'x'),
    ]);
    expect(findCodeBlocks("<pre class='code&nbsp;x'><code>x</code></pre>")).toEqual([]);
    expect(findCodeBlocks("<pre class='\t\n\f\rcode\f'><code>x</code></pre>")).toEqual([
      B(null, null, 'x'),
    ]);
  });

  it('applies self-closing and first duplicate class rules and open-tag-only cursor', () => {
    expect(findCodeBlocks("<pre class='code'/><code>x</code>")).toEqual([]);
    expect(findCodeBlocks("<pre class='code' /><code>x</code>")).toEqual([]);
    expect(findCodeBlocks('<pre class=code /><code>x</code>')).toEqual([]);
    expect(findCodeBlocks('<pre class=code/><code>x</code>')).toEqual([]);
    expect(findCodeBlocks("<pre class='code'/ >")).toEqual([]);
    expect(
      findCodeBlocks("<pre class='code'/ ><pre class='code'><code>later</code></pre>"),
    ).toEqual([B(null, null, 'later')]);
    expect(findCodeBlocks("<pre class='code'/><pre class='code'><code>later</code></pre>")).toEqual(
      [B(null, null, 'later')],
    );

    expect(findCodeBlocks("<pre class='code' class='other'><code>x</code></pre>")).toEqual([
      B(null, null, 'x'),
    ]);
    expect(findCodeBlocks("<pre class='other' class='code'><code>x</code></pre>")).toEqual([]);
    expect(findCodeBlocks("<pre class='' class='code'><code>x</code></pre>")).toEqual([]);
  });

  it('skips script style title textarea bodies with exact raw close boundaries', () => {
    expect(findCodeBlocks('<script><pre class=code></script>')).toEqual([]);
    expect(
      findCodeBlocks(
        "<script src='x'><pre class='code'><code>bad</code></pre></scriptfoo>" +
          "<pre class='code'><code>alsobad</code></pre></script >" +
          "<pre class='code'><code>ok</code></pre>",
      ),
    ).toEqual([B(null, null, 'ok')]);
    expect(
      findCodeBlocks('<script><pre class="code"></script/><pre class="code"><code>a</code></pre>'),
    ).toEqual([B(null, null, 'a')]);

    for (const tag of ['style', 'title', 'textarea']) {
      expect(
        findCodeBlocks(
          `<${tag}><pre class='code'><code>hidden</code></pre></${tag.toUpperCase()}>`,
        ),
      ).toEqual([]);
    }
    expect(findCodeBlocks("<script/><pre class='code'><code>x</code></pre>")).toEqual([
      B(null, null, 'x'),
    ]);
  });

  it('handles pre depth, cursor advancement, comments, and declarations', () => {
    expect(
      findCodeBlocks("<pre class='other'><pre class='code'><code>inner</code></pre></pre>"),
    ).toEqual([B(null, null, 'inner')]);
    expect(
      findCodeBlocks(Q("<pre class='code'><code>nested</code></pre><code>after</code>")),
    ).toEqual([B(null, null, 'nested')]);
    expect(findCodeBlocks(Q('<script><pre></script><code>x</code><!-- </pre> -->'))).toEqual([
      B(null, null, 'x'),
    ]);

    expect(
      findCodeBlocks('<!-- <pre class="code"> --><pre class=\'code\'><code>x</code></pre>'),
    ).toEqual([B(null, null, 'x')]);
    expect(findCodeBlocks('<!-->' + P('empty1'))).toEqual([B(null, null, 'empty1')]);
    expect(findCodeBlocks('<!--->' + P('empty2'))).toEqual([B(null, null, 'empty2')]);
    expect(findCodeBlocks('<!-- open --!>' + P('bang'))).toEqual([B(null, null, 'bang')]);
    expect(findCodeBlocks('<!-- unclosed ' + P('never'))).toEqual([]);
    expect(
      findCodeBlocks('<!DOCTYPE html><?xml version="1.0"?></></ x>' + P('decl') + '</>'),
    ).toEqual([B(null, null, 'decl')]);

    expect(findCodeBlocks("<pre class='code'><code>unclosed")).toEqual([B(null, null, 'unclosed')]);
    expect(findCodeBlocks('<pre class="code"')).toEqual([]);
    expect(findCodeBlocks("<pre class='code")).toEqual([]);
    expect(findCodeBlocks('')).toEqual([]);
  });
});

describe('code tag selection and content', () => {
  it('uses first code open tag and rejects self-closing or missing code', () => {
    expect(findCodeBlocks(Q('<code/>a</code>'))).toEqual([]);
    expect(findCodeBlocks(Q('<code/><code>x</code>'))).toEqual([]);
    expect(findCodeBlocks(Q('<code/>'))).toEqual([]);
    expect(findCodeBlocks("<pre class='code'><code>a</code>tail</pre>")).toEqual([
      B(null, null, 'a'),
    ]);
    expect(findCodeBlocks(Q('<code class=language-c#>a'))).toEqual([B(null, 'c#', 'a')]);
    expect(findCodeBlocks("<pre class='code'>plain text</pre>")).toEqual([]);
    expect(
      findCodeBlocks(
        Q('<!-- <code>bad</code> --><script><code>bad</code></script><code>good</code>'),
      ),
    ).toEqual([B(null, null, 'good')]);
    expect(findCodeBlocks(Q("lead<span><code class='language-go'>x</code></span>"))).toEqual([
      B(null, 'go', 'x'),
    ]);
    expect(findCodeBlocks(Q('<span class="language-go">wrap</span><code>x</code>'))).toEqual([
      B(null, null, 'x'),
    ]);
    expect(findCodeBlocks(Q('<code></code>'))).toEqual([B(null, null, '')]);
    expect(findCodeBlocks("<pre class='code'><code>x</pre>")).toEqual([B(null, null, 'x')]);
    expect(findCodeBlocks(Q('<code>x</code>tail'))).toEqual([B(null, null, 'x')]);
    expect(findCodeBlocks(Q('</code><code>x</code>'))).toEqual([B(null, null, 'x')]);
  });

  it('tracks nested code depth and ignores later code tags', () => {
    expect(findCodeBlocks(Q('<code>a<code>b</code>c</code>d'))).toEqual([B(null, null, 'abc')]);
    expect(findCodeBlocks(Q('<code>a<code/>b</code>'))).toEqual([B(null, null, 'ab')]);
    expect(
      findCodeBlocks(Q('<code class=language-python>a</code><code class=language-go>b</code>')),
    ).toEqual([B(null, 'python', 'a')]);
    expect(
      findCodeBlocks(
        "<pre class='code'><code>x</code>tail</pre><pre class='code'><code>y</code></pre>",
      ),
    ).toEqual([B(null, null, 'x'), B(null, null, 'y')]);
  });
});

describe('language extraction', () => {
  it('resolves enum and fallback tokens by smallest start with tie to enum', () => {
    const cases: ReadonlyArray<readonly [string, string | null]> = [
      ['language-Plain Text', 'plain text'],
      ['language-C++', 'c++'],
      ['language-C', 'c'],
      ['language-Java/C/C++/C#', 'java/c/c++/c#'],
      ['language-Brainfuck language-Python', 'brainfuck'],
      ['language-', null],
      ['language-PYTHON', 'python'],
      ['lang-python', null],
      ['xlanguage-python', null],
      ['language-brainfuck language-go', 'brainfuck'],
      ['language-python language-brainfuck', 'python'],
      ['language-C&#43;&#43;', 'c++'],
      ['language-Plain&#32;Text', 'plain text'],
      ['language-VB.NET', 'vb.net'],
      ['language-Visual Basic', 'visual basic'],
    ];
    for (const [cls, expected] of cases) {
      expect(findCodeBlocks(Q(`<code class='${cls}'>x</code>`))).toEqual([B(null, expected, 'x')]);
    }
    expect(findCodeBlocks(P('x'))).toEqual([B(null, null, 'x')]);
    expect(findCodeBlocks("<pre class='code language-python'><code>x</code></pre>")).toEqual([
      B(null, null, 'x'),
    ]);
    expect(findCodeBlocks("<pre class='code'><code>x</code></pre>")).toEqual([B(null, null, 'x')]);
  });
});

describe('id and text decoding', () => {
  it('decodes id once without trim or case change and ignores code id', () => {
    expect(findCodeBlocks("<pre class='code' id=''><code>x</code></pre>")).toEqual([
      B(null, null, 'x'),
    ]);
    expect(findCodeBlocks("<pre class='code' id=' Ab&amp;C '><code>x</code></pre>")).toEqual([
      B(' Ab&C ', null, 'x'),
    ]);
    expect(
      findCodeBlocks("<pre class='code' ID='first' id='second'><code id='codeid'>x</code></pre>"),
    ).toEqual([B('first', null, 'x')]);
    expect(findCodeBlocks("<pre class='code' id='a&amp;lt;b'><code>x</code></pre>")).toEqual([
      B('a&lt;b', null, 'x'),
    ]);
    expect(findCodeBlocks("<pre class='code' id='a\r\nb'><code>x</code></pre>")).toEqual([
      B('a\r\nb', null, 'x'),
    ]);
  });

  it('normalizes raw newlines before one entity decode and converts br to LF', () => {
    expect(findCodeBlocks(P('a\r\nb\rc'))).toEqual([B(null, null, 'a\nb\nc')]);
    expect(findCodeBlocks(P('&#13;&#xD;\r\n'))).toEqual([B(null, null, '\r\r\n')]);
    expect(findCodeBlocks(P('&amp;&lt;&gt;&quot;&apos;&nbsp;'))).toEqual([
      B(null, null, '&<>"\'\u00a0'),
    ]);
    expect(findCodeBlocks(P('&AMP;&amp &#x;'))).toEqual([B(null, null, '&AMP;&amp &#x;')]);
    expect(findCodeBlocks(P('&#65;&#x42;&#X43;'))).toEqual([B(null, null, 'ABC')]);
    expect(findCodeBlocks(P('&#0;&#xD800;&#57343;&#1114112;&#x110000;'))).toEqual([
      B(null, null, '\uFFFD'.repeat(5)),
    ]);
    expect(findCodeBlocks(P(`&#${'9'.repeat(400)};`))).toEqual([B(null, null, '\uFFFD')]);
    expect(findCodeBlocks(P('&#x1F600;'))).toEqual([B(null, null, '\u{1f600}')]);
    expect(findCodeBlocks(P('&#x80;'))).toEqual([B(null, null, '\u0080')]);
    expect(findCodeBlocks(P('a<br>b<br/>c</br>d'))).toEqual([B(null, null, 'a\nb\ncd')]);
    expect(findCodeBlocks(P('  \n leading and trailing \n  '))).toEqual([
      B(null, null, '  \n leading and trailing \n  '),
    ]);
    expect(findCodeBlocks(P('\nline'))).toEqual([B(null, null, '\nline')]);
  });

  it('treats tags transparently except br, skips comments and raw bodies, and keeps bad < literal', () => {
    expect(findCodeBlocks(P('a<span>if</span>&am<i></i>p;<br>tail'))).toEqual([
      B(null, null, 'aif&amp;\ntail'),
    ]);
    expect(findCodeBlocks(P('&amp;lt;'))).toEqual([B(null, null, '&lt;')]);
    expect(findCodeBlocks(P('&am<!--x-->p;'))).toEqual([B(null, null, '&amp;')]);
    expect(findCodeBlocks(P('a<script>hidden</script>b<style>hidden</style>c'))).toEqual([
      B(null, null, 'abc'),
    ]);
    expect(findCodeBlocks(P('1 < 2 & <3>'))).toEqual([B(null, null, '1 < 2 & <3>')]);
    expect(findCodeBlocks(P('<a href="/page/path">link</a>'))).toEqual([B(null, null, 'link')]);
    expect(findCodeBlocks(P('<figcaption>cap</figcaption>body'))).toEqual([
      B(null, null, 'capbody'),
    ]);
  });

  it('never throws on adversarial inputs and preserves lone surrogates in text', () => {
    const inputs = [
      '',
      '<',
      '<!',
      '<!--',
      '"',
      '<pre class="code"',
      '<pre class="code"><code class="',
      '<pre class="code"><code>&#',
      `<pre class="code"><code>&#${'9'.repeat(500)};</code></pre>`,
      `<pre class="code"><code>${'&'.repeat(10_000)}</code></pre>`,
      '<pre class="code"><code>a<!-- unclosed',
      '<pre class="code"><code>a<! broken',
      '<pre class="code"><code>a<',
    ];
    for (const input of inputs) {
      expect(() => findCodeBlocks(input)).not.toThrow();
    }
    expect(findCodeBlocks(P('\uD800'))).toEqual([B(null, null, '\uD800')]);
  });
});

describe('listCodeBlocks', () => {
  const decoy = "<pre class='code'><code>decoy</code></pre>";
  const files: Files = {
    [`Guide ${G}.html`]: `<title>Guide</title>${EX_IN}`,
    [`Sub/Notes ${N}.html`]: "<pre class='code'><code class='language-C++'>x</code></pre>",
    [`Sub/Empty ${E}.html`]: '<p>none</p>',
    [`Tasks ${D}.html`]: `<title>Tasks</title>${decoy}`,
    [`Tasks ${D}.csv`]: 'Name\n',
    'index.html': `<title>Index</title>${decoy}`,
    [`__MACOSX/Guide ${G}.html`]: `<title>Guide</title>${decoy}`,
    '.DS_Store': 'metadata',
  };

  const expectedPages: ExportedCodePage[] = [
    { title: 'Guide', id: G, folder: '', blocks: EX_OUT },
    { title: 'Notes', id: N, folder: 'Sub', blocks: [B(null, 'c++', 'x')] },
  ];
  const expected: ExportCodeBlocks = { pages: expectedPages, pagesRead: 3 };

  it('returns identical expected result for folder, plain ZIP, and outer ZIP with inner part', () => {
    const parent = newTempDir();
    const folder = join(parent, 'export');
    writeFiles(folder, files);

    const zipPath = join(parent, 'export.zip');
    writeFileSync(zipPath, buildZip(entriesOf(files)));

    const innerZip: Buffer = buildZip(entriesOf(files));
    const outerZipPath = join(parent, 'outer.zip');
    const outerEntry: ZipEntry = { name: PART, content: innerZip };
    writeFileSync(outerZipPath, buildZip([outerEntry]));

    for (const target of [folder, zipPath, outerZipPath]) {
      expect(listCodeBlocks(target)).toEqual(expected);
    }
    expect(listCodeBlocks(folder).pages[0]?.blocks[0]).toEqual(B('b1', 'python', 'print("hi")'));
  });

  it('includes pages whose code block has empty text and skips pages with no code blocks', () => {
    const parent = newTempDir();
    const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const folder = join(parent, 'export');
    writeFiles(folder, {
      [`Blank ${id}.html`]: "<title>Blank</title><pre class='code'><code></code></pre>",
    });
    expect(listCodeBlocks(folder)).toEqual({
      pages: [{ title: 'Blank', id, folder: '', blocks: [B(null, null, '')] }],
      pagesRead: 1,
    });
  });

  it('throws NotNoteError with specified codes for missing path, Markdown-only, and broken ZIP', () => {
    const parent = newTempDir();

    const markdownFolder = join(parent, 'markdown');
    writeFiles(markdownFolder, { [`Only ${G}.md`]: '<title>Only</title>\n' });
    expectNotNoteError(() => listCodeBlocks(markdownFolder), 'no_html_page');

    const brokenZip = join(parent, 'broken.zip');
    writeFileSync(brokenZip, Buffer.from('this is not a zip file', 'utf8'));
    expectNotNoteError(() => listCodeBlocks(brokenZip), 'export_damaged');

    expectNotNoteError(() => listCodeBlocks(join(parent, 'missing')), 'export_not_found');
  });
});
