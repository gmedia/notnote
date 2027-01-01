import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import * as Y from 'yjs';
import { cellIn, gridOf } from './database-cells.ts';
import {
  closeDialog,
  chooseWorkspace,
  openSettings,
  switchStubUser,
  workspaceOption,
} from './shell-helpers.ts';
import { apiOrigin, pgAdminUrl, webOrigin } from './stack-config.ts';
import { buildZip } from '../test/helpers/zip-fixture.ts';

const PLAN_ID = '0123456789abcdef0123456789abcdef';
const OTHER_ID = '11111111111111111111111111111111';
const CHILD_ID = '22222222222222222222222222222222';
const DB_HEX = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const R1 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const R2 = 'cccccccccccccccccccccccccccccccc';
const R3 = 'dddddddddddddddddddddddddddddddd';
const NESTED_DB_HEX = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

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

function fixtureZip(): Buffer {
  const planFolder = `My Plan ${PLAN_ID}`;
  const dbFolder = `Tasks ${DB_HEX}`;
  const zip = buildZip([
    {
      path: `${planFolder}.md`,
      method: 8,
      data: [
        '# My Plan',
        '',
        'First imported paragraph with **bold** text.',
        '',
        `Second paragraph links to [Other Page](Other%20Page%20${OTHER_ID}.md) and [Tasks database](Tasks%20${DB_HEX}.csv).`,
      ].join('\n'),
    },
    {
      path: `${planFolder}/Child Page ${CHILD_ID}.md`,
      method: 8,
      data: '# Child Page\n\nChild body paragraph from export.\n',
    },
    {
      path: `${planFolder}/Milestones ${NESTED_DB_HEX}.csv`,
      method: 8,
      data: 'Name,Status\nKickoff,Done\n',
    },
    {
      path: `Other Page ${OTHER_ID}.md`,
      method: 8,
      data: '# Other Page\n\nOther page body text.\n',
    },
    {
      path: `${dbFolder}.csv`,
      method: 0,
      data: 'Name,Status,Score\nAlpha,Done,999\n',
    },
    {
      path: `${dbFolder}_all.csv`,
      method: 0,
      data: 'Name,Status,Score\nAlpha,Done,10\nBeta,Todo,20\nGamma,Done,30\n',
    },
    {
      path: `${dbFolder}/Alpha ${R1}.md`,
      method: 8,
      data: `# Alpha\n\nStatus: Done\nScore: 10\n\nAlpha row body with a link to [Other Page](../Other%20Page%20${OTHER_ID}.md).\n`,
    },
    {
      path: `${dbFolder}/Beta ${R2}.md`,
      method: 8,
      data: '# Beta\n\nStatus: Todo\nScore: 20\n\nBeta row notes.\n',
    },
    {
      path: `${dbFolder}/Gamma ${R3}.md`,
      method: 8,
      data: '# Gamma\n\nStatus: Done\nScore: 30\n\nGamma row notes.\n',
    },
    {
      path: 'assets/logo.png',
      method: 8,
      data: Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
    },
    { path: '.DS_Store', method: 0, data: 'finder metadata' },
    { path: '__MACOSX/._junk', method: 0, data: 'resource fork' },
  ]);
  return Buffer.from(zip);
}

function treeItem(page: Page, title: string): Locator {
  return page
    .getByRole('tree', { name: 'Pages' })
    .locator('[role="treeitem"][data-page-id]')
    .filter({ has: page.locator(':scope > .nn-treeitem-row').getByText(title, { exact: true }) });
}

async function pageIdOfTreeItem(item: Locator): Promise<string> {
  const id = await item.getAttribute('data-page-id');
  if (id === null || id === '') throw new Error('Tree item has no data-page-id');
  return id;
}

async function expectLinkToPage(anchor: Locator, targetPageId: string): Promise<string> {
  await expect(anchor).toBeVisible();
  const href = await anchor.getAttribute('href');
  expect(href).not.toBeNull();
  const url = new URL(href ?? '', webOrigin);
  expect(url.origin).toBe(webOrigin);
  expect(url.searchParams.get('view')).toBe('page');
  expect(url.searchParams.get('page')).toBe(targetPageId);
  return url.toString();
}

