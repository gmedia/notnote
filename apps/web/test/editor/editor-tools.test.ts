// @vitest-environment jsdom
import { act, createElement, useRef } from 'react';
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { Editor } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import * as Y from 'yjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EditorTools } from '../../src/components/editor/editor-tools.js';
import { HistoryButtons } from '../../src/components/editor/history-buttons.js';
import { PageReader } from '../../src/components/editor/page-reader.js';
import { useEditorChanges } from '../../src/components/editor/use-editor.js';
import { doc, link, other, outline, p, table, row, td, text } from './documents.js';
import { bytesOf, closePages, openPage, pageOf } from './yjs-pages.js';

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  closePages();
});

function Page({ editor }: { readonly editor: Editor }): ReactElement {
  const area = useRef<HTMLDivElement>(null);
  useEditorChanges(editor);
  return createElement(
    'div',
    { ref: area },
    createElement(HistoryButtons, { editor }),
    createElement(EditorTools, { editor, area }),
  );
}

function show(...content: readonly JSONContent[]): Editor {
  const editor = openPage(pageOf(doc(...content)));
  act(() => root.render(createElement(Page, { editor })));
  // The handle needs the element around it, which exists after the first render.
  act(() => editor.view.focus());
  return editor;
}

const change = (run: () => unknown): void => act(() => void run());
const find = (testId: string): HTMLElement | null =>
  host.querySelector(`[data-testid="${testId}"]`);
const button = (name: string): HTMLButtonElement => {
  const found = [...host.querySelectorAll('button')].find(
    (element) => (element.getAttribute('aria-label') ?? element.textContent) === name,
  );
  if (found === undefined) throw new Error(`No button "${name}"`);
  return found;
};
const click = (name: string): void => act(() => button(name).click());
const press = (target: Element, key: string, modifiers: KeyboardEventInit = {}): void =>
  act(() => {
    const init = { key, bubbles: true, cancelable: true, ...modifiers };
    target.dispatchEvent(new KeyboardEvent('keydown', init));
  });
