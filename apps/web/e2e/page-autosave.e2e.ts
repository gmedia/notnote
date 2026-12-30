import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page, Route } from '@playwright/test';
import * as Y from 'yjs';
import { addMember, editorOf, openSeeded, removeWorkspace, seedPage } from './editor-harness.ts';
import type { SeededPage } from './editor-harness.ts';
import { pressSave, save } from './shell-helpers.ts';

const UPDATES = /\/v1\/workspaces\/[^/]+\/pages\/[^/]+\/updates/;
const OFFLINE_TEXT = 'Offline - changes are kept in this tab';

let seed: SeededPage;

test.beforeEach(async ({ request }) => {
  seed = await seedPage(request);
});
test.afterEach(() => removeWorkspace(seed));

const statusOf = (page: Page) => page.getByTestId('content-status');
const alertOf = (page: Page) => page.getByTestId('pending-content-save-alert');

async function storedText(request: APIRequestContext): Promise<string> {
  const response = await request.get(`${seed.updatesPath}?limit=500`, {
    headers: { authorization: `Bearer stub:${seed.owner}` },
  });
  expect(response.status()).toBe(200);
  const { updates } = (await response.json()) as { updates: { update: string }[] };
  const doc = new Y.Doc();
  for (const { update } of updates) Y.applyUpdate(doc, Buffer.from(update, 'base64'));
  const text = doc.getXmlFragment('content').toString();
  doc.destroy();
  return text;
}

/** The server without collaboration: every socket closes, so only HTTP stores anything. */
const withoutLiveSync = (page: Page) => page.routeWebSocket(/\/collab/, (ws) => ws.close());

/** Counts the content saves that the page sends over HTTP. */
function countSaves(page: Page): () => number {
  let saves = 0;
  page.on('request', (sent) => {
    if (sent.method() === 'POST' && UPDATES.test(sent.url())) saves += 1;
  });
  return () => saves;
}

async function handleSaves(page: Page, handler: (route: Route) => Promise<void>): Promise<void> {
  await page.route(UPDATES, (route) =>
    route.request().method() === 'POST' ? handler(route) : route.fallback(),
  );
}

async function openPage(page: Page): Promise<void> {
  await openSeeded(page, seed);
  await expect(statusOf(page)).toHaveAttribute('data-state', 'ready');
  await expect(editorOf(page)).toHaveAttribute('contenteditable', 'true');
}

