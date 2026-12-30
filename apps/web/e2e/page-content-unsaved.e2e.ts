import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page, Route } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import * as Y from 'yjs';
import {
  chooseWorkspace,
  choosePageOption,
  expectWorkspace,
  pressSave,
  save,
  switchStubUser,
  trashOpenPage,
  workspaceOption,
} from './shell-helpers.ts';

const ALICE = { authorization: 'Bearer stub:alice' };
const UPDATES = /\/v1\/workspaces\/[^/]+\/pages\/[^/]+\/updates/;

interface Seed {
  readonly runId: string;
  readonly wsA: string;
  readonly wsB: string;
  readonly pageA: string;
  readonly pageB: string;
}

async function postForId(
  request: APIRequestContext,
  path: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await request.post(path, { headers: ALICE, data });
  expect(response.status()).toBe(201);
  const body = (await response.json()) as { id: string };
  return body.id;
}

async function seedAndOpen(page: Page, request: APIRequestContext): Promise<Seed> {
  const runId = randomBytes(4).toString('hex');
  const workspace = (name: string) =>
    postForId(request, '/v1/workspaces', { name: `${name} ${runId}`, slug: `${name}-${runId}` });
  const wsA = await workspace('unsaved-a');
  const wsB = await workspace('unsaved-b');
  const pagesPath = `/v1/workspaces/${wsA}/pages`;
  const pageA = await postForId(request, pagesPath, { title: 'Page A', parentId: null });
  const pageB = await postForId(request, pagesPath, { title: 'Page B', parentId: null });
  await page.routeWebSocket(/\/collab/, (ws) => ws.close());
  await page.goto('/');
  return { runId, wsA, wsB, pageA, pageB };
}

function countSaves(page: Page): () => number {
  let saves = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && UPDATES.test(request.url())) saves += 1;
  });
  return () => saves;
}

async function handleSaves(page: Page, handler: (route: Route) => Promise<void>): Promise<void> {
  await page.route(UPDATES, (route) =>
    route.request().method() === 'POST' ? handler(route) : route.fallback(),
  );
}

async function holdSaves(page: Page): Promise<() => void> {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await handleSaves(page, async (route) => {
    await gate;
    await route.continue();
  });
  return release;
}

const nextSave = (page: Page) =>
  page.waitForResponse(
    (response) => response.request().method() === 'POST' && UPDATES.test(response.url()),
  );
const editorOf = (page: Page) => page.locator('[data-testid="content-editor"] .ProseMirror');
const statusOf = (page: Page) => page.getByTestId('content-status');

async function selectWorkspace(page: Page, workspaceId: string): Promise<void> {
  await expect(workspaceOption(page, workspaceId)).toHaveCount(1);
  await chooseWorkspace(page, workspaceId);
  await expectWorkspace(page, workspaceId);
}

async function openPage(page: Page, pageId: string): Promise<void> {
  await page.locator(`#treeitem-${pageId}`).click();
  await expect(page.locator(`#treeitem-${pageId}[aria-selected="true"]`)).toHaveCount(1);
  await expect(editorOf(page)).toBeVisible();
}

async function typeText(page: Page, text: string): Promise<void> {
  await editorOf(page).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text);
  await expect(editorOf(page)).toContainText(text);
}

async function switchUser(page: Page, subject: string): Promise<void> {
  await switchStubUser(page, subject);
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
}

async function expectStored(page: Page, seed: Seed, text: string): Promise<void> {
  await page.reload();
  await selectWorkspace(page, seed.wsA);
  await openPage(page, seed.pageA);
  await expect(editorOf(page)).toContainText(text);
}

async function expectUnloadDialog(page: Page): Promise<void> {
  const [dialog] = await Promise.all([
    page.waitForEvent('dialog'),
    page.close({ runBeforeUnload: true }),
  ]);
  expect(dialog.type()).toBe('beforeunload');
  await dialog.dismiss();
}

/** Waits until nothing is left that the tab has to warn about. */
async function expectGuardReleased(page: Page): Promise<void> {
  await page.waitForFunction(() =>
    window.dispatchEvent(new Event('beforeunload', { cancelable: true })),
  );
}

