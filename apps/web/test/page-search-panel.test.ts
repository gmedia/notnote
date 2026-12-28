import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App, PageSearchPanel, createShellStore } from '../src/index.js';
import type { WorkspacePageApi } from '../src/index.js';

const workspaceApi: WorkspacePageApi = {
  listWorkspaces: () =>
    Promise.resolve([
      { id: 'ws-1', name: 'Alpha', slug: 'alpha', createdAt: '2026-01-01T00:00:00.000Z' },
    ]),
  createWorkspace: () => Promise.reject(new Error('Not used')),
  listPages: () =>
    Promise.resolve([{ id: 'p-1', title: 'Alpha page', parentId: null, kind: 'page' as const }]),
  createPage: () => Promise.reject(new Error('Not used')),
  renamePage: () => Promise.reject(new Error('Not used')),
  movePage: () => Promise.reject(new Error('Not used')),
};

describe('PageSearchPanel', () => {
  it('renders SSR-safe idle search controls without firing requests or alerts on mount', () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (() => {
      fetchCalls += 1;
      return Promise.reject(new Error('Unexpected fetch'));
    }) as typeof fetch;
    try {
      const html = renderToStaticMarkup(
        h(PageSearchPanel, {
          workspaceId: 'ws-1',
          subject: 'alice',
          onSelectPage: () => {},
        }),
      );
      expect(fetchCalls).toBe(0);
      expect(html).toContain('<section aria-label="Page search">');
      expect(html).toContain('aria-label="Page search form"');
      expect(html).toContain('aria-label="Search pages"');
      expect(html).toContain('data-testid="page-search-input"');
      expect(html).toContain('<button type="submit">Search</button>');
      expect(html).toContain('data-testid="page-search-status" role="status" data-state="idle"');
      expect(html).toContain('data-testid="page-search-results"');
      expect(html).not.toContain('role="alert"');
      expect(html).not.toContain('No matching pages');
      expect(html).not.toContain('<li');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('mounts inside main only when a workspace is selected', async () => {
    const store = createShellStore({ subject: 'alice', createApi: () => workspaceApi });
    const emptyHtml = renderToStaticMarkup(h(App, { store }));
    expect(emptyHtml).not.toContain('aria-label="Page search"');

    await store.selectWorkspace('ws-1');
    expect(store.getState().selectedWorkspaceId).toBe('ws-1');
    const html = renderToStaticMarkup(h(App, { store }));
    const mainStart = html.indexOf('<main>');
    const mainEnd = html.lastIndexOf('</main>');
    expect(mainStart).toBeGreaterThanOrEqual(0);
    expect(mainEnd).toBeGreaterThan(mainStart);
    const mainHtml = html.slice(mainStart, mainEnd);
    expect(mainHtml.split('aria-label="Page search"').length - 1).toBe(1);
    expect(mainHtml).toContain('data-testid="page-search-input"');
    expect(mainHtml).toContain('data-testid="page-search-results"');
  });
});
