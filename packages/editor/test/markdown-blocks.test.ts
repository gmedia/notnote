import { describe, expect, it } from 'vitest';
import type { BlockType, RichTextAnnotations, RichTextSpan } from '@notnote/shared';
import { blocksToMarkdown, markdownToBlocks } from '../src/index';
import type { MarkdownBlock } from '../src/index';

const MAX_CPU_MS = 2_000;
const TIMEOUT_MS = 60_000;
const MEGABYTE = 1_000_000;
const URL = 'https://example.com/a';

type Format = Partial<RichTextAnnotations>;

function span(text: string, format: Format = {}, link: string | null = null): RichTextSpan {
  const annotations = {
    bold: false,
    italic: false,
    strikethrough: false,
    underline: false,
    code: false,
    color: 'default',
    ...format,
  };
  return { text, annotations, link };
}

type Text = string | readonly RichTextSpan[];
const spans = (text: Text): readonly RichTextSpan[] =>
  typeof text !== 'string' ? text : text === '' ? [] : [span(text)];
const leaf = (type: BlockType, text: Text, props: Partial<MarkdownBlock> = {}): MarkdownBlock => ({
  type,
  text: spans(text),
  ...props,
});
const paragraph = (text: Text): MarkdownBlock => leaf('paragraph', text);
const nest =
  (type: BlockType, props: Partial<MarkdownBlock> = {}) =>
  (text: Text, ...children: readonly MarkdownBlock[]): MarkdownBlock =>
    leaf(type, text, { children, ...props });
const bullet = nest('bulleted_list_item');
const numbered = nest('numbered_list_item');
const quote = nest('quote');
const todo = nest('task', { checked: false });
const done = nest('task', { checked: true });
const code = (text: string, language?: string): MarkdownBlock =>
  leaf('code', text, language === undefined ? {} : { language });
const image = (text: Text, url = URL): MarkdownBlock => leaf('image', text, { url });
const equation = (expression: string): MarkdownBlock => ({ type: 'equation', expression });
const divider: MarkdownBlock = { type: 'divider' };
const table = (...rows: readonly (readonly Text[])[]): MarkdownBlock => ({
  type: 'table',
  children: rows.map((cells) => ({ type: 'table_row', cells: cells.map(spans) })),
});

const bold = (text: string): RichTextSpan => span(text, { bold: true });
const italic = (text: string): RichTextSpan => span(text, { italic: true });
const strike = (text: string): RichTextSpan => span(text, { strikethrough: true });
const inlineCode = (text: string): RichTextSpan => span(text, { code: true });
const link = (text: string, url = URL): RichTextSpan => span(text, {}, url);

