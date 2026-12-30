import type { JSONContent } from '@tiptap/core';
import { Transform } from '@tiptap/pm/transform';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { describe, expect, it } from 'vitest';
import {
  canMoveBlock,
  duplicateBlock,
  moveBlock,
  moveBlockTo,
  removeBlock,
} from '../../src/editor/block-moves.js';
import type { Direction } from '../../src/editor/block-moves.js';
import { blockAround, blockAt } from '../../src/editor/block-tree.js';
import type { Block } from '../../src/editor/block-tree.js';
import {
  build,
  callout,
  code,
  doc,
  hr,
  image,
  li,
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
  toggle,
  ul,
} from './documents.js';

/** The position in the text block with this text. */
function textPos(page: ProseMirrorNode, text: string): number {
  let found = -1;
  page.descendants((node, pos) => {
    if (node.isTextblock && node.textContent === text) found = pos + 1;
  });
  if (found === -1) throw new Error(`No block "${text}"`);
  return found;
}

function blockOf(page: ProseMirrorNode, text: string, insideCells = false): Block {
  const block = blockAround(page.resolve(textPos(page, text)), insideCells);
  if (block === null) throw new Error(`No block around "${text}"`);
  return block;
}

function move(json: JSONContent, text: string, direction: Direction): string[] | null {
  const tr = new Transform(build(json));
  const block = blockOf(tr.doc, text);
  const canMove = canMoveBlock(tr.doc, block, direction);
  const pos = moveBlock(tr, block, direction);
  expect(pos !== null).toBe(canMove);
  if (pos === null) return null;
  tr.doc.check();
  // The returned position is the block itself.
  expect(blockOf(tr.doc, text).pos).toBe(pos);
  return outline(tr.doc);
}

describe('blockAround', () => {
  const page = build(
    doc(
      p('top'),
      ul(li(p('item'), p('second'), ul(li(p('nested'))))),
      toggle(p('title'), p('body')),
      callout('💡', p('note')),
      table(row(td(p('cell'), ul(li(p('in cell')))))),
      other('columns')(other('column')(p('left'))),
      image('https://example.com/a.png'),
    ),
  );
  it.each([
    ['top', 'paragraph'],
    ['item', 'listItem'],
    ['second', 'paragraph'],
    ['nested', 'listItem'],
    ['title', 'toggle'],
    ['body', 'paragraph'],
    ['note', 'callout'],
    ['cell', 'table'],
    ['in cell', 'table'],
    ['left', 'paragraph'],
  ])('finds the block of "%s"', (text, type) => {
    expect(blockOf(page, text).node.type.name).toBe(type);
  });

  it('finds the block in a cell when asked', () => {
    expect(blockOf(page, 'cell', true).node.type.name).toBe('paragraph');
    expect(blockOf(page, 'in cell', true).node.type.name).toBe('listItem');
  });

  it('finds a block without text', () => {
    const pos = page.content.size - 1;
    expect(blockAt(page, pos)?.node.type.name).toBe('image');
  });
});

describe('moveBlock', () => {
  it('moves over a neighbor and stops at the ends of the page', () => {
    const page = doc(p('a'), code('ts', 'b'), hr);
    expect(move(page, 'b', 'up')).toEqual(['codeBlock b', 'paragraph a', 'horizontalRule']);
    expect(move(page, 'b', 'down')).toEqual(['paragraph a', 'horizontalRule', 'codeBlock b']);
    expect(move(page, 'a', 'up')).toBeNull();
    expect(move(doc(p('a'), p('b')), 'b', 'down')).toBeNull();
  });

  it('moves an item with everything in it', () => {
    const page = doc(ul(li(p('a'), ul(li(p('a1')))), li(p('b'))));
    expect(move(page, 'a', 'down')).toEqual([
      'bulletList',
      '  listItem',
      '    paragraph b',
      '  listItem',
      '    paragraph a',
      '    bulletList',
      '      listItem',
      '        paragraph a1',
    ]);
  });

  it('takes an item out of its list at the edge, and keeps the type of the list', () => {
    expect(move(doc(p('x'), ol(li(p('a')), li(p('b')))), 'a', 'up')).toEqual([
      'orderedList',
      '  listItem',
      '    paragraph a',
      'paragraph x',
      'orderedList',
      '  listItem',
      '    paragraph b',
    ]);
    expect(move(doc(ol(li(p('a'))), p('x'), ol(li(p('b')))), 'a', 'down')).toEqual([
      'paragraph x',
      'orderedList',
      '  listItem',
      '    paragraph a',
      '  listItem',
      '    paragraph b',
    ]);
  });

  it('moves a paragraph through a list, one item at a time', () => {
    const page = doc(p('x'), ul(li(p('a')), li(p('b'))));
    expect(move(page, 'x', 'down')).toEqual([
      'bulletList',
      '  listItem',
      '    paragraph a',
      'paragraph x',
      'bulletList',
      '  listItem',
      '    paragraph b',
    ]);
    // The two halves become one list again.
    const between = doc(ul(li(p('a'))), p('x'), ul(li(p('b'))));
    expect(move(between, 'x', 'down')).toEqual([
      'bulletList',
      '  listItem',
      '    paragraph a',
      '  listItem',
      '    paragraph b',
      'paragraph x',
    ]);
  });

  it('leaves a toggle, a callout, a quote and an outer item at the edge', () => {
    expect(move(doc(toggle(p('t'), p('a'), p('b'))), 'a', 'up')).toEqual([
      'paragraph a',
      'toggle',
      '  paragraph t',
      '  paragraph b',
    ]);
    expect(move(doc(callout('💡', p('t'), p('a'))), 'a', 'down')).toEqual([
      'callout',
      '  paragraph t',
      'paragraph a',
    ]);
    expect(move(doc(ul(li(p('a'), ul(li(p('b')))))), 'b', 'down')).toEqual([
      'bulletList',
      '  listItem',
      '    paragraph a',
      '  listItem',
      '    paragraph b',
    ]);
  });

  it('keeps tasks and items of different lists apart', () => {
    expect(
      move(doc(ul(li(p('a'))), tasks(task(true, p('b')), task(false, p('c')))), 'b', 'up'),
    ).toEqual([
      'taskList',
      '  taskItem',
      '    paragraph b',
      'bulletList',
      '  listItem',
      '    paragraph a',
      'taskList',
      '  taskItem',
      '    paragraph c',
    ]);
  });
});

