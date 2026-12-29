import { expect, test } from '@playwright/test';
import type { Download, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';

const ROW_COUNT = 205;
const BULK_LIMIT = 50;
const HEADER = `Name,'=Notes,Count,Done,Tags`;
const PROPERTIES = [
  { name: 'Name', type: 'title' },
  { name: '=Notes', type: 'text' },
  { name: 'Count', type: 'number' },
  { name: 'Done', type: 'checkbox' },
  { name: 'Tags', type: 'multi_select' },
];
const ITEMS = Array.from({ length: ROW_COUNT }, (_, i) => {
  const name = `Item ${String(i + 1).padStart(3, '0')}`;
  return { values: { Name: name, Count: -i, Done: i % 2 === 0 } as Record<string, unknown> };
});
const LINES = ITEMS.map(({ values }) => `${values['Name']},,${values['Count']},${values['Done']},`);
ITEMS[204]!.values['=Notes'] = '=1+1, "Café" 🎉';
ITEMS[204]!.values['Tags'] = ['red', 'blue'];
LINES[204] = `Item 205,"'=1+1, ""Café"" 🎉",-204,true,"red, blue"`;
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

async function seedWorkspace(): Promise<string> {
  const slug = `ws-export-${randomBytes(4).toString('hex')}`;
  const { id } = await seedPost<{ id: string }>('/v1/workspaces', { name: slug, slug });
  workspacesToClean.push(id);
  return id;
}

async function trackObjectUrls(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const log: string[] = [];
    Object.assign(window, { objectUrlLog: log });
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (source) => {
      const url = create(source);
      log.push(`create ${url}`);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      log.push(`revoke ${url}`);
      revoke(url);
    };
  });
}

function objectUrlLog(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { objectUrlLog: string[] }).objectUrlLog);
}

async function openSeededTable(page: Page) {
  const wsId = await seedWorkspace();
  const otherWorkspaceId = await seedWorkspace();
  const databasesPath = `/v1/workspaces/${wsId}/databases`;
  const { dataSourceId } = await seedPost<{ dataSourceId: string }>(databasesPath, {
    title: 'Plan: Q1/Q2',
    properties: PROPERTIES,
  });
  const other = await seedPost<{ dataSourceId: string }>(databasesPath, {
    title: 'Other',
    properties: [{ name: 'Name', type: 'title' }],
  });
  const dataSourcePath = `/v1/workspaces/${wsId}/data-sources/${dataSourceId}`;
  for (let start = 0; start < ROW_COUNT; start += BULK_LIMIT) {
    const items = ITEMS.slice(start, start + BULK_LIMIT);
    await seedPost(`${dataSourcePath}/bulk-rows`, { items });
  }

  const downloads: Download[] = [];
  page.on('download', (download) => downloads.push(download));
  await trackObjectUrls(page);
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
  const count = panel.getByTestId('db-rows-count');
  await expect(count).toHaveText('200');

  const exportButton = panel.getByRole('button', { name: 'Export CSV', exact: true });
  return {
    panel,
    select,
    switcher,
    count,
    downloads,
    exportButton,
    otherDataSourceId: other.dataSourceId,
    otherWorkspaceId,
    titles: panel.locator('td[data-column="Name"]'),
    progress: panel.getByTestId('export-progress'),
    cancel: panel.getByRole('button', { name: 'Cancel export', exact: true }),
    alert: panel.getByTestId('export-error'),
    apply: panel.getByRole('button', { name: 'Apply filter and sort', exact: true }),
    isRows: (url: URL) => url.pathname === `${dataSourcePath}/rows`,
    isSecondPage: (url: URL) =>
      url.pathname === `${dataSourcePath}/rows` && url.searchParams.get('offset') === '200',
    exportFile: async () => {
      const started = page.waitForEvent('download');
      await exportButton.click();
      const download = await started;
      const text = await readFile(await download.path(), 'utf8');
      return { name: download.suggestedFilename(), text };
    },
  };
}

type Ui = Awaited<ReturnType<typeof openSeededTable>>;

async function holdSecondPage(page: Page, ui: Ui): Promise<() => Promise<void>> {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  await page.route(ui.isSecondPage, async (route) => {
    const response = await route.fetch();
    await opened;
    await route.fulfill({ response });
  });
  return async () => {
    const late = page.waitForResponse((response) => ui.isSecondPage(new URL(response.url())));
    open();
    await (await late).finished();
  };
}

async function expectNoFile(page: Page, ui: Ui): Promise<void> {
  await page.waitForTimeout(300);
  expect(await objectUrlLog(page)).toEqual([]);
  expect(ui.downloads).toHaveLength(0);
}

