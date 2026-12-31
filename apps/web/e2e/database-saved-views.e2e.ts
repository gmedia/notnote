import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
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

const headers = { authorization: 'Bearer stub:alice' };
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
  const slug = `ws-views-${randomBytes(4).toString('hex')}`;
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

/** New rows on screen are counted after a pause. Waiting for it keeps the count out of a later recording. */
function nextCount(page: Page, dataSourceId = '*'): Promise<unknown> {
  return page.waitForRequest(`**/data-sources/${dataSourceId}/rows/count`);
}

async function createDatabase(panel: Locator, title: string): Promise<string> {
  const select = panel.locator('#database-select');
  const create = panel.getByRole('button', { name: 'Create database', exact: true });
  const previous = await select.inputValue();
  await panel.getByLabel('New database title').fill(title);
  await panel.getByLabel('Number property name').fill('Score');
  const counted = nextCount(panel.page());
  await create.click();
  await expect(select).not.toHaveValue(previous);
  await expect(create).toBeEnabled();
  await expect(panel.getByLabel('New database title')).toHaveValue('');
  await counted;
  return select.inputValue();
}

async function addRow(panel: Locator, name: string, score: string): Promise<void> {
  const counted = nextCount(panel.page());
  await addGridRow(panel, name, new Map([['Score', score]]));
  await expect(panel.getByRole('gridcell', { name, exact: true })).toBeVisible();
  await counted;
}

function viewsUi(page: Page) {
  const panel = page.locator('section[aria-label="Databases"]');
  const button = (name: string) => panel.getByRole('button', { name, exact: true });
  const controls = [
    'Filter property',
    'Filter operator',
    'Filter value',
    'Sort property',
    'Sort order',
  ].map((label) => panel.getByLabel(label, { exact: true }));
  return {
    panel,
    button,
    database: panel.locator('#database-select'),
    titles: panel.locator('table[aria-label="Database rows"] td[data-column="Name"]'),
    error: panel.getByTestId('saved-view-error'),
    setControls: async (...values: readonly string[]) => {
      for (const [index, control] of controls.entries()) {
        const value = values[index] ?? '';
        if (index === 2) await control.fill(value);
        else await control.selectOption(value);
      }
    },
    expectControls: async (...values: readonly string[]) => {
      for (const [index, control] of controls.entries()) {
        await expect(control).toHaveValue(values[index] ?? '');
      }
    },
  };
}

function recordRequests(page: Page): string[] {
  const sent: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    const marker = url.pathname.indexOf('/data-sources/');
    if (marker === -1) return;
    const isCount = url.pathname.endsWith('/rows/count');
    const resource = isCount ? 'count' : (url.pathname.slice(marker).split('/')[3] ?? '');
    sent.push(`${request.method()} ${resource}${url.search}`);
  });
  return sent;
}

async function createEmptyView(
  request: APIRequestContext,
  workspaceId: string,
  dataSourceId: string,
  name: string,
): Promise<string> {
  const path = `/v1/workspaces/${workspaceId}/data-sources/${dataSourceId}/views`;
  const created = await request.post(path, { headers, data: { name } });
  expect(created.status()).toBe(201);
  const view = (await created.json()) as { id: string };
  return `${path}/${view.id}`;
}

async function holdFirstViewList(page: Page, dataSourceId: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let requests = 0;
  let held = false;
  await page.route(`**/data-sources/${dataSourceId}/views`, async (route) => {
    requests += 1;
    if (requests > 1) return route.continue();
    const response = await route.fetch();
    held = true;
    await gate;
    return route.fulfill({ response });
  });
  return {
    isHeld: () => held,
    deliver: async () => {
      const late = page.waitForResponse((res) => res.url().includes(`/${dataSourceId}/views`));
      release();
      const response = await late;
      await response.finished();
      await page.waitForTimeout(300);
      return response.text();
    },
  };
}

async function holdCreateViewPost(page) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/views', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await gate;
    return route.continue();
  });
  return release;
}

