import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { pgAdminUrl } from './stack-config.ts';

interface StoredView {
  readonly id: string;
  readonly name: string;
  readonly config: { readonly filters: readonly unknown[]; readonly sorts: readonly unknown[] };
}

const headers = { authorization: 'Bearer stub:alice' };
const range = {
  filters: [
    { prop: 'Score', op: 'gt', value: '2' },
    { prop: 'Score', op: 'lt', value: '8' },
  ],
  sorts: [{ prop: 'Name', order: 'desc' }],
};
let workspacesToClean: string[] = [];

test.afterEach(async () => {
  if (workspacesToClean.length === 0) return;
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    await pool.query('DELETE FROM memberships WHERE workspace_id = ANY($1::uuid[])', [
      workspacesToClean,
    ]);
  } finally {
    await pool.end();
    workspacesToClean = [];
  }
});

async function openWorkspace(page: Page): Promise<string> {
  const slug = `ws-view-edit-${randomBytes(4).toString('hex')}`;
  const switcher = page.locator('#workspace-switcher');
  await page.goto('/');
  await page.getByLabel('Stub user subject').fill('alice');
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  await expect(
    page.locator('[data-state="workspaces-empty"], #workspace-switcher').first(),
  ).toBeVisible();
  const previous = (await switcher.count()) === 1 ? await switcher.inputValue() : '';
  await page.getByLabel('New workspace name').fill(slug);
  await page.getByLabel('New workspace slug').fill(slug);
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await expect(switcher).toBeVisible();
  await expect(switcher).not.toHaveValue(previous);
  const workspaceId = await switcher.inputValue();
  workspacesToClean.push(workspaceId);
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
  return workspaceId;
}

async function createDatabase(panel: Locator, title: string): Promise<string> {
  const select = panel.locator('#database-select');
  const create = panel.getByRole('button', { name: 'Create database', exact: true });
  const previous = await select.inputValue();
  await panel.getByLabel('New database title').fill(title);
  await panel.getByLabel('Number property name').fill('Score');
  await create.click();
  await expect(select).not.toHaveValue(previous);
  await expect(create).toBeEnabled();
  await expect(panel.getByLabel('New database title')).toHaveValue('');
  return select.inputValue();
}

async function addRow(panel: Locator, name: string, score: string): Promise<void> {
  await panel.getByLabel('Row Name').fill(name);
  await panel.getByLabel('Row Score').fill(score);
  await panel.getByRole('button', { name: 'Add row', exact: true }).click();
  await expect(panel.getByRole('cell', { name, exact: true })).toBeVisible();
}

function editUi(page: Page) {
  const panel = page.locator('section[aria-label="Databases"]');
  const button = (name: string) => panel.getByRole('button', { name, exact: true });
  const control = (name: string) => panel.getByLabel(name, { exact: true });
  return {
    panel,
    control,
    button,
    titles: panel.locator('table[aria-label="Database rows"] td[data-column="Name"]'),
    select: control('Saved view'),
    selected: control('Saved view').locator('option:checked'),
    options: control('Saved view').locator('option'),
    name: control('Saved view name'),
    error: panel.getByTestId('saved-view-error'),
    save: button('Save view'),
    rename: button('Rename view'),
    update: button('Update view'),
    duplicate: button('Duplicate view'),
    setFilter: async (op: string, value: string) => {
      await control('Filter property').selectOption('Score');
      await control('Filter operator').selectOption(op);
      await control('Filter value').fill(value);
    },
  };
}

function viewsApi(request: APIRequestContext, workspaceId: string, dataSourceId: string) {
  const path = `/v1/workspaces/${workspaceId}/data-sources/${dataSourceId}/views`;
  return {
    create: async (name: string, config?: unknown): Promise<string> => {
      const created = await request.post(path, { headers, data: { name, config } });
      expect(created.status()).toBe(201);
      return ((await created.json()) as StoredView).id;
    },
    put: async (id: string, data: unknown): Promise<void> => {
      expect((await request.put(`${path}/${id}`, { headers, data })).status()).toBe(200);
    },
    reorder: async (viewIds: readonly string[]): Promise<void> => {
      const reordered = await request.put(`${path}-order`, { headers, data: { viewIds } });
      expect(reordered.status()).toBe(200);
    },
    remove: async (id: string): Promise<void> => {
      expect((await request.delete(`${path}/${id}`, { headers })).status()).toBe(204);
    },
    list: async (): Promise<readonly StoredView[]> => {
      const listed = await request.get(path, { headers });
      expect(listed.status()).toBe(200);
      return ((await listed.json()) as { views: readonly StoredView[] }).views;
    },
  };
}

