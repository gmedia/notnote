import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { addRow, cellIn, gridOf, setCell } from './database-cells.ts';
import {
  choosePageOption,
  chooseWorkspace,
  openDatabases,
  openSearch,
  switchStubUser,
  workspaceOption,
} from './shell-helpers.ts';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';

const COLUMNS = [
  { name: 'Name', type: 'title' },
  { name: 'Notes', type: 'text' },
  { name: 'Score', type: 'number' },
  { name: 'Done', type: 'checkbox' },
  { name: 'Choice', type: 'select' },
];
const UPDATES = /\/pages\/[^/]+\/updates$/;
const workspacesToClean: string[] = [];

async function query(text: string, values: readonly unknown[]): Promise<void> {
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    await pool.query(text, [...values]);
  } finally {
    await pool.end();
  }
}

test.afterEach(async () => {
  const ids = workspacesToClean.splice(0);
  if (ids.length > 0) await query('DELETE FROM workspaces WHERE id = ANY($1::uuid[])', [ids]);
});

/** Three rows in the order One, Two, Three, opened by a member that does not own the workspace. */
async function openTable(page: Page) {
  const slug = `ws-row-page-${randomBytes(4).toString('hex')}`;
  const send = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${apiOrigin}${path}`, {
      method,
      headers: { authorization: `Bearer stub:${slug}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    expect(res.ok, `${method} ${path} -> ${res.status}: ${text}`).toBe(true);
    return (text === '' ? null : JSON.parse(text)) as T;
  };
  const { id: wsId } = await send<{ id: string }>('POST', '/v1/workspaces', { name: slug, slug });
  workspacesToClean.push(wsId);
  const bob = randomUUID();
  await query('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
    bob,
    bob,
    'Bob',
  ]);
  await query('INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)', [wsId, bob]);
  const database = await send<{ id: string; dataSourceId: string }>(
    'POST',
    `/v1/workspaces/${wsId}/databases`,
    { title: 'Tasks', properties: COLUMNS },
  );
  const rowsPath = `/v1/workspaces/${wsId}/data-sources/${database.dataSourceId}/rows`;
  const rows = new Map<string, { readonly id: string; readonly pageId: string }>();
  for (const [index, Name] of ['One', 'Two', 'Three'].entries()) {
    const values = { Name, Score: index + 1, Choice: index === 0 ? 'red' : 'blue' };
    rows.set(Name, await send('POST', rowsPath, { values }));
  }
  const rowOf = (name: string) => {
    const row = rows.get(name);
    if (row === undefined) throw new Error(`No row ${name}`);
    return row;
  };

  const signIn = async (): Promise<void> => {
    await switchStubUser(page, bob);
    await expect(workspaceOption(page, wsId)).toHaveCount(1);
    await chooseWorkspace(page, wsId);
  };
  await page.goto('/');
  await signIn();
  await openDatabases(page);
  const panel = page.locator('section[aria-label="Databases"]');
  const grid = gridOf(panel);
  const choose = async (): Promise<void> => {
    await panel.locator('#database-select').selectOption(database.dataSourceId);
    await panel.getByLabel('Sort property').selectOption('Score');
    await panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
    await expect(cellIn(grid, 'Score')).toHaveText(['1', '2', '3']);
  };
  await choose();
  const side = page.getByRole('complementary', { name: 'Open row', exact: true });
  const main = page.locator('section[aria-label="Page content"]');
  const inTable = (name: string): Locator => grid.locator(`tr[data-row-id="${rowOf(name).id}"]`);
  return {
    signIn,
    database,
    rowOf,
    panel,
    grid,
    side,
    main,
    inTable,
    choose,
    title: side.getByLabel('Page title', { exact: true }),
    text: side.locator('.ProseMirror'),
    status: side.getByTestId('content-status'),
    property: (column: string) => cellIn(side.getByRole('grid', { name: 'Properties' }), column),
    button: (name: string) => side.getByRole('button', { name, exact: true }),
    open: async (name: string): Promise<void> => {
      await cellIn(inTable(name), 'Name').hover();
      await inTable(name).locator('.nn-open-row').click();
      await expect(side.getByLabel('Page title', { exact: true })).toHaveValue(name);
      await expect(side.locator('.ProseMirror')).toBeVisible();
    },
    stored: async (name: string) =>
      (await send<{ values: Record<string, unknown> }>('GET', `${rowsPath}/${rowOf(name).id}`))
        .values,
    change: (name: string, values: Record<string, unknown>) =>
      send('PATCH', `${rowsPath}/${rowOf(name).id}`, { values }),
    remove: (name: string) => send('DELETE', `${rowsPath}/${rowOf(name).id}`),
    setLevel: (level: string) =>
      send('PUT', `/v1/workspaces/${wsId}/databases/${database.id}/grants/${bob}`, { level }),
  };
}

