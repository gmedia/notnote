import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';

const ROW_COUNT = 250;
const BULK_LIMIT = 50;
const PROPERTIES = [
  { name: 'Name', type: 'title' },
  { name: 'Team', type: 'text' },
  { name: 'Score', type: 'number' },
];
const ITEMS = Array.from({ length: ROW_COUNT }, (_, i) => ({
  Name: `Item ${String(i + 1).padStart(3, '0')}`,
  Team: i % 2 === 0 ? 'Blue' : 'Red',
  Score: i + 1,
}));
const RANGE = {
  filters: [
    { prop: 'Score', op: 'gte', value: '11' },
    { prop: 'Score', op: 'lt', value: '241' },
  ],
  sorts: [
    { prop: 'Team', order: 'desc' },
    { prop: 'Score', order: 'desc' },
  ],
};
const RANGE_STATUS =
  'View "Range" is active. Filters: Score greater than or equal to "11" and Score less than "241". ' +
  'Sorts: Team descending, then Score descending.';
const inRange = ITEMS.filter((item) => item.Score >= 11 && item.Score < 241).reverse();
const RANGE_NAMES = ['Red', 'Blue'].flatMap((team) =>
  inRange.filter((item) => item.Team === team).map((item) => item.Name),
);
const PAGE_1 = '/rows?limit=200&offset=0';
const PAGE_2 = '/rows?limit=200&offset=200';
const workspacesToClean: string[] = [];

async function runSql(sql: string, values: unknown[]): Promise<void> {
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    await pool.query(sql, values);
  } finally {
    await pool.end();
  }
}