const BLOCKS: readonly (readonly [string, readonly MarkdownBlock[]])[] = [
  ['', []],
  [' \n\t\n', []],
  ['a', [paragraph('a')]],
  ['a\nb\n\n   c', [paragraph('a b'), paragraph('c')]],
  ['a\r\nb\r\n\r\nc\rd', [paragraph('a b'), paragraph('c d')]],

  ['# a\n## b\n### c', [leaf('heading1', 'a'), leaf('heading2', 'b'), leaf('heading3', 'c')]],
  ['#### a\n##### b\n###### c', ['a', 'b', 'c'].map((text) => leaf('heading4', text))],
  ['#\ta ##  \n#\n# #', [leaf('heading1', 'a'), leaf('heading1', ''), leaf('heading1', '')]],
  ['# a#\n# a \\#', [leaf('heading1', 'a#'), leaf('heading1', 'a #')]],
  ['#a\n####### b', [paragraph('#a ####### b')]],
  ['a\n# b\nc', [paragraph('a'), leaf('heading1', 'b'), paragraph('c')]],
  ['a\n===', [paragraph('a ===')]],

  ['- a\n* b\n+ c', [bullet('a'), bullet('b'), bullet('c')]],
  ['1. a\n2) b\n10. c', [numbered('a'), numbered('b'), numbered('c')]],
  ['-a\n1.b\n1234567890. c', [paragraph('-a 1.b 1234567890. c')]],
  ['- a\n\n  b\n\n  - c\n- d', [bullet('a', paragraph('b'), bullet('c')), bullet('d')]],
  ['- a\n  1. b\n     > c', [bullet('a', numbered('b', quote('c')))]],
  ['- - a\n  - b', [bullet('', bullet('a'), bullet('b'))]],
  ['-\n  a\n-\n\n  b', [bullet('', paragraph('a')), bullet(''), paragraph('b')]],
  ['- a\nb\n\nc', [bullet('a b'), paragraph('c')]],
  ['a\n2. b\n-\n1. c', [paragraph('a 2. b -'), numbered('c')]],
  ['-\ta\n\n\tb', [bullet('a', paragraph('b'))]],
  ['- ```\n  a\n\n   b\n  ```', [bullet('', code('a\n\n b'))]],
  ['- # a\n  b', [bullet('', leaf('heading1', 'a'), paragraph('b'))]],

  ['- [ ] a\n- [x] b\n* [X] c', [todo('a'), done('b'), done('c')]],
  ['1. [x] a', [done('a')]],
  ['- [ ]\n\n  a', [todo('', paragraph('a'))]],
  ['- [ ] a\n  - [x] b', [todo('a', done('b'))]],
  ['- [x]a\n- \\[ ] b\n\n[ ] c', [bullet('[x]a'), bullet('[ ] b'), paragraph('[ ] c')]],

  ['> a\n>b\nc\n\n> d', [quote('a b c'), quote('d')]],
  ['> a\n>\n> b\n> > c', [quote('a', paragraph('b'), quote('c'))]],
  ['> - a\n>   b\n> 1. c', [quote('', bullet('a b'), numbered('c'))]],
  ['>\n> a', [quote('', paragraph('a'))]],
  ['>\ta\n>\n>\t  b\n>\n>\t b', [quote('a', code('b'), paragraph('b'))]],

  ['```ts\na *b*\n\n  c\n```\nd', [code('a *b*\n\n  c', 'ts'), paragraph('d')]],
  ['~~~~ c\\+ x\n~~~\n```\n~~~~~', [code('~~~\n```', 'c+ x')]],
  ['```\n```', [code('')]],
  ['  ```\n    a\n b\n  ```', [code('  a\nb')]],
  ['``` a`b', [paragraph('``` a`b')]],
  ['> ```\n> a\nb', [quote('', code('a')), paragraph('b')]],
  ['```js\na\n', [code('a\n', 'js')]],
  ['```', [code('')]],

  ['    a\n\n      b\n\nc', [code('a\n\n  b'), paragraph('c')]],
  ['\ta\n  \tb', [code('a\nb')]],
  ['a\n    b', [paragraph('a b')]],
  ['-     a', [bullet('', code('a'))]],

  ['---\n***\n_ _ _\n- - -', [divider, divider, divider, divider]],
  ['a\n---\n--\n*-*', [paragraph('a'), divider, paragraph([span('-- '), italic('-')])]],

  ['a|b\n-|:-:\nc|d', [table(['a', 'b'], ['c', 'd'])]],
  ['| a |\n| --- |\n| b | c |\n|  |\n\nd', [table(['a'], ['b', 'c'], ['']), paragraph('d')]],
  ['a\n| b |\n|---|\n> c', [paragraph('a'), table(['b']), quote('c')]],
  ['| `a\\|b` | c\\|d |\n|-|-|', [table([[inlineCode('a|b')], 'c|d'])]],
  ['| ![a](b) |\n|-|', [table([[link('a', 'b')]])]],
  ['| a | b |\n| - |', [paragraph('| a | b | | - |')]],
  ['| a |\n| -', [table(['a'])]],
  ['| a |\n|', [paragraph('| a | |')]],
  ['| a |\n|-|\n| b', [table(['a'], ['b'])]],
  ['- | a |\n  |-|\n  | b |', [bullet('', table(['a'], ['b']))]],

  ['$$\na\n\n  b_1\n$$', [equation('a\n\n  b_1')]],
  ['$$ x^2 $$\na\n$$\ny$$', [equation('x^2'), paragraph('a'), equation('y')]],
  ['$$a$$ and $$b$$', [paragraph('$$a$$ and $$b$$')]],
  ['$$\na', [equation('a')]],

  [`![a *b*](${URL} "t")`, [image([span('a '), italic('b')])]],
  [`![](${URL})`, [image('')]],
  [`- ![a](${URL})\n\n  b`, [bullet('', image('a'), paragraph('b'))]],
  [`![a](${URL}) b`, [paragraph([link('a'), span(' b')])]],
  ['![a](javascript:b)', [paragraph('a')]],
];

