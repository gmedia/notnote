import { expect, test } from '@playwright/test';
import type { APIRequestContext, FileChooser, Locator, Page, Route } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import {
  addMember,
  docOf,
  editorOf,
  newTab,
  openEditor,
  openSeeded,
  removeWorkspace,
  runSlash,
  save,
  seedPage,
  storeDoc,
  storedDoc,
  storedXml,
} from './editor-harness.ts';
import type { SeededPage } from './editor-harness.ts';
import { STORAGE_CONTAINER_VARIABLE, askStorage } from './global-setup.ts';
import { switchStubUser, trashOpenPage } from './shell-helpers.ts';
import { maxFileBytes, pgAdminUrl } from './stack-config.ts';

/** 1 by 1 pixel, with bytes behind the end that make every image different. */
const makeImage = (): Buffer =>
  Buffer.concat([
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    ),
    randomBytes(32),
  ]);

const FILES = /\/files\?name=/;
const auth = (subject: string) => ({ authorization: `Bearer stub:${subject}` });

interface LocalFile {
  readonly name: string;
  readonly content: Buffer;
}

let seed: SeededPage;
test.beforeEach(async ({ request }) => {
  seed = await seedPage(request);
});
test.afterEach(() => removeWorkspace(seed));

/** Gives files to the page as the clipboard or the file manager would. */
async function giveFiles(
  target: Locator,
  type: 'paste' | 'drop',
  files: readonly LocalFile[],
): Promise<void> {
  await target.evaluate(
    (element, given) => {
      const data = new DataTransfer();
      for (const { name, bytes } of given.files) {
        data.items.add(new File([Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0))], name));
      }
      const box = element.getBoundingClientRect();
      const common = { bubbles: true, cancelable: true };
      element.dispatchEvent(
        given.type === 'paste'
          ? new ClipboardEvent('paste', { ...common, clipboardData: data })
          : new DragEvent('drop', {
              ...common,
              dataTransfer: data,
              clientX: box.left + 60,
              clientY: box.bottom - 2,
            }),
      );
    },
    {
      type,
      files: files.map(({ name, content }) => ({ name, bytes: content.toString('base64') })),
    },
  );
}

const image = (editor: Locator): Locator => editor.locator('.nn-image img');
const file = (editor: Locator, name: string): Locator =>
  editor.locator('.nn-file-box').filter({ hasText: name });

async function expectImage(editor: Locator): Promise<void> {
  await expect(image(editor)).toHaveAttribute('src', /^blob:/);
  await expect(editor.locator('.nn-image .nn-file-box')).toHaveCount(0);
  await expect
    .poll(() => image(editor).evaluate((img) => (img as HTMLImageElement).naturalWidth))
    .toBe(1);
}

async function downloadBytes(page: Page, action: () => Promise<void>): Promise<LocalFile> {
  const [download] = await Promise.all([page.waitForEvent('download'), action()]);
  return { name: download.suggestedFilename(), content: await readFile(await download.path()) };
}

/** The IDs of the files in the stored page, by their names. */
async function storedFiles(request: APIRequestContext): Promise<Map<string, string>> {
  const xml = await storedXml(request, seed);
  return new Map(
    [...xml.matchAll(/<(?:image|file) ([^>]*)>/g)].map(([, attributes = '']) => [
      /name="([^"]*)"/.exec(attributes)?.[1] ?? '',
      /fileId="([^"]*)"/.exec(attributes)?.[1] ?? '',
    ]),
  );
}

const filesPath = (pageId = seed.pageId): string =>
  `/v1/workspaces/${seed.workspaceId}/pages/${pageId}/files`;

async function createPage(request: APIRequestContext, title: string): Promise<string> {
  const created = await request.post(`/v1/workspaces/${seed.workspaceId}/pages`, {
    headers: auth(seed.owner),
    data: { title, parentId: null },
  });
  expect(created.status()).toBe(201);
  return ((await created.json()) as { id: string }).id;
}