type Ui = Awaited<ReturnType<typeof openTable>>;

async function typeText(page: Page, area: Locator, text: string): Promise<void> {
  await area.click();
  await page.keyboard.type(text);
  await expect(area).toContainText(text);
}

async function openBySearch(page: Page, name: string): Promise<void> {
  await openSearch(page);
  await page.getByTestId('page-search-input').fill(name);
  await page.getByTestId('page-search-input').press('Enter');
  await page.getByTestId('page-search-results').getByRole('button', { name }).click();
}

const NEW_VALUES = { Name: 'First', Notes: 'a note', Score: 1, Done: true, Choice: 'green' };

test('edits title, columns and text beside the table, and finds all after a reload', async ({
  page,
}) => {
  const ui = await openTable(page);
  await ui.open('One');
  await ui.title.fill('First');
  await ui.title.press('Enter');
  await expect(ui.text).toBeFocused();
  await expect(cellIn(ui.inTable('One'), 'Name')).toHaveText('First');
  await page.keyboard.type('Text of the row');
  await setCell(ui.property('Notes'), 'a note');
  await expect(ui.property('Notes')).toBeFocused();
  await setCell(ui.property('Done'), true);
  await setCell(ui.property('Choice'), 'green');
  await expect(cellIn(ui.inTable('One'), 'Notes')).toHaveText('a note');
  await expect(cellIn(ui.inTable('One'), 'Choice')).toHaveText('green');
  await expect.poll(() => ui.stored('One')).toEqual(NEW_VALUES);
  await expect(ui.status).toHaveText('Saved');

  await setCell(cellIn(ui.inTable('One'), 'Notes'), 'from the table');
  await expect(ui.property('Notes')).toHaveText('from the table');
  await setCell(ui.property('Notes'), 'a note');

  await expect.poll(() => ui.stored('One')).toEqual(NEW_VALUES);
  await page.reload();
  await ui.signIn();
  await openDatabases(page);
  await ui.choose();
  await cellIn(ui.inTable('One'), 'Name').hover();
  await ui.inTable('One').locator('.nn-open-row').click();
  await expect(ui.title).toHaveValue('First');
  await expect(ui.property('Notes')).toHaveText('a note');
  await expect(ui.property('Done').getByRole('checkbox')).toHaveAttribute('aria-checked', 'true');
  await expect(ui.text).toContainText('Text of the row');
});

test('shows Open on hover and focus, and closing returns the focus to the row', async ({
  page,
}) => {
  const ui = await openTable(page);
  const button = ui.inTable('One').locator('.nn-open-row');
  const cell = cellIn(ui.inTable('One'), 'Name');
  await expect(button).toHaveCSS('opacity', '0');
  await expect(cell).toHaveAccessibleName('One');
  await expect(button).toHaveAccessibleName('Open One');
  await cell.hover();
  await expect(button).toHaveCSS('opacity', '1');
  await button.click();
  await expect(ui.side).toBeFocused();
  await ui.button('Close row').click();
  await expect(ui.side).toHaveCount(0);
  await expect(cell).toBeFocused();
  await expect(button).toHaveCSS('opacity', '1');
  await page.keyboard.press('Control+Enter');
  await expect(ui.side).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(ui.side).toHaveCount(0);
  await expect(cell).toBeFocused();
});

