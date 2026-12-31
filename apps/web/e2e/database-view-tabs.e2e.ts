import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import type { DatabaseViewDto } from '../src/database-client.ts';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';
import {
  chooseWorkspace,
  expectWorkspace,
  openDatabases,
  switchStubUser,
  workspaceOption,
} from './shell-helpers.ts';
import {
  addViewTab,
  applyViewTab,
  chooseTabMenuItem,
  dbPanel,
  expectActiveTab,
  expectTabNames,
  moveViewTab,
  openPlainTable,
  plainTableTab,
  resetViewChanges,
  saveForEveryone,
  viewTab,
} from './view-tabs.ts';

const SUBJECT = 'alice';
const AUTH = { authorization: `Bearer stub:${SUBJECT}`, 'content-type': 'application/json' };
const props = (spec) =>
  spec.split(' ').map((entry) => {
    const [name = '', type = ''] = entry.split(':');
    return { name, type };
  });
const SCORE_PROPS = props('Name:title Score:number');
const workspacesToClean = [];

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

async function api<T>(method, path, expected, body?) {
  const res = await fetch(`${apiOrigin}${path}`, {
    method,
    headers: AUTH,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  expect(res.status, `${method} ${path} -> ${res.status}: ${text}`).toBe(expected);
  return (text === '' ? undefined : JSON.parse(text)) as T;
}

type ViewRecord = DatabaseViewDto;

async function seedWorkspace() {
  const slug = `ws-view-tabs-${randomBytes(4).toString('hex')}`;
  const { id } = await api<{ id: string }>('POST', '/v1/workspaces', 201, { name: slug, slug });
  workspacesToClean.push(id);
  return id;
}

async function seedDatabase(wsId, title, properties) {
  const db = await api<{ dataSourceId: string }>('POST', `/v1/workspaces/${wsId}/databases`, 201, {
    title,
    properties,
  });
  return db.dataSourceId;
}

async function seedRows(wsId, dsId, rows) {
  await api('POST', `/v1/workspaces/${wsId}/data-sources/${dsId}/bulk-rows`, 201, {
    items: rows.map((values) => ({ values })),
  });
}

async function seedView(wsId, dsId, name, config = {}) {
  return api<ViewRecord>('POST', `/v1/workspaces/${wsId}/data-sources/${dsId}/views`, 201, {
    name,
    config: { filters: [], sorts: [], ...config },
  });
}

const viewsList = (wsId, dsId) =>
  api('GET', `/v1/workspaces/${wsId}/data-sources/${dsId}/views`, 200);
const storedViews = async (wsId, dsId) => (await viewsList(wsId, dsId)).views;

async function openWorkspace(page, wsId) {
  await page.goto('/');
  await switchStubUser(page, SUBJECT);
  await expect(workspaceOption(page, wsId)).toHaveCount(1);
  await chooseWorkspace(page, wsId);
  await expectWorkspace(page, wsId);
  await openDatabases(page);
}

async function selectDatabase(page, dsId) {
  const select = dbPanel(page).locator('#database-select');
  await expect(select.locator(`option[value="${dsId}"]`)).toHaveCount(1);
  await select.selectOption(dsId);
  await expect(select).toHaveValue(dsId);
}

const tableTitles = (page) =>
  dbPanel(page).locator('table[aria-label="Database rows"] td[data-column="Name"]');

const thOf = (page, column) =>
  dbPanel(page).locator(`table[aria-label="Database rows"] th[aria-label="${column}"]`);

async function expectSortedTitles(page, expected) {
  await expect
    .poll(async () => [...(await tableTitles(page).allTextContents())].sort())
    .toEqual([...expected].sort());
}

async function readStoredIds(page) {
  return page.evaluate(() =>
    Object.entries(localStorage)
      .filter(([k]) => k.startsWith('notnote:view-tab:'))
      .map(([, v]) => atob(v)),
  );
}

const expectSession = (page, text) =>
  expect(page.getByTestId('view-session-status')).toHaveText(text);
const filterValue = (page) => dbPanel(page).getByLabel('Filter value', { exact: true });

async function applyFilterValue(page, value) {
  await filterValue(page).fill(value);
  await dbPanel(page).getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
}

async function toggleColumn(page, name) {
  await page.getByTestId('column-visibility-button').click();
  await page.getByRole('menuitemcheckbox', { name, exact: true }).click();
  await page.keyboard.press('Escape');
}

const columnWidth = async (page, name) => (await thOf(page, name).boundingBox())?.width ?? 0;

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

async function seedTable(page, title, rows, options = {}) {
  const wsId = await seedWorkspace();
  const ds = await seedDatabase(wsId, title, options.properties ?? SCORE_PROPS);
  await seedRows(wsId, ds, rows);
  const created = [];
  for (const [name, config] of Object.entries(options.views ?? {})) {
    created.push(await seedView(wsId, ds, name, config));
  }
  await openWorkspace(page, wsId);
  await selectDatabase(page, ds);
  return { wsId, ds, created };
}

async function seedPair(titleA, titleB, rowsA, rowB) {
  const wsId = await seedWorkspace();
  const dsA = await seedDatabase(wsId, titleA, SCORE_PROPS);
  const dsB = await seedDatabase(wsId, titleB, SCORE_PROPS);
  await seedRows(wsId, dsA, rowsA);
  await seedRows(wsId, dsB, [rowB]);
  return { wsId, dsA, dsB };
}

test('tabs show the plain table first in API order, apply at once and are remembered per database', async ({
  page,
}) => {
  const { wsId, dsA, dsB } = await seedPair(
    'Tasks A',
    'Tasks B',
    [
      { Name: 'Alpha', Score: 1 },
      { Name: 'Beta', Score: 5 },
    ],
    { Name: 'Only B', Score: 7 },
  );
  const low = await seedView(wsId, dsA, 'Low scores', {
    filters: [{ prop: 'Score', op: 'lt', value: '3' }],
  });
  const high = await seedView(wsId, dsA, 'High scores', {
    filters: [{ prop: 'Score', op: 'gte', value: '3' }],
  });
  await api('PUT', `/v1/workspaces/${wsId}/data-sources/${dsA}/views-order`, 200, {
    viewIds: [high.id, low.id],
  });
  await seedView(wsId, dsB, 'View B');

  await openWorkspace(page, wsId);
  await selectDatabase(page, dsA);
  await expectTabNames(page, ['Plain table', 'High scores', 'Low scores']);
  await expectActiveTab(page, null);
  await expectSortedTitles(page, ['Alpha', 'Beta']);

  await applyViewTab(page, 'Low scores');
  await expect(tableTitles(page)).toHaveText(['Alpha']);
  await expect(dbPanel(page).getByLabel('Filter property')).toHaveValue('Score');
  await expect(dbPanel(page).getByLabel('Filter operator')).toHaveValue('lt');
  await expect(filterValue(page)).toHaveValue('3');
  expect(await readStoredIds(page)).toContain(low.id);
  const allStorage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(allStorage).not.toContain('Low scores');
  expect(allStorage).not.toContain('Score');

  await selectDatabase(page, dsB);
  await expectTabNames(page, ['Plain table', 'View B']);
  await expectActiveTab(page, null);
  await applyViewTab(page, 'View B');
  await expect(tableTitles(page)).toHaveText(['Only B']);

  await selectDatabase(page, dsA);
  await expectActiveTab(page, 'Low scores');
  await expect(tableTitles(page)).toHaveText(['Alpha']);

  await page.reload();
  await chooseWorkspace(page, wsId);
  await expectWorkspace(page, wsId);
  await expectTabNames(page, ['Plain table', 'High scores', 'Low scores']);
  await expectActiveTab(page, 'Low scores');
  await expect(tableTitles(page)).toHaveText(['Alpha']);
});

test('table, board and list layouts render with the view layout and list opens a row', async ({
  page,
}) => {
  const { wsId, ds } = await seedTable(
    page,
    'Sprint',
    [
      { Name: 'Write spec', Stage: 'Todo', Priority: 'High', Score: 3, Notes: 'first' },
      { Name: 'Review PR', Stage: 'Doing', Priority: 'Low', Score: 7, Notes: 'second' },
      { Name: 'Ship release', Stage: 'Done', Priority: 'High', Score: 9, Notes: 'third' },
    ],
    {
      properties: props('Name:title Stage:select Priority:select Score:number Notes:text'),
      views: {
        'Table by score': { sorts: [{ prop: 'Score', order: 'asc' }] },
        'By stage': { layout: { type: 'board', groupBy: 'Stage' } },
        'Compact list': { sorts: [{ prop: 'Score', order: 'desc' }], layout: { type: 'list' } },
      },
    },
  );
  await applyViewTab(page, 'Table by score');
  await expect(tableTitles(page)).toHaveText(['Write spec', 'Review PR', 'Ship release']);

  await applyViewTab(page, 'By stage');
  const board = page.getByTestId('database-board');
  await expect(board).toBeVisible();
  const groupSelect = board.getByTestId('board-group-select');
  await expect(groupSelect).toHaveValue('Stage');
  await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'ready');
  await expect(board.getByTestId('board-total-count')).toHaveText('3');
  for (const [stage, title] of [
    ['Todo', 'Write spec'],
    ['Doing', 'Review PR'],
    ['Done', 'Ship release'],
  ] as const) {
    await expect(
      board.locator(`[data-column-label="${stage}"] [data-testid="board-card"]`),
    ).toHaveText([title]);
  }

  await groupSelect.selectOption('Priority');
  await expect(groupSelect).toHaveValue('Priority');
  await expectSession(page, 'Unsaved changes');
  await expect(board.locator('[data-testid="board-column"][data-column-label="High"]')).toHaveCount(
    1,
  );
  await saveForEveryone(page);
  await expectSession(page, 'Saved');
  const boardViewSaved = (await storedViews(wsId, ds)).find((v) => v.name === 'By stage');
  expect(boardViewSaved?.config.layout?.groupBy).toBe('Priority');
  await groupSelect.selectOption('Stage');
  await expectSession(page, 'Unsaved changes');
  await resetViewChanges(page);
  await expect(groupSelect).toHaveValue('Priority');
  await expectSession(page, 'Saved');

  await applyViewTab(page, 'Compact list');
  await expect(page.getByTestId('database-view-list')).toBeVisible();
  const items = page.getByTestId('view-list-item');
  await expect(items).toHaveCount(3);
  const firstItem = items.first();
  await expect(firstItem.locator('.nn-view-list-title')).toHaveText('Ship release');
  await expect(firstItem.getByTestId('view-list-value')).toHaveText(['Done', 'High', '9']);
  await expect(items.nth(1).locator('.nn-view-list-title')).toHaveText('Review PR');
  await expect(items.nth(2).locator('.nn-view-list-title')).toHaveText('Write spec');

  await firstItem.getByTestId('view-list-line').click();
  const side = page.getByRole('complementary', { name: 'Open row', exact: true });
  await expect(side).toBeVisible();
  await expect(side.getByLabel('Page title', { exact: true })).toHaveValue('Ship release');
  await side.getByRole('button', { name: 'Close row', exact: true }).click();
  await expect(side).toHaveCount(0);

  await items.nth(1).getByTestId('view-list-line').focus();
  await page.keyboard.press('Enter');
  await expect(side).toBeVisible();
  await expect(side.getByLabel('Page title', { exact: true })).toHaveValue('Review PR');
});

test('changes are session-kept and marked as changed, saved only by Save for everyone, and reset', async ({
  page,
}) => {
  const { wsId, ds, created } = await seedTable(
    page,
    'Scores',
    [
      { Name: 'Low', Score: 1, Notes: 'a' },
      { Name: 'Mid', Score: 5, Notes: 'b' },
      { Name: 'High', Score: 9, Notes: 'c' },
    ],
    {
      properties: props('Name:title Score:number Notes:text'),
      views: {
        Scores: { filters: [{ prop: 'Score', op: 'gt', value: '2' }], layout: { type: 'table' } },
      },
    },
  );
  await applyViewTab(page, 'Scores');
  await expectSortedTitles(page, ['Mid', 'High']);

  const puts = [];
  page.on('request', (request) => {
    if (request.method() === 'PUT') puts.push(request.url());
  });

  await applyFilterValue(page, '6');
  await expect(tableTitles(page)).toHaveText(['High']);

  await page.getByTestId('column-visibility-button').click();
  const notesItem = page.getByRole('menuitemcheckbox', { name: 'Notes', exact: true });
  await expect(notesItem).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('menuitemcheckbox', { name: 'Name', exact: true })).toHaveCount(0);
  await notesItem.click();
  await expect(notesItem).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Escape');
  await expect(thOf(page, 'Notes')).toHaveCount(0);

  const activeItem = dbPanel(page).locator('[data-testid="view-tab-item"][data-changed="true"]');
  await expect(activeItem).toHaveCount(1);
  await expect(page.getByTestId('view-tab-changed')).toBeVisible();
  await expectSession(page, 'Unsaved changes');
  expect(puts).toEqual([]);
  expect((await storedViews(wsId, ds))[0]?.config.filters).toEqual([
    { prop: 'Score', op: 'gt', value: '2' },
  ]);

  await openPlainTable(page);
  await expectSortedTitles(page, ['Low', 'Mid', 'High']);
  await applyViewTab(page, 'Scores');
  await expect(filterValue(page)).toHaveValue('6');
  await expect(tableTitles(page)).toHaveText(['High']);
  await expect(thOf(page, 'Notes')).toHaveCount(0);
  await expectSession(page, 'Unsaved changes');

  await saveForEveryone(page);
  await expectSession(page, 'Saved');
  await expect(activeItem).toHaveCount(0);
  await expect(page.getByTestId('view-tab-changed')).toHaveCount(0);
  expect(puts).toHaveLength(1);
  const afterSave = (await storedViews(wsId, ds))[0]?.config;
  expect(afterSave?.filters).toEqual([{ prop: 'Score', op: 'gt', value: '6' }]);
  expect(afterSave?.layout?.hidden).toEqual(['Notes']);
  expect(afterSave?.layout?.type).toBe('table');

  await toggleColumn(page, 'Notes');
  await expect(thOf(page, 'Notes')).toHaveCount(1);
  await applyFilterValue(page, '7');
  await expectSession(page, 'Unsaved changes');
  await resetViewChanges(page);
  await expectSession(page, 'Saved');
  await expect(filterValue(page)).toHaveValue('6');
  await expect(thOf(page, 'Notes')).toHaveCount(0);
  await expect(tableTitles(page)).toHaveText(['High']);
  expect(puts).toHaveLength(1);

  await page.route(`**/views/${created[0]?.id ?? ''}`, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    return route.fulfill({
      status: 500,
      json: { error: { code: 'internal_error', message: 'Save refused by server' } },
    });
  });
  await applyFilterValue(page, '8');
  await saveForEveryone(page);
  await expect(dbPanel(page).getByTestId('saved-view-error')).toContainText(
    'Save refused by server',
  );
  await expect(filterValue(page)).toHaveValue('8');
  await expectSession(page, 'Unsaved changes');
  expect(puts).toHaveLength(2);
});

