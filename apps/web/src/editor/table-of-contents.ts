import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { NodeView } from '@tiptap/pm/view';
import { outlineLabel, outlineOfDocument, revealHeading } from '../page-outline.js';
import { createLeafView } from './file-box.js';

const EMPTY_HINT = 'The headings of this page will be listed here.';

/** Lists the headings of the page. It follows every change, also the ones of other people. */
export function createTableOfContentsView(editor: Editor, initial: ProseMirrorNode): NodeView {
  const dom = document.createElement('nav');
  dom.className = 'nn-toc';
  dom.dataset['type'] = 'tableOfContents';
  dom.setAttribute('aria-label', 'Table of contents');
  const hint = document.createElement('p');
  hint.className = 'nn-toc-empty';
  hint.textContent = EMPTY_HINT;
  const list = document.createElement('ul');
  list.className = 'nn-toc-list';

  const createEntry = (index: number): HTMLElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', () => {
      // The positions in the page may have changed since the list was written.
      const heading = outlineOfDocument(editor.state.doc)[index];
      if (heading !== undefined) revealHeading(editor, heading);
    });
    const item = document.createElement('li');
    item.append(button);
    return item;
  };
  /** Keeps the buttons: one that is replaced while it is pressed gets no click. */
  const render = (): void => {
    const headings = outlineOfDocument(editor.state.doc);
    const top = Math.min(...headings.map(({ level }) => level));
    for (const [index, { level, text }] of headings.entries()) {
      const item = list.children[index] ?? list.appendChild(createEntry(index));
      const button = item.querySelector('button');
      if (button === null) continue;
      button.dataset['depth'] = String(level - top);
      const label = outlineLabel(text);
      if (button.textContent !== label) button.textContent = label;
    }
    while (list.children.length > headings.length) list.lastElementChild?.remove();
    const shown = headings.length === 0 ? hint : list;
    if (shown.parentNode !== dom) dom.replaceChildren(shown);
  };

  let frame: number | null = null;
  /** Many changes before the next picture are one. */
  const renderLater = (): void => {
    frame ??= requestAnimationFrame(() => {
      frame = null;
      if (!editor.isDestroyed) render();
    });
  };
  const stop = (): void => {
    editor.off('update', renderLater);
    if (frame !== null) cancelAnimationFrame(frame);
  };
  editor.on('update', renderLater);
  render();
  return createLeafView(dom, render, stop, initial).view;
}
