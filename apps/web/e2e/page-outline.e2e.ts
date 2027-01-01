import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import {
  addMember,
  docOf,
  editorOf,
  newTab,
  openEditor,
  openSeeded,
  removeWorkspace,
  seedPage,
  storeDoc,
  storedXml,
} from './editor-harness.ts';
import type { JsonNode, SeededPage } from './editor-harness.ts';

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

const heading = (level: number, text: string): JsonNode => ({
  type: 'heading',
  attrs: { level },
  content: [text],
});
const paragraph = (text: string): JsonNode => ({ type: 'paragraph', content: [text] });
const filler = (label: string, count: number): JsonNode[] =>
  Array.from({ length: count }, (_, index) => paragraph(`${label} filler ${index}`));

const outline = (page: Page) => page.getByTestId('page-outline');
const outlineItem = (page: Page, name: string) =>
  outline(page).getByRole('button', { name, exact: true });

async function selectedHeadingText(page: Page): Promise<string> {
  return editorOf(page).evaluate((element) => {
    const selection = window.getSelection();
    if (selection === null || selection.anchorNode === null) return '';
    const node = selection.anchorNode;
    const elementAt = node instanceof Element ? node : node.parentElement;
    if (elementAt === null) return '';
    if (!element.contains(elementAt)) return '';
    return elementAt.closest('h1, h2, h3, h4, h5, h6')?.textContent ?? '';
  });
}

async function expectHeadingInView(page: Page, text: string): Promise<void> {
  await expect
    .poll(async () => {
      const box = await editorOf(page).getByText(text, { exact: true }).first().boundingBox();
      const viewport = page.viewportSize();
      if (box === null || viewport === null) return false;
      return box.y >= 0 && box.y < viewport.height - 40;
    })
    .toBe(true);
}

