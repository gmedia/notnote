import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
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
} from './editor-harness.ts';
import type { SeededPage } from './editor-harness.ts';
import { choosePageOption, expectPageOptionDisabled, pageOption } from './shell-helpers.ts';

/** The open page asks every 4 seconds whether it may still be read. */
const ACCESS_CHECK = 'afterSeq=9223372036854775807';
const FORMATS = ['Markdown', 'HTML'] as const;

let seed: SeededPage;

test.beforeEach(async ({ request }) => {
  seed = await seedPage(request);
});
test.afterEach(() => removeWorkspace(seed));

const exportStatus = (page: Page) => page.getByTestId('page-export-status');

async function exportFile(page: Page, format: (typeof FORMATS)[number]) {
  const started = page.waitForEvent('download');
  await choosePageOption(page, `Export as ${format}`);
  const download = await started;
  const text = await readFile(await download.path(), 'utf8');
  return { name: download.suggestedFilename(), text };
}

function htmlFile(title: string, body: string): string {
  return `<!doctype html>\n<html>\n<head>\n<meta charset="utf-8">\n<title>${title}</title>\n</head>\n<body>${body}</body>\n</html>\n`;
}

function trackRequests(page: Page): string[] {
  const sent: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (!url.startsWith('blob:') && !url.includes(ACCESS_CHECK)) sent.push(url);
  });
  return sent;
}

async function trackObjectUrls(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const log: string[] = [];
    Object.assign(window, { objectUrlLog: log });
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (source) => {
      const url = create(source);
      log.push(`create ${url}`);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      log.push(`revoke ${url}`);
      revoke(url);
    };
  });
  return () => page.evaluate(() => (window as unknown as { objectUrlLog: string[] }).objectUrlLog);
}

test('exports typed blocks and unsaved text without a request', async ({ page }) => {
  const objectUrls = await trackObjectUrls(page);
  const editor = await openEditor(page, seed);
  await editor.click();
  await runSlash(page, 'h2', 'heading2');
  await page.keyboard.type('Plan');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Some ');
  await page.keyboard.press('ControlOrMeta+b');
  await page.keyboard.type('bold');
  await page.keyboard.press('ControlOrMeta+b');
  await page.keyboard.type(' text');
  await page.keyboard.press('Enter');
  await runSlash(page, 'ul', 'bulletList');
  await page.keyboard.type('outer');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.type('inner');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await runSlash(page, 'quote', 'blockquote');
  await page.keyboard.type('Wise words');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await runSlash(page, 'code', 'codeBlock');
  await page.keyboard.type('a < b');
  await page.keyboard.press('Enter');
  await page.keyboard.type('**c**');
  await expect(editor.locator('ul ul')).toHaveText('inner');
  await save(page);

  const markdownOf = (code: string) =>
    `# Blocks\n\n## Plan\n\nSome **bold** text\n\n- outer\n  - inner\n\n> Wise words\n\n\`\`\`\n${code}\n\`\`\`\n`;
  const htmlOf = (code: string) =>
    htmlFile(
      'Blocks',
      `<h2>Plan</h2><p>Some <strong>bold</strong> text</p><ul><li>outer<ul><li>inner</li></ul></li></ul><blockquote><p>Wise words</p></blockquote><pre><code>${code}</code></pre><p></p>`,
    );
  expect(await exportFile(page, 'Markdown')).toEqual({
    name: 'Blocks.md',
    text: markdownOf('a < b\n**c**'),
  });
  expect(await exportFile(page, 'HTML')).toEqual({
    name: 'Blocks.html',
    text: htmlOf('a &lt; b\n**c**'),
  });
  await expect(statusOf(page)).toHaveText('Saved');
  await expect(exportStatus(page)).toHaveText('');

  await editor.focus();
  await page.keyboard.type('new');
  await page.keyboard.press('ArrowLeft');
  await expect(statusOf(page)).toHaveAttribute('data-state', 'dirty');
  const sent = trackRequests(page);
  const shown = await editor.innerHTML();
  expect((await exportFile(page, 'Markdown')).text).toBe(markdownOf('a < b\n**c**new'));
  expect((await exportFile(page, 'HTML')).text).toBe(htmlOf('a &lt; b\n**c**new'));
  await expect.poll(async () => (await objectUrls()).length).toBe(8);
  const log = await objectUrls();
  const urlsOf = (action: string) =>
    log.filter((line) => line.startsWith(action)).map((line) => line.slice(action.length));
  expect(urlsOf('revoke ')).toEqual(urlsOf('create '));
  expect(sent).toEqual([]);
  // Live sync may have stored the text by now. The export itself is never an error or a new load.
  await expect(statusOf(page)).toHaveAttribute('data-state', /^(dirty|saving|saved)$/);
  expect(await editor.innerHTML()).toBe(shown);

  await expect(editor).toBeFocused();
  await page.keyboard.type('X');
  await expect(editor.locator('pre')).toContainText('**c**neXw');
});