test('goes to the next and previous row without losing unsaved text', async ({ page }) => {
  await page.routeWebSocket(/\/collab/, (ws) => ws.close());
  const ui = await openTable(page);
  let isDown = true;
  await page.route(UPDATES, (route) =>
    isDown && route.request().method() === 'POST'
      ? route.fulfill({ status: 503, json: {} })
      : route.fallback(),
  );
  await ui.open('One');
  await expect(ui.button('Previous row')).toHaveAttribute('aria-disabled', 'true');
  await typeText(page, ui.text, 'unsaved text');
  await page.keyboard.press('ControlOrMeta+Shift+J');
  await expect(ui.title).toHaveValue('Two');
  await expect(ui.side).toBeFocused();
  await expect(ui.text).not.toContainText('unsaved text');
  await expect(page.getByTestId('pending-content-save-alert')).toBeVisible();
  await ui.button('Next row').click();
  await expect(ui.title).toHaveValue('Three');
  await expect(ui.button('Next row')).toHaveAttribute('aria-disabled', 'true');
  await expect(ui.button('Next row')).toBeFocused();
  await ui.button('Previous row').click();
  await page.keyboard.press('ControlOrMeta+Shift+K');
  await expect(ui.title).toHaveValue('One');
  await expect(ui.text).toContainText('unsaved text');
  await ui.button('Close row').click();
  isDown = false;
  await page.getByRole('button', { name: 'Retry content saves', exact: true }).click();
  await expect(page.getByTestId('pending-content-save-alert')).toHaveCount(0);
  await ui.open('One');
  await expect(ui.text).toContainText('unsaved text');
});

test('keeps a refused value open and reports a failed save in the panel', async ({ page }) => {
  const ui = await openTable(page);
  await ui.open('One');
  await ui.property('Score').click();
  const control = ui.property('Score').locator('input');
  await control.fill('12abc');
  await ui.button('Next row').click();
  await expect(ui.side.getByTestId('cell-error')).toHaveText('Row Score must be a finite number');
  await expect(control).toBeFocused();
  await expect(ui.title).toHaveValue('One');
  await control.press('Escape');

  await ui.title.fill('');
  await ui.title.press('Enter');
  await expect(ui.side.getByTestId('cell-error')).toContainText('must not be empty');
  await ui.title.press('Escape');
  await expect(ui.title).toHaveValue('One');
  await expect(ui.side).toBeVisible();

  await page.route('**/rows/*', (route) =>
    route.request().method() === 'PATCH'
      ? route.fulfill({ status: 503, json: { error: { code: 'x', message: 'Down' } } })
      : route.fallback(),
  );
  await setCell(ui.property('Notes'), 'typed text');
  await expect(ui.side.getByTestId('cell-save-error')).toContainText('You typed: typed text');
  await expect(ui.property('Notes')).toHaveText('');
  await expect(page.getByTestId('cell-save-error')).toHaveCount(1);
  await ui.button('Next row').click();
  await expect(ui.panel.getByTestId('cell-save-error')).toContainText('You typed: typed text');
});

test('a row that leaves the filter stays open and keeps its place', async ({ page }) => {
  const ui = await openTable(page);
  await ui.panel.getByLabel('Filter property').selectOption('Score');
  await ui.panel.getByLabel('Filter operator').selectOption('lt');
  await ui.panel.getByLabel('Filter value').fill('5');
  await ui.panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  await ui.open('Two');
  await setCell(ui.property('Score'), '9');
  await expect(cellIn(ui.grid, 'Name')).toHaveText(['One', 'Three']);
  await expect(ui.panel.getByTestId('hidden-rows-notice')).toContainText('"Two"');
  await expect(ui.property('Score')).toHaveText('9');
  await setCell(ui.property('Notes'), 'still here');
  await expect.poll(async () => (await ui.stored('Two'))['Notes']).toBe('still here');
  await expect(ui.property('Notes')).toHaveText('still here');
  await ui.button('Next row').click();
  await expect(ui.title).toHaveValue('Three');
  await ui.button('Previous row').click();
  await expect(ui.title).toHaveValue('One');
});

