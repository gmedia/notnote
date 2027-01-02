import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import {
  docOf,
  editorOf,
  openEditor,
  openSeeded,
  removeWorkspace,
  runSlash,
  save,
  seedPage,
  storeDoc,
  storedXml,
  topBlocks,
} from './editor-harness.ts';
import type { JsonNode, SeededPage } from './editor-harness.ts';

let seed: SeededPage;

test.beforeEach(async ({ request }) => {
  seed = await seedPage(request);
});
test.afterEach(() => removeWorkspace(seed));

const paragraph = (text: string): JsonNode => ({ type: 'paragraph', content: [text] });
const heading = (level: number, text: string): JsonNode => ({
  type: 'heading',
  attrs: { level },
  content: [text],
});
const titleOf = (page: Page): Locator => page.getByLabel('Page title', { exact: true });
const tocOf = (page: Page): Locator =>
  editorOf(page).getByRole('navigation', { name: 'Table of contents', exact: true });

/** A page inside the seeded one. */
async function createChild(request: APIRequestContext, title: string): Promise<SeededPage> {
  const response = await request.post(`/v1/workspaces/${seed.workspaceId}/pages`, {
    headers: { authorization: `Bearer stub:${seed.owner}` },
    data: { title, parentId: seed.pageId },
  });
  expect(response.status()).toBe(201);
  const { id } = (await response.json()) as { id: string };
  const updatesPath = `/v1/workspaces/${seed.workspaceId}/pages/${id}/updates`;
  return { ...seed, pageId: id, updatesPath };
}

/** Opens a page inside the seeded one, whose branch of the tree is closed at first. */
async function openChild(page: Page, child: SeededPage): Promise<Locator> {
  await openSeeded(page, seed);
  const row = page.locator(`#treeitem-${child.pageId}`);
  if ((await row.count()) === 0) {
    await page.locator(`#treeitem-${seed.pageId}`).getByLabel('Expand node').click();
  }
  await row.click();
  const editor = editorOf(page);
  await expect(page.locator(`#treeitem-${child.pageId}`)).toHaveAttribute('aria-selected', 'true');
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  return editor;
}

/** One second of silence that every browser can play. */
function silence(): Buffer {
  const samples = 8_000;
  const wav = Buffer.alloc(44 + samples, 128);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(samples, 24);
  wav.writeUInt32LE(samples, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples, 40);
  return wav;
}

test('table of contents: lists the headings, goes to one, and follows the page', async ({
  page,
}) => {
  const editor = await openEditor(page, seed);
  await editor.click();
  await page.keyboard.type('# Harbour');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Text below it');
  await page.keyboard.press('Enter');
  await page.keyboard.type('## Tides');
  await page.keyboard.press('Enter');
  await runSlash(page, 'toc', 'tableOfContents');
  const entries = tocOf(page).getByRole('button');
  await expect(entries).toHaveText(['Harbour', 'Tides']);
  await expect(editor).not.toContainText('/toc');

  await entries.nth(0).click();
  await expect(editor).toBeFocused();
  await page.keyboard.press('End');
  await page.keyboard.type(' lights');
  await expect(editor.locator('h1')).toHaveText('Harbour lights');
  await expect(entries).toHaveText(['Harbour lights', 'Tides']);

  // The same without a mouse.
  await entries.nth(1).focus();
  await page.keyboard.press('Enter');
  await expect(editor).toBeFocused();
  await page.keyboard.press('End');
  await page.keyboard.type(' and wind');
  await expect(editor.locator('h2')).toHaveText('Tides and wind');
  await save(page);

  await openEditor(page, seed);
  await expect(entries).toHaveText(['Harbour lights', 'Tides and wind']);
});

test('table of contents: scrolls to a heading far below, and says when there is none', async ({
  page,
  request,
}) => {
  const filler = Array.from({ length: 60 }, (_, index) => paragraph(`Line ${index}`));
  await storeDoc(request, seed, docOf({ type: 'tableOfContents' }, ...filler, heading(2, 'Last')));
  const editor = await openEditor(page, seed);
  const last = editor.locator('h2');
  await expect(last).not.toBeInViewport();
  await tocOf(page).getByRole('button', { name: 'Last', exact: true }).click();
  await expect(last).toBeInViewport();

  const empty = await createChild(request, 'No headings');
  await storeDoc(request, empty, docOf({ type: 'tableOfContents' }, paragraph('x')));
  await openChild(page, empty);
  await expect(tocOf(page)).toHaveText('The headings of this page will be listed here.');
});

