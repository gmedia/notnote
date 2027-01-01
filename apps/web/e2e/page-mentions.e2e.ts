import { expect, test } from '@playwright/test';
import type { APIRequestContext, BrowserContext, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import {
  addMember,
  docOf,
  editorOf,
  newTab,
  openEditor,
  removeWorkspace,
  save,
  seedPage,
  storeDoc,
} from './editor-harness.ts';
import type { SeededPage } from './editor-harness.ts';
import { chooseWorkspace, expectWorkspace, switchStubUser } from './shell-helpers.ts';

const auth = (subject: string) => ({ authorization: `Bearer stub:${subject}` });
const NO_ACCESS = 'No access or deleted page';

let seed: SeededPage;
let contexts: BrowserContext[] = [];

test.beforeEach(async ({ request }) => {
  seed = await seedPage(request);
});

test.afterEach(async () => {
  await Promise.all(contexts.map((context) => context.close()));
  contexts = [];
  await removeWorkspace(seed);
});

async function addPage(
  request: APIRequestContext,
  title: string,
  parentId: string | null = null,
): Promise<string> {
  const response = await request.post(
    `/v1/workspaces/${encodeURIComponent(seed.workspaceId)}/pages`,
    { headers: auth(seed.owner), data: { title, parentId } },
  );
  expect(response.status()).toBe(201);
  const body: unknown = await response.json();
  if (typeof body !== 'object' || body === null || !('id' in body) || typeof body.id !== 'string') {
    throw new Error('Create page response missing id');
  }
  return body.id;
}

async function openPageAs(
  page: Page,
  subject: string,
  pageId: string,
  editable = true,
): Promise<ReturnType<typeof editorOf>> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchStubUser(page, subject);
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  await chooseWorkspace(page, seed.workspaceId);
  await expectWorkspace(page, seed.workspaceId);
  const item = page.locator(`#treeitem-${pageId}`);
  await expect(item).toBeVisible({ timeout: 15_000 });
  await item.click();
  await expect(page.getByTestId('content-status')).toHaveAttribute('data-state', 'ready');
  const editor = editorOf(page);
  await expect(editor).toHaveAttribute('contenteditable', editable ? 'true' : 'false');
  return editor;
}

test('both triggers work with keyboard, arrows, Escape and mouse, and one undo removes a mention', async ({
  page,
  request,
}) => {
  const runId = randomBytes(4).toString('hex');
  const targetTitle = `Target page ${runId}`;
  const targetId = await addPage(request, targetTitle);
  const editor = await openEditor(page, seed);
  const menu = page.getByTestId('mention-menu');

  await editor.click();
  await page.keyboard.type('@');
  await expect(menu).toBeVisible();
  await expect(menu).toContainText('The title is stored with the text.');
  await page.keyboard.type('Tar');
  const targetItem = menu.locator(`[data-page-id="${targetId}"]`);
  await expect(targetItem).toBeVisible();
  await expect(targetItem).toHaveAttribute('data-highlighted', 'true');
  await page.keyboard.press('ArrowDown');
  await expect(menu.locator('[data-action="create-page"]')).toHaveAttribute(
    'data-highlighted',
    'true',
  );
  await page.keyboard.press('ArrowUp');
  await expect(targetItem).toHaveAttribute('data-highlighted', 'true');
  await page.keyboard.press('Enter');
  await expect(menu).toHaveCount(0);
  const mention = editor.locator('.nn-mention');
  await expect(mention).toHaveText(targetTitle);
  await expect(mention).toHaveAttribute('data-page-id', targetId);
  await expect(editor).not.toContainText('@Tar');

  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor.locator('.nn-mention')).toHaveCount(0);

  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('See [[');
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await page.keyboard.type('Tar');
  await expect(menu).toBeVisible();
  await menu.locator(`[data-page-id="${targetId}"]`).click();
  await expect(menu).toHaveCount(0);
  await expect(editor.locator('.nn-mention')).toHaveCount(1);
  await expect(editor.locator('.nn-mention')).toHaveText(targetTitle);
  await expect(editor).not.toContainText('[[Tar');
});