/** Holds every upload until `release` is called. */
async function holdUploads(page: Page): Promise<() => void> {
  let release = (): void => undefined;
  const isReleased = new Promise<void>((resolve) => (release = resolve));
  await page.route(FILES, async (route) => {
    await isReleased;
    await route.continue();
  });
  return release;
}

test('an image by paste and a file by drop survive a reload, and the file comes back as it was', async ({
  page,
  request,
}) => {
  const addresses: string[] = [];
  page.on('request', (sent) => addresses.push(sent.url()));
  const picture = { name: 'kucing.png', content: makeImage() };
  const report = { name: 'Laporan (1).pdf', content: randomBytes(200_000) };
  const editor = await openEditor(page, seed);
  await editor.click();
  await page.keyboard.type('Before');
  await giveFiles(editor, 'paste', [picture]);
  await expectImage(editor);
  await giveFiles(editor, 'drop', [report]);
  await expect(file(editor, report.name)).toContainText('195 KB');
  await save(page);
  const xml = await storedXml(request, seed);
  expect(xml).not.toMatch(/blob:|http|stub/);

  const again = await openEditor(page, seed);
  await expect(again).toContainText('Before');
  await expectImage(again);
  const download = again.getByRole('button', { name: `Download ${report.name}`, exact: true });
  expect(await downloadBytes(page, () => download.click())).toEqual(report);
  await image(again).click();
  const saved = await downloadBytes(page, () =>
    page.getByRole('button', { name: 'Download image', exact: true }).click(),
  );
  expect(saved).toEqual(picture);
  // The token goes only into headers.
  expect(addresses.filter((address) => address.includes(seed.owner))).toEqual(
    addresses.filter((address) => /^ws/.test(address)),
  );

  const id = (await storedFiles(request)).get(picture.name);
  const direct = await request.get(`${filesPath()}/${id}`, { headers: auth(seed.owner) });
  expect((await direct.body()).equals(picture.content)).toBe(true);
  expect(direct.headers()).toMatchObject({
    'content-type': 'image/png',
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, no-cache',
  });
});

test('the slash menu uploads an image and files, and the description of the image can change', async ({
  page,
  request,
}) => {
  // One listener for the whole test: `waitForEvent` can switch the interception on too late.
  const choosers: FileChooser[] = [];
  page.on('filechooser', (chooser) => choosers.push(chooser));
  const nextChooser = async (): Promise<FileChooser> => {
    await expect.poll(() => choosers.length).toBeGreaterThan(0);
    const chooser = choosers.shift();
    if (chooser === undefined) throw new Error('No file dialog was opened');
    return chooser;
  };
  const editor = await openEditor(page, seed);
  await editor.click();
  await runSlash(page, 'image', 'image');
  const toUpload = { name: 'cat.png', mimeType: 'image/png', buffer: makeImage() };
  await page.getByRole('button', { name: 'Upload image…', exact: true }).click();
  await (await nextChooser()).setFiles(toUpload);
  await expectImage(editor);
  await image(editor).click();
  await page.getByRole('button', { name: 'Edit image', exact: true }).click();
  const form = page.getByTestId('image-form');
  await expect(form.getByLabel('Image address')).toHaveCount(0);
  await form.getByLabel('Alternative text').fill('A cat');
  await form.getByRole('button', { name: 'Save image', exact: true }).click();
  await expect(editor.getByRole('img', { name: 'A cat', exact: true })).toBeVisible();

  await editor.locator('p').last().click();
  await page.keyboard.type('/upload');
  await expect(page.locator('[data-command="file"]')).toHaveAttribute('data-highlighted', 'true');
  await page.keyboard.press('Enter');
  const files = await nextChooser();
  // The content decides, not the name.
  await files.setFiles([
    { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('text') },
    { name: 'b.png', mimeType: 'image/png', buffer: Buffer.from('<svg onload="alert(1)"/>') },
  ]);
  await expect(file(editor, 'a.txt')).toHaveAttribute('data-state', 'stored');
  await expect(file(editor, 'b.png')).toHaveAttribute('data-state', 'stored');
  await expect(editor.locator('.nn-image')).toHaveCount(1);
  await save(page);
  const id = (await storedFiles(request)).get('b.png');
  const direct = await request.get(`${filesPath()}/${id}`, { headers: auth(seed.owner) });
  expect(direct.headers()['content-type']).toBe('application/octet-stream');
  expect(direct.headers()['content-disposition']).toMatch(/^attachment;/);
});

