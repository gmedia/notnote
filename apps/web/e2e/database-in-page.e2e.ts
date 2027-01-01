import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { addRow, cellIn, gridOf } from './database-cells.ts';
import { addMember, editorOf, openSeeded, removeWorkspace, seedPage } from './editor-harness.ts';
import type { SeededPage } from './editor-harness.ts';
import {
  choosePageOption,
  expectPageOptionDisabled,
  switchStubUser,
  trashOpenPage,
} from './shell-helpers.ts';

const panelOf = (page: Page) => page.locator('section[aria-label="Databases"]');
const listOf = (page: Page) => page.locator('section[aria-label="Database list"]');
const inPageOf = (page: Page) => page.locator('section[aria-label="Databases in this page"]');
const treeItem = (page: Page, id: string) => page.locator(`#treeitem-${id}`);
/** The databases in the branch of a page. */
const databasesIn = (page: Page, pageId: string) =>
  treeItem(page, pageId).locator('[role="treeitem"][data-kind="database"]');

let seed: SeededPage;

test.beforeEach(async ({ request }) => {
  seed = await seedPage(request);
});

test.afterEach(async () => {
  await removeWorkspace(seed);
});

async function createDatabase(request: APIRequestContext, title: string): Promise<string> {
  const response = await request.post(`/v1/workspaces/${seed.workspaceId}/databases`, {
    headers: { authorization: `Bearer stub:${seed.owner}` },
    data: { title, properties: [{ name: 'Name', type: 'title' }], parentId: seed.pageId },
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { dataSourceId: string }).dataSourceId;
}

async function expandPage(page: Page): Promise<void> {
  await treeItem(page, seed.pageId)
    .getByRole('button', { name: 'Expand node', exact: true })
    .click();
}

test('adds a database in a page from its menu and keeps it there after a reload', async ({
  page,
}) => {
  await openSeeded(page, seed);
  await expect(inPageOf(page)).toHaveCount(0);
  await choosePageOption(page, 'Add database');

  const panel = panelOf(page);
  await expect(panel).toContainText('New database in “Blocks”');
  await expect(panel.getByLabel('New database title')).toBeFocused();
  await page.keyboard.type('Field tasks');
  await page.keyboard.press('Enter');

  const entry = databasesIn(page, seed.pageId);
  await expect(entry).toHaveText('Field tasks');
  await expect(entry).toHaveAttribute('aria-selected', 'true');
  await expect(listOf(page)).not.toContainText('Field tasks');
  await expect(page.getByTestId('breadcrumb-ancestor')).toHaveText(['Blocks']);
  await expect(page.getByTestId('breadcrumb-current')).toHaveText('Field tasks');
  await addRow(panel, 'Count the boats');

  // Back to the page, and from the page to the database.
  await page.getByTestId('breadcrumb-ancestor').click();
  await expect(panel).toBeHidden();
  await inPageOf(page).getByRole('button', { name: 'Field tasks', exact: true }).click();
  await expect(cellIn(gridOf(panel), 'Name')).toHaveText(['Count the boats']);

  // The stub login is not stored, so the reload starts with another user.
  await page.goto('/');
  await openSeeded(page, seed);
  await expect(inPageOf(page).getByRole('button')).toHaveText(['Field tasks']);
  await expandPage(page);
  await expect(listOf(page)).not.toContainText('Field tasks');
  await entry.click();
  await expect(cellIn(gridOf(panel), 'Name')).toHaveText(['Count the boats']);
});

test('opens a database in the tree with the keyboard and offers no page actions for it', async ({
  page,
  request,
}) => {
  const dataSourceId = await createDatabase(request, 'Harbour log');
  await openSeeded(page, seed);
  await treeItem(page, seed.pageId).focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  const entry = treeItem(page, dataSourceId);
  await expect(entry).toBeFocused();
  await page.keyboard.press('Shift+F10');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(entry.getByRole('button')).toHaveCount(0);
  await page.keyboard.press('ArrowLeft');
  await expect(treeItem(page, seed.pageId)).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(panelOf(page).locator('#database-select')).toHaveValue(dataSourceId);
  await expect(entry).toHaveAttribute('aria-selected', 'true');
});

test('a database stays reachable while its page is in the trash', async ({ page, request }) => {
  const dataSourceId = await createDatabase(request, 'Harbour log');
  await openSeeded(page, seed);
  await expect(inPageOf(page)).toBeVisible();
  await trashOpenPage(page);
  await expect(listOf(page)).toContainText('Harbour log');
  await page.getByTestId('trash-toast').getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(listOf(page)).not.toContainText('Harbour log');
  await expandPage(page);
  await expect(databasesIn(page, seed.pageId)).toHaveText('Harbour log');
  await expect(treeItem(page, dataSourceId)).toHaveCount(1);
});

test('follows the access to the page, not to the database', async ({ page, request }) => {
  await createDatabase(request, 'Harbour log');
  const member = await addMember(request, seed);
  await member.setLevel('read');
  await page.goto('/');
  await switchStubUser(page, member.subject);
  await treeItem(page, seed.pageId).click();
  await expect(editorOf(page)).toHaveAttribute('contenteditable', 'false');
  await expect(inPageOf(page)).toContainText('Harbour log');
  await expectPageOptionDisabled(page, 'Add database');

  const grant = await request.put(
    `/v1/workspaces/${seed.workspaceId}/pages/${seed.pageId}/grants/${member.subject}`,
    { headers: { authorization: `Bearer stub:${seed.owner}` }, data: { level: 'none' } },
  );
  expect(grant.status()).toBe(200);
  await page.goto('/');
  await switchStubUser(page, member.subject);
  await listOf(page).getByRole('button', { name: 'Harbour log', exact: true }).click();
  await expect(gridOf(panelOf(page))).toBeVisible();
  await expect(page.getByTestId('page-breadcrumbs')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('Blocks');
});

test('shows a refusal of the server and keeps the typed title', async ({ page, request }) => {
  await openSeeded(page, seed);
  await choosePageOption(page, 'Add database');
  const panel = panelOf(page);
  await panel.getByLabel('New database title').fill('Too late');
  // Somebody else moves the page to the trash while the form is open.
  const trashed = await request.post(`/v1/pages/${seed.pageId}/trash`, {
    headers: { authorization: `Bearer stub:${seed.owner}` },
  });
  expect(trashed.ok()).toBe(true);
  await panel.getByRole('button', { name: 'Create database', exact: true }).click();
  await expect(panel.getByTestId('db-error')).toContainText('no longer available');
  await expect(panel.getByLabel('New database title')).toHaveValue('Too late');
});
