import { expect, test } from '@playwright/test';
import type { Locator, Page, Request } from '@playwright/test';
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

async function addColumnUi(panel: Locator, name: string, type: string): Promise<void> {
  await panel.getByTestId('new-column-name').fill(name);
  await panel.getByTestId('new-column-type').selectOption(type);
  await panel.getByTestId('add-column-button').click();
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

test('typed table columns, typed rows, exact filter matrix, numeric sort, and persistence', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const workspaceName = `ws-dbt-${runId}`;
  await switchToAlice(page);
  const wsId = await createWorkspace(page, workspaceName, workspaceName);
  aliceWorkspaceToClean = wsId;
  await selectWorkspace(page, wsId);

  const panel = page.locator('section[aria-label="Databases"]');
  const rowsTable = panel.locator('table[aria-label="Database rows"]');
  const bodyRows = rowsTable.locator('tbody tr');
  const count = panel.getByTestId('db-rows-count');
  const errBox = panel.getByTestId('db-error');
  const sel = panel.locator('#database-select');
  const applyBtn = panel.getByRole('button', { name: 'Apply filter and sort', exact: true });
  await expect(panel).toBeVisible();
  await expect(sel).toBeVisible();

  await panel.getByLabel('New database title').fill(`Typed Tasks ${runId}`);
  await expect(panel.getByTestId('new-column-type').locator('option')).toHaveText([
    'title',
    'text',
    'number',
    'checkbox',
    'select',
    'multi_select',
    'status',
    'date',
    'url',
    'email',
    'phone',
  ]);

  await addColumnUi(panel, 'Priority', 'select');
  await addColumnUi(panel, 'Points', 'number');
  await addColumnUi(panel, 'DueDate', 'date');
  await expect(panel.getByTestId('pending-column')).toHaveCount(3);
  await expect(panel.locator('[data-testid="pending-column"][data-name="Priority"]')).toHaveText(
    'Priority (select)',
  );
  await expect(panel.locator('[data-testid="pending-column"][data-name="Points"]')).toHaveText(
    'Points (number)',
  );
  await expect(panel.locator('[data-testid="pending-column"][data-name="DueDate"]')).toHaveText(
    'DueDate (date)',
  );

  await addColumnUi(panel, 'Priority', 'select');
  await expect(errBox).toBeVisible();
  await expect(panel.getByTestId('pending-column')).toHaveCount(3);

  const prevDs = await sel.inputValue();
  await panel.getByRole('button', { name: 'Create database', exact: true }).click();
  await expect(sel).not.toHaveValue(prevDs);
  await expect(sel).not.toHaveValue('');
  const dsId = await sel.inputValue();
  expect(page.url()).toContain(`db=${encodeURIComponent(dsId)}`);
  await expect(panel.getByTestId('pending-column')).toHaveCount(0);
  await expect(errBox).toHaveCount(0);
  for (const col of ['Name', 'Priority', 'Points', 'DueDate']) {
    await expect(rowsTable.locator('thead th', { hasText: col })).toHaveCount(1);
  }
  await expect(panel.getByLabel('Row DueDate')).toHaveAttribute('type', 'date');
  await expect(panel.getByLabel('Row Points')).toHaveAttribute('type', 'number');

  await panel.getByLabel('Row Name').fill('Alpha');
  await panel.getByLabel('Row Priority').fill('High');
  await panel.getByLabel('Row Points').fill('3');
  await panel.getByLabel('Row DueDate').fill('2026-04-10');
  await panel.getByRole('button', { name: 'Add row', exact: true }).click();
  await expect(count).toHaveText('1');
  await expect(errBox).toHaveCount(0);

  await panel.getByLabel('Row Name').fill('Beta');
  await panel.getByLabel('Row Priority').fill('Low');
  await panel.getByLabel('Row Points').fill('10');
  await panel.getByLabel('Row DueDate').fill('2026-04-20');
  await panel.getByRole('button', { name: 'Add row', exact: true }).click();
  await expect(count).toHaveText('2');
  await expect(errBox).toHaveCount(0);
  await expect(bodyRows).toHaveCount(2);
  await expect(rowsTable).toContainText('Alpha');
  await expect(rowsTable).toContainText('Beta');
  await expect(rowsTable).toContainText('2026-04-10');
  await expect(rowsTable).toContainText('2026-04-20');

  await panel.getByLabel('Filter property').selectOption('Points');
  await panel.getByLabel('Filter operator').selectOption('gte');
  await panel.getByLabel('Filter value').fill('5');
  await applyBtn.click();
  await expect(count).toHaveText('1');
  await expect(bodyRows).toHaveCount(1);
  await expect(rowsTable).toContainText('Beta');
  await expect(rowsTable).not.toContainText('Alpha');
  await expect(errBox).toHaveCount(0);

  await panel.getByLabel('Filter property').selectOption('');
  await applyBtn.click();
  await expect(count).toHaveText('2');
  await expect(rowsTable).toContainText('Alpha');
  await expect(rowsTable).toContainText('Beta');

  await expect(panel.getByLabel('Sort property').locator('option[value="Points"]')).toHaveCount(1);
  await expect(panel.getByLabel('Sort property').locator('option[value="Priority"]')).toHaveCount(
    0,
  );
  await expect(panel.getByLabel('Sort property').locator('option[value="DueDate"]')).toHaveCount(0);
  await panel.getByLabel('Sort property').selectOption('Points');
  await panel.getByLabel('Sort order').selectOption('desc');
  await applyBtn.click();
  await expect(count).toHaveText('2');
  await expect(bodyRows).toHaveCount(2);
  await expect(bodyRows.nth(0)).toContainText('Beta');
  await expect(bodyRows.nth(0).locator('td[data-column="Points"]')).toHaveText('10');
  await expect(bodyRows.nth(1)).toContainText('Alpha');
  await expect(bodyRows.nth(1).locator('td[data-column="Points"]')).toHaveText('3');

  await panel.getByLabel('Filter property').selectOption('Name');
  await panel.getByLabel('Filter operator').selectOption('contains');
  await expect(panel.getByLabel('Filter operator')).toHaveValue('contains');
  await panel.getByLabel('Filter property').selectOption('DueDate');
  await expect(panel.getByLabel('Filter operator')).toHaveValue('eq');
  await panel.getByLabel('Filter operator').selectOption('gte');
  await panel.getByLabel('Filter value').fill('2026-04-15');
  await applyBtn.click();
  await expect(count).toHaveText('1');
  await expect(rowsTable).toContainText('Beta');
  await expect(rowsTable).not.toContainText('Alpha');
  await expect(errBox).toHaveCount(0);

  await panel.getByLabel('Filter property').selectOption('Priority');
  await panel.getByLabel('Filter operator').selectOption('is_empty');
  await expect(panel.getByLabel('Filter value')).toBeDisabled();
  await applyBtn.click();
  await expect(count).toHaveText('0');
  await expect(errBox).toHaveCount(0);

  await panel.getByLabel('Filter property').selectOption('Name');
  await panel.getByLabel('Filter operator').selectOption('starts_with');
  await panel.getByLabel('Filter value').fill('');
  let rowsRequests = 0;
  const onRequest = (req: Request): void => {
    if (req.method() === 'GET' && req.url().includes('/rows')) rowsRequests += 1;
  };
  page.on('request', onRequest);
  try {
    await applyBtn.click();
    await expect(errBox).toBeVisible();
    await expect(count).toHaveText('0');
  } finally {
    page.off('request', onRequest);
  }
  expect(rowsRequests).toBe(0);

  await panel.getByLabel('Filter property').selectOption('');
  await applyBtn.click();
  await expect(count).toHaveText('2');
  await expect(errBox).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await selectWorkspace(page, wsId);
  await expect(page.locator('select[aria-label="Select database"]')).not.toHaveValue('');
  await expect(panel.locator('#database-select')).toHaveValue(dsId);
  await expect(panel.getByTestId('db-rows-count')).toHaveText('2');
  await expect(rowsTable).toContainText('Alpha');
  await expect(rowsTable).toContainText('Beta');
  await expect(rowsTable).toContainText('High');
  await expect(rowsTable).toContainText('Low');
  await expect(rowsTable).toContainText('2026-04-10');
  await expect(rowsTable).toContainText('2026-04-20');
  await expect(
    rowsTable.locator('tbody tr', { hasText: 'Alpha' }).locator('td[data-column="Points"]'),
  ).toHaveText('3');
  await expect(
    rowsTable.locator('tbody tr', { hasText: 'Beta' }).locator('td[data-column="Points"]'),
  ).toHaveText('10');
  await expect(panel.getByTestId('db-error')).toHaveCount(0);
});

