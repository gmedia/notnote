import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { addRow, cellIn, editCell } from './database-cells.ts';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';
import { chooseWorkspace, openDatabases, switchStubUser } from './shell-helpers.ts';

const ROW_COUNT = 250;
const BULK_LIMIT = 50;
const PROPERTIES = [
  { name: 'Name', type: 'title' },
  { name: 'Team', type: 'text' },
  { name: 'Score', type: 'number' },
  { name: 'Due', type: 'date' },
];
const ITEMS = Array.from({ length: ROW_COUNT }, (_, i) => ({
  Name: `Item ${String(i + 1).padStart(3, '0')}`,
  Team: i % 2 === 0 ? 'Blue' : 'Red',
  Score: i + 1,
}));
const FROM_11 = { prop: 'Score', op: 'gte', value: '11' };
const BELOW_241 = { prop: 'Score', op: 'lt', value: '241' };
const BY_TEAM = { prop: 'Team', order: 'desc' };
const BY_SCORE = { prop: 'Score', order: 'desc' };
const RANGE = { filters: [FROM_11, BELOW_241], sorts: [BY_TEAM, BY_SCORE] };
const inRange = ITEMS.filter((item) => item.Score >= 11 && item.Score < 241).reverse();
const RANGE_NAMES = ['Red', 'Blue'].flatMap((team) =>
  inRange.filter((item) => item.Team === team).map((item) => item.Name),
);
const RANGE_TEXT =
  'Filters: Score greater than or equal to "11" and Score less than "241". ' +
  'Sorts: Team descending, then Score descending.';
/** The API answers every view with a layout, also when none was sent. */
const withLayout = (config: object) => ({ ...config, layout: { type: 'table' } });
const query = (config: object, offset = 0) => ({ ...config, limit: 200, offset });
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

interface StoredView {
  readonly id: string;
  readonly name: string;
  readonly config: unknown;
}

async function createWorkspace(subject?: string): Promise<string> {
  const slug = `ws-multi-filter-${randomBytes(4).toString('hex')}`;
  const body = { name: slug, slug };
  const { id } = await send<{ id: string }>('POST', '/v1/workspaces', body, subject);
  workspacesToClean.push(id);
  return id;
}

async function createDatabase(wsId: string, title: string, subject?: string): Promise<string> {
  const body = { title, properties: PROPERTIES };
  const path = `/v1/workspaces/${wsId}/databases`;
  return (await send<{ dataSourceId: string }>('POST', path, body, subject)).dataSourceId;
}

