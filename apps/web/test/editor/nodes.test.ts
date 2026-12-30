// @vitest-environment jsdom
import type { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { afterEach, describe, expect, it } from 'vitest';
import { toggleElement, isToggleOpen } from '../../src/editor/container-blocks.js';
import { endsWithOpenText } from '../../src/editor/trailing-paragraph.js';
import {
  FULL_DOCUMENT,
  callout,
  code,
  doc,
  h,
  image,
  other,
  outline,
  p,
  task,
  tasks,
  toggle,
} from './documents.js';
import { closePages, openPage, pageOf } from './yjs-pages.js';

afterEach(closePages);

function press(editor: Editor, key: string, modifiers: Partial<KeyboardEventInit> = {}): void {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...modifiers,
  });
  editor.view.dom.dispatchEvent(event);
}
const query = <T extends Element>(editor: Editor, selector: string): T => {
  const element = editor.view.dom.querySelector<T>(selector);
  if (element === null) throw new Error(`No ${selector}`);
  return element;
};
function choose(select: HTMLSelectElement, value: string): void {
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('toggle', () => {
  const open = (editor: Editor): boolean => {
    const dom = toggleElement(editor, 0);
    return dom !== null && isToggleOpen(dom);
  };

  it('is closed in a page that is opened, and opens without a change of the page', () => {
    const editor = openPage(pageOf(doc(toggle(p('a'), p('b')))));
    const before = editor.state.doc;
    expect(open(editor)).toBe(false);
    const button = query<HTMLButtonElement>(editor, '.nn-toggle > button');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.getAttribute('aria-label')).toBe('Expand toggle');
    button.click();
    expect(open(editor)).toBe(true);
    expect(button.getAttribute('aria-label')).toBe('Collapse toggle');
    expect(editor.state.doc).toBe(before);
  });

  it('is open when it was just made, and stays open while its text changes', () => {
    const editor = openPage(pageOf(doc(p())));
    editor.commands.insertContentAt(0, toggle(p('a'), p('b')));
    expect(open(editor)).toBe(true);
    editor.commands.insertContentAt(3, 'more');
    expect(open(editor)).toBe(true);
  });

  it('moves the cursor out of the text that it hides', () => {
    const editor = openPage(pageOf(doc(toggle(p('ab'), p('cd')))));
    press(editor, 'Enter', { ctrlKey: true });
    editor.commands.setTextSelection(7);
    press(editor, 'Enter', { ctrlKey: true });
    expect(open(editor)).toBe(false);
    expect(editor.state.selection.head).toBe(4);
  });

  it('writes the next line below when it is closed, and inside when it is open', () => {
    const closed = openPage(pageOf(doc(toggle(p('ab'), p('cd')), p('x'))));
    closed.commands.setTextSelection(4);
    press(closed, 'Enter');
    expect(outline(closed.state.doc)).toEqual([
      'toggle',
      '  paragraph ab',
      '  paragraph cd',
      'paragraph',
      'paragraph x',
    ]);
    const opened = openPage(pageOf(doc(toggle(p('ab'), p('cd')), p('x'))));
    query<HTMLButtonElement>(opened, '.nn-toggle > button').click();
    opened.commands.setTextSelection(4);
    press(opened, 'Enter');
    expect(outline(opened.state.doc)).toEqual([
      'toggle',
      '  paragraph ab',
      '  paragraph',
      '  paragraph cd',
      'paragraph x',
    ]);
  });

  it('is not cut in two by Enter in an empty line, and can be left at the end', () => {
    const editor = openPage(pageOf(doc(toggle(p('a'), p(), p('b')), p('x'))));
    query<HTMLButtonElement>(editor, '.nn-toggle > button').click();
    editor.commands.setTextSelection(5);
    press(editor, 'Enter');
    expect(outline(editor.state.doc).filter((line) => line === 'toggle')).toHaveLength(1);
    const end = openPage(pageOf(doc(toggle(p('a'), p()), p('x'))));
    query<HTMLButtonElement>(end, '.nn-toggle > button').click();
    end.commands.setTextSelection(5);
    press(end, 'Enter');
    expect(outline(end.state.doc)).toEqual(['toggle', '  paragraph a', 'paragraph', 'paragraph x']);
  });

  it('is removed around its content by Backspace at the start', () => {
    const editor = openPage(pageOf(doc(toggle(p('a'), p('b')), p('x'))));
    editor.commands.setTextSelection(2);
    press(editor, 'Backspace');
    expect(outline(editor.state.doc)).toEqual(['paragraph a', 'paragraph b', 'paragraph x']);
  });
});

