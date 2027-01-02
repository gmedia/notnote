// @vitest-environment jsdom
import type { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deleteBlockCommand, turnIntoCommand } from '../../src/editor/block-commands.js';
import { selectedBlock } from '../../src/editor/block-tree.js';
import {
  activeColor,
  activeLink,
  removeLink,
  setColor,
  setLinkAddress,
  toggleFormat,
} from '../../src/editor/inline-commands.js';
import { placeholderFor } from '../../src/editor/placeholder.js';
import {
  hasSelectedText,
  insertImage,
  readTrigger,
  runSlashCommand,
  selectedImage,
  updateImage,
} from '../../src/editor/slash-commands.js';
import { TABLE_ACTIONS, hasHeaderRow, runTableAction } from '../../src/editor/table-commands.js';
import { SLASH_COMMANDS } from '../../src/slash-menu.js';
import {
  callout,
  code,
  doc,
  h,
  hr,
  image,
  li,
  link,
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
  th,
  toggle,
  ul,
} from './documents.js';
import { closePages, openPage, pageOf, xmlOf } from './yjs-pages.js';

afterEach(closePages);

const URL = 'https://example.com/';
const editorWith = (...content: Parameters<typeof doc>): Editor =>
  openPage(pageOf(doc(...content)));
const select = (editor: Editor, from: number, to = from): void => {
  editor.commands.setTextSelection({ from, to });
};
/** Types like a keyboard, so that the rules for input see it. */
function type(editor: Editor, value: string): void {
  for (const char of value) {
    const { from, to } = editor.state.selection;
    const handled = editor.view.someProp('handleTextInput', (handler) =>
      handler(editor.view, from, to, char, () => editor.state.tr.insertText(char, from, to)),
    );
    if (handled !== true) editor.view.dispatch(editor.state.tr.insertText(char, from, to));
  }
}
const lines = (editor: Editor): string[] => {
  const all = outline(editor.state.doc);
  return all.at(-1) === 'paragraph' && all.length > 1 ? all.slice(0, -1) : all;
};

describe('Markdown while typing', () => {
  it.each([
    ['# a', ['heading a']],
    ['### a', ['heading a']],
    ['- a', ['bulletList', '  listItem', '    paragraph a']],
    ['* a', ['bulletList', '  listItem', '    paragraph a']],
    ['1. a', ['orderedList', '  listItem', '    paragraph a']],
    ['[] a', ['taskList', '  taskItem', '    paragraph a']],
    ['[ ] a', ['taskList', '  taskItem', '    paragraph a']],
    ['[x] a', ['taskList', '  taskItem', '    paragraph a']],
    ['> a', ['blockquote', '  paragraph a']],
    ['``` a', ['codeBlock a']],
    ['```ts a', ['codeBlock a']],
    ['---a', ['horizontalRule', 'paragraph a']],
  ])('turns %j into a block', (typed, expected) => {
    const editor = editorWith(p());
    select(editor, 1);
    type(editor, typed);
    expect(lines(editor)).toEqual(expected);
  });

  it('checks the box for `[x]`, and keeps the language of code', () => {
    const done = editorWith(p());
    select(done, 1);
    type(done, '[x] a');
    expect(done.state.doc.nodeAt(1)?.attrs['checked']).toBe(true);
    const typescript = editorWith(p());
    select(typescript, 1);
    type(typescript, '```rust a');
    expect(typescript.state.doc.child(0).attrs['language']).toBe('rust');
  });

  it('formats text and links addresses', () => {
    const editor = editorWith(p());
    select(editor, 1);
    type(editor, '**b** `c` example.com ');
    const marks = editor.state.doc
      .child(0)
      .children.flatMap((node) => node.marks.map((mark) => mark.type.name));
    expect(marks).toEqual(['bold', 'code', 'link']);
    expect(editor.getHTML()).toContain('href="https://example.com"');
  });
});

