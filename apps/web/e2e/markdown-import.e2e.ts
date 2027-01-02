import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import {
  choosePageOption,
  chooseWorkspace,
  pressSave,
  save,
  switchStubUser,
  workspaceOption,
} from './shell-helpers.ts';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';

const workspacesToClean: string[] = [];

test.afterEach(async () => {
  const ids = workspacesToClean.splice(0);
  if (ids.length === 0) return;
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    await pool.query('DELETE FROM workspaces WHERE id = ANY($1::uuid[])', [ids]);
  } finally {
    await pool.end();
  }
});

const auth = (subject: string) => ({ authorization: `Bearer stub:${subject}` });

async function createWorkspace(
  request: APIRequestContext,
  subject: string,
  slug: string,
): Promise<string> {
  const response = await request.post(`${apiOrigin}/v1/workspaces`, {
    headers: auth(subject),
    data: { name: slug, slug },
  });
  expect(response.status()).toBe(201);
  const { id } = (await response.json()) as { id: string };
  workspacesToClean.push(id);
  return id;
}

async function createPage(
  request: APIRequestContext,
  workspaceId: string,
  subject: string,
  title: string,
  parentId: string | null = null,
): Promise<string> {
  const response = await request.post(`${apiOrigin}/v1/workspaces/${workspaceId}/pages`, {
    headers: auth(subject),
    data: { title, parentId },
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

async function listPages(
  request: APIRequestContext,
  workspaceId: string,
  subject: string,
): Promise<
  Array<{ readonly id: string; readonly title: string; readonly parentId: string | null }>
> {
  const response = await request.get(`${apiOrigin}/v1/workspaces/${workspaceId}/pages`, {
    headers: auth(subject),
  });
  expect(response.status()).toBe(200);
  return (await response.json()) as Array<{
    readonly id: string;
    readonly title: string;
    readonly parentId: string | null;
  }>;
}

async function openWorkspace(page: Page, subject: string, workspaceId: string): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchStubUser(page, subject);
  await expect(workspaceOption(page, workspaceId)).toHaveCount(1);
  await chooseWorkspace(page, workspaceId);
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);
}

function treeItem(page: Page, title: string): Locator {
  return page
    .getByRole('tree', { name: 'Pages' })
    .locator('[role="treeitem"][data-page-id]')
    .filter({ has: page.locator(':scope > .nn-treeitem-row').getByText(title, { exact: true }) });
}

const editorOf = (page: Page): Locator =>
  page.locator('section[aria-label="Page content"] [data-testid="content-editor"] .ProseMirror');

async function openPage(page: Page, pageId: string): Promise<Locator> {
  await page.locator(`#treeitem-${pageId} > .nn-treeitem-row .nn-page-label`).click();
  await expect(page.locator(`#treeitem-${pageId}`)).toHaveAttribute('aria-selected', 'true');
  const editor = editorOf(page);
  await expect(editor).toBeVisible();
  return editor;
}

async function expandParent(page: Page, pageId: string): Promise<void> {
  const item = page.locator(`#treeitem-${pageId}`);
  if ((await item.getAttribute('aria-expanded')) === 'true') return;
  await item
    .locator(':scope > .nn-treeitem-row')
    .getByRole('button', { name: 'Expand node' })
    .click();
  await expect(item).toHaveAttribute('aria-expanded', 'true');
}

async function openSidebarImport(page: Page): Promise<Locator> {
  await page.locator('#workspace-switcher').click();
  await page.getByRole('menuitem', { name: 'Import Markdown', exact: true }).click();
  const panel = page.getByTestId('markdown-import-panel');
  await expect(panel).toBeVisible();
  return panel;
}

async function setMarkdownFiles(
  page: Page,
  files: readonly { readonly name: string; readonly text: string }[],
): Promise<void> {
  await page.getByTestId('markdown-import-file-input').setInputFiles(
    files.map(({ name, text }) => ({
      name,
      mimeType: 'text/markdown',
      buffer: Buffer.from(text, 'utf8'),
    })),
  );
}

async function waitFinished(page: Page): Promise<void> {
  await expect(page.getByTestId('markdown-import-status')).toHaveAttribute(
    'data-state',
    /^(done|cancelled|refused)$/,
    { timeout: 45_000 },
  );
}

test('imports three Markdown files inside the open page, reports losses, and survives a reload', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const runId = randomBytes(4).toString('hex');
  const subject = `md-three-${runId}`;
  const workspaceId = await createWorkspace(request, subject, `ws-md-three-${runId}`);
  const parentId = await createPage(request, workspaceId, subject, 'Parent page');
  await openWorkspace(page, subject, workspaceId);

  const parentEditor = await openPage(page, parentId);
  await expect(parentEditor).toHaveText('');
  await expect(page.getByTestId('markdown-import-prompt')).toBeVisible();

  // The sidebar menu opens the panel, and the empty page prompt opens it too.
  const sidebarPanel = await openSidebarImport(page);
  await expect(sidebarPanel).toBeVisible();
  await page.getByRole('button', { name: 'Close Markdown import', exact: true }).click();
  await expect(page.getByTestId('markdown-import-panel')).toHaveCount(0);
  await page.getByRole('button', { name: 'Import Markdown', exact: true }).click();
  const panel = page.getByTestId('markdown-import-panel');
  await expect(panel).toBeVisible();
  await expect(page.getByTestId('markdown-import-destination')).toHaveValue('inside');
  await expect(page.getByTestId('markdown-import-destination')).toContainText(
    'Inside "Parent page"',
  );

  await setMarkdownFiles(page, [
    {
      name: 'plan.md',
      text: '# Project plan\n\nFirst **bold** paragraph.\n\n- one\n- two\n',
    },
    {
      name: 'notes.md',
      text: 'Notes without heading\n\nSecond paragraph.\n',
    },
    {
      name: 'loss.md',
      text: '# Losses\n\n$$x^2$$\n\n**`code`**\n\n[bad](javascript:alert(1))\n',
    },
  ]);
  await waitFinished(page);
  await expect(page.getByTestId('markdown-import-status')).toContainText('3 created');
  const results = page.getByTestId('markdown-import-result');
  await expect(results).toHaveCount(3);
  await expect(results.nth(0)).toHaveAttribute('data-file', 'plan.md');
  await expect(results.nth(0)).toContainText('Created page "Project plan"');
  await expect(results.nth(1)).toContainText('Created page "notes"');
  await expect(results.nth(2)).toContainText('Created page "Losses"');
  await expect(results.nth(2)).toContainText('bold (1)');
  await expect(results.nth(2)).not.toContainText('equation');
  await expect(results.nth(2)).toContainText('link (1)');
  await expect(page.locator(`#treeitem-${parentId}`)).toHaveAttribute('aria-selected', 'true');

  const created = await listPages(request, workspaceId, subject);
  expect(
    created
      .filter((item) => item.parentId === parentId)
      .map((item) => item.title)
      .sort(),
  ).toEqual(['Losses', 'Project plan', 'notes']);

  await expandParent(page, parentId);
  await expect(treeItem(page, 'Project plan')).toHaveCount(1);
  await expect(treeItem(page, 'notes')).toHaveCount(1);
  await expect(treeItem(page, 'Losses')).toHaveCount(1);

  const planId = created.find((item) => item.title === 'Project plan')?.id;
  expect(planId).toBeTruthy();
  const planEditor = await openPage(page, planId ?? '');
  await expect(planEditor).toContainText('First bold paragraph.');
  await expect(planEditor.locator('strong')).toHaveText('bold');
  await expect(planEditor.locator('li')).toHaveCount(2);
  await expect(page.getByLabel('Page title', { exact: true })).toHaveValue('Project plan');
  await planEditor.locator('li').last().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' edited');
  await pressSave(page);
  await save(page);
  await expect(planEditor).toContainText('two edited');

  const notesId = created.find((item) => item.title === 'notes')?.id;
  expect(notesId).toBeTruthy();
  const notesEditor = await openPage(page, notesId ?? '');
  await expect(notesEditor).toContainText('Notes without heading');
  await expect(notesEditor).toContainText('Second paragraph.');

  // Reload and come back: pages and content are still there, and nothing was put in browser storage.
  expect(await page.evaluate(() => JSON.stringify(window.localStorage))).not.toContain(
    'Project plan',
  );
  await page.reload();
  await openWorkspace(page, subject, workspaceId);
  await expandParent(page, parentId);
  const reloadedPlan = await openPage(page, planId ?? '');
  await expect(reloadedPlan).toContainText('First bold paragraph.');
  await expect(reloadedPlan.locator('strong')).toHaveText('bold');
  await expect(reloadedPlan).toContainText('two edited');
  await expect(page.getByLabel('Page title', { exact: true })).toHaveValue('Project plan');
});

