import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { pgAdminUrl } from './stack-config.ts';

async function switchToAlice(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await page.getByLabel('Stub user subject').fill('alice');
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  await expect(
    page.locator('[data-state="workspaces-empty"], #workspace-switcher').first(),
  ).toBeVisible();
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

async function selectWorkspace(page: Page, workspaceId: string): Promise<void> {
  const switcher = page.locator('#workspace-switcher');
  await expect(switcher).toBeVisible();
  await switcher.selectOption(workspaceId);
  await expect(switcher).toHaveValue(workspaceId);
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

test('database table create, add rows, filter, sort, and reload flow', async ({
  page,
  request,
}) => {
  const runId = randomBytes(4).toString('hex');
  const workspaceName = `ws-db-${runId}`;
  await switchToAlice(page);
  const wsId = await createWorkspace(page, workspaceName, workspaceName);
  aliceWorkspaceToClean = wsId;
  await selectWorkspace(page, wsId);
  const panel = page.locator('section[aria-label="Databases"]');
  const rowsTable = panel.locator('table[aria-label="Database rows"]');
  await expect(panel).toBeVisible();
  await expect(panel.locator('#database-select')).toBeVisible();
  await panel.getByLabel('New database title').fill(`Tasks ${runId}`);
  await panel.getByLabel('Text property name').fill('Notes');
  await panel.getByLabel('Number property name').fill('Score');
  await panel.getByLabel('Checkbox property name').fill('Done');
  await panel.getByRole('button', { name: 'Create database', exact: true }).click();
  await expect(panel.locator('#database-select')).not.toHaveValue('');
  await expect(panel.locator('[data-testid="db-error"]')).toHaveCount(0);
  expect(page.url()).toContain('db=');
  const dsId = await panel.locator('#database-select').inputValue();
  expect(dsId).not.toBe('');
  expect(new URL(page.url()).searchParams.get('db')).toBe(dsId);
  await panel.getByRole('button', { name: 'Add row', exact: true }).click();
  await expect(panel.getByTestId('db-error')).toBeVisible();
  await expect(panel.getByTestId('db-rows-count')).toHaveText('0');
  await panel.getByLabel('Row Name').fill(`Alpha ${runId}`);
  await panel.getByLabel('Row Notes').fill('%_ literal note');
  await panel.getByLabel('Row Score').fill('2');
  await panel.getByRole('button', { name: 'Add row', exact: true }).click();
  await expect(panel.getByTestId('db-rows-count')).toHaveText('1');
  await expect(panel.locator('[data-testid="db-error"]')).toHaveCount(0);
  await panel.getByLabel('Row Name').fill(`Beta ${runId}`);
  await panel.getByLabel('Row Notes').fill('plain note');
  await panel.getByLabel('Row Score').fill('10');
  await panel.getByLabel('Row Done').check();
  await panel.getByRole('button', { name: 'Add row', exact: true }).click();
  await expect(panel.getByTestId('db-rows-count')).toHaveText('2');
  await panel.getByLabel('Filter property').selectOption('Score');
  await panel.getByLabel('Filter operator').selectOption('gt');
  await panel.getByLabel('Filter value').fill('2');
  await panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  await expect(panel.getByTestId('db-rows-count')).toHaveText('1');
  await expect(rowsTable).toContainText(`Beta ${runId}`);
  await expect(rowsTable).not.toContainText(`Alpha ${runId}`);
  await panel.getByLabel('Filter property').selectOption('Notes');
  await expect(panel.getByLabel('Filter operator')).toHaveValue('eq');
  await panel.getByLabel('Filter operator').selectOption('contains');
  await panel.getByLabel('Filter value').fill('%_');
  await panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  await expect(panel.getByTestId('db-rows-count')).toHaveText('1');
  await expect(rowsTable).toContainText(`Alpha ${runId}`);
  await expect(rowsTable).not.toContainText(`Beta ${runId}`);
  await panel.getByLabel('Filter property').selectOption('');
  await panel.getByLabel('Sort property').selectOption('Name');
  await panel.getByLabel('Sort order').selectOption('desc');
  await panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  await expect(panel.getByTestId('db-rows-count')).toHaveText('2');
  const bodyRows = rowsTable.locator('tbody tr');
  await expect(bodyRows).toHaveCount(2);
  await expect(bodyRows.nth(0)).toContainText(`Beta ${runId}`);
  await expect(bodyRows.nth(1)).toContainText(`Alpha ${runId}`);
  await expect(panel.locator('[data-testid="db-error"]')).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await selectWorkspace(page, wsId);
  await expect(page.locator('select[aria-label="Select database"]')).not.toHaveValue('');
  await expect(panel.locator('#database-select')).toHaveValue(dsId);
  await expect(panel.getByTestId('db-rows-count')).toHaveText('2');
  await expect(rowsTable).toContainText(`Alpha ${runId}`);
  await expect(rowsTable).toContainText(`Beta ${runId}`);
  await expect(panel.locator('[data-testid="db-error"]')).toHaveCount(0);
  const dsNow = await panel.locator('#database-select').inputValue();
  const rowsUrl = `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsNow)}/rows`;
  const headers = { authorization: 'Bearer stub:alice' };
  for (const [value, expectedCount] of [
    ['10', 0],
    ['2', 1],
  ] as const) {
    const q = new URLSearchParams({ filterProp: 'Score', op: 'gt', value }).toString();
    const resp = await request.get(`${rowsUrl}?${q}`, { headers });
    expect(resp.ok()).toBe(true);
    expect(((await resp.json()) as { rows: unknown[] }).rows.length).toBe(expectedCount);
  }
});
