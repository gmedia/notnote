import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { pgAdminUrl } from './stack-config.ts';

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
  const prev = (await sw.count()) === 1 ? await sw.inputValue() : '';
  await page.getByLabel('New workspace name').fill(slug);
  await page.getByLabel('New workspace slug').fill(slug);
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await expect(sw).not.toHaveValue(prev);
  await expect(page.locator('[data-state="pages-empty"]')).toBeVisible();
  const id = await sw.inputValue();
  workspacesToClean.push(id);
  return id;
}

async function createPage(page: Page, title: string): Promise<string> {
  await page.locator('#create-page-parent').selectOption('');
  await page.getByLabel('New page title').fill(title);
  await page.getByRole('button', { name: 'Create page', exact: true }).click();
  const item = page.locator('[role="treeitem"][aria-selected="true"]');
  await expect(item.locator('.nn-page-label')).toHaveText(title);
  const id = await item.getAttribute('data-page-id');
  if (!id) throw new Error('Created page id missing');
  return id;
}

async function openEditor(page: Page, wsId: string, pageId: string) {
  const sw = page.locator('#workspace-switcher');
  await expect(sw).toBeVisible();
  if ((await sw.inputValue()) !== wsId) await sw.selectOption(wsId);
  await expect(sw).toHaveValue(wsId);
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
  await page.getByLabel('Stub user subject').fill('alice');
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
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

test('formatting toolbar applies bold, heading and bullet list with live state and persists across reload', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const { wsId, pageId, status, editor } = await openFreshEditor(page, runId);

  const toolbar = page.locator('[data-testid="format-toolbar"]');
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

  await page.getByRole('button', { name: 'Save content', exact: true }).click();
  await expect(status).toHaveAttribute('data-state', 'saved');
  await expect(status).toHaveText('Saved');

  await page.reload();
  await expect(page.getByLabel('Stub user subject')).toHaveValue('alice');
  const reopened = await openEditor(page, wsId, pageId);
  await expect(page.locator('[data-testid="format-toolbar"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="format-toolbar"]')).toBeVisible();
  await expect(boldStrong).toContainText(boldText);
  await expect(page.locator('[data-testid="content-editor"] h1')).toContainText(headingText);
  await expect(page.locator('[data-testid="content-editor"] ul')).toContainText(bulletText);
  await expect(reopened.editor).toContainText(boldText);
});
