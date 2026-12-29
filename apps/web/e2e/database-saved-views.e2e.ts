import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { pgAdminUrl } from './stack-config.ts';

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
  await panel.getByLabel('Row Name').fill(name);
  await panel.getByLabel('Row Score').fill(score);
  const counted = nextCount(panel.page());
  await panel.getByRole('button', { name: 'Add row', exact: true }).click();
  await expect(panel.getByRole('cell', { name, exact: true })).toBeVisible();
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
    select: panel.getByLabel('Saved view', { exact: true }),
    name: panel.getByLabel('Saved view name', { exact: true }),
    error: panel.getByTestId('saved-view-error'),
    save: button('Save view'),
    apply: button('Apply view'),
    remove: button('Delete view'),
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

test('saves a view, applies it after a reload and deletes only that view', async ({ page }) => {
  const workspaceId = await openWorkspace(page);
  const ui = viewsUi(page);
  const { panel, select, titles, name, error, save, apply, remove, button } = ui;
  await expect(select).toHaveCount(0);
  const ds = await createDatabase(panel, 'Tasks');
  await addRow(panel, 'Low', '1');
  await addRow(panel, 'Mid', '5');
  await addRow(panel, 'Top', '9');
  await expect(save).toBeEnabled();
  await expect(apply).toBeDisabled();
  await expect(remove).toBeDisabled();
  const sent = recordRequests(page);

  await name.fill('   ');
  await save.click();
  await expect(error).toHaveAttribute('role', 'alert');
  await expect(error).toHaveText('View name must not be empty');
  expect(sent).toEqual([]);

  await ui.setControls('Score', 'gt', '2', 'Name', 'desc');
  await name.fill('  High scores  ');
  await save.click();
  await expect(select.locator('option:checked')).toHaveText('High scores');
  await expect(name).toHaveValue('');
  await expect(error).toHaveCount(0);
  await expect(titles).toHaveCount(3);
  expect(sent).toEqual(['POST views']);

  await ui.setControls('', 'eq', '', '', 'asc');
  await name.fill('Everything');
  await save.click();
  await expect(select.locator('option:checked')).toHaveText('Everything');

  const countedAfterReload = nextCount(page, ds);
  await page.reload();
  await page.locator('#workspace-switcher').selectOption(workspaceId);
  await expect(ui.database).toHaveValue(ds);
  await expect(titles).toHaveCount(3);
  await expect(select.locator('option')).toHaveText([
    'Select a saved view',
    'High scores',
    'Everything',
  ]);
  await expect(select).toHaveValue('');
  await ui.expectControls('', 'eq', '', '', 'asc');
  await countedAfterReload;

  sent.length = 0;
  await select.selectOption({ label: 'High scores' });
  await apply.click();
  await expect(titles).toHaveText(['Top', 'Mid']);
  await ui.expectControls('Score', 'gt', '2', 'Name', 'desc');
  await expect(apply).toBeEnabled();
  const loadAndCount = [
    'GET rows?filterProp=Score&op=gt&value=2&sortProp=Name&order=desc',
    'POST count',
  ];
  await expect.poll(() => sent).toEqual(loadAndCount);
  await button('Apply filter and sort').click();
  await expect.poll(() => sent).toEqual([...loadAndCount, ...loadAndCount]);

  const selectedId = await select.inputValue();
  await button('Board view').click();
  await expect(panel.getByTestId('board-total-count')).toHaveText('3');
  await expect(select).toHaveCount(0);
  await expect(save).toHaveCount(0);
  const countedInTable = nextCount(page, ds);
  await button('Table view').click();
  await expect(select).toHaveValue(selectedId);
  await countedInTable;
  expect(sent.filter((entry) => entry.includes('views'))).toEqual([]);

  sent.length = 0;
  await remove.click();
  await expect(select.locator('option')).toHaveText(['Select a saved view', 'Everything']);
  await expect(select).toHaveValue('');
  await expect(remove).toBeDisabled();
  await expect(titles).toHaveText(['Top', 'Mid']);
  await ui.expectControls('Score', 'gt', '2', 'Name', 'desc');
  expect(sent).toEqual(['DELETE views']);

  await select.selectOption({ label: 'Everything' });
  await apply.click();
  await expect(titles).toHaveCount(3);
  await ui.expectControls('', 'eq', '', '', 'asc');
});

test('a name conflict keeps the typed name and buttons are disabled during a request', async ({
  page,
}) => {
  await openWorkspace(page);
  const { panel, select, name, error, save, apply, remove } = viewsUi(page);
  await createDatabase(panel, 'Tasks');
  await expect(save).toBeEnabled();
  await name.fill('Mine');
  await save.click();
  await expect(select.locator('option:checked')).toHaveText('Mine');
  await expect(save).toBeEnabled();

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/views', async (route) => {
    await gate;
    return route.continue();
  });
  await name.fill('Mine');
  await save.click();
  for (const control of [save, apply, remove]) await expect(control).toBeDisabled();
  release();
  await expect(error).toHaveAttribute('role', 'alert');
  await expect(error).toHaveText('View name already exists in data source');
  await expect(name).toHaveValue('Mine');
  await expect(select.locator('option')).toHaveText(['Select a saved view', 'Mine']);
  for (const control of [save, apply, remove]) await expect(control).toBeEnabled();
});