test('a member with read only sees and downloads, and loses everything with the access', async ({
  page,
  browser,
  request,
}) => {
  const report = { name: 'plan.pdf', content: randomBytes(5_000) };
  const editor = await openEditor(page, seed);
  await editor.click();
  await giveFiles(editor, 'paste', [{ name: 'a.png', content: makeImage() }, report]);
  await expectImage(editor);
  await expect(file(editor, report.name)).toHaveAttribute('data-state', 'stored');
  await save(page);
  const ids = [...(await storedFiles(request)).values()];
  expect(ids).toHaveLength(2);

  const member = await addMember(request, seed);
  await member.setLevel('read');
  const tab = await newTab(browser);
  try {
    await openSeeded(tab.page, { ...seed, owner: member.subject });
    const shown = editorOf(tab.page);
    await expectImage(shown);
    const download = shown.getByRole('button', { name: `Download ${report.name}`, exact: true });
    expect(await downloadBytes(tab.page, () => download.click())).toEqual(report);
    const upload = await request.post(`${filesPath()}?name=x`, {
      headers: auth(member.subject),
      data: Buffer.from('x'),
    });
    expect(upload.status()).toBe(403);

    // The image is gone from the screen, and its bytes from the memory of the tab.
    const address = (await image(shown).getAttribute('src')) ?? '';
    const denied = await request.put(
      `/v1/workspaces/${seed.workspaceId}/pages/${seed.pageId}/grants/${member.subject}`,
      { headers: auth(seed.owner), data: { level: 'none' } },
    );
    expect(denied.status()).toBe(200);
    await expect(tab.page.locator('.nn-image')).toHaveCount(0, { timeout: 10_000 });
    const isReadable = (url: string): Promise<boolean> =>
      tab.page.evaluate(
        (blob) =>
          fetch(blob).then(
            () => true,
            () => false,
          ),
        url,
      );
    expect(await isReadable(address)).toBe(false);
    const missing = await request.get(`${filesPath()}/${seed.pageId}`, {
      headers: auth(seed.owner),
    });
    for (const id of ids) {
      const answer = await request.get(`${filesPath()}/${id}`, { headers: auth(member.subject) });
      expect(answer.status()).toBe(404);
      expect(await answer.text()).toBe(await missing.text());
    }
  } finally {
    await tab.context.close();
  }
});

test('a file that is too large is refused with a reason, by the page and by the server', async ({
  page,
}) => {
  const tooLarge = { name: 'film.mp4', content: Buffer.alloc(maxFileBytes + 1) };
  const editor = await openEditor(page, seed);
  await editor.click();
  await page.keyboard.type('Text');
  await giveFiles(editor, 'paste', [tooLarge]);
  const notice = page.getByTestId('file-notice');
  await expect(notice).toContainText('at most 293 KB: “film.mp4”');
  await expect(editor.locator('.nn-file')).toHaveCount(0);
  await notice.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(notice).toHaveCount(0);

  // A page that does not know the limit learns it from the answer.
  await page.route('**/v1/file-settings', (route) => route.abort());
  const again = await openEditor(page, seed);
  await again.click();
  await giveFiles(again, 'paste', [tooLarge]);
  const block = file(again, tooLarge.name);
  await expect(block).toContainText('Not uploaded. The file is too large for this server.');
  await expect(block.getByRole('button')).toHaveText(['Remove']);
  await block.getByRole('button').click();
  await expect(again.locator('.nn-file')).toHaveCount(0);
  await expect(again).toContainText('Text');
});