test.afterEach(async () => {
  const ids = workspacesToClean.splice(0);
  if (ids.length > 0) await runSql('DELETE FROM workspaces WHERE id = ANY($1::uuid[])', [ids]);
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
  const slug = `ws-server-views-${randomBytes(4).toString('hex')}`;
  const { id } = await seedPost<{ id: string }>('/v1/workspaces', { name: slug, slug });
  workspacesToClean.push(id);
  return id;
}

async function openTable(page: Page) {
  const wsId = await seedWorkspace();
  const otherWorkspaceId = await seedWorkspace();
  const databasesPath = `/v1/workspaces/${wsId}/databases`;
  const { dataSourceId } = await seedPost<{ dataSourceId: string }>(databasesPath, {
    title: 'Scores',
    properties: PROPERTIES,
  });
  const other = await seedPost<{ dataSourceId: string }>(databasesPath, {
    title: 'Other',
    properties: PROPERTIES,
  });
  await seedPost(`/v1/workspaces/${wsId}/data-sources/${other.dataSourceId}/bulk-rows`, {
    items: [{ values: { Name: 'Other row' } }],
  });
  const path = `/v1/workspaces/${wsId}/data-sources/${dataSourceId}`;
  for (let start = 0; start < ROW_COUNT; start += BULK_LIMIT) {
    const items = ITEMS.slice(start, start + BULK_LIMIT).map((values) => ({ values }));
    await seedPost(`${path}/bulk-rows`, { items });
  }
  const viewPath = async (name: string, config: unknown): Promise<string> => {
    const { id } = await seedPost<{ id: string }>(`${path}/views`, { name, config });
    return `${path}/views/${id}`;
  };
  const range = await viewPath('Range', RANGE);
  const top = await viewPath('Top', {
    filters: [{ prop: 'Score', op: 'gt', value: '248' }],
    sorts: [{ prop: 'Score', order: 'desc' }],
  });

  const requests: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && /\/rows$/.test(url.pathname)) {
      requests.push(url.pathname + url.search);
    }
  });
  await page.goto('/');
  const switcher = page.locator('#workspace-switcher');
  const switchUser = async (subject: string): Promise<void> => {
    await page.getByLabel('Stub user subject').fill(subject);
    await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  };
  const openWorkspace = async (id: string): Promise<void> => {
    await expect(switcher.locator(`option[value="${id}"]`)).toHaveCount(1);
    await switcher.selectOption(id);
  };
  await switchUser('alice');
  await openWorkspace(wsId);
  const panel = page.locator('section[aria-label="Databases"]');
  const button = (name: string) => panel.getByRole('button', { name, exact: true });
  const control = (name: string) => panel.getByLabel(name, { exact: true });
  const database = panel.locator('#database-select');
  await expect(database.locator(`option[value="${dataSourceId}"]`)).toHaveCount(1);
  await database.selectOption(dataSourceId);

  const controls = [
    control('Filter property'),
    control('Filter operator'),
    control('Sort property'),
    control('Sort order'),
    button('Apply filter and sort'),
  ];
  const ui = {
    path,
    range,
    top,
    wsId,
    otherWorkspaceId,
    dataSourceId,
    otherDataSourceId: other.dataSourceId,
    requests,
    panel,
    button,
    control,
    database,
    switchUser,
    openWorkspace,
    titles: panel.locator('table[aria-label="Database rows"] td[data-column="Name"]'),
    count: panel.getByTestId('db-rows-count'),
    status: panel.getByTestId('active-view-status'),
    error: panel.getByTestId('db-error'),
    viewError: panel.getByTestId('saved-view-error'),
    loadMore: button('Load more rows'),
    row: (name: string) => panel.locator('tbody tr').filter({ hasText: name }),
    apply: async (label: string) => {
      await control('Saved view').selectOption({ label });
      await button('Apply view').click();
    },
    applyRange: async () => {
      await ui.apply('Range');
      await expect(ui.status).toHaveText(RANGE_STATUS);
      await expect(ui.count).toHaveText('200');
      expect(await ui.titles.allTextContents()).toEqual(RANGE_NAMES.slice(0, 200));
    },
    expectRefused: async (message: string) => {
      await expect(ui.error).toHaveAttribute('role', 'alert');
      await expect(ui.error).toHaveText(message);
      await expect(ui.count).toHaveText('0');
      await expect(ui.titles).toHaveCount(0);
      await expect(ui.loadMore).toHaveCount(0);
      await expect(ui.status).toBeVisible();
    },
    expectPlainTable: async () => {
      await expect(ui.status).toHaveCount(0);
      await expect(ui.count).toHaveText('200');
      await expect(ui.error).toHaveCount(0);
      for (const element of controls) await expect(element).toBeEnabled();
      await expect(controls[0]!).toHaveValue('');
      await expect(controls[2]!).toHaveValue('');
      expect(requests.at(-1)).toBe(`${path}/rows`);
    },
    expectControlsDisabled: async () => {
      for (const element of controls) await expect(element).toBeDisabled();
      await expect(control('Filter value')).toBeDisabled();
    },
  };
  await ui.expectPlainTable();
  return ui;
}

async function holdFirstPage(page: Page, viewPath: string) {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  let held = false;
  const isFirstPage = (url: URL): boolean => url.pathname + url.search === viewPath + PAGE_1;
  await page.route(isFirstPage, async (route) => {
    const response = await route.fetch();
    held = true;
    await opened;
    await route.fulfill({ response });
  });
  return {
    isHeld: () => held,
    release: async () => {
      const late = page.waitForResponse((response) => isFirstPage(new URL(response.url())));
      open();
      await (await late).finished();
      await page.waitForTimeout(300);
    },
  };
}

