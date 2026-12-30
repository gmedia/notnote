import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { pgAdminUrl } from './stack-config.ts';
import {
  chooseWorkspace,
  createPageInShell,
  expectOtherWorkspace,
  expectWorkspace,
  openWorkspaceForm,
  save,
  selectedWorkspaceId,
  switchStubUser,
} from './shell-helpers.ts';

const NARROW = { width: 390, height: 844 };
const WIDE = { width: 1280, height: 720 };
const workspacesToClean: string[] = [];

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

async function createWs(page: Page, slug: string): Promise<string> {
  const sw = page.locator('#workspace-switcher');
  const prev = (await sw.count()) === 1 ? await selectedWorkspaceId(page) : '';
  await openWorkspaceForm(page);
  await page.getByLabel('New workspace name').fill(slug);
  await page.getByLabel('New workspace slug').fill(slug);
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await expectOtherWorkspace(page, prev);
  await expect(page.locator('[data-state="pages-empty"]')).toBeVisible();
  const id = await selectedWorkspaceId(page);
  workspacesToClean.push(id);
  return id;
}

async function createPage(page: Page, title: string): Promise<string> {
  return createPageInShell(page, title);
}

async function openEditor(page: Page, wsId: string, pageId: string) {
  const sw = page.locator('#workspace-switcher');
  await expect(sw).toBeVisible();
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

async function openFreshEditor(page: Page, runId: string) {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchStubUser(page, 'alice');
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  await expect(
    page.locator('[data-state="workspaces-empty"], #workspace-switcher').first(),
  ).toBeVisible();
  const wsId = await createWs(page, `ws-toolbar-${runId}`);
  const pageId = await createPage(page, `Toolbar Page ${runId}`);
  const opened = await openEditor(page, wsId, pageId);
  return { wsId, pageId, status: opened.status, editor: opened.editor };
}

async function selectLastChars(page: Page, length: number): Promise<void> {
  for (let i = 0; i < length; i += 1) {
    await page.keyboard.press('Shift+ArrowLeft');
  }
}

test('the compact toolbar of a narrow screen formats with live state and persists across reload', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const { wsId, pageId, status, editor } = await openFreshEditor(page, runId);

  // A wide screen has no permanent toolbar: selection, slash menu, block handle and keys do it.
  const toolbar = page.locator('[data-testid="format-toolbar"]');
  await editor.click();
  await expect(toolbar).toHaveCount(0);

  // A narrow screen shows one above the keyboard, only while the text has the focus.
  await page.setViewportSize(NARROW);
  await page.getByLabel('Page title', { exact: true }).click();
  await expect(toolbar).toHaveCount(0);
  await editor.click();
  await expect(toolbar).toBeVisible();
  await expect(toolbar.locator('button')).toHaveCount(11);
  await expect(page.locator('[data-testid="format-btn-bold"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="content-editor"] button')).toHaveCount(0);

  const boldButton = page.getByRole('button', { name: 'Bold', exact: true });
  await expect(boldButton).toBeEnabled();
  await expect(boldButton).toHaveAttribute('aria-pressed', 'false');

  const boldText = 'ToolbarPersistText';
  await editor.click();
  await page.keyboard.type(boldText);
  await expect(editor).toContainText(boldText);
  await selectLastChars(page, boldText.length);
  await boldButton.click();

  const boldStrong = page
    .locator('[data-testid="content-editor"] strong')
    .filter({ hasText: boldText });
  await expect(boldStrong).toContainText(boldText);
  await expect(boldButton).toHaveAttribute('aria-pressed', 'true');

  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  const headingText = 'HeadingToolbarLine';
  await page.keyboard.type(headingText);
  await expect(editor).toContainText(headingText);

  const heading1Button = page.getByRole('button', { name: 'Heading 1', exact: true });
  await heading1Button.click();
  await expect(page.locator('[data-testid="content-editor"] h1')).toContainText(headingText);
  await expect(heading1Button).toHaveAttribute('aria-pressed', 'true');

  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  const paragraphButton = page.getByRole('button', { name: 'Paragraph', exact: true });
  await paragraphButton.click();
  await expect(paragraphButton).toHaveAttribute('aria-pressed', 'true');

  const bulletText = 'BulletToolbarItem';
  await page.keyboard.type(bulletText);
  await selectLastChars(page, bulletText.length);
  const bulletButton = page.getByRole('button', { name: 'Bullet list', exact: true });
  await bulletButton.click();
  await expect(page.locator('[data-testid="content-editor"] ul')).toContainText(bulletText);
  await expect(bulletButton).toHaveAttribute('aria-pressed', 'true');

  // The block menu has no handle to stand at here. It is a sheet that fits in the window.
  await page.getByTestId('compact-toolbar').getByRole('button', { name: 'Block actions' }).click();
  const menu = page.getByTestId('block-menu');
  await expect(menu).toBeVisible();
  const sheet = await menu.boundingBox();
  if (sheet === null) throw new Error('The menu has no place');
  expect(sheet.height).toBeGreaterThan(200);
  expect(sheet.y + sheet.height).toBeLessThanOrEqual(NARROW.height);
  expect(sheet.x + sheet.width).toBeLessThanOrEqual(NARROW.width);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);

  await save(page);
  await expect(status).toHaveAttribute('data-state', 'saved');

  await page.setViewportSize(WIDE);
  await page.reload();
  await expect(page.getByLabel('Stub user subject')).toHaveValue('alice');
  const reopened = await openEditor(page, wsId, pageId);
  await expect(toolbar).toHaveCount(0);
  await expect(boldStrong).toContainText(boldText);
  await expect(page.locator('[data-testid="content-editor"] h1')).toContainText(headingText);
  await expect(page.locator('[data-testid="content-editor"] ul')).toContainText(bulletText);
  await expect(reopened.editor).toContainText(boldText);
});
