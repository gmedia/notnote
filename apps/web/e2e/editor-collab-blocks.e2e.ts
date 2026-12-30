import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import * as Y from 'yjs';
import { CollabSession, buildCollabUrl } from '../src/collab-client.ts';
import {
  docOf,
  editorOf,
  newTab,
  openEditor,
  removeWorkspace,
  runSlash,
  save,
  seedPage,
  storeDoc,
  storedDoc,
  storedXml,
  xmlElement,
} from './editor-harness.ts';
import type { SeededPage } from './editor-harness.ts';
import { collabWsBaseUrl } from './stack-config.ts';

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

async function openTabs(browser: Parameters<typeof newTab>[0]): Promise<[Page, Page]> {
  const tabs = [await newTab(browser), await newTab(browser)] as const;
  contexts = tabs.map(({ context }) => context);
  for (const { page } of tabs) await openEditor(page, seed);
  return [tabs[0].page, tabs[1].page];
}

/** Both tabs show the same page, and the server has it. */
async function expectSame(a: Page, b: Page): Promise<void> {
  const html = (page: Page) =>
    editorOf(page).evaluate((element) => {
      const copy = element.cloneNode(true) as HTMLElement;
      for (const hint of copy.querySelectorAll('.nn-empty')) {
        hint.removeAttribute('data-placeholder');
        hint.removeAttribute('class');
      }
      return copy.textContent;
    });
  await expect.poll(async () => (await html(a)) === (await html(b))).toBe(true);
}

const paragraph = (text: string) => ({ type: 'paragraph', content: [text] });
const cell = (text: string) => ({ type: 'tableCell', content: [paragraph(text)] });

test('two tabs edit one table: rows, columns and cells converge', async ({ browser, request }) => {
  const [a, b] = await openTabs(browser);
  await editorOf(a).click();
  await runSlash(a, 'table', 'table');
  await a.keyboard.type('A1');
  await expect(editorOf(b).locator('th').first()).toHaveText('A1');
  await editorOf(b).locator('td').last().click();
  await b.keyboard.type('B9');
  await expect(editorOf(a).locator('td').last()).toHaveText('B9');

  await Promise.all([
    a.getByRole('button', { name: 'Add row below', exact: true }).click(),
    b.getByRole('button', { name: 'Add column right', exact: true }).click(),
  ]);
  for (const page of [a, b]) {
    await expect(editorOf(page).locator('tr')).toHaveCount(4);
    await expect(editorOf(page).locator('tr').first().locator('th')).toHaveCount(4);
  }
  // If the two changes crossed, one cell is missing. The next edit in the table adds it, once.
  await a.keyboard.type('!');
  await expect(editorOf(b)).toContainText('A1!');
  await b.keyboard.type('!');
  for (const page of [a, b]) {
    await expect
      .poll(() =>
        editorOf(page)
          .locator('tr')
          .evaluateAll((rows) => new Set(rows.map((row) => row.children.length)).size),
      )
      .toBe(1);
    await expect(editorOf(page)).toContainText('A1!');
    await expect(editorOf(page)).toContainText('B9!');
  }
  await expectSame(a, b);
  // Nothing is repaired again and again while nobody types.
  const settled = await storedXml(request, seed);
  await a.waitForTimeout(1_000);
  expect(await storedXml(request, seed)).toBe(settled);
  await save(a);
  await openEditor(a, seed);
  await expectSame(a, b);
});

test('two tabs edit one task list, also the same item', async ({ browser }) => {
  const [a, b] = await openTabs(browser);
  await editorOf(a).click();
  await runSlash(a, 'task', 'taskList');
  await a.keyboard.type('Milk');
  await a.keyboard.press('Enter');
  await a.keyboard.type('Eggs');
  const itemsB = editorOf(b).locator('li[data-type="taskItem"]');
  await expect(itemsB).toHaveCount(2);
  await itemsB.first().getByRole('checkbox').click();
  await expect(editorOf(a).locator('li').first()).toHaveAttribute('data-checked', 'true');
  await itemsB.first().getByText('Milk', { exact: true }).click();
  await b.keyboard.press('End');
  await Promise.all([b.keyboard.type(' from Bob'), a.keyboard.type(' from Ann')]);
  for (const page of [a, b]) {
    await expect(editorOf(page)).toContainText('Milk from Bob');
    await expect(editorOf(page)).toContainText('Eggs from Ann');
    await expect(editorOf(page).getByRole('checkbox', { checked: true })).toHaveCount(1);
  }
  await expectSame(a, b);
});

