// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/app.js';
import type { WorkspacePageApi } from '../src/api.js';
import { createShellStore } from '../src/shell-store.js';
import type { PageDto, WorkspaceDto } from '../src/types.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ws = (id: string): WorkspaceDto => ({ id, name: id, slug: id, createdAt: '2026-01-01' });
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

const unused = () => Promise.reject(new Error('Not used'));

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let originalFetch: typeof fetch;
let originalMatchMedia: typeof window.matchMedia;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalMatchMedia = window.matchMedia;
  window.matchMedia = (() => ({
    matches: false,
    media: '',
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void {
    this.removeAttribute('open');
  };
});

afterEach(async () => {
  if (root !== undefined) {
    await act(async () => {
      root?.unmount();
    });
  }
  container?.remove();
  root = undefined;
  container = undefined;
  globalThis.fetch = originalFetch;
  window.matchMedia = originalMatchMedia;
});

function stubFetch(): void {
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/search?')) {
      return Promise.resolve(
        new Response(JSON.stringify({ pages: [pg('p-hidden', 'Hidden')] }), { status: 200 }),
      );
    }
    if (url.includes('/inbox/unread-count')) {
      return Promise.resolve(new Response(JSON.stringify({ count: 0 }), { status: 200 }));
    }
    if (url.includes('/updates')) {
      return Promise.resolve(
        new Response(JSON.stringify({ updates: [], nextAfterSeq: '0' }), { status: 200 }),
      );
    }
    if (url.includes('/threads')) {
      return Promise.resolve(
        new Response(JSON.stringify({ threads: [], nextCursor: null }), { status: 200 }),
      );
    }
    if (url.includes('/pages') && !url.includes('/pages/')) {
      return Promise.resolve(new Response(JSON.stringify([]), { status: 200 }));
    }
    return Promise.resolve(new Response('{}', { status: 200 }));
  }) as typeof fetch;
}

async function mountApp(store: ReturnType<typeof createShellStore>): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(h(App, { store }));
  });
  return container;
}

async function openSearchResult(host: HTMLElement, pageId: string): Promise<void> {
  const searchButton = host.querySelector<HTMLButtonElement>('button[aria-label="Search"]');
  if (searchButton === null) throw new Error('Missing search button');
  await act(async () => {
    searchButton.click();
  });
  const input = host.querySelector<HTMLInputElement>('[data-testid="page-search-input"]');
  if (input === null) throw new Error('Missing search input');
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (valueSetter === undefined) throw new Error('Missing value setter');
  await act(async () => {
    valueSetter.call(input, 'hid');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const form = host.querySelector<HTMLFormElement>('form[aria-label="Page search form"]');
  if (form === null) throw new Error('Missing search form');
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  const result = host.querySelector<HTMLButtonElement>(`button[data-page-id="${pageId}"]`);
  if (result === null) throw new Error('Missing search result');
  await act(async () => {
    result.click();
  });
}

describe('opening a page after a late refresh', () => {
  it('ignores the answer after another page was opened', async () => {
    stubFetch();
    const refresh = deferred<readonly PageDto[]>();
    let lists = 0;
    const api: WorkspacePageApi = {
      listWorkspaces: () => Promise.resolve([ws('ws-1')]),
      createWorkspace: unused,
      listPages: () => {
        lists += 1;
        return lists === 1 ? Promise.resolve([pg('p-b', 'B'), pg('p-c', 'C')]) : refresh.promise;
      },
      createPage: unused,
      renamePage: unused,
      movePage: unused,
    };
    const store = createShellStore({ subject: 'alice', createApi: () => api });
    await store.loadWorkspaces();
    const host = await mountApp(store);

    await openSearchResult(host, 'p-hidden');
    expect(lists).toBe(2);

    const pageC = host.querySelector<HTMLElement>('[role="treeitem"][data-page-id="p-c"]');
    if (pageC === null) throw new Error('Missing page C');
    await act(async () => {
      pageC.click();
      await Promise.resolve();
    });
    expect(store.getState().selectedId).toBe('p-c');

    await act(async () => {
      refresh.resolve([pg('p-b', 'B'), pg('p-c', 'C'), pg('p-hidden', 'Hidden')]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(store.getState().selectedId).toBe('p-c');
  });

  it('ignores the answer after the workspace changed', async () => {
    stubFetch();
    const refresh = deferred<readonly PageDto[]>();
    let lists = 0;
    const api: WorkspacePageApi = {
      listWorkspaces: () => Promise.resolve([ws('ws-1'), ws('ws-2')]),
      createWorkspace: unused,
      listPages: (workspaceId) => {
        if (workspaceId === 'ws-2') return Promise.resolve([pg('p-hidden', 'Hidden')]);
        lists += 1;
        return lists === 1 ? Promise.resolve([pg('p-b', 'B')]) : refresh.promise;
      },
      createPage: unused,
      renamePage: unused,
      movePage: unused,
    };
    const store = createShellStore({ subject: 'alice', createApi: () => api });
    await store.loadWorkspaces();
    const host = await mountApp(store);

    await openSearchResult(host, 'p-hidden');
    expect(lists).toBe(2);

    await act(async () => {
      await store.selectWorkspace('ws-2');
    });
    await act(async () => {
      refresh.resolve([pg('p-b', 'B'), pg('p-hidden', 'Hidden')]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(store.getState().selectedWorkspaceId).toBe('ws-2');
    expect(store.getState().selectedId).toBeNull();
  });

  it('ignores the answer after the user changed', async () => {
    stubFetch();
    const refresh = deferred<readonly PageDto[]>();
    let lists = 0;
    const apiFor = (): WorkspacePageApi => ({
      listWorkspaces: () => Promise.resolve([ws('ws-1')]),
      createWorkspace: unused,
      listPages: () => {
        lists += 1;
        return lists === 1
          ? Promise.resolve([pg('p-b', 'B')])
          : lists === 2
            ? refresh.promise
            : Promise.resolve([pg('p-b', 'B'), pg('p-hidden', 'Hidden')]);
      },
      createPage: unused,
      renamePage: unused,
      movePage: unused,
    });
    const store = createShellStore({ subject: 'alice', createApi: apiFor });
    await store.loadWorkspaces();
    const host = await mountApp(store);

    await openSearchResult(host, 'p-hidden');
    expect(lists).toBe(2);

    await act(async () => {
      await store.changeSubject('bob');
    });
    await act(async () => {
      refresh.resolve([pg('p-b', 'B'), pg('p-hidden', 'Hidden')]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(store.getState().subject).toBe('bob');
    expect(store.getState().selectedId).toBeNull();
  });
});
