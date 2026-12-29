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
  await openDatabases(page);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

async function createDbUi(
  panel: Locator,
  title: string,
  text = '',
  num = '',
  chk = '',
): Promise<void> {
  const sel = panel.locator('#database-select');
  const prev = await sel.inputValue();
  await panel.getByLabel('New database title').fill(title);
  await panel.getByLabel('Text property name').fill(text);
  await panel.getByLabel('Number property name').fill(num);
  await panel.getByLabel('Checkbox property name').fill(chk);
  await panel.getByRole('button', { name: 'Create database', exact: true }).click();
  await expect(sel).not.toHaveValue(prev);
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

test('database table create, add rows, filter, sort, reload flow', async ({ page, request }) => {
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
  await createDbUi(panel, `Tasks ${runId}`, 'Notes', 'Score', 'Done');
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
  for (const [value, expectedCount] of Object.entries({ 10: 0, 2: 1 })) {
    const q = new URLSearchParams({ filterProp: 'Score', op: 'gt', value }).toString();
    const resp = await request.get(`${rowsUrl}?${q}`, {
      headers: { authorization: 'Bearer stub:alice' },
    });
    expect(resp.ok()).toBe(true);
    expect(((await resp.json()) as { rows: unknown[] }).rows.length).toBe(expectedCount);
  }
});

test('database panel special property keys and in-flight mutation races', async ({ page }) => {
  const runId = randomBytes(4).toString('hex');
  await switchToAlice(page);
  const wsId = await createWorkspace(page, `ws-dbr-${runId}`, `ws-dbr-${runId}`);
  aliceWorkspaceToClean = wsId;
  await selectWorkspace(page, wsId);
  const panel = page.locator('section[aria-label="Databases"]');
  const table = panel.locator('table[aria-label="Database rows"]');
  const count = panel.getByTestId('db-rows-count');
  const errBox = panel.locator('[data-testid="db-error"]');
  const sel = panel.locator('#database-select');
  const addBtn = panel.getByRole('button', { name: 'Add row', exact: true });
  await createDbUi(panel, `P ${runId}`, '__proto__', 'constructor');
  const dsA = await sel.inputValue();
  await panel.getByLabel('Row Name').fill(`PRow ${runId}`);
  await panel.getByLabel('Row __proto__').fill(`pv-${runId}`);
  await panel.getByLabel('Row constructor').fill('7');
  await addBtn.click();
  await expect(count).toHaveText('1');
  await expect(table.locator('td[data-column="__proto__"]')).toHaveText(`pv-${runId}`);
  await expect(table.locator('td[data-column="constructor"]')).toHaveText('7');
  await panel.getByLabel('Row Name').fill(`PEmpty ${runId}`);
  await addBtn.click();
  await expect(count).toHaveText('2');
  const emptyRow = table.locator('tbody tr', { hasText: `PEmpty ${runId}` });
  await expect(emptyRow.locator('td[data-column="__proto__"]')).toHaveText('');
  await expect(emptyRow.locator('td[data-column="constructor"]')).toHaveText('');
  await expect(errBox).toHaveCount(0);
  await createDbUi(panel, `B ${runId}`);
  const dsB = await sel.inputValue();
  await sel.selectOption(dsA);
  await expect(count).toHaveText('2');
  const postGate = deferred();
  const postSeen = deferred();
  const pathA = `/data-sources/${dsA}/rows`;
  const pathB = `/data-sources/${dsB}/rows`;
  await page.route(`**${pathA}`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    postSeen.resolve();
    await postGate.promise;
    return route.continue();
  });
  await panel.getByLabel('Row Name').fill(`Slow ${runId}`);
  await addBtn.click();
  await postSeen.promise;
  await expect(addBtn).toBeDisabled();
  await sel.selectOption(dsB);
  await expect(sel).toHaveValue(dsB);
  await panel.getByLabel('Row Name').fill(`DraftB ${runId}`);
  const slowResp = page.waitForResponse((r) => r.url().endsWith(pathA));
  postGate.resolve();
  expect((await slowResp).ok()).toBe(true);
  await expect(addBtn).toBeEnabled();
  await expect(sel).toHaveValue(dsB);
  await expect(panel.getByLabel('Row Name')).toHaveValue(`DraftB ${runId}`);
  await expect(count).toHaveText('0');
  await expect(table).not.toContainText(`Slow ${runId}`);
  await page.unroute(`**${pathA}`);
  const getGate = deferred();
  const getSeen = deferred();
  await page.route(`**${pathB}`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    getSeen.resolve();
    await getGate.promise;
    return route.fulfill({ json: { rows: [] } });
  });
  const gResp = page.waitForResponse(
    (r) => r.request().method() === 'GET' && r.url().includes(pathB),
  );
  await panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  await getSeen.promise;
  await panel.getByLabel('Row Name').fill('x'.repeat(501));
  await addBtn.click();
  await expect(errBox).toBeVisible();
  const errText = await errBox.textContent();
  getGate.resolve();
  expect((await gResp).ok()).toBe(true);
  await page.waitForTimeout(60);
  await expect(errBox).toHaveText(errText ?? '');
  await page.unroute(`**${pathB}`);
});
