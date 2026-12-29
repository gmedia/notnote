import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';
import {
  chooseWorkspace,
  expectWorkspace,
  openDatabases,
  switchStubUser,
} from './shell-helpers.ts';

const SUBJECT = 'alice';
const AUTH_HEADERS = {
  authorization: `Bearer stub:${SUBJECT}`,
  'content-type': 'application/json',
};
const workspacesToClean: string[] = [];

interface ApiRow {
  readonly id: string;
  readonly pageId: string;
  readonly values: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStringField(value: unknown, key: string): string {
  if (!isRecord(value)) throw new Error('Expected JSON object response');
  const field = value[key];
  if (typeof field !== 'string' || field === '') throw new Error(`Missing string field: ${key}`);
  return field;
}

function parseRows(value: unknown): ApiRow[] {
  if (!isRecord(value) || !Array.isArray(value['rows'])) {
    throw new Error('Expected rows array response');
  }
  return value['rows'].map((item) => {
    if (!isRecord(item)) throw new Error('Expected row object');
    const values = item['values'];
    return {
      id: readStringField(item, 'id'),
      pageId: readStringField(item, 'pageId'),
      values: isRecord(values) ? values : {},
    };
  });
}

function findRowByTitle(rows: readonly ApiRow[], title: string): ApiRow {
  const found = rows.find((row) => row.values['Name'] === title);
  if (found === undefined) throw new Error(`Missing row titled ${title}`);
  return found;
}

async function seedPost(path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${apiOrigin}${path}`, {
    method: 'POST',
    headers: AUTH_HEADERS,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  expect(res.status, `${path} -> ${res.status}: ${text}`).toBe(201);
  return JSON.parse(text) as unknown;
}

async function apiGet(path: string): Promise<unknown> {
  const res = await fetch(`${apiOrigin}${path}`, {
    headers: { authorization: `Bearer stub:${SUBJECT}` },
  });
  const text = await res.text();
  expect(res.status, `${path} -> ${res.status}: ${text}`).toBe(200);
  return JSON.parse(text) as unknown;
}

async function switchToAlice(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchStubUser(page, SUBJECT);
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  await expect(
    page.locator('[data-state="workspaces-empty"], #workspace-switcher').first(),
  ).toBeVisible();
}

async function selectWorkspace(page: Page, workspaceId: string): Promise<void> {
  const switcher = page.locator('#workspace-switcher');
  await expect(switcher).toBeVisible();
  await chooseWorkspace(page, workspaceId);
  await expectWorkspace(page, workspaceId);
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
  await openDatabases(page);
}

test.afterEach(async () => {
  const workspaceIds = workspacesToClean.splice(0);
  if (workspaceIds.length === 0) return;
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    for (const id of workspaceIds) {
      await pool.query('DELETE FROM workspaces WHERE id = $1', [id]);
    }
  } finally {
    await pool.end();
  }
});

test('database table edits and deletes rows from server truth and reports conflicts honestly', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const workspaceName = `ws-row-mut-${runId}`;
  const workspace = await seedPost('/v1/workspaces', {
    name: workspaceName,
    slug: workspaceName,
  });
  const wsId = readStringField(workspace, 'id');
  workspacesToClean.push(wsId);
  const encWs = encodeURIComponent(wsId);

  const createdDb = await seedPost(`/v1/workspaces/${encWs}/databases`, {
    title: `Rows ${runId}`,
    properties: [
      { name: 'Name', type: 'title' },
      { name: 'Points', type: 'number' },
    ],
  });
  const dsId = readStringField(createdDb, 'dataSourceId');
  const rowsPath = `/v1/workspaces/${encWs}/data-sources/${encodeURIComponent(dsId)}/rows`;
  await seedPost(rowsPath, { values: { Name: 'RowA', Points: 10 } });
  await seedPost(rowsPath, { values: { Name: 'RowB', Points: 20 } });

  const seededRows = parseRows(await apiGet(rowsPath));
  const rowA = findRowByTitle(seededRows, 'RowA');
  const rowB = findRowByTitle(seededRows, 'RowB');
  expect(rowA.id).not.toBe(rowB.id);

  await switchToAlice(page);
  await selectWorkspace(page, wsId);

  const panel = page.locator('section[aria-label="Databases"]');
  const dbSelect = panel.locator('#database-select');
  const rowsTable = panel.locator('table[aria-label="Database rows"]');
  await expect(panel).toBeVisible();
  await expect(dbSelect.locator(`option[value="${dsId}"]`)).toHaveCount(1);
  await dbSelect.selectOption(dsId);
  await expect(dbSelect).toHaveValue(dsId);
  await expect(rowsTable).toContainText('RowA');
  await expect(rowsTable).toContainText('RowB');
  await expect(panel.getByTestId('db-rows-count')).toHaveText('2');

  const rowALocator = rowsTable.locator(`tbody tr[data-row-id="${rowA.id}"]`);
  const rowBLocator = rowsTable.locator(`tbody tr[data-row-id="${rowB.id}"]`);
  await expect(rowALocator).toHaveCount(1);
  await expect(rowBLocator).toHaveCount(1);

  await panel.locator(`[data-testid="edit-row-button"][data-row-id="${rowA.id}"]`).click();
  await expect(panel.getByTestId('edit-row-form')).toBeVisible();
  await expect(panel.getByLabel('Edit Name')).toHaveValue('RowA');
  await expect(panel.getByLabel('Edit Points')).toHaveValue('10');
  await panel.getByLabel('Edit Points').fill('5');
  await panel.getByRole('button', { name: 'Save row changes', exact: true }).click();
  await expect(panel.getByTestId('edit-row-form')).toHaveCount(0);
  await expect(rowALocator.locator('td[data-column="Points"]')).toHaveText('5');
  await expect(panel.getByTestId('row-mutation-error')).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await selectWorkspace(page, wsId);
  await expect(dbSelect).toHaveValue(dsId);
  await expect(rowsTable).toContainText('RowA');
  await expect(rowsTable).toContainText('RowB');
  await expect(
    rowsTable.locator(`tbody tr[data-row-id="${rowA.id}"] td[data-column="Points"]`),
  ).toHaveText('5');

  await panel.getByLabel('Sort property').selectOption('Points');
  await panel.getByLabel('Sort order').selectOption('desc');
  await panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  const sortedRows = rowsTable.locator('tbody tr');
  await expect(sortedRows).toHaveCount(2);
  await expect(sortedRows.nth(0)).toContainText('RowB');
  await expect(sortedRows.nth(1)).toContainText('RowA');

  await panel.getByLabel('Sort property').selectOption('');
  await panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  await expect(rowsTable.locator('tbody tr')).toHaveCount(2);

  await panel.getByLabel('Filter property').selectOption('Points');
  await panel.getByLabel('Filter value').fill('999');
  await panel.locator(`[data-testid="delete-row-button"][data-row-id="${rowA.id}"]`).click();
  await expect(panel.getByTestId('delete-confirm-bar')).toBeVisible();
  await panel.getByTestId('confirm-delete-row').click();
  await expect(rowsTable.locator(`tbody tr[data-row-id="${rowA.id}"]`)).toHaveCount(0);
  await expect(rowsTable).not.toContainText('RowA');
  await expect(rowsTable).toContainText('RowB');
  await expect(panel.getByTestId('db-rows-count')).toHaveText('1');

  await page.reload();
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await selectWorkspace(page, wsId);
  await expect(dbSelect).toHaveValue(dsId);
  await expect(rowsTable).toContainText('RowB');
  await expect(rowsTable).not.toContainText('RowA');
  await expect(panel.getByTestId('db-rows-count')).toHaveText('1');

  await seedPost(`/v1/workspaces/${encWs}/pages`, {
    title: 'ChildOfRowB',
    parentId: rowB.pageId,
  });
  await panel.locator(`[data-testid="delete-row-button"][data-row-id="${rowB.id}"]`).click();
  await expect(panel.getByTestId('delete-confirm-bar')).toBeVisible();
  await panel.getByTestId('confirm-delete-row').click();
  await expect(panel.getByTestId('row-mutation-error')).toBeVisible();
  await expect(panel.getByTestId('row-mutation-error')).toContainText('Page has child pages');
  await expect(rowsTable.locator(`tbody tr[data-row-id="${rowB.id}"]`)).toHaveCount(1);
  await expect(rowsTable).toContainText('RowB');

  await page.reload();
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await selectWorkspace(page, wsId);
  await expect(dbSelect).toHaveValue(dsId);
  await expect(rowsTable).toContainText('RowB');
  await expect(rowsTable.locator(`tbody tr[data-row-id="${rowB.id}"]`)).toHaveCount(1);
  await expect(panel.getByTestId('db-rows-count')).toHaveText('1');
});

test('a failed refetch after a saved edit or delete is reported next to the table', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const workspaceName = `ws-row-refetch-${runId}`;
  const workspace = await seedPost('/v1/workspaces', {
    name: workspaceName,
    slug: workspaceName,
  });
  const wsId = readStringField(workspace, 'id');
  workspacesToClean.push(wsId);
  const encWs = encodeURIComponent(wsId);
  const createdDb = await seedPost(`/v1/workspaces/${encWs}/databases`, {
    title: `Refetch ${runId}`,
    properties: [
      { name: 'Name', type: 'title' },
      { name: 'Points', type: 'number' },
    ],
  });
  const dsId = readStringField(createdDb, 'dataSourceId');
  const rowsPath = `/v1/workspaces/${encWs}/data-sources/${encodeURIComponent(dsId)}/rows`;
  await seedPost(rowsPath, { values: { Name: 'RowA', Points: 10 } });
  await seedPost(rowsPath, { values: { Name: 'RowB', Points: 20 } });
  const rowA = findRowByTitle(parseRows(await apiGet(rowsPath)), 'RowA');

  await switchToAlice(page);
  await selectWorkspace(page, wsId);
  const panel = page.locator('section[aria-label="Databases"]');
  await panel.locator('#database-select').selectOption(dsId);
  const rowsTable = panel.locator('table[aria-label="Database rows"]');
  const rowALocator = rowsTable.locator(`tbody tr[data-row-id="${rowA.id}"]`);
  const pointsCell = rowALocator.locator('td[data-column="Points"]');
  const mutationError = panel.getByTestId('row-mutation-error');
  await expect(pointsCell).toHaveText('10');
  await expect(rowsTable.locator('tbody tr')).toHaveCount(2);
  const rowsBefore = await rowsTable.locator('tbody tr').allTextContents();

  let failRowLists = true;
  await page.route(
    (url) => url.pathname === rowsPath,
    async (route) => {
      if (!failRowLists || route.request().method() !== 'GET') return route.fallback();
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'unavailable', message: 'Rows unavailable' } }),
      });
    },
  );

  await rowALocator.getByTestId('edit-row-button').click();
  await panel.getByLabel('Edit Points').fill('5');
  await panel.getByTestId('save-row-edit-button').click();
  await expect(mutationError).toContainText('Row saved, but the table could not be reloaded');
  await expect(panel.getByTestId('edit-row-form')).toBeVisible();
  await expect(panel.getByTestId('save-row-edit-button')).toBeEnabled();
  await expect(rowsTable.locator('tbody tr')).toHaveText(rowsBefore);
  await expect(pointsCell).toHaveText('10');
  expect(findRowByTitle(parseRows(await apiGet(rowsPath)), 'RowA').values['Points']).toBe(5);

  failRowLists = false;
  await panel.getByTestId('save-row-edit-button').click();
  await expect(panel.getByTestId('edit-row-form')).toHaveCount(0);
  await expect(mutationError).toHaveCount(0);
  await expect(pointsCell).toHaveText('5');
  await expect(rowsTable.locator('tbody tr')).toHaveCount(2);
  await expect(rowsTable).toContainText('RowB');
  const rowsAfterSave = await rowsTable.locator('tbody tr').allTextContents();

  failRowLists = true;
  await rowALocator.getByTestId('delete-row-button').click();
  await panel.getByTestId('confirm-delete-row').click();
  await expect(mutationError).toContainText('Row deleted, but the table could not be reloaded');
  await expect(panel.getByTestId('delete-confirm-bar')).toHaveCount(0);
  await expect(rowsTable.locator('tbody tr')).toHaveText(rowsAfterSave);
  expect(parseRows(await apiGet(rowsPath)).map((row) => row.values['Name'])).toEqual(['RowB']);

  failRowLists = false;
  await panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  await expect(rowALocator).toHaveCount(0);
  await expect(mutationError).toHaveCount(0);
  await expect(rowsTable.locator('tbody tr')).toHaveCount(1);
  await expect(rowsTable).toContainText('RowB');
});

test('clearing a field is saved, or refused with an error when the server cannot clear it', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const workspaceName = `ws-row-clear-${runId}`;
  const workspace = await seedPost('/v1/workspaces', {
    name: workspaceName,
    slug: workspaceName,
  });
  const wsId = readStringField(workspace, 'id');
  workspacesToClean.push(wsId);
  const encWs = encodeURIComponent(wsId);
  const createdDb = await seedPost(`/v1/workspaces/${encWs}/databases`, {
    title: `Clear ${runId}`,
    properties: [
      { name: 'Name', type: 'title' },
      { name: 'Notes', type: 'text' },
      { name: 'Tags', type: 'multi_select' },
      { name: 'Points', type: 'number' },
      { name: 'Contact', type: 'email' },
    ],
  });
  const dsId = readStringField(createdDb, 'dataSourceId');
  const rowsPath = `/v1/workspaces/${encWs}/data-sources/${encodeURIComponent(dsId)}/rows`;
  const seeded = { Name: 'RowA', Notes: 'old note', Tags: ['x', 'y'], Points: 10 };
  await seedPost(rowsPath, { values: seeded });

  await switchToAlice(page);
  await selectWorkspace(page, wsId);
  const panel = page.locator('section[aria-label="Databases"]');
  await panel.locator('#database-select').selectOption(dsId);
  const tableRows = panel.locator('table[aria-label="Database rows"] tbody tr');
  const mutationError = panel.getByTestId('row-mutation-error');
  await expect(tableRows).toHaveCount(1);
  await expect(tableRows).toContainText('old note');
  const rowsBefore = await tableRows.allTextContents();

  await panel.getByTestId('edit-row-button').click();
  await panel.getByLabel('Edit Notes').fill('');
  await panel.getByLabel('Edit Tags').fill('');
  await panel.getByLabel('Edit Points').fill('');
  await panel.getByTestId('save-row-edit-button').click();
  await expect(mutationError).toHaveText('Row Points cannot be cleared; enter a value or cancel');
  await expect(panel.getByTestId('edit-row-form')).toBeVisible();
  await expect(tableRows).toHaveText(rowsBefore);

  await panel.getByLabel('Edit Points').fill('7');
  await panel.getByLabel('Edit Contact').fill('not-an-email');
  await panel.getByTestId('save-row-edit-button').click();
  await expect(mutationError).toContainText('Bad value: Contact');
  await expect(panel.getByTestId('edit-row-form')).toBeVisible();
  await expect(tableRows).toHaveText(rowsBefore);
  expect(findRowByTitle(parseRows(await apiGet(rowsPath)), 'RowA').values).toEqual(seeded);

  await panel.getByLabel('Edit Contact').fill('');
  await panel.getByTestId('save-row-edit-button').click();
  await expect(panel.getByTestId('edit-row-form')).toHaveCount(0);
  await expect(mutationError).toHaveCount(0);

  await page.reload();
  await selectWorkspace(page, wsId);
  await expect(tableRows.locator('td[data-column="Points"]')).toHaveText('7');
  await expect(tableRows.locator('td[data-column="Notes"]')).toHaveText('');
  await expect(tableRows.locator('td[data-column="Tags"]')).toHaveText('');
  expect(findRowByTitle(parseRows(await apiGet(rowsPath)), 'RowA').values).toEqual({
    Name: 'RowA',
    Notes: '',
    Tags: [],
    Points: 7,
  });
});
