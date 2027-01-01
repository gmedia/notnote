import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import {
  chooseColumnMenuItem,
  columnMenuButton,
  deleteColumn,
  openColumnMenu,
  openRenameDialog,
  renameColumn,
  renameDialog,
} from './column-menu.ts';
import { addRow, cellIn, editCell, leaveRow, openCell } from './database-cells.ts';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';
import {
  chooseWorkspace,
  openDatabases,
  switchStubUser,
  workspaceOption,
} from './shell-helpers.ts';
import * as vt from './view-tabs.ts';

const workspacesToClean: string[] = [];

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

async function send(method: string, path: string, status: number, body?: unknown): Promise<string> {
  const res = await fetch(`${apiOrigin}${path}`, {
    method,
    headers: {
      authorization: 'Bearer stub:alice',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  expect(res.status, `${method} ${path} -> ${res.status}: ${text}`).toBe(status);
  return text;
}

async function seedPost<T>(path: string, body: unknown): Promise<T> {
  return JSON.parse(await send('POST', path, 201, body)) as T;
}

async function seedWorkspace(): Promise<string> {
  const slug = `ws-column-edit-${randomBytes(4).toString('hex')}`;
  const { id } = await seedPost<{ id: string }>('/v1/workspaces', { name: slug, slug });
  workspacesToClean.push(id);
  return id;
}

async function seedDatabase(wsId: string, title: string, rowCount: number): Promise<string> {
  const { dataSourceId } = await seedPost<{ dataSourceId: string }>(
    `/v1/workspaces/${wsId}/databases`,
    {
      title,
      properties: [
        { name: 'Name', type: 'title' },
        { name: 'Notes', type: 'text' },
        { name: 'Score', type: 'number' },
        { name: 'a/b %', type: 'text' },
      ],
    },
  );
  for (let start = 0; start < rowCount; start += 50) {
    const items = Array.from({ length: Math.min(50, rowCount - start) }, (_, i) => {
      const n = start + i;
      const Name = `${title} ${n}`;
      return { values: { Name, Notes: `note ${n}`, Score: n, 'a/b %': `odd ${n}` } };
    });
    await seedPost(`/v1/workspaces/${wsId}/data-sources/${dataSourceId}/bulk-rows`, { items });
  }
  return dataSourceId;
}

async function openWorkspace(page: Page, wsId: string): Promise<void> {
  await expect(workspaceOption(page, wsId)).toHaveCount(1);
  await chooseWorkspace(page, wsId);
  await openDatabases(page);
}

async function openTasks(page: Page, rowCount = 3) {
  const wsId = await seedWorkspace();
  const dsId = await seedDatabase(wsId, 'Tasks', rowCount);
  const dsPath = `/v1/workspaces/${wsId}/data-sources/${dsId}`;
  const panel = page.locator('section[aria-label="Databases"]');
  const table = panel.locator('table[aria-label="Database rows"]');
  const button = (name: string) => panel.getByRole('button', { name, exact: true });
  const control = (name: string) => panel.getByLabel(name, { exact: true });
  const ui = {
    wsId,
    dsId,
    dsPath,
    panel,
    button,
    control,
    database: panel.locator('#database-select'),
    count: panel.getByTestId('db-rows-count'),
    alert: panel.getByTestId('change-column-error'),
    cells: (column: string) => table.locator(`tbody td[data-column="${column}"]`),
    rename: (from: string, to: string): Promise<void> => renameColumn(page, from, to),
    expectColumns: async (names: readonly string[]): Promise<void> => {
      await expect(table.locator('thead th > span')).toHaveText([...names]);
      for (const select of ['Filter property', 'Sort property']) {
        await expect(control(select).locator('option')).toHaveText([/^No /, ...names]);
      }
      await expect
        .poll(async () => {
          const cells = table.locator('tbody tr').first().locator('td[data-cell]');
          return cells.evaluateAll((all) => all.map((td) => td.dataset['column']));
        })
        .toEqual([...names]);
    },
    addView: (name: string, config: unknown) => seedPost(`${dsPath}/views`, { name, config }),
    reopen: async (): Promise<void> => {
      await page.reload();
      await openWorkspace(page, wsId);
      await expect(ui.database).toHaveValue(dsId);
      await expect(vt.addViewButton(page)).toBeEnabled();
    },
  };
  await page.goto('/');
  await switchStubUser(page, 'alice');
  await openWorkspace(page, wsId);
  await expect(ui.database.locator(`option[value="${dsId}"]`)).toHaveCount(1);
  await ui.database.selectOption(dsId);
  await expect(ui.count).toHaveText(String(Math.min(rowCount, 200)));
  await ui.expectColumns(['Name', 'Notes', 'Score', 'a/b %']);
  return ui;
}

function recordChanges(page: Page): string[] {
  const sent: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.includes('/properties/')) {
      sent.push(`${request.method()} ${pathname.split('/properties/')[1]}`);
    }
  });
  return sent;
}