test('an upload that fails is repeated, while the text can be written', async ({
  page,
  request,
}) => {
  const answers: ((route: Route) => Promise<void>)[] = [
    (route) => route.abort('connectionreset'),
    (route) =>
      route.fulfill({
        status: 503,
        json: { error: { code: 'storage_unavailable', message: 'x' } },
      }),
  ];
  await page.route(FILES, (route) => answers.shift()?.(route) ?? route.continue());
  const report = { name: 'plan.pdf', content: randomBytes(5_000) };
  const editor = await openEditor(page, seed);
  await editor.click();
  await giveFiles(editor, 'paste', [report]);
  const block = file(editor, report.name);
  const retry = block.getByRole('button', { name: `Try again ${report.name}`, exact: true });
  await expect(block).toContainText('Not uploaded. The server could not be reached.');
  await editor.locator('p').last().click();
  await page.keyboard.type('Written meanwhile');
  await retry.click();
  await expect(block).toContainText('Not uploaded. The file storage did not work.');
  await retry.click();
  await expect(block).toHaveAttribute('data-state', 'stored');
  await expect(editor).toContainText('Written meanwhile');
  await save(page);
  const id = (await storedFiles(request)).get(report.name);
  const direct = await request.get(`${filesPath()}/${id}`, { headers: auth(seed.owner) });
  expect((await direct.body()).equals(report.content)).toBe(true);
});

test('two tabs: a placeholder until the upload ends, then the image, and undo for both', async ({
  page,
  browser,
}) => {
  const release = await holdUploads(page);
  const tab = await newTab(browser);
  try {
    const editor = await openEditor(page, seed);
    const other = await openEditor(tab.page, seed);
    await editor.click();
    await giveFiles(editor, 'paste', [{ name: 'a.png', content: makeImage() }]);
    await expect(editor.locator('.nn-file-box')).toHaveAttribute('data-state', 'uploading');
    const placeholder = other.locator('.nn-file-box');
    await expect(placeholder).toHaveAttribute('data-state', 'waiting');
    await expect(placeholder).toContainText('a.pngNot uploaded yet.');
    await other.locator('p').last().click();
    // Keys that come before the browser has put the cursor into the text go nowhere.
    await expect
      .poll(() => tab.page.evaluate(() => getSelection()?.anchorNode?.nodeName ?? ''))
      .toBe('P');
    await tab.page.keyboard.type('From the other tab');
    await expect(editor).toContainText('From the other tab');
    release();
    await expectImage(editor);
    await expectImage(other);
    await editor.focus();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(image(editor)).toHaveCount(0);
    await expect(image(other)).toHaveCount(0);
    await expect(editor).toContainText('From the other tab');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expectImage(editor);
    await expectImage(other);
  } finally {
    await tab.context.close();
  }
});

test('an upload goes on after leaving the page, and the browser asks before the tab closes', async ({
  page,
  request,
}) => {
  const secondId = await createPage(request, 'Second');
  const release = await holdUploads(page);
  const editor = await openEditor(page, seed);
  await editor.click();
  await giveFiles(editor, 'paste', [{ name: 'a.png', content: makeImage() }]);
  await expect(editor.locator('.nn-file-box')).toHaveAttribute('data-state', 'uploading');
  await save(page);

  await page.locator(`#treeitem-${secondId}`).click();
  await expect(page.getByLabel('Page title', { exact: true })).toHaveValue('Second');
  const asked = page.waitForEvent('dialog');
  // Without waiting: the tab stays, so this navigation never ends.
  await page.evaluate(() => void setTimeout(() => location.reload(), 0));
  const dialog = await asked;
  expect(dialog.type()).toBe('beforeunload');
  await dialog.dismiss();

  release();
  await expect.poll(async () => [...(await storedFiles(request)).values()].join()).not.toBe('');
  await page.locator(`#treeitem-${seed.pageId}`).click();
  await expectImage(editorOf(page));
  await expect(page.getByTestId('failed-uploads-alert')).toHaveCount(0);
});