const fill = (label: string, value: string): void =>
  act(() => {
    const id = [...host.querySelectorAll('label')].find(
      (element) => element.textContent === label,
    )?.htmlFor;
    const input = document.getElementById(id ?? '');
    if (!(input instanceof HTMLInputElement)) throw new Error(`No field "${label}"`);
    // React listens to the setter of the prototype.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

describe('slash menu', () => {
  const highlighted = (): string | undefined =>
    find('slash-menu')?.querySelector<HTMLElement>('[data-highlighted="true"]')?.dataset['command'];

  it('opens, moves and chooses with the keyboard', () => {
    const editor = show(p());
    change(() => editor.commands.insertContent('/'));
    const menu = find('slash-menu');
    expect(
      [...(menu?.querySelectorAll('[role="group"]') ?? [])].map((group) =>
        group.getAttribute('aria-label'),
      ),
    ).toEqual(['Text', 'Lists', 'Containers', 'Layout', 'Media']);
    expect(menu?.querySelectorAll('svg')).toHaveLength(22);
    const { dom } = editor.view;
    expect(highlighted()).toBe('paragraph');
    press(dom, 'ArrowUp');
    expect(highlighted()).toBe('tableOfContents');
    press(dom, 'ArrowDown');
    press(dom, 'ArrowDown');
    expect(dom.getAttribute('aria-activedescendant')).toBe('nn-slash-heading1');
    press(dom, 'Enter');
    expect(find('slash-menu')).toBeNull();
    expect(dom.hasAttribute('aria-activedescendant')).toBe(false);
    expect(editor.state.doc.child(0).type.name).toBe('heading');
  });

  it('stays closed after Escape until the text changes', () => {
    const editor = show(p());
    change(() => editor.commands.insertContent('/'));
    press(editor.view.dom, 'Escape');
    expect(find('slash-menu')).toBeNull();
    change(() => editor.commands.setTextSelection(1));
    change(() => editor.commands.setTextSelection(2));
    change(() => editor.commands.insertContent('h'));
    expect(find('slash-menu')).not.toBeNull();
  });

  it('asks for the address of an image and refuses a wrong one', () => {
    const editor = show(p());
    change(() => editor.commands.insertContent('/ima'));
    press(editor.view.dom, 'Enter');
    fill('Image address', 'javascript:alert(1)');
    click('Insert image');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('https://');
    expect(outline(editor.state.doc)).toEqual(['paragraph']);
    fill('Image address', 'https://example.com/a.png');
    fill('Alternative text', ' A cat ');
    click('Insert image');
    expect(editor.state.doc.child(0).attrs).toEqual({
      src: 'https://example.com/a.png',
      alt: 'A cat',
      name: null,
      fileId: null,
      pageId: null,
      uploadId: null,
    });
    expect(find('image-form')).toBeNull();
  });
});

describe('bookmark form', () => {
  const url = 'https://example.com/a';

  it('asks for an address, refuses a wrong one and inserts the block', () => {
    const editor = show(p());
    change(() => editor.commands.insertContent('/bookmark'));
    press(editor.view.dom, 'Enter');
    fill('Web address', 'javascript:alert(1)');
    fill('Title (optional)', 'Example');
    click('Insert bookmark');
    expect(find('bookmark-form')?.querySelector('[role="alert"]')?.textContent).toContain(
      'https://',
    );
    expect(outline(editor.state.doc)).toEqual(['paragraph']);
    fill('Web address', url);
    click('Insert bookmark');
    expect(outline(editor.state.doc)).toEqual(['bookmark', 'paragraph']);
    expect(editor.state.doc.child(0).attrs).toEqual({ url, title: 'Example', description: null });
    expect(find('bookmark-form')).toBeNull();
  });

  it('edits a bookmark, and keeps it when the form is cancelled or wrong', () => {
    const attrs = { url, title: 'Example', description: 'Text' };
    const editor = show(other('bookmark', attrs)(), p('x'));
    const edit = (): void =>
      act(() =>
        editor.view.dom.querySelector<HTMLElement>('[aria-label^="Edit bookmark"]')?.click(),
      );
    edit();
    fill('Title (optional)', 'Other');
    click('Cancel');
    expect(editor.state.doc.child(0).attrs).toEqual(attrs);
    edit();
    fill('Web address', 'data:text/html,x');
    click('Save bookmark');
    expect(find('bookmark-form')?.querySelector('[role="alert"]')).not.toBeNull();
    expect(editor.state.doc.child(0).attrs).toEqual(attrs);
    fill('Web address', 'https://example.org/');
    fill('Description (optional)', '');
    click('Save bookmark');
    expect(editor.state.doc.child(0).attrs).toEqual({
      url: 'https://example.org/',
      title: 'Example',
      description: null,
    });
  });
});

describe('equation form', () => {
  const type = (value: string): void =>
    act(() => {
      const field = host.querySelector('textarea');
      if (field === null) throw new Error('No field');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
        field,
        value,
      );
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  const openNew = (): Editor => {
    const editor = show(p());
    change(() => editor.commands.insertContent('/equation'));
    press(editor.view.dom, 'Enter');
    return editor;
  };

  it('shows a preview while typing, and inserts the equation', () => {
    const editor = openNew();
    expect(outline(editor.state.doc)).toEqual(['paragraph']);
    click('Insert equation');
    expect(find('equation-form')?.querySelector('[role="alert"]')).not.toBeNull();
    type('\\frac{a}');
    expect(find('equation-preview')?.textContent).toContain('not valid');
    type(' x^2 ');
    expect(find('equation-preview')?.querySelector('.katex')).not.toBeNull();
    press(host.querySelector('textarea') ?? host, 'Enter', { ctrlKey: true });
    expect(outline(editor.state.doc)).toEqual(['equation', 'paragraph']);
    expect(editor.state.doc.child(0).attrs).toEqual({ expression: 'x^2' });
    expect(find('equation-form')).toBeNull();
  });

  it('inserts nothing when it is cancelled, and is not lost with a click beside it', () => {
    const editor = openNew();
    const outside = (): void =>
      act(() => void document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })));
    type('x');
    outside();
    expect(find('equation-form')).not.toBeNull();
    press(find('equation-form') ?? host, 'Escape');
    expect(find('equation-form')).toBeNull();
    expect(outline(editor.state.doc)).toEqual(['paragraph']);
    change(() => editor.commands.insertContent('/equation'));
    press(editor.view.dom, 'Enter');
    outside();
    expect(find('equation-form')).toBeNull();
  });

  it('changes an equation, and keeps it after Cancel', () => {
    const editor = show(other('equation', { expression: 'x' })(), p('a'));
    const edit = (): void =>
      act(() =>
        editor.view.dom.querySelector<HTMLElement>('[aria-label="Edit equation x"]')?.click(),
      );
    edit();
    expect(host.querySelector('textarea')?.value).toBe('x');
    type('y');
    click('Cancel');
    expect(editor.state.doc.child(0).attrs).toEqual({ expression: 'x' });
    edit();
    type('y');
    click('Save equation');
    expect(editor.state.doc.child(0).attrs).toEqual({ expression: 'y' });
    expect(editor.view.dom.querySelector('.katex')?.textContent).toContain('y');
  });
});

