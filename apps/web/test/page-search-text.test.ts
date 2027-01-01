// @vitest-environment jsdom
import type { Editor } from '@tiptap/core';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTOSAVE_IDLE_MS } from '../src/autosave.js';
import { PageContentEditor } from '../src/components/page-content-editor.js';
import { PageSearchPanel } from '../src/components/page-search-panel.js';
import { documentToPageUpdates } from '../src/import/yjs-content.js';
import { SEARCH_TEXT_IDLE_MS } from '../src/search-text-sync.js';
import { stubLayout } from './editor/layout-stub.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
stubLayout();

interface Put {
  readonly path: string;
  readonly user: string | null;
  readonly text: string;
}

const server = {
  content: new Map<string, string>(),
  puts: [] as Put[],
  saves: 0,
  putStatus: 204,
  search: [] as unknown[],
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

const fakeFetch: typeof fetch = (input, init) => {
  const url = new URL(String(input), 'http://localhost');
  const pageId = /\/pages\/([^/]+)\//.exec(url.pathname)?.[1] ?? '';
  if (url.pathname.endsWith('/search')) return Promise.resolve(json({ pages: server.search }));
  if (url.pathname.endsWith('/pages')) return Promise.resolve(json([]));
  if (url.pathname.endsWith('/search-text')) {
    const { text } = JSON.parse(String(init?.body)) as { text: string };
    const user = new Headers(init?.headers).get('authorization');
    server.puts.push({ path: url.pathname, user, text });
    const { putStatus } = server;
    return Promise.resolve(
      putStatus === 204 ? new Response(null, { status: 204 }) : json({}, putStatus),
    );
  }
  if (init?.method === 'POST') {
    server.saves += 1;
    return Promise.resolve(json({ seq: '2', createdAt: 'now' }, 201));
  }
  const text = server.content.get(pageId);
  if (url.searchParams.get('afterSeq') !== '0' || text === undefined) {
    return Promise.resolve(json({ updates: [], nextAfterSeq: '0' }));
  }
  const content = [{ type: 'paragraph', content: [{ type: 'text', text }] }];
  const updates = (documentToPageUpdates({ type: 'doc', content }) ?? []).map((update, index) => ({
    seq: String(index + 1),
    update,
    createdAt: 'now',
  }));
  return Promise.resolve(json({ updates, nextAfterSeq: String(updates.length) }));
};

let host: HTMLDivElement;
let root: Root;
let editor: Editor | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fakeFetch);
  Object.assign(server, { content: new Map(), puts: [], saves: 0, putStatus: 204, search: [] });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const open = async (pageId: string, subject = 'alice', workspaceId = 'ws') => {
  await act(async () => {
    root.render(
      h(PageContentEditor, {
        workspaceId,
        pageId,
        subject,
        collabUrl: '',
        onEditorChange: (next: Editor | null) => {
          editor = next;
        },
      }),
    );
  });
  await wait(0);
};
const type = (text: string) =>
  act(async () => void editor?.commands.insertContentAt(editor.state.doc.content.size - 1, text));
const status = () =>
  host.querySelector('[data-testid="content-status"]')?.getAttribute('data-state');

describe('the search text of the open page', () => {
  it('is sent after the page was opened, and not again when it is opened again', async () => {
    server.content.set('old', 'zebra quokka');
    await open('old');
    await wait(SEARCH_TEXT_IDLE_MS - 1);
    expect(server.puts).toEqual([]);
    await wait(1);
    const put = {
      path: '/v1/workspaces/ws/pages/old/search-text',
      user: 'Bearer stub:alice',
      text: 'zebra quokka',
    };
    expect(server.puts).toEqual([put]);
    await open('other');
    await open('old');
    await wait(SEARCH_TEXT_IDLE_MS);
    expect(server.puts.filter(({ path }) => path === put.path)).toEqual([put]);
    expect(server.saves).toBe(0);
  });

  it('follows the saved text, and a failure neither stops the saves nor is shown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    server.content.set('typed', 'zebra');
    await open('typed');
    await wait(SEARCH_TEXT_IDLE_MS);
    server.putStatus = 500;
    await type(' one');
    await wait(AUTOSAVE_IDLE_MS + SEARCH_TEXT_IDLE_MS - 1);
    expect(server.saves).toBe(1);
    expect(server.puts).toHaveLength(1);
    await wait(1);
    expect(server.puts.map(({ text }) => text)).toEqual(['zebra', 'zebra one']);
    expect(status()).toBe('saved');
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await wait(60_000);
    expect(server.puts).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);

    server.putStatus = 204;
    await type(' two');
    await wait(AUTOSAVE_IDLE_MS + SEARCH_TEXT_IDLE_MS);
    expect(server.saves).toBe(2);
    expect(server.puts.at(-1)?.text).toBe('zebra one two');
  });

  it('is not sent after a switch of the page, the user or the workspace', async () => {
    for (const id of ['a', 'b']) server.content.set(id, `text of ${id}`);
    const switches = [
      ['b', 'alice', 'ws'],
      ['a', 'bob', 'ws'],
      ['a', 'bob', 'ws2'],
    ] as const;
    await open('a');
    for (const [pageId, subject, workspaceId] of switches) {
      await wait(SEARCH_TEXT_IDLE_MS - 1);
      await open(pageId, subject, workspaceId);
    }
    await wait(SEARCH_TEXT_IDLE_MS);
    expect(server.puts).toEqual([
      {
        path: '/v1/workspaces/ws2/pages/a/search-text',
        user: 'Bearer stub:bob',
        text: 'text of a',
      },
    ]);
  });
});

describe('the search results', () => {
  it('show the snippet of a page whose text matched, as part of its button', async () => {
    const page = { parentId: null, kind: 'page' };
    server.search = [
      { ...page, id: 'p-1', title: 'Alpha', snippet: '…a zebra quokka…' },
      { ...page, id: 'p-2', title: 'Zebra' },
    ];
    await act(async () =>
      root.render(
        h(PageSearchPanel, { workspaceId: 'ws', subject: 'alice', onSelectPage: () => undefined }),
      ),
    );
    const input = host.querySelector<HTMLInputElement>('[data-testid="page-search-input"]');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setValue?.call(input, 'zebra');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await wait(300);
    const rows = [...host.querySelectorAll('button[data-page-id]')].map((button) => ({
      title: button.querySelector('.nn-option-title')?.textContent,
      snippet: button.querySelector('[data-testid="page-search-snippet"]')?.textContent,
      label: button.getAttribute('aria-label'),
    }));
    expect(rows).toEqual([
      { title: 'Alpha', snippet: '…a zebra quokka…', label: null },
      { title: 'Zebra', snippet: undefined, label: null },
    ]);
  });
});