async function openTable(page: Page) {
  const wsId = await createWorkspace();
  const dataSourceId = await createDatabase(wsId, 'Scores');
  const otherDataSourceId = await createDatabase(wsId, 'Other');
  const path = `/v1/workspaces/${wsId}/data-sources/${dataSourceId}`;
  for (let start = 0; start < ROW_COUNT; start += BULK_LIMIT) {
    const items = ITEMS.slice(start, start + BULK_LIMIT).map((values) => ({ values }));
    await send('POST', `${path}/bulk-rows`, { items });
  }

  const lists: string[] = [];
  const queries: unknown[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === `${path}/rows/query`) queries.push(request.postDataJSON());
    else if (request.method() === 'GET' && url.pathname.endsWith('/rows')) {
      lists.push(url.pathname.slice(path.length) + url.search);
    }
  });
  const panel = page.locator('section[aria-label="Databases"]');
  const button = (name: string) => panel.getByRole('button', { name, exact: true });
  const control = (name: string) => panel.getByLabel(name, { exact: true });
  const single = [
    control('Filter property'),
    control('Filter operator'),
    control('Sort property'),
    control('Sort order'),
    button('Apply filter and sort'),
  ];
  const ui = {
    path,
    otherDataSourceId,
    lists,
    queries,
    panel,
    button,
    control,
    database: panel.locator('#database-select'),
    titles: panel.locator('table[aria-label="Database rows"] td[data-column="Name"]'),
    count: panel.getByTestId('db-rows-count'),
    filterLines: panel.getByTestId('filter-line'),
    sortLines: panel.getByTestId('sort-line'),
    active: panel.getByTestId('active-lines-status'),
    viewStatus: panel.getByTestId('active-view-status'),
    linesError: panel.getByTestId('lines-error'),
    viewError: panel.getByTestId('saved-view-error'),
    exportNames: async (): Promise<(string | undefined)[]> => {
      const started = page.waitForEvent('download');
      await button('Export CSV').click();
      const csv = await readFile(await (await started).path(), 'utf8');
      const lines = csv.slice(1).split('\r\n').slice(1, -1);
      return lines.map((line) => line.split(',')[0]);
    },
    views: async () => (await send<{ views: StoredView[] }>('GET', `${path}/views`)).views,
    addFilter: async (line: number, column: string, op: string, value: string) => {
      await button('Add filter').click();
      await control(`Column of filter ${line}`).selectOption(column);
      await control(`Operator of filter ${line}`).selectOption(op);
      await control(`Value of filter ${line}`).fill(value);
    },
    addSort: async (line: number, column: string, direction: string) => {
      await button('Add sort').click();
      await control(`Column of sort ${line}`).selectOption(column);
      await control(`Direction of sort ${line}`).selectOption(direction);
    },
    typeRange: async () => {
      await ui.addFilter(1, 'Score', 'gte', '11');
      await ui.addFilter(2, 'Score', 'lt', '241');
      await ui.addSort(1, 'Score', 'desc');
      await ui.addSort(2, 'Team', 'desc');
      await button('Move sort 2 up').click();
    },
    applyRange: async () => {
      await ui.typeRange();
      await button('Apply').click();
      await expect(ui.active).toHaveText(`These lines are active. ${RANGE_TEXT}`);
      await expect(ui.count).toHaveText('200');
    },
    openView: async (label: string) => {
      await control('Saved view').selectOption({ label });
      await button('Apply view').click();
      await expect(ui.viewStatus).toContainText(`View "${label}" is active.`);
    },
    expectSingleDisabled: async () => {
      for (const element of [...single, control('Filter value')]) {
        await expect(element).toBeDisabled();
      }
    },
    expectPlainTable: async () => {
      await expect(ui.active).toHaveCount(0);
      await expect(ui.viewStatus).toHaveCount(0);
      await expect(ui.filterLines).toHaveCount(0);
      await expect(ui.sortLines).toHaveCount(0);
      await expect(ui.count).toHaveText('200');
      for (const element of single) await expect(element).toBeEnabled();
      expect(lists.at(-1)).toBe('/rows');
    },
  };
  await page.goto('/');
  const switchUser = (subject: string): Promise<void> => switchStubUser(page, subject);
  const openWorkspace = (id = wsId): Promise<void> => chooseWorkspace(page, id);
  const openDatabase = async (id = dataSourceId): Promise<void> => {
    await openDatabases(page);
    await expect(ui.database.locator(`option[value="${id}"]`)).toHaveCount(1);
    await ui.database.selectOption(id);
  };
  await switchUser('alice');
  await openWorkspace();
  await openDatabase();
  await ui.expectPlainTable();
  expect(lists).toEqual(['/rows']);
  return {
    ...ui,
    switchUser,
    openWorkspace,
    openDatabase,
    reload: async () => {
      lists.length = 0;
      queries.length = 0;
      await page.reload();
      await openWorkspace();
      await openDatabases(page);
      await ui.expectPlainTable();
      expect(lists).toEqual(['/rows']);
      await expect(button('Save view')).toBeEnabled();
    },
  };
}