describe('forms of media', () => {
  it.each([
    ['video', 'Video address', 'Caption (optional)', 'Insert video', 'caption'],
    ['audio', 'Audio address', 'Caption (optional)', 'Insert audio', 'caption'],
    ['pdf', 'PDF address', 'Name (optional)', 'Insert PDF', 'name'],
  ])('%s: refuses a script, and inserts an address of the web', (type, field, text, add, attr) => {
    const editor = show(p());
    change(() => editor.commands.insertContent(`/${type}`));
    press(editor.view.dom, 'Enter');
    for (const wrong of ['javascript:alert(1)', 'data:text/html,x', '']) {
      fill(field, wrong);
      click(add);
      expect(find(`${type}-form`)?.querySelector('[role="alert"]')?.textContent).toContain(
        'https://',
      );
      expect(outline(editor.state.doc)).toEqual(['paragraph']);
    }
    fill(field, 'https://example.com/a');
    fill(text, ' Tour ');
    click(add);
    expect(outline(editor.state.doc)).toEqual([type, 'paragraph']);
    expect(editor.state.doc.child(0).attrs).toEqual({
      src: 'https://example.com/a',
      [attr]: 'Tour',
    });
    expect(find(`${type}-form`)).toBeNull();
  });

  it('opens one form at a time, for the block whose button was pressed', () => {
    const src = 'https://example.com/a';
    const editor = show(other('video', { src })(), other('pdf', { src, name: 'R' })(), p('x'));
    const edit = (name: string): void =>
      act(() => editor.view.dom.querySelector<HTMLElement>(`[aria-label="${name}"]`)?.click());
    edit(`Edit video ${src}`);
    expect(find('video-form')).not.toBeNull();
    edit('Edit PDF R');
    expect(find('video-form')).toBeNull();
    fill('Name (optional)', '');
    click('Save PDF');
    expect(editor.state.doc.child(1).attrs).toEqual({ src, name: null });
    expect(editor.state.doc.child(0).attrs).toEqual({ src, caption: null });
  });
});

it('inserts a table of contents from the menu, and takes the query out of the line', () => {
  const editor = show(p('a'));
  change(() => editor.commands.setTextSelection(2));
  change(() => editor.commands.insertContent(' /toc'));
  press(editor.view.dom, 'Enter');
  expect(outline(editor.state.doc)).toEqual(['paragraph a', 'tableOfContents', 'paragraph']);
});

describe('columns toolbar', () => {
  it('shows in a column only, and is gone in a page that is read-only', () => {
    const editor = show(other('columns')(other('column')(p('a')), other('column')(p('b'))), p('x'));
    change(() => editor.commands.setTextSelection(3));
    click('Add column to the right');
    expect(editor.state.doc.child(0).childCount).toBe(3);
    click('Delete column');
    expect(editor.state.doc.child(0).childCount).toBe(2);
    change(() => editor.setEditable(false));
    expect(find('columns-toolbar')).toBeNull();
    change(() => editor.setEditable(true));
    expect(find('columns-toolbar')).not.toBeNull();
    change(() => editor.commands.setTextSelection(editor.state.doc.content.size - 1));
    expect(find('columns-toolbar')).toBeNull();
  });
});