test('hidden and resized columns by mouse and keyboard survive a reload of a saved layout', async ({
  page,
}) => {
  const { wsId, ds, created } = await seedTable(
    page,
    'Wide tasks',
    [
      { Name: 'One', Notes: 'n1', Score: 10, Stage: 'Open' },
      { Name: 'Two', Notes: 'n2', Score: 20, Stage: 'Closed' },
    ],
    {
      properties: props('Name:title Notes:text Score:number Stage:text'),
      views: { 'Wide view': undefined },
    },
  );
  await applyViewTab(page, 'Wide view');
  await toggleColumn(page, 'Notes');
  await expect(thOf(page, 'Notes')).toHaveCount(0);

  const scoreHandle = page.getByRole('separator', { name: 'Resize column Score', exact: true });
  const scoreBox = await scoreHandle.boundingBox();
  expect(scoreBox).not.toBeNull();
  const beforeScore = await columnWidth(page, 'Score');
  if (scoreBox !== null) {
    const x = scoreBox.x + scoreBox.width / 2;
    const y = scoreBox.y + scoreBox.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 80, y, { steps: 6 });
    await page.mouse.up();
  }
  const afterScoreMouse = await columnWidth(page, 'Score');
  expect(afterScoreMouse).toBeGreaterThan(beforeScore + 40);

  await page.getByRole('separator', { name: 'Resize column Stage', exact: true }).focus();
  const beforeStage = await columnWidth(page, 'Stage');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowLeft');
  const afterStage = await columnWidth(page, 'Stage');
  expect(Math.round(afterStage - beforeStage)).toBe(20);
  await expectSession(page, 'Unsaved changes');

  await saveForEveryone(page);
  await expectSession(page, 'Saved');
  const savedLayout = (await storedViews(wsId, ds))[0]?.config.layout;
  expect(savedLayout?.hidden).toEqual(['Notes']);
  const savedScoreWidth = savedLayout?.widths?.['Score'];
  const savedStageWidth = savedLayout?.widths?.['Stage'];
  expect(savedScoreWidth).toBe(Math.round(afterScoreMouse));
  expect(savedStageWidth).toBe(Math.round(afterStage));

  await page.reload();
  await chooseWorkspace(page, wsId);
  await expectTabNames(page, ['Plain table', 'Wide view']);
  await expectActiveTab(page, 'Wide view');
  await expect(thOf(page, 'Notes')).toHaveCount(0);
  await expect(thOf(page, 'Name')).toHaveCount(1);
  expect(Math.round(await columnWidth(page, 'Score'))).toBe(savedScoreWidth);
  expect(Math.round(await columnWidth(page, 'Stage'))).toBe(savedStageWidth);
  const cellWidth =
    (await dbPanel(page).locator('tbody td[data-column="Score"]').first().boundingBox())?.width ??
    0;
  expect(Math.round(cellWidth)).toBe(savedScoreWidth);
  expect(await readStoredIds(page)).toEqual([created[0]?.id ?? '']);
});