test('saves a view, applies it after a reload and deletes only that view', async ({ page }) => {
  const workspaceId = await openWorkspace(page);
  const ui = viewsUi(page);
  const { panel, titles, error, button } = ui;
  await expect(vt.savedViewTabs(page)).toHaveCount(0);
  const ds = await createDatabase(panel, 'Tasks');
  await addRow(panel, 'Low', '1');
  await addRow(panel, 'Mid', '5');
  await addRow(panel, 'Top', '9');
  await expect(vt.addViewButton(page)).toBeEnabled();
  await vt.expectActiveTab(page, null);
  await vt.expectTabNames(page, ['Plain table']);
  const sent = recordRequests(page);

  const { input, submit } = vt.viewDialog(page, 'Add');
  let dialog = await vt.openAddDialog(page);
  await input.fill('   ');
  await submit.click();
  await expect(error).toHaveAttribute('role', 'alert');
  await expect(error).toHaveText('View name must not be empty');
  expect(sent).toEqual([]);
  await vt.cancelDialog(dialog);

  await ui.setControls('Score', 'gt', '2', 'Name', 'desc');
  await vt.addViewTab(page, { name: 'High scores' });
  await expect(error).toHaveCount(0);
  await expect(titles).toHaveText(['Top', 'Mid']);
  expect(sent.filter((entry) => entry.includes('views'))).toEqual(['POST views']);

  await ui.setControls('', 'eq', '', '', 'asc');
  await vt.addViewTab(page, { name: 'Everything' });
  dialog = await vt.openAddDialog(page);
  await expect(input).toHaveValue('');
  await vt.cancelDialog(dialog);

  const countedAfterReload = nextCount(page, ds);
  await page.reload();
  await chooseWorkspace(page, workspaceId);
  await expect(ui.database).toHaveValue(ds);
  await vt.expectTabNames(page, ['Plain table', 'High scores', 'Everything']);
  await vt.expectActiveTab(page, 'Everything');
  await expect(titles).toHaveCount(3);
  await ui.expectControls('', 'eq', '', '', 'asc');
  await countedAfterReload;

  sent.length = 0;
  await vt.applyViewTab(page, 'High scores');
  await expect(titles).toHaveText(['Top', 'Mid']);
  await ui.expectControls('Score', 'gt', '2', 'Name', 'desc');
  await expect(vt.addViewButton(page)).toBeEnabled();
  const loadAndCount = [
    'GET rows?filterProp=Score&op=gt&value=2&sortProp=Name&order=desc',
    'POST count',
  ];
  await expect.poll(() => sent).toEqual(loadAndCount);
  await button('Apply filter and sort').click();
  await expect.poll(() => sent).toEqual([...loadAndCount, ...loadAndCount]);

  await vt.openPlainTable(page);
  await vt.applyViewTab(page, 'High scores');
  await expect(titles).toHaveText(['Top', 'Mid']);
  expect(sent.filter((entry) => entry.includes('views'))).toEqual([]);

  sent.length = 0;
  await vt.deleteViewTab(page, 'High scores');
  await vt.expectTabNames(page, ['Plain table', 'Everything']);
  await vt.expectActiveTab(page, null);
  await expect(titles).toHaveCount(3);
  await ui.expectControls('', 'eq', '', '', 'asc');
  expect(sent.filter((entry) => entry.startsWith('DELETE'))).toEqual(['DELETE views']);

  await vt.applyViewTab(page, 'Everything');
  await expect(titles).toHaveCount(3);
  await ui.expectControls('', 'eq', '', '', 'asc');
});

test('a name conflict keeps the typed name and buttons are disabled during a request', async ({
  page,
}) => {
  await openWorkspace(page);
  const { panel, error } = viewsUi(page);
  await createDatabase(panel, 'Tasks');
  await vt.addViewTab(page, { name: 'Mine' });
  await expect(vt.addViewButton(page)).toBeEnabled();

  const release = await holdCreateViewPost(page);
  const dialog = await vt.openAddDialog(page);
  const { input, submit } = vt.viewDialog(page, 'Add');
  await input.fill('Mine');
  await submit.click();
  await expect(submit).toBeDisabled();
  await expect(vt.addViewButton(page)).toBeDisabled();
  release();
  await expect(error).toHaveAttribute('role', 'alert');
  await expect(error).toHaveText('View name already exists in data source');
  await expect(input).toHaveValue('Mine');
  await vt.expectTabNames(page, ['Plain table', 'Mine']);
  await expect(dialog).toBeVisible();
  await vt.cancelDialog(dialog);
  await expect(vt.addViewButton(page)).toBeEnabled();
});