test('breadcrumb: shows the page around this one, opens it, and follows its title', async ({
  page,
  request,
}) => {
  const child = await createChild(request, 'Tide tables');
  const editor = await openChild(page, child);
  await editor.click();
  await runSlash(page, 'breadcrumb', 'breadcrumb');
  const path = editor.getByRole('navigation', { name: 'Path of this page', exact: true });
  await expect(path.getByRole('listitem')).toHaveText(['Blocks', 'Tide tables']);
  await expect(path.locator('[aria-current="page"]')).toHaveText('Tide tables');
  await save(page);

  await path.getByRole('button', { name: 'Blocks', exact: true }).click();
  await expect(titleOf(page)).toHaveValue('Blocks');
  await expect(page.locator(`#treeitem-${seed.pageId}`)).toHaveAttribute('aria-selected', 'true');
  await titleOf(page).fill('Harbour');
  await titleOf(page).press('Enter');
  await expect(page.locator(`#treeitem-${seed.pageId}`)).toContainText('Harbour');

  await openChild(page, child);
  await expect(path.getByRole('listitem')).toHaveText(['Harbour', 'Tide tables']);
});

test('equation: insert, correct one that is not valid, cancel, save and reload', async ({
  page,
}) => {
  const editor = await openEditor(page, seed);
  await editor.click();
  await runSlash(page, 'equation', 'equation');
  const form = page.getByTestId('equation-form');
  const field = form.getByLabel('Equation in TeX');
  await expect(field).toBeFocused();
  await form.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(editor).toBeFocused();
  await expect(editor.locator('.nn-equation')).toHaveCount(0);

  await runSlash(page, 'equation', 'equation');
  await field.fill('x^2');
  await expect(page.getByTestId('equation-preview').locator('.katex')).toBeVisible();
  await form.getByRole('button', { name: 'Insert equation', exact: true }).click();
  const block = editor.locator('.nn-equation');
  await expect(block.locator('.katex')).toBeVisible();
  // The fonts and styles of KaTeX are part of the built app.
  await expect(block.locator('.katex')).toHaveCSS('font-family', /KaTeX_Main/);
  await expect(block.locator('.katex-mathml')).toHaveCSS('position', 'absolute');
  await page.keyboard.type('Below');

  await block.hover();
  await block.getByRole('button', { name: 'Edit equation x^2', exact: true }).click();
  await expect(field).toHaveValue('x^2');
  await field.fill('\\frac{x');
  await expect(page.getByTestId('equation-preview')).toContainText('not valid');
  await field.press('ControlOrMeta+Enter');
  await expect(block.locator('.nn-equation-source')).toHaveText('\\frac{x');
  await expect(block).toContainText('This equation is not valid');
  await editor.getByText('Below', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' it');
  await expect.poll(() => topBlocks(page)).toContain('Below it');
  await save(page);

  await openEditor(page, seed);
  await expect(block).toContainText('This equation is not valid');
  await block.hover();
  await block.getByRole('button', { name: /^Edit equation/ }).click();
  await field.fill('\\frac{x}{2}');
  await form.getByRole('button', { name: 'Save equation', exact: true }).click();
  await expect(block.locator('.katex .mfrac')).toBeVisible();
  await save(page);
  await openEditor(page, seed);
  await expect(block.locator('.katex .mfrac')).toBeVisible();
});