describe('slash commands', () => {
  const EXPECTED: Readonly<Record<string, readonly string[]>> = {
    paragraph: ['paragraph a'],
    heading1: ['heading a'],
    heading2: ['heading a'],
    heading3: ['heading a'],
    blockquote: ['blockquote', '  paragraph a'],
    codeBlock: ['codeBlock a'],
    bulletList: ['bulletList', '  listItem', '    paragraph a'],
    orderedList: ['orderedList', '  listItem', '    paragraph a'],
    taskList: ['taskList', '  taskItem', '    paragraph a'],
    toggle: ['toggle', '  paragraph a'],
    callout: ['callout', '  paragraph a'],
  };

  it.each(Object.entries(EXPECTED))('/%s makes a block to write in', (id, expected) => {
    const editor = editorWith(p('/x'));
    select(editor, 3);
    const command = SLASH_COMMANDS.find((entry) => entry.id === id);
    if (command === undefined) throw new Error(`No command ${id}`);
    runSlashCommand(editor, command.id, () => undefined);
    type(editor, 'a');
    expect(lines(editor)).toEqual(expected);
  });

  it('takes the format away when it is used twice', () => {
    const editor = editorWith(h(1, 'a'));
    select(editor, 2);
    runSlashCommand(editor, 'heading1', () => undefined);
    expect(lines(editor)).toEqual(['paragraph a']);
  });

  it('inserts a table with the cursor in the first cell, below a line with text', () => {
    const editor = editorWith(p('text /tab'));
    select(editor, 10);
    runSlashCommand(editor, 'table', () => undefined);
    type(editor, 'x');
    const table = editor.state.doc.child(1);
    expect(editor.state.doc.child(0).textContent).toBe('text ');
    expect([table.type.name, table.childCount, table.child(0).childCount]).toEqual(['table', 3, 3]);
    expect(table.child(0).child(0).textContent).toBe('x');
    runSlashCommand(editor, 'table', () => undefined);
    expect(JSON.stringify(editor.getJSON()).match(/"table"/g)).toHaveLength(1);
  });

  it('inserts a divider and asks for the address of an image', () => {
    const editor = editorWith(p('/'));
    select(editor, 2);
    const ask = vi.fn();
    runSlashCommand(editor, 'image', ask);
    expect(ask).toHaveBeenCalledOnce();
    expect(editor.state.doc.textContent).toBe('');
    runSlashCommand(editor, 'horizontalRule', ask);
    expect(outline(editor.state.doc)).toContain('horizontalRule');
  });

  it('sees no trigger in code, in a selection and in a page that is read-only', () => {
    const editor = editorWith(p('a /he'), code(null, '/x'));
    select(editor, 6);
    expect(readTrigger(editor)).toEqual({ active: true, query: 'he', triggerLength: 3 });
    select(editor, 4, 6);
    expect(readTrigger(editor).active).toBe(false);
    select(editor, 10);
    expect(readTrigger(editor).active).toBe(false);
    select(editor, 6);
    editor.setEditable(false);
    expect(readTrigger(editor).active).toBe(false);
    runSlashCommand(editor, 'heading1', () => undefined);
    expect(editor.state.doc.child(0).type.name).toBe('paragraph');
  });
});

describe('images', () => {
  it('replace an empty line, or go below a line with text', () => {
    const empty = editorWith(p());
    insertImage(empty, { src: `${URL}a.png`, alt: null });
    expect(outline(empty.state.doc)).toEqual(['image', 'paragraph']);
    const full = editorWith(p('a'), p('b'));
    select(full, 2);
    insertImage(full, { src: `${URL}a.png`, alt: 'x' });
    expect(outline(full.state.doc)).toEqual(['paragraph a', 'image', 'paragraph b']);
  });

  it('change when they are selected', () => {
    const editor = editorWith(image(`${URL}a.png`), p('a'));
    expect(updateImage(editor, { src: `${URL}b.png`, alt: 'b' })).toBe(false);
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, 0)));
    expect(updateImage(editor, { src: `${URL}b.png`, alt: 'b' })).toBe(true);
    expect(selectedImage(editor)?.node.attrs).toMatchObject({ src: `${URL}b.png`, alt: 'b' });
  });
});

