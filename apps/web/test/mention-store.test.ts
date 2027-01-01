import { describe, expect, it } from 'vitest';
import type { WorkspacePageApi } from '../src/api.js';
import { createShellStore } from '../src/shell-store.js';
import type { PageDto } from '../src/types.js';

const pg = (id: string, title: string, parentId: string | null = null): PageDto => ({
  id,
  title,
  parentId,
  kind: 'page',
});

const mentionApi = (): WorkspacePageApi => ({
  listWorkspaces: async () => [
    { id: 'w', name: 'W', slug: 'w', createdAt: '2026-01-01T00:00:00.000Z' },
  ],
  createWorkspace: () => Promise.reject(new Error('Not used')),
  listPages: async () => [pg('host', 'Host')],
  createPage: async (_workspaceId, input) => pg('child', input.title, input.parentId),
  renamePage: () => Promise.reject(new Error('Not used')),
  movePage: () => Promise.reject(new Error('Not used')),
});

describe('creating a page for a mention', () => {
  it('adds the child page without changing the open page', async () => {
    const store = createShellStore({ subject: 'alice', createApi: mentionApi });
    await store.loadWorkspaces();
    store.send({ type: 'node/selected', pageId: 'host' });
    const created = await store.createChildPage({ title: 'Child', parentId: 'host' });
    expect(created).toEqual(pg('child', 'Child', 'host'));
    const state = store.getState();
    expect(state.selectedId).toBe('host');
    expect(state.pages.map((page) => page.id)).toEqual(['host', 'child']);
    expect(state.expandedIds).toContain('host');
  });

  it('keeps an unsaved new-page title draft', async () => {
    const store = createShellStore({ subject: 'alice', createApi: mentionApi });
    await store.loadWorkspaces();
    store.send({ type: 'node/selected', pageId: 'host' });
    store.send({ type: 'create/title-changed', title: 'Sidebar draft' });
    await store.createChildPage({ title: 'Child', parentId: 'host' });
    const state = store.getState();
    expect(state.createDraftTitle).toBe('Sidebar draft');
    expect(state.selectedId).toBe('host');
  });
});
