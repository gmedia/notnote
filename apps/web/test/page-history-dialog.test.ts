// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Editor, JSONContent } from '@tiptap/core';
import type * as Y from 'yjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../src/api.js';
import { PageHistoryDialog } from '../src/components/page-history-dialog.js';
import { PageMenu } from '../src/components/page-menu.js';
import { rememberEditorScope } from '../src/editor-scope.js';
import { documentFromSnapshot, rememberEditorDoc, snapshotOfDoc } from '../src/page-history.js';
import type {
  PageVersionItem,
  PageVersionSnapshot,
  PageVersionsClient,
} from '../src/page-versions-client.js';
import { doc, hr, li, p, ul } from './editor/documents.js';
import { closePages, openPage, pageOf } from './editor/yjs-pages.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const USER = '0190a5c2-1111-7222-8333-944445555666';
const version = (number: number, createdBy: string | null = null): PageVersionItem => ({
  id: `id-${number}`,
  version: String(number),
  createdAt: '2026-03-04T05:06:00.000Z',
  createdBy,
  byteSize: 2_048,
});
const withText = (number: number, json: JSONContent): PageVersionSnapshot => ({
  ...version(number),
  snapshot: snapshotOfDoc(pageOf(json)),
});
const ready = (...versions: readonly PageVersionItem[]) => ({ versions, hasMore: false });

const client = {
  list: vi.fn<PageVersionsClient['list']>(),
  get: vi.fn<PageVersionsClient['get']>(),
  create: vi.fn<PageVersionsClient['create']>(),
};
const createClient = vi.fn(() => client);

let root: Root;
let container: HTMLDivElement;
let page: Y.Doc;
let editor: Editor;

function openLive(json: JSONContent, editable = true): void {
  page = pageOf(json);
  editor = openPage(page, editable);
  rememberEditorDoc(editor, page);
}

beforeEach(() => {
  for (const method of Object.values(client)) method.mockReset();
  createClient.mockClear();
  client.list.mockResolvedValue(ready(version(2, USER), version(1)));
  client.create.mockResolvedValue({ version: version(3), created: true });
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void {
    this.removeAttribute('open');
  };
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  openLive(doc(p('current text'), p('same')));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  closePages();
});

const show = (pageId = 'p1', isOpen = true, shown: Editor | null = editor) =>
  act(async () =>
    root.render(
      h(PageHistoryDialog, {
        isOpen,
        onClose: () => {},
        workspaceId: 'ws',
        pageId,
        subject: 'alice',
        editor: shown,
        createClient,
      }),
    ),
  );

const byTestId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const textOf = (id: string) => byTestId(id)?.textContent;
const allText = (id: string) =>
  [...container.querySelectorAll(`[data-testid="${id}"]`)].map((element) => element.textContent);
function button(name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find(
    (element) => (element.getAttribute('aria-label') ?? element.textContent) === name,
  );
  if (found === undefined) throw new Error(`Missing button ${name}`);
  return found;
}
const click = (name: string) => act(async () => button(name).click());

