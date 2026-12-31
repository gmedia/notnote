import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { addRow as addGridRow } from './database-cells.ts';
import { pgAdminUrl } from './stack-config.ts';
import {
  chooseWorkspace,
  expectOtherWorkspace,
  openDatabases,
  openWorkspaceForm,
  selectedWorkspaceId,
  switchStubUser,
} from './shell-helpers.ts';
import * as vt from './view-tabs.ts';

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
  const workspaceId = await selectedWorkspaceId(page);
  workspacesToClean.push(workspaceId);
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
  await openDatabases(page);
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
  await addGridRow(panel, name, new Map([['Score', score]]));
  await expect(panel.getByRole('gridcell', { name, exact: true })).toBeVisible();
}

/** The API answers every view with a layout, also when none was sent. */
const withLayout = (config: object) => ({ ...config, layout: { type: 'table' } });
const listRequest = { method: 'GET', path: '/views', body: null };

function editUi(page: Page) {
  const panel = page.locator('section[aria-label="Databases"]');
  const button = (name: string) => panel.getByRole('button', { name, exact: true });
  const control = (name: string) => panel.getByLabel(name, { exact: true });
  return {
    panel,
    control,
    button,
    titles: panel.locator('table[aria-label="Database rows"] td[data-column="Name"]'),
    tabs: panel.getByTestId('view-tab').locator('.nn-view-tab-name'),
    error: panel.getByTestId('saved-view-error'),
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

interface ViewRequest {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

/** Records every request for views; the path starts at `/views`. */
function recordViewRequests(page: Page): ViewRequest[] {
  const sent: ViewRequest[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    const start = pathname.indexOf('/views');
    if (start === -1) return;
    const body = request.postDataJSON() as unknown;
    sent.push({ method: request.method(), path: pathname.slice(start), body });
  });
  return sent;
}

async function reopen(page: Page, workspaceId: string): Promise<void> {
  await page.reload();
  await chooseWorkspace(page, workspaceId);
  await expect(vt.addViewButton(page)).toBeEnabled();
}

test('renames a view, keeps it after a reload and reports a name conflict', async ({
  page,
  request,
}) => {
  const workspaceId = await openWorkspace(page);
  const ui = editUi(page);
  const ds = await createDatabase(ui.panel, 'Tasks');
  const api = viewsApi(request, workspaceId, ds);
  const id = await api.create('Frist');
  await api.create('Second');
  await reopen(page, workspaceId);
  await expect(ui.tabs).toHaveText(['Frist', 'Second']);
  await vt.expectActiveTab(page, null);
  for (const name of ['Frist', 'Second']) {
    await expect(ui.panel.getByRole('button', { name: `Options for ${name}` })).toBeEnabled();
  }

  const sent = recordViewRequests(page);
  for (const action of ['Rename', 'Duplicate'] as const) {
    await vt.chooseTabMenuItem(page, 'Frist', action);
    const { dialog, input, submit } = vt.viewDialog(page, action);
    await input.fill('   ');
    await submit.click();
    await expect(ui.error).toHaveAttribute('role', 'alert');
    await expect(ui.error).toHaveText('View name must not be empty');
    await vt.cancelDialog(dialog);
  }
  expect(sent).toEqual([]);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/views/*', async (route) => {
    await gate;
    return route.continue();
  });
  await vt.chooseTabMenuItem(page, 'Frist', 'Rename');
  const renameBox = vt.viewDialog(page, 'Rename');
  await renameBox.input.fill('  First  ');
  await renameBox.submit.click();
  await expect(renameBox.submit).toBeDisabled();
  await expect(ui.panel.locator('[data-view-menu]').first()).toBeDisabled();
  release();
  await expect(ui.tabs).toHaveText(['First', 'Second']);
  await expect(renameBox.dialog).not.toBeVisible();
  await expect(ui.error).toHaveCount(0);
  expect(sent).toEqual([{ method: 'PUT', path: `/views/${id}`, body: { name: 'First' } }]);

  for (const action of ['Rename', 'Duplicate'] as const) {
    await vt.chooseTabMenuItem(page, 'First', action);
    const { dialog, input, submit } = vt.viewDialog(page, action);
    await input.fill('Second');
    await submit.click();
    await expect(ui.error).toHaveText('View name already exists in data source');
    await expect(input).toHaveValue('Second');
    await expect(ui.tabs).toHaveText(['First', 'Second']);
    await vt.cancelDialog(dialog);
  }

  await reopen(page, workspaceId);
  await expect(ui.tabs).toHaveText(['First', 'Second']);
});

test('updates the filter and sort of a view and applies them after a reload', async ({
  page,
  request,
}) => {
  const workspaceId = await openWorkspace(page);
  const ui = editUi(page);
  const ds = await createDatabase(ui.panel, 'Tasks');
  const api = viewsApi(request, workspaceId, ds);
  await addRow(ui.panel, 'Low', '1');
  await addRow(ui.panel, 'Mid', '5');
  await addRow(ui.panel, 'Top', '9');
  const id = await api.create('Scores', { filters: [range.filters[0]], sorts: [] });
  await api.create('Other');
  await reopen(page, workspaceId);
  await vt.applyViewTab(page, 'Scores');
  await api.put(id, { name: 'Good scores' });
  await expect(ui.tabs).toHaveText(['Scores', 'Other']);
  const sent = recordViewRequests(page);

  await ui.setFilter('lt', '');
  await vt.saveForEveryone(page);
  await expect(ui.error).toBeVisible();
  await expect(ui.error).toHaveAttribute('role', 'alert');
  expect(sent).toEqual([]);
  expect((await api.list())[0]?.config.filters).toEqual([range.filters[0]]);

  await ui.setFilter('lt', '8');
  await ui.control('Sort property').selectOption('Name');
  await ui.control('Sort order').selectOption('desc');
  await ui.button('Apply filter and sort').click();
  await vt.saveForEveryone(page);
  await expect(ui.tabs).toHaveText(['Good scores', 'Other']);
  await vt.expectActiveTab(page, 'Good scores');
  await expect(ui.error).toHaveCount(0);
  const config = withLayout({ ...range, filters: [{ prop: 'Score', op: 'lt', value: '8' }] });
  await expect
    .poll(() => sent)
    .toEqual([
      listRequest,
      { method: 'PUT', path: `/views/${id}`, body: { name: 'Good scores', config } },
    ]);

  await reopen(page, workspaceId);
  await vt.openPlainTable(page);
  await expect(ui.titles).toHaveCount(3);
  await vt.applyViewTab(page, 'Good scores');
  await expect(ui.titles).toHaveText(['Mid', 'Low']);
  await expect(ui.control('Filter operator')).toHaveValue('lt');
  await expect(ui.control('Filter value')).toHaveValue('8');
});

test('duplicates a view and selects the new one', async ({ page, request }) => {
  const workspaceId = await openWorkspace(page);
  const ui = editUi(page);
  const ds = await createDatabase(ui.panel, 'Tasks');
  const api = viewsApi(request, workspaceId, ds);
  await api.create('Range', range);
  await api.create('Other');
  await reopen(page, workspaceId);

  await vt.duplicateViewTab(page, 'Range', 'Range copy');
  await expect(ui.tabs).toHaveText(['Range', 'Other', 'Range copy']);
  await vt.expectActiveTab(page, 'Range copy');
  await expect(ui.error).toHaveCount(0);
  const stored = await api.list();
  expect(stored.map((view) => view.name)).toEqual(['Range', 'Other', 'Range copy']);
  expect(stored[2]?.config).toEqual(withLayout(range));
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
    await expect(ui.tabs).toHaveText(names);
    expect((await api.list()).map((view) => view.name)).toEqual(names);
  };

  await vt.renameViewTab(page, 'First', 'Renamed');
  await expectOrder(['Third', 'Renamed', 'Second']);
  await vt.applyViewTab(page, 'Renamed');
  await ui.setFilter('gt', '1');
  await ui.button('Apply filter and sort').click();
  await vt.saveForEveryone(page);
  await expect(ui.panel.getByTestId('save-view-everyone')).toBeEnabled();
  await expect(ui.error).toHaveCount(0);
  await expectOrder(['Third', 'Renamed', 'Second']);

  await vt.duplicateViewTab(page, 'Renamed', 'Copy');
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

  await vt.renameViewTab(page, 'Range', 'Middle');
  expect((await api.list())[0]).toMatchObject({ name: 'Middle', config: range });

  await api.put(changedId, { name: 'Renamed elsewhere', config: range });
  await expect(ui.tabs).toHaveText(['Middle', 'Changed elsewhere']);
  const sent = recordViewRequests(page);

  await vt.applyViewTab(page, 'Changed elsewhere');
  await vt.saveForEveryone(page);
  await expect(ui.error).toHaveAttribute('role', 'alert');
  await expect(ui.error).toHaveText(
    'This view cannot be updated: it has 2 filters, but the single filter and sort hold only one. Use Apply view to change all of them',
  );
  expect(sent).toEqual([listRequest]);
  expect((await api.list()).map((view) => view.config)).toEqual([
    withLayout(range),
    withLayout(range),
  ]);
});

test('a view that was deleted meanwhile disappears from the tabs', async ({ page, request }) => {
  const workspaceId = await openWorkspace(page);
  const ui = editUi(page);
  const ds = await createDatabase(ui.panel, 'Tasks');
  const api = viewsApi(request, workspaceId, ds);
  const actions = ['Rename', 'Duplicate', 'Delete', 'Save'] as const;
  const ids: string[] = [];
  for (const action of actions) ids.push(await api.create(`For ${action}`));
  await api.create('Kept');
  await reopen(page, workspaceId);
  for (const id of ids) await api.remove(id);

  const sent = recordViewRequests(page);
  for (const action of actions) {
    sent.length = 0;
    const tabName = `For ${action}`;
    if (action === 'Save') {
      await vt.applyViewTab(page, tabName);
      await vt.saveForEveryone(page);
      await expect(ui.error).toContainText('View not found');
      expect(sent[0]).toEqual(listRequest);
    } else {
      await vt.chooseTabMenuItem(page, tabName, action);
      if (action === 'Delete') {
        await page.getByRole('button', { name: 'Delete view', exact: true }).click();
      } else {
        const { input, submit } = vt.viewDialog(page, action);
        await input.fill('Typed name');
        await submit.click();
      }
      await expect(ui.error).toHaveText('View not found');
      if (action !== 'Delete') expect(sent.length).toBeGreaterThan(0);
    }
    await expect(ui.tabs.filter({ hasText: tabName })).toHaveCount(0);
    await expect(ui.tabs.filter({ hasText: 'Kept' })).toHaveCount(1);
  }
  await expect(ui.tabs).toHaveText(['Kept']);

  await ui.setFilter('gt', '1');
  await vt.addViewTab(page, { name: 'Typed name' });
  expect((await api.list())[1]).toMatchObject({
    name: 'Typed name',
    config: { filters: [{ prop: 'Score', op: 'gt', value: '1' }], sorts: [] },
  });
});