describe('links', () => {
  it('are set on selected text, changed at the cursor and removed', () => {
    const editor = editorWith(p('ab cd'));
    select(editor, 1, 3);
    expect(setLinkAddress(editor, URL)).toBe(true);
    select(editor, 2);
    expect(activeLink(editor)).toEqual({ href: URL, from: 1, to: 3 });
    setLinkAddress(editor, `${URL}new`);
    expect(activeLink(editor)?.href).toBe(`${URL}new`);
    expect(editor.state.doc.textContent).toBe('ab cd');
    expect(removeLink(editor)).toBe(true);
    expect(activeLink(editor)).toBeNull();
    expect(removeLink(editor)).toBe(false);
  });

  it('are written as their address when there is no text', () => {
    const editor = editorWith(p('a'));
    select(editor, 2);
    setLinkAddress(editor, 'mailto:a@b.c');
    type(editor, '!');
    const [, address, after] = editor.state.doc.child(0).children;
    expect([address?.text, address?.marks.length, after?.text, after?.marks.length]).toEqual([
      'a@b.c',
      1,
      '!',
      0,
    ]);
  });

  it('are found from a selection that starts in them', () => {
    const editor = editorWith(p(text('ab', link(URL)), 'cd'));
    select(editor, 1, 3);
    expect(activeLink(editor)?.href).toBe(URL);
    select(editor, 3, 5);
    expect(activeLink(editor)).toBeNull();
  });
});

describe('formats', () => {
  it('are toggled, and a color replaces the one before', () => {
    const editor = editorWith(p('ab'));
    select(editor, 1, 3);
    expect(hasSelectedText(editor)).toBe(true);
    toggleFormat(editor, 'underline');
    setColor(editor, 'red');
    setColor(editor, 'blue_background');
    expect(activeColor(editor)).toBe('blue_background');
    expect(editor.getHTML()).toContain('<span data-color="blue_background">');
    setColor(editor, null);
    toggleFormat(editor, 'underline');
    expect(editor.state.doc.child(0).child(0).marks).toHaveLength(0);
    editor.setEditable(false);
    expect(toggleFormat(editor, 'bold')).toBe(false);
    expect(setColor(editor, 'red')).toBe(false);
  });
});

