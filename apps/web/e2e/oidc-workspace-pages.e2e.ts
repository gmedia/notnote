import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function createWorkspace(page: Page, name: string, slug: string): Promise<string> {
  const switcher = page.locator('#workspace-switcher');
  await expect(page.getByLabel('New workspace name')).toBeVisible();
  const previousValue = (await switcher.count()) === 1 ? await switcher.inputValue() : '';
  await page.getByLabel('New workspace name').fill(name);
  await page.getByLabel('New workspace slug').fill(slug);
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await expect(switcher).toBeVisible();
  await expect(switcher).not.toHaveValue(previousValue);
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
  await expect(page.locator('[data-state="mutation-error"]')).toHaveCount(0);
  return switcher.inputValue();
}

async function createPageAtRoot(page: Page, title: string): Promise<string> {
  const selected = page.locator('[role="treeitem"][aria-selected="true"]');
  const previousId =
    (await selected.count()) === 1 ? await selected.getAttribute('data-page-id') : null;
  await expect(page.locator('#create-page-parent')).toBeVisible();
  await page.locator('#create-page-parent').selectOption('');
  await page.getByLabel('New page title').fill(title);
  await page.getByRole('button', { name: 'Create page', exact: true }).click();
  const createdSelector =
    previousId === null
      ? '[role="treeitem"][aria-selected="true"]'
      : `[role="treeitem"][aria-selected="true"]:not([data-page-id="${previousId}"])`;
  const createdItem = page.locator(createdSelector);
  await expect(createdItem).toHaveCount(1);
  await expect(createdItem.locator('.nn-page-label')).toHaveText(title);
  await expect(page.getByLabel('New page title')).toHaveValue('');
  await expect(page.locator('[data-state="mutation-error"]')).toHaveCount(0);
  const pageId = await createdItem.getAttribute('data-page-id');
  if (pageId === null || pageId === '') {
    throw new Error('Created page treeitem is missing data-page-id');
  }
  return pageId;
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

test('OIDC stub login, page CRUD in workspace A and reload persistence', async ({
  page,
  request,
}) => {
  const runId = randomBytes(4).toString('hex');
  const parentTitle = `Target Parent ${runId}`;
  const originalTitle = `Draft Page ${runId}`;
  const renamedTitle = `Renamed Page ${runId}`;

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await expect(page.getByLabel('Stub user subject')).toHaveValue('alice');
  await page.getByLabel('Stub user subject').fill('alice');
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await expect(page.locator('[data-state="workspaces-empty"]')).toBeVisible();

  const workspaceAId = await createWorkspace(page, 'Workspace A', `ws-a-t1-${runId}`);
  const workspaceBId = await createWorkspace(page, 'Workspace B', `ws-b-t1-${runId}`);
  expect(workspaceBId).not.toBe(workspaceAId);

  await page.locator('#workspace-switcher').selectOption(workspaceAId);
  await expect(page.locator('#workspace-switcher')).toHaveValue(workspaceAId);
  await expect(page.locator('[data-state="pages-empty"]')).toBeVisible();

  const parentPageId = await createPageAtRoot(page, parentTitle);
  const childPageId = await createPageAtRoot(page, originalTitle);
  expect(childPageId).not.toBe(parentPageId);

  await expect(page.getByLabel('Rename selected page')).toHaveValue(originalTitle);
  await page.getByLabel('Rename selected page').fill(renamedTitle);
  await page.getByRole('button', { name: 'Rename', exact: true }).click();
  await expect(page.locator(`#treeitem-${childPageId} .nn-page-label`)).toHaveText(renamedTitle);
  await expect(page.getByRole('tree').getByText(originalTitle, { exact: true })).toHaveCount(0);

  await expect(page.getByLabel('Move selected page under')).toBeVisible();
  await page.getByLabel('Move selected page under').selectOption(parentPageId);
  await page.getByRole('button', { name: 'Move', exact: true }).click();

  const parentItem = page.locator(`#treeitem-${parentPageId}`);
  const movedChild = page.locator(
    `#treeitem-${parentPageId} > [role="group"] > #treeitem-${childPageId}`,
  );
  await expect(movedChild).toHaveCount(1);
  await expect(parentItem).toHaveAttribute('aria-expanded', 'true');
  await expect(movedChild.locator('.nn-page-label')).toHaveText(renamedTitle);
  await expect(page.locator('[data-state="mutation-error"]')).toHaveCount(0);

  const pagesBeforeReload = await listWorkspacePages(request, workspaceAId, 'alice');
  const movedDto = pagesBeforeReload.find((entry) => entry['id'] === childPageId);
  expect(movedDto).toBeDefined();
  expect(movedDto?.['title']).toBe(renamedTitle);
  expect(movedDto?.['parentId']).toBe(parentPageId);

  await page.reload();
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await expect(page.getByLabel('Stub user subject')).toHaveValue('alice');
  const switcherAfterReload = page.locator('#workspace-switcher');
  await expect(switcherAfterReload).toBeVisible();
  await switcherAfterReload.selectOption(workspaceAId);
  await expect(switcherAfterReload).toHaveValue(workspaceAId);

  await expect(parentItem).toBeVisible();
  await expect(parentItem).toHaveAttribute('aria-expanded', 'false');
  await parentItem.getByRole('button', { name: 'Expand node', exact: true }).click();
  await expect(parentItem).toHaveAttribute('aria-expanded', 'true');
  await expect(movedChild).toHaveCount(1);
  await expect(movedChild.locator('.nn-page-label')).toHaveText(renamedTitle);
  await expect(page.getByRole('tree').getByText(originalTitle, { exact: true })).toHaveCount(0);
  await expect(page.locator('[data-state="mutation-error"]')).toHaveCount(0);
});

test('switching to workspace B hides workspace A page', async ({ page, request }) => {
  const runId = randomBytes(4).toString('hex');
  const aOnlyTitle = `A-only page ${runId}`;

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await page.getByLabel('Stub user subject').fill('bob');
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await expect(page.getByLabel('Stub user subject')).toHaveValue('bob');
  await expect(page.locator('[data-state="workspaces-empty"]')).toBeVisible();

  const workspaceAId = await createWorkspace(page, 'Workspace A', `ws-a-t2-${runId}`);
  const workspaceBId = await createWorkspace(page, 'Workspace B', `ws-b-t2-${runId}`);
  expect(workspaceBId).not.toBe(workspaceAId);

  await page.locator('#workspace-switcher').selectOption({ label: 'Workspace A' });
  await expect(page.locator('#workspace-switcher')).toHaveValue(workspaceAId);
  await expect(page.locator('[data-state="pages-empty"]')).toBeVisible();

  await page.getByLabel('New page title').fill(aOnlyTitle);
  await page.getByRole('button', { name: 'Create page', exact: true }).click();
  await expect(page.locator('.nn-page-label', { hasText: aOnlyTitle })).toBeVisible();
  await expect(page.locator('[data-state="mutation-error"]')).toHaveCount(0);

  await page.locator('#workspace-switcher').selectOption({ label: 'Workspace B' });
  await expect(page.locator('#workspace-switcher')).toHaveValue(workspaceBId);
  await expect(page.locator('[data-state="pages-empty"]')).toBeVisible();
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);
  await expect(page.locator('[role="tree"]')).toHaveCount(0);
  await expect(page.getByText(aOnlyTitle, { exact: true })).toHaveCount(0);

  const pagesInB = await listWorkspacePages(request, workspaceBId, 'bob');
  expect(pagesInB).toHaveLength(0);
});