test('tells when the newest values of an open row could not be loaded', async ({ page }) => {
  const ui = await openTable(page);
  await ui.panel.getByLabel('Filter property').selectOption('Score');
  await ui.panel.getByLabel('Filter operator').selectOption('lt');
  await ui.panel.getByLabel('Filter value').fill('5');
  await ui.panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  await ui.open('Two');
  let isDown = true;
  await page.route(`**/rows/${ui.rowOf('Two').id}`, (route) =>
    isDown && route.request().method() === 'GET'
      ? route.fulfill({ status: 503, json: { error: { code: 'x', message: 'Down' } } })
      : route.fallback(),
  );
  await setCell(ui.property('Score'), '9');
  await expect(cellIn(ui.grid, 'Name')).toHaveText(['One', 'Three']);
  const alert = ui.side.getByTestId('row-load-error');
  await expect(alert).toContainText('could not be loaded: Down');
  await expect(ui.title).toHaveValue('Two');
  await expect(ui.property('Score')).toHaveText('9');

  await ui.change('Two', { Notes: 'by somebody else' });
  const retry = alert.getByRole('button', { name: 'Retry', exact: true });
  const refused = page.waitForResponse((res) => res.status() === 503);
  await retry.click();
  await refused;
  await expect(ui.title).toBeFocused();
  await expect(alert).toBeVisible();
  await expect(ui.property('Notes')).toHaveText('');
  isDown = false;
  await retry.click();
  await expect(ui.property('Notes')).toHaveText('by somebody else');
  await expect(alert).toHaveCount(0);
  await expect(ui.title).toBeFocused();
});

async function expectFullPage(page: Page, ui: Ui, name: string): Promise<void> {
  await expect(ui.main.getByLabel('Page title', { exact: true })).toHaveValue(name);
  await expect(ui.main.getByRole('grid', { name: 'Properties' })).toBeVisible();
  await expect(page.getByTestId('breadcrumb-database')).toHaveText('Tasks');
  await expect(page.getByTestId('breadcrumb-current')).toHaveText(name);
}

test('opens as a full page with the database as the way back', async ({ page }) => {
  const ui = await openTable(page);
  await ui.open('Two');
  await typeText(page, ui.text, 'started in the panel');
  await ui.button('Open as full page').click();
  await expectFullPage(page, ui, 'Two');
  await expect(ui.side).toHaveCount(0);
  await expect(ui.main.locator('.ProseMirror')).toContainText('started in the panel');
  await expect(page.getByRole('button', { name: 'Share', exact: true })).toBeVisible();

  await ui.main.getByLabel('Page title', { exact: true }).fill('Second');
  await setCell(cellIn(ui.main, 'Notes'), 'on the page');
  await expect(page.getByTestId('breadcrumb-current')).toHaveText('Second');
  await page.getByTestId('breadcrumb-database').click();
  await expect(cellIn(ui.grid, 'Name')).toHaveText(['One', 'Second', 'Three']);
  await expect(cellIn(ui.inTable('Two'), 'Notes')).toHaveText('on the page');
  await expect(ui.side).toHaveCount(0);

  await page.reload();
  await ui.signIn();
  await openBySearch(page, 'Second');
  await expectFullPage(page, ui, 'Second');
  await expect(cellIn(ui.main, 'Notes')).toHaveText('on the page');
  await expect(ui.main.locator('.ProseMirror')).toContainText('started in the panel');
  await page.getByTestId('breadcrumb-database').click();
  await expect(ui.panel.locator('#database-select')).toHaveValue(ui.database.dataSourceId);
});

test('exports a row from the panel and from its full page', async ({ page }) => {
  const ui = await openTable(page);
  await ui.open('Two');
  await typeText(page, ui.text, 'text of the row');
  const exported = async (start: () => Promise<void>): Promise<string> => {
    const started = page.waitForEvent('download');
    await start();
    return readFile(await (await started).path(), 'utf8');
  };
  const expected = '# Two\n\ntext of the row\n';
  expect(await exported(() => ui.button('Export as Markdown').click())).toBe(expected);
  await expect(ui.text).toBeFocused();
  await ui.button('Open as full page').click();
  await expectFullPage(page, ui, 'Two');
  await expect(ui.main.locator('.ProseMirror')).toContainText('text of the row');
  expect(await exported(() => choosePageOption(page, 'Export as Markdown'))).toBe(expected);
});

