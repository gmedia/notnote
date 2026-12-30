import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';

const BULK_LIMIT = 50;
const PROPERTIES = [
  { name: 'Name', type: 'title' },
  { name: 'Notes', type: 'text' },
  { name: 'Score', type: 'number' },
  { name: 'Done', type: 'checkbox' },
];
const MORE_COLUMNS = [
  { name: 'Tags', type: 'multi_select', value: ['a', 'b'] },
  { name: 'Choice', type: 'select', value: 'one' },
  { name: 'State', type: 'status', value: 'open' },
  { name: 'Due', type: 'date', value: '2026-01-31' },
  { name: 'Link', type: 'url', value: 'https://example.com' },
  { name: 'Mail', type: 'email', value: 'a@example.com' },
  { name: 'Phone', type: 'phone', value: '+62 812 3456' },
];
const workspacesToClean: string[] = [];

interface ApiRow {
  readonly id: string;
  readonly pageId: string;
  readonly values: Record<string, unknown>;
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

async function send<T>(
  method: string,
  path: string,
  body?: unknown,
  subject = 'alice',
): Promise<T> {
  const res = await fetch(`${apiOrigin}${path}`, {
    method,
    headers: { authorization: `Bearer stub:${subject}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  expect(res.ok, `${method} ${path} -> ${res.status}: ${text}`).toBe(true);
  return JSON.parse(text) as T;
}

async function createWorkspace(subject?: string): Promise<string> {
  const slug = `ws-bulk-edit-${randomBytes(4).toString('hex')}`;
  const { id } = await send<{ id: string }>(
    'POST',
    '/v1/workspaces',
    { name: slug, slug },
    subject,
  );
  workspacesToClean.push(id);
  return id;
}

async function createDatabase(
  wsId: string,
  title: string,
  subject?: string,
  more: typeof MORE_COLUMNS = [],
): Promise<string> {
  const properties = [...PROPERTIES, ...more.map(({ name, type }) => ({ name, type }))];
  const body = { title, properties };
  const path = `/v1/workspaces/${wsId}/databases`;
  return (await send<{ dataSourceId: string }>('POST', path, body, subject)).dataSourceId;
}

async function openTable(page: Page, rowCount: number, more: typeof MORE_COLUMNS = []) {
  const wsId = await createWorkspace();
  const dataSourceId = await createDatabase(wsId, 'Items', 'alice', more);
  const otherDataSourceId = await createDatabase(wsId, 'Other');
  const path = `/v1/workspaces/${wsId}/data-sources/${dataSourceId}`;
  const values = Array.from({ length: rowCount }, (_, i) => ({
    Name: `Item ${String(i + 1).padStart(3, '0')}`,
    Notes: i % 2 === 0 ? 'even' : 'odd',
    Score: i + 1,
    ...Object.fromEntries(more.map(({ name, value }) => [name, value])),
  }));
  for (let start = 0; start < rowCount; start += BULK_LIMIT) {
    const items = values.slice(start, start + BULK_LIMIT).map((item) => ({ values: item }));
    await send('POST', `${path}/bulk-rows`, { items });
  }
  const sizes: number[] = [];
  page.on('request', (request) => {
    if (!request.url().includes('/bulk-rows/')) return;
    const body = request.postDataJSON() as { items?: unknown[]; rowIds?: unknown[] };
    sizes.push((body.items ?? body.rowIds ?? []).length);
  });
  const panel = page.locator('section[aria-label="Databases"]');
  const table = panel.locator('table[aria-label="Database rows"]');
  const button = (name: string) => panel.getByRole('button', { name, exact: true });
  const control = (name: string) => panel.getByLabel(name, { exact: true });
  const database = panel.locator('#database-select');
  const switcher = page.locator('#workspace-switcher');
  const ui = {
    wsId,
    path,
    otherDataSourceId,
    sizes,
    panel,
    button,
    control,
    all: table.getByRole('checkbox', { name: 'Select all loaded rows', exact: true }),
    titles: table.locator('td[data-column="Name"]'),
    checked: table.locator('tbody input[type="checkbox"]:checked'),
    status: panel.getByTestId('bulk-status'),
    error: panel.getByTestId('bulk-error'),
    count: panel.getByTestId('db-rows-count'),
    select: (name: string) => table.getByRole('checkbox', { name: `Select ${name}`, exact: true }),
    cell: (name: string, column: string) =>
      table.locator('tbody tr').filter({ hasText: name }).locator(`td[data-column="${column}"]`),
    rows: async (): Promise<ApiRow[]> => {
      const found: ApiRow[] = [];
      for (let offset: number | null = 0; offset !== null;) {
        const query: string = `${path}/rows?limit=200&offset=${offset}`;
        const loaded = await send<{ rows: ApiRow[]; nextOffset: number | null }>('GET', query);
        found.push(...loaded.rows);
        offset = loaded.nextOffset;
      }
      return found;
    },
    switchUser: async (subject: string): Promise<void> => {
      await page.getByLabel('Stub user subject').fill(subject);
      await page.getByRole('button', { name: 'Switch user', exact: true }).click();
    },
    openWorkspace: async (id = wsId): Promise<void> => {
      await expect(switcher.locator(`option[value="${id}"]`)).toHaveCount(1);
      await switcher.selectOption(id);
    },
    openDatabase: async (id = dataSourceId): Promise<void> => {
      await expect(database.locator(`option[value="${id}"]`)).toHaveCount(1);
      await database.selectOption(id);
    },
  };
  await page.goto('/');
  await ui.switchUser('alice');
  await ui.openWorkspace();
  await ui.openDatabase();
  await expect(ui.count).toHaveText(String(Math.min(rowCount, 200)));
  return ui;
}

async function holdRequests(page: Page, path: string) {
  const gates: Array<() => void> = [];
  await page.route(path, async (route) => {
    const response = await route.fetch();
    await new Promise<void>((resolve) => gates.push(resolve));
    await route.fulfill({ response });
  });
  return gates;
}

test('selects all rows with the keyboard, cancels a deletion and then deletes in several requests', async ({
  page,
}) => {
  const ui = await openTable(page, 120);
  await expect(ui.status).toHaveAttribute('role', 'status');
  await expect(ui.status).toHaveText('');
  await expect(ui.button('Delete selected rows')).toHaveCount(0);

  await ui.select('Item 002').focus();
  await page.keyboard.press('Space');
  await expect(ui.status).toHaveText('1 row selected');
  await expect(ui.button('Delete selected rows')).toBeInViewport();
  await expect(ui.all).toBeChecked({ indeterminate: true });
  await ui.all.focus();
  await page.keyboard.press('Space');
  await expect(ui.all).toBeChecked();
  await expect(ui.status).toHaveText('120 rows selected');
  await expect(ui.checked).toHaveCount(120);

  await ui.button('Delete selected rows').focus();
  await page.keyboard.press('Enter');
  const confirm = ui.panel.getByRole('region', { name: 'Confirm delete selected rows' });
  await expect(confirm).toContainText('Delete 120 rows?');
  await confirm.getByRole('button', { name: 'Cancel' }).focus();
  await page.keyboard.press('Enter');
  await expect(confirm).toHaveCount(0);
  await expect(ui.panel.getByRole('group', { name: 'Selected rows', exact: true })).toBeFocused();
  await expect(ui.status).toHaveText('120 rows selected');
  expect(ui.sizes).toEqual([]);
  expect(await ui.rows()).toHaveLength(120);

  const gates = await holdRequests(page, '**/bulk-rows/delete');
  await ui.button('Delete selected rows').click();
  await ui.button('Confirm delete 120 rows').focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => gates.length).toBe(1);
  await expect(ui.status).toHaveText('Deleting rows: 0 of 120');
  await expect(ui.all).toBeDisabled();
  expect(ui.sizes).toEqual([50]);
  gates[0]?.();
  await expect.poll(() => gates.length).toBe(2);
  await expect(ui.status).toHaveText('Deleting rows: 50 of 120');
  gates[1]?.();
  await expect.poll(() => gates.length).toBe(3);
  gates[2]?.();
  await expect(ui.count).toHaveText('0');
  await expect(ui.status).toHaveText('');
  await expect(ui.error).toHaveCount(0);
  await expect(ui.panel.getByRole('group', { name: 'Selected rows', exact: true })).toBeFocused();
  expect(ui.sizes).toEqual([50, 50, 20]);
  expect(await ui.rows()).toEqual([]);
});

test('sets a value for three rows and removes a value', async ({ page }) => {
  const ui = await openTable(page, 5);
  const names = ['Item 001', 'Item 003', 'Item 004'];
  const valuesOf = async (column: string) =>
    new Map((await ui.rows()).map(({ values }) => [values['Name'], values[column]] as const));
  for (const name of names) await ui.select(name).check();
  await expect(ui.status).toHaveText('3 rows selected');
  await ui.button('Set value for selected rows').click();
  await expect(ui.control('Column to set').locator('option')).toHaveText([
    ...['Select a column', 'Notes', 'Score', 'Done'],
  ]);
  await expect(ui.button('Set value for 3 rows')).toBeDisabled();

  await ui.control('Column to set').selectOption('Score');
  await expect(ui.control('Value to set')).toHaveAttribute('type', 'number');
  await ui.control('Value to set').fill('42');
  await page.keyboard.press('Enter');
  for (const name of names) await expect(ui.cell(name, 'Score')).toHaveText('42');
  await expect(ui.cell('Item 002', 'Score')).toHaveText('2');
  await expect(ui.status).toHaveText('3 rows selected');
  expect(await valuesOf('Score')).toEqual(
    new Map([
      ...names.map((name) => [name, 42] as const),
      ...([
        ['Item 002', 2],
        ['Item 005', 5],
      ] as const),
    ]),
  );

  await ui.button('Set value for selected rows').click();
  await ui.control('Column to set').selectOption('Done');
  await ui.control('Value to set').check();
  await ui.button('Set value for 3 rows').click();
  for (const name of names) await expect(ui.cell(name, 'Done')).toHaveText('true');

  await ui.button('Set value for selected rows').click();
  await ui.control('Column to set').selectOption('Notes');
  await expect(ui.control('Value to set')).toHaveValue('');
  await ui.button('Set value for 3 rows').click();
  for (const name of names) await expect(ui.cell(name, 'Notes')).toHaveText('');
  await expect(ui.cell('Item 002', 'Notes')).toHaveText('odd');
  expect(ui.sizes).toEqual([3, 3, 3]);

  await ui.button('Clear selection').click();
  await expect(ui.status).toHaveText('');
  await expect(ui.checked).toHaveCount(0);
  await expect(ui.error).toHaveCount(0);
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(stored).not.toContain('Item');
});

test('removes the values of every type, but not for a number that is only half typed', async ({
  page,
}) => {
  const ui = await openTable(page, 3, MORE_COLUMNS);
  const removed = ['Notes', 'Score', ...MORE_COLUMNS.map(({ name }) => name)];
  const before = new Map((await ui.rows()).map(({ values }) => [values['Name'], values]));
  await ui.select('Item 001').check();
  await ui.select('Item 003').check();

  await ui.button('Set value for selected rows').click();
  await ui.control('Column to set').selectOption('Done');
  await expect(ui.panel.getByText('An empty value removes the value.')).toHaveCount(0);
  await ui.control('Column to set').selectOption('Score');
  await expect(ui.panel.getByText('An empty value removes the value.')).toBeVisible();
  await ui.control('Value to set').pressSequentially('1e');
  await expect(ui.control('Value to set')).toHaveValue('');
  await ui.button('Set value for 2 rows').click();
  await expect(ui.control('Value to set')).toBeFocused();
  await expect(ui.status).toHaveText('2 rows selected');
  expect(ui.sizes).toEqual([]);
  await expect(ui.cell('Item 001', 'Score')).toHaveText('1');
  await ui.button('Cancel').click();

  for (const name of removed) {
    await expect(ui.cell('Item 001', name)).not.toHaveText('');
    await ui.button('Set value for selected rows').click();
    await ui.control('Column to set').selectOption(name);
    await expect(ui.control('Value to set')).toHaveValue('');
    await ui.button('Set value for 2 rows').click();
    await expect(ui.cell('Item 001', name)).toHaveText('');
    await expect(ui.cell('Item 003', name)).toHaveText('');
    await expect(ui.cell('Item 002', name)).not.toHaveText('');
    await expect(ui.error).toHaveCount(0);
  }
  expect(ui.sizes).toEqual(removed.map(() => 2));
  const after = new Map((await ui.rows()).map(({ values }) => [values['Name'], values]));
  expect(after).toEqual(
    new Map([
      ['Item 001', { Name: 'Item 001' }],
      ['Item 002', before.get('Item 002')],
      ['Item 003', { Name: 'Item 003' }],
    ]),
  );
});

test('stops at a failing row, names it and keeps the unchanged rows selected', async ({ page }) => {
  const ui = await openTable(page, 120);
  const names = await ui.titles.allTextContents();
  const failing = names[69] ?? '';
  const parentId = (await ui.rows()).find((row) => row.values['Name'] === failing)?.pageId;
  await send('POST', `/v1/workspaces/${ui.wsId}/pages`, { title: 'Child', parentId });

  await ui.all.check();
  await ui.button('Delete selected rows').click();
  await ui.button('Confirm delete 120 rows').click();
  await expect(ui.error).toHaveAttribute('role', 'alert');
  await expect(ui.error).toHaveText(
    `50 of 120 rows deleted. The row "${failing}" failed: Page has child pages.`,
  );
  expect(ui.sizes).toEqual([50, 50]);
  await expect(ui.status).toHaveText('70 rows selected');
  expect(await ui.titles.allTextContents()).toEqual(names.slice(50));
  await expect(ui.all).toBeChecked();
  expect(await ui.rows()).toHaveLength(70);

  await ui.select(failing).uncheck();
  await ui.button('Delete selected rows').click();
  await ui.button('Confirm delete 69 rows').click();
  await expect(ui.titles).toHaveText([failing]);
  await expect(ui.error).toHaveCount(0);
  expect(ui.sizes).toEqual([50, 50, 50, 19]);
});

test('keeps a selection across Load more rows and after a reload of all pages', async ({
  page,
}) => {
  const ui = await openTable(page, 250);
  await ui.all.check();
  await expect(ui.status).toHaveText('200 rows selected');
  await ui.button('Load more rows').click();
  await expect(ui.count).toHaveText('250');
  await expect(ui.status).toHaveText('200 rows selected');
  await expect(ui.all).toBeChecked({ indeterminate: true });
  await ui.button('Clear selection').click();

  const names = await ui.titles.allTextContents();
  const picked = [names[0] ?? '', names[249] ?? ''];
  for (const name of picked) await ui.select(name).check();
  await ui.button('Set value for selected rows').click();
  await ui.control('Column to set').selectOption('Notes');
  await ui.control('Value to set').fill('both pages');
  await ui.button('Set value for 2 rows').click();
  for (const name of picked) await expect(ui.cell(name, 'Notes')).toHaveText('both pages');
  await expect(ui.count).toHaveText('250');
  await expect(ui.status).toHaveText('2 rows selected');

  await ui.button('Delete selected rows').click();
  await ui.button('Confirm delete 2 rows').click();
  await expect(ui.count).toHaveText('248');
  expect(await ui.titles.allTextContents()).toEqual(names.slice(1, -1));
});

test('another filter or view clears the selection, and a reload uses the active filter', async ({
  page,
}) => {
  const ui = await openTable(page, 6);
  const apply = ui.button('Apply filter and sort');
  await ui.all.check();
  await apply.click();
  await expect(ui.status).toHaveText('6 rows selected');

  await ui.control('Filter property').selectOption('Notes');
  await ui.control('Filter value').fill('even');
  await expect(ui.status).toHaveText('6 rows selected');
  await apply.click();
  await expect(ui.count).toHaveText('3');
  await expect(ui.status).toHaveText('');
  await expect(ui.checked).toHaveCount(0);

  await ui.select('Item 001').check();
  await ui.select('Item 003').check();
  await ui.button('Set value for selected rows').click();
  await ui.control('Column to set').selectOption('Notes');
  await ui.control('Value to set').fill('moved');
  await ui.button('Set value for 2 rows').click();
  await expect(ui.titles).toHaveText(['Item 005']);
  await expect(ui.status).toHaveText('');

  const filters = [{ prop: 'Score', op: 'gt', value: '1' }];
  const config = { filters, sorts: [] };
  await send('POST', `${ui.path}/views`, { name: 'Later', config });
  await page.reload();
  await ui.openWorkspace();
  await expect(ui.count).toHaveText('6');
  await ui.all.check();
  await ui.control('Saved view').selectOption({ label: 'Later' });
  await ui.button('Apply view').click();
  await expect(ui.count).toHaveText('5');
  await expect(ui.status).toHaveText('');
});

test('reports rows that were deleted although the table could not be reloaded', async ({
  page,
}) => {
  const ui = await openTable(page, 3);
  await page.route(`**${ui.path}/rows`, (route) =>
    route.fulfill({
      status: 503,
      json: { error: { code: 'unavailable', message: 'Rows unavailable' } },
    }),
  );
  await ui.select('Item 002').check();
  await ui.button('Delete selected rows').click();
  await ui.button('Confirm delete 1 row').click();
  const reloadError = ui.panel.getByTestId('bulk-reload-error');
  await expect(reloadError).toHaveText(
    '1 row deleted, but the table could not be reloaded: Rows unavailable',
  );
  await expect(ui.status).toHaveText('');
  await page.unroute(`**${ui.path}/rows`);
  await ui.button('Apply filter and sort').click();
  await expect(ui.count).toHaveText('2');
  await expect(reloadError).toHaveCount(0);
});

for (const target of ['database', 'workspace', 'user'] as const) {
  test(`a late answer does not reach another ${target} and nothing more is sent`, async ({
    page,
  }) => {
    const subject = target === 'user' ? 'bob' : 'alice';
    const otherWorkspaceId = await createWorkspace(subject);
    const elsewhere = await createDatabase(otherWorkspaceId, 'Elsewhere', subject);
    const ui = await openTable(page, 60);
    const gates = await holdRequests(page, '**/bulk-rows/delete');
    await ui.all.check();
    await ui.button('Delete selected rows').click();
    await ui.button('Confirm delete 60 rows').click();
    await expect.poll(() => gates.length).toBe(1);

    if (target === 'user') await ui.switchUser('bob');
    if (target !== 'database') await ui.openWorkspace(otherWorkspaceId);
    await ui.openDatabase(target === 'database' ? ui.otherDataSourceId : elsewhere);
    const expectEmpty = async (): Promise<void> => {
      await expect(ui.count).toHaveText('0');
      await expect(ui.status).toHaveText('');
      await expect(ui.panel.getByRole('alert')).toHaveCount(0);
      await expect(ui.button('Add row')).toBeEnabled();
    };
    await expectEmpty();
    const late = page.waitForResponse('**/bulk-rows/delete');
    gates[0]?.();
    await late;
    await page.waitForTimeout(300);
    await expectEmpty();
    expect(ui.sizes).toEqual([50]);

    if (target === 'user') await ui.switchUser('alice');
    if (target !== 'database') await ui.openWorkspace();
    await ui.openDatabase();
    await expect(ui.count).toHaveText('10');
    await expect(ui.status).toHaveText('');
    await expect(ui.checked).toHaveCount(0);
  });
}
