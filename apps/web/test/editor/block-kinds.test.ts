import type { JSONContent } from '@tiptap/core';
import { Transform } from '@tiptap/pm/transform';
import { describe, expect, it } from 'vitest';
import { BLOCK_KINDS, canTurnInto, kindOf, turnInto } from '../../src/editor/block-kinds.js';
import type { BlockKind } from '../../src/editor/block-kinds.js';
import { blockAround, blockAt } from '../../src/editor/block-tree.js';
import {
  br,
  build,
  callout,
  code,
  color,
  doc,
  h,
  hr,
  image,
  li,
  link,
  ol,
  other,
  outline,
  p,
  quote,
  row,
  table,
  task,
  tasks,
  td,
  text,
  toggle,
  ul,
} from './documents.js';

function turn(json: JSONContent, pos: number, kind: BlockKind) {
  const tr = new Transform(build(json));
  const block = blockAround(tr.doc.resolve(pos), true);
  if (block === null) throw new Error('No block');
  const place = turnInto(tr, block, kind);
  tr.doc.check();
  if (place !== null) {
    const node = tr.doc.nodeAt(place);
    expect(node === null ? null : kindOf(tr.doc, { pos: place, node })).toBe(kind);
  }
  return tr.doc;
}

describe('turnInto', () => {
  it.each(BLOCK_KINDS.flatMap((from) => BLOCK_KINDS.map((to) => [from, to] as const)))(
    'keeps the text from %s to %s',
    (from, to) => {
      const first = turn(doc(p('text')), 1, from);
      const pos = first.resolve(1).parent.isTextblock
        ? 1
        : first.resolve(2).parent.isTextblock
          ? 2
          : 3;
      const second = turn(first.toJSON(), pos, to);
      expect(second.textContent).toBe('text');
      expect(second.childCount).toBe(1);
    },
  );

  it('keeps the blocks inside, or puts them below', () => {
    const page = doc(toggle(p('a'), p('b'), ul(li(p('c')))));
    expect(outline(turn(page, 2, 'callout'))).toEqual([
      'callout',
      '  paragraph a',
      '  paragraph b',
      '  bulletList',
      '    listItem',
      '      paragraph c',
    ]);
    expect(outline(turn(page, 2, 'heading2'))).toEqual([
      'heading a',
      'paragraph b',
      'bulletList',
      '  listItem',
      '    paragraph c',
    ]);
  });

  it('splits a list around an item that becomes something else', () => {
    const page = doc(ul(li(p('a')), li(p('b')), li(p('c'))));
    expect(outline(turn(page, 8, 'paragraph'))).toEqual([
      'bulletList',
      '  listItem',
      '    paragraph a',
      'paragraph b',
      'bulletList',
      '  listItem',
      '    paragraph c',
    ]);
    expect(outline(turn(page, 8, 'orderedList'))).toEqual([
      'bulletList',
      '  listItem',
      '    paragraph a',
      'orderedList',
      '  listItem',
      '    paragraph b',
      'bulletList',
      '  listItem',
      '    paragraph c',
    ]);
  });

  it('joins a new item to the lists around it', () => {
    const page = doc(ol(li(p('a'))), p('b'), ol(li(p('c'))));
    expect(turn(page, 8, 'orderedList').childCount).toBe(1);
  });

  it('writes line breaks as characters in code, and back', () => {
    const page = doc(
      p(text('a', 'bold'), br, text('b', link('https://example.com/')), text('c', color('red'))),
    );
    const converted = turn(page, 1, 'codeBlock');
    expect(converted.toJSON()).toEqual(build(doc(code(null, 'a\nbc'))).toJSON());
    expect(turn(converted.toJSON(), 1, 'paragraph').toJSON()).toEqual(
      build(doc(p('a', br, 'bc'))).toJSON(),
    );
  });

  it('keeps the name of a mention in code', () => {
    const page = doc(p('Hi ', other('mention', { label: '@Bob' })()));
    expect(turn(page, 1, 'codeBlock').textContent).toBe('Hi @Bob');
  });

  it('works in a table cell and in a task', () => {
    expect(outline(turn(doc(table(row(td(p('a'))))), 4, 'taskList'))).toEqual([
      'table',
      '  tableRow',
      '    tableCell',
      '      taskList',
      '        taskItem',
      '          paragraph a',
    ]);
    expect(outline(turn(doc(tasks(task(true, p('a')))), 3, 'blockquote'))).toEqual([
      'blockquote',
      '  paragraph a',
    ]);
  });

  it('refuses blocks without text', () => {
    for (const json of [hr, image('https://example.com/a.png'), table(row(td(p('a'))))]) {
      const page = build(doc(json));
      const block = blockAt(page, 0);
      if (block === null) throw new Error('No block');
      expect(canTurnInto(block)).toBe(false);
      expect(turnInto(new Transform(page), block, 'paragraph')).toBeNull();
    }
  });
});

describe('kindOf', () => {
  it('knows no name for a small heading', () => {
    const page = build(doc(h(5, 'a'), quote(p('b')), callout('💡', p('c'))));
    expect(kindOf(page, { pos: 0, node: page.child(0) })).toBeNull();
    expect(kindOf(page, { pos: 3, node: page.child(1) })).toBe('blockquote');
  });
});