test('imports a Notion Markdown and CSV zip into pages, databases in their place and rows with links and text', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const runId = randomBytes(4).toString('hex');
  const subject = `notion-zip-${runId}`;
  const slug = `ws-notion-zip-${runId}`;

  const wsResponse = await request.post(`${apiOrigin}/v1/workspaces`, {
    headers: { authorization: `Bearer stub:${subject}` },
    data: { name: slug, slug },
  });
  expect(wsResponse.status()).toBe(201);
  const { id: wsId } = (await wsResponse.json()) as { id: string };
  workspacesToClean.push(wsId);

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchStubUser(page, subject);
  await expect(workspaceOption(page, wsId)).toHaveCount(1);
  await chooseWorkspace(page, wsId);
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);

  await openSettings(page);
  const panel = page.locator('section[aria-label="Import Notion"]');
  const exportSection = page.locator(
    'section[aria-label="Import a Notion export (Markdown and CSV)"]',
  );
  await expect(panel).toBeVisible();
  await expect(exportSection).toBeVisible();
  await expect(exportSection.getByText('Markdown & CSV', { exact: false }).first()).toBeVisible();

  // Fits a phone width with no horizontal overflow before running the import.
  await page.setViewportSize({ width: 390, height: 844 });
  const box = await exportSection.boundingBox();
  expect(box).not.toBeNull();
  expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? 999)).toBeLessThanOrEqual(390);
  const fitsPhone = await page.evaluate(() => document.documentElement.scrollWidth <= 390);
  expect(fitsPhone).toBe(true);
  await page.setViewportSize({ width: 1280, height: 900 });

  const fileInput = exportSection.getByTestId('notion-export-file-input');
  await expect(fileInput).toHaveAttribute('accept', '.zip,.md,.csv');
  await fileInput.setInputFiles({
    name: 'notion-export.zip',
    mimeType: 'application/zip',
    buffer: fixtureZip(),
  });
  await exportSection.getByTestId('notion-export-import-button').click();

  const summary = page.getByTestId('notion-export-summary');
  await expect(summary).toBeVisible({ timeout: 45_000 });
  await expect(page.getByTestId('notion-export-error')).toHaveCount(0);
  await expect(page.getByTestId('notion-export-status')).toHaveAttribute('data-state', 'done');
  await expect(page.getByTestId('notion-export-pages-created')).toHaveText('3');
  await expect(page.getByTestId('notion-export-databases-created')).toHaveText('2');
  await expect(page.getByTestId('notion-export-rows-created')).toHaveText('4');
  await expect(page.getByTestId('notion-export-files-skipped')).toHaveText('1');
  await expect(page.getByTestId('notion-export-open-page')).toBeVisible();

  // Save panel screenshots for visual verification when requested by env.
  if (process.env.NOTION_IMPORT_SHOTS_DIR !== undefined) {
    const dir = process.env.NOTION_IMPORT_SHOTS_DIR;
    const dialog = page.locator('dialog.nn-settings');
    await dialog.screenshot({ path: `${dir}/import-panel-light.png` });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await dialog.screenshot({ path: `${dir}/import-panel-dark.png` });
    await page.setViewportSize({ width: 390, height: 844 });
    await dialog.screenshot({ path: `${dir}/import-panel-dark-390.png` });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await page.setViewportSize({ width: 1280, height: 900 });
  }

  await closeDialog(page);

  // Top-level page opens in the page editor with its paragraphs, bold mark and links.
  const myPlanItem = treeItem(page, 'My Plan');
  await expect(myPlanItem).toHaveCount(1, { timeout: 15_000 });
  await myPlanItem.locator('.nn-page-label').click();
  await expect(myPlanItem).toHaveAttribute('aria-selected', 'true');
  const mainEditor = page.locator('section[aria-label="Page content"] .ProseMirror');
  await expect(mainEditor).toBeVisible();
  await expect(
    mainEditor.locator('p').filter({ hasText: 'First imported paragraph' }),
  ).toBeVisible();
  await expect(mainEditor).toContainText('First imported paragraph with bold text.');
  await expect(mainEditor).toContainText(
    'Second paragraph links to Other Page and Tasks database.',
  );
  await expect(mainEditor.locator('strong').filter({ hasText: 'bold' })).toHaveCount(1);

  const otherItem = treeItem(page, 'Other Page');
  await expect(otherItem).toHaveCount(1);
  const otherPageId = await pageIdOfTreeItem(otherItem);
  const pageLinkUrl = await expectLinkToPage(
    mainEditor.locator('a[href]').filter({ hasText: 'Other Page' }).first(),
    otherPageId,
  );
  const urlCheck = await request.get(pageLinkUrl);
  expect(urlCheck.status()).toBe(200);

  const dbLink = mainEditor.locator('a[href]').filter({ hasText: 'Tasks database' }).first();
  const dbLinkHref = await dbLink.getAttribute('href');
  expect(dbLinkHref).not.toBeNull();
  const dbUrl = new URL(dbLinkHref ?? '', webOrigin);
  expect(dbUrl.origin).toBe(webOrigin);
  expect(dbUrl.searchParams.get('db')).toBeTruthy();

  // Child page is nested under My Plan and opens with its body text.
  const childItem = treeItem(page, 'Child Page');
  if ((await myPlanItem.getAttribute('aria-expanded')) !== 'true') {
    await myPlanItem
      .locator(':scope > .nn-treeitem-row')
      .getByRole('button', { name: 'Expand node' })
      .click();
  }
  await expect(childItem).toHaveCount(1);
  await childItem.locator('.nn-page-label').click();
  await expect(childItem).toHaveAttribute('aria-selected', 'true');
  await expect(mainEditor).toContainText('Child body paragraph from export.');

  // The database in the folder of My Plan is inside that page: in the tree and on the page itself.
  const nestedDb = myPlanItem.locator('[role="treeitem"][data-kind="database"]');
  await expect(nestedDb).toHaveText('Milestones');
  await myPlanItem.locator(':scope > .nn-treeitem-row .nn-page-label').click();
  await page
    .locator('section[aria-label="Databases in this page"]')
    .getByRole('button', { name: 'Milestones', exact: true })
    .click();
  await expect(nestedDb).toHaveAttribute('aria-selected', 'true');
  await expect(gridOf(page.locator('section[aria-label="Databases"]'))).toContainText('Kickoff');
  await expect(page.getByTestId('breadcrumb-ancestor')).toHaveText(['My Plan']);

  // The database at the top of the export appears in the list of databases and opens with its columns, 3 rows and cell values.
  const dbList = page.locator('section[aria-label="Database list"]');
  await expect(dbList).not.toContainText('Milestones');
  const dbButton = dbList.locator('button[data-data-source-id]').filter({ hasText: 'Tasks' });
  await expect(dbButton).toHaveCount(1);
  expect(dbUrl.searchParams.get('db')).toBe(await dbButton.getAttribute('data-data-source-id'));
  await dbButton.click();

  const dbPanel = page.locator('section[aria-label="Databases"]');
  await expect(dbPanel).toBeVisible();
  const grid = gridOf(dbPanel);
  await expect(grid).toBeVisible();
  await expect(grid.locator('thead th').filter({ hasText: 'Name' })).toHaveCount(1);
  await expect(grid.locator('thead th').filter({ hasText: 'Status' })).toHaveCount(1);
  await expect(grid.locator('thead th').filter({ hasText: 'Score' })).toHaveCount(1);
  await expect(grid.locator('tbody tr[data-row-id]')).toHaveCount(3);
  await expect(dbPanel.getByTestId('db-rows-count')).toHaveText('3');

  const alphaRow = grid.locator('tbody tr[data-row-id]').filter({ hasText: 'Alpha' });
  const betaRow = grid.locator('tbody tr[data-row-id]').filter({ hasText: 'Beta' });
  await expect(alphaRow).toHaveCount(1);
  await expect(betaRow).toHaveCount(1);
  await expect(cellIn(alphaRow, 'Status')).toHaveText('Done');
  await expect(cellIn(alphaRow, 'Score')).toHaveText('10');
  await expect(cellIn(betaRow, 'Status')).toHaveText('Todo');
  await expect(cellIn(betaRow, 'Score')).toHaveText('20');

  // Row page body text was written to the row's page, property lines stripped, link resolved.
  await cellIn(alphaRow, 'Name').hover();
  await alphaRow.locator('.nn-open-row').click();
  const side = page.getByRole('complementary', { name: 'Open row', exact: true });
  await expect(side.getByLabel('Page title', { exact: true })).toHaveValue('Alpha');
  const rowText = side.locator('.ProseMirror');
  await expect(rowText).toBeVisible();
  await expect(rowText).toContainText('Alpha row body with a link to Other Page.');
  await expect(rowText).not.toContainText('Status: Done');
  await expect(rowText).not.toContainText('Score: 10');
  await expectLinkToPage(
    rowText.locator('a[href]').filter({ hasText: 'Other Page' }).first(),
    otherPageId,
  );
});