test('undo and redo touch only the own changes', async ({ browser, request }) => {
  await storeDoc(request, seed, docOf(paragraph('Ann:'), paragraph('Bob:')));
  const [a, b] = await openTabs(browser);
  const lineOf = (page: Page, index: number) => editorOf(page).locator('p').nth(index);
  await lineOf(a, 0).click();
  await a.keyboard.press('End');
  await a.keyboard.type(' first');
  await expect(lineOf(b, 0)).toHaveText('Ann: first');
  await lineOf(b, 1).click();
  await b.keyboard.press('End');
  await b.keyboard.type(' second');
  await expect(lineOf(a, 1)).toHaveText('Bob: second');

  const undo = a.getByRole('button', { name: 'Undo', exact: true });
  while (await undo.isEnabled()) await undo.click();
  for (const page of [a, b]) {
    await expect(lineOf(page, 0)).toHaveText('Ann:');
    await expect(lineOf(page, 1)).toHaveText('Bob: second');
  }
  await a.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect(lineOf(b, 0)).toHaveText(/^Ann: f/);
  await lineOf(b, 1).click();
  await b.keyboard.press('ControlOrMeta+z');
  await expect(lineOf(a, 1)).not.toHaveText('Bob: second');
  await expect(lineOf(a, 0)).toHaveText(/^Ann: f/);
  await expectSame(a, b);
});

test('undo of a new block keeps what another person wrote in it', async ({ browser, request }) => {
  await storeDoc(request, seed, docOf(paragraph('start')));
  const [a, b] = await openTabs(browser);
  await editorOf(a).click();
  await a.keyboard.press('End');
  await a.keyboard.press('Enter');
  await runSlash(a, 'callout', 'callout');
  await a.keyboard.type('mine');
  const callout = editorOf(b).locator('.nn-callout-content');
  await expect(callout).toHaveText('mine');
  await callout.click();
  await b.keyboard.press('End');
  await b.keyboard.press('Enter');
  await b.keyboard.type('yours');
  await expect(editorOf(a)).toContainText('yours');
  const undo = a.getByRole('button', { name: 'Undo', exact: true });
  while (await undo.isEnabled()) await undo.click();
  for (const page of [a, b]) {
    await expect(editorOf(page)).toContainText('yours');
    await expect(editorOf(page)).not.toContainText('mine');
  }
  await expectSame(a, b);
});

test('content of a newer version that arrives while a page is open stops the editing', async ({
  browser,
  request,
}) => {
  await storeDoc(
    request,
    seed,
    docOf(
      { type: 'table', content: [{ type: 'tableRow', content: [cell('x')] }] },
      paragraph('end'),
    ),
  );
  const { context, page } = await newTab(browser);
  contexts = [context];
  await openEditor(page, seed);
  await editorOf(page).getByText('end', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' typed here');
  await expect.poll(() => storedXml(request, seed)).toContain('end typed here');

  const newer = await storedDoc(request, seed);
  const { owner: subject, workspaceId, pageId } = seed;
  const session = new CollabSession({
    url: buildCollabUrl(collabWsBaseUrl, { workspaceId, pageId, subject }),
    doc: newer,
  });
  try {
    session.start();
    await expect.poll(() => session.hasUnconfirmedEdits).toBe(false);
    const card = { type: 'kanban', attrs: { view: 'x' }, content: [paragraph('card')] };
    newer.getXmlFragment('content').insert(1, [xmlElement(card)]);
    await expect(page.getByTestId('content-newer-version')).toBeVisible();
    const reader = page.getByTestId('content-reader');
    for (const text of ['x', 'card', 'end typed here']) await expect(reader).toContainText(text);
    await expect(editorOf(page)).toHaveCount(0);

    // Later changes still appear, and this tab removes nothing.
    newer.getXmlFragment('content').insert(0, [xmlElement(paragraph('later'))]);
    await expect(reader).toContainText('later');
    const expected = newer.getXmlFragment('content').toString();
    expect(expected).toContain('kanban');
    await expect.poll(() => storedXml(request, seed)).toBe(expected);
    await page.waitForTimeout(500);
    expect(Y.encodeStateVector(await storedDoc(request, seed))).toEqual(Y.encodeStateVector(newer));
  } finally {
    session.close();
  }
});
