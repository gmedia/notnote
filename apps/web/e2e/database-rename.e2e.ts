import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { addRow } from './database-cells.ts';
import { pgAdminUrl } from './stack-config.ts';
import {
  chooseWorkspace,
  expectOtherWorkspace,
  openDatabases,
  openWorkspaceForm,
  selectedWorkspaceId,
  switchStubUser,
} from './shell-helpers.ts';
import { addViewTab, openPlainTable } from './view-tabs.ts';

let workspaceToClean = '';

test.afterEach(async () => {
  if (workspaceToClean === '') return;
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    await pool.query('DELETE FROM memberships WHERE workspace_id = $1', [workspaceToClean]);
  } finally {
    await pool.end();
    workspaceToClean = '';
  }
});

async function openWorkspace(page: Page): Promise<string> {
  const slug = `ws-rename-${randomBytes(4).toString('hex')}`;
  const switcher = page.locator('#workspace-switcher');
  await page.goto('/');
  await switchStubUser(page, 'alice');
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  await expect(
    page.locator('[data-state="workspaces-empty"], #workspace-switcher').first(),
  ).toBeVisible();
  const previous = (await switcher.count()) === 1 ? await selectedWorkspaceId(page) : '';
  await openWorkspaceForm(page);
  await page.getByLabel('New workspace name').fill(slug);
  await page.getByLabel('New workspace slug').fill(slug);
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await expect(switcher).toBeVisible();
  await expectOtherWorkspace(page, previous);
  workspaceToClean = await selectedWorkspaceId(page);
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
  await openDatabases(page);
  return workspaceToClean;
}

async function createDatabase(panel: Locator, title: string): Promise<string> {
  const select = panel.locator('#database-select');
  const create = panel.getByRole('button', { name: 'Create database', exact: true });
  const previous = await select.inputValue();
  await panel.getByLabel('New database title').fill(title);
  await create.click();
  await expect(select).not.toHaveValue(previous);
  await expect(create).toBeEnabled();
  await expect(panel.getByLabel('New database title')).toHaveValue('');
  return select.inputValue();
}

function renameUi(page: Page) {
  const panel = page.locator('section[aria-label="Databases"]');
  const form = panel.getByRole('form', { name: 'Rename database', exact: true });
  const select = panel.locator('#database-select');
  return {
    panel,
    form,
    select,
    title: form.getByLabel('Database title', { exact: true }),
    submit: form.getByRole('button', { name: 'Rename database', exact: true }),
    error: panel.getByTestId('rename-database-error'),
    option: (dataSourceId: string) => select.locator(`option[value="${dataSourceId}"]`),
  };
}

test('renames the open database and keeps rows, controls and the title after reload', async ({
  page,
}) => {
  const workspaceId = await openWorkspace(page);
  const { panel, form, select, title, submit, error, option } = renameUi(page);
  await expect(form).toHaveCount(0);
  const otherDs = await createDatabase(panel, 'Other');
  const ds = await createDatabase(panel, 'Tasks');
  await addRow(panel, 'Keep me');
  await addRow(panel, 'Hide me');
  await panel.getByTestId('add-existing-column-name').fill('Stage');
  await panel.getByTestId('add-existing-column-type').selectOption('select');
  await panel.getByTestId('add-existing-column-submit').click();
  await expect(panel.getByRole('columnheader', { name: 'Stage', exact: true })).toBeVisible();
  await addViewTab(page, { name: 'Tasks board', layout: 'board', groupBy: 'Stage' });
  await openPlainTable(page);
  await panel.getByLabel('Filter property').selectOption('Name');
  await panel.getByLabel('Filter value').fill('Keep me');
  await panel.getByLabel('Sort property').selectOption('Name');
  await panel.getByLabel('Sort order').selectOption('desc');
  const counted = page.waitForRequest(
    (request) =>
      request.url().endsWith('/rows/count') && (request.postData() ?? '').includes('Keep me'),
  );
  await panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  await expect(panel.getByTestId('db-rows-count')).toHaveText('1');
  await counted;

  const sent: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.includes('/databases') || path.includes('/data-sources/')) {
      sent.push(request.method());
    }
  });
  await expect(title).toHaveValue('Tasks');
  await title.fill('   ');
  await submit.click();
  await expect(error).toHaveAttribute('role', 'alert');
  await expect(error).toHaveText('Database title must not be empty');
  await expect(option(ds)).toHaveText('Tasks');
  expect(sent).toEqual([]);

  await title.fill('  Roadmap  ');
  await submit.click();
  await expect(option(ds)).toHaveText('Roadmap');
  await expect(option(otherDs)).toHaveText('Other');
  await expect(title).toHaveValue('Roadmap');
  await expect(submit).toBeEnabled();
  await expect(error).toHaveCount(0);
  await expect(select).toHaveValue(ds);
  await expect(panel.getByRole('gridcell', { name: 'Keep me', exact: true })).toBeVisible();
  await expect(panel.getByTestId('db-rows-count')).toHaveText('1');
  await expect(panel.getByLabel('Filter property')).toHaveValue('Name');
  await expect(panel.getByLabel('Filter value')).toHaveValue('Keep me');
  await expect(panel.getByLabel('Sort property')).toHaveValue('Name');
  await expect(panel.getByLabel('Sort order')).toHaveValue('desc');
  expect(sent).toEqual(['PATCH']);

  const boardTab = panel.getByRole('tab', { name: 'Tasks board', exact: true });
  await boardTab.click();
  await expect(panel.getByTestId('board-total-count')).toHaveText('2');
  await title.fill('Plan');
  await submit.click();
  await expect(option(ds)).toHaveText('Plan');
  await expect(boardTab).toHaveAttribute('aria-selected', 'true');
  await expect(panel.getByTestId('board-total-count')).toHaveText('2');
  expect(sent).toEqual(['PATCH', 'GET', 'PATCH']);

  await page.reload();
  await chooseWorkspace(page, workspaceId);
  await openPlainTable(page);
  await expect(select).toHaveValue(ds);
  await expect(option(ds)).toHaveText('Plan');
  await expect(title).toHaveValue('Plan');
  await expect(panel.getByRole('gridcell', { name: 'Keep me', exact: true })).toBeVisible();
});