test('wide outline clicks, keyboard, scrolling, toggles, visibility and statistics', async ({
  page,
  request,
}) => {
  await storeDoc(
    request,
    seed,
    docOf(
      heading(1, 'Introduction'),
      ...filler('A', 30),
      heading(2, 'Middle section'),
      ...filler('B', 30),
      { type: 'toggle', content: [paragraph('Toggle title'), heading(3, 'Inside toggle')] },
      ...filler('C', 30),
      heading(1, 'Conclusion'),
    ),
  );
  const editor = await openEditor(page, seed);

  await expect(outline(page)).toBeVisible();
  const items = outline(page).getByTestId('outline-item');
  await expect(items).toHaveText(['Introduction', 'Middle section', 'Inside toggle', 'Conclusion']);
  expect(
    await items.evaluateAll((elements) => elements.map((element) => element.dataset['level'])),
  ).toEqual(['1', '2', '3', '1']);
  await expect(outlineItem(page, 'Introduction')).toHaveAttribute('aria-current', 'location');
  await expect(editor.getByText('Inside toggle', { exact: true })).toBeHidden();

  // A click scrolls to the heading, puts the cursor in it and marks it as current.
  await outlineItem(page, 'Middle section').click();
  await expectHeadingInView(page, 'Middle section');
  await expect(editor).toBeFocused();
  expect(await selectedHeadingText(page)).toBe('Middle section');
  await expect(outlineItem(page, 'Middle section')).toHaveAttribute('aria-current', 'location');

  // Scrolling moves the mark to the heading that is in view.
  await page.locator('.nn-scroll').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(outlineItem(page, 'Conclusion')).toHaveAttribute('aria-current', 'location');
  await page.locator('.nn-scroll').evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect(outlineItem(page, 'Introduction')).toHaveAttribute('aria-current', 'location');

  // Enter on an outline entry does the same as a click.
  await outlineItem(page, 'Conclusion').focus();
  await page.keyboard.press('Enter');
  await expectHeadingInView(page, 'Conclusion');
  await expect(editor).toBeFocused();
  expect(await selectedHeadingText(page)).toBe('Conclusion');

  // A heading inside a closed toggle is listed and opens the toggle.
  await outlineItem(page, 'Inside toggle').click();
  await expect(editor.locator('.nn-toggle')).toHaveAttribute('data-open', 'true');
  await expect(editor.getByText('Inside toggle', { exact: true })).toBeVisible();
  expect(await selectedHeadingText(page)).toBe('Inside toggle');

  // With reduced motion the scroll jumps to the heading at once.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await outlineItem(page, 'Conclusion').click();
  const jumped = await editorOf(page)
    .getByText('Conclusion', { exact: true })
    .first()
    .boundingBox();
  expect(jumped).not.toBeNull();
  expect(jumped?.y ?? -1).toBeGreaterThanOrEqual(0);
  expect(jumped?.y ?? 9999).toBeLessThan(600);
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // Word count and reading time are in the page menu.
  await page.getByRole('button', { name: 'Page options', exact: true }).click();
  const stats = page.getByTestId('page-stats');
  await expect(stats).toBeVisible();
  await expect(stats).toHaveText(/^\d+ words · \d+ min read$/);
  await page.keyboard.press('Escape');

  // Hiding the outline is remembered in this browser, without any page content in storage.
  await page.getByRole('button', { name: 'Hide outline', exact: true }).click();
  await expect(outline(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Show outline', exact: true })).toBeVisible();
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(stored).toContain('notnote.outline');
  expect(stored).not.toContain('Middle section');
  expect(stored).not.toContain('Conclusion');

  await page.reload();
  await openSeeded(page, seed);
  await expect(outline(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Show outline', exact: true }).click();
  await expect(outline(page)).toBeVisible();
  await page.reload();
  await openSeeded(page, seed);
  await expect(outline(page)).toBeVisible();
});

test('a heading renamed in a second tab updates the outline without saving or moving the cursor', async ({
  browser,
  request,
}) => {
  await storeDoc(
    request,
    seed,
    docOf(heading(2, 'Old title'), paragraph('Body text'), heading(2, 'Second heading')),
  );
  const first = await newTab(browser);
  const second = await newTab(browser);
  contexts = [first.context, second.context];
  const pageA = first.page;
  const pageB = second.page;
  let savesFromA = 0;
  pageA.on('request', (sent) => {
    if (sent.method() === 'POST' && sent.url().includes('/updates')) savesFromA += 1;
  });
  await openEditor(pageA, seed);
  await openEditor(pageB, seed);
  await expect(outline(pageA)).toBeVisible();

  // Put the cursor in a paragraph of the first tab.
  await editorOf(pageA).getByText('Body text', { exact: true }).click();
  await pageA.keyboard.press('End');

  const editorB = editorOf(pageB);
  await editorB.getByText('Old title', { exact: true }).click();
  await pageB.keyboard.press('End');
  await pageB.keyboard.type(' renamed');

  await expect(editorOf(pageA).locator('h2').first()).toHaveText('Old title renamed');
  await expect(outlineItem(pageA, 'Old title renamed')).toBeVisible();
  await expect(outlineItem(pageA, 'Old title')).toHaveCount(0);
  expect(savesFromA).toBe(0);

  // The cursor of the first tab is still at the end of its paragraph.
  await pageA.keyboard.type('!');
  await expect(editorOf(pageA).getByText('Body text!', { exact: true })).toBeVisible();

  // Typing in a heading of this tab updates its own outline at once.
  await editorOf(pageA).locator('h2').last().click();
  await pageA.keyboard.press('End');
  await pageA.keyboard.type(' local');
  await expect(outlineItem(pageA, 'Second heading local')).toBeVisible();
});

test('narrow screen lists the outline and statistics in the page menu', async ({
  page,
  request,
}) => {
  await storeDoc(
    request,
    seed,
    docOf(
      heading(1, 'Alpha'),
      paragraph('one two three'),
      heading(2, 'Beta'),
      paragraph('four five'),
    ),
  );
  const editor = await openEditor(page, seed);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(outline(page)).toHaveCount(0);
  await expect(page.getByTestId('outline-toggle')).toHaveCount(0);

  await page.getByRole('button', { name: 'Page options', exact: true }).click();
  const menuOutline = page.getByTestId('page-outline-menu');
  await expect(menuOutline).toBeVisible();
  await expect(menuOutline.getByRole('menuitem')).toHaveText(['Alpha', 'Beta']);
  await expect(page.getByTestId('page-stats')).toHaveText('7 words · 1 min read');
  await menuOutline.getByRole('menuitem', { name: 'Beta', exact: true }).click();
  await expect(menuOutline).toHaveCount(0);
  await expectHeadingInView(page, 'Beta');
  await expect(editor).toBeFocused();
  expect(await selectedHeadingText(page)).toBe('Beta');
});

test('a page with fewer than two headings has no outline', async ({ page, request }) => {
  await storeDoc(request, seed, docOf(heading(1, 'Only heading'), paragraph('Some words here')));
  await openEditor(page, seed);
  await expect(outline(page)).toHaveCount(0);
  await expect(page.getByTestId('outline-toggle')).toHaveCount(0);
  await page.getByRole('button', { name: 'Page options', exact: true }).click();
  await expect(page.getByTestId('page-outline-menu')).toHaveCount(0);
  await expect(page.getByTestId('page-stats')).toHaveText('5 words · 1 min read');
});

test('a read-only page shows the outline and scrolls without changing the page', async ({
  page,
  request,
}) => {
  await storeDoc(
    request,
    seed,
    docOf(
      heading(1, 'Read first'),
      ...filler('A', 30),
      heading(2, 'Read second'),
      ...filler('B', 30),
      heading(1, 'Read last'),
    ),
  );
  const member = await addMember(request, seed);
  await member.setLevel('read');
  const readSeed = { ...seed, owner: member.subject };
  await openSeeded(page, readSeed);
  await expect(page.getByTestId('content-read-only')).toBeVisible();
  const editor = editorOf(page);
  await expect(editor).toHaveAttribute('contenteditable', 'false');
  const before = await storedXml(request, seed);

  await expect(outline(page)).toBeVisible();
  await outlineItem(page, 'Read second').click();
  await expectHeadingInView(page, 'Read second');
  await expect(outlineItem(page, 'Read second')).toHaveAttribute('aria-current', 'location');
  expect(await storedXml(request, seed)).toBe(before);
  await expect(editor).toHaveAttribute('contenteditable', 'false');
});
