import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { pgAdminUrl } from './stack-config.ts';
import {
  closeDialog,
  expectPageOptionDisabled,
  openDatabases,
  openSearch,
  switchStubUser,
} from './shell-helpers.ts';

const LIMIT_MS = 10_000;
const COLLAB = /\/collab\?/;
/** Only the periodic checks ask for updates after the greatest possible number. */
const ACCESS_CHECK = /\/updates\?afterSeq=9223372036854775807&/;

interface Workspace {
  readonly path: string;
  readonly bob: string;
  post(path: string, data: Record<string, unknown>): Promise<Record<string, string>>;
  /** Sets bob's level on a page or database, for example `pages/<id>`. */
  setBobsLevel(resource: string, level: string): Promise<void>;
}

interface Seed {
  readonly title: string;
  readonly parentId: string;
  readonly pageId: string;
  setBobsLevel(level: string): Promise<void>;
}

const editorOf = (page: Page) => page.locator('[data-testid="content-editor"] .ProseMirror');
const results = (page: Page) => page.getByTestId('page-search-results');
const grantRows = (page: Page) => page.getByTestId('page-grant-row');

/**
 * Autosave turns to HTTP when live sync does not confirm. These requests never arrive, so that the
 * typed text stays unconfirmed. Returns how many saves the server has answered.
 */
async function holdHttpSaves(page: Page): Promise<() => number> {
  let answered = 0;
  page.on('response', (response) => {
    const sent = response.request();
    if (sent.method() === 'POST' && sent.url().includes('/updates')) answered += 1;
  });
  await page.route(/\/updates$/, (route) =>
    route.request().method() === 'POST' ? undefined : route.fallback(),
  );
  return () => answered;
}

/** A workspace of another user in which bob is a member. */
async function createWorkspace(request: APIRequestContext): Promise<Workspace> {
  // A UUID subject is used as the user id.
  const bob = randomUUID();
  // Another suite expects that alice has no workspace, so every test here has its own owner.
  const owner = `revoked-${randomBytes(4).toString('hex')}`;
  const headers = { authorization: `Bearer stub:${owner}` };
  const post = async (path: string, data: Record<string, unknown>) => {
    const response = await request.post(path, { headers, data });
    expect(response.status()).toBe(201);
    return (await response.json()) as Record<string, string>;
  };
  const { id: workspaceId } = await post('/v1/workspaces', { name: owner, slug: owner });
  const path = `/v1/workspaces/${workspaceId}`;
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    await pool.query('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
      bob,
      bob,
      'Bob',
    ]);
    await pool.query('INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)', [
      workspaceId,
      bob,
    ]);
  } finally {
    await pool.end();
  }
  const setBobsLevel = async (resource: string, level: string): Promise<void> => {
    const url = `${path}/${resource}/grants/${bob}`;
    const response = await request.put(url, { headers, data: { level } });
    expect(response.status()).toBe(200);
  };
  return { path, bob, post, setBobsLevel };
}

async function signInAsBob(page: Page, { bob }: Workspace): Promise<void> {
  await page.goto('/');
  await switchStubUser(page, bob);
  await expect(page.locator('[role="tree"]')).toBeVisible();
}

/** Bob opens a page with its breadcrumbs, grants and a search result. */
async function openAsBob(page: Page, request: APIRequestContext): Promise<Seed> {
  const workspace = await createWorkspace(request);
  const runId = randomBytes(4).toString('hex');
  const title = `Secret plan ${runId}`;
  const pagesPath = `${workspace.path}/pages`;
  const { id: parentId = '' } = await workspace.post(pagesPath, {
    title: `Open ${runId}`,
    parentId: null,
  });
  const { id: pageId = '' } = await workspace.post(pagesPath, { title, parentId });
  const setBobsLevel = (level: string) => workspace.setBobsLevel(`pages/${pageId}`, level);
  await setBobsLevel('manage');

  await signInAsBob(page, workspace);
  const parent = page.locator(`#treeitem-${parentId}`);
  await parent.getByRole('button', { name: 'Expand node', exact: true }).click();
  await page.locator(`#treeitem-${pageId}`).click();
  await expect(editorOf(page)).toBeVisible();
  await expect(page.getByTestId('breadcrumb-current')).toHaveText(title);
  await expect(grantRows(page)).toHaveCount(1);
  await openSearch(page);
  await page.getByTestId('page-search-input').fill('Secret plan');
  await page.getByTestId('page-search-input').press('Enter');
  await expect(results(page)).toContainText(title);
  await closeDialog(page);
  return { title, parentId, pageId, setBobsLevel };
}

