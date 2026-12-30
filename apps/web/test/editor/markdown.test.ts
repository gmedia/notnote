import type { JSONContent } from '@tiptap/core';
import { describe, expect, it } from 'vitest';
import { blocksToMarkdown, documentToBlocks } from '@notnote/editor';
import { splitIcon } from '../../src/editor/emoji.js';
import { parseMarkdown } from '../../src/editor/markdown-blocks.js';
import { looksLikeMarkdown } from '../../src/editor/markdown-syntax.js';
import { parseInlineMarkdown } from '../../src/editor/markdown-inline.js';
import {
  br,
  build,
  callout,
  code,
  doc,
  h,
  hr,
  image,
  li,
  link,
  ol,
  p,
  quote,
  row,
  table,
  task,
  tasks,
  td,
  text,
  th,
  ul,
} from './documents.js';

const URL = 'https://example.com/a';
const read = (markdown: string) => build(doc(...parseMarkdown(markdown))).toJSON();
const same = (markdown: string, ...content: JSONContent[]) =>
  expect(read(markdown)).toEqual(build(doc(...content)).toJSON());

describe('parseMarkdown', () => {
  it('reads headings of both forms, and what is no heading', () => {
    same('# A\n## B ##\n###### C\n#tag', h(1, 'A'), h(2, 'B'), h(6, 'C'), p('#tag'));
    same('Title\n=====\nSub\n---\ntext', h(1, 'Title'), h(2, 'Sub'), p('text'));
  });

  it('joins the lines of a paragraph, but keeps hard line breaks', () => {
    same('one\ntwo\n\nthree  \nfour\\\nfive', p('one two'), p('three', br, 'four', br, 'five'));
  });

  it('reads nested and mixed lists', () => {
    same(
      '- a\n  - b\n    1. c\n\n    more c\n- d\n\n1. one\n2. two\n   - deep',
      ul(li(p('a'), ul(li(p('b'), ol(li(p('c'))), p('more c')))), li(p('d'))),
      ol(li(p('one')), li(p('two'), ul(li(p('deep'))))),
    );
  });

  it('keeps the first number of a list, and items without text', () => {
    expect(read('3. a\n4. b').content[0].attrs.start).toBe(3);
    same('- a\n-\n- c', ul(li(p('a')), li(p()), li(p('c'))));
  });

  it('reads tasks, also nested ones, apart from other items', () => {
    same(
      '- [ ] a\n  - [x] b\n- [X] c\n- d',
      tasks(task(false, p('a'), tasks(task(true, p('b')))), task(true, p('c'))),
      ul(li(p('d'))),
    );
  });

  it('reads code without reading what is in it', () => {
    same('```ts\n# a\n\n  - b\n```\nend', code('typescript', '# a\n\n  - b'), p('end'));
    same('~~~\na\n```\nb', code(null, 'a\n```\nb'));
    same('- a\n\n  ```sh\n  b\n  ```', ul(li(p('a'), code('bash', 'b'))));
    same('text\n\n    x = 1\n      y', p('text'), code(null, 'x = 1\n  y'));
  });

  it('reads quotes, rules, images and callouts of Notion', () => {
    same('> a\n>\n> - b\n\n---\n***', quote(p('a'), ul(li(p('b')))), hr, hr);
    same(`![A cat](${URL}.png "t")`, image(`${URL}.png`, 'A cat'));
    same('<aside>\n💡 Note\n\nmore\n</aside>', callout('💡', p('Note'), p('more')));
  });

  it('reads tables, also uneven ones', () => {
    same(
      '| A | B |\n| --- | :-: |\n| 1 | a \\| b |\n| 2 |\n| 3 | 4 | 5 |\n\nend',
      table(
        row(th(p('A')), th(p('B')), th(p())),
        row(td(p('1')), td(p('a | b')), td(p())),
        row(td(p('2')), td(p()), td(p())),
        row(td(p('3')), td(p('4')), td(p('5'))),
      ),
      p('end'),
    );
    same('a | b\n\nc', p('a | b'), p('c'));
  });

  it('ends a paragraph where another block starts', () => {
    same('text\n- a\n> b\n# c', p('text'), ul(li(p('a'))), quote(p('b')), h(1, 'c'));
  });

  it('keeps every word of deep and strange input', () => {
    const deep = Array.from({ length: 60 }, (_, index) => `${'  '.repeat(index)}- w${index}`).join(
      '\n',
    );
    const words = JSON.stringify(read(deep)).match(/w\d+/g);
    expect(new Set(words).size).toBe(60);
    const quotes = `${'> '.repeat(200)}end`;
    expect(JSON.stringify(read(quotes))).toContain('end');
  });

  it('is fast with long input that never closes its marks', () => {
    const started = process.cpuUsage();
    for (const part of ['*a ', '[a', '`', '**', '_a', '<u>', '![', '|', '- ', '> ', '``a`']) {
      parseMarkdown(part.repeat(20_000));
    }
    parseMarkdown('- a\n'.repeat(5_000));
    const { user, system } = process.cpuUsage(started);
    expect((user + system) / 1_000).toBeLessThan(6_000);
  });

  it('reads back what the export writes', () => {
    const page = doc(
      h(1, 'Plan'),
      p(
        text('bold', 'bold'),
        ' and ',
        text('it', 'italic'),
        ' and ',
        text('link', link(URL)),
        ' 2 * 3 * 4 a_b_c',
      ),
      ul(li(p('a'), ol(li(p('b'))))),
      tasks(task(true, p('done')), task(false, p('open'))),
      quote(p('quote'), p('more')),
      code('typescript', 'let a = `x`;'),
      hr,
      table(row(th(p('A')), th(p('B'))), row(td(p('1 | 2')), td(p('3')))),
      image(`${URL}.png`, 'cat'),
      p('end'),
    );
    const { markdown } = blocksToMarkdown(documentToBlocks(build(page).toJSON()).blocks);
    expect(read(markdown)).toEqual(build(page).toJSON());
  });
});