test('saving clears the name input even if it was edited during the request', async ({ page }) => {
  await openWorkspace(page);
  const { panel, select, name, error, save } = viewsUi(page);
  await createDatabase(panel, 'Tasks');
  await expect(save).toBeEnabled();

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/views', async (route) => {
    await gate;
    return route.continue();
  });
  await name.fill('First');
  await save.click();
  await expect(save).toBeDisabled();
  await name.fill('First and more');
  release();
  await expect(select.locator('option:checked')).toHaveText('First');
  await expect(name).toHaveValue('');
  await expect(save).toBeEnabled();
  await expect(error).toHaveCount(0);
});

test('a view of another database is refused without changing controls or rows', async ({
  page,
}) => {
  const workspaceId = await openWorkspace(page);
  const ui = viewsUi(page);
  const { panel, database, select, titles, error, save, apply } = ui;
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
  await expect(save).toBeEnabled();
  const counted = nextCount(page, dsB);
  await database.selectOption(dsB);
  await expect(titles).toHaveText(['Low']);
  await counted;
  await select.selectOption({ label: 'View of A' });
  const sent = recordRequests(page);
  await apply.click();
  await expect(error).toHaveText('This view cannot be applied: it belongs to another database');
  await ui.expectControls('', 'eq', '', '', 'asc');
  await expect(titles).toHaveText(['Low']);
  expect(sent).toEqual([]);
});

test('a view with two filters is applied by the server and not by the controls', async ({
  page,
  request,
}) => {
  const workspaceId = await openWorkspace(page);
  const ui = viewsUi(page);
  const { panel, select, titles, error, apply, button } = ui;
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
  await page.locator('#workspace-switcher').selectOption(workspaceId);
  await expect(titles).toHaveCount(3);
  await countedAfterReload;
  await ui.setControls('Name', 'contains', 'Low', 'Name', 'desc');
  const countedFilter = nextCount(page, ds);
  await button('Apply filter and sort').click();
  await expect(titles).toHaveText(['Low']);
  await countedFilter;

  await select.selectOption({ label: 'Range' });
  const sent = recordRequests(page);
  await apply.click();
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
  const { panel, database, select, error, save, apply, remove } = viewsUi(page);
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
    delayed += 1;
    await gate;
    return route.continue();
  });
  await database.selectOption(dsA);
  await expect.poll(() => delayed).toBe(1);
  for (const control of [save, apply, remove]) await expect(control).toBeDisabled();
  await database.selectOption(dsB);
  await expect(select.locator('option')).toHaveText(['Select a saved view', 'View of B']);
  await select.selectOption({ label: 'View of B' });

  const late = page.waitForResponse((response) => response.url().includes(`/${dsA}/views`));
  release();
  await (await late).finished();
  await page.waitForTimeout(300);
  await expect(select.locator('option')).toHaveText(['Select a saved view', 'View of B']);
  await expect(select.locator('option:checked')).toHaveText('View of B');
  await expect(save).toBeEnabled();
  await expect(error).toHaveCount(0);

  await database.selectOption(dsA);
  await expect(select.locator('option')).toHaveText(['Select a saved view', 'View of A']);
  await expect(select).toHaveValue('');
});

test('a late list of views does not reach another workspace', async ({ page, request }) => {
  const workspaceA = await openWorkspace(page);
  const { panel, database, select, error, save } = viewsUi(page);
  const dsA = await createDatabase(panel, 'A');
  await createEmptyView(request, workspaceA, dsA, 'View of A');
  const workspaceB = await openWorkspace(page);
  const dsB = await createDatabase(panel, 'B');
  await createEmptyView(request, workspaceB, dsB, 'View of B');

  const list = await holdFirstViewList(page, dsA);
  const switcher = page.locator('#workspace-switcher');
  await switcher.selectOption(workspaceA);
  await database.selectOption(dsA);
  await expect.poll(list.isHeld).toBe(true);
  await switcher.selectOption(workspaceB);
  await database.selectOption(dsB);
  await expect(select.locator('option')).toHaveText(['Select a saved view', 'View of B']);
  await select.selectOption({ label: 'View of B' });

  expect(await list.deliver()).toContain('View of A');
  await expect(select.locator('option')).toHaveText(['Select a saved view', 'View of B']);
  await expect(select.locator('option:checked')).toHaveText('View of B');
  await expect(save).toBeEnabled();
  await expect(error).toHaveCount(0);
});

test('a late list of views does not reach another user', async ({ page, request }) => {
  const workspaceId = await openWorkspace(page);
  const { panel, database, select, error, save } = viewsUi(page);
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
  await expect(save).toBeEnabled();
  const list = await holdFirstViewList(page, ds);
  await database.selectOption(ds);
  await expect.poll(list.isHeld).toBe(true);
  expect((await request.delete(oldView, { headers })).status()).toBe(204);

  await page.getByLabel('Stub user subject').fill(memberId);
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  const switcher = page.locator('#workspace-switcher');
  await expect(switcher.locator('option', { hasText: 'ws-views-' })).toHaveCount(1);
  await switcher.selectOption(workspaceId);
  await expect(database).toHaveValue(ds);
  await expect(select.locator('option')).toHaveText(['Select a saved view', 'Current view']);
  await select.selectOption({ label: 'Current view' });

  expect(await list.deliver()).toContain('Old view');
  await expect(select.locator('option')).toHaveText(['Select a saved view', 'Current view']);
  await expect(select.locator('option:checked')).toHaveText('Current view');
  await expect(save).toBeEnabled();
  await expect(error).toHaveCount(0);
});