const INLINE: readonly (readonly [string, Text])[] = [
  ['**a** __b__', [bold('a'), span(' '), bold('b')]],
  ['*a* _b_', [italic('a'), span(' '), italic('b')]],
  ['~~a~~ ~b~ ~~~c~~~', [strike('a'), span(' ~b~ ~~~c~~~')]],
  ['***a** b*', [span('a', { bold: true, italic: true }), italic(' b')]],
  ['**a *b***', [bold('a '), span('b', { bold: true, italic: true })]],
  ['*a **b*', [span('*a *'), italic('b')]],
  ['a_b_c __d__e', 'a_b_c __d__e'],
  ['a*b*c ** d ** *e', [span('a'), italic('b'), span('c ** d ** *e')]],
  ['**a', '**a'],
  ['~~a *b~~ c*', [strike('a *b'), span(' c*')]],
  [
    '`a` ``b`c`` `` ` ``',
    [inlineCode('a'), span(' '), inlineCode('b`c'), span(' '), inlineCode('`')],
  ],
  ['`a\nb` `c', [inlineCode('a b'), span(' `c')]],
  ['`*a*\\` b', [inlineCode('*a*\\'), span(' b')]],
  [`[a](${URL})[b](<${URL}> 't')`, [link('ab')]],
  ['[a **b**](/c_(d) "t")', [link('a ', '/c_(d)'), span('b', { bold: true }, '/c_(d)')]],
  ['[a](\\*b&amp;c)', [link('a', '*b&c')]],
  ['[a](javascript:b) [c]( java&#10;script:d )', 'a c'],
  [
    '[](/a) ![](/b) [](javascript:c)',
    [link('/a', '/a'), span(' '), link('/b', '/b'), span(' javascript:c')],
  ],
  ['[a [b](/c) d](/e)', [span('[a '), link('b', '/c'), span(' d](/e)')]],
  ['[![a](/b)](/c)', [link('a', '/c')]],
  ['*a [b* c](/d)', [span('*a '), link('b* c', '/d')]],
  ['[a](/b c) [d] [e][f] [^1]', '[a](/b c) [d] [e][f] [^1]'],
  ['[a](/b', '[a](/b'],
  ['[a](/b "c', '[a](/b "c'],
  ['[a', '[a'],
  ['[a]: /b "c"', '[a]: /b "c"'],
  [
    `<${URL}?a_b_> <a@b.c>`,
    [link(`${URL}?a_b_`, `${URL}?a_b_`), span(' '), link('a@b.c', 'mailto:a@b.c')],
  ],
  ['<javascript:a> <a b:c>', 'javascript:a <a b:c>'],
  ['\\*a\\* \\a \\\\ \\', '*a* \\a \\ \\'],
  ['&amp;&lt;&gt;&quot;&#39;&#x41;&#0; &copy; &', '&<>"\'A\ufffd &copy; &'],
  ['&#42;a&#42;', '*a*'],
  ['a  \nb\\\nc \nd', 'a\nb\nc d'],
  ['<b title="*a*">*c*</b>', [span('<b title="*a*">'), italic('c'), span('</b>')]],
  ['a <b and c> d', 'a <b and c> d'],
];

