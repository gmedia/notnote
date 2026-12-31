// @vitest-environment jsdom
import type { Editor, JSONContent } from '@tiptap/core';
import * as Y from 'yjs';
import { afterEach, describe, expect, it } from 'vitest';
import { findAgain } from '../../src/editor/block-tree.js';
import { createPageReader } from '../../src/editor/page-editor.js';
import { SCHEMA_FIELD, SchemaGuard } from '../../src/editor/schema-guard.js';
import { createDoc } from '../../src/safe-update.js';
import {
  FULL_DOCUMENT,
  br,
  code,
  doc,
  h,
  li,
  ol,
  other,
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
import {
  bytesOf,
  closePages,
  connect,
  copyOf,
  openInFirstVersion,
  openPage,
  pageOf,
  xmlOf,
} from './yjs-pages.js';

afterEach(closePages);

/** Everything that the first version could create. The last block is no paragraph on purpose. */
const FIRST_DOCUMENT = doc(
  h(1, 'Title'),
  p(text('bold', 'bold'), text(' https://example.com and '), text('strike', 'strike'), br, 'x'),
  ul(li(p('a'), ol(li(p('b'))))),
  quote(p('quote')),
  h(3, 'example.com'),
  code('js', 'let a;'),
);

const typeAtEnd = (editor: Editor, value: string): void => {
  editor.commands.insertContentAt(editor.state.doc.content.size - 1, value);
};

/** Lets timers of the editor run, for example the ones that change the selection later. */
const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 20));
};

/** Moves the cursor through the page, which makes the editor compare the page with the document. */
async function lookAround(editor: Editor): Promise<void> {
  await settle();
  for (let pos = 0; pos <= editor.state.doc.content.size; pos += 5) {
    editor.commands.setTextSelection(pos);
  }
  await settle();
}

describe('a page that is only opened', () => {
  it.each([
    ['of the first version', FIRST_DOCUMENT],
    ['with everything', FULL_DOCUMENT],
    ['with an incomplete table', doc(table(row(td(p('a')), td(p('b'))), row(td(p('c')))), p('x'))],
    ['that ends with a table', doc(table(row(td(p('a')))))],
    ['with an address that is no link', doc(p('see example.com '), p('b'))],
    [
      'with attributes that have a default',
      doc(other('orderedList')(li(p('a'))), tasks(other('taskItem')(p('b')))),
    ],
    ['without content', doc()],
  ])('%s stays the same, byte for byte', async (_name, json: JSONContent) => {
    const page = pageOf(json);
    const before = bytesOf(page);
    const editor = openPage(page);
    await lookAround(editor);
    editor.setEditable(false);
    editor.setEditable(true);
    await lookAround(editor);
    expect(bytesOf(page)).toBe(before);
  });

  it('stays the same in two tabs that are connected', async () => {
    const a = pageOf(FULL_DOCUMENT);
    const b = copyOf(a);
    const before = xmlOf(a);
    connect(a, b);
    await lookAround(openPage(a));
    await lookAround(openPage(b));
    expect(xmlOf(a)).toBe(before);
    expect(xmlOf(b)).toBe(before);
  });
});

describe('an edit', () => {
  it('changes only its own block', async () => {
    for (const json of [FIRST_DOCUMENT, FULL_DOCUMENT]) {
      const page = pageOf(doc(...(json.content ?? []), p('end')));
      const blocks = page.getXmlFragment('content').toArray().map(String);
      const items = page.getXmlFragment('content').toArray();
      const editor = openPage(page);
      typeAtEnd(editor, ' more');
      await settle();
      expect(page.getXmlFragment('content').toArray().slice(0, -1)).toEqual(items.slice(0, -1));
      expect(page.getXmlFragment('content').toArray().map(String)).toEqual([
        ...blocks.slice(0, -1),
        '<paragraph>end more</paragraph>',
      ]);
    }
  });

  it('stores the version of the schema, but opening and undo of nothing do not', () => {
    const page = pageOf(doc(p('a')));
    const editor = openPage(page);
    editor.commands.undo();
    expect(page.getMap(SCHEMA_FIELD).size).toBe(0);
    typeAtEnd(editor, 'b');
    expect(page.getMap(SCHEMA_FIELD).toJSON()).toEqual({ '3': true });
  });

  it('survives saving and loading with all blocks', async () => {
    const page = pageOf(FULL_DOCUMENT);
    const editor = openPage(page);
    typeAtEnd(editor, '!');
    const loaded = copyOf(page);
    const again = openPage(loaded);
    expect(again.getJSON()).toEqual(editor.getJSON());
    again.state.doc.check();
    expect(xmlOf(loaded)).toBe(xmlOf(page));
  });
});

