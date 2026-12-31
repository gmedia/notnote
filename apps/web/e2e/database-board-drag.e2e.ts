import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import type { DatabaseRowDto } from '../src/database-client.ts';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';
import { boardCardById, boardColumnByLabel } from './board-cards.ts';
import { applyViewTab, openPlainTable, viewTab } from './view-tabs.ts';
import { cellIn, gridOf, setCell } from './database-cells.ts';
import { chooseWorkspace, openDatabases, switchStubUser } from './shell-helpers.ts';

const SUBJECT = 'alice';
const AUTH_HEADERS = {
  authorization: `Bearer stub:${SUBJECT}`,
  'content-type': 'application/json',
};

const STAGE_OPTIONS = [
  { name: 'Todo', color: 'gray' },
  { name: 'Doing', color: 'blue' },
  { name: 'Done', color: 'green' },
];

const BASE_PROPERTIES = [
  { name: 'Name', type: 'title' },
  { name: 'Stage', type: 'select', config: { options: STAGE_OPTIONS } },
  { name: 'Owner', type: 'text' },
  { name: 'Priority', type: 'text' },
];

const workspacesToClean: string[] = [];

function must<T>(value: T | undefined, what = 'value'): T {
  if (value === undefined) throw new Error(`Missing ${what}`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown, key: string): string {
  if (!isRecord(value) || typeof value[key] !== 'string') {
    throw new Error(`Expected string field ${key}`);
  }
  return value[key];
}

function deferred<T = void>() {
  let resolve: (value: T | PromiseLike<T>) => void = () => undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function seedPost(path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${apiOrigin}${path}`, {
    method: 'POST',
    headers: AUTH_HEADERS,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  expect(res.status, `${path} -> ${res.status}: ${text}`).toBe(201);
  return JSON.parse(text) as unknown;
}

async function getServerRow(wsId: string, dsId: string, rowId: string): Promise<DatabaseRowDto> {
  const path = `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/rows/${encodeURIComponent(rowId)}`;
  const res = await fetch(`${apiOrigin}${path}`, {
    headers: { authorization: `Bearer stub:${SUBJECT}` },
  });
  expect(res.status, `GET ${path}`).toBe(200);
  return (await res.json()) as DatabaseRowDto;
}

async function seedWorkspace(): Promise<string> {
  const name = `ws-board-drag-${randomBytes(4).toString('hex')}`;
  const created = await seedPost('/v1/workspaces', { name, slug: name });
  const id = readString(created, 'id');
  workspacesToClean.push(id);
  return id;
}

async function seedBoardData(
  wsId: string,
  properties: readonly Record<string, unknown>[] = BASE_PROPERTIES,
  rowsValues: readonly Record<string, unknown>[] = [],
): Promise<{ dsId: string; rows: DatabaseRowDto[] }> {
  const createdDb = await seedPost(`/v1/workspaces/${encodeURIComponent(wsId)}/databases`, {
    title: `Board drag DB ${randomBytes(3).toString('hex')}`,
    properties,
  });
  const dsId = readString(createdDb, 'dataSourceId');
  const rowsPath = `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/bulk-rows`;
  const rows: DatabaseRowDto[] = [];
  for (let i = 0; i < rowsValues.length; i += 50) {
    const chunk = rowsValues.slice(i, i + 50).map((values) => ({ values }));
    const body: unknown = await seedPost(rowsPath, { items: chunk });
    if (!isRecord(body) || !Array.isArray(body['rows'])) {
      throw new Error('Bulk rows response has no rows array');
    }
    rows.push(...(body['rows'] as DatabaseRowDto[]));
  }
  return { dsId, rows };
}

async function seedBoardView(
  wsId: string,
  dsId: string,
  name: string,
  config: Record<string, unknown>,
): Promise<string> {
  const created = await seedPost(
    `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/views`,
    { name, config },
  );
  return readString(created, 'id');
}

function rowIdNamed(rows: readonly DatabaseRowDto[], title: string): string {
  const found = rows.find((row) => row.values['Name'] === title);
  return must(found, `row titled ${title}`).id;
}

async function openBoardTab(
  page: Page,
  wsId: string,
  dsId: string,
  viewName: string,
): Promise<Locator> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchStubUser(page, SUBJECT);
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  await chooseWorkspace(page, wsId);
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);
  await openDatabases(page);
  const dbSelect = page.locator('#database-select');
  await expect(dbSelect.locator(`option[value="${dsId}"]`)).toHaveCount(1);
  await dbSelect.selectOption(dsId);
  await expect(dbSelect).toHaveValue(dsId);
  await applyViewTab(page, viewName);
  const board = page.getByTestId('database-board');
  await expect(board).toBeVisible();
  await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'ready', {
    timeout: 15_000,
  });
  return board;
}

async function touchDragCard(page: Page, source: Locator, targetColumn: Locator): Promise<void> {
  await source.scrollIntoViewIfNeeded();
  await targetColumn.scrollIntoViewIfNeeded();
  const from = await source.boundingBox();
  const to = await targetColumn.boundingBox();
  if (from === null || to === null) throw new Error('Missing bounds for touch drag');
  const startX = from.x + from.width / 2;
  const startY = from.y + from.height / 2;
  const endX = to.x + to.width / 2;
  const endY = to.y + 22;
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: startX, y: startY, id: 1 }],
    });
    const steps = 8;
    for (let i = 1; i <= steps; i += 1) {
      const ratio = i / steps;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [
          { x: startX + (endX - startX) * ratio, y: startY + (endY - startY) * ratio, id: 1 },
        ],
      });
      await page.waitForTimeout(20);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => undefined);
    await cdp.detach();
  }
}

async function openSeededBoard(
  page: Page,
  options: {
    readonly properties?: readonly Record<string, unknown>[];
    readonly rows: readonly Record<string, unknown>[];
    readonly viewName?: string;
    readonly filters?: readonly {
      readonly prop: string;
      readonly op: string;
      readonly value: string;
    }[];
    readonly layout?: Record<string, unknown>;
  },
): Promise<{ wsId: string; dsId: string; rows: DatabaseRowDto[]; board: Locator }> {
  const wsId = await seedWorkspace();
  const { dsId, rows } = await seedBoardData(
    wsId,
    options.properties ?? BASE_PROPERTIES,
    options.rows,
  );
  const viewName = options.viewName ?? 'Board';
  await seedBoardView(wsId, dsId, viewName, {
    filters: options.filters ?? [],
    sorts: [],
    layout: options.layout ?? { type: 'board', groupBy: 'Stage' },
  });
  const board = await openBoardTab(page, wsId, dsId, viewName);
  return { wsId, dsId, rows, board };
}

test.afterEach(async () => {
  const workspaceIds = workspacesToClean.splice(0);
  if (workspaceIds.length === 0) return;
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    for (const id of workspaceIds) {
      await pool.query('DELETE FROM workspaces WHERE id = $1', [id]);
    }
  } finally {
    await pool.end();
  }
});

test('mouse and touch drags move cards at once, persist, and cards show values and open the row', async ({
  page,
}) => {
  const { wsId, dsId, rows, board } = await openSeededBoard(page, {
    rows: [
      { Name: 'Alpha card', Stage: 'Todo', Owner: 'Ann', Priority: 'High' },
      { Name: 'Beta card', Stage: 'Doing', Owner: 'Bob' },
    ],
  });
  const alphaId = rowIdNamed(rows, 'Alpha card');
  const betaId = rowIdNamed(rows, 'Beta card');

  const labels = await board
    .getByTestId('board-column')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-column-label')));
  expect(labels).toEqual(['Todo', 'Doing', 'Done', 'No value']);

  const alphaCard = boardCardById(board, alphaId);
  await expect(alphaCard.getByTestId('board-card-title')).toHaveText('Alpha card');
  await expect(alphaCard.getByTestId('board-card-value')).toHaveText(['Todo', 'Ann', 'High']);

  const todoCol = boardColumnByLabel(board, 'Todo');
  const doingCol = boardColumnByLabel(board, 'Doing');
  const doneCol = boardColumnByLabel(board, 'Done');

  await alphaCard.dragTo(doneCol);
  await expect(boardCardById(doneCol, alphaId)).toHaveCount(1);
  await expect(boardCardById(todoCol, alphaId)).toHaveCount(0);
  await expect(doneCol.getByTestId('board-column-count')).toHaveText('1');
  await expect
    .poll(async () => (await getServerRow(wsId, dsId, alphaId)).values['Stage'])
    .toBe('Done');

  await touchDragCard(page, boardCardById(board, betaId), todoCol);
  await expect(boardCardById(todoCol, betaId)).toHaveCount(1);
  await expect(boardCardById(doingCol, betaId)).toHaveCount(0);
  await expect(todoCol.getByTestId('board-column-count')).toHaveText('1');
  await expect
    .poll(async () => (await getServerRow(wsId, dsId, betaId)).values['Stage'])
    .toBe('Todo');
  await expect(page.getByRole('complementary', { name: 'Open row', exact: true })).toHaveCount(0);

  await alphaCard.click();
  await expect(page.getByRole('complementary', { name: 'Open row', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close row', exact: true }).click();
  await expect(page.getByRole('complementary', { name: 'Open row', exact: true })).toHaveCount(0);
});
test('columns collapse by mouse or keyboard with right card counts and respect hidden values', async ({
  page,
}) => {
  const properties = [
    ...BASE_PROPERTIES,
    { name: 'Score', type: 'number' },
    { name: 'Notes', type: 'text' },
    { name: 'Extra', type: 'text' },
  ];
  const { rows, board } = await openSeededBoard(page, {
    properties,
    rows: [
      {
        Name: 'Packed card',
        Stage: 'Todo',
        Owner: 'Ann',
        Priority: 'SecretPrio',
        Score: 7,
        Notes: 'note text',
        Extra: 'extra text',
      },
      { Name: 'Done card', Stage: 'Done' },
      { Name: 'Loose card' },
    ],
    layout: { type: 'board', groupBy: 'Stage', hidden: ['Priority'] },
  });
  const packedId = rowIdNamed(rows, 'Packed card');

  const labels = await board
    .getByTestId('board-column')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-column-label')));
  expect(labels).toEqual(['Todo', 'Doing', 'Done', 'No value']);

  const todoCol = boardColumnByLabel(board, 'Todo');
  const doingCol = boardColumnByLabel(board, 'Doing');
  const doneCol = boardColumnByLabel(board, 'Done');
  const noValueCol = boardColumnByLabel(board, 'No value');
  await expect(todoCol.getByTestId('board-column-count')).toHaveText('1');
  await expect(doingCol.getByTestId('board-column-count')).toHaveText('0');
  await expect(doneCol.getByTestId('board-column-count')).toHaveText('1');
  await expect(noValueCol.getByTestId('board-column-count')).toHaveText('1');
  await expect(board.getByTestId('board-total-count')).toHaveText('3');
  await expect(boardCardById(noValueCol, rowIdNamed(rows, 'Loose card'))).toHaveCount(1);
  await expect(boardCardById(todoCol, packedId).getByTestId('board-card-value')).toHaveText([
    'Todo',
    'Ann',
    '7',
    'note text',
  ]);

  const todoToggle = todoCol.getByTestId('board-column-toggle');
  await todoToggle.click();
  await expect(todoToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(todoCol.getByTestId('board-column-count')).toHaveText('1');
  await expect(boardCardById(todoCol, packedId)).toBeHidden();
  await todoToggle.click();
  await expect(boardCardById(todoCol, packedId)).toBeVisible();

  const doingToggle = doingCol.getByTestId('board-column-toggle');
  await doingToggle.focus();
  await page.keyboard.press('Enter');
  await expect(doingToggle).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Space');
  await expect(doingToggle).toHaveAttribute('aria-expanded', 'true');
});
test('keyboard Space picks up, arrows move, Space drops, Escape cancels, with screen reader messages', async ({
  page,
}) => {
  const { wsId, dsId, rows, board } = await openSeededBoard(page, {
    rows: [{ Name: 'Key card', Stage: 'Todo' }],
  });
  const rowId = rowIdNamed(rows, 'Key card');

  const live = board.getByTestId('board-live-region');
  const card = boardCardById(board, rowId);
  const todoCol = boardColumnByLabel(board, 'Todo');
  const doingCol = boardColumnByLabel(board, 'Doing');
  const doneCol = boardColumnByLabel(board, 'Done');

  await card.focus();
  await page.keyboard.press('Space');
  await expect(card).toHaveAttribute('data-picked', 'true');
  await expect(live).toContainText('Picked up card "Key card"');
  await expect(boardCardById(todoCol, rowId)).toHaveCount(1);

  await page.keyboard.press('ArrowRight');
  await expect(live).toContainText('Doing');
  await expect(doingCol).toHaveAttribute('data-drop-target', 'true');
  await expect(boardCardById(todoCol, rowId)).toHaveCount(1);

  await page.keyboard.press('Space');
  await expect(card).toHaveAttribute('data-picked', 'false');
  await expect(boardCardById(doingCol, rowId)).toHaveCount(1);
  await expect(live).toContainText('Dropped card "Key card" in column Doing');
  await expect(card).toBeFocused();
  await expect
    .poll(async () => (await getServerRow(wsId, dsId, rowId)).values['Stage'])
    .toBe('Doing');

  await page.keyboard.press('Space');
  await expect(live).toContainText('Picked up card');
  await page.keyboard.press('ArrowRight');
  await expect(live).toContainText('Done');
  await page.keyboard.press('Escape');
  await expect(card).toHaveAttribute('data-picked', 'false');
  await expect(live).toContainText('Cancelled moving card "Key card"');
  await expect(boardCardById(doingCol, rowId)).toHaveCount(1);
  await expect(boardCardById(doneCol, rowId)).toHaveCount(0);
  await expect
    .poll(async () => (await getServerRow(wsId, dsId, rowId)).values['Stage'])
    .toBe('Doing');
});
test('a failed save returns the card to its column and shows an alert with the reason', async ({
  page,
}) => {
  const wsId = await seedWorkspace();
  const { dsId, rows } = await seedBoardData(wsId, BASE_PROPERTIES, [
    { Name: 'Rollback card', Stage: 'Todo' },
  ]);
  await seedBoardView(wsId, dsId, 'Board', {
    filters: [],
    sorts: [],
    layout: { type: 'board', groupBy: 'Stage' },
  });
  const rowId = rowIdNamed(rows, 'Rollback card');
  const rowPath = `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/rows/${encodeURIComponent(rowId)}`;
  await page.route(`**${rowPath}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    return route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        error: { code: 'write_refused', message: 'Stage change refused by board policy' },
      }),
    });
  });

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchStubUser(page, SUBJECT);
  await chooseWorkspace(page, wsId);
  await openDatabases(page);
  await page.locator('#database-select').selectOption(dsId);
  await applyViewTab(page, 'Board');
  const board = page.getByTestId('database-board');
  await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'ready');

  const todoCol = boardColumnByLabel(board, 'Todo');
  const doingCol = boardColumnByLabel(board, 'Doing');
  await boardCardById(board, rowId).dragTo(doingCol);
  const alert = board
    .getByRole('alert')
    .filter({ hasText: 'Stage change refused by board policy' });
  await expect(alert).toBeVisible();
  await expect(boardCardById(todoCol, rowId)).toHaveCount(1);
  await expect(boardCardById(doingCol, rowId)).toHaveCount(0);
  await expect(todoCol.getByTestId('board-column-count')).toHaveText('1');
  await expect(doingCol.getByTestId('board-column-count')).toHaveText('0');
  expect((await getServerRow(wsId, dsId, rowId)).values['Stage']).toBe('Todo');

  await alert.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(board.getByTestId('cell-save-error')).toHaveCount(0);
});
test('New in a column creates a row with its value, focuses title typing, and never loses typed text', async ({
  page,
}) => {
  const { wsId, dsId, board } = await openSeededBoard(page, {
    rows: [{ Name: 'Existing doing', Stage: 'Doing' }],
  });
  const doingCol = boardColumnByLabel(board, 'Doing');
  await doingCol.getByTestId('board-column-new').click();

  const input = doingCol.getByTestId('board-card-title-input');
  await expect(input).toBeVisible();
  await expect(input).toBeFocused();
  const rowId = must(
    await input.evaluate((el) =>
      el.closest('[data-testid="board-card"]')?.getAttribute('data-row-id'),
    ),
    'new card row id',
  );
  const editingCard = boardCardById(board, rowId);
  await expect
    .poll(async () => (await getServerRow(wsId, dsId, rowId)).values['Stage'])
    .toBe('Doing');

  await input.pressSequentially('Fresh board card');
  await input.press('Enter');
  await expect(editingCard.getByTestId('board-card-title')).toHaveText('Fresh board card');
  await expect(doingCol.getByTestId('board-card-title-input')).toHaveCount(0);
  await expect(doingCol.getByTestId('board-column-count')).toHaveText('2');
  await expect
    .poll(async () => (await getServerRow(wsId, dsId, rowId)).values['Name'])
    .toBe('Fresh board card');

  const longTitle = 'x'.repeat(501);
  await doingCol.getByTestId('board-column-new').click();
  const secondInput = doingCol.getByTestId('board-card-title-input');
  await expect(secondInput).toBeFocused();
  await secondInput.fill(longTitle);
  await secondInput.press('Enter');
  const failureAlert = board.getByTestId('cell-save-error');
  await expect(failureAlert).toContainText('500');
  await expect(failureAlert).toContainText(`You typed: ${longTitle}`);

  await failureAlert.getByRole('button', { name: 'Edit again', exact: true }).click();
  const reopened = doingCol.getByTestId('board-card-title-input');
  await expect(reopened).toHaveValue(longTitle);
  await expect(reopened).toBeFocused();
  await reopened.fill('Recovered title');
  await reopened.press('Enter');
  await expect(doingCol.getByText('Recovered title', { exact: true })).toBeVisible();
  await expect(board.getByTestId('cell-save-error')).toHaveCount(0);
});
test('typed title drafts across board views report on the current board', async ({ page }) => {
  const wsId = await seedWorkspace();
  const { dsId } = await seedBoardData(wsId, BASE_PROPERTIES, [
    { Name: 'Existing card', Stage: 'Todo' },
  ]);
  await seedBoardView(wsId, dsId, 'Draft A', {
    filters: [],
    sorts: [{ prop: 'Name', order: 'asc' }],
    layout: { type: 'board', groupBy: 'Stage' },
  });
  await seedBoardView(wsId, dsId, 'Draft B', {
    filters: [],
    sorts: [{ prop: 'Name', order: 'desc' }],
    layout: { type: 'board', groupBy: 'Stage' },
  });
  await seedBoardView(wsId, dsId, 'Filtered B', {
    filters: [{ prop: 'Stage', op: 'eq', value: 'Doing' }],
    sorts: [],
    layout: { type: 'board', groupBy: 'Stage' },
  });
  const rowsPath = `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/rows`;
  await page.route(`**${rowsPath}/*`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    return route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        error: { code: 'write_refused', message: 'Title save refused on new view' },
      }),
    });
  });
  try {
    const board = await openBoardTab(page, wsId, dsId, 'Draft A');
    const todoCol = boardColumnByLabel(board, 'Todo');
    await todoCol.getByTestId('board-column-new').click();
    const inputA = todoCol.getByTestId('board-card-title-input');
    await expect(inputA).toBeFocused();
    await inputA.pressSequentially('Draft across board views');

    await viewTab(page, 'Draft B').evaluate((el) => {
      if (el instanceof HTMLElement) el.click();
    });
    await expect(viewTab(page, 'Draft B')).toHaveAttribute('aria-selected', 'true');
    await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'ready');
    const inputB = boardColumnByLabel(board, 'Todo').getByTestId('board-card-title-input');
    await expect(inputB).toHaveValue('Draft across board views');
    await inputB.press('Enter');
    const refused = board.getByTestId('cell-save-error');
    await expect(refused).toContainText('Title save refused on new view');
    await expect(refused).toContainText('Draft across board views');
    await refused.getByRole('button', { name: 'Dismiss', exact: true }).click();

    await boardColumnByLabel(board, 'Todo').getByTestId('board-column-new').click();
    const secondInput = boardColumnByLabel(board, 'Todo').getByTestId('board-card-title-input');
    await expect(secondInput).toBeFocused();
    await secondInput.pressSequentially('Draft lost by filter');

    await viewTab(page, 'Filtered B').evaluate((el) => {
      if (el instanceof HTMLElement) el.click();
    });
    await expect(viewTab(page, 'Filtered B')).toHaveAttribute('aria-selected', 'true');
    await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'ready');
    await expect(board.getByTestId('board-card-title-input')).toHaveCount(0);
    const lost = board.getByTestId('cell-save-error');
    await expect(lost).toContainText('Draft lost by filter');
    await expect(lost).toContainText('the row is no longer shown');
  } finally {
    await page.unroute(`**${rowsPath}/*`).catch(() => undefined);
  }
});
test('two quick moves of one card end in the last column in UI and on the server', async ({
  page,
}) => {
  const wsId = await seedWorkspace();
  const { dsId, rows } = await seedBoardData(wsId, BASE_PROPERTIES, [
    { Name: 'Quick card', Stage: 'Todo' },
  ]);
  await seedBoardView(wsId, dsId, 'Board', {
    filters: [],
    sorts: [],
    layout: { type: 'board', groupBy: 'Stage' },
  });
  const rowId = rowIdNamed(rows, 'Quick card');
  const rowPath = `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/rows/${encodeURIComponent(rowId)}`;
  const gates: Array<ReturnType<typeof deferred>> = [];
  const firstPatchSeen = deferred();
  const secondPatchSeen = deferred();
  await page.route(`**${rowPath}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    const gate = deferred();
    gates.push(gate);
    if (gates.length === 1) firstPatchSeen.resolve();
    if (gates.length === 2) secondPatchSeen.resolve();
    await gate.promise;
    return route.continue();
  });

  try {
    const board = await openBoardTab(page, wsId, dsId, 'Board');
    const doingCol = boardColumnByLabel(board, 'Doing');
    const doneCol = boardColumnByLabel(board, 'Done');

    await boardCardById(board, rowId).dragTo(doingCol);
    await firstPatchSeen.promise;
    await expect(boardCardById(doingCol, rowId)).toHaveCount(1);

    await boardCardById(board, rowId).dragTo(doneCol);
    await expect(boardCardById(doneCol, rowId)).toHaveCount(1);
    expect(gates).toHaveLength(1);

    must(gates[0], 'first gate').resolve();
    await secondPatchSeen.promise;
    await expect
      .poll(async () => (await getServerRow(wsId, dsId, rowId)).values['Stage'])
      .toBe('Doing');
    await expect(boardCardById(doneCol, rowId)).toHaveCount(1);

    must(gates[1], 'second gate').resolve();
    await expect
      .poll(async () => (await getServerRow(wsId, dsId, rowId)).values['Stage'])
      .toBe('Done');
    await expect(boardCardById(doneCol, rowId)).toHaveCount(1);
    await expect(board.getByTestId('cell-save-error')).toHaveCount(0);
  } finally {
    for (const gate of gates) gate.resolve();
  }
});
test('board honors an active filter and ignores a late response for a previous view', async ({
  page,
}) => {
  const wsId = await seedWorkspace();
  const { dsId, rows } = await seedBoardData(wsId, BASE_PROPERTIES, [
    { Name: 'Ann one', Stage: 'Todo', Owner: 'Ann' },
    { Name: 'Ann two', Stage: 'Doing', Owner: 'Ann' },
    { Name: 'Bob card', Stage: 'Todo', Owner: 'Bob' },
  ]);
  await seedBoardView(wsId, dsId, 'Ann board', {
    filters: [{ prop: 'Owner', op: 'eq', value: 'Ann' }],
    sorts: [],
    layout: { type: 'board', groupBy: 'Stage' },
  });
  const bobViewId = await seedBoardView(wsId, dsId, 'Bob board', {
    filters: [{ prop: 'Owner', op: 'eq', value: 'Bob' }],
    sorts: [],
    layout: { type: 'board', groupBy: 'Stage' },
  });
  const annOneId = rowIdNamed(rows, 'Ann one');

  const board = await openBoardTab(page, wsId, dsId, 'Ann board');
  await expect(board.getByTestId('board-card')).toHaveCount(2);
  await expect(board.getByTestId('board-total-count')).toHaveText('2');
  await expect(board).not.toContainText('Bob card');

  const annOnePath = `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/rows/${encodeURIComponent(annOneId)}`;
  const moveGate = deferred();
  let holdMove = true;
  await page.route(`**${annOnePath}`, async (route) => {
    if (route.request().method() !== 'PATCH' || !holdMove) return route.continue();
    await moveGate.promise;
    return route.continue();
  });

  await boardCardById(board, annOneId).dragTo(boardColumnByLabel(board, 'Doing'));
  await expect(boardCardById(boardColumnByLabel(board, 'Doing'), annOneId)).toHaveCount(1);
  await expect(board).not.toContainText('Bob card');
  await expect(board.getByTestId('board-card')).toHaveCount(2);
  holdMove = false;
  moveGate.resolve();
  await expect
    .poll(async () => (await getServerRow(wsId, dsId, annOneId)).values['Stage'])
    .toBe('Doing');
  await page.unroute(`**${annOnePath}`);

  const isBobRowsRequest = (url: URL): boolean => {
    if (!url.pathname.endsWith('/rows')) return false;
    return url.searchParams.get('value') === 'Bob' || url.pathname.includes(`/views/${bobViewId}/`);
  };
  const bobSeen = deferred();
  const bobGate = deferred();
  await page.route(isBobRowsRequest, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    bobSeen.resolve();
    await bobGate.promise;
    return route.continue();
  });
  try {
    await viewTab(page, 'Bob board').click();
    await bobSeen.promise;
    await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'loading');
    await expect(board.getByTestId('board-card')).toHaveCount(0);
    await expect(board).not.toContainText('Ann one');

    await viewTab(page, 'Ann board').click();
    await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'ready');
    await expect(board.getByTestId('board-card')).toHaveCount(2);

    const bobResponse = page.waitForResponse(
      (res) => res.request().method() === 'GET' && isBobRowsRequest(new URL(res.url())),
    );
    bobGate.resolve();
    await bobResponse;
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
    await expect(board.getByTestId('board-card')).toHaveCount(2);
    await expect(board.getByTestId('board-total-count')).toHaveText('2');
    await expect(board).toContainText('Ann one');
    await expect(board).not.toContainText('Bob card');
  } finally {
    bobGate.resolve();
  }
});

test('more than 200 rows shows more exist and loads them; narrow screen and dark theme work', async ({
  page,
}) => {
  const values = Array.from({ length: 205 }, (_, i) => ({
    Name: `Bulk card ${i}`,
    Stage: i % 2 === 0 ? 'Todo' : 'Doing',
    Owner: 'Team',
  }));
  const { wsId, dsId, rows, board } = await openSeededBoard(page, { rows: values });
  const firstId = rowIdNamed(rows, 'Bulk card 0');

  await expect(board.getByTestId('board-card')).toHaveCount(200);
  await expect(board.getByTestId('board-total-count')).toHaveText('200');
  await expect(board.getByTestId('board-rows-more')).toHaveText('More rows are available');
  const loadMore = board.getByTestId('board-load-more');
  await expect(loadMore).toBeEnabled();
  await loadMore.click();
  await expect(board.getByTestId('board-card')).toHaveCount(205);
  await expect(board.getByTestId('board-total-count')).toHaveText('205');
  await expect(board.getByTestId('board-rows-more')).toHaveCount(0);
  const countsSum = await board
    .getByTestId('board-column-count')
    .evaluateAll((els) => els.reduce((sum, el) => sum + Number(el.textContent), 0));
  expect(countsSum).toBe(205);

  await page.setViewportSize({ width: 390, height: 800 });
  const card = boardCardById(board, firstId);
  await card.scrollIntoViewIfNeeded();
  const beforeColumn = await card.evaluate(
    (el) => el.closest('[data-testid="board-column"]')?.getAttribute('data-column-label') ?? '',
  );
  const order = ['Todo', 'Doing', 'Done', 'No value'];
  const expectedColumn = must(order[Math.min(order.length - 1, order.indexOf(beforeColumn) + 1)]);
  await card.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Space');
  await expect(boardCardById(boardColumnByLabel(board, expectedColumn), firstId)).toHaveCount(1);
  await expect
    .poll(async () => (await getServerRow(wsId, dsId, firstId)).values['Stage'])
    .toBe(expectedColumn);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );

  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await expect
    .poll(() => card.evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe('rgb(17, 17, 19)');
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  await expect
    .poll(() => card.evaluate((el) => getComputedStyle(el).backgroundColor))
    .toBe('rgb(255, 255, 255)');
});

test('failed move and New from another board view never alert in the current view', async ({
  page,
}) => {
  const wsId = await seedWorkspace();
  const { dsId, rows } = await seedBoardData(wsId, BASE_PROPERTIES, [
    { Name: 'Alpha switch', Stage: 'Todo' },
  ]);
  await seedBoardView(wsId, dsId, 'Switch A', {
    filters: [],
    sorts: [{ prop: 'Name', order: 'asc' }],
    layout: { type: 'board', groupBy: 'Stage' },
  });
  await seedBoardView(wsId, dsId, 'Switch B', {
    filters: [],
    sorts: [{ prop: 'Name', order: 'desc' }],
    layout: { type: 'board', groupBy: 'Stage' },
  });
  const rowId = rowIdNamed(rows, 'Alpha switch');
  const rowPath = `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/rows/${encodeURIComponent(rowId)}`;
  const rowsPath = `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/rows`;
  const patchGate = deferred();
  const createGate = deferred();
  const patchSeen = deferred();
  const createSeen = deferred();
  let refuseMode: 'gated' | 'immediate' = 'gated';

  await page.route(`**${rowPath}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    const mode = refuseMode;
    patchSeen.resolve();
    if (mode === 'gated') await patchGate.promise;
    return route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        error: {
          code: 'write_refused',
          message: mode === 'gated' ? 'Late move refused A' : 'Immediate refusal B',
        },
      }),
    });
  });
  await page.route(`**${rowsPath}`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    createSeen.resolve();
    await createGate.promise;
    return route.fulfill({
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({
        error: { code: 'invalid_body', message: 'Late create refused B' },
      }),
    });
  });

  try {
    const board = await openBoardTab(page, wsId, dsId, 'Switch A');
    await boardCardById(board, rowId).dragTo(boardColumnByLabel(board, 'Doing'));
    await patchSeen.promise;

    await applyViewTab(page, 'Switch B');
    await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'ready');
    await expect(boardCardById(boardColumnByLabel(board, 'Todo'), rowId)).toHaveCount(1);
    await expect(boardCardById(boardColumnByLabel(board, 'Doing'), rowId)).toHaveCount(0);
    patchGate.resolve();
    await expect(board).not.toContainText('Late move refused A');
    await expect(board.getByTestId('cell-save-error')).toHaveCount(0);
    await expect(boardCardById(boardColumnByLabel(board, 'Todo'), rowId)).toHaveCount(1);

    refuseMode = 'immediate';
    await boardCardById(board, rowId).dragTo(boardColumnByLabel(board, 'Done'));
    await expect(board.getByTestId('cell-save-error')).toContainText('Immediate refusal B');

    await applyViewTab(page, 'Switch A');
    await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'ready');
    await expect(board.getByTestId('cell-save-error')).toHaveCount(0);
    await expect(board).not.toContainText('Immediate refusal B');

    await boardColumnByLabel(board, 'Todo').getByTestId('board-column-new').click();
    await createSeen.promise;
    await applyViewTab(page, 'Switch B');
    await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'ready');
    createGate.resolve();
    await expect(board).not.toContainText('Late create refused B');
    await expect(board.getByTestId('board-add-error')).toHaveCount(0);
  } finally {
    patchGate.resolve();
    createGate.resolve();
  }
});