const ATT_GALLERY_ID = '33333333333333333333333333333333';
const ATT_SECOND_ID = '44444444444444444444444444444444';
const ATT_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const ATT_PDF = Buffer.from(
  '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
  'latin1',
);
const ATT_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');

async function storedFileIdsByName(
  request: APIRequestContext,
  workspaceId: string,
  pageId: string,
  subject: string,
): Promise<Map<string, string>> {
  const auth = { authorization: `Bearer stub:${subject}` };
  const response = await request.get(
    `${apiOrigin}/v1/workspaces/${workspaceId}/pages/${pageId}/updates?limit=500`,
    { headers: auth },
  );
  expect(response.status()).toBe(200);
  const { updates } = (await response.json()) as { updates: { update: string }[] };
  const doc = new Y.Doc();
  for (const { update } of updates) Y.applyUpdate(doc, Buffer.from(update, 'base64'));
  const xml = doc.getXmlFragment('content').toString();
  doc.destroy();
  return new Map(
    [...xml.matchAll(/<(?:image|file) ([^>]*)>/g)].map(([, attributes = '']) => [
      /name="([^"]*)"/.exec(attributes)?.[1] ?? '',
      /fileId="([^"]*)"/.exec(attributes)?.[1] ?? '',
    ]),
  );
}

