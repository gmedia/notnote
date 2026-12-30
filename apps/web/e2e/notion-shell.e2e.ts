import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { cellIn, gridOf } from './database-cells.ts';
import {
  chooseWorkspace,
  createPageInShell,
  deleteOpenPage,
  moveOpenPage,
  switchStubUser,
} from './shell-helpers.ts';

interface Shell {
  readonly owner: string;
  readonly workspaceId: string;
  post(path: string, data: Record<string, unknown>): Promise<Record<string, string>>;
  pages(): Promise<
    readonly { readonly id: string; readonly title: string; readonly parentId: string | null }[]
  >;
}

/** A workspace of its own user, so that no other test sees these pages. */
async function openShell(page: Page, request: APIRequestContext): Promise<Shell> {
  // Another suite expects that alice has no workspace.
  const owner = `shell-${randomBytes(4).toString('hex')}`;
  const headers = { authorization: `Bearer stub:${owner}` };
  const post = async (path: string, data: Record<string, unknown>) => {
    const response = await request.post(path, { headers, data });
    expect(response.status()).toBe(201);
    return (await response.json()) as Record<string, string>;
  };
  const { id: workspaceId = '' } = await post('/v1/workspaces', { name: owner, slug: owner });
  const pages = async () => {
    const response = await request.get(`/v1/workspaces/${workspaceId}/pages`, { headers });
    return (await response.json()) as { id: string; title: string; parentId: string | null }[];
  };
  await page.goto('/');
  await switchStubUser(page, owner);
  await chooseWorkspace(page, workspaceId);
  return { owner, workspaceId, post, pages };
}

const titleField = (page: Page) => page.getByLabel('Page title', { exact: true });
const treeItem = (page: Page, pageId: string) => page.locator(`#treeitem-${pageId}`);

/** The stub login is not stored, so the reload starts as alice again. */
async function reloadShell(page: Page, shell: Shell): Promise<void> {
  await page.reload();
  await switchStubUser(page, shell.owner);
  await chooseWorkspace(page, shell.workspaceId);
}