test('a block that is copied to another page takes a copy of the file, and opens nothing else', async ({
  page,
  request,
}) => {
  const openId = await createPage(request, 'Open for all');
  const member = await addMember(request, seed);
  const denied = await request.put(
    `/v1/workspaces/${seed.workspaceId}/pages/${seed.pageId}/grants/${member.subject}`,
    { headers: auth(seed.owner), data: { level: 'none' } },
  );
  expect(denied.status()).toBe(200);

  const report = { name: 'plan.pdf', content: randomBytes(5_000) };
  const editor = await openEditor(page, seed);
  await editor.click();
  await giveFiles(editor, 'paste', [report]);
  await expect(file(editor, report.name)).toHaveAttribute('data-state', 'stored');
  await save(page);
  const originalId = (await storedFiles(request)).get(report.name);
  const html = await editor.evaluate((element) => {
    getSelection()?.selectAllChildren(element);
    const data = new DataTransfer();
    element.dispatchEvent(
      new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: data }),
    );
    return data.getData('text/html');
  });
  expect(html).toContain(String(originalId));

  const pasteHtml = (target: Locator): Promise<void> =>
    target.evaluate((element, content) => {
      const data = new DataTransfer();
      data.setData('text/html', content);
      element.dispatchEvent(
        new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }),
      );
    }, html);
  await page.locator(`#treeitem-${openId}`).click();
  await expect(page.getByLabel('Page title', { exact: true })).toHaveValue('Open for all');
  const target = editorOf(page);
  await expect(target).toHaveAttribute('contenteditable', 'true');
  await target.click();
  await pasteHtml(target);
  await expect(file(target, report.name)).toHaveAttribute('data-state', 'stored');
  await save(page);

  // The member opens the copy. The same HTML gives them nothing of the original.
  await switchStubUser(page, member.subject);
  await page.locator(`#treeitem-${openId}`).click();
  const shown = editorOf(page);
  const download = shown.getByRole('button', { name: `Download ${report.name}`, exact: true });
  expect(await downloadBytes(page, () => download.click())).toEqual(report);
  for (const pageId of [seed.pageId, openId]) {
    const answer = await request.get(`${filesPath(pageId)}/${originalId}`, {
      headers: auth(member.subject),
    });
    expect(answer.status()).toBe(404);
  }
  // A new tab does not know what was copied in another one.
  await page.reload();
  await switchStubUser(page, member.subject);
  await page.locator(`#treeitem-${openId}`).click();
  await expect(shown).toHaveAttribute('contenteditable', 'true');
  await shown.locator('p').last().click();
  await pasteHtml(shown);
  const foreign = shown.locator('.nn-file-box[data-state="foreign"]');
  await expect(foreign).toContainText('This file belongs to another page');
  await foreign.getByRole('button', { name: `Copy to this page ${report.name}` }).click();
  await expect(foreign).toContainText('The file does not exist, or you do not have access to it.');
});