describe('content of a newer version', () => {
  const newer = doc(
    p('before'),
    other('kanban', { view: 'x' })(p('inside'), other('formula')()),
    p(
      'see ',
      other('formula', { tex: 'x' })(),
      text(' commented', { type: 'comment', attrs: { id: 1 } }),
    ),
    other('paragraph', { indent: 3 })({ type: 'text', text: 'indented' }),
  );

  it('would be deleted by the editor, which is why the guard exists', () => {
    const page = pageOf(newer);
    openPage(page);
    expect(xmlOf(page)).not.toContain('kanban');
  });

  it('is shown by the reader and nothing is removed from the document', async () => {
    const page = pageOf(newer);
    const before = bytesOf(page);
    const element = document.createElement('div');
    const reader = createPageReader(element, page.getXmlFragment('content'));
    await lookAround(reader);
    expect(reader.isEditable).toBe(false);
    for (const visible of ['before', 'inside', '[formula]', ' commented', 'indented']) {
      expect(element.textContent).toContain(visible);
    }
    expect(element.querySelector('[data-label=\'Unknown block "kanban"\']')).not.toBeNull();
    reader.commands.setContent('<p>other</p>');
    reader.destroy();
    expect(bytesOf(page)).toBe(before);
  });

  it('keeps everything when it arrives from another tab while the page is open', async () => {
    const page = pageOf(doc(p('mine')));
    let editor: Editor | undefined;
    const guard = new SchemaGuard(page, () => {
      editor?.destroy();
      editor = undefined;
    });
    editor = openPage(page);
    typeAtEnd(editor, ' edited');
    const remote = copyOf(page);
    remote.getXmlFragment('content').insert(
      1,
      pageOf(newer)
        .getXmlFragment('content')
        .toArray()
        .map((node) => (node as Y.XmlElement).clone()),
    );
    const expected = xmlOf(remote);
    Y.applyUpdate(page, Y.encodeStateAsUpdate(remote), 'remote');
    await settle();
    expect(guard.incompatibility).toEqual({ kind: 'content', name: expect.any(String) });
    expect(editor).toBeUndefined();
    expect(xmlOf(page)).toBe(expected);
    expect(expected).toContain('mine edited');
    expect(expected).toContain('kanban');
  });
});

describe('a tab of the first version', () => {
  it('and this one read each other when only old blocks are used', async () => {
    const a = pageOf(FIRST_DOCUMENT);
    const b = copyOf(a);
    connect(a, b);
    const current = openPage(a);
    const old = openInFirstVersion(b);
    await settle();
    current.commands.insertContentAt(1, 'New ');
    old.commands.insertContentAt(1, 'Old ');
    await settle();
    expect(xmlOf(a)).toBe(xmlOf(b));
    expect(xmlOf(a)).toContain('Old New Title');
  });
});

