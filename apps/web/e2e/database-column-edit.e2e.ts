import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';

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
  const switcher = page.locator('#workspace-switcher');
  await expect(switcher.locator(`option[value="${wsId}"]`)).toHaveCount(1);
  await switcher.selectOption(wsId);
}

async function openTasks(page: Page, rowCount = 3) {
  const wsId = await seedWorkspace();
  const dsId = await seedDatabase(wsId, 'Tasks', rowCount);
  const dsPath = `/v1/workspaces/${wsId}/data-sources/${dsId}`;
  const panel = page.locator('section[aria-label="Databases"]');
  const table = panel.locator('table[aria-label="Database rows"]');
  const form = panel.getByRole('form', { name: 'Change column', exact: true });
  const button = (name: string) => panel.getByRole('button', { name, exact: true });
  const control = (name: string) => panel.getByLabel(name, { exact: true });
  const ui = {
    wsId,
    dsId,
    dsPath,
    panel,
    form,
    button,
    control,
    database: panel.locator('#database-select'),
    count: panel.getByTestId('db-rows-count'),
    alert: panel.getByTestId('change-column-error'),
    confirm: panel.getByRole('region', { name: 'Confirm delete column', exact: true }),
    cells: (column: string) => table.locator(`tbody td[data-column="${column}"]`),
    column: control('Column to change'),
    newName: control('New column name'),
    rename: async (from: string, to: string): Promise<void> => {
      await ui.column.selectOption(from);
      await ui.newName.fill(to);
      await button('Rename column').click();
    },
    expectColumns: async (names: readonly string[]): Promise<void> => {
      await expect(table.locator('thead th > span')).toHaveText([...names]);
      await expect(ui.column.locator('option')).toHaveText(['Select a column', ...names]);
      for (const select of ['Filter property', 'Sort property']) {
        await expect(control(select).locator('option')).toHaveText([/^No /, ...names]);
      }
      const inputs = panel.getByRole('form', { name: 'Add row', exact: true }).locator('input');
      const labels = await inputs.evaluateAll((all) => all.map((el) => el.ariaLabel));
      expect(labels).toEqual(names.map((name) => `Row ${name}`));
    },
    addView: (name: string, config: unknown) => seedPost(`${dsPath}/views`, { name, config }),
    reopen: async (): Promise<void> => {
      await page.reload();
      await openWorkspace(page, wsId);
      await expect(ui.database).toHaveValue(dsId);
      await expect(button('Save view')).toBeEnabled();
    },
  };
  await page.goto('/');
  await page.getByLabel('Stub user subject').fill('alice');
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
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
  await control('Saved view name').fill('By notes');
  await button('Save view').click();
  await expect(control('Saved view').locator('option:checked')).toHaveText('By notes');
  await control('Saved view name').fill('unsaved view');
  await control('Row Name').fill('New row');
  await control('Row Notes').fill('note draft');
  await ui.panel.getByTestId('edit-row-button').last().click();
  await control('Edit Notes').fill('note edited');
  const titles = await ui.cells('Name').allTextContents();
  const notes = await ui.cells('Notes').allTextContents();

  const gates: Array<() => void> = [];
  await page.route('**/properties/Notes', async (route) => {
    await new Promise<void>((resolve) => gates.push(resolve));
    await route.continue();
  });
  const rowRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/rows')) rowRequests.push(request.method());
  });
  await ui.rename('Notes', '  Remarks ');
  await expect.poll(() => gates.length).toBe(1);
  for (const name of [
    'Rename column',
    'Delete column',
    'Apply filter and sort',
    'Add row',
    'Save view',
    'Apply view',
    'Export CSV',
    'Save row changes',
    'Create database',
  ]) {
    await expect(button(name)).toBeDisabled();
  }
  await control('Row Notes').fill('note typed meanwhile');
  gates.pop()?.();

  await ui.expectColumns(['Name', 'Remarks', 'Score', 'a/b %']);
  await expect(button('Rename column')).toBeEnabled();
  await expect(ui.alert).toHaveCount(0);
  await expect(ui.column).toHaveValue('Remarks');
  await expect(ui.newName).toHaveValue('');
  await expect(ui.count).toHaveText('205');
  expect(rowRequests).toEqual([]);
  expect(await ui.cells('Name').allTextContents()).toEqual(titles);
  expect(await ui.cells('Remarks').allTextContents()).toEqual(notes);
  await expect(control('Filter property')).toHaveValue('Remarks');
  await expect(control('Filter operator')).toHaveValue('contains');
  await expect(control('Filter value')).toHaveValue('note');
  await expect(control('Sort property')).toHaveValue('Remarks');
  await expect(control('Sort order')).toHaveValue('desc');
  await expect(control('Row Name')).toHaveValue('New row');
  await expect(control('Row Remarks')).toHaveValue('note typed meanwhile');
  await expect(control('Edit Remarks')).toHaveValue('note edited');
  await expect(control('Saved view name')).toHaveValue('unsaved view');

  await button('Save row changes').click();
  await expect(ui.panel.getByTestId('edit-row-form')).toHaveCount(0);
  await expect(ui.cells('Remarks').filter({ hasText: 'note edited' })).toHaveCount(1);
  await expect(control('Row Remarks')).toHaveValue('note typed meanwhile');
  await button('Add row').click();
  await expect(ui.cells('Remarks').first()).toHaveText('note typed meanwhile');
  await expect(control('Row Remarks')).toHaveValue('');
  await control('Filter property').selectOption('');
  await control('Sort property').selectOption('');
  await button('Apply view').click();
  await expect(control('Filter property')).toHaveValue('Remarks');
  await expect(control('Sort property')).toHaveValue('Remarks');
  await expect(ui.panel.getByTestId('db-error')).toHaveCount(0);

  await ui.reopen();
  await ui.expectColumns(['Name', 'Remarks', 'Score', 'a/b %']);
  await expect(ui.count).toHaveText('200');
  await control('Saved view').selectOption({ label: 'By notes' });
  await button('Apply view').click();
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
  await ui.control('Saved view').selectOption({ label: 'Middle' });
  await ui.button('Apply view').click();
  await expect(ui.count).toHaveText('1');
  await ui.rename('Score', 'Points');
  await expect(ui.panel.getByTestId('active-view-status')).toHaveText(
    'View "Middle" is active. Filters: Points greater than "0" and Points less than "2". ' +
      'Sorts: Points descending.',
  );
  await expect(ui.cells('Points')).toHaveText(['1']);
  await expect(ui.button('Apply view')).toBeEnabled();
  await ui.button('Apply view').click();
  await expect(ui.button('Apply view')).toBeEnabled();
  await expect(ui.panel.getByTestId('active-view-status')).toContainText('Points less than "2"');
  await expect(ui.count).toHaveText('1');
  await expect(ui.panel.getByTestId('db-error')).toHaveCount(0);
});