test('moving text around a block of another page copies no file, and the question has its real name', async ({
  page,
  request,
}) => {
  const privateId = await createPage(request, 'Private');
  const uploaded = await request.post(`${filesPath(privateId)}?name=salaries.xlsx`, {
    headers: auth(seed.owner),
    data: Buffer.from('secret'),
  });
  expect(uploaded.status()).toBe(201);
  const { id: fileId } = (await uploaded.json()) as { id: string };
  const line = (text: string) => ({ type: 'paragraph', content: [text] });
  const planted = { type: 'file', attrs: { name: 'logo.png', fileId, pageId: privateId } };
  await storeDoc(request, seed, docOf(line('one'), planted, line('two'), line('three')));

  const sent: string[] = [];
  page.on('request', (each) => {
    if (/\/files[/?]/.test(each.url())) sent.push(`${each.method()} ${each.url()}`);
  });
  const editor = await openEditor(page, seed);
  const blocks = () => editor.locator(':scope > *').allInnerTexts();
  const foreign = editor.locator('.nn-file-box[data-state="foreign"]');
  await editor.locator('p').first().click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+x');
  await expect(foreign).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+v');
  await expect(foreign).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+c');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ControlOrMeta+v');
  await expect(foreign).toHaveCount(2);

  // A real drag: from the start of the page to behind the first block of another page.
  const before = await blocks();
  await editor
    .locator('p')
    .first()
    .click({ position: { x: 1, y: 8 } });
  await editor
    .locator('p')
    .nth(1)
    .click({ modifiers: ['Shift'], position: { x: 1, y: 8 } });
  const boxOf = async (paragraph: Locator) => {
    const box = await paragraph.boundingBox();
    if (box === null) throw new Error('The paragraph is not on the screen');
    return box;
  };
  const from = await boxOf(editor.locator('p').first());
  const to = await boxOf(editor.locator('p').last());
  await page.mouse.move(from.x + 10, from.y + from.height / 2);
  await page.mouse.down();
  // The browser starts a drag only after the mouse has moved a little.
  await page.mouse.move(from.x + 20, from.y + from.height / 2, { steps: 5 });
  await page.mouse.move(to.x + 10, to.y + to.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect.poll(blocks).not.toEqual(before);
  await expect(foreign).toHaveCount(2);
  await save(page);
  expect(sent).toEqual([]);

  const isOnlyAsked = [expect.stringMatching(/^GET .*\/details$/)];
  const ask = foreign.first().getByRole('button', { name: 'Copy to this page logo.png' });
  const copy = foreign.first().getByRole('button', { name: 'Copy salaries.xlsx', exact: true });
  // Enter is held: the first press asks, and the ones that follow must not answer.
  await ask.focus();
  await page.keyboard.down('Enter');
  await expect(foreign.first()).toContainText('everybody who can read this page can open the copy');
  await copy.focus();
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(copy).toBeVisible();
  // The second click of a double click.
  await copy.hover();
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  await expect(copy).toBeVisible();
  expect(sent).toEqual(isOnlyAsked);
  await copy.focus();
  await page.keyboard.press('Enter');
  await expect(file(editor, 'salaries.xlsx')).toHaveAttribute('data-state', 'stored');
});

for (const choice of ['Try again', 'Discard'] as const) {
  test(`a file stays when the page has it but the answer was lost: ${choice}`, async ({
    page,
    request,
  }) => {
    const secondId = await createPage(request, 'Second');
    const deletions: string[] = [];
    page.on('request', (sent) => {
      if (sent.method() === 'DELETE') deletions.push(sent.url());
    });
    const release = await holdUploads(page);
    const editor = await openEditor(page, seed);
    await editor.click();
    await giveFiles(editor, 'paste', [{ name: 'a.png', content: makeImage() }]);
    await expect(editor.locator('.nn-file-box')).toHaveAttribute('data-state', 'uploading');
    await save(page);
    await page.locator(`#treeitem-${secondId}`).click();
    await expect(page.getByLabel('Page title', { exact: true })).toHaveValue('Second');

    // The server gets the change, and the browser never learns it.
    await page.route(`**${seed.updatesPath}`, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await route.fetch();
      return route.abort('connectionreset');
    });
    release();
    const alert = page.getByTestId('failed-uploads-alert');
    await expect(alert).toContainText('“a.png” may be missing from the page that you left.');
    expect((await storedFiles(request)).get('a.png')).not.toBe('');
    await page.unroute(`**${seed.updatesPath}`);
    await alert.getByRole('button', { name: choice, exact: true }).click();
    await expect(alert).toHaveCount(0);

    await page.locator(`#treeitem-${seed.pageId}`).click();
    await expectImage(editorOf(page));
    await page.locator(`#treeitem-${secondId}`).click();
    await expect(page.getByLabel('Page title', { exact: true })).toHaveValue('Second');
    await expectImage(await openEditor(page, seed));
    expect(deletions).toEqual([]);
  });
}