describe('callout', () => {
  it('changes its icon with the menu', () => {
    const editor = openPage(pageOf(doc(callout('🔥', p('a')))));
    const button = query<HTMLButtonElement>(editor, '.nn-callout-icon');
    expect(button.textContent).toBe('🔥');
    button.click();
    const items = [...editor.view.dom.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(document.activeElement).toBe(items[0]);
    items.find((item) => item.textContent === '🚀')?.click();
    expect(editor.state.doc.child(0).attrs['icon']).toBe('🚀');
    expect(button.textContent).toBe('🚀');
    expect(editor.view.dom.querySelector('[role="menu"]')).toBeNull();
  });

  it('closes the menu with Escape and changes nothing', () => {
    const editor = openPage(pageOf(doc(callout('🔥', p('a')))));
    const button = query<HTMLButtonElement>(editor, '.nn-callout-icon');
    button.click();
    const menu = query<HTMLElement>(editor, '[role="menu"]');
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(editor.view.dom.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(editor.state.doc.child(0).attrs['icon']).toBe('🔥');
  });
});

describe('code block', () => {
  it('stores the language, and keeps one that is not in the list', () => {
    const editor = openPage(pageOf(doc(code('brainfuck', '+'))));
    const select = query<HTMLSelectElement>(editor, '.nn-code select');
    expect(select.value).toBe('brainfuck');
    choose(select, 'rust');
    expect(editor.state.doc.child(0).attrs['language']).toBe('rust');
    expect(query(editor, 'pre > code').className).toBe('language-rust');
    choose(select, '');
    expect(editor.state.doc.child(0).attrs['language']).toBeNull();
  });
});

describe('image', () => {
  it('is loaded late and without the address of this page', () => {
    const editor = openPage(pageOf(doc(image('https://example.com/a.png', 'A cat'))));
    const img = query<HTMLImageElement>(editor, 'img');
    expect(img.getAttribute('src')).toBe('https://example.com/a.png');
    expect(img.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(img.getAttribute('loading')).toBe('lazy');
    expect(img.alt).toBe('A cat');
    expect(editor.getHTML()).toContain('referrerpolicy="no-referrer"');
    img.dispatchEvent(new Event('error'));
    expect(query(editor, 'figcaption').textContent).toContain('A cat (https://example.com/a.png)');
  });

  it.each(['javascript:alert(1)', 'data:image/svg+xml,x', 'file:///etc/passwd', '/local.png'])(
    'never loads %s',
    (src) => {
      const editor = openPage(pageOf(doc(image(src, null))));
      expect(query(editor, 'img').hasAttribute('src')).toBe(false);
      expect(query(editor, 'figcaption').textContent).toContain(src);
      expect(editor.getHTML()).not.toContain(src);
    },
  );
});

describe('planned blocks', () => {
  it('say what they are, and show their text', () => {
    const { textContent, innerHTML } = openPage(pageOf(FULL_DOCUMENT)).view.dom;
    for (const text of [
      'Bookmark (not supported yet): Example',
      'File (not supported yet): a.pdf',
      'Page (not supported yet): Child',
      '@Bob',
      'left',
      'right',
      'synced',
    ]) {
      expect(textContent).toContain(text);
    }
    expect(innerHTML).toContain('data-label="Columns (shown below each other)"');
    const nameless = openPage(pageOf(doc(p(other('mention')()))));
    expect(nameless.view.dom.textContent).toContain('Mention (not supported yet)');
  });
});

describe('keys for blocks', () => {
  const editorWith = (...content: Parameters<typeof doc>) => openPage(pageOf(doc(...content)));

  it('move and copy the block with the cursor', () => {
    const editor = editorWith(p('a'), p('bc'), p('d'));
    editor.commands.setTextSelection(5);
    press(editor, 'ArrowUp', { ctrlKey: true, shiftKey: true });
    expect(outline(editor.state.doc)).toEqual(['paragraph bc', 'paragraph a', 'paragraph d']);
    expect(editor.state.selection.head).toBe(2);
    press(editor, 'ArrowDown', { ctrlKey: true, shiftKey: true });
    press(editor, 'ArrowDown', { ctrlKey: true, shiftKey: true });
    expect(outline(editor.state.doc)).toEqual(['paragraph a', 'paragraph d', 'paragraph bc']);
    press(editor, 'd', { ctrlKey: true });
    expect(outline(editor.state.doc).slice(-2)).toEqual(['paragraph bc', 'paragraph bc']);
  });

  it('check a task', () => {
    const editor = editorWith(tasks(task(false, p('a'))));
    editor.commands.setTextSelection(3);
    press(editor, 'Enter', { ctrlKey: true });
    expect(editor.state.doc.nodeAt(1)?.attrs['checked']).toBe(true);
    press(editor, 'Enter', { ctrlKey: true });
    expect(editor.state.doc.nodeAt(1)?.attrs['checked']).toBe(false);
  });

  it('nest a task with Tab and take it out with Shift+Tab', () => {
    const editor = editorWith(tasks(task(false, p('a')), task(false, p('b'))));
    editor.commands.setTextSelection(8);
    press(editor, 'Tab');
    expect(outline(editor.state.doc).filter((line) => line.trim() === 'taskList')).toHaveLength(2);
    press(editor, 'Tab', { shiftKey: true });
    expect(outline(editor.state.doc).filter((line) => line.trim() === 'taskList')).toHaveLength(1);
  });

  it('move a selected image', () => {
    const editor = editorWith(p('a'), image('https://example.com/a.png'), p('b'));
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, 3)));
    press(editor, 'ArrowUp', { ctrlKey: true, shiftKey: true });
    expect(outline(editor.state.doc)).toEqual(['image', 'paragraph a', 'paragraph b']);
    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
  });
});

describe('the empty line at the end', () => {
  it('is added by a click only below blocks that Enter does not leave', () => {
    const below = (block: Parameters<typeof doc>[0]) =>
      endsWithOpenText(openPage(pageOf(doc(block))).state);
    expect([h(1, 'a'), p('a'), p()].map(below)).toEqual([true, true, true]);
    const others = [code(null, 'a'), toggle(p('a')), image('https://example.com/a.png')];
    expect(others.map(below)).toEqual([false, false, false]);
  });

  it('comes with the first edit, and only when it is needed', () => {
    const editor = openPage(pageOf(doc(h(1, 'a'))));
    expect(editor.state.doc.childCount).toBe(1);
    editor.commands.insertContentAt(2, 'b');
    expect(outline(editor.state.doc)).toEqual(['heading ab', 'paragraph']);
    editor.commands.insertContentAt(2, 'c');
    expect(editor.state.doc.childCount).toBe(2);
    editor.commands.undo();
    expect(outline(editor.state.doc)).toEqual(['heading a']);
  });
});
