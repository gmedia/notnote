// @vitest-environment jsdom
import { act, createElement, useRef } from 'react';
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { Editor, JSONContent } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorTools } from '../../src/components/editor/editor-tools.js';
import { useEditorChanges } from '../../src/components/editor/use-editor.js';
import { childPageDisplay } from '../../src/editor/child-page.js';
import { createPageEditor, createPageReader } from '../../src/editor/page-editor.js';
import { MentionState, NO_ACCESS_TEXT } from '../../src/page-mentions.js';
import type { MentionPageAvailability, MentionSurface } from '../../src/page-mentions.js';
import type { PageDto } from '../../src/types.js';
import { doc, other, outline, p } from './documents.js';
import { closePages, pageOf } from './yjs-pages.js';

const cleanups: (() => void)[] = [];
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
  for (const cleanup of cleanups.splice(0)) cleanup();
  closePages();
});

const pg = (id: string, title: string, icon: string | null = null): PageDto => ({
  id,
  title,
  parentId: 'host',
  kind: 'page',
  icon,
});
const surface = (overrides: Partial<MentionSurface> = {}): MentionSurface => ({
  workspaceId: 'w',
  subject: 'alice',
  pageId: 'host',
  pages: [pg('child', 'Current')],
  pagesStatus: 'ready',
  recentPageIds: [],
  openPage: () => undefined,
  createChildPage: () => Promise.resolve(null),
  ...overrides,
});
const block = (pageId: string | null, title: string): JSONContent =>
  other('childPage', { pageId, title })();

function open(pages: MentionState, ...content: readonly JSONContent[]): Editor {
  const element = document.createElement('div');
  document.body.append(element);
  const page = pageOf(doc(...content));
  const editor = createPageEditor({ element, doc: page, editable: true, mentions: pages });
  cleanups.push(() => {
    editor.destroy();
    element.remove();
  });
  return editor;
}
const buttonIn = (root: ParentNode) =>
  root.querySelector<HTMLButtonElement>('.nn-child-page > button');

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

describe('what the block of a page shows', () => {
  it('is the current title and icon, not the stored title', () => {
    const pages = new MentionState(surface({ pages: [pg('child', 'Current', '🚀')] }));
    expect(childPageDisplay({ pageId: 'child', title: 'Old' }, pages)).toEqual({
      title: 'Current',
      icon: '🚀',
      opens: 'child',
    });
  });

  it('is the stored title of a page that an import did not create', () => {
    const pages = new MentionState(surface());
    expect(childPageDisplay({ pageId: null, title: 'Imported' }, pages)).toEqual({
      title: 'Imported',
      icon: null,
      opens: null,
    });
  });

  it.each([
    ['unavailable', NO_ACCESS_TEXT, null],
    ['accessible', 'Stored', 'secret'],
    ['unknown', 'Stored', 'secret'],
  ] as const)(
    'never names a page before the server answered, then follows: %s',
    async (answer, title, opens) => {
      const access = deferred<MentionPageAvailability>();
      const pages = new MentionState(surface({ verifyPageAccess: () => access.promise }));
      const editor = open(pages, block('secret', 'Stored'), p('x'));
      expect(editor.view.dom.textContent).not.toContain('Stored');
      access.resolve(answer);
      await vi.waitFor(() => expect(editor.view.dom.textContent).toBe(`${title}x`));
      expect(childPageDisplay({ pageId: 'secret', title: 'Stored' }, pages).opens).toBe(opens);
      expect(buttonIn(editor.view.dom) === null).toBe(opens === null);
    },
  );
});

