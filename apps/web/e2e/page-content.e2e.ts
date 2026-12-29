import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import {
  chooseWorkspace,
  createPageInShell,
  expectOtherWorkspace,
  expectWorkspace,
  openWorkspaceForm,
  selectedWorkspaceId,
  switchStubUser,
} from './shell-helpers.ts';

async function createWs(page: Page, slug: string): Promise<string> {
  const sw = page.locator('#workspace-switcher');
  const prev = (await sw.count()) === 1 ? await selectedWorkspaceId(page) : '';
  await openWorkspaceForm(page);
  await page.getByLabel('New workspace name').fill(slug);
  await page.getByLabel('New workspace slug').fill(slug);
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await expectOtherWorkspace(page, prev);
  await expect(page.locator('[data-state="pages-empty"]')).toBeVisible();
  return selectedWorkspaceId(page);
}
async function createPage(page: Page, title: string): Promise<string> {
  return createPageInShell(page, title);
}
async function openEditor(page: Page, wsId: string, pageId: string) {
  if ((await selectedWorkspaceId(page)) !== wsId) await chooseWorkspace(page, wsId);
  await expectWorkspace(page, wsId);
  await page.locator(`#treeitem-${pageId}`).click();
  const status = page.locator('[data-testid="content-status"]');
  await expect(status).toHaveAttribute('data-state', 'ready');
  const editor = page.locator('[data-testid="content-editor"] .ProseMirror');
  await expect(editor).toBeVisible();
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  return { status, editor };
}

test('page content persists and stays isolated', async ({ page, request }) => {
  const runId = randomBytes(4).toString('hex');
  const sentence = `Konten persisten ${runId} alpha beta`;
  const seedSlug = `ws-seed-pc-${runId}`;
  const seeded = await request.post('/v1/workspaces', {
    headers: { authorization: 'Bearer stub:alice' },
    data: { name: seedSlug, slug: seedSlug },
  });
  if (seeded.status() !== 201) {
    throw new Error(`Seed workspace failed with status ${seeded.status()}`);
  }
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchStubUser(page, 'alice');
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
  const wsA = await createWs(page, `ws-a-pc-${runId}`);
  const wsB = await createWs(page, `ws-b-pc-${runId}`);
  await chooseWorkspace(page, wsA);
  const pageA = await createPage(page, `Content Page ${runId}`);
  const first = await openEditor(page, wsA, pageA);
  await first.editor.click();
  await page.keyboard.type(sentence);
  await page.getByRole('button', { name: 'Save content', exact: true }).click();
  await expect(first.status).toHaveAttribute('data-state', 'saved');
  await expect(first.status).toHaveText('Saved');
  await page.reload();
  const second = await openEditor(page, wsA, pageA);
  await expect(second.editor).toContainText(sentence);
  await second.editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' plus gamma');
  await page.getByRole('button', { name: 'Save content', exact: true }).click();
  await expect(second.status).toHaveAttribute('data-state', 'saved');
  await expect(second.status).toHaveText('Saved');
  await page.reload();
  const third = await openEditor(page, wsA, pageA);
  await expect(third.editor).toContainText(sentence);
  await expect(third.editor).toContainText('plus gamma');
  await chooseWorkspace(page, wsB);
  const pageB = await createPage(page, `B Page ${runId}`);
  const inB = await openEditor(page, wsB, pageB);
  await expect(inB.editor).not.toContainText(sentence);
  const url = `/v1/workspaces/${wsA}/pages/${pageA}/updates`;
  const get = (t = '') =>
    request.get(url, t ? { headers: { authorization: `Bearer stub:${t}` } } : {});
  const saved = (await (await get('alice')).json()) as { updates: Array<{ update: string }> };
  expect(saved.updates.length).toBeGreaterThan(0);
  expect((await get()).status()).toBe(401);
  const outsider = await get(`outsider-${runId}`);
  expect([401, 403, 404]).toContain(outsider.status());
  const text = await outsider.text();
  for (const row of saved.updates) expect(text).not.toContain(row.update);
});