test('applies, pages and exports two filters and two sorts, removes one and clears them', async ({
  page,
}) => {
  const ui = await openTable(page);
  const { button, control, count, queries, titles } = ui;
  await control('Filter property').selectOption('Name');
  await ui.applyRange();
  await ui.expectSingleDisabled();
  await expect(control('Filter property')).toHaveValue('');
  expect(await titles.allTextContents()).toEqual(RANGE_NAMES.slice(0, 200));
  await button('Load more rows').click();
  await expect(count).toHaveText(String(RANGE_NAMES.length));
  expect(await titles.allTextContents()).toEqual(RANGE_NAMES);
  await expect(button('Load more rows')).toHaveCount(0);
  expect(queries).toEqual([query(RANGE), query(RANGE, 200)]);

  queries.length = 0;
  expect(await ui.exportNames()).toEqual(RANGE_NAMES);
  expect(queries).toEqual([query(RANGE), query(RANGE, 200)]);

  queries.length = 0;
  await button('Remove filter 1').click();
  await button('Remove sort 1').click();
  await expect(control('Value of filter 1')).toHaveValue('241');
  await expect(count).toHaveText(String(RANGE_NAMES.length));
  await button('Apply').click();
  await expect(titles.first()).toHaveText('Item 240');
  await expect(titles.nth(1)).toHaveText('Item 239');
  expect(queries).toEqual([query({ filters: [BELOW_241], sorts: [BY_SCORE] })]);
  await ui.expectSingleDisabled();

  await button('Clear').click();
  await ui.expectPlainTable();
  await ui.typeRange();
  for (const name of ['filter 2', 'filter 1', 'sort 2', 'sort 1']) {
    await button(`Remove ${name}`).click();
  }
  queries.length = 0;
  await button('Apply').click();
  await ui.expectPlainTable();
  expect(queries).toEqual([]);
  expect(ui.lists).toEqual(['/rows', '/rows', '/rows']);
});

test('names an incomplete line, sends nothing and keeps the rows', async ({ page }) => {
  const ui = await openTable(page);
  const { button, control, linesError, lists, queries, titles } = ui;
  await ui.applyRange();
  const shown = await titles.allTextContents();
  queries.length = 0;
  lists.length = 0;
  const expectRefused = async (message: string): Promise<void> => {
    await button('Apply').click();
    await expect(linesError).toHaveAttribute('role', 'alert');
    await expect(linesError).toHaveText(message);
    await page.waitForTimeout(300);
    expect([...queries, ...lists]).toEqual([]);
    expect(await titles.allTextContents()).toEqual(shown);
  };
  await button('Add filter').click();
  await expectRefused('Filter 3 needs a column');
  await control('Column of filter 3').selectOption('Due');
  await expect(control('Value of filter 3')).toHaveAttribute('type', 'date');
  await expectRefused('Filter 3: The filter "Due equals" needs a value');
  await control('Operator of filter 3').selectOption('is_empty');
  await expect(linesError).toHaveCount(0);
  await expect(control('Value of filter 3')).toBeDisabled();
  await button('Add sort').click();
  await expectRefused('Sort 3 needs a column');

  await control('Saved view name').fill('Unfinished');
  await button('Save view').click();
  await expect(ui.viewError).toHaveText('Sort 3 needs a column');
  await button('Remove sort 3').click();
  await button('Save view').click();
  await expect(ui.viewError).toContainText('are not applied. Use Apply or Clear');
  expect(await ui.views()).toEqual([]);
  await button('Apply').click();
  await expect(linesError).toHaveCount(0);
  await expect.poll(() => queries).toHaveLength(1);
});

test('saves lines, opens the view again after a reload and changes it', async ({ page }) => {
  const ui = await openTable(page);
  const { button, control, lists, queries, titles } = ui;
  await ui.applyRange();
  await control('Saved view name').fill('Range');
  await button('Save view').click();
  await expect(control('Saved view').locator('option:checked')).toHaveText('Range');
  const [created] = await ui.views();
  expect(created).toMatchObject({ name: 'Range', config: RANGE });
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(stored).not.toContain('Score');

  await ui.reload();
  expect(queries).toEqual([]);
  await ui.openView('Range');
  await expect(ui.viewStatus).toHaveText(`View "Range" is active. ${RANGE_TEXT}`);
  await expect(titles.first()).toHaveText(RANGE_NAMES[0] ?? '');
  await expect(ui.filterLines).toHaveCount(2);
  await expect(control('Operator of filter 1')).toHaveValue('gte');
  await expect(control('Value of filter 2')).toHaveValue('241');
  await expect(control('Column of sort 1')).toHaveValue('Team');
  await expect(control('Direction of sort 2')).toHaveValue('desc');
  await ui.expectSingleDisabled();

  await control('Value of filter 2').fill('21');
  await button('Update view').click();
  await expect(ui.viewError).toContainText('are not applied');
  await button('Apply').click();
  await expect(titles).toHaveCount(10);
  await expect(ui.viewStatus).toHaveCount(0);
  await button('Update view').click();
  await expect(ui.viewError).toHaveCount(0);
  await expect(button('Update view')).toBeEnabled();
  const changed = { ...RANGE, filters: [FROM_11, { ...BELOW_241, value: '21' }] };
  expect((await ui.views())[0]).toMatchObject({ name: 'Range', config: changed });

  await send('PUT', `${ui.path}/views/${created?.id}`, { name: 'Range', config: RANGE });
  await button('Update view').click();
  await expect(ui.viewError).toContainText('it was changed meanwhile');
  expect((await ui.views())[0]?.config).toEqual(withLayout(RANGE));

  await ui.openView('Range');
  await expect(control('Value of filter 2')).toHaveValue('241');
  await button('Clear').click();
  await ui.expectPlainTable();
  expect(lists.at(-1)).toBe('/rows');
});