async function expectNoUnloadDialog(page: Page): Promise<void> {
  let dialogs = 0;
  page.once('dialog', (dialog) => {
    dialogs += 1;
    void dialog.accept();
  });
  await page.reload();
  expect(dialogs).toBe(0);
}

test('text survives switching to another page and back', async ({ page, request }) => {
  const seed = await seedAndOpen(page, request);
  const saves = countSaves(page);
  const text = `page switch ${seed.runId}`;
  await selectWorkspace(page, seed.wsA);
  await openPage(page, seed.pageA);
  await typeText(page, text);
  expect(saves()).toBe(0);
  const saved = nextSave(page);
  await openPage(page, seed.pageB);
  await expect(editorOf(page)).not.toContainText(text);
  await openPage(page, seed.pageA);
  await expect(editorOf(page)).toContainText(text);
  expect((await saved).status()).toBe(201);
  expect(saves()).toBe(1);
  await expectStored(page, seed, text);
});

test('text survives switching the workspace and back', async ({ page, request }) => {
  const seed = await seedAndOpen(page, request);
  const text = `workspace switch ${seed.runId}`;
  await selectWorkspace(page, seed.wsA);
  await openPage(page, seed.pageA);
  await typeText(page, text);
  const saved = nextSave(page);
  await selectWorkspace(page, seed.wsB);
  await expect(editorOf(page)).toHaveCount(0);
  await selectWorkspace(page, seed.wsA);
  await openPage(page, seed.pageA);
  await expect(editorOf(page)).toContainText(text);
  expect((await saved).status()).toBe(201);
  await expectStored(page, seed, text);
});

test('text survives switching the user and back', async ({ page, request }) => {
  const seed = await seedAndOpen(page, request);
  const text = `user switch ${seed.runId}`;
  await selectWorkspace(page, seed.wsA);
  await openPage(page, seed.pageA);
  await typeText(page, text);
  const saved = nextSave(page);
  await switchUser(page, 'bob');
  const response = await saved;
  expect(response.request().headers()['authorization']).toBe('Bearer stub:alice');
  expect(response.status()).toBe(201);
  await expect(editorOf(page)).toHaveCount(0);
  await switchUser(page, 'alice');
  await selectWorkspace(page, seed.wsA);
  await openPage(page, seed.pageA);
  await expect(editorOf(page)).toContainText(text);
  await expectStored(page, seed, text);
});

test('edits typed while a save is held back are kept and shown at once', async ({
  page,
  request,
}) => {
  const seed = await seedAndOpen(page, request);
  const release = await holdSaves(page);
  await selectWorkspace(page, seed.wsA);
  await openPage(page, seed.pageA);
  await typeText(page, 'before save ');
  await pressSave(page);
  await expect(statusOf(page)).toHaveAttribute('data-state', 'saving');
  await typeText(page, 'during save');
  await openPage(page, seed.pageB);
  let releaseLoad: () => void = () => {};
  const loadGate = new Promise<void>((resolve) => {
    releaseLoad = resolve;
  });
  await page.route(UPDATES, async (route) => {
    if (route.request().method() === 'GET') await loadGate;
    await route.fallback();
  });
  await openPage(page, seed.pageA);
  await expect(editorOf(page)).toContainText('before save during save');
  await expect(statusOf(page)).toHaveAttribute('data-state', 'dirty');
  releaseLoad();
  release();
  await expect(statusOf(page)).toHaveText('Saved');
  await expectStored(page, seed, 'before save during save');
});

test('older saved text does not come back when a page with queued text is reopened', async ({
  page,
  request,
}) => {
  const seed = await seedAndOpen(page, request);
  await selectWorkspace(page, seed.wsA);
  await openPage(page, seed.pageA);
  await typeText(page, 'old saved text');
  await save(page);
  const release = await holdSaves(page);
  await editorOf(page).click();
  await page.keyboard.press('Control+A');
  await page.keyboard.type('new queued text');
  await openPage(page, seed.pageB);
  const loaded = page.waitForResponse(
    (response) => response.request().method() === 'GET' && response.url().includes(seed.pageA),
  );
  await openPage(page, seed.pageA);
  await expect(editorOf(page)).toHaveText('new queued text');
  await (await loaded).finished();
  await expect(editorOf(page)).toHaveText('new queued text');
  release();
  await expect(statusOf(page)).toHaveText('Saved');
  await expectStored(page, seed, 'new queued text');
  await expect(editorOf(page)).toHaveText('new queued text');
});