describe('markdownToBlocks', () => {
  it.each(BLOCKS)('reads the blocks of %j', (markdown, expected) => {
    expect(markdownToBlocks(markdown)).toEqual(expected);
  });

  it.each(INLINE)('reads the text of %j', (markdown, expected) => {
    expect(markdownToBlocks(markdown)).toEqual([paragraph(expected)]);
    expect(markdownToBlocks(`# ${markdown.replaceAll('\n', ' ')}`)).toHaveLength(1);
  });

  it('reads HTML as text', () => {
    const html = '<details>\n<summary>a</summary>\n</details>\n\n<!-- b -->';
    expect(markdownToBlocks(html)).toEqual([
      paragraph('<details> <summary>a</summary> </details>'),
      paragraph('<!-- b -->'),
    ]);
  });
});

function randomOf(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) % limit;
  };
}

const CHARACTERS = [
  ...'ab1 \t*_~`[]()<>!#+-=.:|\\&$"\'^/{}',
  '1. ',
  '- ',
  '> ',
  '# ',
  '**',
  '$$',
  '```',
  '~~~',
  '---',
  '](',
  '![',
  '&amp;',
  '&#10;',
  '<b>',
  '<!--',
  ' [x] ',
  '\u00e9',
  '\u{1f600}',
];
const FORMATS: readonly Format[] = [
  { bold: true },
  { italic: true },
  { bold: true, italic: true },
  { strikethrough: true },
  { bold: true, italic: true, strikethrough: true },
];

/** Random blocks with only what `blocksToMarkdown` can write without loss. */
class Generator {
  constructor(private readonly random: (limit: number) => number) {}

  blocks(depth: number, limit = 4): MarkdownBlock[] {
    return Array.from({ length: this.random(limit) + 1 }, () => this.block(depth));
  }

  private pick<T>(values: readonly T[]): T {
    return values[this.random(values.length)] as T;
  }

  private characters(limit: number): string {
    return Array.from({ length: this.random(limit) }, () => this.pick(CHARACTERS)).join('');
  }

  private span(inTable: boolean): RichTextSpan {
    const url = this.pick([null, null, URL, '/a_b*c*?d=1&amp;e\\*[f]']);
    const inside = this.characters(8);
    switch (this.random(4)) {
      case 0: {
        const text = `x${inTable ? inside.replace(/\\+\|/g, '|') : inside}`;
        return span(this.pick([text, `\`${text}`, ` ${text} `]), { code: true }, url);
      }
      case 1:
        return span(`a${inside}z`, this.pick(FORMATS), url);
      case 2:
        return span(`${inside}${this.pick(['a', '!', '\\', '1.', '#'])}`, {}, url);
      default:
        return span(this.pick([`${inside}a\n`, '\n', `\n${inside}`, `\n\n${inside}b`, inside]));
    }
  }

  /** Merges equal neighbors, and removes the spaces that Markdown has no place for. */
  private text(inTable = false, withLinks = true): readonly RichTextSpan[] {
    const result: { text: string; annotations: RichTextAnnotations; link: string | null }[] = [];
    for (let count = this.random(5); count > 0; count -= 1) {
      const next = this.span(inTable);
      if (next.text === '') continue;
      const last = result.at(-1);
      const { annotations } = next;
      const url = withLinks ? next.link : null;
      const strikes = annotations.strikethrough || last?.annotations.strikethrough;
      // `~~` and the marks around it need a space or punctuation outside.
      // Three in a row are ambiguous, such as `***a*b*c***`.
      const isAmbiguous = [next, result.at(-1), result.at(-2)].every(
        (item) => item?.annotations.bold === true || item?.annotations.italic === true,
      );
      if ((strikes || isAmbiguous) && last !== undefined) result.push(span(' . '));
      const previous = result.at(-1);
      const isSame = JSON.stringify([previous?.annotations, previous?.link]);
      if (previous !== undefined && isSame === JSON.stringify([annotations, url])) {
        previous.text += next.text;
      } else {
        result.push({ text: next.text, annotations, link: url });
      }
    }
    return tidy(result);
  }

