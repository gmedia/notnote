import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { pgAdminUrl } from './stack-config.ts';

async function switchToSubject(page: Page, subject: string): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await page.getByLabel('Stub user subject').fill(subject);
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  await expect(
    page.locator('[data-state="workspaces-empty"], #workspace-switcher').first(),
  ).toBeVisible();
}

async function createWorkspace(page: Page, name: string, slug: string): Promise<string> {
  const switcher = page.locator('#workspace-switcher');
  await expect(page.getByLabel('New workspace name')).toBeVisible();
  const prev = (await switcher.count()) === 1 ? await switcher.inputValue() : '';
  await page.getByLabel('New workspace name').fill(name);
  await page.getByLabel('New workspace slug').fill(slug);
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await expect(switcher).toBeVisible();
  await expect(switcher).not.toHaveValue(prev);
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

async function addTypedRow(
  p: Locator,
  name: string,
  priority: string,
  points: string,
  due: string,
): Promise<void> {
  await p.getByLabel('Row Name').fill(name);
  await p.getByLabel('Row Priority').fill(priority);
  await p.getByLabel('Row Points').fill(points);
  await p.getByLabel('Row DueDate').fill(due);
  await p.getByRole('button', { name: 'Add row', exact: true }).click();
}

test('typed database table uses listDatabases schema and exact filter/sort matrix', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  const workspaceIds: string[] = [];
  try {
    await switchToSubject(page, 'alice');
    const wsAId = await createWorkspace(page, `ws-typed-a-${runId}`, `ws-typed-a-${runId}`);
    workspaceIds.push(wsAId);
    await selectWorkspace(page, wsAId);

    const p = page.locator('section[aria-label="Databases"]');
    const table = p.locator('table[aria-label="Database rows"]');
    const dbSelect = p.locator('#database-select');
    const count = p.getByTestId('db-rows-count');
    const bodyRows = table.locator('tbody tr');
    const filterProp = p.getByLabel('Filter property');
    const filterOp = p.getByLabel('Filter operator');
    const filterVal = p.getByLabel('Filter value');
    const applyBtn = p.getByRole('button', { name: 'Apply filter and sort', exact: true });
    const colName = p.getByTestId('new-column-name');
    const colType = p.getByTestId('new-column-type');
    const headers = ['Name', 'Priority', 'Points', 'DueDate'];

    await p.getByLabel('New database title').fill(`Tasks ${runId}`);
    await expect(colType.locator('option')).toHaveCount(11);
    for (const [name, type] of [
      ['Priority', 'select'],
      ['Points', 'number'],
      ['DueDate', 'date'],
    ] as const) {
      await colName.fill(name);
      await colType.selectOption(type);
      await p.getByTestId('add-column-button').click();
    }
    await expect(p.getByTestId('pending-column')).toHaveText([
      'Priority (select)',
      'Points (number)',
      'DueDate (date)',
    ]);
    await colName.fill('Priority');
    await p.getByTestId('add-column-button').click();
    await expect(p.getByTestId('db-error')).toBeVisible();
    await expect(p.getByTestId('pending-column')).toHaveCount(3);
    await colName.fill('');

    await p.getByRole('button', { name: 'Create database', exact: true }).click();
    await expect(dbSelect).not.toHaveValue('');
    await expect(p.getByTestId('pending-column')).toHaveCount(0);
    await expect(p.getByTestId('db-error')).toHaveCount(0);
    const dsId = await dbSelect.inputValue();
    await expect(table.locator('th')).toHaveText(headers);

    await addTypedRow(p, 'RowAlpha', '', '3', '2026-04-10');
    await expect(count).toHaveText('1');
    await addTypedRow(p, 'RowBeta', 'High', '10', '2026-04-20');
    await expect(count).toHaveText('2');
    await expect(table).toContainText('RowAlpha');
    await expect(table).toContainText('RowBeta');

    await filterProp.selectOption('Points');
    await filterOp.selectOption('gte');
    await filterVal.fill('5');
    await applyBtn.click();
    await expect(count).toHaveText('1');
    await expect(table).toContainText('RowBeta');
    await expect(table).not.toContainText('RowAlpha');

    await filterProp.selectOption('Priority');
    await expect(filterOp).toHaveValue('eq');
    await filterOp.selectOption('is_empty');
    await expect(filterVal).toBeDisabled();
    await applyBtn.click();
    await expect(count).toHaveText('1');
    await expect(table).toContainText('RowAlpha');

    await filterProp.selectOption('');
    await p.getByLabel('Sort property').selectOption('Points');
    await p.getByLabel('Sort order').selectOption('desc');
    await applyBtn.click();
    await expect(count).toHaveText('2');
    await expect(bodyRows.nth(0)).toContainText('RowBeta');
    await expect(bodyRows.nth(1)).toContainText('RowAlpha');
    await expect(bodyRows.nth(0).locator('td[data-column="Points"]')).toHaveText('10');
    await expect(bodyRows.nth(1).locator('td[data-column="Points"]')).toHaveText('3');

    await filterProp.selectOption('DueDate');
    await filterOp.selectOption('gte');
    await filterVal.fill('2026-04-15');
    await applyBtn.click();
    await expect(count).toHaveText('1');
    await expect(table).toContainText('RowBeta');
    await expect(table).not.toContainText('RowAlpha');

    await filterProp.selectOption('');
    await p.getByLabel('Sort property').selectOption('');
    await applyBtn.click();
    await expect(count).toHaveText('2');

    await page.reload();
    await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
    await selectWorkspace(page, wsAId);
    await expect(dbSelect.locator(`option[value="${dsId}"]`)).toHaveCount(1);
    await dbSelect.selectOption(dsId);
    await expect(dbSelect).toHaveValue(dsId);
    await expect(count).toHaveText('2');
    await expect(table.locator('th')).toHaveText(headers);
    const alphaCells = table.locator('tbody tr', { hasText: 'RowAlpha' });
    await expect(alphaCells.locator('td[data-column="Points"]')).toHaveText('3');
    await expect(alphaCells.locator('td[data-column="DueDate"]')).toHaveText('2026-04-10');
    const betaCells = table.locator('tbody tr', { hasText: 'RowBeta' });
    await expect(betaCells.locator('td[data-column="Priority"]')).toHaveText('High');
    await expect(betaCells.locator('td[data-column="Points"]')).toHaveText('10');

    await p.getByLabel('Row Name').fill(`DraftSecret-${runId}`);
    const wsBId = await createWorkspace(page, `ws-typed-b-${runId}`, `ws-typed-b-${runId}`);
    workspaceIds.push(wsBId);
    await selectWorkspace(page, wsBId);
    await expect(dbSelect).toHaveValue('');
    await expect(dbSelect.locator(`option[value="${dsId}"]`)).toHaveCount(0);
    for (const col of headers.slice(1)) await expect(p).not.toContainText(col);
    await expect(page.getByLabel('Row Name')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(`DraftSecret-${runId}`);

    await page.getByLabel('Stub user subject').fill('bob');
    await page.getByRole('button', { name: 'Switch user', exact: true }).click();
    await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(`DraftSecret-${runId}`);
    await expect(page.locator('body')).not.toContainText('RowAlpha');
  } finally {
    try {
      for (const id of workspaceIds) await pool.query('DELETE FROM workspaces WHERE id = $1', [id]);
    } finally {
      await pool.end();
    }
  }
});

test('create rejects merged duplicates and retries failed post-create list refresh without duplicating', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  const workspaceIds: string[] = [];
  try {
    await switchToSubject(page, 'alice');
    const wsId = await createWorkspace(page, `ws-cr-${runId}`, `ws-cr-${runId}`);
    workspaceIds.push(wsId);
    await selectWorkspace(page, wsId);

    const p = page.locator('section[aria-label="Databases"]');
    const createBtn = p.getByRole('button', { name: 'Create database', exact: true });
    const retryBtn = p.getByRole('button', { name: 'Retry', exact: true });
    const createError = p.getByTestId('create-error');
    const dbSelect = p.locator('#database-select');
    const routePattern = `**/v1/workspaces/${wsId}/databases`;
    let postCount = 0;
    let failedLists = 0;
    let listsToFail = 0;
    await page.route(routePattern, async (route) => {
      if (route.request().method() === 'POST') postCount += 1;
      else if (listsToFail > 0) {
        listsToFail -= 1;
        failedLists += 1;
        return route.fulfill({ status: 503, json: { error: { message: 'list unavailable' } } });
      }
      return route.continue();
    });

    await p.getByLabel('New database title').fill(`Retry ${runId}`);
    await p.getByTestId('new-column-name').fill('Foo');
    await p.getByTestId('add-column-button').click();
    for (const dup of ['Foo', 'Name']) {
      await p.getByLabel('Text property name').fill(dup);
      await createBtn.click();
      await expect(createError).toHaveText(`Duplicate column name: ${dup}`);
      expect(postCount).toBe(0);
      await expect(p.getByTestId('pending-column')).toHaveCount(1);
    }

    await p.getByLabel('Text property name').fill('Extra');
    listsToFail = 2;
    await createBtn.click();
    const partialMsg = 'Database created, but refreshing list failed. Retry loading databases.';
    await expect(createError).toHaveText(partialMsg);
    expect(postCount).toBe(1);
    await expect(createBtn).toBeDisabled();
    await expect(dbSelect).toHaveValue('');

    await retryBtn.click();
    await expect.poll(() => failedLists).toBe(2);
    await expect(retryBtn).toBeEnabled();
    await expect(createError).toHaveText(partialMsg);
    await expect(createBtn).toBeDisabled();
    await expect(p.getByLabel('New database title')).toHaveValue(`Retry ${runId}`);
    await expect(p.getByLabel('Text property name')).toHaveValue('Extra');
    await expect(p.getByTestId('pending-column')).toHaveText('Foo (text)');

    await retryBtn.click();
    await expect(createError).toHaveCount(0);
    await expect(p.getByTestId('db-error')).toHaveCount(0);
    await expect(createBtn).toBeEnabled();
    await expect(dbSelect).not.toHaveValue('');
    const dsId = await dbSelect.inputValue();
    expect(new URL(page.url()).searchParams.get('db')).toBe(dsId);
    await expect(p.locator('table[aria-label="Database rows"] th')).toHaveText([
      'Name',
      'Extra',
      'Foo',
    ]);
    await expect(p.getByLabel('New database title')).toHaveValue('');
    await expect(p.getByLabel('Text property name')).toHaveValue('');
    await expect(p.getByTestId('new-column-name')).toHaveValue('');
    await expect(p.getByTestId('pending-column')).toHaveCount(0);
    expect(postCount).toBe(1);
  } finally {
    try {
      for (const id of workspaceIds) await pool.query('DELETE FROM workspaces WHERE id = $1', [id]);
    } finally {
      await pool.end();
    }
  }
});
