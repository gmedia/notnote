import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import {
  addMember,
  editorOf,
  openEditor,
  openSeeded,
  removeWorkspace,
  seedPage,
} from './editor-harness.ts';
import type { SeededPage } from './editor-harness.ts';
import {
  choosePageOption,
  closeDialog,
  createPageInShell,
  expectPageOptionDisabled,
  expectWorkspace,
  save,
  switchStubUser,
} from './shell-helpers.ts';

let seed: SeededPage;

test.beforeEach(async ({ request }) => {
  seed = await seedPage(request);
});
test.afterEach(() => removeWorkspace(seed));

const dialogOf = (page: Page) => page.getByRole('dialog', { name: 'Version history' });
const numbersOf = (page: Page) => page.getByTestId('version-number');
const rowOf = (page: Page, version: number): Locator =>
  page
    .getByTestId('version-row')
    .filter({ has: page.getByText(`Version ${version}`, { exact: true }) });

async function openHistory(page: Page): Promise<void> {
  await choosePageOption(page, 'Version history');
  await expect(dialogOf(page)).toBeVisible();
  await expect(page.getByTestId('page-history-status')).toHaveAttribute('data-state', 'ready');
}

async function saveVersion(page: Page, version: number): Promise<void> {
  await page.getByTestId('save-version').click();
  await expect(page.getByTestId('page-history-save-status')).toHaveText(`Saved version ${version}`);
  await expect(numbersOf(page).first()).toHaveText(`Version ${version}`);
}

async function typeAtEnd(page: Page, text: string): Promise<void> {
  await editorOf(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(text);
}

test('a saved version can be compared with the page and restored for good', async ({ page }) => {
  await page.goto('/');
  await switchStubUser(page, seed.owner);
  await expectWorkspace(page, seed.workspaceId);
  const pageId = await createPageInShell(page, `History ${randomBytes(4).toString('hex')}`);
  const editor = editorOf(page);
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await typeAtEnd(page, 'First draft of the plan');
  await save(page);

  await openHistory(page);
  await expect(page.getByTestId('page-history-empty')).toHaveText('No versions yet');
  await saveVersion(page, 1);
  await page.getByTestId('save-version').click();
  await expect(page.getByTestId('page-history-save-status')).toHaveText(
    'No changes since the latest version',
  );
  await expect(numbersOf(page)).toHaveText(['Version 1']);
  await closeDialog(page);
  // Not only closed, but also gone from the screen.
  await expect(page.locator('dialog.nn-versions')).toBeHidden();

  await typeAtEnd(page, ' with more words');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Second paragraph');
  await save(page);
  await openHistory(page);
  await saveVersion(page, 2);
  await expect(numbersOf(page)).toHaveText(['Version 2', 'Version 1']);

  await page.getByRole('button', { name: 'View changes in version 2', exact: true }).click();
  await expect(rowOf(page, 2).getByTestId('diff-same')).toHaveText('No differences');
  await page.getByRole('button', { name: 'View changes in version 1', exact: true }).click();
  const diff = rowOf(page, 1).getByTestId('version-diff');
  await expect(diff.getByRole('heading')).toHaveText('Changes from current to version 1');
  await expect(diff.getByTestId('diff-summary')).toHaveText(
    '1 changed, 0 added, 1 removed, 0 moved',
  );
  await expect(diff.locator('[data-state="changed"] del')).toHaveText(' with more words');
  await expect(diff.locator('[data-state="removed"]')).toContainText('Second paragraph');

  await page.getByRole('button', { name: 'Restore version 1', exact: true }).click();
  await expect(editor).toContainText('Second paragraph');
  await page.getByRole('button', { name: 'Confirm restore version 1', exact: true }).click();
  await expect(page.getByTestId('page-history-restore-status')).toHaveText('Restored version 1');
  await expect(numbersOf(page)).toHaveText(['Version 3', 'Version 2', 'Version 1']);
  await closeDialog(page);
  await expect(editor).toHaveText('First draft of the plan');
  await save(page);

  await page.reload();
  // The test user is not kept over a reload.
  await openSeeded(page, { ...seed, pageId });
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await expect(editor).toHaveText('First draft of the plan');
  await openHistory(page);
  await expect(numbersOf(page)).toHaveText(['Version 3', 'Version 2', 'Version 1']);
});

test('a restored version reaches the other tabs and is saved without live sync', async ({
  browser,
  page,
}) => {
  const editor = await openEditor(page, seed);
  const other = await browser.newPage();
  const otherEditor = await openEditor(other, seed);
  await typeAtEnd(page, 'shared start');
  await save(page);
  await openHistory(page);
  await saveVersion(page, 1);
  await closeDialog(page);
  await typeAtEnd(page, ' and then some');
  await expect(otherEditor).toHaveText('shared start and then some');
  const restore = async () => {
    await openHistory(page);
    await page.getByRole('button', { name: 'Restore version 1', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm restore version 1', exact: true }).click();
    await expect(page.getByTestId('page-history-restore-status')).toHaveText('Restored version 1');
    await closeDialog(page);
    await expect(editor).toHaveText('shared start');
  };
  await restore();
  await expect(otherEditor).toHaveText('shared start');
  await other.close();

  await page.routeWebSocket(/\/collab/, (ws) => ws.close());
  await page.reload();
  await openSeeded(page, seed);
  await typeAtEnd(page, ' over http');
  await save(page);
  await restore();
  await save(page);
  await page.reload();
  await openSeeded(page, seed);
  await expect(editor).toHaveText('shared start');
});

test('an edited page that stays open stores a version by itself', async ({ page }) => {
  await page.clock.install();
  await openEditor(page, seed);
  await typeAtEnd(page, 'kept by the timer');
  await save(page);
  const stored = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/versions'),
  );
  await page.clock.fastForward('05:00');
  expect((await stored).status()).toBe(201);
  await openHistory(page);
  await expect(numbersOf(page)).toHaveText(['Version 1']);
  await page.getByRole('button', { name: 'View changes in version 1', exact: true }).click();
  await expect(page.getByTestId('diff-same')).toBeVisible();
});

test('a failed request is shown, and a reader is not offered the history', async ({
  page,
  request,
}) => {
  let isDown = true;
  await page.route(/\/versions$/, (route) =>
    isDown ? route.fulfill({ status: 503, json: {} }) : route.continue(),
  );
  await openEditor(page, seed);
  await choosePageOption(page, 'Version history');
  await expect(page.getByTestId('page-history-error')).toBeVisible();
  await page.getByTestId('save-version').click();
  await expect(page.getByTestId('page-history-action-error')).toBeVisible();
  isDown = false;
  await dialogOf(page).getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByTestId('page-history-empty')).toBeVisible();
  await closeDialog(page);

  const member = await addMember(request, seed);
  await member.setLevel('read');
  await openSeeded(page, { ...seed, owner: member.subject });
  await expect(page.getByTestId('content-read-only')).toBeVisible();
  await expectPageOptionDisabled(page, 'Version history');
});