describe('parseInlineMarkdown', () => {
  const inline = (markdown: string) =>
    build(doc(p(...parseInlineMarkdown(markdown)))).toJSON().content[0].content ?? [];
  const sameInline = (markdown: string, ...content: (string | JSONContent)[]) =>
    expect(inline(markdown)).toEqual(build(doc(p(...content))).toJSON().content[0].content);

  it('reads marks, also inside each other', () => {
    sameInline(
      '**a** *b* ~~c~~ `d` __e__ _f_ <u>g</u>',
      text('a', 'bold'),
      ' ',
      text('b', 'italic'),
      ' ',
      text('c', 'strike'),
      ' ',
      text('d', 'code'),
      ' ',
      text('e', 'bold'),
      ' ',
      text('f', 'italic'),
      ' ',
      text('g', 'underline'),
    );
    sameInline('*a **b***', text('a ', 'italic'), text('b', 'bold', 'italic'));
    sameInline('**a *b***', text('a ', 'bold'), text('b', 'bold', 'italic'));
    sameInline('***a***', text('a', 'bold', 'italic'));
  });

  it.each([
    '2 * 3 * 4',
    'snake_case_name',
    '**',
    '* a *',
    'a ** b',
    '[a](b',
    '[a] (b)',
    'a < b > c',
    '5 ~ 6',
    '`open',
  ])('leaves %j as it is', (value) => sameInline(value, value));

  it('reads escapes, entities and code with backticks', () => {
    sameInline('\\*a\\* \\[b\\] &lt;c&gt; &amp;', '*a* [b] <c> &');
    sameInline('`` a`b ``', text('a`b', 'code'));
  });

  it('reads links, but only to allowed addresses', () => {
    sameInline(
      `[a **b**](${URL}) <${URL}> ${URL}.`,
      text('a ', link(URL)),
      text('b', 'bold', link(URL)),
      ' ',
      text(URL, link(URL)),
      ' ',
      text(URL, link(URL)),
      '.',
    );
    sameInline(
      '[a](https://example.com/x_(y) "title")',
      text('a', link('https://example.com/x_(y)')),
    );
    sameInline('[a](javascript:alert)', '[a](javascript:alert)');
    sameInline(`see ![cat](${URL}) x`, 'see ', text('cat', link(URL)), ' x');
    sameInline(`[\`a\`](${URL})`, text('a', link(URL)));
  });
});

describe('looksLikeMarkdown', () => {
  it.each([
    '# a',
    '- a',
    '1. a',
    '> a',
    '```',
    '---',
    '| a | b |\n|---|---|',
    'a **b** c',
    `[a](${URL})`,
    'use `x`',
    '- [ ] a',
  ])('sees %j', (value) => expect(looksLikeMarkdown(value)).toBe(true));
  it.each([
    'a',
    'a - b',
    '#tag',
    '2 * 3 * 4',
    'a_b_c',
    'https://example.com',
    'a | b',
    '-5',
    '1.5',
    'line\nline',
  ])('does not see %j', (value) => expect(looksLikeMarkdown(value)).toBe(false));
});

it('splits an icon from the text', () => {
  expect(splitIcon('💡 Text')).toEqual({ icon: '💡', rest: 'Text' });
  expect(splitIcon('❤️ a')).toEqual({ icon: '❤️', rest: 'a' });
  expect(splitIcon('1 a')).toEqual({ icon: null, rest: '1 a' });
});
