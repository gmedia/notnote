import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page, WebSocketRoute } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import * as Y from 'yjs';
import { expectWorkspace, save, switchStubUser } from './shell-helpers.ts';

const COLLAB = /\/collab\?/;

interface Seed {
  readonly owner: string;
  readonly updatesPath: string;
  readonly pageId: string;
  readonly otherId: string;
}

const auth = (subject: string) => ({ authorization: `Bearer stub:${subject}` });

async function postForId(
  request: APIRequestContext,
  owner: string,
  path: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await request.post(path, { headers: auth(owner), data });
  expect(response.status()).toBe(201);
  const body = (await response.json()) as { id: string };
  return body.id;
}

const editorOf = (page: Page) => page.locator('[data-testid="content-editor"] .ProseMirror');
const syncOf = (page: Page) => page.getByTestId('collab-status');

async function seedAndOpen(page: Page, request: APIRequestContext): Promise<Seed> {
  // Another suite expects that alice has no workspace, so every test here has its own owner.
  const owner = `reconnect-${randomBytes(4).toString('hex')}`;
  const post = (path: string, data: Record<string, unknown>) =>
    postForId(request, owner, path, data);
  const workspaceId = await post('/v1/workspaces', { name: owner, slug: owner });
  const pagesPath = `/v1/workspaces/${workspaceId}/pages`;
  const pageId = await post(pagesPath, { title: 'Synced page', parentId: null });
  const otherId = await post(pagesPath, { title: 'Other page', parentId: null });
  await page.goto('/');
  await switchStubUser(page, owner);
  await expectWorkspace(page, workspaceId);
  await page.locator(`#treeitem-${pageId}`).click();
  await expect(editorOf(page)).toBeVisible();
  return { owner, updatesPath: `${pagesPath}/${pageId}/updates`, pageId, otherId };
}

async function typeText(page: Page, text: string): Promise<void> {
  await editorOf(page).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text);
}

async function storedText(request: APIRequestContext, seed: Seed): Promise<string> {
  const response = await request.get(seed.updatesPath, { headers: auth(seed.owner) });
  expect(response.status()).toBe(200);
  const { updates } = (await response.json()) as { updates: { update: string }[] };
  const doc = new Y.Doc();
  for (const { update } of updates) Y.applyUpdate(doc, Buffer.from(update, 'base64'));
  const text = doc.getXmlFragment('content').toString();
  doc.destroy();
  return text;
}

test('text typed after the server closed the socket is synced by the next connection', async ({
  page,
  request,
}) => {
  const sockets: WebSocketRoute[] = [];
  let serverIsUp = true;
  await page.routeWebSocket(COLLAB, async (ws) => {
    sockets.push(ws);
    if (serverIsUp) ws.connectToServer();
    else await ws.close({ code: 1001 });
  });
  let saves = 0;
  page.on('request', (sent) => {
    if (sent.method() === 'POST' && sent.url().includes('/updates')) saves += 1;
  });
  const seed = await seedAndOpen(page, request);
  await expect(syncOf(page)).toHaveText('Live sync');
  await typeText(page, 'before ');
  await expect.poll(() => storedText(request, seed)).toContain('before');
  // Live sync stored it, so nothing was sent over HTTP as well.
  await save(page);
  expect(saves).toBe(0);
  // Without live sync autosave turns to HTTP. That fails here, so that only the next connection
  // can bring the text to the server. Its confirmation also ends the failed save.
  await page.route(/\/updates$/, (route) =>
    route.request().method() === 'POST' ? route.abort() : route.fallback(),
  );

  serverIsUp = false;
  await sockets[0]?.close({ code: 1001 });
  await expect(syncOf(page)).not.toHaveText('Live sync');
  await typeText(page, 'between ');
  await expect.poll(() => sockets.length).toBeGreaterThan(2);
  expect(await storedText(request, seed)).not.toContain('between');

  serverIsUp = true;
  await expect(syncOf(page)).toHaveText('Live sync', { timeout: 20_000 });
  await typeText(page, 'after');
  await expect
    .poll(() => storedText(request, seed))
    .toContain('<paragraph>before between after</paragraph>');
  await save(page);
  await expect(page.getByTestId('pending-content-save-alert')).toHaveCount(0);
});

test('a server that does not answer is not shown as live, and leaving the page keeps the text', async ({
  page,
  request,
}) => {
  let received = 0;
  await page.routeWebSocket(COLLAB, (ws) => {
    ws.onMessage(() => {
      received += 1;
    });
  });
  const seed = await seedAndOpen(page, request);
  await expect.poll(() => received).toBeGreaterThan(0);
  await expect(syncOf(page)).toHaveText('Connecting...');
  await typeText(page, 'typed before the answer');
  await expect(syncOf(page)).toHaveText('Connecting...');
  await page.locator(`#treeitem-${seed.otherId}`).click();
  await expect.poll(() => storedText(request, seed)).toContain('typed before the answer');
  await page.locator(`#treeitem-${seed.pageId}`).click();
  await expect(editorOf(page)).toContainText('typed before the answer');
});