test('rejects an empty or unchanged name without a request and reports a name conflict', async ({
  page,
}) => {
  const ui = await openTasks(page);
  const sent = recordChanges(page);
  await expect(ui.button('Rename column')).toBeDisabled();
  await ui.rename('Notes', '   ');
  await expect(ui.alert).toHaveAttribute('role', 'alert');
  await expect(ui.alert).toHaveText('New column name must not be empty');
  await ui.rename('Notes', ' Notes ');
  await expect(ui.alert).toHaveText('New column name must be different from the current name');
  expect(sent).toEqual([]);

  await ui.rename('Notes', 'Score');
  await expect(ui.alert).toHaveText(
    'Column not renamed: Property name already exists in data source',
  );
  expect(sent).toEqual(['PATCH Notes']);
  await expect(ui.newName).toHaveValue('Score');
  await ui.expectColumns(['Name', 'Notes', 'Score', 'a/b %']);
  await expect(ui.cells('Notes').first()).toContainText('note');
});

test('deletes a column only after the confirmation and resets its filter', async ({ page }) => {
  const ui = await openTasks(page);
  const { control, button } = ui;
  const sent = recordChanges(page);
  await ui.column.selectOption('Name');
  await expect(button('Rename column')).toBeEnabled();
  await expect(button('Delete column')).toBeDisabled();
  await control('Filter property').selectOption('Notes');
  await control('Filter value').fill('note 1');
  await control('Sort property').selectOption('Score');
  await control('Sort order').selectOption('desc');
  await button('Apply filter and sort').click();
  await expect(ui.count).toHaveText('1');
  await control('Row Notes').fill('lost');
  await control('Row Score').fill('7');

  await ui.column.selectOption('Notes');
  await button('Delete column').click();
  await expect(ui.confirm).toContainText(
    'The values of this column are lost for all rows and cannot be restored.',
  );
  await ui.confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(ui.confirm).toHaveCount(0);
  await button('Delete column').click();
  await ui.column.selectOption('Score');
  await expect(ui.confirm).toHaveCount(0);
  expect(sent).toEqual([]);
  await ui.expectColumns(['Name', 'Notes', 'Score', 'a/b %']);
  await expect(ui.count).toHaveText('1');

  await ui.column.selectOption('Notes');
  await button('Delete column').click();
  await button('Confirm delete column').click();
  await ui.expectColumns(['Name', 'Score', 'a/b %']);
  await expect(ui.count).toHaveText('3');
  await expect(ui.cells('Score')).toHaveText(['2', '1', '0']);
  expect(sent).toEqual(['DELETE Notes']);
  await expect(ui.confirm).toHaveCount(0);
  await expect(ui.alert).toHaveCount(0);
  await expect(ui.column).toHaveValue('');
  await expect(control('Filter property')).toHaveValue('');
  await expect(control('Filter value')).toHaveValue('');
  await expect(control('Sort property')).toHaveValue('Score');
  await expect(control('Sort order')).toHaveValue('desc');
  await expect(control('Row Score')).toHaveValue('7');

  await ui.reopen();
  await ui.expectColumns(['Name', 'Score', 'a/b %']);
  await expect(ui.count).toHaveText('3');
});