test('a renamed target updates the mention, copy keeps it and plain text has the title', async ({
  page,
  request,
}) => {
  const runId = randomBytes(4).toString('hex');
  const oldTitle = `Old target ${runId}`;
  const newTitle = `New target ${runId}`;
  const targetId = await addPage(request, oldTitle);
  const pasteHostId = await addPage(request, `Paste host ${runId}`);

  let editor = await openEditor(page, seed);
  await editor.click();
  await page.keyboard.type('@Old');
  const menu = page.getByTestId('mention-menu');
  await expect(menu.locator(`[data-page-id="${targetId}"]`)).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(editor.locator('.nn-mention')).toHaveText(oldTitle);
  await save(page);

  await page.locator(`#treeitem-${targetId}`).click();
  const titleField = page.getByLabel('Page title', { exact: true });
  await expect(titleField).toHaveValue(oldTitle);
  await titleField.fill(newTitle);
  await titleField.press('Enter');
  await expect(page.locator(`#treeitem-${targetId} .nn-page-label`)).toHaveText(newTitle);

  await page.locator(`#treeitem-${seed.pageId}`).click();
  editor = editorOf(page);
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  const mention = editor.locator('.nn-mention');
  await expect(mention).toHaveText(newTitle);

  await editor.click();
  await page.keyboard.press('ControlOrMeta+a');
  const copied = await editor.evaluate((element) => {
    const data = new DataTransfer();
    element.dispatchEvent(
      new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: data }),
    );
    return { html: data.getData('text/html'), text: data.getData('text/plain') };
  });
  expect(copied.html).toContain('data-type="mention"');
  expect(copied.html).toContain(targetId);
  expect(copied.text).toContain(newTitle);

  await page.locator(`#treeitem-${pasteHostId}`).click();
  const pasteEditor = editorOf(page);
  await expect(pasteEditor).toHaveAttribute('contenteditable', 'true');
  await pasteEditor.click();
  await pasteEditor.evaluate((element, html) => {
    const data = new DataTransfer();
    data.setData('text/html', html);
    element.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }),
    );
  }, copied.html);
  await expect(pasteEditor.locator('.nn-mention')).toHaveText(newTitle);
  await pasteEditor.locator('.nn-mention').click();
  await expect(page.getByLabel('Page title', { exact: true })).toHaveValue(newTitle);
  await expect(page.locator(`#treeitem-${targetId}`)).toHaveAttribute('aria-selected', 'true');
});

test('Create page at the end makes a page inside the open one and links it', async ({
  page,
  request,
}) => {
  const runId = randomBytes(4).toString('hex');
  const childTitle = `Child page ${runId}`;
  const editor = await openEditor(page, seed);
  const menu = page.getByTestId('mention-menu');
  await editor.click();
  await page.keyboard.type(`@${childTitle}`);
  const create = menu.locator('[data-action="create-page"]');
  await expect(create).toContainText(`Create page "${childTitle}"`);
  await expect(create).toHaveAttribute('data-highlighted', 'true');
  await page.keyboard.press('Enter');
  await expect(menu).toHaveCount(0);
  await expect(page.getByLabel('Page title', { exact: true })).toHaveValue('Blocks');

  const mention = editor.locator('.nn-mention');
  await expect(mention).toHaveText(childTitle);
  await expect(mention).toHaveAttribute('data-page-id', /.+/);
  const childId = await mention.getAttribute('data-page-id');
  if (childId === null) throw new Error('Created mention has no page id');
  await expect(
    page.locator(`#treeitem-${seed.pageId} [role="group"] #treeitem-${childId}`),
  ).toBeVisible();

  const listResponse = await request.get(
    `/v1/workspaces/${encodeURIComponent(seed.workspaceId)}/pages`,
    { headers: auth(seed.owner) },
  );
  expect(listResponse.status()).toBe(200);
  const pages = (await listResponse.json()) as { id: string; parentId: string | null }[];
  expect(pages.find((page) => page.id === childId)?.parentId).toBe(seed.pageId);

  await mention.click();
  await expect(page.getByLabel('Page title', { exact: true })).toHaveValue(childTitle);
  await expect(page.locator(`#treeitem-${childId}`)).toHaveAttribute('aria-selected', 'true');
});

