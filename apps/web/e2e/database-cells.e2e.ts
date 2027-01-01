import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { columnMenuButton } from './column-menu.ts';
import { cellIn, gridOf, leaveRow, openCell, setCell } from './database-cells.ts';
import type { CellInput } from './database-cells.ts';
import {
  chooseWorkspace,
  createPageInShell,
  expectOtherWorkspace,
  openDatabases,
  openWorkspaceForm,
  selectedWorkspaceId,
  switchStubUser,
  workspaceOption,
} from './shell-helpers.ts';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';

const COLUMNS = [
  { name: 'Name', type: 'title' },
  { name: 'Notes', type: 'text' },
  { name: 'Score', type: 'number' },
  { name: 'Due', type: 'date' },
  { name: 'Done', type: 'checkbox' },
  { name: 'Choice', type: 'select' },
  { name: 'State', type: 'status' },
  { name: 'Tags', type: 'multi_select' },
  { name: 'Link', type: 'url' },
  { name: 'Mail', type: 'email' },
  { name: 'Phone', type: 'phone' },
];
const ROW_ONE = { Name: 'One', Score: 1, Choice: 'red', State: 'open', Tags: ['a', 'b'] };
const NEW_VALUES = {
  Name: 'Changed',
  Notes: 'a note',
  Score: 12.5,
  Due: '2026-03-04',
  Done: true,
  Choice: 'blue',
  State: 'closed',
  Tags: ['a', 'b', 'c'],
  Link: 'https://example.com/a',
  Mail: 'a@example.com',
  Phone: '+62 812 3456',
};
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

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${apiOrigin}${path}`, {
    method,
    headers: { authorization: 'Bearer stub:alice', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  expect(res.ok, `${method} ${path} -> ${res.status}: ${text}`).toBe(true);
  return JSON.parse(text) as T;
}

async function openTable(page: Page) {
  const slug = `ws-cells-${randomBytes(4).toString('hex')}`;
  const { id: wsId } = await send<{ id: string }>('POST', '/v1/workspaces', { name: slug, slug });
  workspacesToClean.push(wsId);
  const seed = async (title: string, rows: readonly unknown[]): Promise<string> => {
    const { dataSourceId } = await send<{ dataSourceId: string }>(
      'POST',
      `/v1/workspaces/${wsId}/databases`,
      { title, properties: COLUMNS },
    );
    for (const values of rows) {
      await send('POST', `/v1/workspaces/${wsId}/data-sources/${dataSourceId}/rows`, { values });
    }
    return dataSourceId;
  };
  const dsId = await seed('Cells', [ROW_ONE, { Name: 'Two', Score: 2, Choice: 'blue' }]);
  const otherDsId = await seed('Other', [{ Name: 'Elsewhere', Score: 1 }]);
  const path = `/v1/workspaces/${wsId}/data-sources/${dsId}/rows`;
  const stored = async (): Promise<Record<string, unknown>[]> =>
    (await send<{ rows: { values: Record<string, unknown> }[] }>('GET', path)).rows.map(
      ({ values }) => values,
    );
  const panel = page.locator('section[aria-label="Databases"]');
  const grid = gridOf(panel);
  const database = panel.locator('#database-select');
  await page.goto('/');
  await switchStubUser(page, 'alice');
  await expect(workspaceOption(page, wsId)).toHaveCount(1);
  await chooseWorkspace(page, wsId);
  await openDatabases(page);
  await expect(database.locator(`option[value="${dsId}"]`)).toHaveCount(1);
  await database.selectOption(dsId);
  await expect(grid.locator('tbody tr')).toHaveCount(2);
  const rowId = async (name: string): Promise<string> =>
    (await grid.locator('tbody tr').filter({ hasText: name }).getAttribute('data-row-id')) ?? '';
  const one = grid.locator(`tr[data-row-id="${await rowId('One')}"]`);
  const two = grid.locator(`tr[data-row-id="${await rowId('Two')}"]`);
  return {
    path,
    wsId,
    dsId,
    otherDsId,
    stored,
    panel,
    grid,
    database,
    one,
    two,
    error: panel.getByTestId('cell-error'),
    failure: panel.getByTestId('cell-save-error'),
    button: (name: string) => panel.getByRole('button', { name, exact: true }),
    expectStored: (values: Record<string, unknown>) =>
      expect
        .poll(async () => (await stored()).find(({ Name }) => Name === values['Name']))
        .toEqual(values),
  };
}

/** Fails or holds the changes of rows, one after the other. */
async function holdChanges(page: Page) {
  const gates: ((fail: boolean) => void)[] = [];
  const bodies: unknown[] = [];
  await page.route('**/rows/*', async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    bodies.push(route.request().postDataJSON());
    const fail = await new Promise<boolean>((resolve) => gates.push(resolve));
    if (!fail) return route.continue();
    return route.fulfill({ status: 503, json: { error: { code: 'x', message: 'Down' } } });
  });
  return { gates, bodies };
}

async function expectTabStops(grid: Locator, count: number): Promise<void> {
  const stops = grid.locator('[tabindex="0"], input:not([tabindex]), button:not([tabindex])');
  await expect(stops).toHaveCount(count);
}

test('edits every type of cell with the mouse', async ({ page }) => {
  const ui = await openTable(page);
  const values: [string, CellInput][] = [
    ['Name', 'Changed'],
    ['Notes', 'a note'],
    ['Score', '12.5'],
    ['Due', '2026-03-04'],
    ['Done', true],
    ['Link', 'https://example.com/a'],
    ['Mail', 'a@example.com'],
    ['Phone', '+62 812 3456'],
  ];
  for (const [column, value] of values) await setCell(cellIn(ui.one, column), value);

  const choice = await openCell(cellIn(ui.one, 'Choice'));
  await expect(ui.grid.getByRole('option')).toHaveText(['blue', 'red', 'No value']);
  await ui.grid.getByRole('option', { name: 'blue', exact: true }).click();
  await expect(choice).toHaveCount(0);
  await expect(cellIn(ui.one, 'Choice')).toHaveText('blue');

  await (await openCell(cellIn(ui.one, 'State'))).fill('closed');
  await ui.grid.getByRole('option', { name: 'Add "closed"', exact: true }).click();
  await expect(cellIn(ui.one, 'State')).toHaveText('closed');

  await (await openCell(cellIn(ui.one, 'Tags'))).fill('c');
  await ui.grid.getByRole('option', { name: 'Add "c"', exact: true }).click();
  await expect(ui.panel.getByTestId('chosen-options').locator('span')).toHaveText(['a', 'b', 'c']);
  await ui.database.focus();
  await expect(cellIn(ui.one, 'Tags')).toHaveText('a, b, c');
  await leaveRow(ui.panel);
  await ui.expectStored(NEW_VALUES);
  await expect(ui.panel.getByRole('alert')).toHaveCount(0);

  await cellIn(ui.one, 'Choice').click();
  await ui.grid.getByRole('option', { name: 'No value', exact: true }).click();
  await setCell(cellIn(ui.one, 'Due'), '');
  await setCell(cellIn(ui.one, 'Done'), false);
  await leaveRow(ui.panel);
  const { Choice: _choice, Due: _due, ...rest } = NEW_VALUES;
  await ui.expectStored({ ...rest, Done: false });
});

test('edits every type of cell with the keyboard only', async ({ page }) => {
  const ui = await openTable(page);
  const { keyboard } = page;
  const cell = (column: string) => cellIn(ui.one, column);
  await expectTabStops(ui.grid, 1);
  await ui.one.locator('th input').focus();
  await keyboard.press('ArrowRight');
  await expect(cell('Name')).toBeFocused();
  await expectTabStops(ui.grid, 1);

  const typeAndTab = async (text: string): Promise<void> => {
    await keyboard.press('Enter');
    await keyboard.press('ControlOrMeta+A');
    await keyboard.type(text);
    await keyboard.press('Tab');
  };
  await typeAndTab('Changed');
  await expect(cell('Notes')).toBeFocused();
  await typeAndTab('a note');
  await typeAndTab('12.5');
  await expect(cell('Due')).toBeFocused();
  await keyboard.press('Enter');
  await keyboard.type('03042026');
  await keyboard.press('Tab');
  await expect(cell('Done')).toBeFocused();
  await keyboard.press('Space');
  await expect(cell('Done').getByRole('checkbox')).toHaveAttribute('aria-checked', 'true');
  await keyboard.press('ArrowRight');

  await keyboard.press('Enter');
  await keyboard.press('ArrowDown');
  await keyboard.press('Enter');
  await expect(cell('Choice')).toHaveText('blue');
  await expect(cell('Choice')).toBeFocused();
  await keyboard.press('ArrowRight');
  await keyboard.press('Enter');
  await keyboard.type('closed');
  await keyboard.press('Tab');
  await expect(cell('Tags')).toBeFocused();
  await keyboard.press('Enter');
  await keyboard.type('c');
  await keyboard.press('Enter');
  await keyboard.press('Enter');
  await expect(cell('Tags')).toBeFocused();
  await expect(cell('Tags')).toHaveText('a, b, c');
  await keyboard.press('ArrowRight');
  await typeAndTab('https://example.com/a');
  await typeAndTab('a@example.com');
  await keyboard.press('Enter');
  await keyboard.type('+62 812 3456');
  await keyboard.press('Shift+Tab');
  await expect(cell('Mail')).toBeFocused();

  await keyboard.press('Enter');
  await keyboard.type('never saved');
  await keyboard.press('Escape');
  await expect(cell('Mail')).toBeFocused();
  await expect(cell('Mail')).toHaveText('a@example.com');
  await keyboard.press('Home');
  await expect(ui.one.locator('th input')).toBeFocused();
  await keyboard.press('End');
  await expect(ui.one.getByTestId('delete-row-button')).toBeFocused();
  await keyboard.press('Control+Home');
  await expect(ui.grid.getByRole('checkbox', { name: 'Select all loaded rows' })).toBeFocused();
  await keyboard.press('ArrowRight');
  await expect(columnMenuButton(page, 'Name')).toBeFocused();
  await keyboard.press('Control+End');
  await expectTabStops(ui.grid, 1);
  await keyboard.press('Tab');
  await expect(ui.button('New')).toBeFocused();
  await leaveRow(ui.panel);
  await ui.expectStored(NEW_VALUES);
  await expect(ui.panel.getByRole('alert')).toHaveCount(0);
});

test('a failed save shows the old value and keeps the typed text', async ({ page }) => {
  const ui = await openTable(page);
  const { gates, bodies } = await holdChanges(page);
  await setCell(cellIn(ui.one, 'Score'), '5');
  await expect(cellIn(ui.one, 'Score')).toHaveText('5');
  await expect.poll(() => gates.length).toBe(1);
  gates.shift()?.(true);
  await expect(ui.failure).toHaveAttribute('role', 'alert');
  await expect(ui.failure).toContainText('"Score" of the row "One" was not saved: Down');
  await expect(ui.failure).toContainText('You typed: 5');
  await expect(cellIn(ui.one, 'Score')).toHaveText('1');

  await ui.button('Edit again').click();
  await expect(ui.failure).toHaveCount(0);
  const control = ui.panel.getByLabel('Edit Score', { exact: true });
  await expect(control).toBeFocused();
  await expect(control).toHaveValue('5');
  await control.press('Enter');
  await setCell(cellIn(ui.one, 'Score'), '6');
  await expect.poll(() => gates.length).toBe(1);
  expect(bodies).toEqual([{ values: { Score: 5 } }, { values: { Score: 5 } }]);
  gates.shift()?.(false);
  await expect.poll(() => gates.length).toBe(1);
  await expect(cellIn(ui.one, 'Score')).toHaveText('6');
  gates.shift()?.(false);
  await leaveRow(ui.panel);
  expect(bodies.at(-1)).toEqual({ values: { Score: 6 } });
  await ui.expectStored({ ...ROW_ONE, Score: 6 });
});

test('an invalid number is not sent and stays in its open cell', async ({ page }) => {
  const ui = await openTable(page);
  const sent: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'PATCH') sent.push(request.url());
  });
  const control = await openCell(cellIn(ui.one, 'Score'));
  await control.fill('12abc');
  await control.press('Tab');
  await expect(ui.error).toHaveText('Row Score must be a finite number');
  await expect(control).toBeFocused();
  await expect(control).toHaveAttribute('aria-invalid', 'true');

  await cellIn(ui.two, 'Notes').click();
  await expect(control).toBeFocused();
  await expect(control).toHaveValue('12abc');
  expect(sent).toEqual([]);

  await ui.database.selectOption(ui.otherDsId);
  await expect(ui.failure).toContainText('You typed: 12abc');
  await expect(ui.button('Edit again')).toHaveCount(0);
  await ui.button('Dismiss').click();
  await expect(ui.failure).toHaveCount(0);
  expect(sent).toEqual([]);
});

test('New adds an empty row at the end and opens its title', async ({ page }) => {
  const ui = await openTable(page);
  const names = await cellIn(ui.grid, 'Name').allTextContents();
  await ui.button('New').click();
  await expect(ui.grid.locator('tbody tr')).toHaveCount(3);
  const title = ui.grid.locator('tbody tr').last().getByLabel('Edit Name', { exact: true });
  await expect(title).toBeFocused();
  await expect(title).toHaveValue('');
  await page.keyboard.type('Three');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await page.keyboard.type('typed at once');
  await page.keyboard.press('Enter');
  await leaveRow(ui.panel);
  await ui.expectStored({ Name: 'Three', Notes: 'typed at once', Done: false });
  await expect(cellIn(ui.grid, 'Name')).toHaveText([...names, 'Three']);
  await expect(
    ui.panel.locator('form[aria-label="Add row"], form[aria-label="Edit row"]'),
  ).toHaveCount(0);
});

test('a row that no longer matches the filter stays until its edit is finished', async ({
  page,
}) => {
  const ui = await openTable(page);
  await ui.panel.getByLabel('Filter property').selectOption('Score');
  await ui.panel.getByLabel('Filter operator').selectOption('lt');
  await ui.panel.getByLabel('Filter value').fill('5');
  await ui.panel.getByLabel('Sort property').selectOption('Score');
  await ui.button('Apply filter and sort').click();
  await expect(cellIn(ui.grid, 'Name')).toHaveText(['One', 'Two']);

  await setCell(cellIn(ui.one, 'Score'), '9');
  await ui.expectStored({ ...ROW_ONE, Score: 9 });
  await setCell(cellIn(ui.one, 'Notes'), 'still here');
  await page.waitForTimeout(600);
  await expect(cellIn(ui.grid, 'Name')).toHaveText(['One', 'Two']);

  await cellIn(ui.two, 'Notes').click();
  await page.waitForTimeout(600);
  await expect(cellIn(ui.grid, 'Name')).toHaveText(['One', 'Two']);
  await page.keyboard.press('Escape');
  await leaveRow(ui.panel);
  await expect(cellIn(ui.grid, 'Name')).toHaveText(['Two']);
  await expect(ui.panel.getByTestId('hidden-rows-notice')).toContainText('"One"');
  await ui.expectStored({ ...ROW_ONE, Score: 9, Notes: 'still here' });
});

test('a cell that was only opened does not replace the change of somebody else', async ({
  page,
}) => {
  const ui = await openTable(page);
  const rowId = await ui.one.getAttribute('data-row-id');
  const sent: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'PATCH') sent.push(request.url());
  });
  const loads: (() => void)[] = [];
  await page.route(
    (url) => url.pathname === ui.path,
    async (route) => {
      await new Promise<void>((resolve) => loads.push(resolve));
      await route.continue();
    },
  );
  await ui.button('Apply filter and sort').click();
  await expect.poll(() => loads.length).toBe(1);
  const control = await openCell(cellIn(ui.one, 'Notes'));
  await send('PATCH', `${ui.path}/${rowId}`, { values: { Notes: 'from Bob', Score: 7 } });
  loads.shift()?.();
  await expect(cellIn(ui.one, 'Score')).toHaveText('7');
  await expect(control).toBeFocused();
  await control.press('Tab');
  await expect(cellIn(ui.one, 'Notes')).toHaveText('from Bob');
  await ui.expectStored({ ...ROW_ONE, Notes: 'from Bob', Score: 7 });
  expect(sent).toEqual([]);
});

test('a change of several rows waits for a cell that is still being saved', async ({ page }) => {
  const ui = await openTable(page);
  const { gates } = await holdChanges(page);
  const bulk: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/bulk-rows/')) bulk.push(request.url());
  });
  await ui.one.locator('th input').check();
  await ui.button('Set value for selected rows').click();
  await ui.panel.getByLabel('Column to set', { exact: true }).selectOption('Notes');
  await ui.panel.getByLabel('Value to set', { exact: true }).fill('from the bar');
  await setCell(cellIn(ui.one, 'Notes'), 'from the cell');
  await expect.poll(() => gates.length).toBe(1);
  await ui.button('Set value for 1 row').click();
  await expect(ui.panel.getByTestId('bulk-status')).toHaveText('Changing rows: 0 of 1');
  await page.waitForTimeout(300);
  expect(bulk).toEqual([]);
  gates.shift()?.(false);
  await expect.poll(() => bulk.length).toBe(1);
  await expect(cellIn(ui.one, 'Notes')).toHaveText('from the bar');
  await ui.expectStored({ ...ROW_ONE, Notes: 'from the bar' });
});

test('leaving a list saves the typed text and not a similar option', async ({ page }) => {
  const ui = await openTable(page);
  await (await openCell(cellIn(ui.one, 'Choice'))).fill('e');
  await expect(ui.grid.getByRole('option').first()).toHaveText('blue');
  await ui.database.focus();
  await expect(cellIn(ui.one, 'Choice')).toHaveText('e');
  await ui.expectStored({ ...ROW_ONE, Choice: 'e' });
});

test('a deleted row is not reported as hidden', async ({ page }) => {
  const ui = await openTable(page);
  const control = await openCell(cellIn(ui.one, 'Notes'));
  await control.press('Escape');
  await ui.one.getByTestId('delete-row-button').click();
  await ui.button('Confirm delete row').click();
  await expect(ui.one).toHaveCount(0);
  await expect(ui.two.getByTestId('delete-row-button')).toBeFocused();
  await setCell(cellIn(ui.two, 'Notes'), 'changed');
  await leaveRow(ui.panel);
  await expect(cellIn(ui.two, 'Notes')).toHaveText('changed');
  await expect(ui.panel.getByTestId('hidden-rows-notice')).toHaveText('');
});

test('opens links only with their icon', async ({ page }) => {
  const ui = await openTable(page);
  await setCell(cellIn(ui.one, 'Link'), 'https://example.com/a');
  await setCell(cellIn(ui.one, 'Mail'), 'a@example.com');
  await setCell(cellIn(ui.one, 'Phone'), '+62 812 3456');
  const href = (column: string) => cellIn(ui.one, column).getByRole('link');
  await expect(href('Link')).toHaveAttribute('href', 'https://example.com/a');
  await expect(href('Mail')).toHaveAttribute('href', 'mailto:a@example.com');
  await expect(href('Phone')).toHaveAttribute('href', 'tel:+628123456');
  await page
    .context()
    .route('https://example.com/**', (route) => route.fulfill({ body: 'opened' }));

  for (const open of [
    () => href('Link').click(),
    async () => {
      await cellIn(ui.one, 'Link').focus();
      await page.keyboard.press('Control+Enter');
    },
  ]) {
    const popup = page.waitForEvent('popup');
    await open();
    await (await popup).close();
    await expect(ui.panel.getByLabel('Edit Link', { exact: true })).toHaveCount(0);
  }
  const control = await openCell(cellIn(ui.one, 'Link'));
  await control.fill('javascript:alert(1)');
  await control.press('Enter');
  await expect(ui.error).toContainText('starts with http:// or https://');
  await control.press('Escape');
});

test('a late failure does not change another database but is reported', async ({ page }) => {
  const ui = await openTable(page);
  const { gates } = await holdChanges(page);
  await setCell(cellIn(ui.one, 'Score'), '5');
  await expect.poll(() => gates.length).toBe(1);
  await ui.database.selectOption(ui.otherDsId);
  await expect(cellIn(ui.grid, 'Name')).toHaveText(['Elsewhere']);
  const loads: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'GET' && request.url().includes('/rows')) loads.push(request.url());
  });
  gates.shift()?.(true);
  await expect(ui.failure).toContainText('"Score" of the row "One" was not saved: Down');
  await expect(cellIn(ui.grid, 'Score')).toHaveText(['1']);
  await page.waitForTimeout(600);
  expect(loads).toEqual([]);
});

test('text in an open cell is not lost silently when the workspace is closed', async ({ page }) => {
  const ui = await openTable(page);
  await (await openCell(cellIn(ui.one, 'Score'))).fill('12abc');
  const slug = `ws-cells-${randomBytes(4).toString('hex')}`;
  await openWorkspaceForm(page);
  await page.getByLabel('New workspace name').fill(slug);
  await page.getByLabel('New workspace slug').fill(slug);
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await expectOtherWorkspace(page, ui.wsId);
  workspacesToClean.push(await selectedWorkspaceId(page));
  const alert = page.getByTestId('lost-database-change-alert');
  await expect(alert).toContainText('may not have been saved');
  await expect(alert).not.toContainText('12abc');
});

test('an invalid value stays in its open cell while a page is shown', async ({ page }) => {
  const ui = await openTable(page);
  await (await openCell(cellIn(ui.one, 'Score'))).fill('12abc');
  await createPageInShell(page, 'Between');
  await expect(ui.panel).toBeHidden();
  await page.locator(`[data-data-source-id="${ui.dsId}"]`).click();
  const control = ui.panel.getByLabel('Edit Score', { exact: true });
  await expect(control).toHaveValue('12abc');
  await expect(ui.error).toHaveText('Row Score must be a finite number');
  await control.fill('12');
  await control.press('Enter');
  await leaveRow(ui.panel);
  await ui.expectStored({ ...ROW_ONE, Score: 12 });
});

test('works on a narrow screen and in the dark', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  const ui = await openTable(page);
  await page.setViewportSize({ width: 380, height: 720 });
  await openCell(cellIn(ui.one, 'Tags'));
  const area = await ui.panel.locator('.nn-grid-scroll').boundingBox();
  expect(area?.width).toBeGreaterThan(300);
  const list = await ui.panel.locator('.nn-cell-menu').boundingBox();
  expect(list?.x).toBeGreaterThanOrEqual(0);
  expect((list?.x ?? 0) + (list?.width ?? 0)).toBeLessThanOrEqual(380);
  await expect(ui.panel.locator('.nn-cell-menu')).toHaveCSS('background-color', 'rgb(17, 17, 19)');
  await ui.grid.getByRole('option', { name: 'b', exact: true }).click();
  await page.keyboard.press('Tab');
  await expect(cellIn(ui.one, 'Tags')).toHaveText('a');
});