test('exports an empty page, and names the file after an unusual title', async ({ page }) => {
  const editor = await openEditor(page, seed);
  expect(await exportFile(page, 'Markdown')).toEqual({ name: 'Blocks.md', text: '# Blocks\n' });
  expect(await exportFile(page, 'HTML')).toEqual({
    name: 'Blocks.html',
    text: htmlFile('Blocks', '<p></p>'),
  });
  await expect(editor).toHaveText('');
  await expect(statusOf(page)).toHaveAttribute('data-state', 'ready');

  const title = `Q1/Q2 "plan" 'b'`;
  const field = page.getByLabel('Page title', { exact: true });
  await field.fill(title);
  await field.press('Enter');
  await expect(page.locator(`#treeitem-${seed.pageId}`)).toContainText(title);
  expect(await exportFile(page, 'Markdown')).toEqual({
    name: `Q1_Q2 _plan_ 'b'.md`,
    text: `# ${title}\n`,
  });
  expect(await exportFile(page, 'HTML')).toEqual({
    name: `Q1_Q2 _plan_ 'b'.html`,
    text: htmlFile(title, '<p></p>'),
  });
});

test('waits for the content, and works for a member who may only read', async ({
  page,
  request,
}) => {
  await storeDoc(request, seed, docOf({ type: 'paragraph', content: ['shared'] }));
  const member = await addMember(request, seed);
  await member.setLevel('read');
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    (url) => url.pathname === seed.updatesPath && !url.search.includes(ACCESS_CHECK),
    async (route) => {
      await gate;
      await route.continue();
    },
  );
  await openSeeded(page, { ...seed, owner: member.subject });
  await expect(statusOf(page)).toHaveAttribute('data-state', 'loading');
  for (const format of FORMATS) await expectPageOptionDisabled(page, `Export as ${format}`);
  release();
  await expect(editorOf(page)).toHaveText('shared');
  await expect(page.getByTestId('content-read-only')).toBeVisible();
  expect((await exportFile(page, 'Markdown')).text).toBe('# Blocks\n\nshared\n');
  expect((await exportFile(page, 'HTML')).text).toBe(htmlFile('Blocks', '<p>shared</p>'));
});

test('waits for the stored content when a page is opened again with queued text', async ({
  page,
  request,
}) => {
  await storeDoc(request, seed, docOf({ type: 'paragraph', content: ['stored'] }));
  const response = await request.post(`/v1/workspaces/${seed.workspaceId}/pages`, {
    headers: { authorization: `Bearer stub:${seed.owner}` },
    data: { title: 'Other', parentId: null },
  });
  expect(response.status()).toBe(201);
  const { id: otherId } = (await response.json()) as { id: string };
  await page.routeWebSocket(/\/collab/, (ws) => ws.close());
  let isReopened = false;
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    (url) => url.pathname === seed.updatesPath && !url.search.includes(ACCESS_CHECK),
    async (route) => {
      if (route.request().method() === 'POST') return route.abort();
      if (isReopened) await gate;
      return route.continue();
    },
  );
  await openSeeded(page, seed);
  const editor = editorOf(page);
  await expect(editor).toHaveText('stored');
  await editor.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' queued');
  await page.locator(`#treeitem-${otherId}`).click();
  await expect(editor).toHaveText('');
  expect((await exportFile(page, 'Markdown')).text).toBe('# Other\n');

  isReopened = true;
  await page.locator(`#treeitem-${seed.pageId}`).click();
  await expect(editor).toHaveText('stored queued');
  for (const format of FORMATS) await expectPageOptionDisabled(page, `Export as ${format}`);
  release();
  await expect(await pageOption(page, 'Export as Markdown')).toBeEnabled();
  await page.keyboard.press('Escape');
  expect((await exportFile(page, 'Markdown')).text).toBe('# Blocks\n\nstored queued\n');
});

test('names what a file does not have, also for a page of a newer version', async ({
  page,
  request,
}) => {
  await storeDoc(
    request,
    seed,
    docOf(
      { type: 'paragraph', content: ['known'] },
      { type: 'childPage', attrs: { pageId: 'y', title: 'Child' } },
      { type: 'kanban', content: [{ type: 'paragraph', content: ['card'] }] },
    ),
  );
  await openSeeded(page, seed);
  await expect(page.getByTestId('content-newer-version')).toBeVisible();
  expect((await exportFile(page, 'Markdown')).text).toBe(
    '# Blocks\n\nknown\n\n<!-- child_page -->\n\ncard\n',
  );
  await expect(exportStatus(page)).toHaveText(
    'The Markdown file was created, but it does not have everything. Not exported completely: kanban (1), child_page (1)',
  );
});
