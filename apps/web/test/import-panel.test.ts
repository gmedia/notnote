import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App, ImportPanel, createShellStore } from '../src/index.js';
import type { WorkspacePageApi } from '../src/index.js';

const workspaceApi: WorkspacePageApi = {
  listWorkspaces: () =>
    Promise.resolve([
      { id: 'ws-1', name: 'Alpha', slug: 'alpha', createdAt: '2026-01-01T00:00:00.000Z' },
    ]),
  createWorkspace: () => Promise.reject(new Error('Not used')),
  listPages: () => Promise.resolve([]),
  createPage: () => Promise.reject(new Error('Not used')),
  renamePage: () => Promise.reject(new Error('Not used')),
  movePage: () => Promise.reject(new Error('Not used')),
};

describe('ImportPanel', () => {
  it('renders SSR-safe idle controls and the up-front ADR-007 disclosure before any request', () => {
    const html = renderToStaticMarkup(
      h(ImportPanel, { workspaceId: 'ws-1', subject: 'alice', onImported: () => {} }),
    );
    expect(html).toContain('<section aria-label="Import Notion">');
    expect(html).toContain('data-testid="import-sample-button"');
    expect(html).toContain('Import sample page');
    expect(html).toContain('data-testid="import-status"');
    expect(html).toContain('role="status"');
    expect(html).toContain('data-state="idle"');
    expect(html).toContain('data-testid="import-unmigratable-notice"');
    for (const item of ['page history', 'permissions', 'backlinks', 'notifications']) {
      expect(html).toContain(item);
    }
    expect(html).not.toContain('data-testid="import-error"');
    expect(html).not.toContain('data-testid="import-fidelity-report"');
  });

  it('is mounted inside main only when a workspace is selected', async () => {
    const store = createShellStore({ subject: 'alice', createApi: () => workspaceApi });
    const emptyHtml = renderToStaticMarkup(h(App, { store }));
    expect(emptyHtml).not.toContain('aria-label="Import Notion"');

    await store.selectWorkspace('ws-1');
    const html = renderToStaticMarkup(h(App, { store }));
    const mainStart = html.indexOf('<main>');
    const mainEnd = html.lastIndexOf('</main>');
    expect(mainStart).toBeGreaterThanOrEqual(0);
    expect(mainEnd).toBeGreaterThan(mainStart);
    const mainHtml = html.slice(mainStart, mainEnd);
    expect(mainHtml).toContain('aria-label="Import Notion"');
    expect(mainHtml).toContain('data-testid="import-unmigratable-notice"');
  });
});