test('refuses a file over 1 MB while importing the others, including by dropping them', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const runId = randomBytes(4).toString('hex');
  const subject = `md-large-${runId}`;
  const workspaceId = await createWorkspace(request, subject, `ws-md-large-${runId}`);
  await openWorkspace(page, subject, workspaceId);

  await expect(page.getByTestId('markdown-import-prompt')).toBeVisible();
  const big = Buffer.alloc(1_048_577, 0x61).toString('base64');
  await page.locator('.nn-empty-state').evaluate(
    (element, given) => {
      const data = new DataTransfer();
      const small = new File(
        [Uint8Array.from(atob(given.small), (char) => char.charCodeAt(0))],
        'small.md',
        {
          type: 'text/markdown',
        },
      );
      const large = new File(
        [Uint8Array.from(atob(given.big), (char) => char.charCodeAt(0))],
        'large.md',
        {
          type: 'text/markdown',
        },
      );
      data.items.add(small);
      data.items.add(large);
      const box = element.getBoundingClientRect();
      const common = { bubbles: true, cancelable: true };
      const init = {
        ...common,
        dataTransfer: data,
        clientX: box.left + 20,
        clientY: box.top + 20,
      };
      element.dispatchEvent(new DragEvent('dragover', init));
      element.dispatchEvent(new DragEvent('drop', init));
    },
    {
      small: Buffer.from('# Small page\n\nHello from the small file.', 'utf8').toString('base64'),
      big,
    },
  );

  await expect(page.getByTestId('markdown-import-panel')).toBeVisible();
  await waitFinished(page);
  await expect(page.getByTestId('markdown-import-status')).toContainText('1 created, 1 refused');
  const results = page.getByTestId('markdown-import-result');
  await expect(results).toHaveCount(2);
  await expect(results.nth(0)).toContainText('Created page "Small page"');
  await expect(results.nth(1)).toHaveAttribute('data-status', 'refused');
  await expect(results.nth(1)).toContainText('larger than');
  await expect(results.nth(1)).toContainText('1 MB');

  const pages = await listPages(request, workspaceId, subject);
  expect(pages.map((item) => item.title)).toEqual(['Small page']);
  await expect(treeItem(page, 'Small page')).toHaveCount(1);

  await page.setViewportSize({ width: 390, height: 844 });
  const panel = page.getByTestId('markdown-import-panel');
  const box = await panel.boundingBox();
  expect(box).not.toBeNull();
  expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? 999)).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= 390)).toBe(true);
});

