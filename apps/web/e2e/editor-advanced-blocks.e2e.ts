import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import {
  addMember,
  docOf,
  editorOf,
  openEditor,
  openSeeded,
  removeWorkspace,
  runSlash,
  save,
  seedPage,
  storeDoc,
  storedXml,
  topBlocks,
} from './editor-harness.ts';
import type { JsonNode, SeededPage } from './editor-harness.ts';
import { switchStubUser } from './shell-helpers.ts';

let seed: SeededPage;

test.beforeEach(async ({ request }) => {
  seed = await seedPage(request);
});
test.afterEach(() => removeWorkspace(seed));

const paragraph = (text: string): JsonNode => ({ type: 'paragraph', content: [text] });
const columnsOf = (...texts: readonly string[]): JsonNode => ({
  type: 'columns',
  content: texts.map((text) => ({ type: 'column', content: [paragraph(text)] })),
});
const columnsIn = (editor: Locator): Locator => editor.locator('.nn-columns > .nn-column');
const toolbarOf = (page: Page): Locator => page.getByTestId('columns-toolbar');
const titleOf = (page: Page): Locator => page.getByLabel('Page title', { exact: true });
const labelOf = (page: Page, pageId: string): Locator =>
  page.locator(`#treeitem-${pageId} > .nn-treeitem-row .nn-page-label`);

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (box === null) throw new Error('The element is not on screen');
  return box;
}

test('columns: write side by side, save, reload, and stack on a narrow screen', async ({
  page,
}) => {
  const editor = await openEditor(page, seed);
  await editor.click();
  await runSlash(page, '2col', 'columns2');
  await page.keyboard.type('Left text');
  await columnsIn(editor).nth(1).click();
  await page.keyboard.type('Right text');
  await page.keyboard.press('Enter');
  await page.keyboard.type('- item');
  await expect(columnsIn(editor)).toHaveText(['Left text', /^Right text\s*item$/]);
  await save(page);

  const again = await openEditor(page, seed);
  const columns = columnsIn(again);
  await expect(columns).toHaveText(['Left text', /^Right text\s*item$/]);
  await expect(columns.nth(1).locator('ul > li')).toHaveText('item');
  await expect(again).not.toContainText('shown below each other');
  const [left, right] = [await boxOf(columns.nth(0)), await boxOf(columns.nth(1))];
  expect(right.y).toBe(left.y);
  expect(right.x).toBeGreaterThan(left.x + left.width);
  expect(Math.abs(right.width - left.width)).toBeLessThan(1);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(async () => {
      const [first, second] = [await boxOf(columns.nth(0)), await boxOf(columns.nth(1))];
      return second.y >= first.y + first.height && second.x === first.x;
    })
    .toBe(true);
  await expect(columns.nth(1)).toHaveCSS('border-top-width', '1px');
  const isInside = () => document.documentElement.scrollWidth <= window.innerWidth;
  expect(await page.evaluate(isInside)).toBe(true);
});

