import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  addMember,
  editorOf,
  openSeeded,
  removeWorkspace,
  seedPage,
  storeDoc,
  docOf,
} from './editor-harness.ts';
import type { SeededPage } from './editor-harness.ts';
import {
  closeDialog,
  createPageInShell,
  expectWorkspace,
  openSearch,
  save,
  switchStubUser,
} from './shell-helpers.ts';

let seed: SeededPage;

test.beforeEach(async ({ request }) => {
  seed = await seedPage(request);
});

test.afterEach(async () => {
  await removeWorkspace(seed);
});

const results = (page: Page) => page.getByTestId('page-search-results');
const resultOf = (page: Page, pageId: string) =>
  results(page).locator(`button[data-page-id="${pageId}"]`);
const snippets = (page: Page) => page.getByTestId('page-search-snippet');

async function search(page: Page, query: string): Promise<void> {
  await openSearch(page);
  const input = page.getByTestId('page-search-input');
  await input.fill('');
  await input.fill(query);
  await input.press('Enter');
  await expect(page.getByTestId('page-search-status')).toHaveAttribute('data-state', 'done');
}

/** The text reaches the search a moment after it is saved. */
async function searchUntilFound(page: Page, query: string, pageId: string): Promise<void> {
  await expect(async () => {
    await search(page, query);
    await expect(resultOf(page, pageId)).toHaveCount(1, { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
}

test('finds a page by a word in its text, shows where, and hides it from others', async ({
  page,
  request,
}) => {
  await openSeeded(page, seed);
  const pageId = await createPageInShell(page, 'Alpha');
  await editorOf(page).click();
  await page.keyboard.type('zebra quokka');
  await save(page);

  await searchUntilFound(page, 'zebra', pageId);
  await expect(results(page).getByRole('button')).toHaveCount(1);
  await expect(resultOf(page, pageId)).toContainText('Alpha');
  await expect(resultOf(page, pageId).getByTestId('page-search-snippet')).toHaveText(
    'zebra quokka',
  );
  await expect(results(page).getByRole('button', { name: 'Alpha zebra quokka' })).toBeVisible();

  await search(page, 'Alpha');
  await expect(resultOf(page, pageId)).toHaveText('Alpha');
  await expect(snippets(page)).toHaveCount(0);

  // The text follows an edit: the old word is gone from the search.
  await closeDialog(page);
  await editorOf(page).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('walrus');
  await save(page);
  await searchUntilFound(page, 'walrus', pageId);
  await search(page, 'zebra');
  await expect(results(page)).toHaveText('No matching pages');

  // A member sees the page by its text only while it may be read.
  const member = await addMember(request, { ...seed, pageId });
  await member.setLevel('read');
  await switchStubUser(page, member.subject);
  await expectWorkspace(page, seed.workspaceId);
  await search(page, 'walrus');
  await expect(resultOf(page, pageId)).toContainText('walrus');
  const grant = `/v1/workspaces/${seed.workspaceId}/pages/${pageId}/grants/${member.subject}`;
  const denied = await request.put(grant, {
    headers: { authorization: `Bearer stub:${seed.owner}` },
    data: { level: 'none' },
  });
  expect(denied.status()).toBe(200);
  await search(page, 'walrus');
  await expect(results(page)).toHaveText('No matching pages');
});

test('an old page becomes searchable when it is opened, and a long snippet fits a phone', async ({
  page,
  request,
}) => {
  const words = 'The harbour lights were counted twice before the fog came in from the west. ';
  const text = `${words.repeat(4)}Then a numbat crossed the pier. ${words.repeat(4)}`;
  await storeDoc(request, seed, docOf({ type: 'paragraph', content: [text] }));
  await openSeeded(page, seed);
  await expect(editorOf(page)).toContainText('numbat');
  await searchUntilFound(page, 'numbat', seed.pageId);

  await page.setViewportSize({ width: 390, height: 844 });
  const snippet = snippets(page);
  await expect(snippet).toContainText('numbat');
  await expect(snippet).toHaveText(/^….*…$/);
  const isWordVisible = await snippet.evaluate((element) => {
    const node = element.firstChild;
    if (node === null) return false;
    const range = document.createRange();
    const start = (node.textContent ?? '').indexOf('numbat');
    range.setStart(node, start);
    range.setEnd(node, start + 'numbat'.length);
    const word = range.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return word.top >= box.top && word.bottom <= box.bottom && word.right <= window.innerWidth;
  });
  expect(isWordVisible).toBe(true);
  const list = results(page);
  expect(await list.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});