describe('the block of a page', () => {
  it('opens the page with a click and with Enter, and follows a new title', () => {
    const openPage = vi.fn();
    const pages = new MentionState(surface({ openPage }));
    const editor = open(pages, block('child', 'Old'), p('x'));
    const button = buttonIn(editor.view.dom);
    expect(button?.getAttribute('aria-label')).toBe('Open page Current');
    button?.click();
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, 0)));
    const enter = { key: 'Enter', bubbles: true, cancelable: true };
    editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', enter));
    expect(openPage.mock.calls).toEqual([['child'], ['child']]);
    expect(editor.state.doc.childCount).toBe(2);
    pages.update(surface({ openPage, pages: [pg('child', 'Renamed')] }));
    expect(buttonIn(editor.view.dom)?.textContent).toBe('Renamed');
    expect(editor.state.doc.child(0).attrs['title']).toBe('Old');
  });

  it('names the page for a reader, with and without the page list', () => {
    const openPage = vi.fn();
    const fragment = pageOf(doc(block('child', 'Stored'))).getXmlFragment('content');
    const element = document.createElement('div');
    const pages = new MentionState(surface({ openPage }));
    const reader = createPageReader(element, fragment, null, pages);
    expect(element.textContent).toBe('Current');
    buttonIn(element)?.click();
    expect(openPage).toHaveBeenCalledWith('child');
    reader.destroy();
    const plain = document.createElement('div');
    const unnamed = createPageReader(plain, fragment);
    expect(plain.textContent).toBe('Stored');
    unnamed.destroy();
  });
});

describe('creating a page in the slash menu', () => {
  function Page(props: { readonly editor: Editor; readonly mentions: MentionState }): ReactElement {
    const area = useRef<HTMLDivElement>(null);
    useEditorChanges(props.editor);
    return createElement('div', { ref: area }, createElement(EditorTools, { ...props, area }));
  }
  const show = (createChildPage: MentionSurface['createChildPage']): Editor => {
    const mentions = new MentionState(surface({ createChildPage }));
    const editor = open(mentions, p('above'), p());
    act(() => root.render(createElement(Page, { editor, mentions })));
    act(() => void editor.commands.setTextSelection(8));
    act(() => void editor.commands.insertContent('/page'));
    const enter = { key: 'Enter', bubbles: true, cancelable: true };
    act(() => void editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', enter)));
    return editor;
  };
  const status = () => host.querySelector('[data-testid="child-page-status"]');

  it('puts the block where the menu was, also when the user writes on meanwhile', async () => {
    const created = deferred<PageDto | null>();
    const create = vi.fn(() => created.promise);
    const editor = show(create);
    expect(create).toHaveBeenCalledWith({ title: 'Untitled', parentId: 'host' });
    expect(outline(editor.state.doc)).toEqual(['paragraph above', 'paragraph']);
    expect(status()?.getAttribute('data-state')).toBe('creating');
    act(() => void editor.commands.insertContentAt(0, { type: 'paragraph' }));
    act(() => void editor.commands.setTextSelection(5));
    await act(async () => created.resolve(pg('new', 'Untitled')));
    expect(outline(editor.state.doc)).toEqual([
      'paragraph',
      'paragraph above',
      'childPage',
      'paragraph',
    ]);
    // The cursor stays in the line that the user went to.
    expect(editor.state.selection.from).toBe(5);
    expect(editor.state.doc.child(2).attrs).toEqual({ pageId: 'new', title: 'Untitled' });
    expect(status()).toBeNull();
  });

  it('inserts nothing when the page was not created, and can try again', async () => {
    const answers = [null, pg('new', 'Untitled')];
    const editor = show(() => Promise.resolve(answers.shift() ?? null));
    await act(async () => undefined);
    expect(status()?.querySelector('[role="alert"]')?.textContent).toContain('was not created');
    expect(outline(editor.state.doc)).toEqual(['paragraph above', 'paragraph']);
    const again = [...(status()?.querySelectorAll('button') ?? [])].find(
      ({ textContent }) => textContent === 'Try again',
    );
    await act(async () => again?.click());
    expect(outline(editor.state.doc)).toContain('childPage');
    expect(status()).toBeNull();
  });
});