test('renames a column with an active filter, drafts and a saved view, then reloads', async ({
  page,
}) => {
  const ui = await openTasks(page, 205);
  const { control, button } = ui;
  await control('Filter property').selectOption('Notes');
  await control('Filter operator').selectOption('contains');
  await control('Filter value').fill('note');
  await control('Sort property').selectOption('Notes');
  await control('Sort order').selectOption('desc');
  await button('Apply filter and sort').click();
  await expect(ui.count).toHaveText('200');
  await button('Load more rows').click();
  await expect(ui.count).toHaveText('205');
  await vt.addViewTab(page, { name: 'By notes' });
  await button('Load more rows').click();
  await expect(ui.count).toHaveText('205');
  const addDialog = await vt.openAddDialog(page);
  await vt.viewDialog(page, 'Add').input.fill('unsaved view');
  await vt.cancelDialog(addDialog);
  const lastRow = ui.panel.locator('tbody tr').last();
  await editCell(ui.panel, cellIn(lastRow, 'Notes'), 'note 0 edited');
  await expect(ui.count).toHaveText('205');
  await (await openCell(cellIn(lastRow, 'Score'))).fill('typed text');
  const titles = await ui.cells('Name').allTextContents();
  const notes = await ui.cells('Notes').allTextContents();

  const gates = [];
  await page.route('**/properties/Notes', async (route) => {
    await new Promise<void>((resolve) => gates.push(resolve));
    await route.continue();
  });
  const rowRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/rows')) rowRequests.push(request.method());
  });
  const rename = await openRenameDialog(page, 'Notes');
  await rename.getByLabel('New column name', { exact: true }).fill('  Remarks ');
  await rename.getByRole('button', { name: 'Rename column', exact: true }).click();
  await expect.poll(() => gates.length).toBe(1);
  await expect(rename.getByRole('button', { name: 'Rename column', exact: true })).toBeDisabled();
  for (const name of [
    'Apply filter and sort',
    'New',
    'Add view',
    'Save for everyone',
    'Export CSV',
    'Create database',
  ]) {
    await expect(button(name)).toBeDisabled();
  }
  gates.pop()?.();

  await expect(rename).toHaveCount(0);
  await ui.expectColumns(['Name', 'Remarks', 'Score', 'a/b %']);
  await expect(ui.alert).toHaveCount(0);
  await expect(ui.count).toHaveText('205');
  expect(rowRequests).toEqual([]);
  expect(await ui.cells('Name').allTextContents()).toEqual(titles);
  expect(await ui.cells('Remarks').allTextContents()).toEqual(notes);
  await expect(control('Filter property')).toHaveValue('Remarks');
  await expect(control('Filter operator')).toHaveValue('contains');
  await expect(control('Filter value')).toHaveValue('note');
  await expect(control('Sort property')).toHaveValue('Remarks');
  await expect(control('Sort order')).toHaveValue('desc');
  await expect(control('Edit Score')).toHaveValue('typed text');
  await vt.openAddDialog(page);
  await expect(vt.viewDialog(page, 'Add').input).toHaveValue('unsaved view');
  await vt.cancelDialog(addDialog);

  await control('Edit Score').fill('7');
  await control('Edit Score').press('Enter');
  await leaveRow(ui.panel);
  await expect(ui.cells('Remarks').filter({ hasText: 'note 0 edited' })).toHaveCount(1);
  await addRow(ui.panel, 'New row', new Map([['Remarks', 'note typed meanwhile']]));
  await expect(ui.cells('Remarks').first()).toHaveText('note typed meanwhile');
  await control('Filter property').selectOption('');
  await control('Sort property').selectOption('');
  await vt.resetViewChanges(page);
  await expect(control('Filter property')).toHaveValue('Remarks');
  await expect(control('Sort property')).toHaveValue('Remarks');
  await expect(ui.panel.getByTestId('db-error')).toHaveCount(0);

  await ui.reopen();
  await ui.expectColumns(['Name', 'Remarks', 'Score', 'a/b %']);
  await vt.openPlainTable(page);
  await expect(ui.count).toHaveText('200');
  await vt.applyViewTab(page, 'By notes');
  await expect(control('Filter property')).toHaveValue('Remarks');
  await expect(ui.cells('Remarks').first()).toHaveText('note typed meanwhile');
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(stored).not.toContain('Remarks');
});

