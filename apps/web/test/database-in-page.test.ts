// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspacePageApi } from '../src/api.js';
import { App } from '../src/app.js';
import { databaseChanges } from '../src/database-changes.js';
import { createShellStore } from '../src/shell-store.js';
import type { PageDto } from '../src/types.js';
import { stubLayout } from './editor/layout-stub.js';

stubLayout();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface StoredDatabase {
  readonly id: string;
  readonly dataSourceId: string;
  readonly title: string;
  readonly properties: readonly unknown[];
  readonly parentId?: string;
}

const page = (id: string, title: string, parentId: string | null = null): PageDto => ({
  id,
  title,
  parentId,
  kind: 'page',
});
const PAGES = [page('home', 'Home'), page('plan', 'Plan', 'home')];
const unused = () => Promise.reject(new Error('Not used'));
const answer = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status });

let root: Root | undefined;
let container: HTMLDivElement;
let databases: StoredDatabase[];
let store: ReturnType<typeof createShellStore>;
let arePagesDown: boolean;
let createBodies: unknown[];
/** Answers the next request for a new database instead of storing it. */
let refusal: Response | null;

const fakeFetch: typeof fetch = (input, init) => {
  const url = String(input);
  if (url.endsWith('/databases') && init?.method === 'POST') {
    const body = JSON.parse(String(init.body)) as Omit<StoredDatabase, 'id' | 'dataSourceId'>;
    createBodies.push(body);
    if (refusal !== null) {
      const refused = refusal;
      refusal = null;
      return Promise.resolve(refused);
    }
    const created = { ...body, id: 'new-db', dataSourceId: 'new-ds' };
    databases.push(created);
    return Promise.resolve(answer(201, created));
  }
  const bodies: readonly (readonly [string, unknown])[] = [
    ['/databases', { databases }],
    ['/updates', { updates: [], nextAfterSeq: '0' }],
    ['/breadcrumbs', { ancestors: [] }],
    ['/unread-count', { count: 0 }],
    ['/threads', { threads: [], nextCursor: null }],
    ['/rows', { rows: [], nextOffset: null }],
    ['/views', { views: [] }],
  ];
  const path = url.split('?')[0] ?? '';
  const found = bodies.find(([suffix]) => path.endsWith(suffix));
  return Promise.resolve(answer(200, found?.[1] ?? {}));
};

async function settle(isDone: () => boolean): Promise<void> {
  for (let turn = 0; turn < 100 && !isDone(); turn += 1) {
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
  }
  expect(isDone()).toBe(true);
}

function find<T extends HTMLElement = HTMLElement>(selector: string): T {
  const element = container.querySelector<T>(selector);
  if (element === null) throw new Error(`Missing ${selector}`);
  return element;
}

const has = (selector: string): boolean => container.querySelector(selector) !== null;
const click = (element: HTMLElement) => act(async () => element.click());
const list = () => find('section[aria-label="Database list"]');
const crumbs = () =>
  [...container.querySelectorAll('[data-testid="page-breadcrumbs"] li')].map((item) =>
    item.textContent?.replace(' / ', ''),
  );
const inPage = () => find('section[aria-label="Databases in this page"]');

async function expand(pageId: string): Promise<void> {
  await click(find(`#treeitem-${pageId} [aria-label="Expand node"]`));
}

async function press(element: HTMLElement, key: string): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

async function openAddForm(): Promise<void> {
  await expand('home');
  await click(find('#treeitem-plan'));
  await click(find('button[aria-label="Page options"]'));
  const entry = () =>
    [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (item) => item.textContent === 'Add database',
    );
  await settle(() => entry()?.disabled === false);
  const item = entry();
  if (item === undefined) throw new Error('The menu has no entry for a database');
  await click(item);
}

const submit = () => click(find('form[aria-label="Create database"] button[type="submit"]'));

