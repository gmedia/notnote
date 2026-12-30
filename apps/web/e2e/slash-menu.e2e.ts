import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';

async function createWs(page: Page, slug: string): Promise<string> {
  const sw = page.locator('#workspace-switcher');
  const prev = (await sw.count()) === 1 ? await sw.inputValue() : '';
  await page.getByLabel('New workspace name').fill(slug);
  await page.getByLabel('New workspace slug').fill(slug);
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await expect(sw).not.toHaveValue(prev);
  await expect(page.locator('[data-state="pages-empty"]')).toBeVisible();
  return sw.inputValue();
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

async function openFreshEditor(
  page: Page,
  runId: string,
): Promise<{ wsId: string; pageId: string; status: Locator; editor: Locator }> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await page.getByLabel('Stub user subject').fill('alice');
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  await expect(
    page.locator('[data-state="workspaces-empty"], #workspace-switcher').first(),
  ).toBeVisible();
  const wsId = await createWs(page, `ws-slash-${runId}`);
  const pageId = await createPage(page, `Slash Page ${runId}`);
  const opened = await openEditor(page, wsId, pageId);
  return { wsId, pageId, status: opened.status, editor: opened.editor };
}

test('slash menu inserts heading and code block, closes on Escape, and persists', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const headingText = `Slash Heading ${runId}`;
  const { wsId, pageId, status, editor } = await openFreshEditor(page, runId);
  const menu = page.locator('[data-testid="slash-menu"]');

  await editor.click();
  await page.keyboard.type('/hea');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Heading 1', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Heading 2', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Heading 3', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Code block', exact: true })).toHaveCount(0);
  await expect(menu).not.toContainText('Code block');

  await page.getByRole('menuitem', { name: 'Heading 1', exact: true }).click();
  await expect(page.locator('[data-testid="slash-menu"]')).toHaveCount(0);
  await expect(page.locator('.ProseMirror h1')).toBeVisible();
  await expect(editor).not.toContainText('/hea');
  await page.keyboard.type(headingText);
  await expect(editor.locator('h1')).toHaveText(headingText);

  await page.keyboard.press('Enter');
  await page.keyboard.type('/cod');
  await expect(menu).toBeVisible();
  await page.getByRole('menuitem', { name: 'Code block', exact: true }).click();
  await expect(page.locator('[data-testid="slash-menu"]')).toHaveCount(0);
  await expect(page.locator('.ProseMirror pre')).toBeVisible();
  await expect(editor).not.toContainText('/cod');

  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/');
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-testid="slash-menu"]')).toHaveCount(0);

  await page.getByRole('button', { name: 'Save content', exact: true }).click();
  await expect(status).toHaveAttribute('data-state', 'saved');
  await expect(status).toHaveText('Saved');
  await page.reload();
  await expect(page.getByLabel('Stub user subject')).toHaveValue('alice');
  const reopened = await openEditor(page, wsId, pageId);
  await expect(reopened.editor.locator('h1')).toContainText(headingText);
  await expect(reopened.editor).not.toContainText('/hea');
  await expect(reopened.editor).not.toContainText('/cod');
});

test('slash menu supports arrow cycling, Enter selection, highlight, and 0-match hiding', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const { editor } = await openFreshEditor(page, runId);
  const menu = page.locator('[data-testid="slash-menu"]');

  await editor.click();
  await page.keyboard.type('/');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem')).toHaveCount(14);
  await expect(menu.locator('[data-command="paragraph"]')).toHaveAttribute(
    'data-highlighted',
    'true',
  );

  await page.keyboard.type('hea');
  await expect(menu.getByRole('menuitem')).toHaveCount(3);
  await expect(menu.locator('[data-command="heading1"]')).toHaveAttribute(
    'data-highlighted',
    'true',
  );

  await page.keyboard.press('ArrowDown');
  await expect(menu.locator('[data-command="heading2"]')).toHaveAttribute(
    'data-highlighted',
    'true',
  );
  await expect(menu.locator('[data-command="heading1"]')).toHaveAttribute(
    'data-highlighted',
    'false',
  );
  await page.keyboard.press('ArrowUp');
  await expect(menu.locator('[data-command="heading1"]')).toHaveAttribute(
    'data-highlighted',
    'true',
  );
  await page.keyboard.press('ArrowUp');
  await expect(menu.locator('[data-command="heading3"]')).toHaveAttribute(
    'data-highlighted',
    'true',
  );
  await page.keyboard.press('ArrowDown');
  await expect(menu.locator('[data-command="heading1"]')).toHaveAttribute(
    'data-highlighted',
    'true',
  );

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-testid="slash-menu"]')).toHaveCount(0);
  await expect(editor.locator('h2')).toBeVisible();
  await expect(editor).not.toContainText('/hea');

  await page.keyboard.press('Enter');
  await page.keyboard.type('/hea');
  await expect(menu).toBeVisible();
  await page.keyboard.type('zzz');
  await expect(page.locator('[data-testid="slash-menu"]')).toHaveCount(0);
});
