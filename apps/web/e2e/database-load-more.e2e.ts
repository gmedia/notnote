import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';

const ROW_COUNT = 205;
const BULK_LIMIT = 50;
const NAMES = Array.from({ length: ROW_COUNT }, (_, i) => `Item ${String(i + 1).padStart(3, '0')}`);
const NAMES_DESC = [...NAMES].reverse();
const PAGE_QUERY = '?limit=200&offset=200';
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

async function openSeededTable(page: Page) {
  const slug = `ws-more-${randomBytes(4).toString('hex')}`;
  const { id: wsId } = await seedPost<{ id: string }>('/v1/workspaces', { name: slug, slug });
  workspacesToClean.push(wsId);
  const { dataSourceId } = await seedPost<{ dataSourceId: string }>(
    `/v1/workspaces/${wsId}/databases`,
    { title: 'Many rows', properties: [{ name: 'Name', type: 'title' }] },
  );
  const dataSourcePath = `/v1/workspaces/${wsId}/data-sources/${dataSourceId}`;
  for (let start = 0; start < ROW_COUNT; start += BULK_LIMIT) {
    const items = NAMES.slice(start, start + BULK_LIMIT).map((Name) => ({ values: { Name } }));
    await seedPost(`${dataSourcePath}/bulk-rows`, { items });
  }

  const rowsPath = `${dataSourcePath}/rows`;
  const requests: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname === rowsPath) requests.push(url.search);
  });
  await page.goto('/');
  await page.getByLabel('Stub user subject').fill('alice');
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  const switcher = page.locator('#workspace-switcher');
  await expect(switcher.locator(`option[value="${wsId}"]`)).toHaveCount(1);
  await switcher.selectOption(wsId);
  const panel = page.locator('section[aria-label="Databases"]');
  const select = panel.locator('#database-select');
  await expect(select.locator(`option[value="${dataSourceId}"]`)).toHaveCount(1);
  await select.selectOption(dataSourceId);

  const table = panel.locator('table[aria-label="Database rows"]');
  const ui = {
    panel,
    requests,
    bodyRows: table.locator('tbody tr'),
    titles: table.locator('td[data-column="Name"]'),
    count: panel.getByTestId('db-rows-count'),
    more: panel.getByTestId('db-rows-more'),
    loadMore: panel.getByRole('button', { name: 'Load more rows', exact: true }),
    alert: panel.getByTestId('load-more-error'),
    apply: panel.getByRole('button', { name: 'Apply filter and sort', exact: true }),
    routePages: (handler: (route: Route) => Promise<void>) =>
      page.route(
        (url) => url.pathname === rowsPath && url.searchParams.has('offset'),
        (route) => handler(route),
      ),
    expectFirstRows: async () => {
      await expect(ui.count).toHaveText('200');
      await expect(ui.bodyRows).toHaveCount(200);
      await expect(ui.more).toHaveText('More rows are available');
      await expect(ui.loadMore).toBeEnabled();
    },
    expectAllRows: async (total: number) => {
      await expect(ui.count).toHaveText(String(total));
      await expect(ui.bodyRows).toHaveCount(total);
      await expect(ui.loadMore).toHaveCount(0);
      await expect(ui.more).toHaveCount(0);
    },
  };
  await ui.expectFirstRows();
  expect(requests).toEqual(['']);
  return ui;
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

test('loads 200 rows, then all 205 once, and every new first load starts again', async ({
  page,
}) => {
  const ui = await openSeededTable(page);
  const { panel, requests, bodyRows, titles, loadMore } = ui;
  const firstTitles = await titles.allTextContents();

  await loadMore.click();
  await ui.expectAllRows(ROW_COUNT);
  expect(requests).toEqual(['', PAGE_QUERY]);
  const allTitles = await titles.allTextContents();
  expect(allTitles.slice(0, 200)).toEqual(firstTitles);
  expect([...allTitles].sort()).toEqual(NAMES);

  await panel.getByLabel('Row Name').fill('Item 206');
  await panel.getByRole('button', { name: 'Add row', exact: true }).click();
  await ui.expectFirstRows();
  await loadMore.click();
  await ui.expectAllRows(206);

  await bodyRows.last().getByTestId('edit-row-button').click();
  await panel.getByLabel('Edit Name').fill('Renamed');
  await panel.getByTestId('save-row-edit-button').click();
  await ui.expectFirstRows();
  await loadMore.click();
  await ui.expectAllRows(206);
  await expect(titles.last()).toHaveText('Renamed');

  await bodyRows.last().getByTestId('delete-row-button').click();
  await panel.getByTestId('confirm-delete-row').click();
  await ui.expectFirstRows();
  await loadMore.click();
  await ui.expectAllRows(ROW_COUNT);

  await panel.getByTestId('add-existing-column-name').fill('Notes');
  await panel.getByTestId('add-existing-column-submit').click();
  await ui.expectFirstRows();
  await loadMore.click();
  await ui.expectAllRows(ROW_COUNT);
});