describe('moveBlockTo', () => {
  const drop = (json: JSONContent, text: string, target: string, side: 'before' | 'after') => {
    const tr = new Transform(build(json));
    const block = blockOf(tr.doc, target);
    const gap = side === 'before' ? block.pos : block.pos + block.node.nodeSize;
    const pos = moveBlockTo(tr, blockOf(tr.doc, text), gap);
    tr.doc.check();
    if (pos !== null) expect(blockOf(tr.doc, text).pos).toBe(pos);
    return pos === null ? null : outline(tr.doc);
  };

  it('does nothing next to itself', () => {
    expect(drop(doc(p('a'), p('b')), 'a', 'a', 'after')).toBeNull();
    expect(drop(doc(p('a'), p('b')), 'a', 'b', 'before')).toBeNull();
  });

  it('puts an item into another list of the same kind', () => {
    expect(
      drop(doc(ul(li(p('a')), li(p('b'))), p('x'), ul(li(p('c')))), 'a', 'c', 'after'),
    ).toEqual([
      'bulletList',
      '  listItem',
      '    paragraph b',
      'paragraph x',
      'bulletList',
      '  listItem',
      '    paragraph c',
      '  listItem',
      '    paragraph a',
    ]);
  });

  it('splits a list for a block that is no item', () => {
    expect(drop(doc(ul(li(p('a')), li(p('b'))), quote(p('q'))), 'q', 'b', 'before')).toEqual([
      'bulletList',
      '  listItem',
      '    paragraph a',
      'blockquote',
      '  paragraph q',
      'bulletList',
      '  listItem',
      '    paragraph b',
    ]);
  });

  it('moves a block into a toggle, and a table as a whole', () => {
    expect(
      drop(doc(table(row(td(p('cell')))), toggle(p('t'), p('a'))), 'cell', 'a', 'after'),
    ).toEqual([
      'toggle',
      '  paragraph t',
      '  paragraph a',
      '  table',
      '    tableRow',
      '      tableCell',
      '        paragraph cell',
    ]);
  });

  it('leaves an empty paragraph in a column', () => {
    expect(
      drop(
        doc(other('columns')(other('column')(p('a')), other('column')(p('b'))), p('x')),
        'a',
        'x',
        'after',
      ),
    ).toEqual([
      'columns',
      '  column',
      '    paragraph',
      '  column',
      '    paragraph b',
      'paragraph x',
      'paragraph a',
    ]);
  });
});

describe('removeBlock and duplicateBlock', () => {
  const remove = (json: JSONContent, text: string): string[] => {
    const tr = new Transform(build(json));
    removeBlock(tr, blockOf(tr.doc, text));
    tr.doc.check();
    return outline(tr.doc);
  };

  it('removes a list with its last item, and keeps an empty page valid', () => {
    expect(remove(doc(p('x'), ul(li(p('a')))), 'a')).toEqual(['paragraph x']);
    expect(remove(doc(ul(li(p('a')))), 'a')).toEqual(['paragraph']);
    expect(remove(doc(ul(li(p('a'), ul(li(p('b')))))), 'b')).toEqual([
      'bulletList',
      '  listItem',
      '    paragraph a',
    ]);
  });

  it('copies a block with everything in it', () => {
    const tr = new Transform(build(doc(ul(li(p('a'), p('b')), li(p('c'))))));
    const pos = duplicateBlock(tr, blockOf(tr.doc, 'a'));
    tr.doc.check();
    expect(tr.doc.nodeAt(pos)?.textContent).toBe('ab');
    expect(tr.doc.textBetween(0, tr.doc.content.size, '|')).toBe('a|b|a|b|c');
  });
});

describe('random moves', () => {
  it('never lose a word and always give a valid page', () => {
    const page = build(
      doc(
        p('w0'),
        ul(li(p('w1'), ol(li(p('w2')), li(p('w3')))), li(p('w4'))),
        toggle(p('w5'), p('w6'), tasks(task(true, p('w7')))),
        callout('💡', p('w8')),
        tasks(task(false, p('w9'), quote(p('w10'), p('w11')))),
        code(null, 'w12'),
        ol(li(p('w13'))),
      ),
    );
    let seed = 7;
    const random = (limit: number): number => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % limit;
    };
    const words = (node: ProseMirrorNode): string[] =>
      (node.textBetween(0, node.content.size, ' ').match(/w\d+/g) ?? []).sort();
    let current = page;
    for (let step = 0; step < 2_000; step += 1) {
      const tr = new Transform(current);
      const block = blockOf(tr.doc, `w${random(14)}`);
      if (random(2) === 0) moveBlock(tr, block, random(2) === 0 ? 'up' : 'down');
      else {
        const target = blockOf(tr.doc, `w${random(14)}`);
        const isInside = target.pos >= block.pos && target.pos < block.pos + block.node.nodeSize;
        if (!isInside)
          moveBlockTo(tr, block, random(2) === 0 ? target.pos : target.pos + target.node.nodeSize);
      }
      tr.doc.check();
      expect(words(tr.doc)).toEqual(words(page));
      current = tr.doc;
    }
  });
});