test('shows the new name in an active view that the server applies', async ({ page }) => {
  const ui = await openTasks(page);
  await ui.addView('Middle', {
    filters: [
      { prop: 'Score', op: 'gt', value: '0' },
      { prop: 'Score', op: 'lt', value: '2' },
    ],
    sorts: [{ prop: 'Score', order: 'desc' }],
  });
  await ui.reopen();
  await vt.applyViewTab(page, 'Middle');
  await expect(ui.count).toHaveText('1');
  await ui.rename('Score', 'Points');
  await expect(ui.panel.getByTestId('active-view-status')).toHaveText(
    'View "Middle" is active. Filters: Points greater than "0" and Points less than "2". ' +
      'Sorts: Points descending.',
  );
  await expect(ui.cells('Points')).toHaveText(['1']);
  await expect(vt.addViewButton(page)).toBeEnabled();
  await vt.resetViewChanges(page);
  await expect(ui.panel.getByTestId('active-view-status')).toContainText('Points less than "2"');
  await expect(ui.count).toHaveText('1');
  await expect(ui.panel.getByTestId('db-error')).toHaveCount(0);
});

test('rejects an empty or unchanged name without a request and reports a name conflict', async ({
  page,
}) => {
  const ui = await openTasks(page);
  const sent = recordChanges(page);
  const dialog = await openRenameDialog(page, 'Notes');
  const input = dialog.getByLabel('New column name', { exact: true });
  const submit = dialog.getByRole('button', { name: 'Rename column', exact: true });
  await input.fill('   ');
  await submit.click();
  await expect(ui.alert).toHaveAttribute('role', 'alert');
  await expect(ui.alert).toHaveText('New column name must not be empty');
  await input.fill(' Notes ');
  await submit.click();
  await expect(ui.alert).toHaveText('New column name must be different from the current name');
  expect(sent).toEqual([]);

  await input.fill('Score');
  await submit.click();
  await expect(ui.alert).toHaveText(
    'Column not renamed: Property name already exists in data source',
  );
  expect(sent).toEqual(['PATCH Notes']);
  await expect(input).toHaveValue('Score');
  await ui.expectColumns(['Name', 'Notes', 'Score', 'a/b %']);
  await expect(ui.cells('Notes').first()).toContainText('note');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

test('deletes a column only after the confirmation and resets its filter', async ({ page }) => {
  const ui = await openTasks(page);
  const { control, button } = ui;
  const sent = recordChanges(page);
  const nameMenu = await openColumnMenu(page, 'Name');
  await expect(nameMenu.getByRole('menuitem', { name: 'Rename', exact: true })).toBeEnabled();
  await expect(nameMenu.getByRole('menuitem', { name: 'Delete', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await control('Filter property').selectOption('Notes');
  await control('Filter value').fill('note 1');
  await control('Sort property').selectOption('Score');
  await control('Sort order').selectOption('desc');
  await button('Apply filter and sort').click();
  await expect(ui.count).toHaveText('1');

  await chooseColumnMenuItem(page, 'Notes', 'Delete');
  const confirm = page.getByRole('alertdialog', { name: 'Delete column', exact: true });
  await expect(confirm).toContainText(
    'The values of this column are lost for all rows and cannot be restored.',
  );
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  const scoreMenu = await openColumnMenu(page, 'Score');
  await scoreMenu.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await expect(confirm).toHaveCount(1);
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(sent).toEqual([]);
  await ui.expectColumns(['Name', 'Notes', 'Score', 'a/b %']);
  await expect(ui.count).toHaveText('1');

  await deleteColumn(page, 'Notes');
  await ui.expectColumns(['Name', 'Score', 'a/b %']);
  await expect(ui.count).toHaveText('3');
  await expect(ui.cells('Score')).toHaveText(['2', '1', '0']);
  expect(sent).toEqual(['DELETE Notes']);
  await expect(confirm).toHaveCount(0);
  await expect(ui.alert).toHaveCount(0);
  await expect(control('Filter property')).toHaveValue('');
  await expect(control('Filter value')).toHaveValue('');
  await expect(control('Sort property')).toHaveValue('Score');
  await expect(control('Sort order')).toHaveValue('desc');

  await ui.reopen();
  await ui.expectColumns(['Name', 'Score', 'a/b %']);
  await expect(ui.count).toHaveText('3');
});

test('explains that a saved view uses the column', async ({ page }) => {
  const ui = await openTasks(page);
  await ui.addView('Sorted', { filters: [], sorts: [{ prop: 'Notes', order: 'asc' }] });
  await chooseColumnMenuItem(page, 'Notes', 'Delete');
  const confirm = page.getByRole('alertdialog', { name: 'Delete column', exact: true });
  await confirm.getByRole('button', { name: 'Confirm delete column', exact: true }).click();
  await expect(ui.alert).toHaveAttribute('role', 'alert');
  await expect(ui.alert).toContainText('a saved view filters or sorts by this column');
  await ui.expectColumns(['Name', 'Notes', 'Score', 'a/b %']);
  await expect(ui.cells('Notes').first()).toContainText('note');
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirm).toHaveCount(0);
});

test('renames and deletes a column named a/b %', async ({ page }) => {
  const ui = await openTasks(page);
  const sent = recordChanges(page);
  const values = await ui.cells('a/b %').allTextContents();
  await ui.rename('a/b %', '50% / c?#');
  await ui.expectColumns(['Name', 'Notes', 'Score', '50% / c?#']);
  expect(await ui.cells('50% / c?#').allTextContents()).toEqual(values);
  await ui.rename('50% / c?#', 'a/b %');
  await ui.expectColumns(['Name', 'Notes', 'Score', 'a/b %']);
  await deleteColumn(page, 'a/b %');
  await ui.expectColumns(['Name', 'Notes', 'Score']);
  expect(sent).toEqual(['PATCH a%2Fb%20%25', 'PATCH 50%25%20%2F%20c%3F%23', 'DELETE a%2Fb%20%25']);
  await ui.reopen();
  await ui.expectColumns(['Name', 'Notes', 'Score']);
});

test('loads the columns again when another user renamed the column', async ({ page }) => {
  const ui = await openTasks(page);
  await ui.control('Filter property').selectOption('Notes');
  await ui.control('Filter value').fill('note 1');
  await ui.button('Apply filter and sort').click();
  await expect(ui.count).toHaveText('1');
  await send('PATCH', `${ui.dsPath}/properties/Notes`, 200, { name: 'Theirs' });
  const dialog = await openRenameDialog(page, 'Notes');
  const input = dialog.getByLabel('New column name', { exact: true });
  await input.fill('Mine');
  await dialog.getByRole('button', { name: 'Rename column', exact: true }).click();
  await expect(ui.alert).toContainText('Column not renamed: Property not found');
  await expect(ui.alert).toContainText('The columns were loaded again');
  await ui.expectColumns(['Name', 'Theirs', 'Score', 'a/b %']);
  await expect(ui.count).toHaveText('3');
  await expect(ui.cells('Theirs').first()).toContainText('note');
  await expect(ui.control('Filter property')).toHaveValue('');
  await expect(input).toHaveValue('Mine');
  await expect(ui.button('Create database')).toBeEnabled();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await ui.rename('Theirs', 'Mine');
  await ui.expectColumns(['Name', 'Mine', 'Score', 'a/b %']);
  await expect(ui.alert).toHaveCount(0);
});

test('a late response does not touch another database, workspace or user', async ({ page }) => {
  const ui = await openTasks(page);
  const otherDs = await seedDatabase(ui.wsId, 'Other', 1);
  const otherWs = await seedWorkspace();
  const elsewhereDs = await seedDatabase(otherWs, 'Elsewhere', 1);
  await ui.reopen();
  const columns = ['Name', 'Notes', 'Score', 'a/b %'];

  const gates: Array<(fail: boolean) => void> = [];
  await page.route(`**/data-sources/${ui.dsId}/properties/*`, async (route) => {
    const fail = await new Promise<boolean>((resolve) => gates.push(resolve));
    if (!fail) return route.continue();
    return route.fulfill({
      status: 500,
      json: { error: { code: 'internal_error', message: 'Late failure' } },
    });
  });
  const startRename = async (from: string, to: string): Promise<void> => {
    await expect(vt.addViewButton(page)).toBeEnabled();
    const dialog = await openRenameDialog(page, from);
    await dialog.getByLabel('New column name', { exact: true }).fill(to);
    await dialog.getByRole('button', { name: 'Rename column', exact: true }).click();
    await expect.poll(() => gates.length).toBe(1);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toHaveCount(0);
  };
  const finish = async (fail: boolean): Promise<void> => {
    const response = page.waitForResponse((r) => r.url().includes('/properties/'));
    gates.pop()?.(fail);
    await (await response).finished();
    await page.waitForTimeout(300);
  };
  const expectUntouched = async (): Promise<void> => {
    await ui.expectColumns(columns);
    await expect(ui.alert).toHaveCount(0);
    await expect(ui.count).toHaveText('1');
    await expect(ui.control('Edit Score')).toHaveValue('draft');
    await expect(ui.control('Filter property')).toHaveValue('Notes');
  };
  const useOther = async (dsId: string): Promise<void> => {
    await ui.database.selectOption(dsId);
    await expect(ui.count).toHaveText('1');
    await (await openCell(ui.cells('Score').first())).fill('draft');
    await ui.control('Filter property').selectOption('Notes');
  };

  await startRename('Notes', 'Never');
  await useOther(otherDs);
  await finish(true);
  await expectUntouched();
  await ui.database.selectOption(ui.dsId);
  await ui.expectColumns(columns);
  await expect(ui.alert).toHaveCount(0);

  await startRename('Notes', 'Remarks');
  await useOther(otherDs);
  await finish(false);
  await expectUntouched();
  await ui.database.selectOption(ui.dsId);
  await ui.expectColumns(['Name', 'Remarks', 'Score', 'a/b %']);
  await expect(ui.cells('Remarks').first()).toContainText('note');

  await startRename('Remarks', 'Back');
  await ui.database.selectOption(otherDs);
  await expect(ui.count).toHaveText('1');
  await ui.database.selectOption(ui.dsId);
  await expect(ui.count).toHaveText('3');
  await expect(ui.button('New')).toBeDisabled();
  await expect(columnMenuButton(page, 'Name')).toBeDisabled();
  await finish(false);
  await ui.expectColumns(['Name', 'Back', 'Score', 'a/b %']);
  await expect(ui.cells('Back').first()).toContainText('note');
  await editCell(ui.panel, ui.cells('Back').first(), 'typed after the return');
  await expect(ui.cells('Back').filter({ hasText: 'typed after the return' })).toHaveCount(1);

  await startRename('Back', 'Notes');
  await openWorkspace(page, otherWs);
  await expect(ui.database.locator('option')).toHaveText(['Select a database', 'Elsewhere']);
  await useOther(elsewhereDs);
  await finish(false);
  await expectUntouched();

  await openWorkspace(page, ui.wsId);
  await expect(ui.database.locator(`option[value="${ui.dsId}"]`)).toHaveCount(1);
  await ui.database.selectOption(ui.dsId);
  await ui.expectColumns(columns);
  await startRename('Notes', 'Last');
  await switchStubUser(page, 'bob');
  await expect(workspaceOption(page, ui.wsId)).toHaveCount(0);
  await finish(false);
  await expect(ui.alert).toHaveCount(0);
  await expect(renameDialog(page)).toHaveCount(0);
  await expect(page.getByText('Last', { exact: true })).toHaveCount(0);
});
