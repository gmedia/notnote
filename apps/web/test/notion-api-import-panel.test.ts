// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ImportPanel } from '../src/components/import-panel.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const PAGE_ID = '0123456789abcdef0123456789abcdef';
const TOKEN = 'secret_test_token_1234567890';
const ANNOTATIONS = {
  bold: false,
  italic: false,
  strikethrough: false,
  underline: false,
  code: false,
  color: 'default',
};

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function richText(text: string): object {
  return { type: 'text', plain_text: text, href: null, annotations: ANNOTATIONS };
}

function notionPage(): object {
  return {
    object: 'page',
    id: PAGE_ID,
    parent: { type: 'workspace', workspace: true },
    properties: {
      title: { id: 'title', type: 'title', title: [richText('Root page')] },
    },
    icon: null,
    cover: null,
    archived: false,
    in_trash: false,
    last_edited_time: '2026-01-02T03:04:00.000Z',
  };
}

function paragraphBlock(id: string): object {
  return {
    object: 'block',
    id,
    type: 'paragraph',
    has_children: false,
    paragraph: { rich_text: [richText('Body text from Notion')] },
  };
}

function unsupportedBlock(id: string): object {
  return {
    object: 'block',
    id,
    type: 'unsupported',
    has_children: false,
    unsupported: { block_type: 'custom' },
  };
}

interface PanelCall {
  readonly method: string;
  readonly path: string;
  readonly body: Record<string, unknown>;
  readonly headers: Headers;
  readonly signal: AbortSignal | null;
}

interface FakeOptions {
  readonly gate?: Promise<void>;
  readonly upstream401?: boolean;
  readonly unsupportedBlocks?: number;
}

function fakePanelServer(options: FakeOptions = {}): {
  readonly fetchImpl: typeof fetch;
  readonly calls: PanelCall[];
} {
  const calls: PanelCall[] = [];
  const blocks: object[] = [paragraphBlock('block-paragraph')];
  for (let index = 0; index < (options.unsupportedBlocks ?? 0); index += 1) {
    blocks.push(unsupportedBlock(`block-unsupported-${String(index)}`));
  }
  const fetchImpl: typeof fetch = async (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, 'http://localhost');
    const method = init?.method ?? 'GET';
    let body: Record<string, unknown> = {};
    if (typeof init?.body === 'string') {
      const parsed: unknown = JSON.parse(init.body);
      if (isRecord(parsed)) body = parsed;
    }
    calls.push({
      method,
      path: url.pathname,
      body,
      headers: new Headers(init?.headers),
      signal: init?.signal ?? null,
    });

    if (method === 'POST' && /^\/v1\/workspaces\/[^/]+\/notion-api$/.test(url.pathname)) {
      if (options.gate !== undefined) await options.gate;
      if (options.upstream401 === true) {
        return json(200, {
          status: 401,
          body: {
            object: 'error',
            status: 401,
            code: 'unauthorized',
            message: 'API token is invalid.',
          },
        });
      }
      const notionMethod = typeof body['method'] === 'string' ? body['method'] : 'GET';
      const notionPath = typeof body['path'] === 'string' ? body['path'] : '';
      const inner = body['body'];
      const pathname = notionPath.split('?', 1)[0] ?? '';
      if (notionMethod === 'POST' && pathname === '/v1/search') {
        const results = [notionPage()];
        const pageSize =
          isRecord(inner) && typeof inner['page_size'] === 'number' ? inner['page_size'] : null;
        return json(200, {
          status: 200,
          body: {
            object: 'list',
            results: pageSize === null ? results : results.slice(0, pageSize),
            has_more: false,
            next_cursor: null,
          },
        });
      }
      if (notionMethod === 'GET' && pathname === `/v1/blocks/${PAGE_ID}/children`) {
        return json(200, {
          status: 200,
          body: { object: 'list', results: blocks, has_more: false, next_cursor: null },
        });
      }
      return json(200, {
        status: 404,
        body: {
          object: 'error',
          status: 404,
          code: 'object_not_found',
          message: `Unknown ${notionMethod} ${pathname}`,
        },
      });
    }

    if (method === 'POST' && url.pathname === '/v1/workspaces/ws-1/pages') {
      return json(201, {
        id: 'note-page-1',
        title: body['title'],
        parentId: body['parentId'] ?? null,
        kind: 'page',
      });
    }
    if (method === 'POST' && url.pathname === '/v1/workspaces/ws-1/pages/note-page-1/updates') {
      return json(201, { seq: '1', createdAt: '2026-01-01T00:00:00.000Z' });
    }
    if (method === 'PUT' && url.pathname === '/v1/workspaces/ws-1/pages/note-page-1/search-text') {
      return new Response(null, { status: 204 });
    }
    return json(404, {
      error: { code: 'not_found', message: `Unexpected ${method} ${url.pathname}` },
    });
  };
  return { fetchImpl, calls };
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  host = globalThis.document.createElement('div');
  globalThis.document.body.append(host);
  root = createRoot(host);
  globalThis.localStorage.clear();
  globalThis.sessionStorage.clear();
});