test('the full page of a row takes an icon but does not go to the trash', async ({ page }) => {
  const ui = await openTable(page);
  await ui.open('Two');
  await ui.button('Open as full page').click();
  await expectFullPage(page, ui, 'Two');
  await ui.main.getByRole('button', { name: 'Add icon', exact: true }).click();
  await page.locator('dialog[open] .nn-emoji-choice').first().click();
  await expect(ui.main.getByRole('button', { name: /^Change icon / })).toBeVisible();
  await expect(page.getByTestId('breadcrumb-current')).toHaveText(/^\S+Two$/);

  await choosePageOption(page, 'Move to trash');
  await expect(page.locator('[data-state="mutation-error"]')).toContainText(
    'Delete the row in its database instead.',
  );
  await expect(ui.main.getByLabel('Page title', { exact: true })).toHaveValue('Two');
  await expect(ui.main.getByRole('grid', { name: 'Properties' })).toBeVisible();
});

test('closes when the row is deleted meanwhile, here or by somebody else', async ({ page }) => {
  const ui = await openTable(page);
  await ui.open('One');
  await ui.inTable('One').getByTestId('delete-row-button').click();
  await ui.panel.getByRole('button', { name: 'Confirm delete row', exact: true }).click();
  await expect(ui.side).toHaveCount(0);
  await expect(cellIn(ui.grid, 'Name')).toHaveText(['Two', 'Three']);
  await expect(page.locator('[data-state="page-access-ended"]')).toHaveCount(0);

  await ui.open('Two');
  await ui.remove('Two');
  await expect(ui.side).toHaveCount(0);
  await expect(page.locator('[data-state="page-access-ended"]')).toBeVisible();
  await expect(cellIn(ui.grid, 'Name')).toHaveText(['Three']);
});

test('shows nothing of the row after access ended', async ({ page }) => {
  const ui = await openTable(page);
  await ui.change('One', { Notes: 'Secret note' });
  await ui.open('One');
  await setCell(ui.property('Notes'), 'Secret note 2');
  await typeText(page, ui.text, 'Secret text');
  await ui.setLevel('read');
  await expect(ui.side.getByTestId('content-read-only')).toBeVisible();
  await expect(ui.title).toHaveAttribute('readonly', '');
  await expect(ui.property('Notes')).toHaveAttribute('aria-disabled', 'true');

  await ui.setLevel('none');
  const revokedAt = Date.now();
  await expect(ui.side).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('Secret');
  expect(Date.now() - revokedAt).toBeLessThan(10_000);
  await expect(page.locator('[data-state="page-access-ended"]')).toBeVisible();
});

test('a late answer opens nothing after another choice', async ({ page }) => {
  const ui = await openTable(page);
  await addRow(ui.panel, 'Four');
  const gates: (() => void)[] = [];
  await page.route(/\/workspaces\/[^/]+\/pages$/, async (route) => {
    await new Promise<void>((resolve) => gates.push(resolve));
    await route.continue();
  });
  const four = ui.grid.locator('tbody tr').filter({ hasText: 'Four' });
  await cellIn(four, 'Name').hover();
  await four.locator('.nn-open-row').click();
  await ui.button('Open as full page').click();
  await expect.poll(() => gates.length).toBe(1);
  await ui.open('One');
  gates.shift()?.();
  await page.waitForTimeout(500);
  await expect(ui.title).toHaveValue('One');
  await expect(ui.panel).toBeVisible();
});

test('works on a narrow screen and in the dark, with the keyboard only', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  const ui = await openTable(page);
  await page.setViewportSize({ width: 380, height: 720 });
  await cellIn(ui.inTable('Two'), 'Name').focus();
  await page.keyboard.press('Control+Enter');
  await expect(ui.side).toBeFocused();
  await expect(ui.side).toHaveCSS('background-color', 'rgb(17, 17, 19)');
  expect(await ui.side.boundingBox()).toEqual({ x: 0, y: 0, width: 380, height: 720 });
  await expect(ui.panel).toBeHidden();
  const content = ui.side.locator('.nn-row-panel-content');
  expect(await content.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  for (const name of ['Close row', 'Open as full page', 'Previous row', 'Next row']) {
    await page.keyboard.press('Tab');
    await expect(ui.button(name)).toBeFocused();
  }
  await page.keyboard.press('Tab');
  await expect(ui.title).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(ui.property('Notes')).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.type('by keyboard');
  await page.keyboard.press('Tab');
  await expect(ui.property('Score')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(cellIn(ui.inTable('Two'), 'Name')).toBeFocused();
  await expect(cellIn(ui.inTable('Two'), 'Notes')).toHaveText('by keyboard');
});