test('a deleted target shows only neutral text', async ({ page, request }) => {
  const runId = randomBytes(4).toString('hex');
  const targetTitle = `Deleted target ${runId}`;
  const targetId = await addPage(request, targetTitle);
  await storeDoc(
    request,
    seed,
    docOf({
      type: 'paragraph',
      content: [
        'See ',
        { type: 'mention', attrs: { id: targetId, kind: 'page', label: targetTitle } },
      ],
    }),
  );
  const editor = await openEditor(page, seed);
  const mention = editor.locator('.nn-mention');
  await expect(mention).toHaveText(targetTitle);

  const row = page.locator(`#treeitem-${targetId} > .nn-treeitem-row`);
  await row.hover();
  await row.getByRole('button', { name: 'Page actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Move to trash', exact: true }).click();
  await expect(page.locator(`#treeitem-${targetId}`)).toHaveCount(0);
  await expect(mention).toHaveText(NO_ACCESS);
  await expect(mention).not.toHaveAttribute('role', 'link');
  expect(await mention.evaluate((element) => element.outerHTML)).not.toContain(targetTitle);
  await expect(editor).not.toContainText(targetTitle);
  await mention.click();
  await expect(page.locator(`#treeitem-${seed.pageId}`)).toHaveAttribute('aria-selected', 'true');
});

test('a page without access shows only neutral text and never its stored title', async ({
  browser,
  page,
  request,
}) => {
  const runId = randomBytes(4).toString('hex');
  const secretTitle = `Secret target ${runId}`;
  const secretId = await addPage(request, secretTitle);
  const member = await addMember(request, seed);
  const denied = await request.put(
    `/v1/workspaces/${encodeURIComponent(seed.workspaceId)}/pages/${encodeURIComponent(secretId)}/grants/${encodeURIComponent(member.subject)}`,
    { headers: auth(seed.owner), data: { level: 'none' } },
  );
  expect(denied.status()).toBe(200);
  await storeDoc(
    request,
    seed,
    docOf({
      type: 'paragraph',
      content: [
        'See ',
        { type: 'mention', attrs: { id: secretId, kind: 'page', label: secretTitle } },
      ],
    }),
  );

  const ownerEditor = await openEditor(page, seed);
  await expect(ownerEditor.locator('.nn-mention')).toHaveText(secretTitle);

  const tab = await newTab(browser);
  contexts.push(tab.context);
  const bobEditor = await openPageAs(tab.page, member.subject, seed.pageId);
  const mention = bobEditor.locator('.nn-mention');
  await expect(mention).toHaveText(NO_ACCESS);
  await expect(mention).not.toHaveAttribute('role', 'link');
  await expect(bobEditor).not.toContainText(secretTitle);
  expect(await mention.evaluate((element) => element.outerHTML)).not.toContain(secretTitle);
});

test('two tabs show the same mention and open its page', async ({ browser, request }) => {
  const runId = randomBytes(4).toString('hex');
  const targetTitle = `Tab target ${runId}`;
  const targetId = await addPage(request, targetTitle);
  const first = await newTab(browser);
  const second = await newTab(browser);
  contexts.push(first.context, second.context);
  const editorA = await openEditor(first.page, seed);
  const editorB = await openEditor(second.page, seed);

  await editorA.click();
  await first.page.keyboard.type('@Tab');
  const menuA = first.page.getByTestId('mention-menu');
  await expect(menuA.locator(`[data-page-id="${targetId}"]`)).toBeVisible();
  await first.page.keyboard.press('Enter');
  await expect(editorA.locator('.nn-mention')).toHaveText(targetTitle);

  const mentionB = editorB.locator('.nn-mention');
  await expect(mentionB).toHaveText(targetTitle, { timeout: 15_000 });
  await mentionB.click();
  await expect(second.page.getByLabel('Page title', { exact: true })).toHaveValue(targetTitle);
  await expect(second.page.locator(`#treeitem-${targetId}`)).toHaveAttribute(
    'aria-selected',
    'true',
  );
});