test('video, audio and PDF: refuse a script, insert, edit, save and reload', async ({
  page,
  context,
  request,
}) => {
  const requested: { readonly url: string; readonly referer: string | undefined }[] = [];
  await context.route('https://media.example/**', async (route) => {
    const url = route.request().url();
    requested.push({ url, referer: route.request().headers()['referer'] });
    if (url.endsWith('.wav')) {
      return route.fulfill({ contentType: 'audio/wav', body: silence() });
    }
    if (url.endsWith('.pdf')) {
      return route.fulfill({ contentType: 'text/html', body: '<p>Chart of the harbour</p>' });
    }
    await route.fulfill({ status: 404, body: '' });
  });
  const editor = await openEditor(page, seed);
  await editor.click();

  const KINDS = [
    { type: 'video', field: 'Video address', name: 'video', file: 'tour.mp4' },
    { type: 'audio', field: 'Audio address', name: 'audio', file: 'bell.wav' },
    { type: 'pdf', field: 'PDF address', name: 'PDF', file: 'chart.pdf' },
  ] as const;
  for (const { type, field, name, file } of KINDS) {
    await runSlash(page, type, type);
    const form = page.getByTestId(`${type}-form`);
    const insert = form.getByRole('button', { name: `Insert ${name}`, exact: true });
    await expect(form.getByLabel(field)).toBeFocused();
    for (const wrong of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>']) {
      await form.getByLabel(field).fill(wrong);
      await insert.click();
      await expect(form.getByRole('alert')).toContainText('https://');
      await expect(editor.locator(`.nn-media[data-type="${type}"]`)).toHaveCount(0);
    }
    expect(requested.filter(({ url }) => url.endsWith(file))).toEqual([]);
    await form.getByLabel(field).fill(`https://media.example/${file}`);
    await insert.click();
    await expect(form).toHaveCount(0);
  }

  const video = editor.locator('.nn-media[data-type="video"]');
  const audio = editor.locator('.nn-media[data-type="audio"]');
  const pdf = editor.locator('.nn-media[data-type="pdf"]');
  const expectAll = async (): Promise<void> => {
    await expect(video.locator('video')).toHaveAttribute('src', 'https://media.example/tour.mp4');
    await expect(audio.locator('audio')).toHaveAttribute('src', 'https://media.example/bell.wav');
    await expect(audio.locator('audio')).toBeVisible();
    await expect(pdf.locator('iframe')).toHaveAttribute('src', 'https://media.example/chart.pdf');
    await expect(pdf.frameLocator('iframe').getByText('Chart of the harbour')).toBeVisible();
    const link = pdf.getByRole('link', { name: 'Open PDF', exact: true });
    await expect(link).toHaveAttribute('href', 'https://media.example/chart.pdf');
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  };
  await expectAll();
  // A video that the browser cannot play still leads to its address.
  await expect(video).toContainText('This video cannot be played here.');
  await expect(video.getByRole('link', { name: 'Open video', exact: true })).toBeVisible();
  const isPaused = () =>
    audio.locator('audio').evaluate((player: HTMLAudioElement) => player.paused);
  expect(await isPaused()).toBe(true);
  const frames = requested.filter(({ url }) => url.endsWith('.pdf'));
  expect(frames.length).toBeGreaterThan(0);
  expect(frames.every(({ referer }) => referer === undefined)).toBe(true);

  await pdf.getByText('https://media.example/chart.pdf').hover();
  await pdf.getByRole('button', { name: /^Edit PDF/ }).click();
  const form = page.getByTestId('pdf-form');
  await form.getByLabel('Name (optional)').fill('Chart');
  await form.getByRole('button', { name: 'Save PDF', exact: true }).click();
  await expect(pdf.locator('.nn-media-title')).toHaveText('Chart');
  await save(page);
  expect(await storedXml(request, seed)).not.toContain('javascript:');

  await openEditor(page, seed);
  await expectAll();
  await expect(pdf.locator('.nn-media-title')).toHaveText('Chart');

  await audio.getByText('https://media.example/bell.wav').hover();
  await audio.getByRole('button', { name: /^Remove audio/ }).click();
  await expect(audio).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(audio).toHaveCount(1);
});

test('a stored address that is unsafe is neither loaded nor a link', async ({ page, request }) => {
  const src = 'javascript:alert(document.domain)';
  await storeDoc(
    request,
    seed,
    docOf(
      { type: 'video', attrs: { src } },
      { type: 'audio', attrs: { src } },
      { type: 'pdf', attrs: { src, name: 'Report' } },
      paragraph('after'),
    ),
  );
  const editor = await openEditor(page, seed);
  const blocks = editor.locator('.nn-media');
  await expect(blocks).toHaveCount(3);
  for (const index of [0, 1, 2]) await expect(blocks.nth(index)).toContainText(src);
  await expect(editor.locator('video, audio, iframe, object, .nn-media a')).toHaveCount(0);
});

test('all six blocks fit a narrow screen', async ({ page, request }) => {
  await page.route('https://media.example/**', (route) => route.abort());
  const long = 'https://media.example/'.padEnd(300, 'x');
  const child = await createChild(request, 'A long title of a page '.repeat(4).trim());
  await storeDoc(
    request,
    child,
    docOf(
      { type: 'breadcrumb' },
      { type: 'tableOfContents' },
      heading(1, 'A heading that needs more than one line on a narrow screen'),
      { type: 'equation', attrs: { expression: `${'a + b + '.repeat(40)}c` } },
      { type: 'equation', attrs: { expression: `\\nosuch ${'x'.repeat(200)}` } },
      { type: 'video', attrs: { src: `${long}.mp4` } },
      { type: 'audio', attrs: { src: `${long}.mp3` } },
      { type: 'pdf', attrs: { src: `${long}.pdf` } },
    ),
  );
  const editor = await openChild(page, child);
  await expect(editor.locator('.nn-media')).toHaveCount(3);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const overflow = () =>
      editor.evaluate((element) => {
        const right = element.getBoundingClientRect().right + 1;
        const blocks = [...element.children];
        return (
          document.documentElement.scrollWidth > window.innerWidth ||
          blocks.some((block) => block.getBoundingClientRect().right > right) ||
          blocks.some((block) => block.scrollWidth > block.clientWidth + 1)
        );
      });
    await expect.poll(overflow, { message: `${width}px` }).toBe(false);
  }

  const block = editor.locator('.nn-equation').first();
  await block.hover();
  await block.getByRole('button', { name: /^Edit equation/ }).click();
  const form = page.getByTestId('equation-form');
  await expect(form.getByLabel('Equation in TeX')).toBeFocused();
  const box = await form.boundingBox();
  if (box === null) throw new Error('The form is not on screen');
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
});