test('columns: add and delete one, delete the last one with its block, and undo', async ({
  page,
  request,
}) => {
  await storeDoc(request, seed, docOf(columnsOf('one', 'two'), paragraph('after')));
  const editor = await openEditor(page, seed);
  const columns = columnsIn(editor);
  const tools = toolbarOf(page);
  await expect(tools).toHaveCount(0);

  await columns.nth(0).getByText('one', { exact: true }).click();
  await tools.getByRole('button', { name: 'Add column to the right', exact: true }).click();
  // The text keeps the focus, and the cursor is in the new column.
  await page.keyboard.type('new');
  await expect(columns).toHaveText(['one', 'new', 'two']);
  await expect(columns.nth(1)).toBeInViewport();

  // The tools are also there without a mouse.
  const remove = tools.getByRole('button', { name: 'Delete column', exact: true });
  for (let step = 0; step < 6; step += 1) {
    if (await remove.evaluate((button) => button === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(remove).toBeFocused();
  // Edits within half a second are one step of undo.
  await page.waitForTimeout(600);
  await page.keyboard.press('Enter');
  await expect(columns).toHaveText(['one', 'two']);
  await expect(editor).toBeFocused();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(columns).toHaveText(['one', 'new', 'two']);

  for (const left of [2, 1, 0]) {
    await columns.first().click();
    await remove.click();
    await expect(columns).toHaveCount(left);
  }
  await expect(editor.locator('.nn-columns')).toHaveCount(0);
  await expect(tools).toHaveCount(0);
  expect(await topBlocks(page)).toEqual(['after']);
  await save(page);
  expect(await storedXml(request, seed)).not.toContain('<column');
});

test('columns: Backspace below selects the block, and once more removes it', async ({
  page,
  request,
}) => {
  await storeDoc(request, seed, docOf(columnsOf('one', 'two'), paragraph('after')));
  const editor = await openEditor(page, seed);
  await editor.getByText('after', { exact: true }).click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Backspace');
  await expect(editor.locator('.nn-columns.ProseMirror-selectednode')).toHaveCount(1);
  await page.keyboard.press('Backspace');
  await expect(editor.locator('.nn-columns')).toHaveCount(0);
  expect(await topBlocks(page)).toEqual(['after']);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(columnsIn(editor)).toHaveText(['one', 'two']);
});

test('columns: a block moves between them with its handle, and out of them', async ({
  page,
  request,
}) => {
  await storeDoc(request, seed, docOf(columnsOf('one', 'two'), paragraph('after')));
  const editor = await openEditor(page, seed);
  const columns = columnsIn(editor);
  const handle = page.getByTestId('block-handle');
  const drag = async (text: string, target: string): Promise<void> => {
    const source = await boxOf(editor.getByText(text, { exact: true }));
    await page.mouse.move(source.x + 5, source.y + source.height / 2);
    await expect
      .poll(async () => Math.abs((await boxOf(handle)).x - (source.x - 26)))
      .toBeLessThan(2);
    // On the way to the handle the pointer crosses the gap, and the handle must stay.
    const grip = await boxOf(handle);
    await page.mouse.move(grip.x + 10, grip.y + 10, { steps: 8 });
    expect((await boxOf(handle)).x).toBe(grip.x);
    await page.mouse.down();
    const end = await boxOf(editor.getByText(target, { exact: true }));
    await page.mouse.move(end.x + 20, end.y + end.height - 2, { steps: 8 });
    await expect(page.getByTestId('drop-line')).toBeVisible();
    await page.mouse.up();
  };
  await drag('two', 'one');
  await expect(columns).toHaveText([/^one\s*two$/, '']);
  await drag('two', 'after');
  await expect(columns).toHaveText(['one', '']);
  await expect.poll(() => topBlocks(page)).toEqual(['one', 'after', 'two']);
});

test('child page: create, open, rename, and show the new title after a reload', async ({
  page,
  request,
}) => {
  const editor = await openEditor(page, seed);
  await editor.click();
  await page.keyboard.type('Before');
  await page.keyboard.press('Enter');
  await runSlash(page, 'page', 'childPage');
  const block = editor.locator('.nn-child-page');
  await expect(
    block.getByRole('button', { name: 'Open page Untitled', exact: true }),
  ).toBeVisible();
  await page.keyboard.type('Below');
  await expect.poll(() => topBlocks(page)).toEqual(['Before', 'Untitled', 'Below']);
  const childId = (await block.getAttribute('data-page-id')) ?? '';
  await expect(
    page.locator(`#treeitem-${seed.pageId} [role="group"] #treeitem-${childId}`),
  ).toBeVisible();
  await save(page);
  expect(await storedXml(request, seed)).toContain(childId);

  await block.getByRole('button').click();
  await expect(page.locator(`#treeitem-${childId}`)).toHaveAttribute('aria-selected', 'true');
  await expect(titleOf(page)).toHaveValue('Untitled');
  await titleOf(page).fill('Harbour plan');
  await titleOf(page).press('Enter');
  await expect(labelOf(page, childId)).toHaveText('Harbour plan');

  await openEditor(page, seed);
  const renamed = block.getByRole('button', { name: 'Open page Harbour plan', exact: true });
  await expect(renamed).toHaveText('Harbour plan');
  await renamed.focus();
  await page.keyboard.press('Enter');
  await expect(titleOf(page)).toHaveValue('Harbour plan');

  // Without its block the page is still there.
  await page.locator(`#treeitem-${seed.pageId} > .nn-treeitem-row`).click();
  await expect(renamed).toBeVisible();
  await editor.getByText('Below', { exact: true }).click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await expect(block).toHaveCount(0);
  await save(page);
  await expect(page.locator(`#treeitem-${childId}`)).toHaveCount(1);
});

test('child page: a refusal is shown and inserts nothing', async ({ page }) => {
  const editor = await openEditor(page, seed);
  await page.route(`**/v1/workspaces/${seed.workspaceId}/pages`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fulfill({ status: 403, json: { error: 'forbidden' } });
  });
  await editor.click();
  await runSlash(page, 'page', 'childPage');
  const status = page.getByTestId('child-page-status');
  await expect(status.getByRole('alert')).toHaveText('The page was not created.');
  await expect(page.locator('[data-state="mutation-error"]')).toBeVisible();
  await expect(editor.locator('.nn-child-page')).toHaveCount(0);
  await expect(editor).toHaveText('');
  await expect(page.locator(`#treeitem-${seed.pageId} [role="treeitem"]`)).toHaveCount(0);
  await status.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(status).toHaveCount(0);
  await expect(editor).toBeFocused();
});

test('child page: somebody without access never sees its title', async ({ page, request }) => {
  const headers = { authorization: `Bearer stub:${seed.owner}` };
  const response = await request.post(`/v1/workspaces/${seed.workspaceId}/pages`, {
    headers,
    data: { title: 'Secret plan', parentId: null },
  });
  expect(response.status()).toBe(201);
  const { id } = (await response.json()) as { id: string };
  const member = await addMember(request, seed);
  const denied = await request.put(
    `/v1/workspaces/${seed.workspaceId}/pages/${id}/grants/${member.subject}`,
    { headers, data: { level: 'none' } },
  );
  expect(denied.status()).toBe(200);
  await storeDoc(
    request,
    seed,
    docOf({ type: 'childPage', attrs: { pageId: id, title: 'Secret plan' } }, paragraph('after')),
  );
  await openSeeded(page, { ...seed, owner: member.subject });
  const block = editorOf(page).locator('.nn-child-page');
  await expect(block).toHaveText('No access or deleted page');
  await expect(block.getByRole('button')).toHaveCount(0);
  expect(await page.content()).not.toContain('Secret plan');

  await page.goto('/');
  await switchStubUser(page, seed.owner);
  await page.locator(`#treeitem-${seed.pageId}`).click();
  await expect(block).toHaveText('Secret plan');
});

test('bookmark: refuse a script, insert, edit, save, reload and open in a new tab', async ({
  page,
  context,
}) => {
  const referrers: (string | undefined)[] = [];
  await context.route('https://harbour.example/**', async (route) => {
    referrers.push(route.request().headers()['referer']);
    await route.fulfill({ contentType: 'text/html', body: '<title>Tide tables</title>' });
  });
  const editor = await openEditor(page, seed);
  await editor.click();
  await runSlash(page, 'bookmark', 'bookmark');
  const form = page.getByTestId('bookmark-form');
  const insert = form.getByRole('button', { name: 'Insert bookmark', exact: true });
  await expect(form.getByLabel('Web address')).toBeFocused();
  await form.getByLabel('Web address').fill('javascript:alert(1)');
  await form.getByLabel('Title (optional)').fill('Tide tables');
  await insert.click();
  await expect(form.getByRole('alert')).toContainText('https://');
  await expect(editor.locator('.nn-bookmark')).toHaveCount(0);

  await form.getByLabel('Web address').fill('https://harbour.example/tides');
  await insert.click();
  await expect(form).toHaveCount(0);
  const card = editor.locator('.nn-bookmark');
  const link = card.getByRole('link');
  await expect(link).toContainText('Tide tables');
  await expect(link).toContainText('harbour.example');
  await expect(link).toHaveAttribute('href', 'https://harbour.example/tides');
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', /\bnoopener\b/);
  await expect(link).toHaveAttribute('rel', /\bnoreferrer\b/);

  await card.hover();
  await card.getByRole('button', { name: 'Edit bookmark Tide tables', exact: true }).click();
  await form.getByLabel('Title (optional)').fill('Not kept');
  await form.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(link).toContainText('Tide tables');
  await card.getByRole('button', { name: 'Edit bookmark Tide tables', exact: true }).click();
  await titleOf(page).click();
  await expect(form).toHaveCount(0);
  await card.hover();
  await card.getByRole('button', { name: 'Edit bookmark Tide tables', exact: true }).click();
  await form.getByLabel('Description (optional)').fill('High and low water');
  await form.getByRole('button', { name: 'Save bookmark', exact: true }).click();
  await expect(link).toContainText('High and low water');
  await save(page);

  await openEditor(page, seed);
  await expect(link).toContainText('High and low water');
  // Nothing was asked of the other site until the click.
  expect(referrers).toEqual([]);
  const opened = context.waitForEvent('page');
  await link.click();
  const tab = await opened;
  await expect(tab).toHaveTitle('Tide tables');
  expect(await tab.evaluate(() => window.opener)).toBeNull();
  expect(referrers).toEqual([undefined]);
  await expect(editor).toBeVisible();

  await card.hover();
  await card.getByRole('button', { name: 'Remove bookmark Tide tables', exact: true }).click();
  await expect(card).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(card).toHaveCount(1);
});

test('bookmark: a stored address that is unsafe is no link, and can be corrected', async ({
  page,
  request,
}) => {
  const url = 'javascript:alert(document.domain)';
  await storeDoc(
    request,
    seed,
    docOf({ type: 'bookmark', attrs: { url, title: 'Imported' } }, paragraph('after')),
  );
  const editor = await openEditor(page, seed);
  const card = editor.locator('.nn-bookmark');
  await expect(card).toContainText(url);
  await expect(card.getByRole('link')).toHaveCount(0);
  await card.hover();
  await card.getByRole('button', { name: 'Edit bookmark Imported', exact: true }).click();
  const form = page.getByTestId('bookmark-form');
  await expect(form.getByLabel('Web address')).toHaveValue(url);
  await form.getByLabel('Web address').fill('https://example.com/');
  await form.getByRole('button', { name: 'Save bookmark', exact: true }).click();
  await expect(card.getByRole('link')).toHaveAttribute('href', 'https://example.com/');
  await expect(card).toContainText('Imported');
});