test('all remaining 11-type columns add typed rows, omit blanks, and filter without silent errors', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const workspaceName = `ws-dbt2-${runId}`;
  await switchToAlice(page);
  const wsId = await createWorkspace(page, workspaceName, workspaceName);
  aliceWorkspaceToClean = wsId;
  await selectWorkspace(page, wsId);

  const panel = page.locator('section[aria-label="Databases"]');
  const rowsTable = panel.locator('table[aria-label="Database rows"]');
  const bodyRows = rowsTable.locator('tbody tr');
  const count = panel.getByTestId('db-rows-count');
  const errBox = panel.getByTestId('db-error');
  const addBtn = panel.getByRole('button', { name: 'Add row', exact: true });
  const applyBtn = panel.getByRole('button', { name: 'Apply filter and sort', exact: true });
  const sel = panel.locator('#database-select');

  await panel.getByLabel('New database title').fill(`All Types ${runId}`);
  await panel.getByLabel('Text property name').fill('Notes');
  await addColumnUi(panel, 'Notes', 'status');
  await expect(errBox).toBeVisible();
  await expect(panel.getByTestId('pending-column')).toHaveCount(0);

  await addColumnUi(panel, 'Tags', 'multi_select');
  await addColumnUi(panel, 'Stage', 'status');
  await addColumnUi(panel, 'Site', 'url');
  await addColumnUi(panel, 'Mail', 'email');
  await addColumnUi(panel, 'Tel', 'phone');
  await addColumnUi(panel, 'Done', 'checkbox');
  await expect(panel.getByTestId('pending-column')).toHaveCount(6);

  await panel.getByRole('button', { name: 'Create database', exact: true }).click();
  await expect(sel).not.toHaveValue('');
  await expect(errBox).toHaveCount(0);
  await expect(rowsTable.locator('thead th')).toHaveText([
    'Name',
    'Notes',
    'Tags',
    'Stage',
    'Site',
    'Mail',
    'Tel',
    'Done',
  ]);

  await expect(panel.getByLabel('Row Tags')).toHaveAttribute('placeholder', 'Comma-separated');
  await panel.getByLabel('Row Name').fill('RowOne');
  await panel.getByLabel('Row Tags').fill('Urgent, Bug');
  await panel.getByLabel('Row Stage').fill('In progress');
  await panel.getByLabel('Row Site').fill('https://example.com/one');
  await panel.getByLabel('Row Mail').fill('one@example.com');
  await panel.getByLabel('Row Tel').fill('+62 812 3456');
  await panel.getByLabel('Row Done').check();
  await panel.getByLabel('Row Notes').fill('hello note');
  await addBtn.click();
  await expect(count).toHaveText('1');
  await expect(errBox).toHaveCount(0);
  await expect(rowsTable.locator('td[data-column="Tags"]').first()).toHaveText('Urgent, Bug');
  await expect(rowsTable.locator('td[data-column="Done"]').first()).toHaveText('true');

  let rowPosts = 0;
  const onPost = (req: Request): void => {
    if (req.method() === 'POST' && req.url().includes('/rows')) rowPosts += 1;
  };
  page.on('request', onPost);
  try {
    await panel.getByLabel('Row Name').fill('BadMail');
    await panel.getByLabel('Row Mail').fill('a b@c.co');
    await addBtn.click();
    await expect(errBox).toBeVisible();
    await expect(errBox).toContainText('Mail');
    await expect(count).toHaveText('1');

    await panel.getByLabel('Row Name').fill('BadPhone');
    await panel.getByLabel('Row Mail').fill('two@example.com');
    await panel.getByLabel('Row Tel').fill('123');
    await addBtn.click();
    await expect(errBox).toContainText('Tel');
    await expect(count).toHaveText('1');
  } finally {
    page.off('request', onPost);
  }
  expect(rowPosts).toBe(0);

  await panel.getByLabel('Row Name').fill('RowTwo');
  await panel.getByLabel('Row Tel').fill('12345');
  await addBtn.click();
  await expect(count).toHaveText('2');
  await expect(errBox).toHaveCount(0);
  const rowTwo = bodyRows.filter({ hasText: 'RowTwo' });
  await expect(rowTwo.locator('td[data-column="Tags"]')).toHaveText('');
  await expect(rowTwo.locator('td[data-column="Mail"]')).toHaveText('two@example.com');

  await panel.getByLabel('Filter property').selectOption('Tags');
  await expect(panel.getByLabel('Filter operator')).toHaveValue('is_empty');
  await panel.getByLabel('Filter operator').selectOption('is_not_empty');
  await expect(panel.getByLabel('Filter value')).toBeDisabled();
  await applyBtn.click();
  await expect(count).toHaveText('1');
  await expect(rowsTable).toContainText('RowOne');
  await expect(rowsTable).not.toContainText('RowTwo');
  await expect(errBox).toHaveCount(0);

  await panel.getByLabel('Filter property').selectOption('Done');
  await expect(panel.getByLabel('Filter operator').locator('option')).toHaveText(['eq', 'neq']);
  await expect(panel.getByLabel('Filter value')).toHaveValue('true');
  await applyBtn.click();
  await expect(count).toHaveText('1');
  await expect(rowsTable).toContainText('RowOne');
  await panel.getByLabel('Filter value').selectOption('false');
  await applyBtn.click();
  await expect(count).toHaveText('1');
  await expect(rowsTable).toContainText('RowTwo');
  await expect(rowsTable).not.toContainText('RowOne');
  await expect(errBox).toHaveCount(0);

  for (const nonSortable of ['Tags', 'Stage', 'Site', 'Mail', 'Tel', 'Done']) {
    await expect(
      panel.getByLabel('Sort property').locator(`option[value="${nonSortable}"]`),
    ).toHaveCount(0);
  }
});