test('exports all 205 rows, leaves the table alone and releases the object URL', async ({
  page,
}) => {
  const ui = await openSeededTable(page);
  const { panel, count, titles, exportButton, progress, cancel, alert } = ui;
  const titlesOnScreen = await titles.allTextContents();
  const { name, text } = await ui.exportFile();

  expect(name).toBe('Plan_ Q1_Q2.csv');
  expect(text.startsWith(`\uFEFF${HEADER}\r\n`)).toBe(true);
  expect(text.endsWith('\r\n')).toBe(true);
  const lines = text.slice(1).split('\r\n').slice(1, -1);
  expect(lines.slice(0, 200).map((line) => line.split(',')[0])).toEqual(titlesOnScreen);
  expect([...lines].sort()).toEqual(LINES);

  await expect(exportButton).toBeEnabled();
  await expect(progress).toHaveCount(0);
  await expect(cancel).toHaveCount(0);
  await expect(alert).toHaveCount(0);
  await expect(count).toHaveText('200');
  expect(await titles.allTextContents()).toEqual(titlesOnScreen);
  await expect(panel.getByRole('button', { name: 'Load more rows', exact: true })).toBeEnabled();
  await expect.poll(async () => (await objectUrlLog(page)).length).toBe(2);
  const [created, released] = await objectUrlLog(page);
  expect(created).toMatch(/^create blob:/);
  expect(released).toBe(created?.replace('create', 'revoke'));
});

test('exports with the applied filter and sort, also after a failed load', async ({ page }) => {
  const ui = await openSeededTable(page);
  const { panel, count, apply } = ui;
  await panel.getByLabel('Filter property').selectOption('Name');
  await panel.getByLabel('Filter operator').selectOption('contains');
  await panel.getByLabel('Filter value').fill('Item 20');
  await panel.getByLabel('Sort property').selectOption('Name');
  await panel.getByLabel('Sort order').selectOption('desc');
  await apply.click();
  await expect(count).toHaveText('6');

  await panel.getByLabel('Filter value').fill('not applied');
  await panel.getByLabel('Sort order').selectOption('asc');
  const filtered = `\uFEFF${[HEADER, ...LINES.slice(199).reverse()].join('\r\n')}\r\n`;
  expect((await ui.exportFile()).text).toBe(filtered);
  await expect(count).toHaveText('6');
  await expect(panel.getByLabel('Filter value')).toHaveValue('not applied');

  await page.route(
    (url) => ui.isRows(url) && !url.searchParams.has('offset'),
    (route) => route.fulfill({ status: 503, json: { error: { code: 'x', message: 'Down' } } }),
  );
  await panel.getByLabel('Filter value').fill('Item 001');
  await apply.click();
  await expect(panel.getByTestId('db-error')).toHaveText('Down');
  expect((await ui.exportFile()).text).toBe(`\uFEFF${HEADER}\r\n${LINES[0]}\r\n`);
});

test('a failed second page shows an alert and creates no file', async ({ page }) => {
  const ui = await openSeededTable(page);
  const { alert, count, exportButton, progress } = ui;
  await page.route(ui.isSecondPage, (route) =>
    route.fulfill({
      status: 503,
      json: { error: { code: 'unavailable', message: 'Rows unavailable' } },
    }),
  );
  await exportButton.click();
  await expect(alert).toHaveAttribute('role', 'alert');
  await expect(alert).toHaveText('Export failed: Rows unavailable');
  await expect(exportButton).toBeEnabled();
  await expect(progress).toHaveCount(0);
  await expect(count).toHaveText('200');
  await expectNoFile(page, ui);

  await page.unroute(ui.isSecondPage);
  expect((await ui.exportFile()).text.split('\r\n')).toHaveLength(ROW_COUNT + 2);
  await expect(alert).toHaveCount(0);
});

test('shows the progress, also on the board, and creates no file after a cancel', async ({
  page,
}) => {
  const ui = await openSeededTable(page);
  const { panel, alert, cancel, exportButton, progress } = ui;
  const release = await holdSecondPage(page, ui);
  await exportButton.click();
  await expect(progress).toHaveText('Exporting: 200 rows loaded');
  await expect(exportButton).toBeDisabled();
  await panel.getByRole('button', { name: 'Board view', exact: true }).click();
  await expect(exportButton).toHaveCount(0);
  await expect(progress).toBeVisible();

  await cancel.click();
  await expect(progress).toHaveCount(0);
  await expect(cancel).toHaveCount(0);
  await panel.getByRole('button', { name: 'Table view', exact: true }).click();
  await expect(exportButton).toBeEnabled();
  await release();
  await expectNoFile(page, ui);
  await expect(alert).toHaveCount(0);
});

const SWITCHES: ReadonlyArray<[string, (page: Page, ui: Ui) => Promise<void>]> = [
  [
    'database',
    async (_page, ui) => {
      await ui.select.selectOption(ui.otherDataSourceId);
      await expect(ui.count).toHaveText('0');
      await expect(ui.exportButton).toBeEnabled();
    },
  ],
  [
    'workspace',
    async (_page, ui) => {
      await ui.switcher.selectOption(ui.otherWorkspaceId);
      await expect(ui.switcher).toHaveValue(ui.otherWorkspaceId);
    },
  ],
  [
    'user',
    async (page) => {
      await page.getByLabel('Stub user subject').fill('bob');
      await page.getByRole('button', { name: 'Switch user', exact: true }).click();
    },
  ],
];

for (const [target, switchTarget] of SWITCHES) {
  test(`creates no file when the ${target} changes during the export`, async ({ page }) => {
    const ui = await openSeededTable(page);
    const release = await holdSecondPage(page, ui);
    await ui.exportButton.click();
    await expect(ui.progress).toHaveText('Exporting: 200 rows loaded');
    await switchTarget(page, ui);
    await expect(ui.progress).toHaveCount(0);
    await release();
    await expectNoFile(page, ui);
    await expect(ui.alert).toHaveCount(0);
  });
}
