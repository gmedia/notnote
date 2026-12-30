import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { pgAdminUrl } from './stack-config.ts';
import {
  chooseWorkspace,
  expectOtherWorkspace,
  expectWorkspace,
  openDatabases,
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
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
  await expect(page.locator('[data-state="mutation-error"]')).toHaveCount(0);
  return selectedWorkspaceId(page);
}

async function selectWorkspace(page: Page, workspaceId: string): Promise<void> {
  const switcher = page.locator('#workspace-switcher');
  await expect(switcher).toBeVisible();
  await chooseWorkspace(page, workspaceId);
  await expectWorkspace(page, workspaceId);
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
}

async function createDbUi(
  panel: Locator,
  title: string,
  text: string,
  num: string,
): Promise<string> {
  const sel = panel.locator('#database-select');
  const prev = await sel.inputValue();
  await panel.getByLabel('New database title').fill(title);
  await panel.getByLabel('Text property name').fill(text);
  await panel.getByLabel('Number property name').fill(num);
  await panel.getByRole('button', { name: 'Create database', exact: true }).click();
  await expect(sel).not.toHaveValue(prev);
  await expect(panel.getByRole('button', { name: 'Create database', exact: true })).toBeEnabled();
  await expect(panel.getByLabel('New database title')).toHaveValue('');
  return sel.inputValue();
}

async function openWorkspace(page: Page, prefix: string): Promise<string> {
  const slug = `${prefix}-${randomBytes(4).toString('hex')}`;
  await switchToAlice(page);
  const wsId = await createWorkspace(page, slug, slug);
  aliceWorkspaceToClean = wsId;
  await selectWorkspace(page, wsId);
  await openDatabases(page);
  return wsId;
}

function cellOf(table: Locator, rowTitle: string, column: string): Locator {
  return table.locator('tbody tr', { hasText: rowTitle }).locator(`td[data-column="${column}"]`);
}