test('loads more rows with the applied sort, not with edited controls', async ({ page }) => {
  const ui = await openSeededTable(page);
  const { panel, requests, titles, loadMore, apply } = ui;
  await panel.getByLabel('Sort property').selectOption('Name');
  await panel.getByLabel('Sort order').selectOption('desc');
  await apply.click();
  await expect(titles.first()).toHaveText('Item 205');
  await ui.expectFirstRows();

  await panel.getByLabel('Sort order').selectOption('asc');
  await panel.getByLabel('Filter property').selectOption('Name');
  await panel.getByLabel('Filter value').fill('not applied');
  await loadMore.click();
  await ui.expectAllRows(ROW_COUNT);
  expect(requests.at(-1)).toBe('?sortProp=Name&order=desc&limit=200&offset=200');
  expect(await titles.allTextContents()).toEqual(NAMES_DESC);
});

test('keeps rows after a failed page, retries it, and continues at the returned offset', async ({
  page,
}) => {
  const ui = await openSeededTable(page);
  const { requests, bodyRows, titles, loadMore, alert, count, more } = ui;
  const firstTitles = await titles.allTextContents();
  let pageRequests = 0;
  await ui.routePages(async (route) => {
    pageRequests += 1;
    if (pageRequests === 1) {
      const error = { code: 'unavailable', message: 'Rows unavailable' };
      return route.fulfill({ status: 503, json: { error } });
    }
    if (pageRequests > 2) return route.continue();
    const url = new URL(route.request().url());
    url.search = '?limit=4&offset=199';
    return route.fulfill({ response: await route.fetch({ url: url.toString() }) });
  });

  await loadMore.click();
  await expect(alert).toHaveAttribute('role', 'alert');
  await expect(alert).toContainText('Rows unavailable');
  await expect(loadMore).toBeEnabled();
  await expect(count).toHaveText('200');
  expect(await titles.allTextContents()).toEqual(firstTitles);

  await loadMore.click();
  await expect(count).toHaveText('203');
  await expect(bodyRows).toHaveCount(203);
  await expect(alert).toHaveCount(0);
  await expect(more).toBeVisible();

  await loadMore.click();
  await ui.expectAllRows(ROW_COUNT);
  expect(requests).toEqual(['', PAGE_QUERY, PAGE_QUERY, '?limit=200&offset=203']);
  expect([...(await titles.allTextContents())].sort()).toEqual(NAMES);
});

test('ignores a page that arrives after a new filter was applied', async ({ page }) => {
  const ui = await openSeededTable(page);
  const { panel, titles, count, loadMore, alert, apply } = ui;
  const { open, opened } = gate();
  await ui.routePages(async (route) => {
    const response = await route.fetch();
    await opened;
    return route.fulfill({ response });
  });
  await loadMore.click();
  await expect(loadMore).toBeDisabled();
  await expect(count).toHaveText('200');

  await panel.getByLabel('Filter property').selectOption('Name');
  await panel.getByLabel('Filter operator').selectOption('contains');
  await panel.getByLabel('Filter value').fill('Item 20');
  await apply.click();
  await ui.expectAllRows(6);
  const filtered = [...(await titles.allTextContents())].sort();
  expect(filtered).toEqual(NAMES.slice(199));

  const late = page.waitForResponse((res) => res.url().endsWith(PAGE_QUERY));
  open();
  await (await late).finished();
  await page.waitForTimeout(300);
  await ui.expectAllRows(6);
  expect([...(await titles.allTextContents())].sort()).toEqual(filtered);
  await expect(alert).toHaveCount(0);
});

test('a failed reload after an edit keeps the rows and the button usable', async ({ page }) => {
  const ui = await openSeededTable(page);
  const { panel, bodyRows, loadMore } = ui;
  const mutationError = panel.getByTestId('row-mutation-error');
  await page.route(
    (url) => url.pathname.endsWith('/rows') && !url.searchParams.has('offset'),
    (route) => route.fulfill({ status: 503, json: { error: { code: 'x', message: 'Down' } } }),
  );
  await bodyRows.first().getByTestId('edit-row-button').click();
  await panel.getByTestId('save-row-edit-button').click();
  await expect(mutationError).toContainText('Row saved, but the table could not be reloaded');
  await ui.expectFirstRows();
  await loadMore.click();
  await ui.expectAllRows(ROW_COUNT);
  await expect(mutationError).toBeVisible();
});
