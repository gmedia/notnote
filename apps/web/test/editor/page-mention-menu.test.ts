// @vitest-environment jsdom
import { act, createElement, useRef } from 'react';
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageMentionMenu } from '../../src/components/editor/page-mention-menu.js';
import { useEditorChanges } from '../../src/components/editor/use-editor.js';
import { createPageEditor } from '../../src/editor/page-editor.js';
import { MENTION_TITLE_NOTE, MentionState } from '../../src/page-mentions.js';
import type { MentionPageAvailability, MentionSurface } from '../../src/page-mentions.js';
import type { PageDto } from '../../src/types.js';
import { doc, p } from './documents.js';
import { closePages, pageOf } from './yjs-pages.js';

let root: Root;
let host: HTMLElement;
const cleanups: (() => void)[] = [];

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
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const pg = (id: string, title: string): PageDto => ({
  id,
  title,
  parentId: null,
  kind: 'page',
});

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

function MentionHost(props: {
  readonly editor: Editor;
  readonly mentions: MentionState;
}): ReactElement {
  const area = useRef<HTMLDivElement>(null);
  useEditorChanges(props.editor);
  return createElement(
    'div',
    { ref: area },
    createElement(PageMentionMenu, { editor: props.editor, mentions: props.mentions }),
  );
}

function open(
  createChildPage: (input: { title: string; parentId: string }) => Promise<PageDto | null>,
  overrides: Partial<MentionSurface> = {},
) {
  const mentions = new MentionState({
    workspaceId: 'w',
    subject: 'alice',
    pageId: 'host',
    pages: [pg('target', 'Target title')],
    pagesStatus: 'ready',
    recentPageIds: ['target'],
    openPage: () => undefined,
    createChildPage,
    ...overrides,
  });
  const element = document.createElement('div');
  document.body.append(element);
  const editor = createPageEditor({ element, doc: pageOf(doc(p())), editable: true, mentions });
  cleanups.push(() => {
    editor.destroy();
    element.remove();
  });
  act(() => root.render(createElement(MentionHost, { editor, mentions })));
  act(() => editor.view.focus());
  return { editor, mentions, element };
}

const press = (target: Element, key: string): void =>
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });

