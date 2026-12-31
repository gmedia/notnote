import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';
import { mountHarness, openBoardHarness, rerenderHarness } from './board-harness.ts';
import { expectBoardColumnCardTitles } from './board-cards.ts';
import { addViewTab, applyViewTab, openPlainTable } from './view-tabs.ts';
import {
  chooseWorkspace,
  expectWorkspace,
  openDatabases,
  switchStubUser,
} from './shell-helpers.ts';

const SUBJECT = 'alice';
const AUTH_HEADERS = {
  authorization: `Bearer stub:${SUBJECT}`,
  'content-type': 'application/json',
};

const boardWorkspacesToClean: string[] = [];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStringField(value: unknown, key: string): string {
  if (!isRecord(value)) throw new Error('Expected JSON object response');
  const field = value[key];
  if (typeof field !== 'string' || field === '') throw new Error(`Missing string field: ${key}`);
  return field;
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

async function switchToAlice(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchStubUser(page, SUBJECT);
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  await expect(
    page.locator('[data-state="workspaces-empty"], #workspace-switcher').first(),
  ).toBeVisible();
}

async function selectWorkspace(page: Page, workspaceId: string): Promise<void> {
  const switcher = page.locator('#workspace-switcher');
  await expect(switcher).toBeVisible();
  await chooseWorkspace(page, workspaceId);
  await expectWorkspace(page, workspaceId);
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
  await openDatabases(page);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function seedBoardDatabase(
  wsId: string,
  title: string,
  properties: readonly { readonly name: string; readonly type: string }[],
  rowsValues: readonly Record<string, unknown>[],
): Promise<string> {
  const encWs = encodeURIComponent(wsId);
  const createdDb = await seedPost(`/v1/workspaces/${encWs}/databases`, { title, properties });
  const dsId = readStringField(createdDb, 'dataSourceId');
  for (const values of rowsValues) {
    await seedPost(`/v1/workspaces/${encWs}/data-sources/${encodeURIComponent(dsId)}/rows`, {
      values,
    });
  }
  return dsId;
}

async function mountBoardOnDatabase(
  page: Page,
  props: { readonly workspaceId: string; readonly subject: string },
  dsId: string,
): Promise<void> {
  await openBoardHarness(page);
  await mountHarness(page, props);
  const dbSelect = page.locator('#database-select');
  await expect(dbSelect.locator(`option[value="${dsId}"]`)).toHaveCount(1);
  await dbSelect.selectOption(dsId);
  await expect(dbSelect).toHaveValue(dsId);
  await addViewTab(page, { name: 'Board tab', layout: 'board' });
  await expect(page.getByTestId('board-status')).toHaveAttribute('data-state', 'ready', {
    timeout: 15_000,
  });
}

async function expectLoadingEmptyBoard(
  board: Locator,
  absentTexts: readonly string[],
): Promise<void> {
  await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'loading');
  await expect(board.getByTestId('board-card')).toHaveCount(0);
  await expect(board.getByTestId('board-total-count')).toHaveText('0');
  for (const text of absentTexts) {
    await expect(board).not.toContainText(text);
  }
}

async function expectAbsentGroupOptions(
  groupSelect: Locator,
  names: readonly string[],
): Promise<void> {
  for (const name of names) {
    await expect(groupSelect.locator(`option[value="${name}"]`)).toHaveCount(0);
  }
}

test.afterEach(async () => {
  const workspaceIds = boardWorkspacesToClean.splice(0);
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

test('database board view groups seeded select rows and switches cleanly with table view', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const workspaceName = `ws-board-${runId}`;
  const workspace = await seedPost('/v1/workspaces', {
    name: workspaceName,
    slug: workspaceName,
  });
  const wsId = readStringField(workspace, 'id');
  boardWorkspacesToClean.push(wsId);

  const createdDb = await seedPost(`/v1/workspaces/${encodeURIComponent(wsId)}/databases`, {
    title: 'Sprint Board DB',
    properties: [
      { name: 'Name', type: 'title' },
      { name: 'Stage', type: 'select' },
      { name: 'Owner', type: 'text' },
    ],
  });
  const dsId = readStringField(createdDb, 'dataSourceId');
  const dbId = readStringField(createdDb, 'id');
  expect(dbId).not.toBe('');

  const seedRows = [
    { Name: 'Task A', Stage: 'Todo' },
    { Name: 'Task B', Stage: 'Todo' },
    { Name: 'Task C', Stage: 'Done' },
  ];
  for (const values of seedRows) {
    const rowDto = await seedPost(
      `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/rows`,
      { values },
    );
    expect(readStringField(rowDto, 'id')).not.toBe('');
  }

  await switchToAlice(page);
  await selectWorkspace(page, wsId);

  const panel = page.locator('section[aria-label="Databases"]');
  const dbSelect = panel.locator('#database-select');
  const rowsTable = panel.locator('table[aria-label="Database rows"]');
  await expect(panel).toBeVisible();
  await expect(dbSelect.locator(`option[value="${dsId}"]`)).toHaveCount(1);
  await dbSelect.selectOption(dsId);
  await expect(dbSelect).toHaveValue(dsId);

  await expect(rowsTable).toBeVisible();
  await expect(rowsTable).toContainText('Task A');
  await expect(page.getByTestId('db-error')).toHaveCount(0);

  await addViewTab(page, { name: 'Board tab', layout: 'board', groupBy: 'Stage' });
  const board = page.locator('[data-testid="database-board"]');
  await expect(board).toBeVisible();
  await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'ready', {
    timeout: 15_000,
  });
  await expect(board.getByTestId('board-total-count')).toHaveText('3');

  const groupSelect = board.getByTestId('board-group-select');
  if ((await groupSelect.inputValue()) !== 'Stage') {
    await groupSelect.selectOption('Stage');
  }
  await expect(groupSelect).toHaveValue('Stage');

  const todoCol = page.locator('[data-testid="board-column"][data-column-label="Todo"]');
  const todoCards = page.locator(
    '[data-testid="board-column"][data-column-label="Todo"] [data-testid="board-card"]',
  );
  await expect(todoCol).toHaveCount(1);
  await expect(todoCards).toHaveCount(2);
  await expect(todoCol).toContainText('Task A');
  await expect(todoCol).toContainText('Task B');
  await expect(todoCol.getByTestId('board-column-count')).toHaveText('2');

  const doneCol = page.locator('[data-testid="board-column"][data-column-label="Done"]');
  const doneCards = page.locator(
    '[data-testid="board-column"][data-column-label="Done"] [data-testid="board-card"]',
  );
  await expect(doneCol).toHaveCount(1);
  await expect(doneCards).toHaveCount(1);
  await expect(doneCol).toContainText('Task C');
  await expect(doneCol.getByTestId('board-column-count')).toHaveText('1');
  await expect(board.getByTestId('board-card')).toHaveCount(3);

  await openPlainTable(page);
  await expect(rowsTable).toBeVisible();
  await expect(rowsTable).toContainText('Task A');
  await expect(board).toHaveCount(0);

  await applyViewTab(page, 'Board tab');
  await expect(board).toBeVisible();
  await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'ready', {
    timeout: 15_000,
  });
  await expect(board.getByTestId('board-card')).toHaveCount(3);
  const refreshButton = board.getByTestId('board-refresh-button');
  await expect(refreshButton).toHaveText('Refresh board');
  const rowsPathname = `/v1/workspaces/${encodeURIComponent(wsId)}/data-sources/${encodeURIComponent(dsId)}/rows`;

  const firstRefreshResponse = page.waitForResponse(
    (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === rowsPathname,
  );
  await refreshButton.click();
  expect((await firstRefreshResponse).ok()).toBe(true);
  await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'ready', {
    timeout: 15_000,
  });
  await expect(board.getByTestId('board-card')).toHaveCount(3);
  await expect(board.getByTestId('board-total-count')).toHaveText('3');

  const extraRow = await seedPost(rowsPathname, {
    values: { Name: 'Task D', Stage: 'Done' },
  });
  expect(readStringField(extraRow, 'id')).not.toBe('');
  await expect(board.getByTestId('board-card')).toHaveCount(3);
  await expect(board.getByTestId('board-total-count')).toHaveText('3');

  const reloadAfterAddResponse = page.waitForResponse(
    (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === rowsPathname,
  );
  await refreshButton.click();
  expect((await reloadAfterAddResponse).ok()).toBe(true);
  await expect(board.getByTestId('board-status')).toHaveAttribute('data-state', 'ready', {
    timeout: 15_000,
  });
  await expect(board.getByTestId('board-card')).toHaveCount(4);
  await expect(board.getByTestId('board-total-count')).toHaveText('4');
  await expect(doneCards).toHaveCount(2);
  await expect(doneCol).toContainText('Task D');
  await expect(doneCol.getByTestId('board-column-count')).toHaveText('2');
  await expect(page.getByTestId('db-error')).toHaveCount(0);
});

test('database board never shows prior database cards and excludes number/checkbox group options', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const workspaceName = `ws-board-switch-${runId}`;
  const workspace = await seedPost('/v1/workspaces', {
    name: workspaceName,
    slug: workspaceName,
  });
  const wsId = readStringField(workspace, 'id');
  boardWorkspacesToClean.push(wsId);
  const encWs = encodeURIComponent(wsId);

  const dbA = await seedPost(`/v1/workspaces/${encWs}/databases`, {
    title: `Board A ${runId}`,
    properties: [
      { name: 'Name', type: 'title' },
      { name: 'Stage', type: 'select' },
      { name: 'Owner', type: 'text' },
    ],
  });
  const dsA = readStringField(dbA, 'dataSourceId');
  for (const values of [
    { Name: `Alpha One ${runId}`, Stage: 'Todo' },
    { Name: `Alpha Two ${runId}`, Stage: 'Done' },
  ]) {
    await seedPost(`/v1/workspaces/${encWs}/data-sources/${encodeURIComponent(dsA)}/rows`, {
      values,
    });
  }

  const dbB = await seedPost(`/v1/workspaces/${encWs}/databases`, {
    title: `Board B ${runId}`,
    properties: [
      { name: 'Name', type: 'title' },
      { name: 'Score', type: 'number' },
      { name: 'Done', type: 'checkbox' },
    ],
  });
  const dsB = readStringField(dbB, 'dataSourceId');
  await seedPost(`/v1/workspaces/${encWs}/data-sources/${encodeURIComponent(dsB)}/rows`, {
    values: { Name: `Numeric Only ${runId}`, Score: 5, Done: true },
  });

  await switchToAlice(page);
  await selectWorkspace(page, wsId);

  const panel = page.locator('section[aria-label="Databases"]');
  const dbSelect = panel.locator('#database-select');
  const rowsTable = panel.locator('table[aria-label="Database rows"]');
  const board = page.locator('[data-testid="database-board"]');
  const boardStatus = board.getByTestId('board-status');
  const groupSelect = board.getByTestId('board-group-select');

  await dbSelect.selectOption(dsA);
  await expect(dbSelect).toHaveValue(dsA);
  await expect(rowsTable).toContainText(`Alpha One ${runId}`);
  await addViewTab(page, { name: 'Board tab', layout: 'board', groupBy: 'Stage' });
  await expect(boardStatus).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await expect(board.getByTestId('board-total-count')).toHaveText('2');
  await expect(board.getByTestId('board-card')).toHaveCount(2);
  await expect(board).toContainText(`Alpha One ${runId}`);
  await expect(groupSelect.locator('option[value="Stage"]')).toHaveCount(1);

  await openPlainTable(page);
  await expect(rowsTable).toBeVisible();
  await dbSelect.selectOption(dsB);
  await expect(dbSelect).toHaveValue(dsB);
  await expect(rowsTable).toContainText(`Numeric Only ${runId}`);
  await addViewTab(page, { name: 'Board B tab', layout: 'board', groupBy: 'Done' });
  await openPlainTable(page);

  const rowsBPath = `/v1/workspaces/${encWs}/data-sources/${encodeURIComponent(dsB)}/rows`;
  let releaseRowsB!: () => void;
  const rowsBGate = new Promise<void>((resolve) => {
    releaseRowsB = resolve;
  });
  await page.route(`**${rowsBPath}`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await rowsBGate;
    return route.continue();
  });
  const boardBResponse = page.waitForResponse(
    (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === rowsBPath,
  );
  try {
    await applyViewTab(page, 'Board B tab');
    await expect(board).toBeVisible();
    await expect(boardStatus).toHaveAttribute('data-state', 'loading');
    await expect(board.getByTestId('board-card')).toHaveCount(0);
    await expect(board.getByTestId('board-total-count')).toHaveText('0');
    await expect(board).not.toContainText(`Alpha One ${runId}`);
    await expect(board).not.toContainText(`Alpha Two ${runId}`);
    await expect(groupSelect.locator('option')).toHaveText(['Name', 'Done']);
  } finally {
    releaseRowsB();
  }
  expect((await boardBResponse).ok()).toBe(true);
  await expect(boardStatus).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await expect(board.getByTestId('board-total-count')).toHaveText('1');
  await expect(board.getByTestId('board-card')).toHaveCount(1);
  await expect(board).toContainText(`Numeric Only ${runId}`);
  await expect(board).not.toContainText(`Alpha One ${runId}`);
  await expect(groupSelect.locator('option')).toHaveText(['Name', 'Done']);
  await expect(groupSelect.locator('option[value="Score"]')).toHaveCount(0);
  await expect(groupSelect.locator('option[value="Done"]')).toHaveCount(1);
  await page.unroute(`**${rowsBPath}`);

  await dbSelect.selectOption(dsA);
  await expect(dbSelect).toHaveValue(dsA);
  await expect(boardStatus).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await expect(board.getByTestId('board-total-count')).toHaveText('2');
  await expect(board.getByTestId('board-card')).toHaveCount(2);
  await expect(board).toContainText(`Alpha One ${runId}`);
  await expect(groupSelect.locator('option[value="Stage"]')).toHaveCount(1);
  await expect(page.getByTestId('db-error')).toHaveCount(0);
});