test('cancels an import after the first page and keeps the created page named', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const runId = randomBytes(4).toString('hex');
  const subject = `md-cancel-${runId}`;
  const workspaceId = await createWorkspace(request, subject, `ws-md-cancel-${runId}`);
  await openWorkspace(page, subject, workspaceId);

  let posts = 0;
  let release = (): void => undefined;
  const secondGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/v1/workspaces/*/pages', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    posts += 1;
    if (posts === 2) {
      await secondGate;
      try {
        await route.abort();
      } catch {
        // The cancelled request was already aborted.
      }
      return;
    }
    await route.continue();
  });

  await page.getByRole('button', { name: 'Import Markdown', exact: true }).click();
  await expect(page.getByTestId('markdown-import-panel')).toBeVisible();
  await setMarkdownFiles(page, [
    { name: 'one.md', text: '# One\n\nFirst body' },
    { name: 'two.md', text: '# Two\n\nSecond body' },
    { name: 'three.md', text: '# Three\n\nThird body' },
  ]);
  await expect.poll(() => posts).toBe(2);
  await page.getByTestId('markdown-import-cancel').click();
  release();
  await waitFinished(page);
  await expect(page.getByTestId('markdown-import-status')).toHaveAttribute(
    'data-state',
    'cancelled',
  );
  const results = page.getByTestId('markdown-import-result');
  await expect(results).toHaveCount(3);
  await expect(results.nth(0)).toHaveAttribute('data-status', 'created');
  await expect(results.nth(0)).toContainText('Created page "One"');
  await expect(results.nth(1)).toHaveAttribute('data-status', 'cancelled');
  await expect(results.nth(2)).toHaveAttribute('data-status', 'cancelled');

  const pages = await listPages(request, workspaceId, subject);
  expect(pages.map((item) => item.title)).toEqual(['One']);
  await expect(treeItem(page, 'One')).toHaveCount(1);
});

test('exports a page as Markdown and imports it again with the same content', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const runId = randomBytes(4).toString('hex');
  const subject = `md-round-${runId}`;
  const workspaceId = await createWorkspace(request, subject, `ws-md-round-${runId}`);
  await openWorkspace(page, subject, workspaceId);
  await page.route('https://example.com/**', (route) => route.abort());

  const sourceMarkdown = [
    '# Round trip',
    '',
    '# Heading one',
    '',
    '## Heading two',
    '',
    '### Heading three',
    '',
    '#### Heading four',
    '',
    'Paragraph with **bold**, *italic*, ~~strike~~, `code` and [link](https://example.com/page).',
    '',
    '- bullet one',
    '  - nested bullet',
    '- bullet two',
    '',
    '1. first',
    '2. second',
    '',
    '- [x] done task',
    '- [ ] open task',
    '',
    '> A quote',
    '>',
    '> second quote line',
    '',
    '```ts',
    'const value = 1 < 2;',
    '```',
    '',
    '---',
    '',
    '| A | B |',
    '| --- | --- |',
    '| one | two |',
    '| three | four |',
    '',
    '![Cat](https://example.com/cat.png)',
    '',
  ].join('\n');

  await page.getByRole('button', { name: 'Import Markdown', exact: true }).click();
  await setMarkdownFiles(page, [{ name: 'round-trip.md', text: sourceMarkdown }]);
  await waitFinished(page);
  await expect(page.getByTestId('markdown-import-status')).toContainText('1 created');

  const pages = await listPages(request, workspaceId, subject);
  const sourcePage = pages.find((item) => item.title === 'Round trip');
  expect(sourcePage).toBeTruthy();
  const sourceId = sourcePage?.id ?? '';
  const sourceEditor = await openPage(page, sourceId);
  await expect(sourceEditor.locator('h1')).toHaveText('Heading one');
  await expect(sourceEditor.locator('h2')).toHaveText('Heading two');
  await expect(sourceEditor.locator('h3')).toHaveText('Heading three');
  await expect(sourceEditor.locator('h4')).toHaveText('Heading four');
  await expect(sourceEditor.locator('strong')).toHaveText('bold');
  await expect(sourceEditor.locator('em')).toHaveText('italic');
  await expect(sourceEditor.locator('s')).toHaveText('strike');
  await expect(sourceEditor.locator('p code')).toHaveText('code');
  await expect(sourceEditor.locator('a')).toHaveAttribute('href', 'https://example.com/page');
  await expect(sourceEditor.locator('ul ul li')).toHaveCount(1);
  await expect(sourceEditor.locator('ol li')).toHaveCount(2);
  await expect(sourceEditor.locator('input[type="checkbox"]')).toHaveCount(2);
  await expect(sourceEditor.locator('input[type="checkbox"]:checked')).toHaveCount(1);
  await expect(sourceEditor.locator('blockquote')).toContainText('A quote');
  await expect(sourceEditor.locator('pre')).toContainText('const value = 1 < 2;');
  await expect(sourceEditor.locator('hr')).toHaveCount(1);
  await expect(sourceEditor.locator('table tr')).toHaveCount(3);
  await expect(sourceEditor.locator('img')).toHaveCount(1);
  const sourceHtml = await sourceEditor.innerHTML();

  const started = page.waitForEvent('download');
  await choosePageOption(page, 'Export as Markdown');
  const download = await started;
  const exportedName = download.suggestedFilename();
  const exportedText = await readFile(await download.path(), 'utf8');
  expect(exportedText).toContain('# Round trip');
  expect(exportedText).toContain('## Heading two');
  expect(exportedText).toContain('**bold**');

  await openSidebarImport(page);
  await page.getByTestId('markdown-import-destination').selectOption('top');
  await page.getByTestId('markdown-import-file-input').setInputFiles({
    name: exportedName,
    mimeType: 'text/markdown',
    buffer: Buffer.from(exportedText, 'utf8'),
  });
  await waitFinished(page);
  await expect(page.getByTestId('markdown-import-status')).toContainText('1 created');
  const afterImport = await listPages(request, workspaceId, subject);
  const imported = afterImport.filter(
    (item) => item.title === 'Round trip' && item.id !== sourceId,
  );
  expect(imported).toHaveLength(1);
  const importedId = imported[0]?.id ?? '';
  expect(importedId).not.toBe('');
  const importedEditor = await openPage(page, importedId);
  await expect(importedEditor.locator('h1')).toHaveText('Heading one');
  await expect(importedEditor.locator('h2')).toHaveText('Heading two');
  expect(await importedEditor.innerHTML()).toBe(sourceHtml);
});