test('nothing is sent when nothing was typed', async ({ page, request }) => {
  const seed = await seedAndOpen(page, request);
  const doc = new Y.Doc();
  const heading = new Y.XmlElement('heading');
  heading.setAttribute('level', '1');
  heading.insert(0, [new Y.XmlText('Only a heading')]);
  doc.getXmlFragment('content').insert(0, [heading]);
  const update = Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');
  doc.destroy();
  const stored = await request.post(`/v1/workspaces/${seed.wsA}/pages/${seed.pageA}/updates`, {
    headers: ALICE,
    data: { update },
  });
  expect(stored.status()).toBe(201);

  const saves = countSaves(page);
  await selectWorkspace(page, seed.wsA);
  await openPage(page, seed.pageA);
  await expect(editorOf(page)).toContainText('Only a heading');
  await editorOf(page).click();
  await page.keyboard.press('ArrowLeft');
  await expect(statusOf(page)).toHaveAttribute('data-state', 'ready');
  await openPage(page, seed.pageB);
  await editorOf(page).click();
  await openPage(page, seed.pageA);
  await expect(statusOf(page)).toHaveAttribute('data-state', 'ready');
  await expectNoUnloadDialog(page);
  expect(saves()).toBe(0);
});

test('the tab warns about unsaved text until it is saved', async ({ page, request }) => {
  const seed = await seedAndOpen(page, request);
  await selectWorkspace(page, seed.wsA);
  await openPage(page, seed.pageA);
  await typeText(page, 'unsaved');
  await expectUnloadDialog(page);
  await save(page);
  await expectNoUnloadDialog(page);
});

test('the tab warns while a save is running, also after its editor closed', async ({
  page,
  request,
}) => {
  const seed = await seedAndOpen(page, request);
  const release = await holdSaves(page);
  await selectWorkspace(page, seed.wsA);
  await openPage(page, seed.pageA);
  await typeText(page, 'running');
  await pressSave(page);
  await expect(statusOf(page)).toHaveText('Saving...');
  await expectUnloadDialog(page);
  await openPage(page, seed.pageB);
  await expectUnloadDialog(page);
  release();
  await expectGuardReleased(page);
  await expectNoUnloadDialog(page);
});

test('the tab warns about a failed save until a retry succeeds', async ({ page, request }) => {
  const seed = await seedAndOpen(page, request);
  let offline = true;
  await handleSaves(page, (route) =>
    offline ? route.fulfill({ status: 503, json: {} }) : route.continue(),
  );
  await selectWorkspace(page, seed.wsA);
  await openPage(page, seed.pageA);
  await typeText(page, 'failed save');
  await openPage(page, seed.pageB);
  await expect(page.getByTestId('pending-content-save-alert')).toBeVisible();
  await expectUnloadDialog(page);
  await openPage(page, seed.pageA);
  await expect(editorOf(page)).toContainText('failed save');
  await expect(statusOf(page)).toHaveAttribute('data-state', 'error');
  await expect(statusOf(page)).toHaveText("Couldn't save");
  offline = false;
  await page.getByRole('button', { name: 'Retry content saves', exact: true }).click();
  await expect(statusOf(page)).toHaveText('Saved');
  await expect(page.getByTestId('pending-content-save-alert')).toHaveCount(0);
  await expectNoUnloadDialog(page);
});

