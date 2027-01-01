import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import {
  chooseColumnMenuItem,
  deleteDialog,
  openSettingsDialog,
  renameColumn,
} from './column-menu.ts';
import { cellIn, gridOf, leaveRow, setCell } from './database-cells.ts';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';
import {
  chooseWorkspace,
  openDatabases,
  switchStubUser,
  workspaceOption,
} from './shell-helpers.ts';
import * as vt from './view-tabs.ts';

const AUTH = { authorization: 'Bearer stub:alice' };
const workspacesToClean: string[] = [];

interface SeededDatabase {
  readonly id: string;
  readonly dataSourceId: string;
}

interface SeededRow {
  readonly id: string;
  readonly pageId: string;
}

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${apiOrigin}${path}`, {
    method,
    headers: {
      ...AUTH,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  expect(res.ok, `${method} ${path} -> ${res.status}: ${text}`).toBe(true);
  return (text === '' ? null : JSON.parse(text)) as T;
}

async function seedWorkspace(prefix: string): Promise<string> {
  const slug = `${prefix}-${randomBytes(4).toString('hex')}`;
  const { id } = await send<{ id: string }>('POST', '/v1/workspaces', { name: slug, slug });
  workspacesToClean.push(id);
  return id;
}

async function seedDatabase(
  wsId: string,
  title: string,
  properties: readonly Record<string, unknown>[],
): Promise<SeededDatabase> {
  return send<SeededDatabase>('POST', `/v1/workspaces/${encodeURIComponent(wsId)}/databases`, {
    title,
    properties,
  });
}

async function seedRow(
  wsId: string,
  dsId: string,
  values: Record<string, unknown>,
): Promise<SeededRow> {
  return send<SeededRow>(
    'POST',
    `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/rows`,
    { values },
  );
}

async function addProperty(
  wsId: string,
  dsId: string,
  input: Record<string, unknown>,
): Promise<void> {
  await send(
    'POST',
    `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/properties`,
    input,
  );
}

async function updateRow(
  wsId: string,
  dsId: string,
  rowId: string,
  values: Record<string, unknown>,
): Promise<void> {
  await send(
    'PATCH',
    `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/rows/${encodeURIComponent(rowId)}`,
    { values },
  );
}

async function seedView(
  wsId: string,
  dsId: string,
  name: string,
  config: Record<string, unknown>,
): Promise<void> {
  await send(
    'POST',
    `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/views`,
    { name, config },
  );
}

async function openDatabase(
  page: Page,
  wsId: string,
  dsId: string,
  rowCount: number,
): Promise<Locator> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchStubUser(page, 'alice');
  await expect(workspaceOption(page, wsId)).toHaveCount(1);
  await chooseWorkspace(page, wsId);
  await openDatabases(page);
  const panel = page.locator('section[aria-label="Databases"]');
  const select = panel.locator('#database-select');
  await expect(select.locator(`option[value="${dsId}"]`)).toHaveCount(1);
  await select.selectOption(dsId);
  await expect(panel.getByTestId('db-rows-count')).toHaveText(String(rowCount));
  return panel;
}

function cellOf(panel: Locator, rowTitle: string, column: string): Locator {
  return gridOf(panel)
    .locator('tbody tr', { hasText: rowTitle })
    .locator(`td[data-column="${column}"]`);
}

function headerOf(panel: Locator, column: string): Locator {
  return panel
    .locator('table[aria-label="Database rows"] thead th')
    .getByText(column, { exact: true });
}

async function fillFormula(
  page: Page,
  panel: Locator,
  name: string,
  expression: string,
): Promise<void> {
  await panel.getByTestId('add-existing-column-name').fill(name);
  await panel.getByTestId('add-existing-column-type').selectOption('formula');
  await panel.getByTestId('add-existing-column-formula').fill(expression);
  await panel.getByTestId('add-existing-column-submit').click();
}

test.afterEach(async () => {
  const ids = workspacesToClean.splice(0);
  if (ids.length === 0) return;
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    await pool.query('DELETE FROM workspaces WHERE id = ANY($1::uuid[])', [ids]);
  } finally {
    await pool.end();
  }
});

test('creates a formula from two columns with suggestions, preview, all layouts and CSV', async ({
  page,
}) => {
  const wsId = await seedWorkspace('ws-formula-main');
  const database = await seedDatabase(wsId, 'Math', [
    { name: 'Name', type: 'title' },
    { name: 'Price', type: 'number' },
    { name: 'Count', type: 'number' },
  ]);
  const alpha = await seedRow(wsId, database.dataSourceId, {
    Name: 'Alpha',
    Price: 2,
    Count: 3,
  });
  const beta = await seedRow(wsId, database.dataSourceId, { Name: 'Beta', Price: 4, Count: 5 });
  await seedRow(wsId, database.dataSourceId, { Name: 'Gamma', Price: 0, Count: 9 });
  await seedRow(wsId, database.dataSourceId, { Name: 'Delta', Price: 1, Count: 1 });
  const panel = await openDatabase(page, wsId, database.dataSourceId, 4);

  await panel.getByLabel('Sort property').selectOption('Name');
  await panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  await expect(gridOf(panel).locator('tbody td[data-column="Name"]')).toHaveText([
    'Alpha',
    'Beta',
    'Delta',
    'Gamma',
  ]);

  await panel.getByTestId('add-existing-column-name').fill('Total');
  await panel.getByTestId('add-existing-column-type').selectOption('formula');
  const editor = panel.getByTestId('add-existing-column-formula');
  await editor.click();
  await page.keyboard.type('prop("');
  await expect(panel.getByTestId('formula-suggestions')).toBeVisible();
  await page.keyboard.type('Pr');
  const priceSuggestion = panel
    .getByTestId('formula-suggestions')
    .getByRole('option', { name: /Price/ });
  await expect(priceSuggestion).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(editor).toHaveValue('prop("Price")');
  await page.keyboard.type(' * prop("');
  await page.keyboard.type('Co');
  const countSuggestion = panel
    .getByTestId('formula-suggestions')
    .getByRole('option', { name: /Count/ });
  await expect(countSuggestion).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(editor).toHaveValue('prop("Price") * prop("Count")');
  await expect(panel.getByTestId('formula-help')).toContainText('dateAdd');
  await panel.getByTestId('add-existing-column-submit').click();
  await expect(headerOf(panel, 'Total')).toBeVisible();
  await expect(panel.getByTestId('add-existing-column-error')).toHaveCount(0);

  const preview = panel.getByTestId('formula-preview');
  await expect(preview).toBeVisible();
  await expect(preview.getByTestId('formula-preview-row')).toHaveCount(3);
  await expect(preview.locator('.nn-formula-preview-value')).toHaveText(['6', '20', '1']);
  await expect(cellOf(panel, 'Alpha', 'Total')).toHaveText('6');
  await expect(cellOf(panel, 'Beta', 'Total')).toHaveText('20');
  await expect(cellOf(panel, 'Gamma', 'Total')).toHaveText('0');
  await expect(cellOf(panel, 'Delta', 'Total')).toHaveText('1');
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(stored).not.toContain('prop(');
  expect(stored).not.toContain('Total');

  const totalCell = cellOf(panel, 'Alpha', 'Total');
  await expect(totalCell).toHaveAttribute('aria-readonly', 'true');
  await totalCell.focus();
  await page.keyboard.press('Enter');
  await expect(totalCell.locator('input, textarea')).toHaveCount(0);

  const downloaded = page.waitForEvent('download');
  await panel.getByRole('button', { name: 'Export CSV', exact: true }).click();
  const csv = await readFile(await (await downloaded).path(), 'utf8');
  expect(csv).toContain('Name,Price,Count,Total\r\n');
  expect(csv).toContain('Alpha,2,3,6\r\n');

  await addProperty(wsId, database.dataSourceId, {
    name: 'Stage',
    type: 'select',
    config: {
      options: [
        { name: 'Open', color: 'blue' },
        { name: 'Done', color: 'green' },
      ],
    },
  });
  await updateRow(wsId, database.dataSourceId, alpha.id, { Stage: 'Open' });
  await updateRow(wsId, database.dataSourceId, beta.id, { Stage: 'Done' });
  await seedView(wsId, database.dataSourceId, 'List', {
    filters: [],
    sorts: [],
    layout: { type: 'list', hidden: ['Price', 'Count', 'Stage'] },
  });
  await page.reload();
  const reopened = await openDatabase(page, wsId, database.dataSourceId, 4);

  await vt.addViewTab(page, { name: 'Board', layout: 'board', groupBy: 'Stage' });
  await expect(reopened.getByTestId('board-status')).toHaveAttribute('data-state', 'ready');
  const card = reopened.locator(`[data-testid="board-card"][data-row-id="${alpha.id}"]`);
  await expect(card.locator('[data-testid="board-card-value"][data-column="Total"]')).toHaveText(
    '6',
  );

  await vt.applyViewTab(page, 'List');
  const listItem = reopened.getByTestId('view-list-item').filter({ hasText: 'Alpha' });
  await expect(listItem.locator('[data-testid="view-list-value"][data-column="Total"]')).toHaveText(
    '6',
  );

  await vt.openPlainTable(page);
  const rowAlpha = gridOf(reopened).locator('tbody tr', { hasText: 'Alpha' });
  await cellIn(rowAlpha, 'Name').hover();
  await rowAlpha.locator('.nn-open-row').click();
  const side = page.getByRole('complementary', { name: 'Open row', exact: true });
  const properties = side.getByRole('grid', { name: 'Properties', exact: true });
  await expect(cellIn(properties, 'Total')).toHaveText('6');
  await expect(cellIn(properties, 'Total')).toHaveAttribute('aria-readonly', 'true');
  await cellIn(properties, 'Total').click();
  await expect(cellIn(properties, 'Total').locator('input, textarea')).toHaveCount(0);
});

test('marks the place of a formula error and shows a readable error value', async ({ page }) => {
  const wsId = await seedWorkspace('ws-formula-error');
  const database = await seedDatabase(wsId, 'Ratios', [
    { name: 'Name', type: 'title' },
    { name: 'Price', type: 'number' },
    { name: 'Count', type: 'number' },
  ]);
  await seedRow(wsId, database.dataSourceId, { Name: 'Alpha', Price: 2, Count: 0 });
  await seedRow(wsId, database.dataSourceId, { Name: 'Beta', Price: 1, Count: 2 });
  await seedRow(wsId, database.dataSourceId, { Name: 'Gamma', Price: 4, Count: 2 });
  const panel = await openDatabase(page, wsId, database.dataSourceId, 3);

  await fillFormula(page, panel, 'Ratio', 'prop("Prise")');
  const addError = panel.getByTestId('add-existing-column-error');
  await expect(addError).toBeVisible();
  await expect(addError).toContainText('not valid at position 0');
  const addIssue = panel.getByTestId('formula-issue');
  await expect(addIssue).toHaveAttribute('data-position', '0');
  await expect(addIssue).toContainText('There is no column "Prise".');
  await expect(panel.getByTestId('formula-error-mark')).toHaveText('p');

  const editor = panel.getByTestId('add-existing-column-formula');
  await editor.fill('prop("Price") / prop("Count")');
  await expect(panel.getByTestId('formula-issue')).toHaveCount(0);
  await panel.getByTestId('add-existing-column-submit').click();
  await expect(headerOf(panel, 'Ratio')).toBeVisible();
  await expect(panel.getByTestId('add-existing-column-error')).toHaveCount(0);

  const preview = panel.getByTestId('formula-preview');
  await expect(preview).toBeVisible();
  await expect(preview).toContainText('Error: The formula divided by zero');
  await expect(cellOf(panel, 'Alpha', 'Ratio')).toHaveText('Error: The formula divided by zero');
  await expect(cellOf(panel, 'Beta', 'Ratio')).toHaveText('0.5');

  const dialog = await openSettingsDialog(page, 'Ratio');
  const settingsEditor = dialog.getByTestId('column-formula-expression');
  await expect(settingsEditor).toHaveValue('prop("Price") / prop("Count")');
  await settingsEditor.fill('1 + prop("Prise")');
  await dialog.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('formula-issue')).toHaveAttribute('data-position', '4');
  await expect(dialog.getByTestId('formula-issue')).toContainText('There is no column "Prise".');
  await expect(dialog.getByTestId('change-column-error')).toContainText('not valid at position 4');
  await settingsEditor.fill('prop("Price") * 2');
  await dialog.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(cellOf(panel, 'Alpha', 'Ratio')).toHaveText('4');
  await expect(cellOf(panel, 'Beta', 'Ratio')).toHaveText('2');
  await expect(panel.getByTestId('formula-preview')).toContainText('4');

  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await expect(panel.getByTestId('formula-preview')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(panel.getByTestId('formula-preview')).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
});

test('renames a column used by a formula and refuses to delete it', async ({ page }) => {
  const wsId = await seedWorkspace('ws-formula-rename');
  const database = await seedDatabase(wsId, 'Totals', [
    { name: 'Name', type: 'title' },
    { name: 'Price', type: 'number' },
    { name: 'Count', type: 'number' },
  ]);
  await seedRow(wsId, database.dataSourceId, { Name: 'Alpha', Price: 2, Count: 3 });
  const panel = await openDatabase(page, wsId, database.dataSourceId, 1);

  await fillFormula(page, panel, 'Total', 'prop("Price") * prop("Count")');
  await expect(headerOf(panel, 'Total')).toBeVisible();
  await expect(cellOf(panel, 'Alpha', 'Total')).toHaveText('6');

  await renameColumn(page, 'Price', 'Amount');
  await expect(headerOf(panel, 'Amount')).toBeVisible();
  await expect(headerOf(panel, 'Price')).toHaveCount(0);
  await expect(cellOf(panel, 'Alpha', 'Total')).toHaveText('6');

  const dialog = await openSettingsDialog(page, 'Total');
  await expect(dialog.getByTestId('column-formula-expression')).toHaveValue(
    'prop("Amount") * prop("Count")',
  );
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await chooseColumnMenuItem(page, 'Amount', 'Delete');
  const remove = deleteDialog(page);
  await expect(remove).toBeVisible();
  await remove.getByRole('button', { name: 'Confirm delete column', exact: true }).click();
  await expect(remove).toBeVisible();
  await expect(remove.getByTestId('change-column-error')).toContainText(
    'a formula uses this column',
  );
  await expect(headerOf(panel, 'Amount')).toBeVisible();
  await expect(cellOf(panel, 'Alpha', 'Total')).toHaveText('6');
  await remove.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(remove).toHaveCount(0);
});

test('updates a formula cell after a row change without reloading the page', async ({ page }) => {
  const wsId = await seedWorkspace('ws-formula-row');
  const database = await seedDatabase(wsId, 'Changing', [
    { name: 'Name', type: 'title' },
    { name: 'Price', type: 'number' },
    { name: 'Count', type: 'number' },
  ]);
  await seedRow(wsId, database.dataSourceId, { Name: 'Alpha', Price: 2, Count: 3 });
  await seedRow(wsId, database.dataSourceId, { Name: 'Beta', Price: 1, Count: 1 });
  const panel = await openDatabase(page, wsId, database.dataSourceId, 2);

  await fillFormula(page, panel, 'Total', 'prop("Price") * prop("Count")');
  await expect(headerOf(panel, 'Total')).toBeVisible();
  await expect(cellOf(panel, 'Alpha', 'Total')).toHaveText('6');

  await setCell(cellOf(panel, 'Alpha', 'Price'), '5');
  await expect(cellOf(panel, 'Alpha', 'Total')).toHaveText('15');
  await leaveRow(panel);
  await expect(cellOf(panel, 'Alpha', 'Total')).toHaveText('15');

  const rowAlpha = gridOf(panel).locator('tbody tr', { hasText: 'Alpha' });
  await cellIn(rowAlpha, 'Name').hover();
  await rowAlpha.locator('.nn-open-row').click();
  const side = page.getByRole('complementary', { name: 'Open row', exact: true });
  const properties = side.getByRole('grid', { name: 'Properties', exact: true });
  await expect(cellIn(properties, 'Total')).toHaveText('15');
  await setCell(cellIn(properties, 'Price'), '7');
  await expect(cellIn(properties, 'Total')).toHaveText('21');
  await expect(cellOf(panel, 'Alpha', 'Total')).toHaveText('21');
});

test('a late formula preview response does not reach another database', async ({ page }) => {
  const wsId = await seedWorkspace('ws-formula-late');
  const first = await seedDatabase(wsId, 'First', [
    { name: 'Name', type: 'title' },
    { name: 'Price', type: 'number' },
    { name: 'Count', type: 'number' },
  ]);
  const second = await seedDatabase(wsId, 'Second', [{ name: 'Name', type: 'title' }]);
  await seedRow(wsId, first.dataSourceId, { Name: 'Alpha', Price: 2, Count: 3 });
  await seedRow(wsId, second.dataSourceId, { Name: 'Only second' });
  const panel = await openDatabase(page, wsId, first.dataSourceId, 1);

  const gates: (() => void)[] = [];
  let holdRows = true;
  await page.route(`**/data-sources/${first.dataSourceId}/rows*`, async (route) => {
    if (!holdRows || route.request().method() !== 'GET') return route.continue();
    holdRows = false;
    await new Promise<void>((resolve) => gates.push(resolve));
    return route.continue();
  });

  await fillFormula(page, panel, 'Total', 'prop("Price") * prop("Count")');
  await expect.poll(() => gates.length).toBe(1);
  await panel.locator('#database-select').selectOption(second.dataSourceId);
  await expect(panel.getByTestId('db-rows-count')).toHaveText('1');
  gates.shift()?.();
  await page.waitForTimeout(300);
  await expect(panel.getByTestId('formula-preview')).toHaveCount(0);
  await expect(headerOf(panel, 'Total')).toHaveCount(0);
  await expect(panel.getByTestId('add-existing-column-error')).toHaveCount(0);

  await panel.locator('#database-select').selectOption(first.dataSourceId);
  await expect(headerOf(panel, 'Total')).toBeVisible();
  await expect(cellOf(panel, 'Alpha', 'Total')).toHaveText('6');
});

test('filters and saves a view with the relative date this week', async ({ page }) => {
  const now = new Date();
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = today.getUTCDay();
  const monday = new Date(today);
  monday.setUTCDate(today.getUTCDate() - ((day + 6) % 7));
  const sunday = new Date(monday);
  sunday.setUTCDate(monday.getUTCDate() + 6);
  const before = new Date(monday);
  before.setUTCDate(monday.getUTCDate() - 1);
  const after = new Date(sunday);
  after.setUTCDate(sunday.getUTCDate() + 1);
  const dayText = (date: Date): string => date.toISOString().slice(0, 10);

  const wsId = await seedWorkspace('ws-formula-week');
  const database = await seedDatabase(wsId, 'Calendar', [
    { name: 'Name', type: 'title' },
    { name: 'Due', type: 'date' },
  ]);
  for (const [Name, Due] of [
    ['Monday', dayText(monday)],
    ['Sunday', dayText(sunday)],
    ['Today', dayText(today)],
    ['Before', dayText(before)],
    ['After', dayText(after)],
  ] as const) {
    await seedRow(wsId, database.dataSourceId, { Name, Due });
  }
  const panel = await openDatabase(page, wsId, database.dataSourceId, 5);

  await panel.getByLabel('Filter property').selectOption('Due');
  await panel.getByLabel('Filter operator').selectOption('within');
  const range = panel.locator('#filter-value');
  await expect(range).toHaveJSProperty('tagName', 'SELECT');
  await expect(range.locator('option').filter({ hasText: 'This week' })).toHaveCount(1);
  await range.selectOption('this_week');
  await panel.getByLabel('Sort property').selectOption('Name');
  await panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  await expect(panel.getByTestId('db-rows-count')).toHaveText('3');
  await expect(gridOf(panel).locator('tbody td[data-column="Name"]')).toHaveText([
    'Monday',
    'Sunday',
    'Today',
  ]);

  await vt.addViewTab(page, { name: 'This week' });
  const active = panel.getByTestId('active-view-status');
  await expect(active).toContainText('Due within This week');
  await expect(gridOf(panel).locator('tbody td[data-column="Name"]')).toHaveText([
    'Monday',
    'Sunday',
    'Today',
  ]);

  await page.reload();
  const reopened = await openDatabase(page, wsId, database.dataSourceId, 3);
  await vt.applyViewTab(page, 'This week');
  await expect(reopened.getByTestId('active-view-status')).toContainText('Due within This week');
  await expect(gridOf(reopened).locator('tbody td[data-column="Name"]')).toHaveText([
    'Monday',
    'Sunday',
    'Today',
  ]);
});