test('saving clears the name input even if it was edited during the request', async ({ page }) => {
  await openWorkspace(page);
  const { panel, error } = viewsUi(page);
  await createDatabase(panel, 'Tasks');
  await expect(vt.addViewButton(page)).toBeEnabled();

  const release = await holdCreateViewPost(page);
  const dialog = await vt.openAddDialog(page);
  const { input, submit } = vt.viewDialog(page, 'Add');
  await input.fill('First');
  await submit.click();
  await expect(submit).toBeDisabled();
  await input.fill('First and more');
  release();
  await vt.expectActiveTab(page, 'First');
  await expect(dialog).not.toBeVisible();
  await vt.openAddDialog(page);
  await expect(input).toHaveValue('');
  await vt.cancelDialog(dialog);
  await expect(error).toHaveCount(0);
});

test('a view of another database is refused without changing controls or rows', async ({
  page,
}) => {
  const workspaceId = await openWorkspace(page);
  const ui = viewsUi(page);
  const { panel, database, titles, error } = ui;
  const dsA = await createDatabase(panel, 'A');
  const dsB = await createDatabase(panel, 'B');
  await addRow(panel, 'Low', '1');
  await page.route(`**/data-sources/${dsB}/views`, (route) =>
    route.fulfill({
      json: {
        views: [
          {
            id: workspaceId,
            dataSourceId: dsA,
            name: 'View of A',
            config: { filters: [{ prop: 'Score', op: 'gt', value: '2' }], sorts: [] },
            position: 0,
          },
        ],
      },
    }),
  );
  await database.selectOption(dsA);
  await expect(vt.addViewButton(page)).toBeEnabled();
  const counted = nextCount(page, dsB);
  await database.selectOption(dsB);
  await expect(titles).toHaveText(['Low']);
  await counted;
  await expect(vt.viewTab(page, 'View of A')).toBeVisible();
  const sent = recordRequests(page);
  await vt.viewTab(page, 'View of A').click();
  await expect(error).toHaveText('This view cannot be applied: it belongs to another database');
  await ui.expectControls('', 'eq', '', '', 'asc');
  await expect(titles).toHaveText(['Low']);
  await vt.expectActiveTab(page, null);
  expect(sent).toEqual([]);
});

test('a view with two filters is applied by the server and not by the controls', async ({
  page,
  request,
}) => {
  const workspaceId = await openWorkspace(page);
  const ui = viewsUi(page);
  const { panel, titles, error, button } = ui;
  const ds = await createDatabase(panel, 'Tasks');
  await addRow(panel, 'Low', '1');
  await addRow(panel, 'Mid', '3');
  await addRow(panel, 'Top', '9');
  const created = await request.post(`/v1/workspaces/${workspaceId}/data-sources/${ds}/views`, {
    headers,
    data: {
      name: 'Range',
      config: {
        filters: [
          { prop: 'Score', op: 'gt', value: '2' },
          { prop: 'Score', op: 'lt', value: '5' },
        ],
        sorts: [],
      },
    },
  });
  expect(created.status()).toBe(201);
  const countedAfterReload = nextCount(page, ds);
  await page.reload();
  await chooseWorkspace(page, workspaceId);
  await expect(titles).toHaveCount(3);
  await countedAfterReload;
  await ui.setControls('Name', 'contains', 'Low', 'Name', 'desc');
  const countedFilter = nextCount(page, ds);
  await button('Apply filter and sort').click();
  await expect(titles).toHaveText(['Low']);
  await countedFilter;

  const sent = recordRequests(page);
  await vt.applyViewTab(page, 'Range');
  await expect(titles).toHaveText(['Mid']);
  await expect(panel.getByTestId('active-view-status')).toHaveText(
    'View "Range" is active. Filters: Score greater than "2" and Score less than "5". Sorts: none.',
  );
  await expect(error).toHaveCount(0);
  await ui.expectControls('', 'eq', '', '', 'asc');
  await expect.poll(() => sent).toEqual(['GET views?limit=200&offset=0', 'GET count']);
});

