import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { pgAdminUrl } from './stack-config.ts';
import {
  chooseWorkspace,
  closeDialog,
  expectOtherWorkspace,
  expectWorkspace,
  openSettings,
  openWorkspaceForm,
  selectedWorkspaceId,
  switchStubUser,
} from './shell-helpers.ts';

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
  aliceWorkspaceToClean = await selectedWorkspaceId(page);
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
  await expect(page.locator('[data-state="mutation-error"]')).toHaveCount(0);
  return aliceWorkspaceToClean;
}

async function selectWorkspace(page: Page, workspaceId: string): Promise<void> {
  const switcher = page.locator('#workspace-switcher');
  await expect(switcher).toBeVisible();
  await chooseWorkspace(page, workspaceId);
  await expectWorkspace(page, workspaceId);
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
}

let aliceWorkspaceToClean = '';

test.afterEach(async () => {
  if (aliceWorkspaceToClean === '') return;
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    await pool.query('DELETE FROM memberships WHERE workspace_id = $1', [aliceWorkspaceToClean]);
  } finally {
    await pool.end();
    aliceWorkspaceToClean = '';
  }
});

test('synthetic Notion import shows up-front disclosure, fidelity report, and imported page', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const slug = `ws-import-${runId}`;
  await switchToAlice(page);
  const wsId = await createWorkspace(page, slug, slug);
  aliceWorkspaceToClean = wsId;
  await selectWorkspace(page, wsId);

  await openSettings(page);
  const panel = page.locator('section[aria-label="Import Notion"]');
  await expect(panel).toBeVisible();
  const notice = page.getByTestId('import-unmigratable-notice');
  await expect(notice).toBeVisible();
  for (const category of ['page history', 'permissions', 'backlinks', 'notifications']) {
    await expect(notice).toContainText(category);
  }
  await expect(page.getByTestId('import-status')).toHaveAttribute('data-state', 'idle');
  await expect(page.getByTestId('import-fidelity-report')).toHaveCount(0);

  const importResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && response.url().endsWith('/imports/synthetic'),
  );
  await page.getByTestId('import-sample-button').click();
  expect((await importResponse).status()).toBe(201);

  await expect(page.getByTestId('import-fidelity-report')).toBeVisible();
  await expect(page.getByTestId('import-status')).toHaveAttribute('data-state', 'success');
  await expect(page.getByTestId('import-error')).toHaveCount(0);
  await expect(notice).toBeVisible();

  const expectedText: Record<string, string> = {
    'fidelity-pagesTotal': '1',
    'fidelity-pagesImported': '1',
    'fidelity-blocksTotal': '10',
    'fidelity-blocksNative': '8',
    'fidelity-blocksPlaceholder': '2',
    'fidelity-linksTotal': '1',
    'fidelity-linksResolved': '1',
    'fidelity-relationsTotal': '0',
    'fidelity-relationsValid': '0',
    'fidelity-pageCoverage': '1',
    'fidelity-nativeBlockCoverage': '0.8',
    'fidelity-placeholderRate': '0.2',
    'fidelity-linkResolution': '1',
    'fidelity-relationIntegrity': '1',
  };
  for (const [testId, text] of Object.entries(expectedText)) {
    await expect(page.getByTestId(testId)).toHaveText(text);
  }

  const unsupported = page.getByTestId('fidelity-unsupported');
  await expect(unsupported).toContainText('callout');
  await expect(unsupported).toContainText('to_do');
  await expect(unsupported.locator('li')).toHaveText(['callout', 'to_do']);
  const generatedAt = (await page.getByTestId('fidelity-generated-at').textContent())?.trim() ?? '';
  expect(generatedAt.length).toBeGreaterThan(0);
  expect(Number.isNaN(Date.parse(generatedAt))).toBe(false);

  await closeDialog(page);
  const pagesSection = page.locator('section[aria-label="Pages"]');
  const importedItem = pagesSection
    .locator('[role="treeitem"]')
    .filter({ hasText: 'Synthetic launch plan' });
  await expect(importedItem).toHaveCount(1, { timeout: 15_000 });
  await expect(importedItem).toBeVisible({ timeout: 15_000 });
  await importedItem.click();
  await expect(importedItem).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('section[aria-label="Page content"]')).toBeVisible();
});
