// @vitest-environment jsdom
import type { Editor } from '@tiptap/core';
import { Slice } from '@tiptap/pm/model';
import type * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPageEditor } from '../../src/editor/page-editor.js';
import { insertPageMention, readMentionTrigger } from '../../src/editor/page-mentions.js';
import { MentionState } from '../../src/page-mentions.js';
import type { MentionPageAvailability } from '../../src/page-mentions.js';
import type { PageDto } from '../../src/types.js';
import { br, code, doc, other, outline, p } from './documents.js';
import { closePages, pageOf } from './yjs-pages.js';

const cleanups: (() => void)[] = [];
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  closePages();
});

const pg = (id: string, title: string): PageDto => ({
  id,
  title,
  parentId: null,
  kind: 'page',
});

function stateOf(
  pages: readonly PageDto[],
  pagesStatus: MentionState['surface']['pagesStatus'] = 'ready',
  openPage: (pageId: string) => void = () => undefined,
  verifyPageAccess?: (pageId: string) => Promise<MentionPageAvailability>,
): MentionState {
  return new MentionState({
    workspaceId: 'w',
    subject: 'alice',
    pageId: 'host',
    pages,
    pagesStatus,
    recentPageIds: [],
    openPage,
    createChildPage: () => Promise.resolve(null),
    ...(verifyPageAccess === undefined ? {} : { verifyPageAccess }),
  });
}

function openWithMentions(ydoc: Y.Doc, mentions: MentionState, editable = true): Editor {
  const element = document.createElement('div');
  document.body.append(element);
  const editor = createPageEditor({ element, doc: ydoc, editable, mentions });
  cleanups.push(() => {
    editor.destroy();
    element.remove();
  });
  return editor;
}

function type(editor: Editor, value: string): void {
  for (const character of value) {
    const { from, to } = editor.state.selection;
    const handled = editor.view.someProp('handleTextInput', (handler) =>
      handler(editor.view, from, to, character, () =>
        editor.state.tr.insertText(character, from, to),
      ),
    );
    if (handled !== true) editor.view.dispatch(editor.state.tr.insertText(character, from, to));
  }
}

describe('mention trigger in the editor', () => {
  it('reads @ and [[ and ignores code, selections and a read-only page', () => {
    const mentions = stateOf([]);
    const editor = openWithMentions(pageOf(doc(p('Hi @Tar'), code(null, '[[x'))), mentions);
    editor.commands.setTextSelection(8);
    expect(readMentionTrigger(editor)).toMatchObject({ active: true, kind: 'at', query: 'Tar' });
    editor.commands.setTextSelection({ from: 1, to: 4 });
    expect(readMentionTrigger(editor).active).toBe(false);
    editor.commands.setTextSelection(2);
    type(editor, ' [[');
    expect(readMentionTrigger(editor)).toMatchObject({
      active: true,
      kind: 'brackets',
      query: '',
    });
    editor.setEditable(false);
    expect(readMentionTrigger(editor).active).toBe(false);
  });

  it('opens @ after a hard break but ignores an atom inside the query', () => {
    const mentions = stateOf([]);
    const editor = openWithMentions(pageOf(doc(p('first', br, '@'))), mentions);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    expect(readMentionTrigger(editor)).toMatchObject({
      active: true,
      kind: 'at',
      query: '',
      triggerLength: 1,
    });
    const withQuery = openWithMentions(pageOf(doc(p('first', br, '@Tar'))), mentions);
    withQuery.commands.setTextSelection(withQuery.state.doc.content.size - 1);
    expect(readMentionTrigger(withQuery)).toMatchObject({
      active: true,
      kind: 'at',
      query: 'Tar',
      triggerLength: 4,
    });
    const withAtom = openWithMentions(
      pageOf(
        doc(p('first', br, '@a', other('mention', { id: 'm', kind: 'page', label: 'M' })(), 'b')),
      ),
      mentions,
    );
    withAtom.commands.setTextSelection(withAtom.state.doc.content.size - 1);
    expect(readMentionTrigger(withAtom).active).toBe(false);
  });
});

describe('inserting a page mention', () => {
  it('stores the id, kind and title, and one undo removes it', () => {
    const mentions = stateOf([pg('target', 'Target title')]);
    const editor = openWithMentions(pageOf(doc(p('Hi @Tar'))), mentions);
    editor.commands.setTextSelection(8);
    const trigger = readMentionTrigger(editor);
    expect(insertPageMention(editor, trigger, pg('target', 'Target title'))).toBe(true);
    const paragraph = editor.state.doc.child(0);
    expect(paragraph.child(0).textContent).toBe('Hi ');
    const mention = paragraph.child(1);
    expect(mention.type.name).toBe('mention');
    expect(mention.attrs).toMatchObject({ id: 'target', kind: 'page', label: 'Target title' });
    expect(editor.state.selection.from).toBe(paragraph.nodeSize - 1);
    expect(editor.commands.undo()).toBe(true);
    expect(outline(editor.state.doc)).toEqual(['paragraph Hi @Tar']);
    expect(editor.state.doc.textContent).not.toContain('Target title');
  });

  it('keeps the mention when its HTML is pasted in the app', () => {
    const mentions = stateOf([pg('target', 'Target title')]);
    const editor = openWithMentions(pageOf(doc(p('see @Tar'))), mentions);
    editor.commands.setTextSelection(9);
    insertPageMention(editor, readMentionTrigger(editor), pg('target', 'Target title'));
    const html = editor.getHTML();
    expect(html).toContain('data-type="mention"');
    expect(html).toContain('data-id="target"');
    expect(html).toContain('data-kind="page"');
    expect(html).toContain('data-label="Target title"');

    const second = openWithMentions(pageOf(doc(p())), mentions);
    second.view.pasteHTML(html);
    const found = second.state.doc.child(0).children.find((child) => child.type.name === 'mention');
    expect(found?.attrs).toMatchObject({ id: 'target', kind: 'page', label: 'Target title' });
  });

  it('writes the current title as plain text', () => {
    const mentions = stateOf([pg('target', 'Current title')]);
    const editor = openWithMentions(
      pageOf(
        doc(p('see ', other('mention', { id: 'target', kind: 'page', label: 'Old title' })())),
      ),
      mentions,
    );
    const slice = new Slice(editor.state.doc.content, 0, 0);
    const text = editor.view.someProp('clipboardTextSerializer', (serialize) =>
      serialize(slice, editor.view),
    );
    expect(text).toContain('Current title');
    expect(text).not.toContain('Old title');
  });
});