test('a failed rename keeps the old title and the draft', async ({ page }) => {
  await openWorkspace(page);
  const { panel, title, submit, error, option } = renameUi(page);
  const ds = await createDatabase(panel, 'Tasks');
  await addRow(panel, 'Still here');
  await page.route('**/databases/*', (route) =>
    route.fulfill({
      status: 500,
      json: { error: { code: 'internal_error', message: 'Rename failed' } },
    }),
  );
  await title.fill('Roadmap');
  await submit.click();
  await expect(error).toContainText('Rename failed');
  await expect(title).toHaveValue('Roadmap');
  await expect(submit).toBeEnabled();
  await expect(option(ds)).toHaveText('Tasks');
  await expect(panel.getByRole('gridcell', { name: 'Still here', exact: true })).toBeVisible();

  await page.unroute('**/databases/*');
  await submit.click();
  await expect(option(ds)).toHaveText('Roadmap');
  await expect(error).toHaveCount(0);
});

test('late rename responses only touch the title of their own database', async ({ page }) => {
  await openWorkspace(page);
  const { panel, select, title, submit, error, option } = renameUi(page);
  const dsB = await createDatabase(panel, 'B');
  const dsA = await createDatabase(panel, 'A');
  const gates: Array<() => void> = [];
  const sent: string[] = [];
  await page.route('**/databases/*', async (route) => {
    const body = route.request().postDataJSON() as { title: string };
    sent.push(body.title);
    await new Promise<void>((resolve) => gates.push(resolve));
    if (body.title !== 'Fails') return route.continue();
    return route.fulfill({
      status: 404,
      json: { error: { code: 'database_not_found', message: 'Late failure' } },
    });
  });

  async function submitOnAThenDraftOnB(nextTitle: string): Promise<void> {
    await title.fill(nextTitle);
    await submit.click();
    await expect.poll(() => gates.length).toBe(1);
    await expect(submit).toBeDisabled();
    await select.selectOption(dsB);
    await expect(title).toHaveValue('B');
    await expect(submit).toBeEnabled();
    await title.fill('Draft B');
  }

  await submitOnAThenDraftOnB('A renamed');
  gates.pop()?.();
  await expect(option(dsA)).toHaveText('A renamed');
  await expect(title).toHaveValue('Draft B');
  await expect(option(dsB)).toHaveText('B');
  await expect(select).toHaveValue(dsB);
  await expect(error).toHaveCount(0);

  await select.selectOption(dsA);
  await submitOnAThenDraftOnB('Fails');
  const failed = page.waitForResponse((response) => response.status() === 404);
  gates.pop()?.();
  await (await failed).finished();
  await page.waitForTimeout(300);
  await expect(error).toHaveCount(0);
  await expect(title).toHaveValue('Draft B');
  await expect(option(dsA)).toHaveText('A renamed');

  await select.selectOption(dsA);
  await submitOnAThenDraftOnB('First');
  await select.selectOption(dsA);
  await title.fill('Second');
  await submit.click();
  await expect(submit).toBeDisabled();
  expect(sent).toEqual(['A renamed', 'Fails', 'First']);
  gates.pop()?.();
  await expect.poll(() => sent).toEqual(['A renamed', 'Fails', 'First', 'Second']);
  await expect.poll(() => gates.length).toBe(1);
  await expect(option(dsA)).toHaveText('First');
  await expect(title).toHaveValue('Second');
  gates.pop()?.();
  await expect(option(dsA)).toHaveText('Second');
  await expect(submit).toBeEnabled();
});
