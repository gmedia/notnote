import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import {
  askToDeleteOpenPage,
  chooseWorkspace,
  createPageInShell,
  deleteOpenPage,
  expectOtherWorkspace,
  expectWorkspace,
  openWorkspaceForm,
  selectedWorkspaceId,
  switchStubUser,
} from './shell-helpers.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function switchToAlice(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchStubUser(page, 'alice');
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  await expect(
    page.locator('[data-state="workspaces-empty"], #workspace-switcher').first(),
  ).toBeVisible();
}

async function createWorkspace(page: Page, name: string, slug: string): Promise<string> {
  const switcher = page.locator('#workspace-switcher');
  await openWorkspaceForm(page);
  const previousValue = (await switcher.count()) === 1 ? await selectedWorkspaceId(page) : '';
  await page.getByLabel('New workspace name').fill(name);
  await page.getByLabel('New workspace slug').fill(slug);
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await expect(switcher).toBeVisible();
  await expectOtherWorkspace(page, previousValue);
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
  await expect(page.locator('[data-state="mutation-error"]')).toHaveCount(0);
  return selectedWorkspaceId(page);
}

async function selectReadyWorkspace(page: Page, workspaceId: string): Promise<void> {
  const switcher = page.locator('#workspace-switcher');
  await expect(switcher).toBeVisible();
  await chooseWorkspace(page, workspaceId);
  await expectWorkspace(page, workspaceId);
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
}

async function createPageWithParent(
  page: Page,
  title: string,
  parentId: string | null,
): Promise<string> {
  const createdId = await createPageInShell(page, title, parentId);
  await expect(page.locator('[data-state="mutation-error"]')).toHaveCount(0);
  return createdId;
}

function createPageAtRoot(page: Page, title: string): Promise<string> {
  return createPageWithParent(page, title, null);
}

function createChildPage(page: Page, parentId: string, title: string): Promise<string> {
  return createPageWithParent(page, title, parentId);
}

async function listWorkspacePages(
  request: APIRequestContext,
  workspaceId: string,
  subject: string,
): Promise<Record<string, unknown>[]> {
  const response = await request.get(`/v1/workspaces/${encodeURIComponent(workspaceId)}/pages`, {
    headers: { authorization: `Bearer stub:${subject}` },
  });
  expect(response.ok()).toBe(true);
  const body: unknown = await response.json();
  if (!Array.isArray(body) || !body.every(isRecord)) {
    throw new Error('Expected page list API response to be an array of objects');
  }
  return body;
}

test('delete a leaf page and keep it deleted after reload', async ({ page, request }) => {
  const runId = randomBytes(4).toString('hex');
  const title = `Leaf ${runId}`;

  await switchToAlice(page);
  const slug = `ws-del-${runId}`;
  const wsId = await createWorkspace(page, slug, slug);
  await selectReadyWorkspace(page, wsId);

  const pageId = await createPageAtRoot(page, title);
  await expect(page.locator('section[aria-label="Page content"]')).toBeVisible();
  await deleteOpenPage(page);

  await expect(page.locator(`#treeitem-${pageId}`)).toHaveCount(0);
  await expect(page.locator('section[aria-label="Page content"]')).toHaveCount(0);
  await expect(page.locator('[data-state="mutation-error"]')).toHaveCount(0);
  const beforeIds = (await listWorkspacePages(request, wsId, 'alice')).map((p) => p['id']);
  expect(beforeIds).not.toContain(pageId);

  await page.reload();
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await expect(page.getByLabel('Stub user subject')).toHaveValue('alice');
  await selectReadyWorkspace(page, wsId);
  await expect(page.getByText(`Leaf ${runId}`, { exact: true })).toHaveCount(0);
  const afterIds = (await listWorkspacePages(request, wsId, 'alice')).map((p) => p['id']);
  expect(afterIds).not.toContain(pageId);
});

test('non-leaf delete conflict is surfaced honestly with zero data loss', async ({
  page,
  request,
}) => {
  const runId = randomBytes(4).toString('hex');

  await switchToAlice(page);
  const slug = `ws-409-${runId}`;
  const wsId = await createWorkspace(page, slug, slug);
  await selectReadyWorkspace(page, wsId);

  const parentId = await createPageAtRoot(page, `Parent ${runId}`);
  const childId = await createChildPage(page, parentId, `Child ${runId}`);
  expect(childId).not.toBe(parentId);

  await page
    .locator('#treeitem-' + parentId)
    .locator('.nn-page-label')
    .first()
    .click();
  await expect(
    page.locator(`[role="treeitem"][aria-selected="true"][data-page-id="${parentId}"]`),
  ).toBeVisible();

  await deleteOpenPage(page);
  const alert = page.locator('[data-state="mutation-error"]');
  await expect(alert).toBeVisible();
  await expect(alert).toHaveText(/\S/);

  await expect(page.locator('#treeitem-' + parentId)).toBeVisible();
  await expect(page.locator(`#treeitem-${parentId}`)).toHaveCount(1);
  await expect(page.locator(`#treeitem-${childId}`)).toHaveCount(1);
  const ids = (await listWorkspacePages(request, wsId, 'alice')).map((p) => p['id']);
  expect(ids).toContain(parentId);
  expect(ids).toContain(childId);
  // The delete can be tried again.
  await askToDeleteOpenPage(page);
  await expect(page.getByRole('button', { name: 'Delete page', exact: true })).toBeEnabled();
});
