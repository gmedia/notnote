import { describe, expect, it, vi } from 'vitest';
import { fieldPlaceholder } from '../src/control-labels.js';
import { ancestorPages, moveDestinations } from '../src/destinations.js';
import { nextListIndex } from '../src/list-keys.js';
import { readSidebarCollapsed, writeSidebarCollapsed } from '../src/sidebar-preference.js';
import { createShellStore } from '../src/shell-store.js';
import { TitleDrafts, titleDraftKey } from '../src/title-drafts.js';
import type { TitleRename } from '../src/title-drafts.js';
import type { PageDto } from '../src/types.js';
import { searchWithView, viewFromSearch } from '../src/view-route.js';
import type { WorkspacePageApi } from '../src/api.js';

const pg = (id: string, title: string, parentId: string | null = null): PageDto => ({
  id,
  title,
  parentId,
  kind: 'page',
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

describe('move destinations', () => {
  const pages = [pg('a', 'Alpha'), pg('b', 'Beta', 'a'), pg('c', '', 'b'), pg('d', 'Delta')];

  it('leaves out the page, its subpages and its current parent', () => {
    expect(moveDestinations(pages, 'b', '').map((target) => target.id)).toEqual([null, 'd']);
  });

  it('offers no top level to a page that is there already', () => {
    expect(moveDestinations(pages, 'a', '').map((target) => target.id)).toEqual(['d']);
  });

  it('filters by title without regard to case and shows the path', () => {
    expect(moveDestinations(pages, 'd', 'UNTITLED')).toEqual([
      { id: 'c', title: 'Untitled', path: 'Alpha / Beta' },
    ]);
  });

  it('lists ancestors from the root and stops at a cycle', () => {
    expect(ancestorPages(pages, 'c').map((page) => page.id)).toEqual(['a', 'b']);
    const cycle = [pg('x', 'X', 'y'), pg('y', 'Y', 'x')];
    expect(ancestorPages(cycle, 'x').map((page) => page.id)).toEqual(['y']);
  });
});

describe('list keys', () => {
  it('wraps around and jumps to the ends', () => {
    expect(nextListIndex('ArrowDown', 2, 3)).toBe(0);
    expect(nextListIndex('ArrowUp', 0, 3)).toBe(2);
    expect(nextListIndex('Home', 2, 3)).toBe(0);
    expect(nextListIndex('End', 0, 3)).toBe(2);
    expect(nextListIndex('a', 0, 3)).toBeNull();
    expect(nextListIndex('ArrowDown', 0, 0)).toBeNull();
  });
});

describe('view route', () => {
  it('opens a database for a link that only names one', () => {
    expect(viewFromSearch('?db=1')).toBe('database');
    expect(viewFromSearch('?db=1&view=page')).toBe('page');
    expect(viewFromSearch('?view=database')).toBe('database');
    expect(viewFromSearch('')).toBe('page');
  });

  it('keeps the selection of the database panel', () => {
    expect(searchWithView('?db=1', 'page')).toBe('?db=1&view=page');
    expect(searchWithView('?db=1&view=page', 'database')).toBe('?db=1&view=database');
    expect(searchWithView('?view=database', 'page')).toBe('');
  });
});

describe('interface settings and labels', () => {
  it('reads the sidebar as open when storage is blocked', () => {
    const blocked = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(readSidebarCollapsed(blocked)).toBe(false);
    expect(() => writeSidebarCollapsed(blocked, true)).not.toThrow();
  });

  it('shortens the names of database fields', () => {
    expect(fieldPlaceholder('Row Score')).toBe('Score');
    expect(fieldPlaceholder('Existing table new column name')).toBe('New column name');
    expect(fieldPlaceholder('Filter value')).toBe('Filter value');
  });
});

describe('title drafts', () => {
  const key = titleDraftKey({ subject: 'alice', workspaceId: 'w', pageId: 'p' });

  it('keeps a title that could not be saved and drops it once it is saved', async () => {
    const held = vi.fn();
    const drafts = new TitleDrafts(held);
    drafts.edit(key, 'New', 'Old');
    await drafts.save(key, () => Promise.resolve(false));
    expect(drafts.get(key)).toEqual({
      text: 'New',
      status: 'failed',
      base: 'Old',
      hasFailed: true,
    });
    expect(held).toHaveBeenLastCalledWith(true);
    await drafts.save(key, () => Promise.resolve(true));
    expect(drafts.get(key)).toBeUndefined();
    expect(held).toHaveBeenLastCalledWith(false);
  });

  it('does not keep or send an unchanged title', async () => {
    const drafts = new TitleDrafts();
    drafts.edit(key, 'Old', 'Old');
    const rename = vi.fn(() => Promise.resolve(true));
    await drafts.save(key, rename);
    expect(rename).not.toHaveBeenCalled();
  });

  it('keeps a text typed while a save runs, also the old title', async () => {
    const drafts = new TitleDrafts();
    const answer = deferred<boolean>();
    drafts.edit(key, 'New', 'Old');
    const saving = drafts.save(key, () => answer.promise);
    drafts.edit(key, 'Old', 'Old');
    answer.resolve(true);
    await saving;
    // The first save is stored, so the newer text now starts from it.
    expect(drafts.get(key)).toEqual({ text: 'Old', status: 'editing', base: 'New' });
  });

  it('keeps a title that failed when its page goes, and reports it until the page is back', async () => {
    const drafts = new TitleDrafts();
    const scope = { subject: 'alice', workspaceId: 'w' };
    drafts.edit(key, 'New', 'Old');
    await drafts.save(key, () => Promise.resolve(false));
    drafts.retain(scope, new Set());
    expect(drafts.getKept()).toEqual([{ key, subject: 'alice', workspaceId: 'w', text: 'New' }]);
    drafts.retain(scope, new Set(['p']));
    expect(drafts.getKept()).toEqual([]);
    expect(drafts.get(key)).toEqual({
      text: 'New',
      status: 'failed',
      base: 'Old',
      hasFailed: true,
    });
  });

  it('shows a changed stored title before it sends over it', async () => {
    const drafts = new TitleDrafts();
    drafts.edit(key, 'Mine', 'Old');
    const rename = vi
      .fn<TitleRename>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce({ storedTitle: 'Theirs' })
      .mockResolvedValue(true);
    await drafts.save(key, rename);
    await drafts.save(key, rename);
    expect(drafts.get(key)).toMatchObject({ text: 'Mine', base: 'Theirs', conflict: true });
    // Leaving the field or `Enter` does not choose.
    drafts.edit(key, 'Mine too', 'Theirs');
    await drafts.save(key, rename);
    expect(drafts.get(key)).toMatchObject({ status: 'failed', conflict: true });
    await drafts.replace(key, rename);
    expect(rename.mock.calls).toEqual([
      ['Mine', undefined],
      ['Mine', 'Old'],
      ['Mine too', 'Theirs'],
    ]);
    expect(drafts.get(key)).toBeUndefined();
  });

  it('still compares after a failed title was typed back to the old one', async () => {
    const drafts = new TitleDrafts();
    const rename = vi
      .fn<TitleRename>()
      .mockResolvedValueOnce(false)
      .mockResolvedValue({ storedTitle: 'Theirs' });
    drafts.edit(key, 'Draft 2', 'Draft');
    await drafts.save(key, rename);
    drafts.edit(key, 'Draft', 'Draft');
    drafts.edit(key, 'Draft 3', 'Draft');
    await drafts.save(key, rename);
    expect(rename).toHaveBeenLastCalledWith('Draft 3', 'Draft');
    expect(drafts.get(key)).toMatchObject({ text: 'Draft 3', base: 'Theirs', conflict: true });
    // The stored title was shown, so typing it means to keep it.
    drafts.edit(key, 'Theirs', 'Theirs');
    expect(drafts.get(key)).toBeUndefined();
  });

  it('keeps a failed title that is edited again when its page goes', async () => {
    const drafts = new TitleDrafts();
    drafts.edit(key, 'New', 'Old');
    await drafts.save(key, () => Promise.resolve(false));
    drafts.edit(key, 'Newer', 'Old');
    drafts.retain({ subject: 'alice', workspaceId: 'w' }, new Set());
    expect(drafts.getKept()).toEqual([{ key, subject: 'alice', workspaceId: 'w', text: 'Newer' }]);
  });

  it('keeps the drafts of other users and workspaces when pages are gone', () => {
    const drafts = new TitleDrafts();
    const other = titleDraftKey({ subject: 'bob', workspaceId: 'w', pageId: 'p' });
    drafts.edit(key, 'a', '');
    drafts.edit(other, 'b', '');
    drafts.retain({ subject: 'alice', workspaceId: 'w' }, new Set());
    expect(drafts.get(key)).toBeUndefined();
    expect(drafts.get(other)?.text).toBe('b');
  });
});

describe('page changes in quick succession', () => {
  it('shows the title saved just before a new page was asked for', async () => {
    const rename = deferred<PageDto>();
    const sent: string[] = [];
    const api: WorkspacePageApi = {
      listWorkspaces: async () => [{ id: 'w', name: 'W', slug: 'w', createdAt: '' }],
      createWorkspace: () => Promise.reject(new Error('Not used')),
      listPages: async () => [pg('p1', 'Old')],
      createPage: async () => {
        sent.push('create');
        return pg('p2', '');
      },
      renamePage: () => {
        sent.push('rename');
        return rename.promise;
      },
      movePage: () => Promise.reject(new Error('Not used')),
    };
    const store = createShellStore({ createApi: () => api });
    await store.loadWorkspaces();
    const renaming = store.renamePage('p1', 'Renamed');
    const creating = store.createPage({ title: '', parentId: null });
    expect(sent).toEqual(['rename']);
    rename.resolve(pg('p1', 'Renamed'));
    expect(await renaming).toBe(true);
    expect(await creating).toBe('p2');
    expect(store.getState().pages.map((page) => page.title)).toEqual(['Renamed', '']);
  });

  it('reports a refused rename', async () => {
    const api: WorkspacePageApi = {
      listWorkspaces: async () => [{ id: 'w', name: 'W', slug: 'w', createdAt: '' }],
      createWorkspace: () => Promise.reject(new Error('Not used')),
      listPages: async () => [pg('p1', 'Old')],
      createPage: () => Promise.reject(new Error('Not used')),
      renamePage: () => Promise.reject(new Error('refused')),
      movePage: () => Promise.reject(new Error('Not used')),
    };
    const store = createShellStore({ createApi: () => api });
    await store.loadWorkspaces();
    expect(await store.renamePage('p1', 'New')).toBe(false);
    expect(store.getState().mutationError).toBe('Request failed');
  });
});
