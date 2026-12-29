import { describe, expect, it } from 'vitest';
import { BLOCK_TYPES } from '@notnote/shared';
import type { BlockType, RichTextAnnotations, RichTextSpan } from '@notnote/shared';
import { blocksToHtml } from '../src/index';
import type { MarkdownBlock } from '../src/index';

const MAX_LARGE_CPU_MS = 6_000;
const ADDRESS = 'https://example.com/a';
const PLAIN: RichTextAnnotations = {
  bold: false,
  italic: false,
  strikethrough: false,
  underline: false,
  code: false,
  color: 'default',
};

function span(
  text: string,
  annotations: Partial<RichTextAnnotations> = {},
  link: string | null = null,
): RichTextSpan {
  return { text, annotations: { ...PLAIN, ...annotations }, link };
}

function block(
  type: BlockType,
  text = '',
  children: readonly MarkdownBlock[] = [],
  props: Partial<MarkdownBlock> = {},
): MarkdownBlock {
  return { type, text: text === '' ? [] : [span(text)], children, ...props };
}

const paragraph = (text: string, children: readonly MarkdownBlock[] = []): MarkdownBlock =>
  block('paragraph', text, children);
const bullet = (text: string, children: readonly MarkdownBlock[] = []): MarkdownBlock =>
  block('bulleted_list_item', text, children);
const numbered = (text: string, children: readonly MarkdownBlock[] = []): MarkdownBlock =>
  block('numbered_list_item', text, children);
const row = (...cells: string[]): MarkdownBlock => ({
  type: 'table_row',
  cells: cells.map((cell) => [span(cell)]),
});

function write(...blocks: readonly MarkdownBlock[]): string {
  return blocksToHtml(blocks).html;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

const media = (type: BlockType): MarkdownBlock => block(type, 'A "file"', [], { url: ADDRESS });
const LINK = `<p><a href="${ADDRESS}">A "file"</a></p>`;

const SUPPORTED: readonly (readonly [MarkdownBlock, string])[] = [
  [paragraph('text', [paragraph('child')]), '<p>text</p><p>child</p>'],
  [block('heading1', 'text'), '<h1>text</h1>'],
  [block('heading2', 'text'), '<h2>text</h2>'],
  [block('heading3', 'text'), '<h3>text</h3>'],
  [block('heading4', 'text'), '<h4>text</h4>'],
  [bullet('text', [paragraph('child')]), '<ul><li>text<p>child</p></li></ul>'],
  [numbered('text', [paragraph('child')]), '<ol><li>text<p>child</p></li></ol>'],
  [
    block('task', 'text', [paragraph('child')], { checked: true }),
    '<ul><li><input type="checkbox" disabled checked> text<p>child</p></li></ul>',
  ],
  [
    block('toggle', 'text', [paragraph('child')]),
    '<details><summary>text</summary><p>child</p></details>',
  ],
  [
    block('quote', 'text', [bullet('a')]),
    '<blockquote><p>text</p><ul><li>a</li></ul></blockquote>',
  ],
  [block('callout', '', [paragraph('child')]), '<blockquote><p>child</p></blockquote>'],
  [
    block('code', 'a\n\n  <b>', [], { language: 'c++' }),
    '<pre><code class="language-c++">a\n\n  &lt;b&gt;</code></pre>',
  ],
  [block('equation', '', [], { expression: 'x < 2' }), '<p><code>x &lt; 2</code></p>'],
  [block('divider'), '<hr>'],
  [media('image'), `<p><img src="${ADDRESS}" alt="A &quot;file&quot;"></p>`],
  [media('video'), LINK],
  [media('audio'), LINK],
  [media('file'), LINK],
  [media('pdf'), LINK],
  [media('bookmark'), LINK],
  [media('embed'), LINK],
  [media('link_preview'), LINK],
  [
    block('table', '', [row('a', 'b'), row('c', 'd')]),
    '<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>',
  ],
  [row('a', 'b'), '<table><tr><td>a</td><td>b</td></tr></table>'],
];

const UNSUPPORTED = [
  'columns',
  'column',
  'child_page',
  'child_database',
  'synced_block',
  'template',
  'table_of_contents',
  'breadcrumb',
  'tabs',
  'tab',
  'link_to_page',
  'meeting_notes',
  'unsupported',
] as const;

/** A tag with its attributes, or a text. */
type Token = string | readonly [tag: string, attributes: Readonly<Record<string, string>>];

const element = (
  tag: string,
  attributes: Readonly<Record<string, string>>,
  ...content: readonly Token[]
): Token[] => [[tag, attributes], ...content, [`/${tag}`, {}]];
const inParagraph = (...content: readonly Token[]): Token[] => element('p', {}, ...content);

const REFERENCES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['nbsp', '\u00a0'],
]);