describe('the list of versions', () => {
  it('asks for nothing while it is closed', async () => {
    await show('p1', false);
    expect(createClient).not.toHaveBeenCalled();
    expect(byTestId('version-list')).toBeNull();
  });

  it('shows that it loads, and then each version', async () => {
    let answer = (_list: Awaited<ReturnType<PageVersionsClient['list']>>) => {};
    client.list.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await show();
    expect(createClient).toHaveBeenCalledWith({
      workspaceId: 'ws',
      pageId: 'p1',
      subject: 'alice',
    });
    expect(byTestId('page-history-status')?.dataset['state']).toBe('loading');
    expect(textOf('page-history-status')).toBe('Loading versions…');
    expect(byTestId('page-history-empty')).toBeNull();

    await act(async () => answer({ versions: [version(2, USER), version(1)], hasMore: true }));
    expect(byTestId('page-history-status')?.dataset['state']).toBe('ready');
    expect(allText('version-number')).toEqual(['Version 2', 'Version 1']);
    const [first, second] = container.querySelectorAll<HTMLElement>('[data-testid="version-row"]');
    expect(first?.dataset['versionId']).toBe('id-2');
    expect(first?.querySelector('time')?.dateTime).toBe('2026-03-04T05:06:00.000Z');
    expect(first?.textContent).toContain('2 KB');
    expect(first?.textContent).toContain('by user 0190a5c2');
    expect(second?.querySelector('[data-testid="version-author"]')).toBeNull();
    expect(textOf('page-history-more')).toBe('Only the newest 2 versions are shown.');
  });

  it('says that there are none', async () => {
    client.list.mockResolvedValue(ready());
    await show();
    expect(textOf('page-history-empty')).toBe('No versions yet');
  });

  it('shows a failed load and can repeat it', async () => {
    client.list.mockRejectedValueOnce(new ApiClientError('Down', 500, null));
    await show();
    expect(byTestId('page-history-status')?.dataset['state']).toBe('error');
    expect(textOf('page-history-error')).toBe('Down');
    await click('Retry');
    expect(byTestId('page-history-error')).toBeNull();
    expect(allText('version-number')).toEqual(['Version 2', 'Version 1']);
  });

  it('ignores the answers for the page that was open before', async () => {
    let answerList = (_list: Awaited<ReturnType<PageVersionsClient['list']>>) => {};
    client.list.mockReturnValueOnce(new Promise((resolve) => (answerList = resolve)));
    await show('p1');
    client.list.mockResolvedValue(ready(version(7)));
    await show('p2');
    await act(async () => answerList(ready(version(1))));
    expect(allText('version-number')).toEqual(['Version 7']);
  });
});