test('non-advancing next page offset shows an error, keeps retry available, and recovers', async ({
  page,
}) => {
  const values = Array.from({ length: 205 }, (_, i) => ({
    Name: `Offset card ${i}`,
    Stage: i % 2 === 0 ? 'Todo' : 'Doing',
  }));
  const { board } = await openSeededBoard(page, { rows: values });
  let poisonOffset = true;
  await page.route(
    (url) => url.pathname.endsWith('/rows') && url.searchParams.get('offset') === '200',
    async (route) => {
      if (!poisonOffset || route.request().method() !== 'GET') return route.continue();
      const upstream = await route.fetch();
      const body: unknown = await upstream.json();
      if (!isRecord(body)) throw new Error('Expected rows page object');
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...body, nextOffset: 200 }),
      });
    },
  );
  try {
    await expect(board.getByTestId('board-card')).toHaveCount(200);
    await expect(board.getByTestId('board-rows-more')).toHaveText('More rows are available');
    await board.getByTestId('board-load-more').click();

    await expect(board.getByTestId('board-load-more-error')).toBeVisible();
    await expect(board.getByTestId('board-load-more-error')).toContainText(
      'invalid next page offset',
    );
    await expect(board.getByTestId('board-rows-more')).toHaveText('More rows are available');
    await expect(board.getByTestId('board-load-more')).toBeEnabled();
    await expect(board.getByTestId('board-load-more')).toHaveText('Load more rows');

    poisonOffset = false;
    await board.getByTestId('board-load-more').click();
    await expect(board.getByTestId('board-card')).toHaveCount(205);
    await expect(board.getByTestId('board-load-more-error')).toHaveCount(0);
    await expect(board.getByTestId('board-rows-more')).toHaveCount(0);
  } finally {
    poisonOffset = false;
  }
});