test('reloads after a change of a row or column use the active lines', async ({ page }) => {
  const ui = await openTable(page);
  const { button, control, panel, queries, titles } = ui;
  const [first = '', second = '', third = ''] = RANGE_NAMES;
  const row = (name: string) => panel.locator('tbody tr').filter({ hasText: name });
  await ui.applyRange();
  await editCell(panel, cellIn(row(first), 'Score'), '5');
  await expect(titles.first()).toHaveText(second);
  await row(second).getByTestId('delete-row-button').click();
  await button('Confirm delete row').click();
  await expect(titles.first()).toHaveText(third);
  const added = new Map([
    ['Team', 'Zero'],
    ['Score', '240.5'],
  ]);
  await addRow(panel, 'Added', added);
  await expect(titles.first()).toHaveText('Added');
  await panel.getByTestId('add-existing-column-name').fill('Notes');
  await panel.getByTestId('add-existing-column-submit').click();
  await expect(panel.getByRole('columnheader', { name: 'Notes', exact: true })).toBeVisible();
  await expect.poll(() => queries.length).toBe(5);
  expect(queries).toEqual(Array(5).fill(query(RANGE)));

  await control('Column to change').selectOption('Score');
  await control('New column name').fill('Points');
  await button('Rename column').click();
  await expect(control('Column of filter 2')).toHaveValue('Points');
  await expect(ui.active).toContainText('Points less than "241"');
  await button('Load more rows').click();
  await expect(ui.count).toHaveText(String(RANGE_NAMES.length - 1));
  await button('Delete column').click();
  await button('Confirm delete column').click();
  await expect(ui.active).toHaveText(
    'These lines are active. Filters: none. Sorts: Team descending.',
  );
  await expect(ui.filterLines).toHaveCount(0);
  const left = { filters: [], sorts: [BY_TEAM] };
  await expect.poll(() => queries.at(-1)).toEqual(query(left));
  await expect(control('Column of sort 1')).toHaveValue('Team');
  await expect(ui.sortLines).toHaveCount(1);

  queries.length = 0;
  await expect(ui.count).toHaveText('200');
  await button('Load more rows').click();
  await expect(ui.count).toHaveText(String(ROW_COUNT));
  expect(await ui.exportNames()).toEqual(await titles.allTextContents());
  expect(queries).toEqual([query(left, 200), query(left), query(left, 200)]);
  await control('Saved view name').fill('Left');
  await button('Save view').click();
  await expect
    .poll(async () => (await ui.views()).map((view) => view.config))
    .toEqual([withLayout(left)]);

  await control('Column to change').selectOption('Due');
  await button('Delete column').click();
  await button('Confirm delete column').click();
  await expect(panel.getByRole('columnheader', { name: 'Due', exact: true })).toHaveCount(0);
  await expect.poll(() => queries.length).toBe(4);
  expect(queries.at(-1)).toEqual(query(left));
  await expect(ui.sortLines).toHaveCount(1);
});