describe('table actions', () => {
  const size = (editor: Editor): number[] =>
    editor.state.doc.child(0).children.map((tableRow) => tableRow.childCount);
  const run = (editor: Editor, id: (typeof TABLE_ACTIONS)[number]['id']): boolean =>
    runTableAction(editor, id);
  const start = (): Editor => {
    const editor = editorWith(
      table(row(th(p('a')), th(p('b'))), row(td(p('c')), td(p('d')))),
      p('x'),
    );
    select(editor, 4);
    return editor;
  };

  it('add and remove rows and columns', () => {
    const editor = start();
    run(editor, 'rowBelow');
    run(editor, 'rowAbove');
    run(editor, 'columnRight');
    run(editor, 'columnLeft');
    expect(size(editor)).toEqual([4, 4, 4, 4]);
    run(editor, 'deleteRow');
    run(editor, 'deleteColumn');
    expect(size(editor)).toEqual([3, 3, 3]);
    editor.state.doc.check();
  });

  it('switch the header row', () => {
    const editor = start();
    expect(hasHeaderRow(editor.state.doc.child(0))).toBe(true);
    run(editor, 'headerRow');
    expect(hasHeaderRow(editor.state.doc.child(0))).toBe(false);
    run(editor, 'headerRow');
    expect(hasHeaderRow(editor.state.doc.child(0))).toBe(true);
  });

  it('remove the table, also with its last row or column', () => {
    for (const actions of [
      ['deleteTable'],
      ['deleteRow', 'deleteRow'],
      ['deleteColumn', 'deleteColumn'],
    ] as const) {
      const editor = start();
      for (const action of actions) run(editor, action);
      expect(outline(editor.state.doc)).toEqual(['paragraph x']);
    }
  });

  it('go to the next cell with Tab and add a row at the end', () => {
    const editor = start();
    const tab = (shiftKey = false): void => {
      const event = new KeyboardEvent('keydown', {
        key: 'Tab',
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      editor.view.dom.dispatchEvent(event);
    };
    const cell = (): string => editor.state.selection.$from.parent.textContent;
    const seen = [cell()];
    for (let step = 0; step < 3; step += 1) {
      tab();
      seen.push(cell());
    }
    expect(seen).toEqual(['a', 'b', 'c', 'd']);
    tab();
    expect(size(editor)).toEqual([2, 2, 2]);
    tab(true);
    expect(cell()).toBe('d');
  });
});

describe('blocks at the cursor', () => {
  it('keep the cursor in the same text when they change', () => {
    const editor = editorWith(p('abcd'), p('x'));
    select(editor, 3);
    const block = selectedBlock(editor.state);
    if (block === null) throw new Error('No block');
    turnIntoCommand(editor, block, 'toggle');
    expect(editor.state.selection.$from.parentOffset).toBe(2);
    expect(turnIntoCommand(editor, block, 'heading1')).toBe(false);
    const changed = selectedBlock(editor.state);
    if (changed === null) throw new Error('No block');
    turnIntoCommand(editor, changed, 'heading1');
    expect(editor.state.selection.$from.parentOffset).toBe(2);
    expect(lines(editor)).toEqual(['heading abcd', 'paragraph x']);
  });

  it('can be deleted, but not in a page that is read-only', () => {
    const editor = editorWith(p('a'), quote(p('b')), hr);
    select(editor, 5);
    const block = selectedBlock(editor.state);
    if (block === null) throw new Error('No block');
    editor.setEditable(false);
    expect(deleteBlockCommand(editor, block)).toBe(false);
    editor.setEditable(true);
    expect(deleteBlockCommand(editor, block)).toBe(true);
    expect(lines(editor)).toEqual(['paragraph a', 'horizontalRule']);
  });

  it('are gone from the stored page too when nothing else was in it', () => {
    const page = pageOf(doc(image(`${URL}a.png`), p()));
    const editor = openPage(page);
    deleteBlockCommand(editor, { pos: 0, node: editor.state.doc.child(0) });
    expect(xmlOf(page)).toBe('<paragraph></paragraph>');
    editor.commands.undo();
    expect(lines(editor)).toEqual(['image']);
  });
});

describe('placeholder', () => {
  it.each([
    [p(), 1, "Write something, or press '/' for blocks"],
    [h(2, ''), 1, 'Heading 2'],
    [toggle(p()), 2, 'Toggle'],
    [tasks(task(false, p())), 3, 'To-do'],
    [ul(li(p())), 3, 'List'],
    [quote(p()), 2, 'Quote'],
    [callout('💡', p()), 2, "Write something, or press '/' for blocks"],
    [other('columns')(other('column')(p())), 3, "Press '/' for blocks"],
    [code(null, ''), 1, null],
    [table(row(td(p()))), 4, null],
    [p('a'), 1, null],
  ])('of %j', (json, pos, expected) => {
    const content = json.type === 'heading' ? { type: 'heading', attrs: json.attrs ?? {} } : json;
    const editor = editorWith(content);
    select(editor, pos);
    expect(placeholderFor(editor.state)?.text ?? null).toBe(expected);
    const shown =
      editor.view.dom.querySelector('.nn-empty')?.getAttribute('data-placeholder') ?? null;
    expect(shown).toBe(expected);
    editor.setEditable(false);
    expect(editor.view.dom.querySelector('.nn-empty')).toBeNull();
  });
});