describe('two tabs', () => {
  it('do not repair an incomplete table against each other', async () => {
    const a = pageOf(doc(table(row(td(p('a')), td(p('b'))), row(td(p('c')), td(p('d')))), p('x')));
    const b = copyOf(a);
    const first = openPage(a);
    const second = openPage(b);
    await settle();
    // One adds a row while the other adds a column, and neither knows of the other yet.
    first.chain().setTextSelection(4).addRowAfter().run();
    second.chain().setTextSelection(4).addColumnAfter().run();
    let updates = 0;
    a.on('update', () => (updates += 1));
    connect(a, b);
    await lookAround(first);
    await lookAround(second);
    expect(xmlOf(a)).toBe(xmlOf(b));
    expect(updates).toBeLessThan(5);
    for (const word of ['a', 'b', 'c', 'd'])
      expect(xmlOf(a)).toContain(`<paragraph>${word}</paragraph>`);
    // The next edit in the table completes it, once.
    first.chain().setTextSelection(4).insertContent('!').run();
    await lookAround(second);
    expect(xmlOf(a)).toBe(xmlOf(b));
    const widths = first.state.doc.child(0).children.map((tableRow) => tableRow.childCount);
    expect(new Set(widths).size).toBe(1);
  });

  it('undo only their own changes', async () => {
    const a = pageOf(doc(p('start')));
    const b = copyOf(a);
    connect(a, b);
    const first = openPage(a);
    const second = openPage(b);
    typeAtEnd(first, ' first');
    typeAtEnd(second, ' second');
    expect(first.commands.undo()).toBe(true);
    expect(second.state.doc.textContent).toBe('start second');
    expect(first.commands.undo()).toBe(false);
    first.commands.redo();
    expect(second.state.doc.textContent).toContain('first');
    expect(second.state.doc.textContent).toContain('second');
    second.commands.undo();
    expect(first.state.doc.textContent).toBe('start first');
  });

  it('keep what another person wrote in a block when its author undoes it', () => {
    const a = pageOf(doc(p('start')));
    const b = copyOf(a);
    connect(a, b);
    const first = openPage(a);
    const second = openPage(b);
    first.commands.insertContentAt(first.state.doc.content.size, toggle(p('title'), p()));
    second.commands.insertContentAt(second.state.doc.content.size - 2, 'of Bob');
    expect(first.state.doc.textContent).toContain('of Bob');
    first.commands.undo();
    expect(first.state.doc.textContent).toBe('startof Bob');
    expect(xmlOf(a)).toBe(xmlOf(b));
    first.state.doc.check();
  });

  it('find the same block again after another person moved it', () => {
    const a = pageOf(doc(p('same'), p('same'), p('end')));
    const b = copyOf(a);
    connect(a, b);
    const first = openPage(a);
    const second = openPage(b);
    const block = { pos: 6, node: first.state.doc.child(1) };
    second.commands.insertContentAt(0, p('new'));
    // At the old place there is now another paragraph with the same text.
    expect(findAgain(first.state.doc, block)).toEqual({ pos: 11, node: block.node });
    second.commands.insertContentAt(12, 'x');
    expect(findAgain(first.state.doc, block)).toBeNull();
  });

  it('can color and check the same page', () => {
    const a = pageOf(doc(p('word'), tasks(task(false, p('todo')))));
    const b = copyOf(a);
    connect(a, b);
    const first = openPage(a);
    const second = openPage(b);
    first.chain().setTextSelection({ from: 1, to: 5 }).setMark('color', { color: 'red' }).run();
    second.view.dispatch(second.state.tr.setNodeAttribute(7, 'checked', true));
    expect(first.getJSON()).toEqual(second.getJSON());
    expect(first.state.doc.child(0).child(0).marks[0]?.attrs).toEqual({ color: 'red' });
    expect(first.state.doc.nodeAt(7)?.attrs['checked']).toBe(true);
  });
});

describe('a page that is read-only', () => {
  it('refuses every change in this tab, but shows the ones of others', () => {
    const a = pageOf(FULL_DOCUMENT);
    const editor = openPage(a, false);
    const before = bytesOf(a);
    typeAtEnd(editor, 'x');
    editor.view.dispatch(editor.state.tr.insertText('x', 1));
    expect(bytesOf(a)).toBe(before);
    const other = createDoc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(a));
    const title = other.getXmlFragment('content').get(0) as Y.XmlElement;
    (title.get(0) as Y.XmlText).insert(0, 'New ');
    Y.applyUpdate(a, Y.encodeStateAsUpdate(other));
    expect(editor.state.doc.child(0).textContent).toBe('New Title');
  });

  it('has no control that works', () => {
    const editor = openPage(pageOf(FULL_DOCUMENT));
    const controls = () => [
      ...editor.view.dom.querySelectorAll<HTMLInputElement>('input, select, .nn-control'),
    ];
    expect(controls().length).toBeGreaterThanOrEqual(4);
    expect(controls().every((control) => !control.disabled)).toBe(true);
    editor.setEditable(false);
    expect(controls().every((control) => control.disabled)).toBe(true);
    editor.setEditable(true);
    expect(controls().every((control) => !control.disabled)).toBe(true);
    const readOnly = openPage(pageOf(FULL_DOCUMENT), false);
    for (const control of readOnly.view.dom.querySelectorAll<HTMLInputElement>(
      'input, select, .nn-control',
    )) {
      expect(control.disabled).toBe(true);
    }
  });
});