function recordViewRequests(page: Page): Array<{ method: string; body: unknown }> {
  const sent: Array<{ method: string; body: unknown }> = [];
  page.on('request', (request) => {
    if (!new URL(request.url()).pathname.includes('/views')) return;
    sent.push({ method: request.method(), body: request.postDataJSON() as unknown });
  });
  return sent;
}

async function reopen(page: Page, workspaceId: string): Promise<void> {
  await page.reload();
  await page.locator('#workspace-switcher').selectOption(workspaceId);
  await expect(editUi(page).save).toBeEnabled();
}

test('renames a view, keeps it after a reload and reports a name conflict', async ({
  page,
  request,
}) => {
  const workspaceId = await openWorkspace(page);
  const ui = editUi(page);
  const ds = await createDatabase(ui.panel, 'Tasks');
  const api = viewsApi(request, workspaceId, ds);
  await api.create('Frist');
  await api.create('Second');
  await reopen(page, workspaceId);
  const buttons = [ui.rename, ui.update, ui.duplicate];
  for (const button of buttons) await expect(button).toBeDisabled();
  await ui.select.selectOption({ label: 'Frist' });
  for (const button of buttons) await expect(button).toBeEnabled();

  const sent = recordViewRequests(page);
  await ui.name.fill('   ');
  for (const button of [ui.rename, ui.duplicate]) {
    await button.click();
    await expect(ui.error).toHaveAttribute('role', 'alert');
    await expect(ui.error).toHaveText('View name must not be empty');
  }
  expect(sent).toEqual([]);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/views/*', async (route) => {
    await gate;
    return route.continue();
  });
  await ui.name.fill('  First  ');
  await ui.rename.click();
  for (const button of [...buttons, ui.save]) await expect(button).toBeDisabled();
  release();
  await expect(ui.options).toHaveText(['Select a saved view', 'First', 'Second']);
  await expect(ui.selected).toHaveText('First');
  await expect(ui.name).toHaveValue('');
  await expect(ui.error).toHaveCount(0);
  expect(sent).toEqual([{ method: 'PUT', body: { name: 'First' } }]);

  for (const button of [ui.rename, ui.duplicate]) {
    await ui.name.fill('Second');
    await button.click();
    await expect(ui.error).toHaveText('View name already exists in data source');
    await expect(ui.name).toHaveValue('Second');
    await expect(ui.selected).toHaveText('First');
    await expect(ui.options).toHaveText(['Select a saved view', 'First', 'Second']);
  }

  await reopen(page, workspaceId);
  await expect(ui.options).toHaveText(['Select a saved view', 'First', 'Second']);
});

test('updates the filter and sort of a view and applies them after a reload', async ({
  page,
  request,
}) => {
  const workspaceId = await openWorkspace(page);
  const ui = editUi(page);
  const ds = await createDatabase(ui.panel, 'Tasks');
  await addRow(ui.panel, 'Low', '1');
  await addRow(ui.panel, 'Mid', '5');
  await addRow(ui.panel, 'Top', '9');
  const api = viewsApi(request, workspaceId, ds);
  const id = await api.create('Scores', { filters: [range.filters[0]], sorts: [] });
  await api.create('Other');
  await reopen(page, workspaceId);
  await ui.select.selectOption({ label: 'Scores' });
  await api.put(id, { name: 'Good scores' });

  await ui.setFilter('lt', '');
  await ui.name.fill('Unused');
  await ui.update.click();
  await expect(ui.error).toBeVisible();
  await expect(ui.name).toHaveValue('Unused');
  expect((await api.list())[0]?.config.filters).toEqual([range.filters[0]]);

  await ui.setFilter('lt', '8');
  await ui.control('Sort property').selectOption('Name');
  await ui.control('Sort order').selectOption('desc');
  await ui.update.click();
  await expect(ui.options).toHaveText(['Select a saved view', 'Good scores', 'Other']);
  await expect(ui.selected).toHaveText('Good scores');
  await expect(ui.name).toHaveValue('');
  await expect(ui.error).toHaveCount(0);

  await reopen(page, workspaceId);
  await expect(ui.titles).toHaveCount(3);
  await ui.select.selectOption({ label: 'Good scores' });
  await ui.button('Apply view').click();
  await expect(ui.titles).toHaveText(['Mid', 'Low']);
  await expect(ui.control('Filter operator')).toHaveValue('lt');
  await expect(ui.control('Filter value')).toHaveValue('8');
});

test('duplicates a view and selects the new one', async ({ page, request }) => {
  const workspaceId = await openWorkspace(page);
  const ui = editUi(page);
  const ds = await createDatabase(ui.panel, 'Tasks');
  const api = viewsApi(request, workspaceId, ds);
  const id = await api.create('Range', range);
  await api.create('Other');
  await reopen(page, workspaceId);
  await ui.select.selectOption(id);
  await ui.name.fill('Range copy');
  await ui.duplicate.click();
  await expect(ui.options).toHaveText(['Select a saved view', 'Range', 'Other', 'Range copy']);
  await expect(ui.selected).toHaveText('Range copy');
  await expect(ui.name).toHaveValue('');
  await expect(ui.error).toHaveCount(0);
  const stored = await api.list();
  expect(stored.map((view) => view.name)).toEqual(['Range', 'Other', 'Range copy']);
  expect(stored[2]?.config).toEqual(range);
});

test('keeps the order of the API after views were moved', async ({ page, request }) => {
  const workspaceId = await openWorkspace(page);
  const ui = editUi(page);
  const ds = await createDatabase(ui.panel, 'Tasks');
  const api = viewsApi(request, workspaceId, ds);
  const first = await api.create('First');
  const second = await api.create('Second');
  const third = await api.create('Third');
  await api.reorder([third, first, second]);
  await reopen(page, workspaceId);
  const expectOrder = async (names: readonly string[]): Promise<void> => {
    await expect(ui.options).toHaveText(['Select a saved view', ...names]);
    expect((await api.list()).map((view) => view.name)).toEqual(names);
  };

  await ui.select.selectOption(first);
  await ui.name.fill('Renamed');
  await ui.rename.click();
  await expectOrder(['Third', 'Renamed', 'Second']);
  await ui.setFilter('gt', '1');
  await ui.update.click();
  await expect(ui.update).toBeEnabled();
  await expect(ui.error).toHaveCount(0);
  await expectOrder(['Third', 'Renamed', 'Second']);
  await ui.name.fill('Copy');
  await ui.duplicate.click();
  await expectOrder(['Third', 'Renamed', 'Second', 'Copy']);
});

test('a view with two filters is renamed without loss and never overwritten', async ({
  page,
  request,
}) => {
  const workspaceId = await openWorkspace(page);
  const ui = editUi(page);
  const ds = await createDatabase(ui.panel, 'Tasks');
  const api = viewsApi(request, workspaceId, ds);
  await api.create('Range', range);
  const changedId = await api.create('Changed elsewhere');
  await reopen(page, workspaceId);
  await ui.select.selectOption({ label: 'Range' });
  await ui.name.fill('Middle');
  await ui.rename.click();
  await expect(ui.selected).toHaveText('Middle');
  expect((await api.list())[0]).toMatchObject({ name: 'Middle', config: range });

  await api.put(changedId, { name: 'Changed elsewhere', config: range });
  const sent = recordViewRequests(page);
  await ui.setFilter('gt', '1');
  for (const label of ['Middle', 'Changed elsewhere']) {
    await ui.select.selectOption({ label });
    await expect(ui.error).toHaveCount(0);
    await ui.update.click();
    await expect(ui.error).toHaveAttribute('role', 'alert');
    await expect(ui.error).toHaveText(
      'This view cannot be updated: it has 2 filters, but the table supports only one',
    );
    await expect(ui.selected).toHaveText(label);
  }
  expect(sent.map((entry) => entry.method)).toEqual(['GET', 'GET']);
  expect((await api.list()).map((view) => view.config)).toEqual([range, range]);
});

test('a view that was deleted meanwhile disappears from the list', async ({ page, request }) => {
  const workspaceId = await openWorkspace(page);
  const ui = editUi(page);
  const ds = await createDatabase(ui.panel, 'Tasks');
  const api = viewsApi(request, workspaceId, ds);
  const actions = ['Rename view', 'Update view', 'Duplicate view', 'Delete view'];
  const ids: string[] = [];
  for (const action of actions) ids.push(await api.create(`For ${action}`));
  await api.create('Kept');
  await reopen(page, workspaceId);
  for (const id of ids) await api.remove(id);

  await ui.name.fill('Typed name');
  for (const action of actions) {
    await ui.select.selectOption({ label: `For ${action}` });
    await expect(ui.error).toHaveCount(0);
    await ui.button(action).click();
    await expect(ui.error).toHaveText('View not found');
    await expect(ui.options.filter({ hasText: action })).toHaveCount(0);
    await expect(ui.options.filter({ hasText: 'Kept' })).toHaveCount(1);
    await expect(ui.select).toHaveValue('');
    await expect(ui.button(action)).toBeDisabled();
    await expect(ui.name).toHaveValue('Typed name');
  }
  await expect(ui.options).toHaveText(['Select a saved view', 'Kept']);
});