test('database board clears prior subject rows immediately and across delayed subject responses', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const workspaceName = `ws-board-subject-${runId}`;
  const workspace = await seedPost('/v1/workspaces', {
    name: workspaceName,
    slug: workspaceName,
  });
  const wsId = readStringField(workspace, 'id');
  boardWorkspacesToClean.push(wsId);
  const encWs = encodeURIComponent(wsId);

  const dsId = await seedBoardDatabase(
    wsId,
    `Subject DB ${runId}`,
    [
      { name: 'Name', type: 'title' },
      { name: 'Stage', type: 'select' },
      { name: 'Owner', type: 'text' },
    ],
    [
      { Name: 'Alice Secret Card One', Stage: 'Todo' },
      { Name: 'Alice Secret Card Two', Stage: 'Todo' },
    ],
  );

  const dbsPath = `/v1/workspaces/${encWs}/databases`;
  const listRes = await fetch(`${apiOrigin}${dbsPath}`, {
    headers: { authorization: `Bearer stub:${SUBJECT}` },
  });
  expect(listRes.status).toBe(200);
  const databasesBody: unknown = await listRes.json();

  const rowsPath = `/v1/workspaces/${encWs}/data-sources/${encodeURIComponent(dsId)}/rows`;
  const bobDbsGate = deferred();
  const bobRowsGate = deferred();
  const bobDbsSeen = deferred();
  const bobRowsSeen = deferred();
  const bobRowValues = [
    {
      id: randomUUID(),
      pageId: randomUUID(),
      values: { Name: 'Bob Private Card', Stage: 'Doing' },
    },
  ];

  await page.route(`**${dbsPath}`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    if (route.request().headers()['authorization'] !== 'Bearer stub:bob') {
      return route.continue();
    }
    bobDbsSeen.resolve();
    await bobDbsGate.promise;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(databasesBody),
    });
  });
  await page.route(`**${rowsPath}`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    if (route.request().headers()['authorization'] !== 'Bearer stub:bob') {
      return route.continue();
    }
    bobRowsSeen.resolve();
    await bobRowsGate.promise;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ rows: bobRowValues }),
    });
  });

  try {
    await mountBoardOnDatabase(page, { workspaceId: wsId, subject: 'alice' }, dsId);
    const board = page.locator('[data-testid="database-board"]');
    const boardStatus = board.getByTestId('board-status');
    const groupSelect = board.getByTestId('board-group-select');

    await expect(board.getByTestId('board-total-count')).toHaveText('2');
    await expect(board.getByTestId('board-card')).toHaveCount(2);
    await expect(board).toContainText('Alice Secret Card One');
    await expect(board).toContainText('Alice Secret Card Two');

    const immediate = await rerenderHarness(page, { workspaceId: wsId, subject: 'bob' });
    expect(immediate.cards).toEqual([]);
    expect(immediate.total).toBe('0');
    expect(immediate.status).toBe('loading');
    expect(immediate.options).toEqual(['']);
    expect(immediate.text).not.toContain('Alice Secret Card One');
    expect(immediate.text).not.toContain('Alice Secret Card Two');

    await bobDbsSeen.promise;
    await expectLoadingEmptyBoard(board, ['Alice Secret Card One']);
    await expect(groupSelect.locator('option')).toHaveText(['None (ungrouped)']);

    bobDbsGate.resolve();
    await bobRowsSeen.promise;
    await expectLoadingEmptyBoard(board, [
      'Alice Secret Card One',
      'Alice Secret Card Two',
      'Bob Private Card',
    ]);

    bobRowsGate.resolve();
    await expect(boardStatus).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
    await expect(board.getByTestId('board-card')).toHaveCount(1);
    await expect(board.getByTestId('board-total-count')).toHaveText('1');
    await expect(board).toContainText('Bob Private Card');
    await expect(board).not.toContainText('Alice Secret Card One');
    await expect(board).not.toContainText('Alice Secret Card Two');
    await expect(groupSelect.locator('option[value="Stage"]')).toHaveCount(1);
    await groupSelect.selectOption('Stage');
    const doingCol = page.locator('[data-testid="board-column"][data-column-label="Doing"]');
    await expect(doingCol).toHaveCount(1);
    await expect(doingCol.getByTestId('board-card')).toHaveCount(1);
    await expect(doingCol).toContainText('Bob Private Card');
  } finally {
    bobDbsGate.resolve();
    bobRowsGate.resolve();
  }
});