async function typeText(page: Page, text: string): Promise<void> {
  await editorOf(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(text);
}

async function expectAfterReload(page: Page, text: string): Promise<void> {
  await page.reload();
  await openSeeded(page, seed);
  await expect(editorOf(page)).toContainText(text);
}

test('with live sync: typed text survives a reload, and nothing is sent over HTTP', async ({
  page,
  request,
}) => {
  const saves = countSaves(page);
  await openPage(page);
  await expect(page.getByTestId('collab-status')).toHaveText('Live sync');
  await expect(page.getByRole('button', { name: 'Save content' })).toHaveCount(0);
  await typeText(page, 'typed with live sync');
  await save(page);
  // Longer than the pause after which a save over HTTP would start.
  await page.waitForTimeout(2_500);
  expect(saves()).toBe(0);
  expect(await storedText(request)).toContain('typed with live sync');
  await expectAfterReload(page, 'typed with live sync');
  expect(saves()).toBe(0);
});

test('without live sync: text is saved a short time after the last edit', async ({
  page,
  request,
}) => {
  await withoutLiveSync(page);
  const saves = countSaves(page);
  await openPage(page);
  await typeText(page, 'typed over http');
  await expect(statusOf(page)).toHaveText('Saving...');
  expect(saves()).toBe(0);
  await save(page);
  expect(saves()).toBe(1);
  expect(await storedText(request)).toContain('typed over http');
  await expectAfterReload(page, 'typed over http');
  expect(saves()).toBe(1);
});

test('typing without a pause is saved at least every ten seconds', async ({ page }) => {
  await withoutLiveSync(page);
  const saves = countSaves(page);
  await openPage(page);
  await editorOf(page).click();
  const started = Date.now();
  while (saves() === 0 && Date.now() - started < 15_000) {
    await page.keyboard.type('a');
    await page.waitForTimeout(300);
  }
  expect(saves()).toBe(1);
  expect(Date.now() - started).toBeGreaterThan(8_000);
  await save(page);
});

test('text typed while a save is running is saved after it, never beside it', async ({
  page,
  request,
}) => {
  await withoutLiveSync(page);
  let running = 0;
  let mostAtOnce = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  await handleSaves(page, async (route) => {
    running += 1;
    mostAtOnce = Math.max(mostAtOnce, running);
    await gate;
    const response = await route.fetch();
    running -= 1;
    await route.fulfill({ response });
  });
  await openPage(page);
  await typeText(page, 'first ');
  await expect.poll(() => running).toBe(1);
  await typeText(page, 'second');
  await pressSave(page);
  await page.waitForTimeout(2_000);
  expect(running).toBe(1);
  release();
  await save(page);
  expect(mostAtOnce).toBe(1);
  expect(await storedText(request)).toContain('first second');
});

test('a failing save is reported with a retry, and the retry stores the text', async ({
  page,
  request,
}) => {
  await withoutLiveSync(page);
  let isDown = true;
  await handleSaves(page, (route) =>
    isDown ? route.fulfill({ status: 503, json: {} }) : route.continue(),
  );
  const saves = countSaves(page);
  await openPage(page);
  await typeText(page, 'kept while down');
  await expect(alertOf(page)).toContainText('A content save could not be confirmed');
  await expect(statusOf(page)).toHaveText("Couldn't save");
  // The outbox has used its attempts. Nothing more happens by itself.
  const attempts = saves();
  await page.waitForTimeout(2_500);
  expect(saves()).toBe(attempts);
  expect(await storedText(request)).not.toContain('kept while down');
  isDown = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await save(page);
  await expect(alertOf(page)).toHaveCount(0);
  await expectAfterReload(page, 'kept while down');
});

test('after a failed save, the next edit retries it and saves the new text', async ({ page }) => {
  await withoutLiveSync(page);
  let isDown = true;
  await handleSaves(page, (route) =>
    isDown ? route.fulfill({ status: 503, json: {} }) : route.continue(),
  );
  await openPage(page);
  await typeText(page, 'before ');
  await expect(alertOf(page)).toContainText('A content save could not be confirmed');
  isDown = false;
  await typeText(page, 'after');
  await save(page);
  await expect(alertOf(page)).toHaveCount(0);
  await expectAfterReload(page, 'before after');
});

test('a refused save is not repeated by typing, and the status says it', async ({ page }) => {
  await withoutLiveSync(page);
  let isRefused = true;
  await handleSaves(page, (route) =>
    isRefused ? route.fulfill({ status: 400, json: {} }) : route.continue(),
  );
  const saves = countSaves(page);
  await openPage(page);
  await typeText(page, 'refused ');
  await expect(statusOf(page)).toHaveText("Couldn't save");
  expect(saves()).toBe(1);
  await typeText(page, 'and more');
  await page.waitForTimeout(2_500);
  await expect(statusOf(page)).toHaveText("Couldn't save");
  expect(saves()).toBe(1);
  isRefused = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await save(page);
  await expect(alertOf(page)).toHaveCount(0);
  await expectAfterReload(page, 'refused and more');
});

test('offline: the text stays in the tab and is saved once the network is back', async ({
  page,
  context,
  request,
}) => {
  await withoutLiveSync(page);
  const saves = countSaves(page);
  await openPage(page);
  await context.setOffline(true);
  await typeText(page, 'typed offline');
  await expect(statusOf(page)).toHaveText(OFFLINE_TEXT);
  await page.waitForTimeout(2_000);
  expect(saves()).toBe(0);
  await context.setOffline(false);
  await save(page);
  expect(await storedText(request)).toContain('typed offline');
});

test('Ctrl+S saves at once', async ({ page, request }) => {
  await withoutLiveSync(page);
  await openPage(page);
  await typeText(page, 'saved by key');
  const answered = page.waitForResponse(
    (response) => response.request().method() === 'POST' && UPDATES.test(response.url()),
    // Well before the pause after which the text would be saved anyway.
    { timeout: 1_000 },
  );
  await pressSave(page);
  expect((await answered).status()).toBe(201);
  await save(page);
  expect(await storedText(request)).toContain('saved by key');
});

for (const mode of ['with', 'without'] as const) {
  test(`${mode} live sync: closing the page right after typing loses nothing`, async ({
    page,
    request,
  }) => {
    if (mode === 'without') await withoutLiveSync(page);
    await openPage(page);
    if (mode === 'with') {
      await expect(page.getByTestId('collab-status')).toHaveText('Live sync');
    }
    await typeText(page, 'typed just before closing');
    // The user leaves at once, also when the browser asks whether to.
    page.on('dialog', (dialog) => void dialog.accept());
    const closed = page.waitForEvent('close');
    await page.close({ runBeforeUnload: true });
    await closed;
    await expect.poll(() => storedText(request)).toContain('typed just before closing');
  });
}

test('a read-only page saves nothing', async ({ page, request }) => {
  const member = await addMember(request, seed);
  await member.setLevel('read');
  const saves = countSaves(page);
  seed = { ...seed, owner: member.subject };
  await openSeeded(page, seed);
  await expect(page.getByTestId('content-read-only')).toBeVisible();
  await expect(editorOf(page)).toHaveAttribute('contenteditable', 'false');
  await editorOf(page).click();
  await page.keyboard.type('refused');
  await pressSave(page);
  await page.waitForTimeout(2_500);
  expect(saves()).toBe(0);
});

test('keys lead from the title into the text and back', async ({ page }) => {
  await openPage(page);
  const title = page.getByLabel('Page title', { exact: true });
  const first = editorOf(page).locator('p').first();
  await expect(first).toHaveAttribute('data-placeholder', /press '\/' for blocks/);
  await title.click();
  await title.press('Enter');
  await expect(editorOf(page)).toBeFocused();
  await page.keyboard.type('line one');
  await page.keyboard.press('Enter');
  await page.keyboard.type('line two');
  await page.keyboard.press('ArrowUp');
  await expect(editorOf(page)).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(title).toBeFocused();
});