function decode(value: string): string {
  const [first = '', ...others] = value.split('&');
  const decoded = others.map((part) => {
    const end = part.indexOf(';');
    const char = REFERENCES.get(part.slice(0, end));
    if (end === -1 || char === undefined) throw new Error(`Unescaped & before ${part}`);
    return char + part.slice(end + 1);
  });
  return first + decoded.join('');
}

/** Reads only the HTML that `blocksToHtml` may write, and throws for anything else. */
function tokenize(html: string): Token[] {
  const tokens: Token[] = [];
  let position = 0;
  while (position < html.length) {
    const start = html.indexOf('<', position);
    const text = html.slice(position, start === -1 ? html.length : start);
    if (text.includes('>')) throw new Error(`Unescaped > in ${text}`);
    if (text !== '') tokens.push(decode(text));
    if (start === -1) break;

    const end = html.indexOf('>', start);
    const [head = '', ...values] = html.slice(start + 1, end).split('"');
    if (end === -1 || values.length % 2 !== 0) throw new Error('A tag has no end');
    const [tag = '', ...names] = [head, ...values.filter((_, index) => index % 2 === 1)]
      .join(' ')
      .split(' ')
      .filter((name) => name !== '');
    if (!/^\/?[a-z][a-z0-9]*$/.test(tag)) throw new Error(`Not a tag: ${tag}`);
    const attributes: Record<string, string> = {};
    let value = 0;
    for (const name of names) {
      if (!/^[a-z-]+=?$/.test(name)) throw new Error(`Not an attribute: ${name}`);
      attributes[name] = name.endsWith('=') ? decode(values[value++ * 2] ?? '') : '';
    }
    tokens.push([tag, attributes]);
    position = end + 1;
  }
  return tokens;
}