async function typeText(page: Page, text: string): Promise<void> {
  await editorOf(page).click();
  await page.keyboard.type(text);
  await expect(editorOf(page)).toContainText(text);
}

/** Resolves with the time from the answer to the revocation until no trace is on the screen. */
async function revokeAndMeasure(page: Page, seed: Seed, body: string): Promise<number> {
  await seed.setBobsLevel('none');
  const revokedAt = Date.now();
  await page.waitForFunction(
    ([title, text]) => {
      const values = [...document.querySelectorAll('input')].map((input) => input.value);
      const shown = [document.body.textContent ?? '', ...values].join('\n');
      return !shown.includes(title) && !shown.includes(text);
    },
    [seed.title, body] as const,
    { polling: 50, timeout: 30_000 },
  );
  const elapsed = Date.now() - revokedAt;
  await expect(editorOf(page)).toHaveCount(0);
  await expect(page.getByTestId('page-breadcrumbs')).toHaveCount(0);
  await expect(grantRows(page)).toHaveCount(0);
  await expect(results(page)).toHaveText('');
  await expect(page.locator('[data-state="page-access-ended"]')).toBeVisible();
  await expect(page.locator(`#treeitem-${seed.parentId}`)).toBeVisible();
  await expect(page.locator(`#treeitem-${seed.pageId}`)).toHaveCount(0);
  return elapsed;
}

test('with collaboration: a revoked page is gone within 10 seconds', async ({ page, request }) => {
  let closeCode: number | undefined;
  await page.routeWebSocket(COLLAB, (ws) => {
    const server = ws.connectToServer();
    server.onClose((code, reason) => {
      closeCode = code;
      void ws.close({ ...(code === undefined ? {} : { code }), ...(reason ? { reason } : {}) });
    });
  });
  // The periodic checks fail until the server closed the socket, so 4403 must start the check.
  await page.route(ACCESS_CHECK, (route) =>
    closeCode === 4403 ? route.continue() : route.abort(),
  );
  const seed = await openAsBob(page, request);
  await expect(page.getByTestId('collab-status')).toHaveText('Live sync');
  await typeText(page, 'Shared body');

  const elapsed = await revokeAndMeasure(page, seed, 'Shared body');
  console.log(`revocation with collaboration: ${elapsed} ms`);
  expect(closeCode).toBe(4403);
  expect(elapsed).toBeLessThan(LIMIT_MS);
});

test('with collaboration: text that the server confirmed causes no alert', async ({
  page,
  request,
}) => {
  let answers = 0;
  await page.routeWebSocket(COLLAB, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      if (typeof message !== 'string' && message[0] === 1) answers += 1;
      ws.send(message);
    });
  });
  const seed = await openAsBob(page, request);
  await expect(page.getByTestId('collab-status')).toHaveText('Live sync');
  const before = answers;
  await typeText(page, 'Confirmed body');
  await expect.poll(() => answers, { timeout: 5_000 }).toBeGreaterThan(before);

  await revokeAndMeasure(page, seed, 'Confirmed body');
  await expect(page.getByTestId('pending-content-save-alert')).toHaveCount(0);
});

test('with collaboration: text that did not reach the server is held and reported', async ({
  page,
  request,
}) => {
  let isCut = false;
  await page.routeWebSocket(COLLAB, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      if (!isCut) server.send(message);
    });
  });
  const saves = await holdHttpSaves(page);
  const seed = await openAsBob(page, request);
  await expect(page.getByTestId('collab-status')).toHaveText('Live sync');
  isCut = true;
  await typeText(page, 'Unconfirmed body');

  await revokeAndMeasure(page, seed, 'Unconfirmed body');
  await expect(page.getByTestId('pending-content-save-alert')).toContainText(
    'may not have been saved',
  );
  expect(saves()).toBe(0);
});