test('moves tabs left and right in API order and deletes the active view only after confirmation', async ({
  page,
}) => {
  const { wsId, ds, created } = await seedTable(
    page,
    'Ordered',
    [
      { Name: 'Row 1', Score: 1 },
      { Name: 'Row 2', Score: 2 },
      { Name: 'Row 3', Score: 3 },
    ],
    {
      views: {
        One: { filters: [{ prop: 'Score', op: 'eq', value: '1' }] },
        Two: undefined,
        Three: undefined,
      },
    },
  );
  await expectTabNames(page, ['Plain table', 'One', 'Two', 'Three']);
  const apiNames = async () => (await storedViews(wsId, ds)).map((v) => v.name);

  await moveViewTab(page, 'Two', 'right');
  await expectTabNames(page, ['Plain table', 'One', 'Three', 'Two']);
  expect(await apiNames()).toEqual(['One', 'Three', 'Two']);
  await expectActiveTab(page, null);

  const oneMenuTrigger = dbPanel(page).getByRole('button', {
    name: 'Options for One',
    exact: true,
  });
  await oneMenuTrigger.focus();
  await page.keyboard.press('ArrowDown');
  const menu = page.getByRole('menu', { name: 'Options for One', exact: true });
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(oneMenuTrigger).toBeFocused();

  await moveViewTab(page, 'One', 'right');
  await expectTabNames(page, ['Plain table', 'Three', 'One', 'Two']);
  expect(await apiNames()).toEqual(['Three', 'One', 'Two']);

  await page.getByRole('button', { name: 'Options for Three', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Move left', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');

  await page.reload();
  await chooseWorkspace(page, wsId);
  await expectTabNames(page, ['Plain table', 'Three', 'One', 'Two']);

  await applyViewTab(page, 'One');
  await expect(tableTitles(page)).toHaveText(['Row 1']);
  await chooseTabMenuItem(page, 'One', 'Delete');
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expectActiveTab(page, 'One');
  await expect(viewTab(page, 'One')).toHaveCount(1);

  await chooseTabMenuItem(page, 'One', 'Delete');
  await page.getByRole('button', { name: 'Delete view', exact: true }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expectTabNames(page, ['Plain table', 'Three', 'Two']);
  await expectActiveTab(page, null);
  await expectSortedTitles(page, ['Row 1', 'Row 2', 'Row 3']);
  expect(await apiNames()).toEqual(['Three', 'Two']);
  expect(await readStoredIds(page)).not.toContain(created[0]?.id ?? '');
});

test('a database switch during requests ignores late answers and stays usable by keyboard on narrow screens', async ({
  page,
}) => {
  const { wsId, dsA, dsB } = await seedPair(
    'DB Alpha',
    'DB Beta',
    [
      { Name: 'A one', Score: 1 },
      { Name: 'A two', Score: 5 },
    ],
    { Name: 'B one', Score: 2 },
  );
  const viewA = await seedView(wsId, dsA, 'A filtered', {
    filters: [{ prop: 'Score', op: 'gt', value: '2' }],
  });
  const viewB = await seedView(wsId, dsB, 'B view');
  const tabsUrl = `**/data-sources/${dsA}/views`;
  const savedError = dbPanel(page).getByTestId('saved-view-error');
  const bSelected = async () => {
    await expectTabNames(page, ['Plain table', 'B view']);
    await expect(tableTitles(page)).toHaveText(['B one']);
    await expect(savedError).toHaveCount(0);
  };

  // 1. Late list of views for A must not replace B's tabs after switching database mid-request.
  const listGate = deferred();
  let listCalls = 0;
  let listHeld = false;
  await page.route(tabsUrl, async (route) => {
    listCalls += 1;
    if (route.request().method() !== 'GET' || listCalls > 1) return route.continue();
    const response = await route.fetch();
    listHeld = true;
    await listGate.promise;
    return route.fulfill({ response });
  });

  await openWorkspace(page, wsId);
  await selectDatabase(page, dsA);
  await expect.poll(() => listHeld).toBe(true);
  await selectDatabase(page, dsB);
  await applyViewTab(page, 'B view');
  await expect(tableTitles(page)).toHaveText(['B one']);
  const lateList = page.waitForResponse((r) => r.url().includes(`/${dsA}/views`));
  listGate.release();
  await (await lateList).finished();
  await page.waitForTimeout(300);
  await bSelected();
  await expectActiveTab(page, 'B view');
  await page.unroute(tabsUrl);

  // 2. Late first page for A's view must not replace B's rows after switching database mid-request.
  await selectDatabase(page, dsA);
  await expect(viewTab(page, 'A filtered')).toBeVisible();
  await expect(dbPanel(page).getByTestId('add-view-button')).toBeEnabled();
  const rowsGlob = `**/data-sources/${dsA}/rows?filterProp=Score*`;
  const rowsGate = deferred();
  await page.route(rowsGlob, async (route) => {
    await rowsGate.promise;
    return route.continue();
  });
  const rowsRequest = page.waitForRequest(rowsGlob);
  await applyViewTab(page, 'A filtered');
  await rowsRequest;
  await selectDatabase(page, dsB);
  await expect(tableTitles(page)).toHaveText(['B one']);
  const lateRows = page.waitForResponse(rowsGlob);
  rowsGate.release();
  await (await lateRows).finished();
  await page.waitForTimeout(300);
  await expect(tableTitles(page)).toHaveText(['B one']);
  await expect(dbPanel(page).getByTestId('db-error')).toHaveCount(0);
  await page.unroute(rowsGlob);

  // 3. Late Save for everyone for A's view must not change B's UI when database switches mid-PUT.
  await selectDatabase(page, dsA);
  await applyViewTab(page, 'A filtered');
  await applyFilterValue(page, '1');
  await expectSession(page, 'Unsaved changes');

  const putGate = deferred();
  let putStarted = false;
  const putUrl = `**/views/${viewA.id}`;
  await page.route(putUrl, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    putStarted = true;
    await putGate.promise;
    return route.continue();
  });
  await saveForEveryone(page);
  await expect.poll(() => putStarted).toBe(true);
  await selectDatabase(page, dsB);
  await expect(tableTitles(page)).toHaveText(['B one']);
  putGate.release();
  await page.waitForTimeout(500);
  await bSelected();
  await page.unroute(putUrl);

  expect((await storedViews(wsId, dsA))[0]?.config.filters).toEqual([
    { prop: 'Score', op: 'gt', value: '1' },
  ]);
  await expectActiveTab(page, 'B view');
  expect([...(await readStoredIds(page))].sort()).toEqual([viewA.id, viewB.id].sort());

  // 4. Keyboard tab navigation, narrow screen and dark color scheme all stay usable.
  await page.setViewportSize({ width: 380, height: 760 });
  const bar = page.getByTestId('view-tabs-bar');
  await expect(bar).toBeVisible();
  const barBox = await bar.boundingBox();
  expect(barBox?.width ?? 999).toBeLessThanOrEqual(380);
  await plainTableTab(page).focus();
  await page.keyboard.press('ArrowRight');
  await expect(viewTab(page, 'B view')).toBeFocused();
  await page.keyboard.press('Enter');
  await expectActiveTab(page, 'B view');

  await page.emulateMedia({ colorScheme: 'dark' });
  const color = await viewTab(page, 'B view').evaluate((el) => getComputedStyle(el).color);
  expect(color).not.toBe('');
  await expect(bar).toBeVisible();
});

test('adds a view with a name and a layout through the plus dialog', async ({ page }) => {
  const { wsId, ds } = await seedTable(page, 'Added views', [
    { Name: 'First', Score: 1 },
    { Name: 'Second', Score: 2 },
  ]);
  await expectTabNames(page, ['Plain table']);

  await addViewTab(page, { name: 'My list', layout: 'list' });
  await expectTabNames(page, ['Plain table', 'My list']);
  await expect(page.getByTestId('database-view-list')).toBeVisible();
  await expect(page.getByTestId('view-list-item')).toHaveCount(2);
  const created = (await storedViews(wsId, ds))[0];
  expect(created?.name).toBe('My list');
  expect(created?.config.layout?.type).toBe('list');
});

test('a view with a deleted group column or an unknown layout explains why and offers the plain table', async ({
  page,
}) => {
  const wsId = await seedWorkspace();
  const ds = await seedDatabase(wsId, 'Broken layouts', props('Name:title Stage:select'));
  await seedRows(wsId, ds, [
    { Name: 'One', Stage: 'Todo' },
    { Name: 'Two', Stage: 'Done' },
  ]);
  await seedView(wsId, ds, 'Broken board', { layout: { type: 'board', groupBy: 'Stage' } });
  await seedView(wsId, ds, 'Calendar view');

  // The API normally blocks deleting a board's group column; simulate a stale/corrupt layout answer.
  await page.route(`**/data-sources/${ds}/views`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const body = (await response.json()) as { views: ViewRecord[] };
    const views = body.views.map((view) => {
      if (view.name === 'Broken board')
        return {
          ...view,
          config: { ...view.config, layout: { type: 'board', groupBy: 'DeletedStage' } },
        };
      if (view.name === 'Calendar view')
        return { ...view, config: { ...view.config, layout: { type: 'calendar' } } };
      return view;
    });
    return route.fulfill({ response, json: { ...body, views } });
  });

  await openWorkspace(page, wsId);
  await selectDatabase(page, ds);
  await expectTabNames(page, ['Plain table', 'Broken board', 'Calendar view']);

  for (const [tab, fragments] of [
    ['Broken board', ['group column "DeletedStage"', 'deleted']],
    ['Calendar view', ['calendar', 'cannot be shown']],
  ] as const) {
    await applyViewTab(page, tab);
    const issue = page.getByTestId('view-layout-issue');
    await expect(issue).toBeVisible();
    for (const fragment of fragments) await expect(issue).toContainText(fragment);
    await page.getByTestId('open-plain-table').click();
    await expectActiveTab(page, null);
    await expect(page.getByTestId('database-board')).toHaveCount(0);
    await expectSortedTitles(page, ['One', 'Two']);
  }
});
