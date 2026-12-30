import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { chooseWorkspace } from './shell-helpers.ts';

const ALICE = { authorization: 'Bearer stub:alice' };
const UPDATES = /\/v1\/workspaces\/[^/]+\/pages\/[^/]+\/updates/;
const MAX_UPDATE_BYTES = 1_048_576;

async function postForId(
  request: APIRequestContext,
  path: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await request.post(path, { headers: ALICE, data });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

const textOf = (page: Page): Promise<string> =>
  page
    .locator('[data-testid="content-editor"] .ProseMirror')
    .evaluate((editor) => [...editor.children].map((block) => block.textContent).join('\n'));

async function open(page: Page, workspaceId: string, pageId: string): Promise<void> {
  await chooseWorkspace(page, workspaceId);
  await page.locator(`#treeitem-${pageId}`).click();
  await expect(page.getByTestId('content-status')).toHaveAttribute('data-state', 'ready');
}

/** Adds paragraphs at the end with one paste event. */
async function paste(page: Page, text: string): Promise<void> {
  const editor = page.locator('[data-testid="content-editor"] .ProseMirror');
  await editor.click();
  await page.keyboard.press('Control+End');
  await editor.evaluate((element, value) => {
    const clipboardData = new DataTransfer();
    const html = value
      .split('\n')
      .map((line) => `<p>${line}</p>`)
      .join('');
    clipboardData.setData('text/html', html);
    clipboardData.setData('text/plain', value);
    element.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  }, text);
}

test('a page above 1 MiB is saved step by step and opens with its whole text', async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const slug = `large-${randomBytes(4).toString('hex')}`;
  const workspaceId = await postForId(request, '/v1/workspaces', { name: slug, slug });
  const pagesPath = `/v1/workspaces/${workspaceId}/pages`;
  const pageId = await postForId(request, pagesPath, { title: 'Large page', parentId: null });
  await page.routeWebSocket(/\/collab/, (ws) => ws.close());
  const saves: Array<{ status: number; bytes: number }> = [];
  page.on('response', (response) => {
    const sent = response.request();
    if (sent.method() !== 'POST' || !UPDATES.test(sent.url())) return;
    const { update } = sent.postDataJSON() as { update: string };
    saves.push({ status: response.status(), bytes: Buffer.from(update, 'base64').byteLength });
  });
  await page.goto('/');
  await open(page, workspaceId, pageId);

  const linesOf = (step: number, bytes: number): string =>
    Array.from({ length: Math.ceil(bytes / 1_000) }, (_, line) =>
      `step ${step} line ${line} `.padEnd(1_000, 'lorem ipsum '),
    ).join('\n');
  // The last step alone is above the limit of one update.
  const steps = [400_000, 400_000, 400_000, 1_200_000].map((bytes, step) => linesOf(step, bytes));
  const requests: number[] = [];
  for (const text of steps) {
    const before = saves.length;
    await paste(page, text);
    await page.getByRole('button', { name: 'Save content', exact: true }).click();
    await expect(page.getByTestId('content-status')).toHaveText('Saved', { timeout: 20_000 });
    requests.push(saves.length - before);
  }
  expect(requests.slice(0, 3)).toEqual([1, 1, 1]);
  expect(requests[3]).toBeGreaterThan(1);
  expect(saves.every(({ status, bytes }) => status === 201 && bytes <= MAX_UPDATE_BYTES)).toBe(
    true,
  );
  await expect(page.getByTestId('pending-content-save-alert')).toHaveCount(0);

  const written = await textOf(page);
  for (const text of steps) expect(written.includes(text.slice(0, 100))).toBe(true);
  expect(written.length).toBeGreaterThan(2_400_000);
  await page.reload();
  await open(page, workspaceId, pageId);
  expect((await textOf(page)) === written).toBe(true);
});