test('the status follows every queued save of a reopened page', async ({ page, request }) => {
  const seed = await seedAndOpen(page, request);
  let respond = (route: Route): Promise<void> => route.fulfill({ status: 503, json: {} });
  await handleSaves(page, (route) => respond(route));
  const alert = page.getByTestId('pending-content-save-alert');
  await selectWorkspace(page, seed.wsA);
  await openPage(page, seed.pageA);
  await typeText(page, 'first ');
  await openPage(page, seed.pageB);
  await expect(alert).toContainText('A content save could not');
  await openPage(page, seed.pageA);
  await typeText(page, 'second');
  await openPage(page, seed.pageB);
  await expect(alert).toContainText('2 content saves could not');
  await openPage(page, seed.pageA);
  await expect(statusOf(page)).toHaveAttribute('data-state', 'error');

  let failSecond: () => void = () => {};
  const secondGate = new Promise<void>((resolve) => {
    failSecond = resolve;
  });
  let attempts = 0;
  respond = async (route) => {
    attempts += 1;
    if (attempts === 1) return route.continue();
    await secondGate;
    return route.fulfill({ status: 503, json: {} });
  };
  const retry = page.getByRole('button', { name: 'Retry content saves', exact: true });
  await retry.click();
  await expect(alert).toContainText('A content save could not');
  await expect(statusOf(page)).toHaveAttribute('data-state', 'dirty');
  failSecond();
  await expect(statusOf(page)).toHaveAttribute('data-state', 'error');
  respond = (route) => route.continue();
  await retry.click();
  await expect(statusOf(page)).toHaveText('Saved');
  await expect(alert).toHaveCount(0);
  await expectStored(page, seed, 'first second');
});

/** Brings a page back from the trash, as `Restore` does. */
async function restore(request: APIRequestContext, pageId: string): Promise<void> {
  const response = await request.post(`/v1/pages/${pageId}/restore`, { headers: ALICE });
  expect(response.status()).toBe(200);
}

test('moving a page with unsaved text to the trash stores the text first', async ({
  page,
  request,
}) => {
  const seed = await seedAndOpen(page, request);
  const saves = countSaves(page);
  await selectWorkspace(page, seed.wsA);
  await openPage(page, seed.pageA);
  // Stops the clock of the page, so that the automatic save cannot start before the trash.
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1_000);
  await typeText(page, 'deleted text');
  await trashOpenPage(page);
  await expect(page.locator(`#treeitem-${seed.pageA}`)).toHaveCount(0);
  await expect(editorOf(page)).toHaveCount(0);
  await expect(page.getByTestId('pending-content-save-alert')).toHaveCount(0);
  await page.clock.resume();
  await expectNoUnloadDialog(page);
  expect(saves()).toBe(1);
  await restore(request, seed.pageA);
  await expectStored(page, seed, 'deleted text');
});

test('a running save is awaited before its page goes to the trash', async ({ page, request }) => {
  const seed = await seedAndOpen(page, request);
  const saves = countSaves(page);
  const release = await holdSaves(page);
  await selectWorkspace(page, seed.wsA);
  await openPage(page, seed.pageA);
  await typeText(page, 'deleted text');
  await pressSave(page);
  await expect(statusOf(page)).toHaveText('Saving...');
  const answered = nextSave(page);
  await choosePageOption(page, 'Move to trash');
  release();
  expect((await answered).status()).toBe(201);
  await expect(editorOf(page)).toHaveCount(0);
  await expectGuardReleased(page);
  await expectNoUnloadDialog(page);
  expect(saves()).toBe(1);
  await restore(request, seed.pageA);
  await expectStored(page, seed, 'deleted text');
});

test('a save that answers after its page went to the trash is kept and can be sent again', async ({
  page,
  request,
}) => {
  const seed = await seedAndOpen(page, request);
  const release = await holdSaves(page);
  await selectWorkspace(page, seed.wsA);
  await openPage(page, seed.pageA);
  await typeText(page, 'deleted text');
  await pressSave(page);
  await expect(statusOf(page)).toHaveText('Saving...');
  // The page does not wait for a hanging save for long.
  await trashOpenPage(page);
  await expect(editorOf(page)).toHaveCount(0);
  const answered = nextSave(page);
  release();
  expect((await answered).status()).toBe(404);
  const alert = page.getByTestId('pending-content-save-alert');
  await expect(alert).toContainText('could not be confirmed');
  await restore(request, seed.pageA);
  await page.getByRole('button', { name: 'Retry content saves', exact: true }).click();
  await expect(alert).toHaveCount(0);
  await expectGuardReleased(page);
  await expectNoUnloadDialog(page);
  await expectStored(page, seed, 'deleted text');
});
