// @vitest-environment jsdom
import type { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import * as Y from 'yjs';
import { afterEach, describe, expect, it } from 'vitest';
import { columnAround, insertColumnsCommand, runColumnAction } from '../../src/editor/columns.js';
import { TrackedPlace } from '../../src/editor/insert-blocks.js';
import { createPageReader } from '../../src/editor/page-editor.js';
import { runSlashCommand } from '../../src/editor/slash-commands.js';
import { doc, li, other, outline, p, row, table, td, toggle, ul } from './documents.js';
import { closePages, connect, copyOf, openPage, pageOf } from './yjs-pages.js';

afterEach(closePages);

const columns = other('columns');
const column = other('column');
const editorWith = (...content: Parameters<typeof doc>): Editor =>
  openPage(pageOf(doc(...content)));
const lines = (editor: Editor): string[] => outline(editor.state.doc);
const write = (editor: Editor, text: string): void =>
  editor.view.dispatch(editor.state.tr.insertText(text));
const press = (editor: Editor, key: string): void => {
  const init = { key, bubbles: true, cancelable: true };
  editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', init));
};
const ignore = (): void => undefined;

describe('inserting columns', () => {
  it.each([
    ['columns2', 2],
    ['columns3', 3],
  ] as const)('/%s replaces the line, and one undo brings it back', (command, count) => {
    const editor = editorWith(p('/col'));
    editor.commands.setTextSelection(5);
    runSlashCommand(editor, command, ignore);
    write(editor, 'first');
    expect(lines(editor)).toEqual([
      'columns',
      '  column',
      '    paragraph first',
      ...Array(count - 1)
        .fill(['  column', '    paragraph'])
        .flat(),
      'paragraph',
    ]);
    editor.state.doc.check();
    editor.commands.undo();
    expect(lines(editor)).toEqual(['paragraph /col']);
  });

  it('goes below a line with text, and below the own text of an item or a toggle', () => {
    const full = editorWith(p('text'), p('next'));
    full.commands.setTextSelection(3);
    insertColumnsCommand(full, 2);
    expect(lines(full).filter((line) => !line.startsWith(' '))).toEqual([
      'paragraph text',
      'columns',
      'paragraph next',
    ]);
    const item = editorWith(ul(li(p())));
    item.commands.setTextSelection(3);
    insertColumnsCommand(item, 2);
    expect(lines(item).slice(0, 4)).toEqual([
      'bulletList',
      '  listItem',
      '    paragraph',
      '    columns',
    ]);
    const title = editorWith(toggle(p()));
    title.commands.setTextSelection(2);
    insertColumnsCommand(title, 2);
    expect(lines(title).slice(0, 3)).toEqual(['toggle', '  paragraph', '  columns']);
    for (const editor of [full, item, title]) editor.state.doc.check();
  });

  it('is refused in a column, in a cell and in a page that is read-only', () => {
    const nested = editorWith(columns(column(p('a'))), p());
    nested.commands.setTextSelection(3);
    const inCell = editorWith(table(row(td(p('a')))), p());
    inCell.commands.setTextSelection(4);
    const locked = editorWith(p());
    locked.setEditable(false);
    for (const editor of [nested, inCell, locked]) {
      const before = editor.state.doc;
      expect(insertColumnsCommand(editor, 2)).toBe(false);
      expect(editor.state.doc).toBe(before);
    }
  });
});

describe('changing columns', () => {
  const start = (): Editor => {
    const editor = editorWith(columns(column(p('a')), column(p('b'))), p('x'));
    editor.commands.setTextSelection(3);
    return editor;
  };

  it('adds a column to the right of the one with the cursor', () => {
    const editor = start();
    expect(runColumnAction(editor, 'add')).toBe(true);
    write(editor, 'new');
    expect(lines(editor)).toEqual([
      'columns',
      '  column',
      '    paragraph a',
      '  column',
      '    paragraph new',
      '  column',
      '    paragraph b',
      'paragraph x',
    ]);
  });

  it('deletes the column with the cursor, and undo restores it', () => {
    const editor = start();
    runColumnAction(editor, 'delete');
    const rest = ['columns', '  column', '    paragraph b', 'paragraph x'];
    expect(lines(editor)).toEqual(rest);
    // The next column took its place, and has the cursor.
    expect(editor.state.selection.$from.parent.textContent).toBe('b');
    editor.commands.undo();
    expect(lines(editor)).toContain('    paragraph a');
    editor.commands.setTextSelection(8);
    expect(editor.state.selection.$from.parent.textContent).toBe('b');
    runColumnAction(editor, 'delete');
    expect(editor.state.selection.$from.parent.textContent).toBe('a');
  });

  it('deletes the block with its last column, and undo restores both', () => {
    const editor = editorWith(columns(column(p('a'))));
    editor.commands.setTextSelection(3);
    runColumnAction(editor, 'delete');
    expect(lines(editor)).toEqual(['paragraph']);
    editor.state.doc.check();
    editor.commands.undo();
    expect(lines(editor)).toEqual(['columns', '  column', '    paragraph a']);
  });

  it('deletes all columns at once', () => {
    const editor = start();
    runColumnAction(editor, 'deleteAll');
    expect(lines(editor)).toEqual(['paragraph x']);
  });

  it('does nothing outside of a column and in a page that is read-only', () => {
    const editor = start();
    editor.setEditable(false);
    expect(runColumnAction(editor, 'add')).toBe(false);
    expect(runColumnAction(editor, 'deleteAll')).toBe(false);
    editor.setEditable(true);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    expect(columnAround(editor.state.selection.$from)).toBeNull();
    expect(runColumnAction(editor, 'delete')).toBe(false);
    expect(lines(editor)).toHaveLength(6);
  });

  it.each(['Backspace', 'Delete'])('removes the selected block with %s', (key) => {
    const editor = start();
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, 0)));
    press(editor, key);
    expect(lines(editor)).toEqual(['paragraph x']);
  });
});