test('a view with an operator that the table does not know is shown but never changed', async ({
  page,
}) => {
  const ui = await openTable(page);
  const { button, control, titles } = ui;
  const { id } = await send<StoredView>('POST', `${ui.path}/views`, { name: 'New', config: RANGE });
  await runSql(
    `UPDATE views SET config = jsonb_set(config, '{filters,0,op}', '"within"') WHERE id = $1::uuid`,
    [id],
  );
  const config = { ...RANGE, filters: [{ ...FROM_11, op: 'within' }, BELOW_241] };
  const rows = [{ id, pageId: id, values: { Name: 'From the server' } }];
  await page.route(`**/views/${id}/rows?*`, (route) =>
    route.fulfill({ json: { rows, nextOffset: null } }),
  );
  await ui.reload();
  await ui.openView('New');
  await expect(titles).toHaveText(['From the server']);
  await expect(ui.filterLines).toHaveCount(0);
  await expect(button('Add filter')).toBeDisabled();
  await expect(button('Apply')).toBeDisabled();
  await control('Saved view name').fill('Copy');
  for (const name of ['Save view', 'Update view']) {
    await button(name).click();
    await expect(ui.viewError).toContainText('The view "New" is active. Use Clear view');
  }
  await button('Clear view').click();
  await ui.expectPlainTable();
  await ui.applyRange();
  await button('Update view').click();
  await expect(ui.viewError).toContainText('because the table cannot show it: Filter 1');
  expect((await ui.views()).map((view) => view.config)).toEqual([withLayout(config)]);
});

test('a view that sorts by a type without a sort in the table is never changed', async ({
  page,
}) => {
  const ui = await openTable(page);
  const { button, control } = ui;
  const config = { filters: RANGE.filters, sorts: [{ prop: 'Due', order: 'desc' }, BY_SCORE] };
  const { id } = await send<StoredView>('POST', `${ui.path}/views`, { name: 'By date', config });
  await ui.reload();
  await ui.openView('By date');
  await expect(ui.titles.first()).toHaveText('Item 240');
  expect(ui.lists.at(-1)).toBe(`/views/${id}/rows?limit=200&offset=0`);
  await expect(ui.filterLines).toHaveCount(0);
  await expect(ui.sortLines).toHaveCount(0);
  await expect(button('Apply')).toBeDisabled();
  await button('Update view').click();
  await expect(ui.viewError).toContainText('The view "By date" is active. Use Clear view');
  await button('Clear view').click();
  await ui.expectPlainTable();
  await ui.applyRange();
  await button('Update view').click();
  await expect(ui.viewError).toContainText('the table cannot sort by the column "Due"');
  await button('Clear').click();
  await button('Add sort').click();
  await expect(control('Column of sort 1').locator('option')).toHaveText([
    'Select a column',
    'Name',
    'Team',
    'Score',
  ]);
  expect((await ui.views()).map((view) => view.config)).toEqual([withLayout(config)]);
});

for (const target of ['database', 'workspace', 'user'] as const) {
  test(`a late answer for several lines does not reach another ${target}`, async ({ page }) => {
    const subject = target === 'user' ? 'bob' : 'alice';
    const otherWorkspaceId = await createWorkspace(subject);
    const elsewhere = await createDatabase(otherWorkspaceId, 'Elsewhere', subject);
    const ui = await openTable(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    await page.route('**/rows/query', async (route) => {
      const response = await route.fetch();
      held = true;
      await gate;
      await route.fulfill({ response });
    });
    const expectEmpty = async (): Promise<void> => {
      await expect(ui.count).toHaveText('0');
      await expect(ui.titles).toHaveCount(0);
      await expect(ui.filterLines).toHaveCount(0);
      await expect(ui.sortLines).toHaveCount(0);
      await expect(ui.active).toHaveCount(0);
      await expect(ui.button('Load more rows')).toHaveCount(0);
      await expect(ui.panel.getByRole('alert')).toHaveCount(0);
      await expect(ui.control('Filter property')).toBeEnabled();
    };
    await ui.typeRange();
    await ui.button('Apply').click();
    await expect.poll(() => held).toBe(true);
    if (target === 'user') await ui.switchUser('bob');
    if (target !== 'database') await ui.openWorkspace(otherWorkspaceId);
    await ui.openDatabase(target === 'database' ? ui.otherDataSourceId : elsewhere);
    await expectEmpty();

    const late = page.waitForResponse('**/rows/query');
    release();
    const { rows } = (await (await late).json()) as { rows: unknown[] };
    expect(rows).toHaveLength(200);
    await page.waitForTimeout(300);
    await expectEmpty();
    expect(ui.queries).toEqual([query(RANGE)]);

    if (target === 'user') await ui.switchUser('alice');
    if (target !== 'database') await ui.openWorkspace();
    await ui.openDatabase();
    await ui.expectPlainTable();
  });
}