test('Open as full page shows the PAGE_NOT_OPENED notice when the page cannot be opened', async ({
  page,
}) => {
  const { wsId, board } = await openSeededBoard(page, {
    rows: [{ Name: 'Existing card', Stage: 'Todo' }],
  });
  await boardColumnByLabel(board, 'Todo').getByTestId('board-column-new').click();
  const input = board.getByTestId('board-card-title-input');
  await expect(input).toBeFocused();
  const rowId = must(
    await input.evaluate((el) =>
      el.closest('[data-testid="board-card"]')?.getAttribute('data-row-id'),
    ),
    'new card row id',
  );
  await input.pressSequentially('Unopenable row');
  await input.press('Enter');
  await expect(boardCardById(board, rowId).getByTestId('board-card-title')).toHaveText(
    'Unopenable row',
  );

  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.route(
    (url) => url.pathname === `/v1/workspaces/${encodeURIComponent(wsId)}/pages`,
    async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([]),
      });
    },
  );

  await boardCardById(board, rowId).click();
  const panel = page.getByRole('complementary', { name: 'Open row', exact: true });
  await expect(panel).toBeVisible();
  await page.getByRole('button', { name: 'Open as full page', exact: true }).click();
  await expect(board.getByTestId('board-open-notice')).toHaveText(
    'The row could not be opened as a full page. Try again.',
  );
  await expect(panel).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('local New cards reconcile with Refresh after filter mismatch or server deletion', async ({
  page,
}) => {
  const { wsId, dsId, board } = await openSeededBoard(page, {
    rows: [{ Name: 'Seed todo card', Stage: 'Todo', Owner: 'Team' }],
    filters: [{ prop: 'Stage', op: 'eq', value: 'Todo' }],
  });

  const createCardInTodo = async (title: string): Promise<string> => {
    await boardColumnByLabel(board, 'Todo').getByTestId('board-column-new').click();
    const input = board.getByTestId('board-card-title-input');
    await expect(input).toBeFocused();
    const rowId = must(
      await input.evaluate((el) =>
        el.closest('[data-testid="board-card"]')?.getAttribute('data-row-id'),
      ),
      'local card row id',
    );
    await input.pressSequentially(title);
    await input.press('Enter');
    await expect(boardCardById(board, rowId).getByTestId('board-card-title')).toHaveText(title);
    await expect
      .poll(async () => (await getServerRow(wsId, dsId, rowId)).values['Name'])
      .toBe(title);
    return rowId;
  };

  const mismatchedId = await createCardInTodo('Filter mismatch card');
  await expect(board.getByTestId('board-total-count')).toHaveText('2');
  const rowPath = (rowId: string) =>
    `${apiOrigin}/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/rows/${encodeURIComponent(rowId)}`;

  const patchRes = await fetch(rowPath(mismatchedId), {
    method: 'PATCH',
    headers: AUTH_HEADERS,
    body: JSON.stringify({ values: { Stage: 'Done' } }),
  });
  expect(patchRes.status, 'server PATCH to Done').toBe(200);

  await board.getByTestId('board-refresh-button').click();
  await expect(boardCardById(board, mismatchedId)).toHaveCount(0);
  await expect(board.getByTestId('board-total-count')).toHaveText('1');
  await expect(board).toContainText('Seed todo card');

  const deletedId = await createCardInTodo('Deleted on server');
  await expect(board.getByTestId('board-total-count')).toHaveText('2');
  const delRes = await fetch(rowPath(deletedId), {
    method: 'DELETE',
    headers: { authorization: AUTH_HEADERS.authorization },
  });
  expect(delRes.ok, `DELETE row -> ${delRes.status}`).toBe(true);

  await board.getByTestId('board-refresh-button').click();
  await expect(boardCardById(board, deletedId)).toHaveCount(0);
  await expect(board.getByTestId('board-total-count')).toHaveText('1');
  await expect(board).toContainText('Seed todo card');
});

