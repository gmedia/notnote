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
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/inbox/unread-count')) {
      return Promise.resolve(new Response(JSON.stringify({ count: 0 }), { status: 200 }));
    }
    if (url.includes('/favorites')) {
      return Promise.resolve(new Response(JSON.stringify({ pageIds: [] }), { status: 200 }));
    }
    return Promise.resolve(new Response('{}', { status: 200 }));
  }) as typeof fetch;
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

async function mountApp(): Promise<HTMLDivElement> {
  const api: WorkspacePageApi = {
    listWorkspaces: () => Promise.resolve([ws('ws-1')]),
    createWorkspace: unused,
    listPages: () => Promise.resolve([pg('p1', 'Page')]),
    createPage: unused,
    renamePage: unused,
    movePage: unused,
  };
  const store = createShellStore({ subject: 'alice', createApi: () => api });
  await store.loadWorkspaces();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(h(App, { store }));
  });
  return container;
}

function dropEvent(files: readonly File[]): Event {
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: { types: ['Files'], files },
  });
  return event;
}

async function flush(turns = 3): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe('Markdown import drops', () => {
  it('cancels a non-markdown drop and shows its refusal', async () => {
    const host = await mountApp();
    const scroll = host.querySelector('.nn-scroll');
    if (scroll === null) throw new Error('Missing main area');
    const event = dropEvent([new File(['notes'], 'notes.txt', { type: 'text/plain' })]);
    await act(async () => {
      scroll.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(host.querySelector('[data-testid="markdown-import-panel"]')).not.toBeNull();
    await flush();
    const result = host.querySelector('[data-testid="markdown-import-result"]');
    expect(result?.textContent).toContain('not a Markdown (.md) file');
  });

  it('keeps an editor file drop for the editor handler', async () => {
    const host = await mountApp();
    const scroll = host.querySelector('.nn-scroll');
    if (scroll === null) throw new Error('Missing main area');
    const editor = document.createElement('div');
    editor.className = 'ProseMirror';
    editor.setAttribute('contenteditable', 'true');
    let bubbled = 0;
    editor.addEventListener('drop', (event) => {
      bubbled += 1;
      event.preventDefault();
    });
    scroll.append(editor);
    const event = dropEvent([new File(['image'], 'photo.png', { type: 'image/png' })]);
    await act(async () => {
      editor.dispatchEvent(event);
    });
    expect(bubbled).toBe(1);
    expect(event.defaultPrevented).toBe(true);
    expect(host.querySelector('[data-testid="markdown-import-panel"]')).toBeNull();
  });
});