test('a late list of views does not reach another database', async ({ page, request }) => {
  const workspaceId = await openWorkspace(page);
  const { panel, database, error } = viewsUi(page);
  const dsA = await createDatabase(panel, 'A');
  const dsB = await createDatabase(panel, 'B');
  for (const [ds, viewName] of [
    [dsA, 'View of A'],
    [dsB, 'View of B'],
  ] as const) {
    const created = await request.post(`/v1/workspaces/${workspaceId}/data-sources/${ds}/views`, {
      headers,
      data: { name: viewName },
    });
    expect(created.status()).toBe(201);
  }

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let delayed = 0;
  await page.route(`**/data-sources/${dsA}/views`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    delayed += 1;
    await gate;
    return route.continue();
  });
  await database.selectOption(dsA);
  await expect.poll(() => delayed).toBe(1);
  await expect(vt.addViewButton(page)).toBeDisabled();
  await database.selectOption(dsB);
  await vt.expectTabNames(page, ['Plain table', 'View of B']);
  await vt.applyViewTab(page, 'View of B');

  const late = page.waitForResponse((response) => response.url().includes(`/${dsA}/views`));
  release();
  await (await late).finished();
  await page.waitForTimeout(300);
  await vt.expectTabNames(page, ['Plain table', 'View of B']);
  await vt.expectActiveTab(page, 'View of B');
  await expect(vt.addViewButton(page)).toBeEnabled();
  await expect(error).toHaveCount(0);

  await database.selectOption(dsA);
  await vt.expectTabNames(page, ['Plain table', 'View of A']);
  await vt.expectActiveTab(page, null);
});

test('a late list of views does not reach another workspace', async ({ page, request }) => {
  const workspaceA = await openWorkspace(page);
  const { panel, database, error } = viewsUi(page);
  const dsA = await createDatabase(panel, 'A');
  await createEmptyView(request, workspaceA, dsA, 'View of A');
  const workspaceB = await openWorkspace(page);
  const dsB = await createDatabase(panel, 'B');
  await createEmptyView(request, workspaceB, dsB, 'View of B');

  const list = await holdFirstViewList(page, dsA);
  await chooseWorkspace(page, workspaceA);
  await database.selectOption(dsA);
  await expect.poll(list.isHeld).toBe(true);
  await chooseWorkspace(page, workspaceB);
  await database.selectOption(dsB);
  await vt.expectTabNames(page, ['Plain table', 'View of B']);
  await vt.applyViewTab(page, 'View of B');

  expect(await list.deliver()).toContain('View of A');
  await vt.expectTabNames(page, ['Plain table', 'View of B']);
  await vt.expectActiveTab(page, 'View of B');
  await expect(vt.addViewButton(page)).toBeEnabled();
  await expect(error).toHaveCount(0);
});

test('a late list of views does not reach another user', async ({ page, request }) => {
  const workspaceId = await openWorkspace(page);
  const { panel, database, error } = viewsUi(page);
  const dsOther = await createDatabase(panel, 'Other');
  const ds = await createDatabase(panel, 'Shared');
  const oldView = await createEmptyView(request, workspaceId, ds, 'Old view');
  await createEmptyView(request, workspaceId, ds, 'Current view');
  const memberId = randomUUID();
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    await pool.query('INSERT INTO users(id, oidc_subject, display_name) VALUES($1,$2,$3)', [
      memberId,
      `stub:${memberId}`,
      'Second member',
    ]);
    await pool.query('INSERT INTO memberships(workspace_id, user_id) VALUES($1,$2)', [
      workspaceId,
      memberId,
    ]);
  } finally {
    await pool.end();
  }

  await database.selectOption(dsOther);
  await expect(vt.addViewButton(page)).toBeEnabled();
  const list = await holdFirstViewList(page, ds);
  await database.selectOption(ds);
  await expect.poll(list.isHeld).toBe(true);
  expect((await request.delete(oldView, { headers })).status()).toBe(204);

  await switchStubUser(page, memberId);
  await expect(page.locator('[role="menuitemradio"]', { hasText: 'ws-views-' })).toHaveCount(1);
  await chooseWorkspace(page, workspaceId);
  await expect(database).toHaveValue(ds);
  await vt.expectTabNames(page, ['Plain table', 'Current view']);
  await vt.applyViewTab(page, 'Current view');

  expect(await list.deliver()).toContain('Old view');
  await vt.expectTabNames(page, ['Plain table', 'Current view']);
  await vt.expectActiveTab(page, 'Current view');
  await expect(vt.addViewButton(page)).toBeEnabled();
  await expect(error).toHaveCount(0);
});