test('a revoked database row leaves the database panel too', async ({ page, request }) => {
  const workspace = await createWorkspace(request);
  const { id: databaseId = '', dataSourceId = '' } = await workspace.post(
    `${workspace.path}/databases`,
    {
      title: 'Budget',
      properties: [
        { name: 'Name', type: 'title' },
        { name: 'Note', type: 'text' },
      ],
    },
  );
  const values = { Name: 'Secret row', Note: 'Secret cell' };
  await workspace.post(`${workspace.path}/data-sources/${dataSourceId}/rows`, { values });
  // Rows are not listed in the page tree, so the workspace needs a page of its own for one.
  await workspace.post(`${workspace.path}/pages`, { title: 'Front page', parentId: null });
  await signInAsBob(page, workspace);
  await openDatabases(page);
  await page.locator('#database-select').selectOption(dataSourceId);
  await expect(page.locator('body')).toContainText('Secret cell');
  // Rows are not in the page tree. Search opens them.
  await openSearch(page);
  await page.getByTestId('page-search-input').fill('Secret row');
  await page.getByTestId('page-search-input').press('Enter');
  await results(page).getByRole('button', { name: 'Secret row' }).click();
  await expect(editorOf(page)).toBeVisible();

  await workspace.setBobsLevel(`databases/${databaseId}`, 'none');
  const revokedAt = Date.now();
  await expect(page.locator('body')).not.toContainText(/Secret (row|cell)/, { timeout: 30_000 });
  const elapsed = Date.now() - revokedAt;
  console.log(`revocation of a database row: ${elapsed} ms`);
  expect(elapsed).toBeLessThan(LIMIT_MS);
  await expect(page.locator('[data-state="page-access-ended"]')).toBeVisible();
});

test('a row that could not be saved is reported although the database panel restarted', async ({
  page,
  request,
}) => {
  const workspace = await createWorkspace(request);
  const { dataSourceId = '' } = await workspace.post(`${workspace.path}/databases`, {
    title: 'Budget',
    properties: [{ name: 'Name', type: 'title' }],
  });
  const { id: pageId = '' } = await workspace.post(`${workspace.path}/pages`, {
    title: 'Secret plan',
    parentId: null,
  });
  let failSave: () => void = () => {};
  const mayFail = new Promise<void>((resolve) => (failSave = resolve));
  await page.route(`**/data-sources/${dataSourceId}/rows`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await mayFail;
    return route.fulfill({ status: 500, json: { error: { code: 'internal', message: 'Down' } } });
  });
  await signInAsBob(page, workspace);
  await openDatabases(page);
  await page.locator('#database-select').selectOption(dataSourceId);
  // The panel is hidden while a page is shown.
  const newRow = page.getByRole('button', { name: 'New', exact: true, includeHidden: true });
  await newRow.click();
  await expect(newRow).toBeDisabled();
  await page.locator(`#treeitem-${pageId}`).click();
  await expect(editorOf(page)).toBeVisible();

  await workspace.setBobsLevel(`pages/${pageId}`, 'none');
  await expect(page.locator('[data-state="page-access-ended"]')).toBeVisible();
  await expect(newRow).toBeEnabled();
  await expect(page.getByTestId('db-rows-count')).toHaveText('0');
  const alert = page.getByTestId('lost-database-change-alert');
  await expect(alert).toHaveCount(0);
  failSave();
  await expect(alert).toContainText('may not have been saved');
  await alert.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(alert).toHaveCount(0);

  // The panel shows failures of its own changes itself.
  await page.locator(`[data-data-source-id="${dataSourceId}"]`).click();
  await newRow.click();
  await expect(page.getByTestId('db-error')).toHaveText('Down');
  await expect(alert).toHaveCount(0);
});

test('without collaboration: a revoked page is gone within 10 seconds, unsaved text is reported', async ({
  page,
  request,
}) => {
  await page.routeWebSocket(COLLAB, (ws) => ws.close());
  const saves = await holdHttpSaves(page);
  const seed = await openAsBob(page, request);
  await typeText(page, 'Unsaved body');

  const elapsed = await revokeAndMeasure(page, seed, 'Unsaved body');
  console.log(`revocation without collaboration: ${elapsed} ms`);
  expect(elapsed).toBeLessThan(LIMIT_MS);
  await expect(page.getByTestId('pending-content-save-alert')).toContainText(
    'may not have been saved',
  );
  expect(saves()).toBe(0);
});

test('a user who may still read keeps the page, read-only', async ({ page, request }) => {
  const seed = await openAsBob(page, request);
  await expect(page.getByTestId('collab-status')).toHaveText('Live sync');
  await typeText(page, 'Still readable');
  await seed.setBobsLevel('read');

  await expect(page.getByTestId('content-read-only')).toBeVisible();
  await expect(editorOf(page)).toHaveAttribute('contenteditable', 'false');
  await expect(editorOf(page)).toContainText('Still readable');
  await expectPageOptionDisabled(page, 'Undo');
  await expect(page.getByTestId('block-handle')).toHaveCount(0);
  await expect(grantRows(page)).toHaveCount(0);
  await expect(page.locator('[data-state="page-access-ended"]')).toHaveCount(0);

  await seed.setBobsLevel('none');
  await expect(editorOf(page)).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('Still readable');
});