test('creates, titles, nests, moves and deletes pages in the shell', async ({ page, request }) => {
  const shell = await openShell(page, request);

  await page.getByTestId('new-page').click();
  await expect(titleField(page)).toBeFocused();
  await expect(titleField(page)).toHaveValue('');
  await page.keyboard.type('Field notes');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-testid="content-editor"] .ProseMirror')).toBeFocused();
  await expect(page.getByRole('tree')).toContainText('Field notes');
  await expect.poll(async () => (await shell.pages()).map((p) => p.title)).toEqual(['Field notes']);

  // Escape brings back the saved title.
  await titleField(page).fill('Thrown away');
  await titleField(page).press('Escape');
  await expect(titleField(page)).toHaveValue('Field notes');
  expect((await shell.pages()).map((p) => p.title)).toEqual(['Field notes']);

  await reloadShell(page, shell);
  const [{ id: parentId = '' } = { id: '' }] = await shell.pages();
  await treeItem(page, parentId).click();
  await expect(titleField(page)).toHaveValue('Field notes');

  const childId = await createPageInShell(page, 'Day one', parentId);
  await expect(treeItem(page, parentId)).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('breadcrumb-ancestor')).toHaveText(['Field notes']);

  await moveOpenPage(page, null);
  await expect(page.getByTestId('breadcrumb-ancestor')).toHaveCount(0);
  await expect
    .poll(async () => (await shell.pages()).find((p) => p.id === childId)?.parentId)
    .toBeNull();

  // The row menu works with the keyboard and returns the focus when the dialog is cancelled.
  await treeItem(page, childId).focus();
  await page.keyboard.press('Shift+F10');
  await expect(page.getByRole('menuitem', { name: 'Rename', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText('Delete “Day one”?');
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(
    treeItem(page, childId).getByRole('button', { name: 'Page actions', exact: true }),
  ).toBeFocused();
  expect(await shell.pages()).toHaveLength(2);

  await deleteOpenPage(page);
  await expect(treeItem(page, childId)).toHaveCount(0);
  // The menu that asked for it is gone with the page, so the focus goes to a safe place.
  await expect(page.getByTestId('new-page')).toBeFocused();
  await expect.poll(async () => (await shell.pages()).map((p) => p.id)).toEqual([parentId]);
});

test('keeps a title that the server refused, also after leaving the page', async ({
  page,
  request,
}) => {
  const shell = await openShell(page, request);
  const firstId = await createPageInShell(page, 'First');
  const secondId = await createPageInShell(page, 'Second');
  await page.route(`**/v1/pages/${secondId}`, (route) =>
    route.fulfill({ status: 503, json: { error: { code: 'x', message: 'Down' } } }),
  );
  await titleField(page).fill('Second draft');
  await treeItem(page, firstId).click();
  await expect(titleField(page)).toHaveValue('First');
  await treeItem(page, secondId).click();
  await expect(titleField(page)).toHaveValue('Second draft');
  await expect(page.getByTestId('title-unsaved')).toBeVisible();

  await page.unroute(`**/v1/pages/${secondId}`);
  await page.getByRole('button', { name: 'Retry title', exact: true }).click();
  await expect(page.getByTestId('title-unsaved')).toHaveCount(0);
  await expect(treeItem(page, secondId)).toContainText('Second draft');
  await expect
    .poll(async () => (await shell.pages()).find((p) => p.id === secondId)?.title)
    .toBe('Second draft');
});

test('finds and opens a page with the keyboard only', async ({ page, request }) => {
  const shell = await openShell(page, request);
  const pagesPath = `/v1/workspaces/${shell.workspaceId}/pages`;
  const { id: parentId = '' } = await shell.post(pagesPath, { title: 'Archive', parentId: null });
  const { id: pageId = '' } = await shell.post(pagesPath, { title: 'Harbour plan', parentId });
  await reloadShell(page, shell);

  await page.keyboard.press('Control+k');
  const input = page.getByTestId('page-search-input');
  await expect(input).toBeFocused();
  await page.keyboard.type('harbour');
  await expect(page.getByTestId('page-search-results')).toContainText('Harbour plan');
  await page.keyboard.press('ArrowDown');
  await expect(page.locator(`button[data-page-id="${pageId}"]`)).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(titleField(page)).toHaveValue('Harbour plan');
  // The branch that hides the page opens with it.
  await expect(treeItem(page, parentId)).toHaveAttribute('aria-expanded', 'true');
  await expect(treeItem(page, pageId)).toHaveAttribute('aria-selected', 'true');

  await page.keyboard.press('Control+k');
  await expect(input).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});

test('opens a database from the sidebar in the main area', async ({ page, request }) => {
  const shell = await openShell(page, request);
  const { dataSourceId = '' } = await shell.post(`/v1/workspaces/${shell.workspaceId}/databases`, {
    title: 'Reading list',
    properties: [{ name: 'Name', type: 'title' }],
  });
  await reloadShell(page, shell);
  const panel = page.locator('section[aria-label="Databases"]');
  await expect(panel).toBeHidden();

  const entry = page.locator(`[data-data-source-id="${dataSourceId}"]`);
  await expect(entry).toHaveText('Reading list');
  await entry.click();
  await expect(panel).toBeVisible();
  await expect(entry).toHaveAttribute('aria-current', 'page');
  await expect(panel.locator('#database-select')).toHaveValue(dataSourceId);
  await panel.getByRole('button', { name: 'New', exact: true }).click();
  await expect(panel.getByLabel('Edit Name', { exact: true })).toBeFocused();
  await page.keyboard.type('A half typed row');

  // The text of a cell is kept when a page is opened during the edit.
  const pageId = await createPageInShell(page, 'Between');
  await expect(panel).toBeHidden();
  await entry.click();
  await expect(cellIn(gridOf(panel), 'Name')).toHaveText(['A half typed row']);

  await page.getByRole('button', { name: 'New database', exact: true }).click();
  await expect(panel.getByLabel('New database title')).toBeFocused();
  await page.keyboard.type('Second list');
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('region', { name: 'Database list' }).getByText('Second list'),
  ).toBeVisible();
  await treeItem(page, pageId).click();
  await expect(titleField(page)).toHaveValue('Between');
});

test('collapses the sidebar and remembers it', async ({ page, request }) => {
  const shell = await openShell(page, request);
  const sidebar = page.locator('aside[aria-label="Sidebar"]');
  await page.getByRole('button', { name: 'Close sidebar', exact: true }).click();
  await expect(sidebar).toBeHidden();
  const open = page.getByRole('button', { name: 'Open sidebar', exact: true });
  await expect(open).toBeFocused();

  await page.reload();
  await expect(open).toBeVisible();
  await expect(sidebar).toBeHidden();
  await open.click();
  await expect(sidebar).toBeVisible();
  // Only the interface setting is stored.
  const stored = await page.evaluate(() => JSON.stringify(window.localStorage));
  expect(stored).toBe('{"notnote.sidebar":"open"}');
  expect(stored).not.toContain(shell.workspaceId);
});

test('uses the sidebar as a drawer on a narrow screen', async ({ page, request }) => {
  const shell = await openShell(page, request);
  const pagesPath = `/v1/workspaces/${shell.workspaceId}/pages`;
  const { id: pageId = '' } = await shell.post(pagesPath, { title: 'Pocket page', parentId: null });
  await reloadShell(page, shell);
  await page.setViewportSize({ width: 390, height: 844 });

  const sidebar = page.locator('aside[aria-label="Sidebar"]');
  await expect(sidebar).toBeHidden();
  const open = page.getByRole('button', { name: 'Open sidebar', exact: true });
  await open.click();
  await expect(sidebar).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sidebar).toBeHidden();
  await expect(open).toBeFocused();

  await open.click();
  await expect(page.getByRole('button', { name: 'Close sidebar', exact: true })).toBeFocused();
  await treeItem(page, pageId).click();
  await expect(sidebar).toBeHidden();
  await expect(open).toBeFocused();
  await expect(titleField(page)).toHaveValue('Pocket page');
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBe(0);
});
