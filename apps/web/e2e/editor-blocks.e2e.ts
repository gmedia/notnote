import { expect, test } from '@playwright/test';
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
  statusOf,
  storeDoc,
  storedDoc,
  storedXml,
} from './editor-harness.ts';
import { expectPageOptionDisabled } from './shell-helpers.ts';
import type { JsonNode, SeededPage } from './editor-harness.ts';
import * as Y from 'yjs';

let seed: SeededPage;

test.beforeEach(async ({ request }) => {
  seed = await seedPage(request);
});
test.afterEach(() => removeWorkspace(seed));

const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

test('task list: create, nest, check, save and reload', async ({ page }) => {
  const editor = await openEditor(page, seed);
  await editor.click();
  await runSlash(page, 'task', 'taskList');
  await page.keyboard.type('Shopping');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Milk');
  await page.keyboard.press('Tab');
  const nested = editor.locator('li li[data-type="taskItem"]');
  await expect(nested).toHaveText(/Milk/);
  await nested.getByRole('checkbox').click();
  await expect(nested).toHaveAttribute('data-checked', 'true');
  await save(page);

  const again = await openEditor(page, seed);
  await expect(again.locator('li li[data-type="taskItem"]')).toHaveAttribute(
    'data-checked',
    'true',
  );
  const outer = again.getByRole('checkbox').first();
  await expect(outer).not.toBeChecked();
  await outer.click();
  await save(page);
  await openEditor(page, seed);
  await expect(editorOf(page).getByRole('checkbox', { checked: true })).toHaveCount(2);
});

test('table: create, move with Tab, change rows, columns and header, save and reload', async ({
  page,
}) => {
  const editor = await openEditor(page, seed);
  await editor.click();
  await runSlash(page, 'table', 'table');
  for (const text of ['Name', 'Age', 'City', 'Ann']) {
    await page.keyboard.type(text);
    await page.keyboard.press('Tab');
  }
  await page.keyboard.press('Shift+Tab');
  await expect(editor.locator('th')).toHaveText(['Name', 'Age', 'City']);
  const tools = page.getByTestId('table-toolbar');
  const table = await editor.locator('table').boundingBox();
  const place = await tools.boundingBox();
  if (table === null || place === null) throw new Error('The toolbar has no place');
  const distance = place.y - (table.y + table.height);
  expect(distance).toBeGreaterThanOrEqual(0);
  expect(distance).toBeLessThan(30);
  await tools.getByRole('button', { name: 'Add row below', exact: true }).click();
  await expect(editor.locator('tr')).toHaveCount(4);
  await tools.getByRole('button', { name: 'Add column right', exact: true }).click();
  await expect(editor.locator('tr').first().locator('th')).toHaveCount(4);
  await tools.getByRole('button', { name: 'Delete row', exact: true }).click();
  await expect(editor.locator('tr')).toHaveCount(3);
  await save(page);

  const again = await openEditor(page, seed);
  await expect(again.locator('tr')).toHaveCount(3);
  await expect(again.locator('th')).toHaveText(['Name', '', 'Age', 'City']);
  await again.locator('th').nth(1).click();
  await page.getByRole('button', { name: 'Delete column', exact: true }).click();
  await expect(again.locator('th')).toHaveText(['Name', 'Age', 'City']);
  await page.getByRole('button', { name: 'Header row', exact: true }).click();
  await expect(again.locator('th')).toHaveCount(0);
  // Tab in the last cell adds a row.
  await again.locator('td').last().click();
  const rows = await again.locator('tr').count();
  await page.keyboard.press('Tab');
  await expect(again.locator('tr')).toHaveCount(rows + 1);
  await save(page);
  await expect((await openEditor(page, seed)).locator('tr')).toHaveCount(rows + 1);
});

test('toggle: create, write inside, close, save and reload', async ({ page }) => {
  const editor = await openEditor(page, seed);
  await editor.click();
  await runSlash(page, 'toggle', 'toggle');
  await page.keyboard.type('Question');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Answer');
  const answer = editor.getByText('Answer', { exact: true });
  await expect(answer).toBeVisible();
  await page.getByRole('button', { name: 'Collapse toggle', exact: true }).click();
  await expect(answer).toBeHidden();
  await save(page);

  const again = await openEditor(page, seed);
  await expect(again.getByText('Question', { exact: true })).toBeVisible();
  await expect(again.getByText('Answer', { exact: true })).toBeHidden();
  await page.getByRole('button', { name: 'Expand toggle', exact: true }).click();
  await expect(again.getByText('Answer', { exact: true })).toBeVisible();
  await expect(statusOf(page)).toHaveAttribute('data-state', 'ready');
});