describe('what a mention shows and does', () => {
  it('follows the loaded title, then becomes neutral and no longer opens', async () => {
    const openPage = vi.fn();
    const mentions = stateOf([pg('target', 'Old title')], 'ready', openPage, async () => {
      return 'unavailable';
    });
    const editor = openWithMentions(
      pageOf(
        doc(p('see ', other('mention', { id: 'target', kind: 'page', label: 'Old title' })())),
      ),
      mentions,
    );
    const findMention = (): HTMLElement => {
      const element = editor.view.dom.querySelector<HTMLElement>('.nn-mention');
      if (element === null) throw new Error('No mention');
      return element;
    };
    expect(findMention().textContent).toBe('Old title');
    expect(findMention().getAttribute('role')).toBe('link');
    mentions.update({
      ...mentions.surface,
      pages: [pg('target', 'Renamed title')],
    });
    expect(findMention().textContent).toBe('Renamed title');
    findMention().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(openPage).toHaveBeenLastCalledWith('target');
    findMention().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    expect(openPage).toHaveBeenCalledTimes(2);

    mentions.update({ ...mentions.surface, pages: [] });
    expect(findMention().textContent).toBe('Old title');
    expect(findMention().getAttribute('role')).toBe('link');
    await settle();
    expect(findMention().textContent).toBe('No access or deleted page');
    expect(findMention().getAttribute('role')).toBeNull();
    expect(findMention().hasAttribute('tabindex')).toBe(false);
    expect(findMention().outerHTML).not.toContain('Old title');
    findMention().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(openPage).toHaveBeenCalledTimes(2);
    mentions.update({ ...mentions.surface, pagesStatus: 'loading' });
    expect(findMention().textContent).toBe('No access or deleted page');
    mentions.update({ ...mentions.surface, pagesStatus: 'error' });
    expect(findMention().textContent).toBe('No access or deleted page');
  });

  it('shows a page confirmed by search by its label while the tree is stale', () => {
    const mentions = stateOf([], 'ready');
    mentions.rememberAccessiblePage(pg('fresh', 'Fresh page'));
    const editor = openWithMentions(
      pageOf(
        doc(p('see ', other('mention', { id: 'fresh', kind: 'page', label: 'Fresh page' })())),
      ),
      mentions,
    );
    const mention = editor.view.dom.querySelector<HTMLElement>('.nn-mention');
    if (mention === null) throw new Error('No mention');
    expect(mention.textContent).toBe('Fresh page');
    expect(mention.getAttribute('role')).toBe('link');
    mentions.update({ ...mentions.surface, pages: [pg('fresh', 'Renamed fresh')] });
    expect(mention.textContent).toBe('Renamed fresh');
  });

  it('keeps a page missing from a stale tree openable until access is known', async () => {
    const mentions = stateOf(
      [],
      'ready',
      () => undefined,
      async () => 'accessible',
    );
    const editor = openWithMentions(
      pageOf(
        doc(p('see ', other('mention', { id: 'fresh', kind: 'page', label: 'Fresh page' })())),
      ),
      mentions,
    );
    const mention = editor.view.dom.querySelector<HTMLElement>('.nn-mention');
    if (mention === null) throw new Error('No mention');
    expect(mention.textContent).toBe('Fresh page');
    expect(mention.getAttribute('role')).toBe('link');
    await settle();
    expect(mention.textContent).toBe('Fresh page');
    expect(mention.getAttribute('role')).toBe('link');
  });

  it('shows and opens in a read-only page without offering the trigger', () => {
    const openPage = vi.fn();
    const mentions = stateOf([pg('target', 'Target title')], 'ready', openPage);
    const editor = openWithMentions(
      pageOf(doc(p('see ', other('mention', { id: 'target', kind: 'page', label: 'Stored' })()))),
      mentions,
      false,
    );
    const mention = editor.view.dom.querySelector<HTMLElement>('.nn-mention');
    if (mention === null) throw new Error('No mention');
    expect(mention.textContent).toBe('Target title');
    expect(readMentionTrigger(editor).active).toBe(false);
    mention.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(openPage).toHaveBeenCalledWith('target');
  });
});