describe('bubble toolbar', () => {
  it('shows for selected text, and formats it', () => {
    const editor = show(p('ab cd'));
    expect(find('bubble-toolbar')).toBeNull();
    change(() => editor.commands.setTextSelection({ from: 1, to: 3 }));
    expect(find('bubble-toolbar')).not.toBeNull();
    click('Toggle bold');
    expect(button('Toggle bold').getAttribute('aria-pressed')).toBe('true');
    click('Set color');
    click('Red text');
    expect(find('color-menu')).toBeNull();
    click('Turn into');
    click('Heading 2');
    expect(editor.getJSON().content?.[0]).toMatchObject({
      type: 'heading',
      attrs: { level: 2 },
      content: [
        { text: 'ab', marks: [{ type: 'bold' }, { type: 'color', attrs: { color: 'red' } }] },
        { text: ' cd' },
      ],
    });
  });

  it('adds a link, and shows what can be done with it', () => {
    const editor = show(p('ab cd'));
    change(() => editor.commands.setTextSelection({ from: 1, to: 3 }));
    press(editor.view.dom, 'k', { ctrlKey: true });
    fill('Link to', 'not a link');
    click('Save link');
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    fill('Link to', 'example.com');
    click('Save link');
    const open = find('link-card')?.querySelector('a');
    expect(open?.getAttribute('href')).toBe('https://example.com/');
    expect(open?.rel).toContain('noopener');
    click('Remove link');
    expect(find('link-card')).toBeNull();
    expect(JSON.stringify(editor.getJSON())).not.toContain('link');
  });

  it('does not offer to open an address that is not allowed', () => {
    show(p(text('ab', link('ftp://example.com/'))));
    expect(find('link-card')?.textContent).toContain('ftp://example.com/');
    expect(find('link-card')?.querySelector('a')).toBeNull();
  });
});

describe('block menu', () => {
  it('opens with a key, moves the focus and gives it back', () => {
    const editor = show(p('a'), p('b'));
    press(editor.view.dom, '/', { ctrlKey: true });
    const menu = find('block-menu');
    if (menu === null) throw new Error('No menu');
    // The first block cannot go up.
    expect(button('Move up').disabled).toBe(true);
    expect(document.activeElement).toBe(button('Move down'));
    press(menu, 'ArrowDown');
    expect(document.activeElement).toBe(button('Duplicate'));
    click('Duplicate');
    expect(outline(editor.state.doc)).toEqual(['paragraph a', 'paragraph a', 'paragraph b']);
    expect(find('block-menu')).toBeNull();
    press(editor.view.dom, '/', { ctrlKey: true });
    press(find('block-menu') ?? host, 'Escape');
    expect(find('block-menu')).toBeNull();
  });
});

describe('table toolbar', () => {
  it('shows in a table only', () => {
    const editor = show(table(row(td(p('a')))), p('b'));
    change(() => editor.commands.setTextSelection(4));
    expect(find('table-toolbar')).not.toBeNull();
    click('Add column right');
    expect(editor.state.doc.child(0).child(0).childCount).toBe(2);
    change(() => editor.commands.setTextSelection(editor.state.doc.content.size - 1));
    expect(find('table-toolbar')).toBeNull();
  });
});

describe('history', () => {
  it('undoes and redoes, and knows when there is nothing to undo', () => {
    const editor = show(p('a'));
    expect([button('Undo').disabled, button('Redo').disabled]).toEqual([true, true]);
    change(() => editor.commands.insertContentAt(2, 'b'));
    click('Undo');
    expect(editor.state.doc.textContent).toBe('a');
    expect([button('Undo').disabled, button('Redo').disabled]).toEqual([true, false]);
    click('Redo');
    expect(editor.state.doc.textContent).toBe('ab');
  });
});

describe('a page that is read-only', () => {
  it('shows no tool, also when one was open', () => {
    const editor = show(p('ab'), p('b'));
    change(() => editor.commands.setTextSelection({ from: 1, to: 3 }));
    press(editor.view.dom, '/', { ctrlKey: true });
    expect(find('block-menu')).not.toBeNull();
    change(() => editor.setEditable(false));
    for (const testId of [
      'block-menu',
      'block-handle',
      'bubble-toolbar',
      'slash-menu',
      'link-card',
    ]) {
      expect(find(testId)).toBeNull();
    }
    expect([button('Undo').disabled, button('Redo').disabled]).toEqual([true, true]);
  });
});

describe('PageReader', () => {
  it('shows the message and the content, follows changes and writes nothing', async () => {
    const page = pageOf(doc(p('old'), other('kanban')(p('card'))));
    const before = bytesOf(page);
    const fragment = page.getXmlFragment('content');
    const reason = { kind: 'content', name: 'kanban' } as const;
    act(() => root.render(createElement(PageReader, { fragment, reason })));
    expect(find('content-newer-version')?.textContent).toContain('newer version of NotNote');
    expect(find('content-reader')?.textContent).toContain('card');
    expect(find('content-reader')?.querySelector('[contenteditable="true"]')).toBeNull();
    expect(bytesOf(page)).toBe(before);
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('new')]);
    fragment.insert(0, [paragraph]);
    const changed = bytesOf(page);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(find('content-reader')?.textContent).toContain('new');
    expect(bytesOf(page)).toBe(changed);
  });
});
