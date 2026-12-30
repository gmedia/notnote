import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import {
  docOf,
  editorOf,
  openEditor,
  removeWorkspace,
  save,
  seedPage,
  storeDoc,
  topBlocks,
} from './editor-harness.ts';
import { choosePageOption } from './shell-helpers.ts';
import type { SeededPage } from './editor-harness.ts';

let seed: SeededPage;

test.beforeEach(async ({ request }) => {
  seed = await seedPage(request);
});
test.afterEach(() => removeWorkspace(seed));

const paragraph = (text: string) => ({ type: 'paragraph', content: [text] });

async function selectText(page: Page, text: string): Promise<void> {
  await editorOf(page).getByText(text, { exact: true }).first().dblclick();
  await expect(page.getByTestId('bubble-toolbar')).toBeVisible();
}

async function paste(page: Page, data: Readonly<Record<string, string>>): Promise<void> {
  await editorOf(page).evaluate((element, entries) => {
    const clipboardData = new DataTransfer();
    for (const [type, value] of Object.entries(entries)) clipboardData.setData(type, value);
    const init = { clipboardData, bubbles: true, cancelable: true };
    element.dispatchEvent(new ClipboardEvent('paste', init));
  }, data);
}

test('bubble toolbar: format, color, highlight and turn into', async ({ page }) => {
  const editor = await openEditor(page, seed);
  await editor.click();
  await page.keyboard.type('word');
  await expect(page.getByTestId('bubble-toolbar')).toHaveCount(0);
  await selectText(page, 'word');
  const tools = page.getByTestId('bubble-toolbar');
  for (const [name, tag] of [
    ['Toggle bold', 'strong'],
    ['Toggle italic', 'em'],
    ['Toggle underline', 'u'],
    ['Toggle strikethrough', 's'],
  ] as const) {
    await tools.getByRole('button', { name, exact: true }).click();
    await expect(editor.locator(tag)).toHaveText('word');
  }
  await tools.getByRole('button', { name: 'Set color', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Red text', exact: true }).click();
  const colored = editor.locator('[data-color="red"]');
  await expect(colored).toHaveText('word');
  const colorIn = async (colorScheme: 'light' | 'dark'): Promise<string> => {
    await page.emulateMedia({ colorScheme });
    return colored.evaluate((element) => getComputedStyle(element).color);
  };
  expect(await colorIn('light')).not.toBe(await colorIn('dark'));
  await tools.getByRole('button', { name: 'Set color', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Yellow background', exact: true }).click();
  await expect(editor.locator('[data-color="yellow_background"]')).toHaveText('word');
  await tools.getByRole('button', { name: 'Turn into', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Heading 2', exact: true }).click();
  await save(page);
  const again = await openEditor(page, seed);
  await expect(again.locator('h2 [data-color="yellow_background"]')).toHaveText('word');
  await expect(again.locator('h2 u')).toHaveText('word');
});

test('link: add, open, edit and remove, but no unsafe address', async ({ page }) => {
  const editor = await openEditor(page, seed);
  await editor.click();
  await page.keyboard.type('word');
  await selectText(page, 'word');
  await page.keyboard.press('ControlOrMeta+k');
  const form = page.getByTestId('link-form');
  await expect(form.getByLabel('Link to')).toBeFocused();
  await page.keyboard.type('javascript:alert(1)');
  await page.keyboard.press('Enter');
  await expect(form.getByRole('alert')).toBeVisible();
  await form.getByLabel('Link to').fill('example.com/a');
  await page.keyboard.press('Enter');
  const link = editor.getByRole('link', { name: 'word', exact: true });
  await expect(link).toHaveAttribute('href', 'https://example.com/a');

  const card = page.getByTestId('link-card');
  const open = card.getByRole('link', { name: 'Open link', exact: true });
  await expect(open).toHaveAttribute('target', '_blank');
  await expect(open).toHaveAttribute('rel', /noopener/);
  await page
    .context()
    .route('https://example.com/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: 'opened' }),
    );
  const popup = page.context().waitForEvent('page');
  await open.click();
  await expect((await popup).locator('body')).toHaveText('opened');
  await (await popup).close();

  await card.getByRole('button', { name: 'Edit link', exact: true }).click();
  await form.getByLabel('Link to').fill('a@example.com');
  await page.keyboard.press('Enter');
  await expect(link).toHaveAttribute('href', 'mailto:a@example.com');
  await save(page);
  const again = await openEditor(page, seed);
  await again.getByRole('link', { name: 'word', exact: true }).click();
  await card.getByRole('button', { name: 'Remove link', exact: true }).click();
  await expect(again.getByRole('link')).toHaveCount(0);
  await expect(again).toContainText('word');
});

test('handle menu: turn into, duplicate, move and delete, with mouse and keyboard', async ({
  page,
  request,
}) => {
  await storeDoc(request, seed, docOf(paragraph('one'), paragraph('two'), paragraph('three')));
  const editor = await openEditor(page, seed);
  const openMenu = async (text: string): Promise<Locator> => {
    await editor.getByText(text, { exact: true }).first().hover();
    await page.getByRole('button', { name: 'Block actions', exact: true }).click();
    return page.getByTestId('block-menu');
  };
  await (await openMenu('two')).getByRole('menuitemradio', { name: 'Quote', exact: true }).click();
  await expect(editor.locator('blockquote')).toHaveText('two');
  await (await openMenu('three')).getByRole('menuitem', { name: 'Move up', exact: true }).click();
  await expect.poll(() => topBlocks(page)).toEqual(['one', 'three', 'two', '']);
  await (await openMenu('one')).getByRole('menuitem', { name: 'Duplicate', exact: true }).click();
  await expect.poll(() => topBlocks(page)).toEqual(['one', 'one', 'three', 'two', '']);
  await (await openMenu('three')).getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await expect.poll(() => topBlocks(page)).toEqual(['one', 'one', 'two', '']);

  await editor.locator('blockquote').click();
  await page.keyboard.press('ControlOrMeta+/');
  const menu = page.getByTestId('block-menu');
  await expect(menu.getByRole('menuitem', { name: 'Move up', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => topBlocks(page)).toEqual(['one', 'two', 'one', '']);
  await page.keyboard.press('ControlOrMeta+/');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await page.keyboard.type('!');
  await expect(editor.locator('blockquote')).toContainText('!');
});

test('keyboard: reorder blocks and list items, and undo it as one step', async ({
  page,
  request,
}) => {
  const item = (text: string) => ({ type: 'listItem', content: [paragraph(text)] });
  await storeDoc(
    request,
    seed,
    docOf(paragraph('top'), { type: 'orderedList', content: [item('a'), item('b')] }),
  );
  const editor = await openEditor(page, seed);
  await editor.getByText('b', { exact: true }).click();
  await page.keyboard.press('ControlOrMeta+Shift+ArrowUp');
  await expect(editor.locator('li')).toHaveText(['b', 'a']);
  await page.keyboard.press('ControlOrMeta+Shift+ArrowUp');
  await expect.poll(() => topBlocks(page)).toEqual(['b', 'top', 'a', '']);
  await page.keyboard.press('ControlOrMeta+Shift+ArrowDown');
  await expect(editor.locator('li')).toHaveText(['b', 'a']);
  await page.keyboard.type('!');
  await expect(editor.locator('li').first()).toContainText('!');
  await page.waitForTimeout(600);
  await page.keyboard.press('ControlOrMeta+Shift+ArrowDown');
  await expect(editor.locator('li').first()).toHaveText('a');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor.locator('li').last()).toHaveText('a');
  await choosePageOption(page, 'Redo');
  await expect(editor.locator('li').first()).toHaveText('a');
});

test('drag: a block goes where the line shows, and Escape cancels', async ({ page, request }) => {
  await storeDoc(request, seed, docOf(paragraph('one'), paragraph('two'), paragraph('three')));
  const editor = await openEditor(page, seed);
  const handle = page.getByTestId('block-handle');
  const line = page.getByTestId('drop-line');
  const drag = async (text: string, target: string, part: number): Promise<void> => {
    await editor.getByText(text, { exact: true }).hover();
    const from = await handle.boundingBox();
    const to = await editor.getByText(target, { exact: true }).boundingBox();
    if (from === null || to === null) throw new Error('Nothing to drag');
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + 20, to.y + to.height * part, { steps: 8 });
    await expect(line).toBeVisible();
  };
  await drag('one', 'three', 0.8);
  await page.mouse.up();
  await expect(line).toHaveCount(0);
  await expect
    .poll(async () => (await topBlocks(page)).slice(0, 3))
    .toEqual(['two', 'three', 'one']);
  await expect(page.getByTestId('block-menu')).toHaveCount(0);
  await drag('one', 'two', 0.2);
  await page.keyboard.press('Escape');
  await expect(line).toHaveCount(0);
  await page.mouse.up();
  await expect
    .poll(async () => (await topBlocks(page)).slice(0, 3))
    .toEqual(['two', 'three', 'one']);
  await drag('one', 'two', 0.2);
  await page.mouse.up();
  await expect
    .poll(async () => (await topBlocks(page)).slice(0, 3))
    .toEqual(['one', 'two', 'three']);
  await save(page);
  await openEditor(page, seed);
  await expect
    .poll(async () => (await topBlocks(page)).slice(0, 3))
    .toEqual(['one', 'two', 'three']);
});

test('Markdown shortcuts make blocks while typing', async ({ page }) => {
  const editor = await openEditor(page, seed);
  await editor.click();
  await page.keyboard.type('## Heading');
  await page.keyboard.press('Enter');
  await page.keyboard.type('- bullet');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('1. number');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('[] task');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('> quote');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('---');
  await page.keyboard.type('``` code');
  await expect(editor.locator('h2')).toHaveText('Heading');
  await expect(editor.locator('ul:not([data-type]) li')).toHaveText('bullet');
  await expect(editor.locator('ol li')).toHaveText('number');
  await expect(editor.locator('li[data-type="taskItem"]')).toContainText('task');
  await expect(editor.locator('blockquote')).toHaveText('quote');
  await expect(editor.locator('hr')).toHaveCount(1);
  await expect(editor.locator('pre')).toHaveText('code');
});

test('pasted Markdown and HTML keep their structure', async ({ page }) => {
  const editor = await openEditor(page, seed);
  await editor.click();
  await paste(page, {
    'text/plain':
      '# Plan\n\n- [x] done\n- [ ] open\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```ts\nlet a;\n```\n\nend **bold**',
  });
  await expect(editor.locator('h1')).toHaveText('Plan');
  await expect(editor.getByRole('checkbox', { checked: true })).toHaveCount(1);
  await expect(editor.locator('th')).toHaveText(['A', 'B']);
  await expect(editor.getByLabel('Code language')).toHaveValue('typescript');
  await expect(editor.locator('strong')).toHaveText('bold');
  await page.keyboard.press('Enter');
  await paste(page, {
    'text/html':
      '<!-- notionvc: 1 --><h2>Notes</h2><ul><li>a<ul><li>b</li></ul></li><li>[ ] todo</li></ul><aside>🔥 Careful</aside><script>window.hacked = 1</script>',
    'text/plain': 'Notes',
  });
  await expect(editor.locator('h2')).toHaveText('Notes');
  await expect(editor.locator('ul:not([data-type]) li li')).toHaveText('b');
  await expect(editor.getByRole('checkbox')).toHaveCount(3);
  await expect(editor.locator('.nn-callout-content')).toHaveText('Careful');
  expect(await page.evaluate(() => 'hacked' in window)).toBe(false);
  await save(page);
  const again = await openEditor(page, seed);
  await expect(again.getByRole('checkbox')).toHaveCount(3);
  await expect(again.locator('.nn-callout-content')).toHaveText('Careful');
});

test('an empty block shows a hint, and a click below the last block starts a new line', async ({
  page,
  request,
}) => {
  await storeDoc(request, seed, docOf({ type: 'codeBlock', content: ['x'] }));
  const editor = await openEditor(page, seed);
  await expect(editor.locator('p')).toHaveCount(0);
  const box = await editor.boundingBox();
  if (box === null) throw new Error('No editor');
  await editor.click({ position: { x: box.width / 2, y: box.height - 8 } });
  await expect(editor.locator('p')).toHaveAttribute('data-placeholder', /press '\/' for blocks/);
  await page.keyboard.type('new');
  await expect(editor.locator('p')).toHaveText('new');
  await expect(editor.locator('[data-placeholder]')).toHaveCount(0);
});