  private block(depth: number): MarkdownBlock {
    const children = depth > 0 && this.random(2) === 0 ? this.blocks(depth - 1, 3) : [];
    switch (this.random(depth > 0 ? 16 : 10)) {
      case 0:
        return leaf(this.pick(['heading1', 'heading2', 'heading3', 'heading4']), this.text());
      case 1: {
        const text = Array.from({ length: this.random(4) }, () => this.characters(6)).join('\n');
        return code(text, this.pick([undefined, 'ts', 'c++ *a* \\&amp; ~']));
      }
      case 2:
        return divider;
      case 3:
        return equation(this.pick(['', 'x^2 * y_1', '\\frac{a}{b}\\\\\na & b', 'a < b | c']));
      case 4:
        return image(this.text(false, false), this.pick([URL, '/a_b*c*&amp;\\*']));
      case 5: {
        const width = this.random(3) + 1;
        const cells = (count: number): Text[] =>
          Array.from({ length: count }, () => this.text(true));
        const rows = Array.from({ length: this.random(3) }, () => cells(this.random(width) + 1));
        return table(cells(width), ...rows);
      }
      case 10:
      case 11:
        return bullet(this.text(), ...children);
      case 12:
        return numbered(this.text(), ...children);
      case 13:
        return this.pick([todo, done])(this.text(), ...children);
      case 14:
      case 15:
        return quote(this.text(), ...children);
      default: {
        const text = this.text();
        return paragraph(text.length === 0 ? 'a' : text);
      }
    }
  }
}

function tidy(input: readonly RichTextSpan[]): readonly RichTextSpan[] {
  const result: RichTextSpan[] = [];
  let endsLine = true;
  for (const item of [...input].reverse()) {
    let { text } = item;
    if (!item.annotations.code) {
      text = text.replace(/[ \t]+\n/g, '\n');
      if (endsLine && item.link === null) text = text.replace(/[ \t]+$/, '');
    }
    if (text === '') continue;
    // The writer has no formatting for text that is only white space.
    if (text.trim() === '' && item.link !== null) continue;
    endsLine = text.startsWith('\n');
    const next = result[0];
    if (
      JSON.stringify([next?.annotations, next?.link]) ===
      JSON.stringify([item.annotations, item.link])
    ) {
      result[0] = { ...item, text: text + (next?.text ?? '') };
    } else {
      result.unshift({ ...item, text });
    }
  }
  return result;
}

describe('round trip', () => {
  it(
    'returns the blocks of 1,000 random trees',
    () => {
      const types = new Set<BlockType>();
      for (let seed = 1; seed <= 1_000; seed += 1) {
        const blocks = new Generator(randomOf(seed)).blocks(4);
        const { markdown } = blocksToMarkdown(blocks);
        for (const { type } of blocks) types.add(type);
        expect(markdownToBlocks(markdown), `seed ${seed}:\n${markdown}`).toEqual(blocks);
      }
      expect(types.size).toBe(14);
    },
    TIMEOUT_MS,
  );
});

function lettersOf(blocks: readonly MarkdownBlock[]): string {
  return blocks
    .map(({ text = [], cells = [], children = [], language = '', expression = '' }) => {
      const parts = [...text, ...cells.flat()].map((part) => part.text).join('');
      return language + expression + parts + lettersOf(children);
    })
    .join('')
    .replace(/[^a-z\u00e9]/g, '');
}