test('uploads zip image and file attachments to S3 and places them on their own pages', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const runId = randomBytes(4).toString('hex');
  const subject = `notion-att-${runId}`;
  const slug = `ws-notion-att-${runId}`;
  const auth = { authorization: `Bearer stub:${subject}` };

  const wsResponse = await request.post(`${apiOrigin}/v1/workspaces`, {
    headers: auth,
    data: { name: slug, slug },
  });
  expect(wsResponse.status()).toBe(201);
  const { id: wsId } = (await wsResponse.json()) as { id: string };
  workspacesToClean.push(wsId);

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchStubUser(page, subject);
  await expect(workspaceOption(page, wsId)).toHaveCount(1);
  await chooseWorkspace(page, wsId);
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);

  await openSettings(page);
  const exportSection = page.locator(
    'section[aria-label="Import a Notion export (Markdown and CSV)"]',
  );
  await expect(exportSection).toBeVisible();
  const zip = buildZip([
    {
      path: `Gallery ${ATT_GALLERY_ID}.md`,
      data: [
        '# Gallery',
        '',
        'Cat photo below:',
        '',
        '![cat](img/cat.png)',
        '',
        '[Manual PDF](docs/manual%20guide.pdf)',
        '',
        '![vector](img/logo.svg)',
      ].join('\n'),
    },
    {
      path: `Second ${ATT_SECOND_ID}.md`,
      data: '# Second\n\n![cat on second](img/cat.png)\n',
    },
    { path: 'img/cat.png', method: 8, data: ATT_PNG },
    { path: 'docs/manual guide.pdf', method: 8, data: ATT_PDF },
    { path: 'img/logo.svg', method: 0, data: ATT_SVG },
  ]);

  await exportSection.getByTestId('notion-export-file-input').setInputFiles({
    name: 'attachments-export.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from(zip),
  });
  await exportSection.getByTestId('notion-export-import-button').click();

  const summary = page.getByTestId('notion-export-summary');
  await expect(summary).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('notion-export-error')).toHaveCount(0);
  await expect(page.getByTestId('notion-export-status')).toHaveAttribute('data-state', 'done');
  await expect(page.getByTestId('notion-export-pages-created')).toHaveText('2');
  await expect(page.getByTestId('notion-export-files-uploaded')).toHaveText('4');
  await expect(page.getByTestId('notion-export-files-skipped')).toHaveText('0');
  await expect(page.getByTestId('notion-export-warnings')).toHaveCount(0);

  await closeDialog(page);

  const galleryItem = treeItem(page, 'Gallery');
  await expect(galleryItem).toHaveCount(1, { timeout: 15_000 });
  const galleryId = await pageIdOfTreeItem(galleryItem);
  await galleryItem.locator('.nn-page-label').click();
  await expect(galleryItem).toHaveAttribute('aria-selected', 'true');

  const mainEditor = page.locator('section[aria-label="Page content"] .ProseMirror');
  await expect(mainEditor).toBeVisible();
  await expect(mainEditor).toContainText('Cat photo below:');

  const catImage = mainEditor.locator('.nn-image img[alt="cat"]');
  await expect(catImage).toHaveAttribute('src', /^blob:/);
  await expect
    .poll(() => catImage.evaluate((img) => (img as HTMLImageElement).naturalWidth))
    .toBe(1);
  await expect(mainEditor.locator('.nn-image')).toHaveCount(1);

  const pdfBox = mainEditor.locator('.nn-file-box').filter({ hasText: 'manual guide.pdf' });
  await expect(pdfBox).toHaveAttribute('data-state', 'stored');
  const svgBox = mainEditor.locator('.nn-file-box').filter({ hasText: 'logo.svg' });
  await expect(svgBox).toHaveAttribute('data-state', 'stored');

  const downloadButton = mainEditor.getByRole('button', {
    name: 'Download manual guide.pdf',
    exact: true,
  });
  const [download] = await Promise.all([page.waitForEvent('download'), downloadButton.click()]);
  expect(download.suggestedFilename()).toBe('manual guide.pdf');
  const downloaded = await readFile(await download.path());
  expect(downloaded.equals(ATT_PDF)).toBe(true);

  const galleryFiles = await storedFileIdsByName(request, wsId, galleryId, subject);
  const catFileId = galleryFiles.get('cat.png') ?? '';
  const pdfFileId = galleryFiles.get('manual guide.pdf') ?? '';
  const svgFileId = galleryFiles.get('logo.svg') ?? '';
  expect(catFileId).not.toBe('');
  expect(pdfFileId).not.toBe('');
  expect(svgFileId).not.toBe('');

  const filesBase = `${apiOrigin}/v1/workspaces/${wsId}/pages/${galleryId}/files`;
  const catResponse = await request.get(`${filesBase}/${catFileId}`, { headers: auth });
  expect(catResponse.status()).toBe(200);
  expect(catResponse.headers()['content-type']).toBe('image/png');
  expect((await catResponse.body()).equals(ATT_PNG)).toBe(true);

  for (const [fileId, bytes] of [
    [pdfFileId, ATT_PDF],
    [svgFileId, ATT_SVG],
  ] as const) {
    const fileResponse = await request.get(`${filesBase}/${fileId}`, { headers: auth });
    expect(fileResponse.status()).toBe(200);
    expect(fileResponse.headers()['content-type']).toBe('application/octet-stream');
    expect(fileResponse.headers()['content-disposition']).toMatch(/^attachment;/);
    expect((await fileResponse.body()).equals(bytes)).toBe(true);
  }

  const secondItem = treeItem(page, 'Second');
  await expect(secondItem).toHaveCount(1);
  const secondId = await pageIdOfTreeItem(secondItem);
  await secondItem.locator('.nn-page-label').click();
  await expect(secondItem).toHaveAttribute('aria-selected', 'true');
  const secondImage = mainEditor.locator('.nn-image img[alt="cat on second"]');
  await expect(secondImage).toHaveAttribute('src', /^blob:/);
  await expect
    .poll(() => secondImage.evaluate((img) => (img as HTMLImageElement).naturalWidth))
    .toBe(1);

  const secondFiles = await storedFileIdsByName(request, wsId, secondId, subject);
  const secondCatId = secondFiles.get('cat.png') ?? '';
  expect(secondCatId).not.toBe('');
  expect(secondCatId).not.toBe(catFileId);

  const ownCopy = await request.get(
    `${apiOrigin}/v1/workspaces/${wsId}/pages/${secondId}/files/${secondCatId}`,
    { headers: auth },
  );
  expect(ownCopy.status()).toBe(200);
  const crossPage = await request.get(
    `${apiOrigin}/v1/workspaces/${wsId}/pages/${secondId}/files/${catFileId}`,
    { headers: auth },
  );
  expect(crossPage.status()).toBe(404);
});