test('callout: create, change the icon, save and reload', async ({ page }) => {
  const editor = await openEditor(page, seed);
  await editor.click();
  await runSlash(page, 'callout', 'callout');
  await page.keyboard.type('Take care');
  await page.getByRole('button', { name: 'Change icon 💡', exact: true }).click();
  await expect(page.getByRole('menu', { name: 'Callout icon' })).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Change icon ⭐', exact: true })).toBeVisible();
  await page.keyboard.type('!');
  await save(page);
  const again = await openEditor(page, seed);
  await expect(again.locator('.nn-callout-content')).toHaveText('Take care!');
  await expect(page.getByRole('button', { name: 'Change icon ⭐', exact: true })).toBeVisible();
});

test('image: insert by address without a referrer, change the text, save and reload', async ({
  page,
}) => {
  const referrers: (string | undefined)[] = [];
  await page.route('https://images.example/**', async (route) => {
    referrers.push(route.request().headers()['referer']);
    await route.fulfill({ contentType: 'image/png', body: PIXEL });
  });
  const editor = await openEditor(page, seed);
  await editor.click();
  await runSlash(page, 'image', 'image');
  const form = page.getByTestId('image-form');
  await form.getByLabel('Image address').fill('javascript:alert(1)');
  await form.getByRole('button', { name: 'Insert image', exact: true }).click();
  await expect(form.getByRole('alert')).toBeVisible();
  await form.getByLabel('Image address').fill('https://images.example/cat.png');
  await form.getByLabel('Alternative text').fill('A cat');
  await form.getByRole('button', { name: 'Insert image', exact: true }).click();
  const image = editor.getByRole('img', { name: 'A cat', exact: true });
  await expect(image).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect(image).toHaveAttribute('loading', 'lazy');
  await expect.poll(() => referrers.length).toBeGreaterThan(0);
  expect(referrers.every((referrer) => referrer === undefined)).toBe(true);

  await image.click();
  await page.getByRole('button', { name: 'Edit image', exact: true }).click();
  await form.getByLabel('Alternative text').fill('A black cat');
  await form.getByRole('button', { name: 'Save image', exact: true }).click();
  await save(page);
  const again = await openEditor(page, seed);
  await expect(again.getByRole('img', { name: 'A black cat', exact: true })).toBeVisible();
});

test('code block: choose a language, save and reload', async ({ page }) => {
  const editor = await openEditor(page, seed);
  await editor.click();
  await runSlash(page, 'code', 'codeBlock');
  await page.keyboard.type('let a = 1;');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.type('// /he');
  await expect(page.getByTestId('slash-menu')).toHaveCount(0);
  await editor.getByLabel('Code language').selectOption('typescript');
  await save(page);
  const again = await openEditor(page, seed);
  await expect(again.getByLabel('Code language')).toHaveValue('typescript');
  expect(await again.locator('pre code').textContent()).toBe('let a = 1;\n  // /he');
});

const ALL_BLOCKS: readonly JsonNode[] = [
  { type: 'heading', attrs: { level: 1 }, content: ['Title'] },
  {
    type: 'taskList',
    content: [
      {
        type: 'taskItem',
        attrs: { checked: true },
        content: [{ type: 'paragraph', content: ['done'] }],
      },
    ],
  },
  {
    type: 'table',
    content: [
      {
        type: 'tableRow',
        content: [{ type: 'tableCell', content: [{ type: 'paragraph', content: ['cell'] }] }],
      },
    ],
  },
  { type: 'toggle', content: [{ type: 'paragraph', content: ['title'] }, { type: 'paragraph' }] },
  { type: 'callout', attrs: { icon: '🔥' }, content: [{ type: 'paragraph', content: ['note'] }] },
  { type: 'codeBlock', attrs: { language: 'zig' }, content: ['x'] },
  { type: 'bookmark', attrs: { url: 'https://example.com/', title: 'Example' } },
  {
    type: 'columns',
    content: [{ type: 'column', content: [{ type: 'paragraph', content: ['left'] }] }],
  },
  { type: 'childPage', attrs: { pageId: 'x', title: 'Child' } },
  { type: 'tableOfContents' },
  { type: 'breadcrumb' },
  { type: 'equation', attrs: { expression: 'x^2' } },
  { type: 'video', attrs: { src: 'https://media.example/a.mp4', caption: 'Tour' } },
  { type: 'audio', attrs: { src: 'https://media.example/a.mp3' } },
  { type: 'pdf', attrs: { src: 'https://media.example/a.pdf', name: 'Report' } },
  {
    type: 'syncedBlock',
    attrs: { sourceId: 'x' },
    content: [{ type: 'paragraph', content: ['synced'] }],
  },
];