afterEach(async () => {
  if (root !== null) await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function query<T extends Element>(selector: string): T {
  const found = host?.querySelector<T>(selector);
  if (found === null || found === undefined) throw new Error(`Missing ${selector}`);
  return found;
}

async function flush(turns = 2): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function flushUntil(check: () => boolean): Promise<void> {
  for (let i = 0; i < 150 && !check(); i += 1) await flush(1);
  if (!check()) {
    const status = host?.querySelector('[data-testid="notion-api-status"]')?.textContent;
    const error = host?.querySelector('[data-testid="notion-api-error"]')?.textContent;
    throw new Error(`Import did not reach expected state. status=${status} error=${error}`);
  }
}

async function setValue(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (setter === undefined) throw new Error('Missing input value setter');
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await flush(1);
}

function renderPanel(
  workspaceId: string,
  subject: string,
  fetchImpl: typeof fetch,
  onImported: () => void = () => {},
): void {
  act(() => {
    root?.render(h(ImportPanel, { workspaceId, subject, onImported, fetchImpl }));
  });
}

describe('ImportPanel Notion API section', () => {
  it('renders the password token, optional root hint and disabled controls before a token is set', () => {
    renderPanel('ws-1', 'alice', fakePanelServer().fetchImpl);
    expect(query('[aria-label="Import from Notion (API)"]')).toBeDefined();
    const token = query<HTMLInputElement>('[data-testid="notion-api-token"]');
    expect(token.type).toBe('password');
    expect(token.getAttribute('autocomplete')).toBe('off');
    expect(token.value).toBe('');
    expect(host?.textContent).toContain('Notion integration token');
    expect(host?.textContent).toContain('internal integration');
    expect(host?.textContent).toContain('share the pages');
    expect(host?.textContent).toContain('Page link or ID (optional)');
    expect(host?.textContent).toContain(
      'Leave empty to import everything shared with the integration.',
    );
    expect(query<HTMLButtonElement>('[data-testid="notion-api-test-button"]').disabled).toBe(true);
    expect(query<HTMLButtonElement>('[data-testid="notion-api-import-button"]').disabled).toBe(
      true,
    );
    expect(host?.querySelector('[data-testid="notion-api-cancel-button"]')).toBeNull();
  });

  it('tests the connection with a small search and shows the visible object count', async () => {
    const server = fakePanelServer();
    renderPanel('ws-1', 'alice', server.fetchImpl);
    const token = query<HTMLInputElement>('[data-testid="notion-api-token"]');
    await setValue(token, TOKEN);
    expect(query<HTMLButtonElement>('[data-testid="notion-api-test-button"]').disabled).toBe(false);
    await act(async () =>
      query<HTMLButtonElement>('[data-testid="notion-api-test-button"]').click(),
    );
    await flushUntil(
      () =>
        query('[data-testid="notion-api-test-status"]').getAttribute('data-state') === 'connected',
    );
    expect(query('[data-testid="notion-api-test-status"]').textContent).toBe(
      'Connected — 1 object visible',
    );
    const proxyCall = server.calls.find((call) => call.path.endsWith('/notion-api'));
    expect(proxyCall?.headers.get('x-notion-token')).toBe(TOKEN);
    expect(proxyCall?.headers.get('authorization')).toBe('Bearer stub:alice');
    expect(proxyCall?.body).toEqual({
      method: 'POST',
      path: '/v1/search',
      body: { page_size: 1 },
    });
    expect(JSON.stringify(proxyCall?.body)).not.toContain(TOKEN);
    expect(globalThis.localStorage.length).toBe(0);
    expect(globalThis.sessionStorage.length).toBe(0);
  });

  it('shows invalid token errors for test and import without rendering the token', async () => {
    const server = fakePanelServer({ upstream401: true });
    renderPanel('ws-1', 'alice', server.fetchImpl);
    await setValue(query<HTMLInputElement>('[data-testid="notion-api-token"]'), TOKEN);
    await act(async () =>
      query<HTMLButtonElement>('[data-testid="notion-api-test-button"]').click(),
    );
    await flushUntil(() => host?.querySelector('[data-testid="notion-api-test-error"]') !== null);
    expect(query('[data-testid="notion-api-test-error"]').textContent).toContain(
      'Invalid Notion token',
    );
    expect(query('[data-testid="notion-api-test-error"]').textContent).not.toContain(TOKEN);

    await act(async () =>
      query<HTMLButtonElement>('[data-testid="notion-api-import-button"]').click(),
    );
    await flushUntil(() => host?.querySelector('[data-testid="notion-api-error"]') !== null);
    expect(query('[data-testid="notion-api-error"]').textContent).toContain('Invalid Notion token');
    expect(query('[data-testid="notion-api-error"]').textContent).not.toContain(TOKEN);
    expect(query('[data-testid="notion-api-status"]').getAttribute('data-state')).toBe('error');
    expect(
      server.calls.some(
        (call) => call.method === 'POST' && call.path === '/v1/workspaces/ws-1/pages',
      ),
    ).toBe(false);
    expect(host?.textContent).not.toContain(TOKEN);
    expect(globalThis.localStorage.length).toBe(0);
    expect(globalThis.sessionStorage.length).toBe(0);
  });

  it('imports through the proxy and shows counts, issues, + N more and the open page link', async () => {
    const server = fakePanelServer({ unsupportedBlocks: 21 });
    let importedCount = 0;
    renderPanel('ws-1', 'alice', server.fetchImpl, () => {
      importedCount += 1;
    });
    await setValue(query<HTMLInputElement>('[data-testid="notion-api-token"]'), TOKEN);
    await act(async () =>
      query<HTMLButtonElement>('[data-testid="notion-api-import-button"]').click(),
    );
    await flushUntil(() => host?.querySelector('[data-testid="notion-api-summary"]') !== null);

    expect(query('[data-testid="notion-api-status"]').getAttribute('data-state')).toBe('done');
    expect(query('[data-testid="notion-api-status"]').textContent).toBe('Import finished');
    expect(query('[data-testid="notion-api-pages-imported"]').textContent).toBe('1 of 1');
    expect(query('[data-testid="notion-api-blocks-native"]').textContent).toBe('1 of 22');
    expect(query('[data-testid="notion-api-blocks-placeholder"]').textContent).toBe('21');
    expect(query('[data-testid="notion-api-links-resolved"]').textContent).toBe('0 of 0');
    expect(query('[data-testid="notion-api-relations-valid"]').textContent).toBe('0 of 0');
    expect(query('[data-testid="notion-api-unsupported-count"]').textContent).toBe('1');
    expect(host?.querySelectorAll('[data-testid="notion-api-issues"] li')).toHaveLength(20);
    expect(query('[data-testid="notion-api-issues-more"]').textContent).toBe('+ 1 more');
    const openLink = query<HTMLAnchorElement>('[data-testid="notion-api-open-page"]');
    expect(new URL(openLink.href).searchParams.get('page')).toBe('note-page-1');
    expect(importedCount).toBe(1);
    expect(host?.textContent).not.toContain(TOKEN);

    const proxySearch = server.calls.find((call) => call.path.endsWith('/notion-api'));
    expect(proxySearch?.body['path']).toBe('/v1/search');
    expect(proxySearch?.headers.get('x-notion-token')).toBe(TOKEN);
    const pageCreate = server.calls.find(
      (call) => call.method === 'POST' && call.path === '/v1/workspaces/ws-1/pages',
    );
    expect(pageCreate?.body).toEqual({ title: 'Root page', parentId: null });
    expect(
      server.calls.some(
        (call) =>
          call.method === 'POST' && call.path === '/v1/workspaces/ws-1/pages/note-page-1/updates',
      ),
    ).toBe(true);
    expect(
      server.calls.some(
        (call) =>
          call.method === 'PUT' &&
          call.path === '/v1/workspaces/ws-1/pages/note-page-1/search-text',
      ),
    ).toBe(true);
    expect(globalThis.localStorage.length).toBe(0);
    expect(globalThis.sessionStorage.length).toBe(0);
  });

  it('cancels a running import and reports the cancelled state', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = fakePanelServer({ gate });
    renderPanel('ws-1', 'alice', server.fetchImpl);
    await setValue(query<HTMLInputElement>('[data-testid="notion-api-token"]'), TOKEN);
    await act(async () =>
      query<HTMLButtonElement>('[data-testid="notion-api-import-button"]').click(),
    );
    await flushUntil(
      () => host?.querySelector('[data-testid="notion-api-cancel-button"]') !== null,
    );
    expect(query('[data-testid="notion-api-status"]').getAttribute('data-state')).toBe('running');
    await act(async () =>
      query<HTMLButtonElement>('[data-testid="notion-api-cancel-button"]').click(),
    );
    await flushUntil(
      () => query('[data-testid="notion-api-status"]').getAttribute('data-state') === 'cancelled',
    );
    expect(query('[data-testid="notion-api-status"]').textContent).toBe('Import cancelled');
    expect(host?.querySelector('[data-testid="notion-api-cancel-button"]')).toBeNull();
    expect(host?.querySelector('[data-testid="notion-api-summary"]')).toBeNull();
    expect(host?.querySelector('[data-testid="notion-api-error"]')).toBeNull();
    expect(query<HTMLButtonElement>('[data-testid="notion-api-import-button"]').disabled).toBe(
      false,
    );
    const proxyCall = server.calls.find((call) => call.path.endsWith('/notion-api'));
    expect(proxyCall?.signal?.aborted).toBe(true);
    release();
    await flush(5);
    expect(query('[data-testid="notion-api-status"]').getAttribute('data-state')).toBe('cancelled');
  });

  it('clears the token, aborts the run and drops state when the workspace or user changes', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = fakePanelServer({ gate });
    renderPanel('ws-1', 'alice', server.fetchImpl);
    await setValue(query<HTMLInputElement>('[data-testid="notion-api-token"]'), TOKEN);
    await act(async () =>
      query<HTMLButtonElement>('[data-testid="notion-api-import-button"]').click(),
    );
    await flushUntil(
      () => host?.querySelector('[data-testid="notion-api-cancel-button"]') !== null,
    );

    renderPanel('ws-2', 'bob', server.fetchImpl);
    await flush(2);
    expect(query<HTMLInputElement>('[data-testid="notion-api-token"]').value).toBe('');
    expect(query('[data-testid="notion-api-status"]').getAttribute('data-state')).toBe('idle');
    expect(host?.querySelector('[data-testid="notion-api-summary"]')).toBeNull();
    expect(host?.querySelector('[data-testid="notion-api-error"]')).toBeNull();
    expect(host?.querySelector('[data-testid="notion-api-cancel-button"]')).toBeNull();
    const proxyCall = server.calls.find((call) => call.path.endsWith('/notion-api'));
    expect(proxyCall?.signal?.aborted).toBe(true);
    release();
    await flush(10);
    expect(query('[data-testid="notion-api-status"]').getAttribute('data-state')).toBe('idle');
    expect(host?.querySelector('[data-testid="notion-api-summary"]')).toBeNull();
  });
});