describe('blocksToHtml', () => {
  const cases = [
    ...SUPPORTED.map(([input, expected]) => ({ input, expected, count: 0 })),
    ...UNSUPPORTED.map((type) => ({
      input: block(type, '', [paragraph('child')]),
      expected: `<p>[${type}]</p><p>child</p>`,
      count: 1,
    })),
  ].map((entry) => ({ type: entry.input.type, ...entry }));

  it('has a case for every block type', () => {
    expect(cases.map(({ type }) => type).sort()).toEqual([...BLOCK_TYPES].sort());
  });

  it.each(cases)('writes $type', ({ type, input, expected, count }) => {
    const result = blocksToHtml([input]);
    expect(result.html).toBe(expected);
    expect([...result.unsupported]).toEqual(count === 0 ? [] : [[type, count]]);
  });

  describe('output', () => {
    it('is a fragment without a title', () => {
      expect(blocksToHtml([])).toEqual({ html: '', unsupported: new Map() });
      expect(blocksToHtml([paragraph('a')], {}).html).toBe('<p>a</p>');
    });

    it('is a complete document with a title', () => {
      const { html } = blocksToHtml([paragraph('a')], { title: '</title><script>"&amp;' });
      expect(html).toBe(
        [
          '<!doctype html>',
          '<html>',
          '<head>',
          '<meta charset="utf-8">',
          '<title>&lt;/title&gt;&lt;script&gt;"&amp;amp;</title>',
          '</head>',
          '<body><p>a</p></body>',
          '</html>',
          '',
        ].join('\n'),
      );
      expect(blocksToHtml([], { title: '' }).html).toContain('<title></title>');
    });

    it('does not change its input', () => {
      const input = deepFreeze(cases.map((entry) => entry.input));
      const before = structuredClone(input);
      expect(blocksToHtml(input)).toEqual(blocksToHtml(before));
      expect(input).toEqual(before);
    });

    it('counts every unsupported block, also in nested blocks', () => {
      const { html, unsupported } = blocksToHtml([
        block('columns', '', [
          block('column', '', [bullet('a', [block('child_page')])]),
          block('column'),
        ]),
      ]);
      expect(html).toBe(
        '<p>[columns]</p><p>[column]</p><ul><li>a<p>[child_page]</p></li></ul><p>[column]</p>',
      );
      expect([...unsupported]).toEqual([
        ['columns', 1],
        ['column', 2],
        ['child_page', 1],
      ]);
    });

    it('escapes the name of an unknown type', () => {
      const type = '<script>' as string as BlockType;
      const { html, unsupported } = blocksToHtml([block(type)]);
      expect(html).toBe('<p>[&lt;script&gt;]</p>');
      expect([...unsupported]).toEqual([['<script>', 1]]);
    });
  });

  describe('lists', () => {
    it('keeps three levels of mixed blocks nested', () => {
      const input = [
        numbered('one', [
          bullet('two', [block('quote', 'three', [block('task', 'four')]), block('code', 'a')]),
          bullet('next'),
        ]),
        numbered('last'),
      ];
      expect(write(...input)).toBe(
        '<ol><li>one<ul><li>two<blockquote><p>three</p>' +
          '<ul><li><input type="checkbox" disabled> four</li></ul></blockquote>' +
          '<pre><code>a</code></pre></li><li>next</li></ul></li><li>last</li></ol>',
      );
    });

    it('shares a list only between neighboring items of one type', () => {
      expect(write(bullet('a'), bullet('b'), block('task', 'c'), numbered('d'))).toBe(
        '<ul><li>a</li><li>b</li></ul>' +
          '<ul><li><input type="checkbox" disabled> c</li></ul><ol><li>d</li></ol>',
      );
      expect(write(numbered('a'), paragraph('b'), numbered('c'))).toBe(
        '<ol><li>a</li></ol><p>b</p><ol><li>c</li></ol>',
      );
    });
  });

  describe('text, code and tables', () => {
    it('keeps formatting, links and line breaks', () => {
      const text = [span('a\nb', { bold: true }, ADDRESS), span('c', { color: 'red' })];
      expect(write({ type: 'paragraph', text })).toBe(
        `<p><a href="${ADDRESS}"><strong>a<br>b</strong></a><span data-color="red">c</span></p>`,
      );
    });

    it.each(['ts', 'c++', 'C#', 'objective-c', 'x_86'])('writes the language %j', (language) => {
      expect(write(block('code', 'a', [], { language }))).toBe(
        `<pre><code class="language-${language}">a</code></pre>`,
      );
    });

    it.each(['', 'plain text', 'a"b', 'ts\n', 'é', '<b>'])('leaves out the language %j', (name) => {
      expect(write(block('code', 'a', [], { language: name }))).toBe('<pre><code>a</code></pre>');
    });

    it('uses the text of an equation without an expression', () => {
      expect(write(block('equation', 'x'))).toBe('<p><code>x</code></p>');
    });

    it('writes blocks that cannot be in a table after it', () => {
      const input = block('table', '', [
        { ...row('a'), children: [paragraph('b')] },
        paragraph('c'),
        row('d'),
      ]);
      expect(write(input)).toBe(
        '<table><tr><td>a</td></tr><tr><td>d</td></tr></table><p>b</p><p>c</p>',
      );
    });
  });

  describe('URLs', () => {
    it.each([
      ['http://example.com/', 'http://example.com/'],
      ['mailto:a@example.com', 'mailto:a@example.com'],
      ['https://example.com/?a=1&b="<', 'https://example.com/?a=1&amp;b=%22%3C'],
      ['\u0000 HTTPS://exam\nple.com/a b', 'https://example.com/a%20b'],
    ])('writes %j', (url, href) => {
      const text = [span('a', {}, url)];
      expect(write({ type: 'paragraph', text })).toBe(`<p><a href="${href}">a</a></p>`);
      expect(write(block('file', 'a', [], { url }))).toBe(`<p><a href="${href}">a</a></p>`);
      expect(write(block('image', 'a', [], { url }))).toBe(`<p><img src="${href}" alt="a"></p>`);
    });

    it.each([
      'javascript:alert(1)',
      ' java\nscript:alert(1)',
      'data:text/html,a',
      'ftp://example.com/a',
      'tel:+123',
      '/a',
      '//example.com/a',
      'https://',
      '',
    ])('refuses %j and keeps the caption', (url) => {
      const text = [span('a', { bold: true }, url)];
      expect(write({ type: 'paragraph', text })).toBe('<p><strong>a</strong></p>');
      for (const [type, captioned, empty] of [
        ['image', '<p><img alt="a"></p>', '<p><img alt=""></p>'],
        ['embed', '<p><strong>a</strong></p>', '<p></p>'],
      ] as const) {
        const result = blocksToHtml([{ type, text, url }, block(type, '', [], { url })]);
        expect(result.html).toBe(captioned + empty);
        expect([...result.unsupported]).toEqual([[type, 2]]);
      }
    });

    it('counts a missing URL', () => {
      const result = blocksToHtml([block('video', 'a'), block('image', '"a"')]);
      expect(result.html).toBe('<p>a</p><p><img alt="&quot;a&quot;"></p>');
      expect([...result.unsupported]).toEqual([
        ['video', 1],
        ['image', 1],
      ]);
    });

    it('uses the URL or an empty description when there is no caption', () => {
      expect(write(block('bookmark', ' ', [], { url: ADDRESS }))).toBe(
        `<p><a href="${ADDRESS}">${ADDRESS}</a></p>`,
      );
      expect(write(block('image', '', [], { url: ADDRESS }))).toBe(
        `<p><img src="${ADDRESS}" alt=""></p>`,
      );
    });

    it('has no link inside the caption', () => {
      const text = [span('a', { bold: true }, 'https://example.com/b')];
      expect(write({ type: 'pdf', text, url: ADDRESS })).toBe(
        `<p><a href="${ADDRESS}"><strong>a</strong></a></p>`,
      );
    });
  });

  describe('escaping', () => {
    it('replaces what HTML and UTF-8 cannot hold', () => {
      expect(write(paragraph('\u0000a\ud800b\udc00 \u{1f600}'))).toBe(
        '<p>\ufffda\ufffdb\ufffd \u{1f600}</p>',
      );
      expect(write(block('code', 'a\r\nb\rc'))).toBe('<pre><code>a\nb\nc</code></pre>');
    });

    it('is checked by a tokenizer that reads tags', () => {
      expect(tokenize('<a href="&quot;">b &lt;</a>')).toEqual([
        ['a', { 'href=': '"' }],
        'b <',
        ['/a', {}],
      ]);
    });

    it.each(['<p a=b>', '<p a="b>', '<!-- a -->', '<P>', 'a > b', 'a & b', '&#60;', '&copy;'])(
      'is checked by a tokenizer that refuses %j',
      (html) => {
        expect(() => tokenize(html)).toThrow();
      },
    );

    it('keeps 2,000 random texts as text everywhere', () => {
      const pieces = [
        '<',
        '>',
        '&',
        '"',
        "'",
        '`',
        '-->',
        '<!--',
        ']]>',
        '\u0000',
        '\ud800',
        '\udc00',
        '\u00a0',
        '</p>',
        '</code>',
        '</title>',
        '<img src=x onerror=a>',
        ' onclick="a',
        '&lt;',
        '&#60;',
        '&copy',
        'a',
      ];
      let seed = 396;
      const random = (limit: number): number => {
        seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
        return Math.floor((seed / 2 ** 32) * limit);
      };

      for (let run = 0; run < 2_000; run += 1) {
        const length = 1 + random(12);
        const middle = Array.from({ length }, () => pieces[random(pieces.length)]).join('');
        const text = `x${middle}x`;
        const shown = text.replaceAll('\u0000', '\ufffd').toWellFormed();
        const url = `https://example.com/${text}`;
        const { href } = new URL(url);
        const type = text as string as BlockType;
        const blocks = [
          { type: 'paragraph', text: [span(text, { color: text }, url)] } as const,
          block('code', text, [], { language: `${text}<` }),
          block('equation', '', [], { expression: text }),
          block('image', text, [], { url }),
          block('image', text, [], { url: `javascript:${text}` }),
          block('file', text, [], { url: `mailto:${text}` }),
          block('embed', '', [], { url }),
          block('embed', text, [], { url: `javascript:${text}` }),
          row(text),
          block(type),
        ];
        const { html } = blocksToHtml(blocks, { title: text });
        expect(html).toContain(`<body>${write(...blocks)}</body>`);

        const doctype = '<!doctype html>\n';
        expect(html.startsWith(doctype)).toBe(true);
        const tokens = tokenize(html.slice(doctype.length)).filter((token) => token !== '\n');
        expect(tokens).toEqual(
          element(
            'html',
            {},
            ...element(
              'head',
              {},
              ['meta', { 'charset=': 'utf-8' }],
              ...element('title', {}, shown),
            ),
            ...element(
              'body',
              {},
              ...inParagraph(
                ...element(
                  'a',
                  { 'href=': href },
                  ...element('span', { 'data-color=': shown }, shown),
                ),
              ),
              ...element('pre', {}, ...element('code', {}, shown)),
              ...inParagraph(...element('code', {}, shown)),
              ...inParagraph(['img', { 'src=': href, 'alt=': shown }]),
              ...inParagraph(['img', { 'alt=': shown }]),
              ...inParagraph(...element('a', { 'href=': new URL(`mailto:${text}`).href }, shown)),
              ...inParagraph(...element('a', { 'href=': href }, `https://example.com/${shown}`)),
              ...inParagraph(shown),
              ...element('table', {}, ...element('tr', {}, ...element('td', {}, shown))),
              ...inParagraph(`[${shown}]`),
            ),
          ),
        );
      }
    }, 60_000);
  });

  describe('large input', () => {
    /** The CPU time of the fastest of three runs. */
    const cpuMsOf = (blocks: readonly MarkdownBlock[], check: (html: string) => void): number => {
      const runs = [1, 2, 3].map(() => {
        const started = process.threadCpuUsage();
        const { html } = blocksToHtml(blocks);
        const cpu = process.threadCpuUsage(started);
        check(html);
        return (cpu.user + cpu.system) / 1_000;
      });
      return Math.min(...runs);
    };

    it('writes 100,000 blocks', () => {
      const blocks = Array.from({ length: 20_000 }, () => [
        numbered('a < b'),
        paragraph('a\nb'),
        media('image'),
        row('a', 'b'),
        block('child_page'),
      ]).flat();
      const cpuMs = cpuMsOf(blocks, (html) => {
        expect(html.startsWith('<ol><li>a &lt; b</li></ol><p>a<br>b</p>')).toBe(true);
        expect(html.split('<p>[child_page]</p>')).toHaveLength(20_001);
      });
      expect(cpuMs).toBeLessThan(MAX_LARGE_CPU_MS);
    }, 60_000);

    it('writes a table with 100,000 rows', () => {
      const rows = Array.from({ length: 100_000 }, () => row('a'));
      const cpuMs = cpuMsOf([block('table', '', rows)], (html) => {
        expect(html.split('<tr>')).toHaveLength(100_001);
      });
      expect(cpuMs).toBeLessThan(MAX_LARGE_CPU_MS);
    }, 60_000);

    it.each([
      ['bulleted_list_item', '<ul><li>a', '</li></ul>'],
      ['toggle', '<details><summary>a</summary>', '</details>'],
      ['quote', '<blockquote><p>a</p>', '</blockquote>'],
      ['paragraph', '<p>a</p>', ''],
      ['columns', '<p>[columns]</p>', ''],
      ['table', '<table></table>', ''],
    ] as const)(
      'writes %s nested 5,000 deep',
      (type, start, end) => {
        let nested = block(type, 'a');
        for (let depth = 1; depth < 5_000; depth += 1) nested = block(type, 'a', [nested]);
        const cpuMs = cpuMsOf([nested], (html) => {
          expect(html === start.repeat(5_000) + end.repeat(5_000)).toBe(true);
        });
        expect(cpuMs).toBeLessThan(MAX_LARGE_CPU_MS);
      },
      60_000,
    );
  });
});