describe('databases inside pages', () => {
  beforeEach(async () => {
    databases = [
      { id: 'd1', dataSourceId: 'ds-root', title: 'Root list', properties: [] },
      { id: 'd2', dataSourceId: 'ds-plan', title: 'Plan tasks', properties: [], parentId: 'plan' },
    ];
    createBodies = [];
    refusal = null;
    arePagesDown = false;
    vi.stubGlobal('fetch', fakeFetch);
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    window.history.replaceState(null, '', '/');
    const api: WorkspacePageApi = {
      listWorkspaces: () =>
        Promise.resolve([{ id: 'ws', name: 'ws', slug: 'ws', createdAt: '2026-01-01' }]),
      createWorkspace: unused,
      listPages: () => (arePagesDown ? Promise.reject(new Error('Down')) : Promise.resolve(PAGES)),
      createPage: unused,
      renamePage: unused,
      movePage: unused,
    };
    store = createShellStore({ createApi: () => api });
    await store.loadWorkspaces();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(h(App, { store })));
    await settle(() => list().textContent?.includes('Root list') === true);
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('lists a database in the tree below its page and not at the top level', async () => {
    expect(list().textContent).not.toContain('Plan tasks');
    expect(has('#treeitem-ds-plan')).toBe(false);
    await expand('home');
    await expand('plan');
    const entry = find('#treeitem-plan #treeitem-ds-plan');
    expect(entry.textContent).toBe('Plan tasks');
    expect(entry.getAttribute('role')).toBe('treeitem');
    expect(entry.querySelector('[data-icon="database"]')).not.toBeNull();
    // No page menu, no page inside, nothing to drag.
    expect(entry.querySelectorAll('button')).toHaveLength(0);
    expect(entry.draggable).toBe(false);
  });

  it('lists every database at the top level when the tree is missing after a failed load', async () => {
    arePagesDown = true;
    await act(async () => store.refreshPages({ workspaceId: 'ws', subject: 'alice' }));
    expect(has('[role="tree"]')).toBe(false);
    expect(list().textContent).toContain('Plan tasks');
  });

  it('opens it with the keyboard and leads back to its page', async () => {
    await expand('home');
    await expand('plan');
    act(() => find('#treeitem-plan').focus());
    await press(find('#treeitem-plan'), 'ArrowDown');
    const entry = find('#treeitem-ds-plan');
    expect(document.activeElement).toBe(entry);
    await press(entry, 'Enter');
    await settle(() => entry.getAttribute('aria-selected') === 'true');
    expect(find('.nn-database').hidden).toBe(false);
    expect(crumbs()).toEqual(['Home', 'Plan', 'Plan tasks']);
    await click(find('[data-testid="breadcrumb-ancestor"][data-page-id="plan"]'));
    expect(find('.nn-database').hidden).toBe(true);
    expect(find('#treeitem-plan').getAttribute('aria-selected')).toBe('true');
  });

  it('shows no page above a database of the top level', async () => {
    await click(find('button[data-data-source-id="ds-root"]'));
    await settle(() => find('.nn-crumb').textContent === 'Databases / Root list');
    expect(has('[data-testid="page-breadcrumbs"]')).toBe(false);
  });

  it('lists the databases of the open page and opens one', async () => {
    await click(find('#treeitem-home'));
    expect(has('section[aria-label="Databases in this page"]')).toBe(false);
    await expand('home');
    await click(find('#treeitem-plan'));
    expect(inPage().textContent).toContain('Plan tasks');
    await click(find('section[aria-label="Databases in this page"] button'));
    await settle(() => find<HTMLSelectElement>('#database-select').value === 'ds-plan');
    expect(find('.nn-database').hidden).toBe(false);
    // The branch opens, so that the tree shows what is open.
    expect(find('#treeitem-ds-plan').getAttribute('aria-selected')).toBe('true');
  });

  it('creates a database in the open page from the page menu and opens it', async () => {
    await openAddForm();
    expect(find('.nn-create-place').textContent).toContain('New database in “Plan”');
    await settle(() => crumbs().join() === 'Home,Plan,New database');
    await submit();
    expect(createBodies).toEqual([
      { title: '', properties: [{ name: 'Name', type: 'title' }], parentId: 'plan' },
    ]);
    await settle(() => has('#treeitem-plan #treeitem-new-ds[aria-selected="true"]'));
    expect(find<HTMLSelectElement>('#database-select').value).toBe('new-ds');
  });

  it('explains a refusal, keeps the form and can use the top level instead', async () => {
    await openAddForm();
    for (const [response, message] of [
      [answer(403, { error: 'forbidden' }), 'It needs edit access'],
      [answer(400, { error: { code: 'invalid_parent', message: 'x' } }), 'no longer available'],
    ] as const) {
      refusal = response;
      await submit();
      await settle(() => has('[data-testid="db-error"]'));
      expect(find('[data-testid="db-error"]').textContent).toContain(message);
      expect(has('.nn-create-place')).toBe(true);
    }
    await click(find('.nn-create-place button'));
    await settle(() => find('.nn-crumb').textContent === 'Databases');
    await submit();
    expect(createBodies.at(-1)).not.toHaveProperty('parentId');
  });

  it('forgets the page when the form is opened for the top level or another database', async () => {
    await openAddForm();
    await click(find('section[aria-label="Database list"] .nn-nav-new'));
    expect(has('.nn-create-place')).toBe(false);
    await click(find('button[data-data-source-id="ds-root"]'));
    await click(find('section[aria-label="Database list"] .nn-nav-new'));
    await submit();
    expect(createBodies[0]).not.toHaveProperty('parentId');
  });
});

describe('a restored page', () => {
  it('asks for the databases again, because those inside were listed at the top level', async () => {
    const api = {
      listWorkspaces: () =>
        Promise.resolve([{ id: 'ws', name: 'ws', slug: 'ws', createdAt: '2026-01-01' }]),
      createWorkspace: unused,
      listPages: () => Promise.resolve(PAGES),
      createPage: unused,
      renamePage: unused,
      movePage: unused,
      restorePage: vi
        .fn<(pageId: string) => Promise<PageDto>>()
        .mockRejectedValueOnce(new Error('Down'))
        .mockResolvedValue(page('plan', 'Plan', 'home')),
    } satisfies WorkspacePageApi;
    const store = createShellStore({ createApi: () => api });
    await store.loadWorkspaces();
    const seen: string[] = [];
    const stop = databaseChanges.subscribeListRefresh((scope) => seen.push(scope.workspaceId));
    await store.restorePage('plan');
    expect(seen).toEqual([]);
    await store.restorePage('plan');
    expect(seen).toEqual(['ws']);
    stop();
  });
});