function addColumnUi(panel: Locator) {
  return {
    name: panel.getByTestId('add-existing-column-name'),
    type: panel.getByTestId('add-existing-column-type'),
    submit: panel.getByTestId('add-existing-column-submit'),
    error: panel.getByTestId('add-existing-column-error'),
    header: (label: string) =>
      panel.locator('table[aria-label="Database rows"] th').getByText(label, { exact: true }),
  };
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

test('add a column to an existing database, use it, and keep it after reload', async ({ page }) => {
  const wsId = await openWorkspace(page, 'ws-col');
  const panel = page.locator('section[aria-label="Databases"]');
  const table = panel.locator('table[aria-label="Database rows"]');
  const select = panel.locator('#database-select');
  const count = panel.getByTestId('db-rows-count');
  const addRow = panel.getByRole('button', { name: 'Add row', exact: true });
  const column = addColumnUi(panel);

  const otherDs = await createDbUi(panel, 'Other', '', '');
  const dsId = await createDbUi(panel, 'Tasks', 'Notes', 'Score');
  await panel.getByLabel('Row Name').fill('First row');
  await addRow.click();
  await expect(count).toHaveText('1');
  await expect(column.header('NewStatusCol')).toHaveCount(0);
  await expect(column.type.locator('option[value="status"]')).toHaveCount(1);
  await expect(column.type.locator('option')).toHaveCount(11);
  await expect(column.type.locator('option[value="title"]')).toBeDisabled();

  await column.name.fill('  NewStatusCol  ');
  await column.type.selectOption('status');
  await column.submit.click();
  await expect(column.header('NewStatusCol')).toBeVisible();
  await expect(panel.getByLabel('Row NewStatusCol')).toBeVisible();
  await expect(column.name).toHaveValue('');
  await expect(column.error).toHaveCount(0);
  await expect(count).toHaveText('1');

  await panel.getByLabel('Row Name').fill('Second row');
  await panel.getByLabel('Row NewStatusCol').fill('ActiveVal');
  await addRow.click();
  await expect(count).toHaveText('2');
  await expect(cellOf(table, 'Second row', 'NewStatusCol')).toHaveText('ActiveVal');
  await expect(cellOf(table, 'First row', 'NewStatusCol')).toHaveText('');

  await page.reload();
  await selectWorkspace(page, wsId);
  await expect(select).toHaveValue(dsId);
  await expect(column.header('NewStatusCol')).toBeVisible();
  await expect(panel.getByLabel('Row NewStatusCol')).toBeVisible();
  await expect(cellOf(table, 'Second row', 'NewStatusCol')).toHaveText('ActiveVal');

  await column.name.fill('NewStatusCol');
  await column.submit.click();
  await expect(column.error).toHaveAttribute('role', 'alert');
  await expect(column.error).toHaveText('Column name already exists');
  await expect(column.name).toHaveValue('NewStatusCol');
  await expect(column.header('NewStatusCol')).toHaveCount(1);

  await select.selectOption(otherDs);
  await expect(column.name).toHaveValue('');
  await expect(column.error).toHaveCount(0);
  await expect(column.header('NewStatusCol')).toHaveCount(0);
  await expect(panel.getByTestId('db-error')).toHaveCount(0);
});

test('server conflicts, filters, and multi_select on added columns', async ({ page, request }) => {
  const wsId = await openWorkspace(page, 'ws-colx');
  const panel = page.locator('section[aria-label="Databases"]');
  const table = panel.locator('table[aria-label="Database rows"]');
  const count = panel.getByTestId('db-rows-count');
  const addRow = panel.getByRole('button', { name: 'Add row', exact: true });
  const apply = panel.getByRole('button', { name: 'Apply filter and sort', exact: true });
  const column = addColumnUi(panel);
  const dsId = await createDbUi(panel, 'Tasks', 'Notes', '');
  for (const title of ['Keep me', 'Hide me']) {
    await panel.getByLabel('Row Name').fill(title);
    await panel.getByLabel('Row Notes').fill(title);
    await addRow.click();
    await expect(table).toContainText(title);
  }

  const elsewhere = await request.post(
    `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/properties`,
    {
      headers: { authorization: 'Bearer stub:alice' },
      data: { name: 'Elsewhere', type: 'text' },
    },
  );
  expect(elsewhere.status()).toBe(201);
  await column.name.fill('Elsewhere');
  await column.submit.click();
  await expect(column.error).toHaveText('Property name already exists in data source');
  await expect(column.name).toHaveValue('Elsewhere');
  await expect(column.header('Elsewhere')).toHaveCount(0);

  await panel.getByLabel('Filter property').selectOption('Notes');
  await panel.getByLabel('Filter value').fill('Keep me');
  await apply.click();
  await expect(count).toHaveText('1');
  await column.name.fill('Tags');
  await column.type.selectOption('multi_select');
  await column.submit.click();
  await expect(column.header('Tags')).toBeVisible();
  await expect(column.header('Elsewhere')).toBeVisible();
  await expect(column.error).toHaveCount(0);
  await expect(count).toHaveText('1');
  await expect(table).not.toContainText('Hide me');

  await panel.getByLabel('Filter property').selectOption('');
  await apply.click();
  await expect(count).toHaveText('2');
  await panel.getByLabel('Row Name').fill('Tagged');
  await panel.getByLabel('Row Tags').fill('red, blue, red,');
  await addRow.click();
  await expect(count).toHaveText('3');
  await expect(cellOf(table, 'Tagged', 'Tags')).toHaveText('red, blue');
  await expect(panel.getByLabel('Filter property').locator('option[value="Tags"]')).toHaveCount(1);

  await column.name.fill('State');
  await column.type.selectOption('status');
  await column.submit.click();
  await expect(column.header('State')).toBeVisible();
  await panel.getByLabel('Filter property').selectOption('State');
  await expect(panel.getByLabel('Filter operator').locator('option')).toHaveText([
    'equals',
    'does not equal',
    'is empty',
    'is not empty',
  ]);
  await panel.getByLabel('Filter value').fill('nothing');
  await apply.click();
  await expect(count).toHaveText('0');
  await expect(panel.getByTestId('db-error')).toHaveCount(0);
});

test('a slow add-column response does not leak onto another database', async ({ page }) => {
  await openWorkspace(page, 'ws-colr');
  const panel = page.locator('section[aria-label="Databases"]');
  const select = panel.locator('#database-select');
  const count = panel.getByTestId('db-rows-count');
  const column = addColumnUi(panel);
  const dsB = await createDbUi(panel, 'B', '', '');
  const dsA = await createDbUi(panel, 'A', '', '');
  await panel.getByLabel('Row Name').fill('Only in A');
  await panel.getByRole('button', { name: 'Add row', exact: true }).click();
  await expect(count).toHaveText('1');

  const gates: Array<() => void> = [];
  await page.route(`**/data-sources/${dsA}/properties`, async (route) => {
    await new Promise<void>((resolve) => gates.push(resolve));
    const { name } = route.request().postDataJSON() as { name: string };
    if (name !== 'FailCol') return route.continue();
    return route.fulfill({
      status: 409,
      json: { error: { code: 'property_name_conflict', message: 'Late failure' } },
    });
  });

  async function submitOnAThenDraftOnB(name: string): Promise<void> {
    await column.name.fill(name);
    await column.submit.click();
    await expect.poll(() => gates.length).toBe(1);
    await expect(column.submit).toBeDisabled();
    await select.selectOption(dsB);
    await expect(column.name).toHaveValue('');
    await expect(column.submit).toBeEnabled();
    await expect(count).toHaveText('0');
    await column.name.fill('DraftB');
  }

  async function expectUntouchedB(): Promise<void> {
    await page.waitForTimeout(300);
    await expect(column.name).toHaveValue('DraftB');
    await expect(column.header('LateCol')).toHaveCount(0);
    await expect(column.error).toHaveCount(0);
    await expect(count).toHaveText('0');
  }

  await submitOnAThenDraftOnB('LateCol');
  const refreshed = page.waitForResponse(
    (r) => r.request().method() === 'GET' && r.url().endsWith('/databases'),
  );
  gates.pop()?.();
  await (await refreshed).finished();
  await expectUntouchedB();

  await select.selectOption(dsA);
  await expect(column.header('LateCol')).toBeVisible();
  await expect(column.submit).toBeEnabled();
  await expect(column.name).toHaveValue('');
  await expect(count).toHaveText('1');

  await submitOnAThenDraftOnB('FailCol');
  const failed = page.waitForResponse((r) => r.status() === 409);
  gates.pop()?.();
  await (await failed).finished();
  await expectUntouchedB();

  await select.selectOption(dsA);
  await expect(column.submit).toBeEnabled();
  await expect(column.header('FailCol')).toHaveCount(0);
});