describe('saving a version', () => {
  it('stores the page on screen and loads the list again', async () => {
    await show();
    client.list.mockResolvedValue(ready(version(3), version(2), version(1)));
    await click('Save version now');
    expect(client.create.mock.calls).toEqual([[snapshotOfDoc(page)]]);
    expect(textOf('page-history-save-status')).toBe('Saved version 3');
    expect(allText('version-number')).toEqual(['Version 3', 'Version 2', 'Version 1']);
  });

  it('says when nothing has changed', async () => {
    client.create.mockResolvedValue({ version: version(2), created: false });
    await show();
    await click('Save version now');
    expect(textOf('page-history-save-status')).toBe('No changes since the latest version');
    expect(client.list).toHaveBeenCalledTimes(2);
  });

  it('sends one request at a time', async () => {
    client.create.mockReturnValue(new Promise(() => {}));
    await show();
    await click('Save version now');
    expect(button('Save version now').disabled).toBe(true);
    await click('Save version now');
    expect(client.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Down', new ApiClientError('Down', 500, null)],
    ['You can no longer edit this page.', new ApiClientError('x', 403, 'forbidden')],
    [
      'This page is too large to be saved as a version.',
      new ApiClientError('snapshot must be valid', 400, 'invalid_body'),
    ],
    ['No answer within 15 seconds', new Error('No answer within 15 seconds')],
  ])('shows the error "%s"', async (message, error) => {
    client.create.mockRejectedValue(error);
    await show();
    await click('Save version now');
    expect(textOf('page-history-action-error')).toBe(message);
    expect(textOf('page-history-save-status')).toBe('');
    expect(button('Save version now').disabled).toBe(false);
  });
});

describe('viewing changes', () => {
  it('compares the page on screen with the version', async () => {
    client.get.mockResolvedValue(withText(1, doc(p('older text'), ul(li(p('item'))), hr)));
    await show();
    await click('View changes in version 1');
    expect(client.get).toHaveBeenCalledWith('id-1');
    expect(byTestId('version-diff')?.querySelector('h3')?.textContent).toBe(
      'Changes from current to version 1',
    );
    expect(textOf('diff-summary')).toBe('1 changed, 2 added, 1 removed, 0 moved');
    const blocks = [...container.querySelectorAll<HTMLElement>('[data-testid="diff-block"]')];
    expect(blocks.map((block) => block.dataset['state']).sort()).toEqual([
      'added',
      'added',
      'changed',
      'removed',
    ]);
    const changed = blocks.find((block) => block.dataset['state'] === 'changed');
    expect(changed?.querySelector('ins')?.textContent).toBe('older');
    expect(changed?.querySelector('del')?.textContent).toBe('current');
    const texts = blocks.map((block) => block.textContent);
    expect(texts).toContain('Addeditem');
    expect(texts).toContain('AddedNo text (divider)');
    expect(texts).toContain('Removedsame');
    expect(editor.getText()).toContain('current text');

    expect(button('View changes in version 1').getAttribute('aria-expanded')).toBe('true');
    await click('View changes in version 1');
    expect(byTestId('version-diff')).toBeNull();
  });

  it('says when there are no differences', async () => {
    client.get.mockResolvedValue(withText(1, doc(p('current text'), p('same'))));
    await show();
    await click('View changes in version 1');
    expect(textOf('diff-same')).toBe('No differences');
    expect(byTestId('diff-summary')).toBeNull();
  });

  it('draws only the first changes of a long list', async () => {
    const lines = Array.from({ length: 120 }, (_, index) => p(`line ${index}`));
    client.get.mockResolvedValue(withText(1, doc(p('current text'), p('same'), ...lines)));
    await show();
    await click('View changes in version 1');
    expect(allText('diff-block')).toHaveLength(100);
    expect(textOf('diff-more')).toBe('Only the first 100 of 120 changes are shown.');
  });

  it('shows why a version cannot be compared, and can try again', async () => {
    client.get.mockRejectedValueOnce(new ApiClientError('Version not found', 404, null));
    client.get.mockResolvedValueOnce({ ...version(1), snapshot: '%%%' });
    await show();
    await click('View changes in version 1');
    expect(textOf('version-diff-error')).toBe('Version not found');
    await click('View changes in version 1');
    expect(textOf('version-diff-error')).toBe('This version cannot be read');
  });

  it('shows only the version that was chosen last', async () => {
    let answerFirst = (_snapshot: PageVersionSnapshot) => {};
    client.get.mockReturnValueOnce(new Promise((resolve) => (answerFirst = resolve)));
    client.get.mockResolvedValueOnce(withText(2, doc(p('second'))));
    await show();
    await click('View changes in version 1');
    await click('View changes in version 2');
    await act(async () => answerFirst(withText(1, doc(p('first')))));
    expect(byTestId('version-diff')?.querySelector('h3')?.textContent).toContain('version 2');
  });
});

describe('restoring a version', () => {
  const old = doc(p('older text'));

  it('asks first, then changes the page and stores the result as a version', async () => {
    client.get.mockResolvedValue(withText(1, old));
    await show();
    await click('View changes in version 1');
    await click('Restore version 1');
    expect(document.activeElement).toBe(button('Cancel'));
    await click('Cancel');
    expect(document.activeElement).toBe(button('Restore version 1'));
    expect(editor.getText()).toContain('current text');

    await click('Restore version 1');
    client.list.mockResolvedValue(ready(version(3), version(2), version(1)));
    await click('Confirm restore version 1');
    expect(editor.getText()).toBe('older text');
    // The comparison had loaded the version already.
    expect(client.get).toHaveBeenCalledTimes(1);
    expect(client.create.mock.calls).toEqual([[snapshotOfDoc(page)]]);
    expect(documentFromSnapshot(snapshotOfDoc(page))).toEqual(editor.getJSON());
    expect(textOf('page-history-restore-status')).toBe('Restored version 1');
    expect(allText('version-number')).toEqual(['Version 3', 'Version 2', 'Version 1']);
    expect(byTestId('version-diff')).toBeNull();
    expect(() => button('Confirm restore version 1')).toThrow();
  });

  it('loads a version that was not compared', async () => {
    client.get.mockResolvedValue(withText(1, old));
    client.create.mockResolvedValue({ version: version(1), created: false });
    await show();
    await click('Restore version 1');
    await click('Confirm restore version 1');
    expect(client.get).toHaveBeenCalledWith('id-1');
    expect(editor.getText()).toBe('older text');
    expect(textOf('page-history-restore-status')).toBe('Restored version 1');
  });

  it('leaves the page alone when the version cannot be loaded', async () => {
    client.get.mockRejectedValue(new ApiClientError('Version not found', 404, null));
    await show();
    await click('Restore version 1');
    await click('Confirm restore version 1');
    expect(textOf('page-history-action-error')).toBe('Version not found');
    expect(editor.getText()).toContain('current text');
    expect(client.create).not.toHaveBeenCalled();
  });

  it('says when the page was restored but not stored as a version', async () => {
    client.get.mockResolvedValue(withText(1, old));
    client.create.mockRejectedValue(new ApiClientError('Down', 500, null));
    await show();
    await click('Restore version 1');
    await click('Confirm restore version 1');
    expect(editor.getText()).toBe('older text');
    expect(textOf('page-history-restore-status')).toBe('Restored version 1');
    expect(textOf('page-history-action-error')).toBe(
      'The page was restored, but not saved as a new version. Down',
    );
  });

  it.each([
    ['another page', () => show('p2', true, null)],
    ['closing', () => show('p1', false)],
  ])('changes nothing when the version arrives after %s', async (_name, leave) => {
    let answer = (_snapshot: PageVersionSnapshot) => {};
    client.get.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await show();
    await click('Restore version 1');
    await click('Confirm restore version 1');
    await leave();
    await act(async () => answer(withText(1, old)));
    expect(editor.getText()).toContain('current text');
    expect(client.create).not.toHaveBeenCalled();
  });
});

describe('a page that cannot be edited', () => {
  it('can be compared, but not saved or restored', async () => {
    openLive(doc(p('read only')), false);
    client.get.mockResolvedValue(withText(1, doc(p('read before'))));
    await show();
    expect(byTestId('page-history-readonly')).not.toBeNull();
    expect(button('Save version now').disabled).toBe(true);
    expect(button('Restore version 1').disabled).toBe(true);
    await click('View changes in version 1');
    expect(textOf('diff-summary')).toContain('1 changed');
  });

  it('follows the editor when it becomes read-only, and a missing editor', async () => {
    await show();
    expect(byTestId('page-history-readonly')).toBeNull();
    await act(async () => editor.setEditable(false));
    expect(byTestId('page-history-readonly')).not.toBeNull();
    expect(button('Save version now').disabled).toBe(true);
    await show('p1', true, null);
    expect(button('Save version now').disabled).toBe(true);
    expect(button('View changes in version 1').disabled).toBe(true);
  });
});

describe('markup without a browser', () => {
  it('renders the dialog without a request', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const html = renderToStaticMarkup(
      h(PageHistoryDialog, {
        isOpen: true,
        onClose: () => {},
        workspaceId: 'ws',
        pageId: 'p1',
        subject: 'alice',
        editor: null,
      }),
    );
    for (const part of [
      '>Version history</h2>',
      'aria-label="Close version history"',
      '>Save version now</button>',
      'data-testid="page-history-status" data-state="loading"',
      'aria-label="Versions" data-testid="version-list"',
    ]) {
      expect(html).toContain(part);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('the page menu', () => {
  const showMenu = async (shown: Editor | null, onOpenHistory: () => void) => {
    if (shown !== null) rememberEditorScope(shown, 'scope');
    window.matchMedia ??= (() => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    const unused = () => {};
    await act(async () =>
      root.render(
        h(PageMenu, {
          editor: shown,
          scopeKey: 'scope',
          isFavorite: false,
          onToggleFavorite: unused,
          onRename: unused,
          onMove: unused,
          onAddDatabase: null,
          onOpenHistory,
          onTrash: unused,
          exports: { enabled: true, exportAs: unused },
        }),
      ),
    );
    await click('Page options');
  };

  it('opens the history of a page that can be edited', async () => {
    const onOpenHistory = vi.fn();
    await showMenu(editor, onOpenHistory);
    expect(container.querySelector('[data-icon="history"]')).not.toBeNull();
    await click('Version history');
    expect(onOpenHistory).toHaveBeenCalledTimes(1);
  });

  it('does not offer it before the page is loaded', async () => {
    await showMenu(null, () => {});
    expect(button('Version history').disabled).toBe(true);
  });
});