describe('the view of columns', () => {
  it('marks the block with the cursor, and nothing for a reader', () => {
    const editor = editorWith(columns(column(p('a')), column(p('b'))), p('x'));
    const { dom } = editor.view;
    editor.commands.setTextSelection(3);
    expect(dom.querySelectorAll('.nn-columns.nn-columns-active > .nn-column')).toHaveLength(2);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    expect(dom.querySelector('.nn-columns-active')).toBeNull();
    expect(dom.querySelector('.nn-columns')).not.toBeNull();
  });

  it('shows a reader the content without a label', () => {
    const element = document.createElement('div');
    const page = pageOf(doc(columns(column(p('left')), column(p('right')))));
    const reader = createPageReader(element, page.getXmlFragment('content'));
    const shown = [...element.querySelectorAll('.nn-columns > .nn-column')];
    expect(shown.map(({ textContent }) => textContent)).toEqual(['left', 'right']);
    expect(element.querySelector('[data-label], .nn-planned')).toBeNull();
    reader.destroy();
  });

  it('keeps the columns when they are copied as HTML', () => {
    const editor = editorWith(columns(column(p('a')), column(p('b'))));
    const other = editorWith(p());
    other.commands.setContent(editor.getHTML());
    expect(lines(other).slice(0, 5)).toEqual(lines(editor).slice(0, 5));
  });
});

describe('a place that is kept during a request', () => {
  it('follows edits of this tab and of other people', () => {
    const page = pageOf(doc(p('above'), p('here')));
    const remote = copyOf(page);
    connect(page, remote);
    const editor = openPage(page);
    editor.commands.setTextSelection(10);
    const place = new TrackedPlace(editor);
    const line = (): string => editor.state.doc.resolve(place.pos).parent.textContent;
    expect(line()).toBe('here');
    editor.commands.insertContentAt(0, { type: 'paragraph' });
    expect(line()).toBe('here');
    const added = new Y.XmlElement('paragraph');
    added.insert(0, [new Y.XmlText('from another person')]);
    remote.getXmlFragment('content').insert(0, [added]);
    expect(editor.state.doc.firstChild?.textContent).toBe('from another person');
    expect(line()).toBe('here');
    place.stop();
  });

  it('is the cursor when another person removed the line', () => {
    const page = pageOf(doc(p('above'), p('here')));
    const remote = copyOf(page);
    connect(page, remote);
    const editor = openPage(page);
    editor.commands.setTextSelection(10);
    const place = new TrackedPlace(editor);
    editor.commands.setTextSelection(2);
    remote.getXmlFragment('content').delete(1, 1);
    expect(editor.state.doc.resolve(place.pos).parent.textContent).toBe('above');
  });
});
