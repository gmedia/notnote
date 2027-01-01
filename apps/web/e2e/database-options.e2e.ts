import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import {
  columnMenuButton,
  deleteColumn,
  expectColumnMoveAvailability,
  moveColumn,
  openColumnMenu,
  openSettingsDialog,
  renameColumn,
  saveColumnSettings,
} from './column-menu.ts';
import { cellIn, gridOf, leaveRow, openCell } from './database-cells.ts';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';
import {
  chooseWorkspace,
  openDatabases,
  switchStubUser,
  workspaceOption,
} from './shell-helpers.ts';
import * as vt from './view-tabs.ts';

type SeedProperty = {
  readonly name: string;
  readonly type: string;
  readonly config?: Record<string, unknown>;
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

async function send<T>(method: string, path: string, status: number, body?: unknown): Promise<T> {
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
  return (text === '' ? null : JSON.parse(text)) as T;
}

async function seedWorkspace(prefix: string): Promise<string> {
  const slug = `${prefix}-${randomBytes(4).toString('hex')}`;
  const { id } = await send<{ id: string }>('POST', '/v1/workspaces', 201, {
    name: slug,
    slug,
  });
  workspacesToClean.push(id);
  return id;
}

async function seedDatabase(
  wsId: string,
  title: string,
  properties: readonly SeedProperty[],
  rows: readonly Record<string, unknown>[],
): Promise<string> {
  const { dataSourceId } = await send<{ dataSourceId: string }>(
    'POST',
    `/v1/workspaces/${wsId}/databases`,
    201,
    { title, properties },
  );
  for (const values of rows) {
    await send('POST', `/v1/workspaces/${wsId}/data-sources/${dataSourceId}/rows`, 201, {
      values,
    });
  }
  return dataSourceId;
}

async function seedView(wsId: string, dsId: string, name: string, config: unknown): Promise<void> {
  await send('POST', `/v1/workspaces/${wsId}/data-sources/${dsId}/views`, 201, { name, config });
}

async function openDatabase(
  page: Page,
  wsId: string,
  dsId: string,
  rowCount: number,
): Promise<Locator> {
  await page.goto('/');
  await switchStubUser(page, 'alice');
  await expect(workspaceOption(page, wsId)).toHaveCount(1);
  await chooseWorkspace(page, wsId);
  await openDatabases(page);
  const panel = page.locator('section[aria-label="Databases"]');
  const select = panel.locator('#database-select');
  await expect(select.locator(`option[value="${dsId}"]`)).toHaveCount(1);
  await select.selectOption(dsId);
  await expect(panel.getByTestId('db-rows-count')).toHaveText(String(rowCount));
  return panel;
}

function escapePattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rowOf(panel: Locator, title: string): Locator {
  return gridOf(panel)
    .locator('tbody tr')
    .filter({
      has: panel.page().locator('td[data-column="Name"]', {
        hasText: new RegExp(`^${escapePattern(title)}$`),
      }),
    });
}

function boardCardOf(panel: Locator, title: string): Locator {
  return panel.locator('[data-testid="board-card"]').filter({
    has: panel.page().locator('[data-testid="board-card-title"]', {
      hasText: new RegExp(`^${escapePattern(title)}$`),
    }),
  });
}

function listItemOf(panel: Locator, title: string): Locator {
  return panel.locator('[data-testid="view-list-item"]').filter({
    has: panel.page().locator('.nn-view-list-title', {
      hasText: new RegExp(`^${escapePattern(title)}$`),
    }),
  });
}

function cellOf(panel: Locator, title: string, column: string): Locator {
  return cellIn(rowOf(panel, title), column);
}

async function expectLabels(
  cell: Locator,
  expected: readonly (readonly [string, string])[],
): Promise<void> {
  const labels = cell.locator('.nn-option-label');
  await expect(labels).toHaveText(expected.map(([name]) => name));
  const colors = await labels.evaluateAll((all) =>
    all.map((element) => element.getAttribute('data-color')),
  );
  expect(colors).toEqual(expected.map(([, color]) => color));
}

async function expectContrast(locator: Locator): Promise<void> {
  const ratio = await locator.evaluate((element) => {
    const parse = (value: string): [number, number, number] => {
      const open = value.indexOf('(');
      const close = value.lastIndexOf(')');
      const parts = value.slice(open + 1, close).split(',');
      const linear = (part: string | undefined): number => {
        const channel = Number((part ?? '0').trim()) / 255;
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      };
      return [linear(parts[0]), linear(parts[1]), linear(parts[2])];
    };
    const luminance = ([r, g, b]: [number, number, number]): number =>
      0.2126 * r + 0.7152 * g + 0.0722 * b;
    const style = getComputedStyle(element);
    const foreground = luminance(parse(style.color));
    const background = luminance(parse(style.backgroundColor));
    const light = Math.max(foreground, background);
    const dark = Math.min(foreground, background);
    return (light + 0.05) / (dark + 0.05);
  });
  expect(ratio).toBeGreaterThanOrEqual(4.5);
}

async function optionDraft(dialog: Locator): Promise<{
  readonly names: string[];
  readonly colors: string[];
}> {
  const rows = dialog.getByTestId('column-option-row');
  const names = await rows
    .locator('input[type="text"]')
    .evaluateAll((all) => all.map((element) => (element as HTMLInputElement).value));
  const colors = await rows
    .locator('select')
    .evaluateAll((all) => all.map((element) => (element as HTMLSelectElement).value));
  return { names, colors };
}

const OPTION_PROPERTIES: readonly SeedProperty[] = [
  { name: 'Name', type: 'title' },
  {
    name: 'Stage',
    type: 'select',
    config: {
      options: [
        { name: 'Todo', color: 'gray' },
        { name: 'Doing', color: 'blue' },
        { name: 'Done', color: 'green' },
      ],
    },
  },
  {
    name: 'State',
    type: 'status',
    config: {
      options: [
        { name: 'Open', color: 'orange' },
        { name: 'Closed', color: 'purple' },
      ],
    },
  },
  {
    name: 'Tags',
    type: 'multi_select',
    config: {
      options: [
        { name: 'a', color: 'pink' },
        { name: 'b', color: 'yellow' },
      ],
    },
  },
  { name: 'Score', type: 'number', config: { format: 'plain' } },
];

test('shows colored labels in table, board, list and open row, readable in light and dark', async ({
  page,
}) => {
  const wsId = await seedWorkspace('ws-options-labels');
  const dsId = await seedDatabase(wsId, 'Labels', OPTION_PROPERTIES, [
    { Name: 'One', Stage: 'Todo', State: 'Open', Tags: ['a', 'b'], Score: 1234.5 },
    { Name: 'Two', Stage: 'Done', State: 'Closed', Tags: ['b'], Score: 0.5 },
  ]);
  await seedView(wsId, dsId, 'Board', {
    filters: [],
    sorts: [],
    layout: { type: 'board', groupBy: 'Stage' },
  });
  await seedView(wsId, dsId, 'List', {
    filters: [],
    sorts: [],
    layout: { type: 'list' },
  });
  const panel = await openDatabase(page, wsId, dsId, 2);

  const stage = cellOf(panel, 'One', 'Stage');
  const state = cellOf(panel, 'One', 'State');
  const tags = cellOf(panel, 'One', 'Tags');
  await expectLabels(stage, [['Todo', 'gray']]);
  await expectLabels(state, [['Open', 'orange']]);
  await expectLabels(tags, [
    ['a', 'pink'],
    ['b', 'yellow'],
  ]);
  expect(await tags.innerText()).toContain('a, b');
  await expect(cellOf(panel, 'One', 'Score')).toHaveText('1234.5');

  for (const label of [stage, state, tags].flatMap((cell) => [cell.locator('.nn-option-label')])) {
    for (const item of await label.all()) await expectContrast(item);
  }
  await page.emulateMedia({ colorScheme: 'dark' });
  for (const item of await tags.locator('.nn-option-label').all()) await expectContrast(item);
  for (const item of await state.locator('.nn-option-label').all()) await expectContrast(item);
  await page.emulateMedia({ colorScheme: 'light' });

  await vt.applyViewTab(page, 'Board');
  const card = boardCardOf(panel, 'One');
  await expectLabels(card.locator('[data-testid="board-card-value"][data-column="Stage"]'), [
    ['Todo', 'gray'],
  ]);
  await expectLabels(card.locator('[data-testid="board-card-value"][data-column="State"]'), [
    ['Open', 'orange'],
  ]);
  await expectLabels(card.locator('[data-testid="board-card-value"][data-column="Tags"]'), [
    ['a', 'pink'],
    ['b', 'yellow'],
  ]);

  await vt.applyViewTab(page, 'List');
  const listItem = listItemOf(panel, 'One');
  await expectLabels(listItem.locator('[data-testid="view-list-value"][data-column="State"]'), [
    ['Open', 'orange'],
  ]);
  await expectLabels(listItem.locator('[data-testid="view-list-value"][data-column="Tags"]'), [
    ['a', 'pink'],
    ['b', 'yellow'],
  ]);

  await vt.openPlainTable(page);
  const rowOne = rowOf(panel, 'One');
  await cellIn(rowOne, 'Name').hover();
  await rowOne.locator('.nn-open-row').click();
  const side = page.getByRole('complementary', { name: 'Open row', exact: true });
  await expect(side.getByLabel('Page title', { exact: true })).toHaveValue('One');
  const properties = side.getByRole('grid', { name: 'Properties', exact: true });
  await expectLabels(cellIn(properties, 'State'), [['Open', 'orange']]);
  await expectLabels(cellIn(properties, 'Tags'), [
    ['a', 'pink'],
    ['b', 'yellow'],
  ]);
});

test('renames a column and an option with an active filter, and the board follows without reload', async ({
  page,
}) => {
  const wsId = await seedWorkspace('ws-options-rename');
  const dsId = await seedDatabase(
    wsId,
    'Tasks',
    [
      { name: 'Name', type: 'title' },
      {
        name: 'Stage',
        type: 'select',
        config: {
          options: [
            { name: 'Todo', color: 'gray' },
            { name: 'Done', color: 'green' },
          ],
        },
      },
      { name: 'Score', type: 'number' },
    ],
    [
      { Name: 'One', Stage: 'Todo', Score: 10 },
      { Name: 'Two', Stage: 'Done', Score: 20 },
    ],
  );
  await seedView(wsId, dsId, 'Board', {
    filters: [],
    sorts: [],
    layout: { type: 'board', groupBy: 'Stage' },
  });
  const panel = await openDatabase(page, wsId, dsId, 2);
  const control = (name: string) => panel.getByLabel(name, { exact: true });
  await control('Filter property').selectOption('Stage');
  await control('Filter value').fill('Todo');
  await panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  await expect(panel.getByTestId('db-rows-count')).toHaveText('1');

  await renameColumn(page, 'Stage', 'Phase');
  await expect(panel.getByRole('columnheader', { name: 'Phase', exact: true })).toBeVisible();
  await expect(control('Filter property')).toHaveValue('Phase');
  await expect(control('Filter value')).toHaveValue('Todo');
  await expect(panel.getByTestId('db-rows-count')).toHaveText('1');
  await expectLabels(cellOf(panel, 'One', 'Phase'), [['Todo', 'gray']]);

  await vt.applyViewTab(page, 'Board');
  await expect(panel.getByTestId('board-group-select')).toHaveValue('Phase');
  const card = boardCardOf(panel, 'One');
  await expectLabels(card.locator('[data-testid="board-card-value"][data-column="Phase"]'), [
    ['Todo', 'gray'],
  ]);

  await vt.openPlainTable(page);
  await control('Filter property').selectOption('Phase');
  await control('Filter value').fill('Todo');
  await panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  await expect(panel.getByTestId('db-rows-count')).toHaveText('1');
  const dialog = await openSettingsDialog(page, 'Phase');
  await dialog.getByLabel('Option name 1', { exact: true }).fill('Started');
  await saveColumnSettings(page);
  await expect(control('Filter property')).toHaveValue('Phase');
  await expect(control('Filter value')).toHaveValue('Started');
  await expect(panel.getByTestId('db-rows-count')).toHaveText('1');
  await expectLabels(cellOf(panel, 'One', 'Phase'), [['Started', 'gray']]);

  await vt.applyViewTab(page, 'Board');
  const after = boardCardOf(panel, 'One');
  await expectLabels(after.locator('[data-testid="board-card-value"][data-column="Phase"]'), [
    ['Started', 'gray'],
  ]);
});

test('column menu sorts, filters, hides, moves and deletes columns, and the order survives reload', async ({
  page,
}) => {
  const wsId = await seedWorkspace('ws-options-menu');
  const dsId = await seedDatabase(
    wsId,
    'Tasks',
    [
      { name: 'Name', type: 'title' },
      { name: 'Notes', type: 'text' },
      { name: 'Score', type: 'number' },
      { name: 'Stage', type: 'select' },
    ],
    [
      { Name: 'One', Notes: 'n1', Score: 20, Stage: 'Doing' },
      { Name: 'Two', Notes: 'n2', Score: 10, Stage: 'Todo' },
      { Name: 'Three', Notes: 'n3', Score: 30, Stage: 'Done' },
    ],
  );
  const panel = await openDatabase(page, wsId, dsId, 3);
  const titles = panel.locator('tbody td[data-column="Name"]');
  const control = (name: string) => panel.getByLabel(name, { exact: true });

  await openColumnMenu(page, 'Score');
  await page.getByRole('menuitem', { name: 'Sort descending', exact: true }).click();
  await expect(control('Sort property')).toHaveValue('Score');
  await expect(control('Sort order')).toHaveValue('desc');
  await expect(titles).toHaveText(['Three', 'One', 'Two']);

  await openColumnMenu(page, 'Stage');
  await page.getByRole('menuitem', { name: 'Filter', exact: true }).click();
  await expect(control('Filter property')).toHaveValue('Stage');
  await expect(control('Filter value')).toBeFocused();
  await control('Filter value').fill('Done');
  await panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  await expect(panel.getByTestId('db-rows-count')).toHaveText('1');
  await expect(titles).toHaveText(['Three']);

  await moveColumn(page, 'Name', 'right');
  await expect(panel.locator('thead th > span')).toHaveText(['Notes', 'Name', 'Score', 'Stage']);
  await expectColumnMoveAvailability(page, ['Notes', 'Name', 'Score', 'Stage']);

  await openColumnMenu(page, 'Notes');
  await page.getByRole('menuitem', { name: 'Hide column', exact: true }).click();
  await expect(panel.getByRole('columnheader', { name: 'Notes', exact: true })).toHaveCount(0);
  await expect(panel.locator('td[data-column="Notes"]')).toHaveCount(0);

  await openColumnMenu(page, 'Stage');
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Delete column', exact: true });
  await expect(confirm).toContainText(
    'The values of this column are lost for all rows and cannot be restored.',
  );
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  const nameMenu = await openColumnMenu(page, 'Name');
  await expect(nameMenu.getByRole('menuitem', { name: 'Delete', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await deleteColumn(page, 'Stage');
  await expect(panel.getByRole('columnheader', { name: 'Stage', exact: true })).toHaveCount(0);
  await expect(panel.getByTestId('db-rows-count')).toHaveText('3');
  await expect(titles).toHaveText(['Three', 'One', 'Two']);

  await page.reload();
  await expect(workspaceOption(page, wsId)).toHaveCount(1);
  await chooseWorkspace(page, wsId);
  await openDatabases(page);
  const reopened = page.locator('section[aria-label="Databases"]');
  await reopened.locator('#database-select').selectOption(dsId);
  await expect(reopened.getByTestId('db-rows-count')).toHaveText('3');
  await expect(reopened.locator('thead th > span')).toHaveText(['Notes', 'Name', 'Score']);
});

test('column settings adds, renames, recolors, reorders and removes options, and survives reload', async ({
  page,
}) => {
  const wsId = await seedWorkspace('ws-options-settings');
  const dsId = await seedDatabase(
    wsId,
    'Tasks',
    [
      { name: 'Name', type: 'title' },
      {
        name: 'Stage',
        type: 'select',
        config: {
          options: [
            { name: 'Todo', color: 'gray' },
            { name: 'Doing', color: 'blue' },
            { name: 'Done', color: 'green' },
          ],
        },
      },
    ],
    [
      { Name: 'One', Stage: 'Todo' },
      { Name: 'Two', Stage: 'Done' },
    ],
  );
  const panel = await openDatabase(page, wsId, dsId, 2);
  const dialog = await openSettingsDialog(page, 'Stage');
  expect(await optionDraft(dialog)).toEqual({
    names: ['Todo', 'Doing', 'Done'],
    colors: ['gray', 'blue', 'green'],
  });

  await dialog.getByLabel('Option name 1', { exact: true }).fill('Ready');
  await dialog.getByLabel('Option color 1', { exact: true }).selectOption('orange');
  await dialog.getByLabel('New option name', { exact: true }).fill('Later');
  await dialog.getByLabel('New option color', { exact: true }).selectOption('pink');
  await dialog.getByRole('button', { name: 'Add option', exact: true }).click();
  await expect(dialog.getByTestId('column-option-row')).toHaveCount(4);
  await dialog.getByRole('button', { name: 'Move option 4 up', exact: true }).click();
  await dialog.getByRole('button', { name: 'Remove option 2', exact: true }).click();
  expect(await optionDraft(dialog)).toEqual({
    names: ['Ready', 'Later', 'Done'],
    colors: ['orange', 'pink', 'green'],
  });

  await saveColumnSettings(page);
  await expectLabels(cellOf(panel, 'One', 'Stage'), [['Ready', 'orange']]);
  await expectLabels(cellOf(panel, 'Two', 'Stage'), [['Done', 'green']]);
  const stored = await send<{
    databases: {
      dataSourceId: string;
      properties: { name: string; config?: { options?: unknown[] } }[];
    }[];
  }>('GET', `/v1/workspaces/${wsId}/databases`, 200);
  const stage = stored.databases
    .find((database) => database.dataSourceId === dsId)
    ?.properties.find((property) => property.name === 'Stage');
  expect(stage?.config?.options).toEqual([
    { name: 'Ready', color: 'orange' },
    { name: 'Later', color: 'pink' },
    { name: 'Done', color: 'green' },
  ]);

  await page.reload();
  await expect(workspaceOption(page, wsId)).toHaveCount(1);
  await chooseWorkspace(page, wsId);
  await openDatabases(page);
  const reopened = page.locator('section[aria-label="Databases"]');
  await reopened.locator('#database-select').selectOption(dsId);
  await expect(reopened.getByTestId('db-rows-count')).toHaveText('2');
  await expectLabels(cellOf(reopened, 'One', 'Stage'), [['Ready', 'orange']]);
  const again = await openSettingsDialog(page, 'Stage');
  expect(await optionDraft(again)).toEqual({
    names: ['Ready', 'Later', 'Done'],
    colors: ['orange', 'pink', 'green'],
  });
  await again.getByRole('button', { name: 'Cancel', exact: true }).click();
});

test('removing a used option shows its effect and asks before clearing rows', async ({ page }) => {
  const wsId = await seedWorkspace('ws-options-remove');
  const dsId = await seedDatabase(
    wsId,
    'Tasks',
    [
      { name: 'Name', type: 'title' },
      {
        name: 'Stage',
        type: 'select',
        config: {
          options: [
            { name: 'Todo', color: 'gray' },
            { name: 'Doing', color: 'blue' },
            { name: 'Done', color: 'green' },
          ],
        },
      },
    ],
    [
      { Name: 'One', Stage: 'Todo' },
      { Name: 'Two', Stage: 'Done' },
      { Name: 'Three', Stage: 'Done' },
    ],
  );
  const panel = await openDatabase(page, wsId, dsId, 3);
  const dialog = await openSettingsDialog(page, 'Stage');
  await dialog.getByRole('button', { name: 'Remove option 1', exact: true }).click();
  const confirm = dialog.getByRole('region', {
    name: 'Confirm removing used option',
    exact: true,
  });
  await expect(confirm).toContainText('"Todo" is used by 1 row');
  await expect(confirm).toContainText('takes it out of every row');
  await expect(confirm).toContainText('This cannot be undone.');
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(dialog.getByTestId('column-option-row')).toHaveCount(3);

  await dialog.getByRole('button', { name: 'Remove option 1', exact: true }).click();
  await confirm.getByRole('button', { name: 'Remove option from all rows', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(await optionDraft(dialog)).toEqual({
    names: ['Doing', 'Done'],
    colors: ['blue', 'green'],
  });
  await saveColumnSettings(page);

  await expect(cellOf(panel, 'One', 'Stage').locator('.nn-option-label')).toHaveCount(0);
  await expect(cellOf(panel, 'One', 'Stage')).toHaveText('');
  await expectLabels(cellOf(panel, 'Two', 'Stage'), [['Done', 'green']]);
  await expectLabels(cellOf(panel, 'Three', 'Stage'), [['Done', 'green']]);
  await expect(panel.getByTestId('db-rows-count')).toHaveText('3');

  const rows = await send<{ rows: { values: Record<string, unknown> }[] }>(
    'GET',
    `/v1/workspaces/${wsId}/data-sources/${dsId}/rows`,
    200,
  );
  expect(rows.rows.find((row) => row.values['Name'] === 'One')?.values).toEqual({ Name: 'One' });

  await page.reload();
  await expect(workspaceOption(page, wsId)).toHaveCount(1);
  await chooseWorkspace(page, wsId);
  await openDatabases(page);
  const reopened = page.locator('section[aria-label="Databases"]');
  await reopened.locator('#database-select').selectOption(dsId);
  await expect(reopened.getByTestId('db-rows-count')).toHaveText('3');
  await expect(cellOf(reopened, 'One', 'Stage').locator('.nn-option-label')).toHaveCount(0);
  await expectLabels(cellOf(reopened, 'Two', 'Stage'), [['Done', 'green']]);
});

test('a new option typed in a cell gets the next color and is stored with the column', async ({
  page,
}) => {
  const wsId = await seedWorkspace('ws-options-new');
  const dsId = await seedDatabase(
    wsId,
    'Tasks',
    [
      { name: 'Name', type: 'title' },
      {
        name: 'Stage',
        type: 'select',
        config: {
          options: [
            { name: 'Todo', color: 'gray' },
            { name: 'Doing', color: 'blue' },
          ],
        },
      },
    ],
    [{ Name: 'One', Stage: 'Todo' }],
  );
  const panel = await openDatabase(page, wsId, dsId, 1);
  const cell = cellOf(panel, 'One', 'Stage');
  const control = await openCell(cell);
  await control.fill('Later');
  await control.press('Enter');
  await leaveRow(panel);
  await expectLabels(cell, [['Later', 'purple']]);

  const stored = await send<{
    databases: {
      dataSourceId: string;
      properties: { name: string; config?: { options?: unknown[] } }[];
    }[];
  }>('GET', `/v1/workspaces/${wsId}/databases`, 200);
  const stage = stored.databases
    .find((database) => database.dataSourceId === dsId)
    ?.properties.find((property) => property.name === 'Stage');
  expect(stage?.config?.options).toEqual([
    { name: 'Todo', color: 'gray' },
    { name: 'Doing', color: 'blue' },
    { name: 'Later', color: 'purple' },
  ]);

  await page.reload();
  await expect(workspaceOption(page, wsId)).toHaveCount(1);
  await chooseWorkspace(page, wsId);
  await openDatabases(page);
  const reopened = page.locator('section[aria-label="Databases"]');
  await reopened.locator('#database-select').selectOption(dsId);
  await expect(reopened.getByTestId('db-rows-count')).toHaveText('1');
  await expectLabels(cellOf(reopened, 'One', 'Stage'), [['Later', 'purple']]);
});

async function expectedNumber(page: Page, value: number, format: string): Promise<string> {
  return page.evaluate(
    ({ number, kind }) => {
      const locale = navigator.language || 'en-US';
      let options: Intl.NumberFormatOptions;
      switch (kind) {
        case 'integer':
          options = { maximumFractionDigits: 0 };
          break;
        case 'decimal2':
          options = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
          break;
        case 'percent':
          options = { style: 'percent', maximumFractionDigits: 2 };
          break;
        case 'idr':
          options = { style: 'currency', currency: 'IDR' };
          break;
        case 'usd':
          options = { style: 'currency', currency: 'USD' };
          break;
        case 'eur':
          options = { style: 'currency', currency: 'EUR' };
          break;
        default:
          options = { maximumFractionDigits: 20, useGrouping: false };
      }
      return new Intl.NumberFormat(locale, options).format(number);
    },
    { number: value, kind: format },
  );
}

const normalizeSpaces = (text: string) => text.split('\u00a0').join(' ');

test('shows all number formats with the browser locale, edits plain numbers and exports plain CSV', async ({
  page,
}) => {
  const wsId = await seedWorkspace('ws-options-formats');
  const dsId = await seedDatabase(
    wsId,
    'Numbers',
    [
      { name: 'Name', type: 'title' },
      { name: 'Score', type: 'number', config: { format: 'plain' } },
    ],
    [{ Name: 'One', Score: 1234.5 }],
  );
  const panel = await openDatabase(page, wsId, dsId, 1);
  const cell = cellOf(panel, 'One', 'Score');
  for (const format of ['plain', 'integer', 'decimal2', 'percent', 'idr', 'usd', 'eur']) {
    const dialog = await openSettingsDialog(page, 'Score');
    await dialog.getByLabel('Number format', { exact: true }).selectOption(format);
    await saveColumnSettings(page);
    const expected = normalizeSpaces(await expectedNumber(page, 1234.5, format));
    await expect(cell).toHaveText(expected);
  }

  const dialog = await openSettingsDialog(page, 'Score');
  await dialog.getByLabel('Number format', { exact: true }).selectOption('usd');
  await saveColumnSettings(page);
  const edit = await openCell(cell);
  await expect(edit).toHaveValue('1234.5');
  await edit.press('Escape');

  const started = page.waitForEvent('download');
  await panel.getByRole('button', { name: 'Export CSV', exact: true }).click();
  const download = await started;
  const text = await readFile(await download.path(), 'utf8');
  expect(text).toContain('Name,Score');
  expect(text).toContain('One,1234.5');
  expect(text).not.toContain('$');
});

test.describe('with a German browser locale', () => {
  test.use({ locale: 'de-DE' });

  test('formats decimal and currency numbers with the browser locale', async ({ page }) => {
    const wsId = await seedWorkspace('ws-options-locale');
    const dsId = await seedDatabase(
      wsId,
      'Numbers',
      [
        { name: 'Name', type: 'title' },
        { name: 'Score', type: 'number', config: { format: 'decimal2' } },
      ],
      [{ Name: 'One', Score: 1234.5 }],
    );
    const panel = await openDatabase(page, wsId, dsId, 1);
    const cell = cellOf(panel, 'One', 'Score');
    await expect(cell).toHaveText('1.234,50');
    const dialog = await openSettingsDialog(page, 'Score');
    await dialog.getByLabel('Number format', { exact: true }).selectOption('usd');
    await saveColumnSettings(page);
    await expect(cell).toHaveText('1.234,50 $');
  });
});

test('a late settings response does not touch another database and is not reported there', async ({
  page,
}) => {
  const wsId = await seedWorkspace('ws-options-late');
  const dsA = await seedDatabase(
    wsId,
    'A',
    [
      { name: 'Name', type: 'title' },
      { name: 'Score', type: 'number', config: { format: 'plain' } },
    ],
    [{ Name: 'One', Score: 1234.5 }],
  );
  const dsB = await seedDatabase(
    wsId,
    'B',
    [
      { name: 'Name', type: 'title' },
      { name: 'Score', type: 'number', config: { format: 'plain' } },
    ],
    [{ Name: 'Other', Score: 5 }],
  );
  const panel = await openDatabase(page, wsId, dsA, 1);
  const select = panel.locator('#database-select');
  const gates: Array<(fail: boolean) => void> = [];
  await page.route(`**/data-sources/${dsA}/properties/Score/config`, async (route) => {
    const fail = await new Promise<boolean>((resolve) => gates.push(resolve));
    if (!fail) return route.continue();
    return route.fulfill({
      status: 500,
      json: { error: { code: 'internal_error', message: 'Late failure' } },
    });
  });
  const startSave = async (): Promise<void> => {
    const dialog = await openSettingsDialog(page, 'Score');
    await dialog.getByLabel('Number format', { exact: true }).selectOption('usd');
    await dialog.getByRole('button', { name: 'Save settings', exact: true }).click();
    await expect.poll(() => gates.length).toBe(1);
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  };
  const finish = async (fail: boolean): Promise<void> => {
    const response = page.waitForResponse((r) => r.url().endsWith('/properties/Score/config'));
    gates.pop()?.(fail);
    await (await response).finished();
    await page.waitForTimeout(300);
  };
  const expectedUsd = normalizeSpaces(await expectedNumber(page, 1234.5, 'usd'));

  await startSave();
  await select.selectOption(dsB);
  await expect(cellOf(panel, 'Other', 'Score')).toHaveText('5');
  await finish(true);
  await expect(panel.getByTestId('change-column-error')).toHaveCount(0);
  await expect(cellOf(panel, 'Other', 'Score')).toHaveText('5');
  await select.selectOption(dsA);
  await expect(cellOf(panel, 'One', 'Score')).toHaveText('1234.5');

  await startSave();
  await select.selectOption(dsB);
  await expect(cellOf(panel, 'Other', 'Score')).toHaveText('5');
  await finish(false);
  await expect(panel.getByTestId('change-column-error')).toHaveCount(0);
  await expect(cellOf(panel, 'Other', 'Score')).toHaveText('5');
  await select.selectOption(dsA);
  await expect(cellOf(panel, 'One', 'Score')).toHaveText(expectedUsd);
});

test('keeps the column menu button keyboard reachable and the move item at both edges', async ({
  page,
}) => {
  const wsId = await seedWorkspace('ws-options-keys');
  const dsId = await seedDatabase(
    wsId,
    'Keys',
    [
      { name: 'Name', type: 'title' },
      { name: 'Notes', type: 'text' },
    ],
    [{ Name: 'One', Notes: 'n' }],
  );
  await openDatabase(page, wsId, dsId, 1);
  await expectColumnMoveAvailability(page, ['Name', 'Notes']);
  const menu = await openColumnMenu(page, 'Name');
  await expect(menu.getByRole('menuitem', { name: 'Hide column', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(columnMenuButton(page, 'Name')).toBeVisible();
  await expect(columnMenuButton(page, 'Name')).toHaveAttribute('tabindex', '-1');
  await columnMenuButton(page, 'Name').focus();
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('menu', { name: 'Options for column Name', exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
});