test('shows, pages and exports a view with two filters and two sorts, then clears it', async ({
  page,
}) => {
  const ui = await openTable(page);
  const { button, control, count, requests, status, titles } = ui;
  await control('Filter property').selectOption('Name');
  await control('Filter value').fill('not applied');
  requests.length = 0;
  await ui.applyRange();
  await ui.expectControlsDisabled();
  await expect(control('Filter property')).toHaveValue('');
  await ui.loadMore.click();
  await expect(count).toHaveText(String(RANGE_NAMES.length));
  expect(await titles.allTextContents()).toEqual(RANGE_NAMES);
  await expect(ui.loadMore).toHaveCount(0);
  expect(requests).toEqual([ui.range + PAGE_1, ui.range + PAGE_2]);

  await button('Board view').click();
  await expect(ui.panel.getByTestId('board-status')).toHaveAttribute('data-state', 'ready');
  await expect(status).toHaveCount(0);
  await button('Table view').click();
  await expect(status).toHaveText(RANGE_STATUS);
  await expect(count).toHaveText(String(RANGE_NAMES.length));

  requests.length = 0;
  const started = page.waitForEvent('download');
  await button('Export CSV').click();
  const text = await readFile(await (await started).path(), 'utf8');
  const lines = text.slice(1).split('\r\n').slice(1, -1);
  expect(lines.map((line) => line.split(',')[0])).toEqual(RANGE_NAMES);
  expect(requests).toEqual([ui.range + PAGE_1, ui.range + PAGE_2]);

  await button('Clear view').click();
  await ui.expectPlainTable();

  await ui.applyRange();
  await ui.apply('Top');
  await expect(titles).toHaveText(['Item 250', 'Item 249']);
  await expect(status).toHaveCount(0);
  await expect(control('Filter value')).toHaveValue('248');
  await expect(control('Filter value')).toBeEnabled();
  expect(requests.at(-1)).toBe(
    `${ui.path}/rows?filterProp=Score&op=gt&value=248&sortProp=Score&order=desc`,
  );
});

test('every reload after a change of a row or column uses the active view', async ({ page }) => {
  const ui = await openTable(page);
  const { button, control, panel, requests, row, status, titles } = ui;
  await ui.applyRange();
  const [first = '', second = '', third = ''] = RANGE_NAMES;

  requests.length = 0;
  await row(first).getByTestId('edit-row-button').click();
  await control('Edit Score').fill('5');
  await button('Save row changes').click();
  await expect(titles.first()).toHaveText(second);
  await expect(row(first)).toHaveCount(0);
  await expect(panel.getByTestId('edit-row-form')).toHaveCount(0);

  await row(second).getByTestId('delete-row-button').click();
  await button('Confirm delete row').click();
  await expect(titles.first()).toHaveText(third);

  await control('Row Name').fill('Too high');
  await control('Row Score').fill('999');
  await button('Add row').click();
  await expect(control('Row Name')).toHaveValue('');
  await expect.poll(() => requests.length).toBe(3);
  await control('Row Name').fill('Added');
  await control('Row Team').fill('Zero');
  await control('Row Score').fill('240.5');
  await button('Add row').click();
  await expect(titles.first()).toHaveText('Added');
  await expect(row('Too high')).toHaveCount(0);

  await panel.getByTestId('add-existing-column-name').fill('Notes');
  await panel.getByTestId('add-existing-column-submit').click();
  await expect(control('Row Notes')).toBeVisible();
  await expect.poll(() => requests.length).toBe(5);
  await expect(ui.loadMore).toBeEnabled();
  await ui.loadMore.click();
  await expect(ui.count).toHaveText(String(RANGE_NAMES.length - 1));
  expect(await titles.allTextContents()).toEqual(['Added', ...RANGE_NAMES.slice(2)]);
  await expect(status).toHaveText(RANGE_STATUS);
  expect(requests).toEqual([...Array<string>(5).fill(ui.range + PAGE_1), ui.range + PAGE_2]);
});

test('a deleted view clears the rows and says why, also when more rows are loaded', async ({
  page,
}) => {
  const ui = await openTable(page);
  await ui.applyRange();
  await send('DELETE', ui.range, 204);
  await ui.loadMore.click();
  const message = 'The view "Range" cannot be shown: it was deleted';
  await ui.expectRefused(message);
  await ui.button('Clear view').click();
  await ui.expectPlainTable();

  await ui.button('Apply view').click();
  await ui.expectRefused(message);
  expect(ui.requests.at(-1)).toBe(ui.range + PAGE_1);
  await ui.button('Clear view').click();
  await ui.expectPlainTable();
});