test('explains that a saved view uses the column', async ({ page }) => {
  const ui = await openTasks(page);
  await ui.addView('Sorted', { filters: [], sorts: [{ prop: 'Notes', order: 'asc' }] });
  await ui.column.selectOption('Notes');
  await ui.button('Delete column').click();
  await ui.button('Confirm delete column').click();
  await expect(ui.alert).toHaveAttribute('role', 'alert');
  await expect(ui.alert).toContainText('a saved view filters or sorts by this column');
  await ui.expectColumns(['Name', 'Notes', 'Score', 'a/b %']);
  await expect(ui.cells('Notes').first()).toContainText('note');
});

test('renames and deletes a column named a/b %', async ({ page }) => {
  const ui = await openTasks(page);
  const sent = recordChanges(page);
  const values = await ui.cells('a/b %').allTextContents();
  await ui.rename('a/b %', '50% / c?#');
  await ui.expectColumns(['Name', 'Notes', 'Score', '50% / c?#']);
  expect(await ui.cells('50% / c?#').allTextContents()).toEqual(values);
  await expect(ui.button('Rename column')).toBeEnabled();
  await ui.rename('50% / c?#', 'a/b %');
  await ui.expectColumns(['Name', 'Notes', 'Score', 'a/b %']);
  await expect(ui.button('Delete column')).toBeEnabled();
  await ui.button('Delete column').click();
  await ui.button('Confirm delete column').click();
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
  await ui.rename('Notes', 'Mine');
  await expect(ui.alert).toContainText('Column not renamed: Property not found');
  await expect(ui.alert).toContainText('The columns were loaded again');
  await ui.expectColumns(['Name', 'Theirs', 'Score', 'a/b %']);
  await expect(ui.count).toHaveText('3');
  await expect(ui.cells('Theirs').first()).toContainText('note');
  await expect(ui.control('Filter property')).toHaveValue('');
  await expect(ui.newName).toHaveValue('Mine');
  await expect(ui.button('Create database')).toBeEnabled();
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
    await expect(ui.button('Save view')).toBeEnabled();
    await ui.rename(from, to);
    await expect.poll(() => gates.length).toBe(1);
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
    await expect(ui.control('Row Notes')).toHaveValue('draft');
    await expect(ui.control('Filter property')).toHaveValue('Notes');
    await expect(ui.newName).toHaveValue('');
  };
  const useOther = async (dsId: string): Promise<void> => {
    await ui.database.selectOption(dsId);
    await expect(ui.count).toHaveText('1');
    await ui.control('Row Notes').fill('draft');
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
  await ui.control('Row Remarks').fill('typed after the return');
  await expect(ui.button('Rename column')).toBeDisabled();
  await finish(false);
  await ui.expectColumns(['Name', 'Back', 'Score', 'a/b %']);
  await expect(ui.cells('Back').first()).toContainText('note');
  await expect(ui.control('Row Back')).toHaveValue('typed after the return');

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
  await page.getByLabel('Stub user subject').fill('bob');
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await expect(page.locator(`#workspace-switcher option[value="${ui.wsId}"]`)).toHaveCount(0);
  await finish(false);
  await expect(ui.alert).toHaveCount(0);
  await expect(ui.form).toHaveCount(0);
  await expect(page.getByText('Last', { exact: true })).toHaveCount(0);
});