test('database board scopes database metadata and title prop across delayed workspace switch', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const wsAName = `ws-board-a-${runId}`;
  const wsBName = `ws-board-b-${runId}`;
  const wsA = await seedPost('/v1/workspaces', { name: wsAName, slug: wsAName });
  const wsB = await seedPost('/v1/workspaces', { name: wsBName, slug: wsBName });
  const wsAId = readStringField(wsA, 'id');
  const wsBId = readStringField(wsB, 'id');
  boardWorkspacesToClean.push(wsAId, wsBId);
  const encWsB = encodeURIComponent(wsBId);
  const dsA = await seedBoardDatabase(
    wsAId,
    `Workspace A DB ${runId}`,
    [
      { name: 'ATitle', type: 'title' },
      { name: 'AStage', type: 'select' },
      { name: 'AOwner', type: 'text' },
    ],
    [
      { ATitle: 'A Workspace Card One', AStage: 'A Todo', AOwner: 'Ann' },
      { ATitle: 'A Workspace Card Two', AStage: 'A Todo', AOwner: 'Al' },
    ],
  );
  const dsB = await seedBoardDatabase(
    wsBId,
    `Workspace B DB ${runId}`,
    [
      { name: 'BTitle', type: 'title' },
      { name: 'BStage', type: 'select' },
      { name: 'BCount', type: 'number' },
    ],
    [{ BTitle: 'B Workspace Card One', BStage: 'B Doing', BCount: 3 }],
  );

  const dbsBPath = `/v1/workspaces/${encWsB}/databases`;
  const rowsBPath = `/v1/workspaces/${encWsB}/data-sources/${encodeURIComponent(dsB)}/rows`;
  const wsBDbsGate = deferred();
  const wsBDbsSeen = deferred();
  const wsBRowsGate = deferred();

  await page.route(`**${dbsBPath}`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    wsBDbsSeen.resolve();
    await wsBDbsGate.promise;
    return route.continue();
  });
  await page.route(`**${rowsBPath}`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await wsBRowsGate.promise;
    return route.continue();
  });

  const aTexts = ['A Workspace Card One', 'A Workspace Card Two'];
  const aGroupNames = ['ATitle', 'AStage', 'AOwner'];

  try {
    await mountBoardOnDatabase(page, { workspaceId: wsAId, subject: 'alice' }, dsA);
    const dbSelect = page.locator('#database-select');
    const board = page.locator('[data-testid="database-board"]');
    const boardStatus = board.getByTestId('board-status');
    const groupSelect = board.getByTestId('board-group-select');

    await expect(board.getByTestId('board-total-count')).toHaveText('2');
    await expect(board.getByTestId('board-card')).toHaveCount(2);
    await expect(groupSelect.locator('option[value="AStage"]')).toHaveCount(1);
    await groupSelect.selectOption('AStage');
    await expect(groupSelect).toHaveValue('AStage');
    await expect(groupSelect.locator('option[value="AOwner"]')).toHaveCount(1);
    await expect(
      page.locator('[data-testid="board-column"][data-column-label="A Todo"]'),
    ).toHaveCount(1);
    await expect(board).toContainText('A Workspace Card One');

    const dbsBResponsePromise = page.waitForResponse(
      (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === dbsBPath,
    );
    const immediate = await rerenderHarness(page, { workspaceId: wsBId, subject: 'alice' });
    expect(immediate.cards).toEqual([]);
    expect(immediate.total).toBe('0');
    expect(immediate.status).toBe('loading');
    expect(immediate.options).toEqual(['']);
    expect(immediate.dbOptions).toEqual(['']);
    expect(immediate.text).not.toContain('A Workspace Card One');

    await wsBDbsSeen.promise;
    await expectLoadingEmptyBoard(board, aTexts);
    await expect(groupSelect.locator('option')).toHaveText(['None (ungrouped)']);
    await expectAbsentGroupOptions(groupSelect, aGroupNames);
    await expect(dbSelect.locator('option')).toHaveText(['Select a database']);

    wsBDbsGate.resolve();
    expect((await dbsBResponsePromise).ok()).toBe(true);
    await expect(dbSelect.locator(`option[value="${dsB}"]`)).toHaveCount(1);
    await expect(dbSelect.locator(`option[value="${dsA}"]`)).toHaveCount(0);
    await expect(groupSelect.locator('option')).toHaveText(['None (ungrouped)']);
    await expectAbsentGroupOptions(groupSelect, aGroupNames);

    const rowsBResponsePromise = page.waitForResponse(
      (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === rowsBPath,
    );
    await dbSelect.selectOption(dsB);
    await expect(dbSelect).toHaveValue(dsB);
    await expectLoadingEmptyBoard(board, aTexts);
    await expect(groupSelect.locator('option')).toHaveText(['BTitle', 'BStage']);
    await expectAbsentGroupOptions(groupSelect, ['BCount', ...aGroupNames]);

    wsBRowsGate.resolve();
    expect((await rowsBResponsePromise).ok()).toBe(true);
    await expect(boardStatus).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
    await expect(board.getByTestId('board-card')).toHaveCount(1);
    await expect(board.getByTestId('board-total-count')).toHaveText('1');
    await expectBoardColumnCardTitles(board, 'B Doing', ['B Workspace Card One']);
    await expect(board).not.toContainText('A Workspace Card One');
    await expect(groupSelect.locator('option')).toHaveText(['BTitle', 'BStage']);
    await groupSelect.selectOption('BStage');
    const doingCol = page.locator('[data-testid="board-column"][data-column-label="B Doing"]');
    await expect(doingCol).toHaveCount(1);
    await expect(doingCol.getByTestId('board-card')).toHaveCount(1);
    await expect(doingCol).toContainText('B Workspace Card One');
    await expect(doingCol.getByTestId('board-column-count')).toHaveText('1');
  } finally {
    wsBDbsGate.resolve();
    wsBRowsGate.resolve();
  }
});