describe('the page mention menu', () => {
  it('opens for @ and [[, shows recent pages, and inserts the chosen page with Enter', () => {
    const { editor } = open(() => Promise.resolve(null));
    act(() => editor.commands.insertContent('@'));
    const menu = host.querySelector('[data-testid="mention-menu"]');
    expect(menu).not.toBeNull();
    expect(menu?.textContent).toContain('Recent pages');
    expect(menu?.textContent).toContain('Target title');
    expect(menu?.textContent).toContain(MENTION_TITLE_NOTE);
    press(editor.view.dom, 'Enter');
    expect(host.querySelector('[data-testid="mention-menu"]')).toBeNull();
    expect(editor.state.doc.child(0).child(0).type.name).toBe('mention');

    act(() => editor.commands.insertContent('[[Target'));
    expect(host.querySelector('[data-testid="mention-menu"]')).not.toBeNull();
    expect(
      host.querySelector('[data-testid="mention-menu"] [data-page-id="target"]'),
    ).not.toBeNull();
    press(editor.view.dom, 'Escape');
    expect(host.querySelector('[data-testid="mention-menu"]')).toBeNull();
  });

  it('creates a child page from the create row and links it without opening it', async () => {
    const created = vi.fn(async (input: { title: string; parentId: string }) =>
      pg('new-page', input.title),
    );
    const { editor } = open(created);
    act(() => editor.commands.insertContent('@New child'));
    const create = host.querySelector('[data-action="create-page"]');
    expect(create?.textContent).toContain('Create page "New child"');
    await act(async () => {
      create?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(created).toHaveBeenCalledWith({ title: 'New child', parentId: 'host' });
    const mention = editor.state.doc.child(0).children.find((node) => node.type.name === 'mention');
    expect(mention?.attrs).toMatchObject({ id: 'new-page', kind: 'page', label: 'New child' });
  });

  it('offers nothing in a read-only page', () => {
    const { editor } = open(() => Promise.resolve(null));
    act(() => editor.commands.insertContent('@'));
    expect(host.querySelector('[data-testid="mention-menu"]')).not.toBeNull();
    act(() => editor.setEditable(false));
    expect(host.querySelector('[data-testid="mention-menu"]')).toBeNull();
  });

  it('does not show search results from another workspace for the same query', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      const pages = url.includes('/v1/workspaces/w/')
        ? [pg('old-page', 'Old secret')]
        : [pg('new-page', 'New Old page')];
      return new Response(JSON.stringify({ pages }), { status: 200 });
    });
    const { editor, mentions } = open(() => Promise.resolve(null));
    act(() => editor.commands.insertContent('@Old'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(host.querySelector('[data-page-id="old-page"]')).not.toBeNull();
    act(() => {
      mentions.update({ ...mentions.surface, workspaceId: 'w2' });
    });
    expect(host.querySelector('[data-page-id="old-page"]')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(host.querySelector('[data-page-id="old-page"]')).toBeNull();
    expect(host.querySelector('[data-page-id="new-page"]')).not.toBeNull();
    expect(fetchMock).toHaveBeenCalled();
  });

  it('does not show search results from another database for the same query', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      const pages = calls === 1 ? [pg('old-page', 'Old secret')] : [pg('new-page', 'New Old page')];
      return new Response(JSON.stringify({ pages }), { status: 200 });
    });
    const { editor, mentions } = open(() => Promise.resolve(null), { databaseId: 'db-one' });
    act(() => editor.commands.insertContent('@Old'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(host.querySelector('[data-page-id="old-page"]')).not.toBeNull();
    act(() => {
      mentions.update({ ...mentions.surface, databaseId: 'db-two' });
    });
    expect(host.querySelector('[data-page-id="old-page"]')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(host.querySelector('[data-page-id="old-page"]')).toBeNull();
    expect(host.querySelector('[data-page-id="new-page"]')).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('drops stale search results after the tree changes', async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(JSON.stringify({ pages: [pg('remote-page', 'Remote Old')] }), {
        status: 200,
      });
    });
    const { editor, mentions } = open(() => Promise.resolve(null));
    act(() => editor.commands.insertContent('@Old'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(host.querySelector('[data-page-id="remote-page"]')).not.toBeNull();
    act(() => {
      mentions.update({
        ...mentions.surface,
        pages: [pg('target', 'Target title'), pg('other', 'Other')],
      });
    });
    expect(host.querySelector('[data-page-id="remote-page"]')).toBeNull();
  });

  it('drops a delayed search answer after an existing mention is denied', async () => {
    vi.useFakeTimers();
    const search = deferred<Response>();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(() => search.promise);
    const access = deferred<MentionPageAvailability>();
    const { editor, mentions } = open(() => Promise.resolve(null), {
      verifyPageAccess: () => access.promise,
    });
    act(() => {
      mentions.display({ id: 'secret', kind: 'page', label: 'Stored title' });
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => editor.commands.insertContent('@Secret'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      access.resolve('unavailable');
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      search.resolve(
        new Response(JSON.stringify({ pages: [pg('secret', 'Secret title')] }), { status: 200 }),
      );
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(host.querySelector('[data-page-id="secret"]')).toBeNull();
    expect(host.textContent).not.toContain('Secret title');
  });

  it('does not insert a created page after the tree changed while creating', async () => {
    const pending = deferred<PageDto | null>();
    const created = vi.fn(() => pending.promise);
    const { editor, mentions } = open(created);
    act(() => editor.commands.insertContent('@New child'));
    act(() => {
      host
        .querySelector('[data-action="create-page"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(created).toHaveBeenCalledTimes(1);
    act(() => {
      mentions.update({
        ...mentions.surface,
        pages: [pg('target', 'Target title'), pg('other', 'Other')],
      });
    });
    await act(async () => {
      pending.resolve(pg('new-page', 'New child'));
      await Promise.resolve();
    });
    const hasMention = editor.state.doc
      .child(0)
      .children.some((node) => node.type.name === 'mention');
    expect(hasMention).toBe(false);
    expect(host.querySelector('[data-testid="mention-menu"]')).toBeNull();
  });

  it('does not insert a created page after Escape closed the menu', async () => {
    const pending = deferred<PageDto | null>();
    const created = vi.fn(() => pending.promise);
    const { editor } = open(created);
    act(() => editor.commands.insertContent('@New child'));
    const create = host.querySelector<HTMLButtonElement>('[data-action="create-page"]');
    expect(create?.disabled).toBe(false);
    act(() => {
      create?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(created).toHaveBeenCalledTimes(1);
    expect(create?.disabled).toBe(true);
    press(editor.view.dom, 'Escape');
    expect(host.querySelector('[data-testid="mention-menu"]')).toBeNull();
    await act(async () => {
      pending.resolve(pg('new-page', 'New child'));
      await Promise.resolve();
    });
    const hasMention = editor.state.doc
      .child(0)
      .children.some((node) => node.type.name === 'mention');
    expect(hasMention).toBe(false);
  });

  it('keeps a creation pending across a query change and drops the old answer', async () => {
    const pending = deferred<PageDto | null>();
    const created = vi.fn(() => pending.promise);
    const { editor } = open(created);
    act(() => editor.commands.insertContent('@First'));
    const createButton = (): HTMLButtonElement | null =>
      host.querySelector<HTMLButtonElement>('[data-action="create-page"]');
    act(() => {
      createButton()?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(created).toHaveBeenCalledTimes(1);
    act(() => editor.commands.insertContent(' more'));
    expect(createButton()?.textContent).toContain('Creating');
    expect(createButton()?.disabled).toBe(true);
    act(() => {
      createButton()?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(created).toHaveBeenCalledTimes(1);
    await act(async () => {
      pending.resolve(pg('new-page', 'First'));
      await Promise.resolve();
    });
    const hasMention = editor.state.doc
      .child(0)
      .children.some((node) => node.type.name === 'mention');
    expect(hasMention).toBe(false);
    expect(createButton()?.disabled).toBe(false);
  });

  it('drops a creation answer after the workspace changed', async () => {
    const pending = deferred<PageDto | null>();
    const created = vi.fn(() => pending.promise);
    const { editor, mentions } = open(created);
    act(() => editor.commands.insertContent('@Child'));
    act(() => {
      host
        .querySelector('[data-action="create-page"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(created).toHaveBeenCalledTimes(1);
    act(() => {
      mentions.update({ ...mentions.surface, workspaceId: 'w2' });
    });
    await act(async () => {
      pending.resolve(pg('new-page', 'Child'));
      await Promise.resolve();
    });
    const hasMention = editor.state.doc
      .child(0)
      .children.some((node) => node.type.name === 'mention');
    expect(hasMention).toBe(false);
  });
});
