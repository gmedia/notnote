import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';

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
  await page.getByLabel('Stub user subject').fill(SUBJECT);
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  await expect(
    page.locator('[data-state="workspaces-empty"], #workspace-switcher').first(),
  ).toBeVisible();
}

async function selectWorkspace(page: Page, workspaceId: string): Promise<void> {
  const switcher = page.locator('#workspace-switcher');
  await expect(switcher).toBeVisible();
  await switcher.selectOption(workspaceId);
  await expect(switcher).toHaveValue(workspaceId);
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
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

  await page.getByRole('button', { name: 'Board view', exact: true }).click();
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

  await page.getByRole('button', { name: 'Table view', exact: true }).click();
  await expect(rowsTable).toBeVisible();
  await expect(rowsTable).toContainText('Task A');
  await expect(board).toHaveCount(0);

  await page.getByRole('button', { name: 'Board view', exact: true }).click();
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
  await page.getByRole('button', { name: 'Board view', exact: true }).click();
  await expect(boardStatus).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await expect(board.getByTestId('board-total-count')).toHaveText('2');
  await expect(board.getByTestId('board-card')).toHaveCount(2);
  await expect(board).toContainText(`Alpha One ${runId}`);
  await expect(groupSelect.locator('option[value="Stage"]')).toHaveCount(1);

  await page.getByRole('button', { name: 'Table view', exact: true }).click();
  await expect(rowsTable).toBeVisible();
  await dbSelect.selectOption(dsB);
  await expect(dbSelect).toHaveValue(dsB);
  await expect(rowsTable).toContainText(`Numeric Only ${runId}`);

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
    await page.getByRole('button', { name: 'Board view', exact: true }).click();
    await expect(board).toBeVisible();
    await expect(boardStatus).toHaveAttribute('data-state', 'loading');
    await expect(board.getByTestId('board-card')).toHaveCount(0);
    await expect(board.getByTestId('board-total-count')).toHaveText('0');
    await expect(board).not.toContainText(`Alpha One ${runId}`);
    await expect(board).not.toContainText(`Alpha Two ${runId}`);
    await expect(groupSelect.locator('option')).toHaveText(['Name']);
  } finally {
    releaseRowsB();
  }
  expect((await boardBResponse).ok()).toBe(true);
  await expect(boardStatus).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await expect(board.getByTestId('board-total-count')).toHaveText('1');
  await expect(board.getByTestId('board-card')).toHaveCount(1);
  await expect(board).toContainText(`Numeric Only ${runId}`);
  await expect(board).not.toContainText(`Alpha One ${runId}`);
  await expect(groupSelect.locator('option')).toHaveText(['Name']);
  await expect(groupSelect.locator('option[value="Score"]')).toHaveCount(0);
  await expect(groupSelect.locator('option[value="Done"]')).toHaveCount(0);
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