test('deleting a page for good removes its files from the database and the storage', async ({
  page,
  request,
}) => {
  const container = process.env[STORAGE_CONTAINER_VARIABLE] ?? '';
  const prefix = `workspaces/${seed.workspaceId}/files/`;
  const objects = (): string[] =>
    [...askStorage(container, `?list-type=2&prefix=${prefix}`).matchAll(/<Key>([^<]+)/g)].map(
      ([, key = '']) => key,
    );
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  const count = async (table: 'files' | 'file_deletions'): Promise<number> => {
    const { rows } = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM ${table} WHERE workspace_id = $1`,
      [seed.workspaceId],
    );
    return rows[0]?.count ?? -1;
  };
  try {
    const editor = await openEditor(page, seed);
    await editor.click();
    await giveFiles(editor, 'paste', [
      { name: 'a.png', content: makeImage() },
      { name: 'b.pdf', content: randomBytes(1_000) },
    ]);
    await expectImage(editor);
    await expect(file(editor, 'b.pdf')).toHaveAttribute('data-state', 'stored');
    await save(page);
    const ids = [...(await storedFiles(request)).values()];
    expect(objects().sort()).toEqual(ids.map((id) => prefix + id).sort());

    // The trash hides the files and keeps them.
    const change = (path: string) =>
      request.post(`/v1/pages/${seed.pageId}/${path}`, { headers: auth(seed.owner) });
    expect((await change('trash')).status()).toBe(204);
    const hidden = await request.get(`${filesPath()}/${ids[0]}`, { headers: auth(seed.owner) });
    expect(hidden.status()).toBe(404);
    expect((await change('restore')).status()).toBe(200);
    expect(objects()).toHaveLength(2);

    await expectImage(await openEditor(page, seed));
    await trashOpenPage(page);
    expect(await count('files')).toBe(2);
    await page.getByRole('button', { name: 'Trash', exact: true }).click();
    const remove = { name: 'Delete permanently', exact: true };
    await page.locator(`[data-trash-id="${seed.pageId}"]`).getByRole('button', remove).click();
    await page.getByRole('alertdialog').getByRole('button', remove).click();
    await expect(page.getByTestId('trash-empty')).toBeVisible();
    await expect.poll(() => count('files')).toBe(0);
    await expect.poll(objects).toEqual([]);
    await expect.poll(() => count('file_deletions')).toBe(0);
  } finally {
    await pool.end();
  }
});

test('without a storage the page only offers addresses', async ({ page, request }) => {
  await page.route('**/v1/file-settings', (route) =>
    route.fulfill({ json: { uploads: false, maxBytes: 0 } }),
  );
  const editor = await openEditor(page, seed);
  await editor.click();
  await page.keyboard.type('/file');
  await expect(page.getByTestId('slash-menu')).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  await runSlash(page, 'image', 'image');
  await expect(page.getByLabel('Image address')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Upload image…', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await giveFiles(editor, 'paste', [{ name: 'a.pdf', content: Buffer.from('x') }]);
  await expect(page.getByTestId('file-notice')).toContainText('This server cannot store files.');
  await expect(editor.locator('.nn-file')).toHaveCount(0);
  expect((await storedDoc(request, seed)).getXmlFragment('content').toString()).not.toContain(
    'a.pdf',
  );
});