test('a page with every block stays the same, except for what is edited', async ({
  page,
  request,
}) => {
  await page.route('https://media.example/**', (route) => route.abort());
  await storeDoc(request, seed, docOf(...ALL_BLOCKS));
  const before = Y.encodeStateAsUpdate(await storedDoc(request, seed));
  const editor = await openEditor(page, seed);
  const bookmark = editor.getByRole('link', { name: 'Example' });
  await expect(bookmark).toHaveAttribute('href', 'https://example.com/');
  await expect(bookmark).toContainText('example.com');
  await expect(editor.getByRole('button', { name: 'Open page Child', exact: true })).toBeVisible();
  await expect(editor.locator('.nn-columns > .nn-column')).toHaveText(['left']);
  await expect(editor.locator('[data-type="syncedBlock"]')).toHaveAttribute(
    'data-label',
    'Synced block (not synchronized yet)',
  );
  await expect(editor.locator('[data-type="syncedBlock"]')).toHaveText('synced');
  await expect(editor).not.toContainText('not supported yet');
  await expect(editor.locator('.nn-toc button')).toHaveText(['Title']);
  await expect(editor.locator('.nn-equation .katex')).toBeVisible();
  await expect(editor.locator('.nn-media')).toHaveCount(3);
  await editor.locator('h1').click();
  await page.keyboard.press('ArrowRight');
  await openEditor(page, seed);
  expect(Buffer.from(Y.encodeStateAsUpdate(await storedDoc(request, seed)))).toEqual(
    Buffer.from(before),
  );

  const xml = await storedXml(request, seed);
  await editorOf(page).locator('h1').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' new');
  await save(page);
  const edited = xml.replace('Title</heading>', 'Title new</heading>');
  await expect.poll(() => storedXml(request, seed)).toBe(`${edited}<paragraph></paragraph>`);
});

test('every control stops when the user may only read the page', async ({ page, request }) => {
  await page.route('https://media.example/**', (route) => route.abort());
  await storeDoc(request, seed, docOf(...ALL_BLOCKS));
  const member = await addMember(request, seed);
  await member.setLevel('edit');
  const editor = await openEditor(page, { ...seed, owner: member.subject });
  await editor.getByText('cell', { exact: true }).click();
  await expect(page.getByTestId('table-toolbar')).toBeVisible();
  await expect(page.getByTestId('block-handle')).toBeVisible();

  await member.setLevel('read');
  await page.keyboard.type('x');
  await expect(page.getByTestId('content-read-only')).toBeVisible();
  await expect(editor).toHaveAttribute('contenteditable', 'false');
  for (const testId of ['table-toolbar', 'block-handle', 'bubble-toolbar', 'link-card']) {
    await expect(page.getByTestId(testId)).toHaveCount(0);
  }
  const before = await storedXml(request, seed);
  await page.keyboard.type('y');
  await expect(editor.getByRole('checkbox')).toBeDisabled();
  await expect(editor.getByLabel('Code language')).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Change icon 🔥', exact: true })).toBeDisabled();
  await expect(editor.getByRole('link', { name: 'Example' })).toBeVisible();
  for (const block of ['.nn-bookmark', '.nn-equation', '.nn-media[data-type="pdf"]']) {
    await expect(editor.locator(`${block} .nn-block-actions`)).toBeHidden();
  }
  await expectPageOptionDisabled(page, 'Undo');
  // Reading needs this one.
  await page.getByRole('button', { name: 'Expand toggle', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Collapse toggle', exact: true })).toBeVisible();
  expect(await storedXml(request, seed)).toBe(before);
});

const NEWER_PAGES: readonly (readonly [string, () => Y.Doc])[] = [
  [
    'an unknown block',
    () =>
      docOf(
        { type: 'paragraph', content: ['known'] },
        {
          type: 'kanban',
          attrs: { view: 'x' },
          content: [{ type: 'paragraph', content: ['card'] }],
        },
      ),
  ],
  [
    'a newer version of the schema',
    () => {
      const doc = docOf(
        { type: 'paragraph', content: ['known'] },
        { type: 'paragraph', content: ['card'] },
      );
      doc.getMap('schema').set('999', true);
      return doc;
    },
  ],
];

for (const [name, createDoc] of NEWER_PAGES) {
  test(`a page with ${name} is read-only, and nothing is removed`, async ({ page, request }) => {
    await storeDoc(request, seed, createDoc());
    const before = await storedDoc(request, seed);
    await openSeeded(page, seed);
    await expect(page.getByTestId('content-newer-version')).toContainText(
      'edited with a newer version of NotNote',
    );
    const reader = page.getByTestId('content-reader');
    await expect(reader).toContainText('known');
    await expect(reader).toContainText('card');
    await expect(reader.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');
    await expect(editorOf(page)).toHaveCount(0);
    await expectPageOptionDisabled(page, 'Undo');
    await expect(page.getByTestId('block-handle')).toHaveCount(0);
    await reader.getByText('known').click();
    await page.keyboard.type('x');
    await expect(statusOf(page)).toHaveAttribute('data-state', 'ready');
    await openSeeded(page, seed);
    await expect(reader).toContainText('card');
    const after = await storedDoc(request, seed);
    expect(Buffer.from(Y.encodeStateAsUpdate(after))).toEqual(
      Buffer.from(Y.encodeStateAsUpdate(before)),
    );
  });
}
