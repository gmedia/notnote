import { describe, expect, it } from 'vitest';
import { BLOCK_TYPES } from '@notnote/shared';
import type { BlockType, RichTextAnnotations, RichTextSpan } from '@notnote/shared';
import { blocksToMarkdown } from '../src/index';
import type { BlocksMarkdown, MarkdownBlock } from '../src/index';

const MAX_LARGE_CPU_MS = 6_000;
const MAX_SCALING_RATIO = 40;
const URL = 'https://example.com/a';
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
const row = (...cells: (string | RichTextSpan)[]): MarkdownBlock => ({
  type: 'table_row',
  cells: cells.map((cell) => [typeof cell === 'string' ? span(cell) : cell]),
});

function write(...blocks: readonly MarkdownBlock[]): string {
  return blocksToMarkdown(blocks).markdown;
}

function page(...lines: readonly string[]): string {
  return `${lines.join('\n')}\n`;
}

/** The CPU time of the fastest of three runs, after one run to warm up. */
function cpuMsOf(blocks: readonly MarkdownBlock[], check: (result: BlocksMarkdown) => void) {
  const timedRun = (): number => {
    const started = process.threadCpuUsage();
    const result = blocksToMarkdown(blocks);
    const cpu = process.threadCpuUsage(started);
    check(result);
    return (cpu.user + cpu.system) / 1_000;
  };
  timedRun();
  return Math.min(timedRun(), timedRun(), timedRun());
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

const media = (type: BlockType): MarkdownBlock => block(type, 'A file', [], { url: URL });
const withChild = (type: BlockType): MarkdownBlock => block(type, 'lost', [paragraph('child')]);
const comment = (type: BlockType): string => page(`<!-- ${type} -->`, '', 'child');

const SUPPORTED: readonly (readonly [MarkdownBlock, string])[] = [
  [paragraph('text'), page('text')],
  [block('heading1', 'text'), page('# text')],
  [block('heading2', 'text'), page('## text')],
  [block('heading3', 'text'), page('### text')],
  [block('heading4', 'text'), page('#### text')],
  [bullet('text'), page('- text')],
  [numbered('text'), page('1. text')],
  [block('task', 'text', [], { checked: true }), page('- [x] text')],
  [block('toggle', 'text', [paragraph('child')]), page('- text', '', '  child')],
  [block('quote', 'text'), page('> text')],
  [block('callout', 'text', [paragraph('child')]), page('> text', '>', '> child')],
  [block('code', 'a\n\n  b', [], { language: 'ts' }), page('```ts', 'a', '', '  b', '```')],
  [block('equation', '', [], { expression: 'x^2' }), page('$$', 'x^2', '$$')],
  [block('divider'), page('---')],
  [media('image'), page(`![A file](${URL})`)],
  [media('video'), page(`[A file](${URL})`)],
  [media('audio'), page(`[A file](${URL})`)],
  [media('file'), page(`[A file](${URL})`)],
  [media('pdf'), page(`[A file](${URL})`)],
  [media('bookmark'), page(`[A file](${URL})`)],
  [media('embed'), page(`[A file](${URL})`)],
  [media('link_preview'), page(`[A file](${URL})`)],
  [
    block('table', '', [row('a', 'b'), row('c', 'd')]),
    page('| a | b |', '| --- | --- |', '| c | d |'),
  ],
  [row('a', 'b'), page('| a | b |', '| --- | --- |')],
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

describe('blocksToMarkdown', () => {
  const cases = [
    ...SUPPORTED.map(([input, expected]) => ({ input, expected, count: 0 })),
    ...UNSUPPORTED.map((type) => ({ input: withChild(type), expected: comment(type), count: 1 })),
  ].map((entry) => ({ type: entry.input.type, ...entry }));

  it('has a case for every block type', () => {
    expect(cases.map(({ type }) => type).sort()).toEqual([...BLOCK_TYPES].sort());
  });

  it.each(cases)('writes $type', ({ type, input, expected, count }) => {
    const result = blocksToMarkdown([input]);
    expect(result.markdown).toBe(expected);
    expect([...result.unsupported]).toEqual(count === 0 ? [] : [[type, count]]);
  });

  describe('output', () => {
    it('is empty for no blocks and otherwise ends with one line break', () => {
      expect(blocksToMarkdown([])).toEqual({ markdown: '', unsupported: new Map() });
      expect(write(paragraph(''))).toBe('\n');
      expect(write(paragraph('a'), paragraph(''), paragraph('b'))).toBe(page('a', '', 'b'));
      expect(write(paragraph('a\n\n'))).toBe(page('a&#10;&#10;'));
    });

    it('does not change its input', () => {
      const input = deepFreeze(SUPPORTED.map(([value]) => value));
      const before = structuredClone(input);
      expect(blocksToMarkdown(input)).toEqual(blocksToMarkdown(before));
      expect(input).toEqual(before);
    });

    it('writes children after a block that cannot contain them', () => {
      expect(write(block('heading1', 'a', [paragraph('b', [bullet('c')])]), paragraph('d'))).toBe(
        page('# a', '', 'b', '', '- c', '', 'd'),
      );
      expect(write(block('table', '', [row('a'), paragraph('b')]))).toBe(
        page('| a |', '| --- |', '', 'b'),
      );
      expect(write({ ...row('a'), children: [paragraph('b')] })).toBe(
        page('| a |', '| --- |', '', 'b'),
      );
    });
  });

  describe('unsupported blocks', () => {
    it('counts every type, also in nested blocks', () => {
      const result = blocksToMarkdown([
        block('columns', '', [
          block('column', '', [bullet('a', [block('child_page')])]),
          block('column', '', [block('unsupported')]),
        ]),
      ]);
      expect(result.markdown).toBe(
        page(
          '<!-- columns -->',
          '',
          '<!-- column -->',
          '',
          '- a',
          '',
          '  <!-- child_page -->',
          '',
          '<!-- column -->',
          '',
          '<!-- unsupported -->',
        ),
      );
      expect([...result.unsupported]).toEqual([
        ['columns', 1],
        ['column', 2],
        ['child_page', 1],
        ['unsupported', 1],
      ]);
    });

    it('counts a supported block that has nothing to write', () => {
      const result = blocksToMarkdown([
        block('image'),
        block('table'),
        block('table', '', [row()]),
      ]);
      expect(result.markdown).toBe(
        page('<!-- image -->', '', '<!-- table -->', '', '<!-- table -->'),
      );
      expect([...result.unsupported]).toEqual([
        ['image', 1],
        ['table', 2],
      ]);
    });

    it('cannot be closed early by the type or the content', () => {
      const type = '--><script>' as string as BlockType;
      const result = blocksToMarkdown([block(type, '--> text', [paragraph('-->')])]);
      expect(result.markdown).toBe(page('<!-- ____script_ -->', '', '\\--\\>'));
      expect([...result.unsupported]).toEqual([['--><script>', 1]]);
    });
  });

  describe('lists', () => {
    it('keeps three levels of mixed blocks nested', () => {
      const input = [
        numbered('one', [
          bullet('two', [
            block('quote', 'three', [block('task', 'four')]),
            block('code', 'a\n\nb'),
            block('table', '', [row('c')]),
          ]),
          bullet('next'),
        ]),
        numbered('last'),
      ];
      expect(write(...input)).toBe(
        page(
          '1. one',
          '   - two',
          '',
          '     > three',
          '     >',
          '     > - [ ] four',
          '',
          '     ```',
          '     a',
          '',
          '     b',
          '     ```',
          '',
          '     | c |',
          '     | --- |',
          '   - next',
          '2. last',
        ),
      );
    });

    it('indents by the width of the number', () => {
      const items = Array.from({ length: 10 }, () => numbered('a'));
      expect(write(...items, numbered('b\nc', [paragraph('d')]))).toContain(
        page('10. a', '11. b\\', '    c', '', '    d'),
      );
    });

    it('starts numbers again after another block', () => {
      expect(write(numbered('a'), numbered('b'), paragraph('c'), numbered('d'))).toBe(
        page('1. a', '2. b', '', 'c', '', '1. d'),
      );
    });

    it('does not merge two lists that follow each other', () => {
      expect(write(bullet('a'), block('task', 'b'), block('toggle', 'c'), numbered('d'))).toBe(
        page('- a', '', '* [ ] b', '', '- c', '', '1. d'),
      );
      expect(write(numbered('a'), paragraph(''), numbered('b'))).toBe(page('1. a', '', '1) b'));
      expect(write(paragraph('a', [bullet('b')]), bullet('c'))).toBe(
        page('a', '', '- b', '', '* c'),
      );
    });

    it('keeps empty items and quotes apart from the text above', () => {
      expect(write(bullet('a', [bullet('')]))).toBe(page('- a', '', '  -'));
      expect(write(bullet('', [paragraph('a')]), bullet(''))).toBe(page('-', '  a', '-'));
      expect(write(block('quote', '', [paragraph('a')]))).toBe(page('>', '> a'));
      expect(write(block('quote', 'a'), block('quote', 'b'))).toBe(page('> a', '', '> b'));
    });
  });

  describe('text', () => {
    it.each([
      ['# a', '\\# a'],
      ['- a', '\\- a'],
      ['+ a', '\\+ a'],
      ['> a', '\\> a'],
      ['1. a', '1\\. a'],
      ['1) a', '1\\) a'],
      ['---', '\\---'],
      ['===', '\\==='],
      ['```', '\\`\\`\\`'],
      [':-:', '\\:-:'],
      ['$$', '\\$$'],
      ['    a', '&#32;   a'],
      ['\ta', '&#9;a'],
      ['<b>', '\\<b\\>'],
    ])('keeps %j plain at the start of every line', (text, expected) => {
      expect(write(paragraph(text))).toBe(page(expected));
      expect(write(paragraph(`x\n${text}`))).toBe(page('x\\', expected));
      expect(write(bullet(text))).toBe(page(`- ${expected}`));
      expect(write(block('quote', text))).toBe(page(`> ${expected}`));
    });

    it('writes line breaks without HTML', () => {
      const spans = [span('a\r', { bold: true }), span('\nb'), span('\n\nc')];
      expect(write({ type: 'paragraph', text: spans })).toBe(page('**a**\\', 'b\\', '\\', 'c'));
      expect(write({ type: 'heading1', text: spans })).toBe(page('# **a**&#10;b&#10;&#10;c'));
    });

    it('leaves out formatting that needs HTML', () => {
      const text = [span('a', { underline: true, bold: true }), span('b', { color: 'red"><i>' })];
      expect(write({ type: 'paragraph', text })).toBe(page('**a**b'));
    });

    it('keeps a # at the end of a heading', () => {
      expect(write(block('heading1', 'a ##'))).toBe(page('# a \\##'));
      expect(write(block('heading1', 'C#'))).toBe(page('# C#'));
      expect(write(block('heading1'))).toBe(page('#'));
    });

    it('does not turn a link into an image', () => {
      const text = [span('See!'), span('a', {}, URL)];
      expect(write({ type: 'paragraph', text })).toBe(page(`See\\![a](${URL})`));
    });
  });

  describe('code and equations', () => {
    it.each([
      ['', '```'],
      ['a `b`', '```'],
      ['```', '````'],
      ['a ````` b ``', '``````'],
    ])('uses a fence that is longer than the backticks in %j', (code, fence) => {
      const lines = code === '' ? [fence, fence] : [fence, code, fence];
      expect(write(block('code', code))).toBe(page(...lines));
    });

    it('keeps the language on the line of the fence', () => {
      const code = block('code', 'a', [], { language: ' c`\n# ' });
      expect(write(code)).toBe(page('```c #', 'a', '```'));
    });

    it('keeps an equation in one block without HTML', () => {
      const expression = 'a <b> $$\n\n  - c < d\n|\t-\n1. e';
      expect(write(block('equation', '', [], { expression }))).toBe(
        page('$$', 'a \\lt b> $ $', '{}- c < d', '{}|\t-', '{}1. e', '$$'),
      );
    });
  });

  describe('tables', () => {
    it('escapes pipes and line breaks in cells', () => {
      const cells = [
        row('a|b\nc', span('d|e', { code: true })),
        row(span('f\\|g', { code: true }), span('h', {}, 'https://example.com/?a|b')),
      ];
      expect(write(block('table', '', cells))).toBe(
        page(
          '| a\\|b&#10;c | `d\\|e` |',
          '| --- | --- |',
          '| f\\\\\\|g | [h](https://example.com/?a%7Cb) |',
        ),
      );
    });

    it('makes the header as wide as the widest row', () => {
      expect(write(block('table', '', [row('a'), row('b', 'c')]))).toBe(
        page('| a |  |', '| --- | --- |', '| b | c |'),
      );
    });
  });

  describe('links', () => {
    it.each([
      ['https://example.com/a b', 'https://example.com/a%20b'],
      ['https://example.com/a_(b)', 'https://example.com/a_%28b%29'],
      [' https://exam\r\nple.com/a\n', 'https://example.com/a'],
      ['https://example.com/<b>`"', 'https://example.com/%3Cb%3E%60%22'],
    ])('writes %j as one link', (url, target) => {
      expect(write(block('image', 'a', [], { url }))).toBe(page(`![a](${target})`));
      expect(write(block('file', 'a', [], { url }))).toBe(page(`[a](${target})`));
      expect(write({ type: 'paragraph', text: [span('a', {}, url)] })).toBe(page(`[a](${target})`));
    });

    it('uses the URL or an empty description when there is no caption', () => {
      expect(write(block('bookmark', '', [], { url: URL }))).toBe(page(`[${URL}](${URL})`));
      expect(write(block('image', '', [], { url: URL }))).toBe(page(`![](${URL})`));
    });

    it('has no link inside the caption', () => {
      const text = [span('a]\nb', { bold: true }, 'https://example.com/b')];
      expect(write({ type: 'video', text, url: URL })).toBe(page(`[**a\\]**&#10;**b**](${URL})`));
    });

    it.each(['javascript:alert(1)', 'java\nscript:alert(1)'])('writes %j as text', (url) => {
      expect(write(block('embed', '', [], { url }))).toBe(page('javascript:alert(1)'));
      expect(write(block('image', 'a', [], { url }))).toBe(page('a (javascript:alert(1))'));
      expect(write({ type: 'paragraph', text: [span('a', {}, url)] })).toBe(page('a'));
    });

    it('writes only the caption when the URL is missing', () => {
      expect(write(block('image', 'a'))).toBe(page('a'));
    });
  });

  describe('large input', () => {
    it('writes 100,000 blocks within the scaling budget', () => {
      const measure = (size: number): number => {
        const blocks = Array.from({ length: size / 5 }, (_, index) => [
          numbered(`# item ${index}`),
          paragraph('a\nb'),
          media('image'),
          row('a|b', 'c'),
          block('child_page'),
        ]).flat();
        return cpuMsOf(blocks, ({ markdown, unsupported }) => {
          expect(markdown.startsWith('1. \\# item 0\n\na\\\nb\n')).toBe(true);
          expect(markdown.endsWith('\n<!-- child_page -->\n')).toBe(true);
          expect(unsupported.get('child_page')).toBe(size / 5);
        });
      };
      const small = measure(10_000);
      const large = measure(100_000);
      expect(large).toBeLessThan(MAX_LARGE_CPU_MS);
      expect(large / small).toBeLessThan(MAX_SCALING_RATIO);
    }, 60_000);

    it('writes a table with 100,000 rows', () => {
      const rows = Array.from({ length: 100_000 }, () => row('a'));
      const cpuMs = cpuMsOf([block('table', '', rows)], ({ markdown }) => {
        expect(markdown.split('\n')).toHaveLength(100_002);
      });
      expect(cpuMs).toBeLessThan(MAX_LARGE_CPU_MS);
    }, 60_000);

    it.each([
      ['bulleted_list_item', `${'  '.repeat(4_999)}- a\n`],
      ['quote', `${'> '.repeat(5_000)}a\n`],
      ['paragraph', '\n\na\n'],
      ['columns', '\n\n<!-- columns -->\n'],
      ['table', '\n\n<!-- table -->\n'],
    ] as const)(
      'writes %s nested 5,000 deep',
      (type, end) => {
        let nested = block(type, 'a');
        for (let depth = 1; depth < 5_000; depth += 1) nested = block(type, 'a', [nested]);
        const cpuMs = cpuMsOf([nested], ({ markdown }) => {
          expect(markdown.endsWith(end)).toBe(true);
        });
        expect(cpuMs).toBeLessThan(MAX_LARGE_CPU_MS);
      },
      60_000,
    );
  });
});