describe('any input', () => {
  it(
    'keeps every letter in its order',
    () => {
      const parts = [...CHARACTERS, '\n', '\n', '\n\n', '\r\n', '    '].filter(
        (part) => !['(', '&', '&amp;', '](', '1. '].includes(part) && !part.includes('x'),
      );
      for (let seed = 1; seed <= 3_000; seed += 1) {
        const random = randomOf(seed);
        const input = Array.from({ length: 40 }, () => parts[random(parts.length)]).join('');
        const letters = input.replace(/[^a-z\u00e9]/g, '');
        expect(lettersOf(markdownToBlocks(input)), JSON.stringify(input)).toBe(letters);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'never throws',
    () => {
      for (let seed = 1; seed <= 3_000; seed += 1) {
        const random = randomOf(seed);
        const parts = [
          ...CHARACTERS,
          '\n',
          '\r',
          '\0',
          '\ud800',
          '\udc00',
          '&#xd800;',
          '&#9999999;',
        ];
        const input = Array.from({ length: 60 }, () => parts[random(parts.length)]).join('');
        expect(() => markdownToBlocks(input), JSON.stringify(input)).not.toThrow();
      }
    },
    TIMEOUT_MS,
  );
});

function depthOf(blocks: readonly MarkdownBlock[]): number {
  return blocks.length === 0 ? 0 : 1 + depthOf(blocks.at(-1)?.children ?? []);
}

describe('large input', () => {
  it.each([
    ['> ', 101, '> a'],
    ['- ', 101, '- a'],
    ['1. > ', 51, '1. > a'],
  ])('reads %j deeper than 100 levels as text', (marker, count, text) => {
    const blocks = markdownToBlocks(`${marker.repeat(count)}a`);
    expect(depthOf(blocks)).toBe(100);
    expect(JSON.stringify(blocks)).toContain(`"text":"${text}"`);
  });

  const nestedLists = Array.from({ length: 1_400 }, (_, depth) => `${' '.repeat(depth)}- a`);
  it.each([
    ...['*', '[', '`', '>', '- ', '1. ', '* a ', '\n', ' ', '\\', '&', '<', '|', '$', '#'],
    ...['_a', '*a_ ', 'a**b', '~~a', '**a *b ', '![', '[a](', '[a](b', '[a](<b', '[a](b "', ']'],
    ...['[]()', '[a](b)', '<a ', '<a b="', '` `` ', '`a``b', '|-', '| a |\n|-|\n\n', '>\n', '-\n'],
    ...['> - ', '- a\n', '- x\n\n', 'a\n', '\t', '```\n', '$$\n', '~~~', '1) a\n', '--- '],
  ])(
    'reads 1 MB of %j in linear time',
    (part) => expectFast(part.repeat(Math.ceil(MEGABYTE / part.length))),
    TIMEOUT_MS,
  );

  it.each([
    ['list markers', `${'- '.repeat(MEGABYTE / 2)}a`],
    ['mixed markers', `${'- 1. > '.repeat(MEGABYTE / 7)}a`],
    ['lists', nestedLists.join('\n')],
    ['blank lines in 100 lists', `${'- '.repeat(100)}a${'\n'.repeat(MEGABYTE)}`],
    ['lines in 100 quotes', `${'>'.repeat(100)}a\n`.repeat(MEGABYTE / 102)],
    ['emphasis', `${'*'.repeat(MEGABYTE / 2)}a${'*'.repeat(MEGABYTE / 2)}`],
    ['brackets', '['.repeat(MEGABYTE / 2) + ']'.repeat(MEGABYTE / 2)],
    ['images', '!['.repeat(MEGABYTE / 6) + '](a)'.repeat(MEGABYTE / 6)],
    ['parentheses', `[a](${'('.repeat(MEGABYTE)}`],
  ])(
    'reads 1 MB of nested %s in linear time',
    (_name, markdown) => expectFast(markdown),
    TIMEOUT_MS,
  );
});

/** Tries again when another process slowed the first run down. */
function expectFast(markdown: string): void {
  let cpuMs = Infinity;
  for (let run = 0; run < 3 && cpuMs >= MAX_CPU_MS; run += 1) {
    const started = process.threadCpuUsage();
    const blocks = markdownToBlocks(markdown);
    const { user, system } = process.threadCpuUsage(started);
    expect(Array.isArray(blocks)).toBe(true);
    cpuMs = (user + system) / 1_000;
  }
  expect(cpuMs).toBeLessThan(MAX_CPU_MS);
}