test('table cell save failing after switching to board never alerts on the board', async ({
  page,
}) => {
  const properties = [
    { name: 'Name', type: 'title' },
    { name: 'Done', type: 'checkbox' },
    { name: 'Stage', type: 'select', config: { options: STAGE_OPTIONS } },
  ];
  const wsId = await seedWorkspace();
  const { dsId, rows } = await seedBoardData(wsId, properties, [
    { Name: 'Table check row', Done: false, Stage: 'Todo' },
  ]);
  const rowId = rowIdNamed(rows, 'Table check row');
  const rowPath = `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/rows/${encodeURIComponent(rowId)}`;
  await seedBoardView(wsId, dsId, 'Table switch board', {
    filters: [],
    sorts: [],
    layout: { type: 'board', groupBy: 'Stage' },
  });

  const patchGate = deferred();
  const patchSeen = deferred();
  await page.route(`**${rowPath}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    patchSeen.resolve();
    await patchGate.promise;
    return route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        error: { code: 'write_refused', message: 'Table cell save refused late' },
      }),
    });
  });

  try {
    await openBoardTab(page, wsId, dsId, 'Table switch board');
    await openPlainTable(page);
    const panel = page.locator('section[aria-label="Databases"]');
    const grid = gridOf(panel);
    await expect(grid).toBeVisible();
    const rowLoc = grid.locator('tbody tr').filter({ hasText: 'Table check row' });
    await setCell(cellIn(rowLoc, 'Done'), true);
    await patchSeen.promise;

    await applyViewTab(page, 'Table switch board');
    const board = page.getByTestId('database-board');
    await expect(board).toBeVisible();
    await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'ready');
    patchGate.resolve();

    await openPlainTable(page);
    const tableAlert = page.getByTestId('cell-save-error');
    await expect(tableAlert).toHaveCount(1);
    await expect(tableAlert).toContainText('Table cell save refused late');

    await applyViewTab(page, 'Table switch board');
    await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'ready');
    await expect(board.getByTestId('cell-save-error')).toHaveCount(0);
    await expect(board).not.toContainText('Table cell save refused late');
    await expect(boardCardById(board, rowId)).toHaveCount(1);
    expect((await getServerRow(wsId, dsId, rowId)).values['Done']).toBe(false);
  } finally {
    patchGate.resolve();
  }
});