test('a view that the server refuses clears the rows after a row or column change', async ({
  page,
}) => {
  const ui = await openTable(page);
  const setFilterProp = (prop: string): Promise<void> =>
    runSql(
      "UPDATE views SET config = jsonb_set(config, '{filters,0,prop}', to_jsonb($2::text)) WHERE id = $1::uuid",
      [ui.range.split('/').at(-1), prop],
    );
  const message = 'The view "Range" cannot be shown: the server refused it: Unknown filterProp';
  await ui.applyRange();
  await setFilterProp('Gone');
  await ui
    .row(RANGE_NAMES[0] ?? '')
    .getByTestId('edit-row-button')
    .click();
  await ui.button('Save row changes').click();
  await ui.expectRefused(message);
  await expect(ui.panel.getByTestId('row-mutation-error')).toHaveText(
    `Row saved, but the table could not be reloaded: ${message}`,
  );

  await setFilterProp('Score');
  await ui.applyRange();
  await expect(ui.error).toHaveCount(0);
  await setFilterProp('Gone');
  await ui.panel.getByTestId('add-existing-column-name').fill('Notes');
  await ui.panel.getByTestId('add-existing-column-submit').click();
  await expect(ui.panel.getByTestId('add-existing-column-error')).toHaveText(
    `Column added, but the table could not be reloaded: ${message}`,
  );
  await expect(ui.count).toHaveText('0');
  await expect(ui.titles).toHaveCount(0);
});

test('a failed reload after an edit keeps the rows of the view', async ({ page }) => {
  const ui = await openTable(page);
  await ui.applyRange();
  await page.route(
    (url) => url.pathname === `${ui.range}/rows`,
    (route) => route.fulfill({ status: 503, json: { error: { code: 'x', message: 'Down' } } }),
  );
  await ui
    .row(RANGE_NAMES[0] ?? '')
    .getByTestId('edit-row-button')
    .click();
  await ui.button('Save row changes').click();
  await expect(ui.panel.getByTestId('row-mutation-error')).toContainText(
    'Row saved, but the table could not be reloaded: Down',
  );
  await expect(ui.count).toHaveText('200');
  await expect(ui.status).toHaveText(RANGE_STATUS);
});

test('renaming the active view changes the status line and deleting it ends the view', async ({
  page,
}) => {
  const ui = await openTable(page);
  await ui.applyRange();
  await ui.control('Saved view name').fill('Middle');
  for (const name of ['Save view', 'Update view']) {
    await ui.button(name).click();
    await expect(ui.viewError).toContainText('The view "Range" is active. Use Clear view');
  }
  await ui.button('Rename view').click();
  await expect(ui.status).toHaveText(RANGE_STATUS.replace('Range', 'Middle'));
  await expect(ui.count).toHaveText('200');
  await ui.button('Delete view').click();
  await ui.expectPlainTable();
});

type Ui = Awaited<ReturnType<typeof openTable>>;
const SWITCHES: ReadonlyArray<
  [string, (ui: Ui, page: Page) => Promise<void>, (ui: Ui) => Promise<void>]
> = [
  [
    'database',
    async (ui) => {
      await ui.database.selectOption(ui.otherDataSourceId);
      await expect(ui.titles).toHaveText(['Other row']);
    },
    async (ui) => {
      await expect(ui.titles).toHaveText(['Other row']);
      await ui.database.selectOption(ui.dataSourceId);
    },
  ],
  [
    'workspace',
    async (ui, page) => {
      await ui.openWorkspace(ui.otherWorkspaceId);
      await expect(page.locator('#workspace-switcher')).toHaveValue(ui.otherWorkspaceId);
    },
    (ui) => ui.openWorkspace(ui.wsId),
  ],
  [
    'user',
    async (ui, page) => {
      await ui.switchUser('bob');
      await expect(page.locator(`#workspace-switcher option[value="${ui.wsId}"]`)).toHaveCount(0);
    },
    async (ui) => {
      await ui.switchUser('alice');
      await ui.openWorkspace(ui.wsId);
    },
  ],
];

for (const [target, leave, comeBack] of SWITCHES) {
  test(`a ${target} switch ends the view and ignores its late first page`, async ({ page }) => {
    const ui = await openTable(page);
    const first = await holdFirstPage(page, ui.range);
    await ui.apply('Range');
    await expect.poll(first.isHeld).toBe(true);
    await expect(ui.status).toHaveText(RANGE_STATUS);
    await expect(ui.titles).toHaveCount(0);
    await leave(ui, page);
    await expect(ui.status).toHaveCount(0);
    await first.release();
    await expect(ui.status).toHaveCount(0);
    await comeBack(ui);
    await ui.expectPlainTable();
  });
}
