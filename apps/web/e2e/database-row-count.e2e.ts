import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';

const ROW_COUNT = 205;
const BULK_LIMIT = 50;
const PROPERTIES = [
  { name: 'Name', type: 'title' },
  { name: 'Score', type: 'number' },
];
const RANGE = [
  { prop: 'Score', op: 'gte', value: '3' },
  { prop: 'Score', op: 'lte', value: '204' },
];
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

async function seedPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${apiOrigin}${path}`, {
    method: 'POST',
    headers: { authorization: 'Bearer stub:alice', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  expect(res.status, `${path} -> ${res.status}: ${text}`).toBe(201);
  return JSON.parse(text) as T;
}

async function openTable(page: Page) {
  const slug = `ws-row-count-${randomBytes(4).toString('hex')}`;
  const { id: wsId } = await seedPost<{ id: string }>('/v1/workspaces', { name: slug, slug });
  workspacesToClean.push(wsId);
  const createDatabase = async (title: string): Promise<string> => {
    const body = { title, properties: PROPERTIES };
    const path = `/v1/workspaces/${wsId}/databases`;
    return (await seedPost<{ dataSourceId: string }>(path, body)).dataSourceId;
  };
  const dataSourceId = await createDatabase('Many rows');
  const otherDataSourceId = await createDatabase('Other');
  const path = `/v1/workspaces/${wsId}/data-sources/${dataSourceId}`;
  const scores = Array.from({ length: ROW_COUNT }, (_, i) => i + 1);
  for (let start = 0; start < ROW_COUNT; start += BULK_LIMIT) {
    const items = scores.slice(start, start + BULK_LIMIT).map((Score) => ({
      values: { Name: `Item ${String(Score).padStart(3, '0')}`, Score },
    }));
    await seedPost(`${path}/bulk-rows`, { items });
  }

  const counts: unknown[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (!url.pathname.endsWith('/rows/count')) return;
    const { filters } = (request.postDataJSON() ?? {}) as { filters?: unknown };
    counts.push(filters ?? url.pathname.slice(path.length));
  });
  const panel = page.locator('section[aria-label="Databases"]');
  const button = (name: string) => panel.getByRole('button', { name, exact: true });
  const control = (name: string) => panel.getByLabel(name, { exact: true });
  const ui = {
    path,
    otherDataSourceId,
    counts,
    panel,
    button,
    control,
    database: panel.locator('#database-select'),
    rows: panel.locator('table[aria-label="Database rows"] tbody tr'),
    loaded: panel.getByTestId('db-rows-count'),
    total: panel.getByTestId('db-rows-total'),
    filterByName: async (value: string) => {
      await control('Filter property').selectOption('Name');
      await control('Filter operator').selectOption('contains');
      await control('Filter value').fill(value);
      await button('Apply filter and sort').click();
    },
    routeCounts: (handler: (route: Route) => Promise<void>) =>
      page.route('**/rows/count', (route) => handler(route)),
  };
  await page.goto('/');
  await page.getByLabel('Stub user subject').fill('alice');
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  const switcher = page.locator('#workspace-switcher');
  await expect(switcher.locator(`option[value="${wsId}"]`)).toHaveCount(1);
  await switcher.selectOption(wsId);
  await expect(ui.database.locator(`option[value="${dataSourceId}"]`)).toHaveCount(1);
  await ui.database.selectOption(dataSourceId);
  await expect(ui.loaded).toHaveText('200');
  await expect(ui.total).toHaveText('Showing 200 of 205 rows');
  expect(counts).toEqual([[]]);
  return ui;
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

test('shows the total of 205 rows, of a filter and of a view with two filters', async ({
  page,
}) => {
  const ui = await openTable(page);
  const { button, control, counts, loaded, total } = ui;
  await expect(total).toHaveAttribute('role', 'status');
  await button('Load more rows').click();
  await expect(loaded).toHaveText('205');
  await expect(total).toHaveText('205 rows');

  await ui.filterByName('Item 20');
  await expect(total).toHaveText('6 rows');
  await ui.filterByName('Item 205');
  await expect(total).toHaveText('1 row');
  await expect(loaded).toHaveText('1');
  await expect
    .poll(() => counts.at(-1))
    .toEqual([{ prop: 'Name', op: 'contains', value: 'Item 205' }]);

  const config = { filters: RANGE, sorts: [] };
  const { id } = await seedPost<{ id: string }>(`${ui.path}/views`, { name: 'Range', config });
  await page.reload();
  await expect(total).toHaveText('Showing 200 of 205 rows');
  await control('Saved view').selectOption({ label: 'Range' });
  await button('Apply view').click();
  await expect(total).toHaveText('Showing 200 of 202 rows');
  expect(counts.at(-1)).toBe(`/views/${id}/rows/count`);
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(stored).not.toContain('202');

  await button('Clear view').click();
  await expect(total).toHaveText('Showing 200 of 205 rows');
});

test('counts again after a row or a column was changed', async ({ page }) => {
  const ui = await openTable(page);
  const { button, control, counts, panel, rows, total } = ui;
  await control('Row Name').fill('Added');
  await control('Row Score').fill('500');
  await button('Add row').click();
  await expect(total).toHaveText('Showing 200 of 206 rows');
  await rows.first().getByTestId('delete-row-button').click();
  await button('Confirm delete row').click();
  await expect(total).toHaveText('Showing 200 of 205 rows');

  await control('Filter property').selectOption('Score');
  await control('Filter operator').selectOption('gt');
  await control('Filter value').fill('499');
  await button('Apply filter and sort').click();
  await expect(rows).toHaveCount(1);
  await expect(total).toHaveText('1 row');
  const filterBy = (prop: string) => [{ prop, op: 'gt', value: '499' }];
  await expect.poll(() => counts.length).toBe(4);
  expect(counts.at(-1)).toEqual(filterBy('Score'));

  await rows.first().getByTestId('edit-row-button').click();
  await control('Edit Name').fill('Edited');
  await button('Save row changes').click();
  await expect(rows.first()).toContainText('Edited');
  await expect.poll(() => counts.length).toBe(5);

  await panel.getByTestId('add-existing-column-name').fill('Notes');
  await panel.getByTestId('add-existing-column-submit').click();
  await expect(control('Row Notes')).toBeVisible();
  await expect.poll(() => counts.length).toBe(6);
  await button('Move column Notes left').click();
  await expect.poll(() => counts.length).toBe(7);

  await control('Column to change').selectOption('Score');
  await control('New column name').fill('Points');
  await button('Rename column').click();
  await expect.poll(() => counts.length).toBe(8);
  expect(counts.at(-1)).toEqual(filterBy('Points'));

  await control('Column to change').selectOption('Points');
  await button('Delete column').click();
  await button('Confirm delete column').click();
  await expect(total).toHaveText('Showing 200 of 205 rows');
  expect(counts).toHaveLength(9);
  expect(counts.at(-1)).toEqual([]);
});

test('a delayed count of an earlier filter or database never replaces the total', async ({
  page,
}) => {
  const ui = await openTable(page);
  const { counts, loaded, rows, total } = ui;
  const gates = [gate(), gate()];
  const late: Promise<void>[] = [];
  await ui.routeCounts(async (route) => {
    if (!(route.request().postData() ?? '').includes('Item 1')) return route.continue();
    const { opened } = gates[late.length] ?? gate();
    const response = await route.fetch();
    const answer = opened.then(() => route.fulfill({ response }));
    late.push(answer);
    await answer;
  });
  const release = async (index: number): Promise<void> => {
    gates[index]?.open();
    await late[index];
    await page.waitForTimeout(300);
  };

  await ui.filterByName('Item 1');
  await expect(rows).toHaveCount(100);
  await expect.poll(() => late.length).toBe(1);
  await expect(total).toHaveText('100 rows');
  await ui.filterByName('Item 00');
  await expect(rows).toHaveCount(9);
  await expect.poll(() => counts.length).toBe(3);
  await release(0);
  await expect(total).toHaveText('9 rows');

  await ui.filterByName('Item 1');
  await expect.poll(() => late.length).toBe(2);
  await ui.database.selectOption(ui.otherDataSourceId);
  await expect(loaded).toHaveText('0');
  await release(1);
  await expect(total).toHaveText('0 rows');
});

test('a failed or too small count hides the total without an alert', async ({ page }) => {
  const ui = await openTable(page);
  const { button, counts, loaded, panel, rows, total } = ui;
  const apply = button('Apply filter and sort');
  const answers = [
    { status: 503, json: { error: { code: 'unavailable', message: 'Count unavailable' } } },
    { status: 200, json: { count: -1 } },
    { status: 200, json: { count: 199 } },
  ];
  await ui.routeCounts(async (route) => {
    const answer = answers.shift();
    return answer === undefined ? route.continue() : route.fulfill(answer);
  });
  for (let left = answers.length - 1; left >= 0; left -= 1) {
    const answered = page.waitForResponse('**/rows/count');
    await apply.click();
    await (await answered).finished();
    await page.waitForTimeout(100);
    expect(answers).toHaveLength(left);
    await expect(total).toHaveText('200 rows');
    await expect(loaded).toHaveText('200');
    await expect(panel.getByRole('alert')).toHaveCount(0);
  }
  await apply.click();
  await expect(total).toHaveText('Showing 200 of 205 rows');
  expect(counts).toHaveLength(5);

  await page.route('**/rows', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ status: 503 }) : route.continue(),
  );
  await rows.first().getByTestId('delete-row-button').click();
  await button('Confirm delete row').click();
  await expect(panel.getByTestId('row-mutation-error')).toContainText('Row deleted, but');
  await expect(total).toHaveText('200 rows');
});
