import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { addMember, docOf, editorOf, storeDoc, storedXml } from './editor-harness.ts';
import type { SeededPage } from './editor-harness.ts';
import {
  chooseWorkspace,
  choosePageOption,
  switchStubUser,
  trashOpenPage,
} from './shell-helpers.ts';

/** A tiny valid PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNkYPjPwMDAxMDAwMDAAAANHQEDK+mmZAAAAABJRU5ErkJggg==',
  'base64',
);
const COVER = 'https://covers.notnote.test/hill.png';
const BROKEN_COVER = 'https://covers.notnote.test/missing.png';

interface Shell {
  readonly owner: string;
  readonly workspaceId: string;
  readonly path: string;
  add(title: string, parentId?: string | null): Promise<string>;
  pages(): Promise<readonly { id: string; parentId: string | null; icon: string | null }[]>;
  trashed(subject?: string): Promise<readonly string[]>;
  favorites(subject?: string): Promise<readonly string[]>;
  trash(pageId: string): Promise<void>;
  favorite(pageId: string): Promise<void>;
  /** The page as the editor harness needs it. */
  seeded(pageId: string): SeededPage;
}

const auth = (subject: string) => ({ authorization: `Bearer stub:${subject}` });

/** A workspace of its own user, so that no other test sees these pages. */
async function createShell(request: APIRequestContext): Promise<Shell> {
  const owner = `trash-${randomBytes(4).toString('hex')}`;
  const headers = auth(owner);
  const post = async (path: string, data: Record<string, unknown>): Promise<string> => {
    const response = await request.post(path, { headers, data });
    expect(response.status()).toBe(201);
    return ((await response.json()) as { id: string }).id;
  };
  const workspaceId = await post('/v1/workspaces', { name: owner, slug: owner });
  const path = `/v1/workspaces/${workspaceId}`;
  const read = async <T>(url: string, subject: string): Promise<T> => {
    const response = await request.get(url, { headers: auth(subject) });
    expect(response.status()).toBe(200);
    return (await response.json()) as T;
  };
  const ids = (entries: readonly { id: string }[]) => entries.map((entry) => entry.id);
  return {
    owner,
    workspaceId,
    path,
    add: (title, parentId = null) => post(`${path}/pages`, { title, parentId }),
    pages: () => read(`${path}/pages`, owner),
    trashed: async (subject = owner) =>
      ids((await read<{ pages: { id: string }[] }>(`${path}/trash`, subject)).pages),
    favorites: async (subject = owner) =>
      ids((await read<{ favorites: { id: string }[] }>(`${path}/favorites`, subject)).favorites),
    trash: async (pageId) => {
      const response = await request.post(`/v1/pages/${pageId}/trash`, { headers });
      expect(response.status()).toBe(204);
    },
    favorite: async (pageId) => {
      const response = await request.put(`${path}/favorites/${pageId}`, { headers });
      expect(response.status()).toBe(204);
    },
    seeded: (pageId) => ({
      owner,
      workspaceId,
      pageId,
      updatesPath: `${path}/pages/${pageId}/updates`,
    }),
  };
}

async function signIn(page: Page, shell: Shell, subject = shell.owner): Promise<void> {
  await page.goto('/');
  await switchStubUser(page, subject);
  await chooseWorkspace(page, shell.workspaceId);
}

const treeItem = (page: Page, pageId: string) => page.locator(`#treeitem-${pageId}`);
const titleField = (page: Page) => page.getByLabel('Page title', { exact: true });
const toast = (page: Page) => page.getByTestId('trash-toast');
const trashDialog = (page: Page) => page.getByRole('dialog', { name: 'Trash' });
const entry = (page: Page, pageId: string) => page.locator(`[data-trash-id="${pageId}"]`);
const favorites = (page: Page) => page.getByRole('region', { name: 'Favorites', exact: true });
const favoriteRows = (page: Page) => favorites(page).locator('[data-favorite-id]');
const favoriteOrder = (page: Page) =>
  favoriteRows(page).evaluateAll((rows) => rows.map((row) => row.getAttribute('data-favorite-id')));
const openTrash = async (page: Page): Promise<Locator> => {
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(trashDialog(page)).toBeVisible();
  return trashDialog(page);
};

/** Opens the menu of a row of the tree with the keyboard and waits until it has the focus. */
async function openRowMenu(page: Page, pageId: string): Promise<void> {
  await treeItem(page, pageId).focus();
  await page.keyboard.press('Shift+F10');
  await expect(page.getByRole('menuitem', { name: 'Rename', exact: true })).toBeFocused();
}

async function expectOpen(page: Page, pageId: string, title: string): Promise<void> {
  await expect(treeItem(page, pageId)).toHaveAttribute('aria-selected', 'true');
  await expect(titleField(page)).toHaveValue(title);
}

/** Tab until the element has the focus, as somebody without a pointer does. */
async function tabTo(page: Page, target: Locator, key = 'Tab'): Promise<void> {
  await expect(target).toBeAttached();
  for (let step = 0; step < 60; step += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press(key);
  }
  await expect(target).toBeFocused();
}

test('delete moves a page and its content to the trash at once, and Undo brings it back', async ({
  page,
  request,
}) => {
  const shell = await createShell(request);
  const parentId = await shell.add('Handbook');
  const childId = await shell.add('Onboarding', parentId);
  await storeDoc(
    request,
    shell.seeded(childId),
    docOf({ type: 'paragraph', content: ['Welcome'] }),
  );
  await signIn(page, shell);
  await treeItem(page, parentId).locator('.nn-page-label').first().click();
  await expect(titleField(page)).toHaveValue('Handbook');

  await trashOpenPage(page);
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(toast(page)).toContainText('“Handbook” was moved to the trash.');
  await expect(treeItem(page, parentId)).toHaveCount(0);
  await expect(treeItem(page, childId)).toHaveCount(0);
  await expect(editorOf(page)).toHaveCount(0);
  await expect(page.locator('[data-state="page-access-ended"]')).toHaveCount(0);
  expect(await shell.pages()).toEqual([]);
  expect(await shell.trashed()).toEqual([parentId]);

  await toast(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(toast(page)).toHaveCount(0);
  await expectOpen(page, parentId, 'Handbook');
  expect((await shell.pages()).map((p) => p.id)).toEqual([parentId, childId]);
  expect(await shell.trashed()).toEqual([]);
  expect(await storedXml(request, shell.seeded(childId))).toContain('Welcome');
});

test('the offer to undo ends by itself, unless the pointer rests on it', async ({
  page,
  request,
}) => {
  const shell = await createShell(request);
  const firstId = await shell.add('First');
  const secondId = await shell.add('Second');
  await signIn(page, shell);
  await page.clock.install();
  await treeItem(page, firstId).click();
  await trashOpenPage(page);
  await toast(page).hover();
  await page.clock.runFor(20_000);
  await expect(toast(page)).toBeVisible();
  await page.mouse.move(0, 0);
  await page.clock.runFor(8_500);
  await expect(toast(page)).toHaveCount(0);
  expect(await shell.trashed()).toEqual([firstId]);
  await expect(treeItem(page, secondId)).toBeVisible();
});

test('restores from the trash with the pages inside and their content', async ({
  page,
  request,
}) => {
  const shell = await createShell(request);
  const parentId = await shell.add('Projects');
  const childId = await shell.add('Harbour plan', parentId);
  const otherId = await shell.add('Old notes');
  await storeDoc(
    request,
    shell.seeded(childId),
    docOf({ type: 'paragraph', content: ['Dredge in May'] }),
  );
  await shell.trash(otherId);
  await shell.trash(parentId);
  await signIn(page, shell);
  await expect(treeItem(page, parentId)).toHaveCount(0);

  const dialog = await openTrash(page);
  const search = dialog.getByLabel('Search trash');
  await expect(search).toBeFocused();
  await expect(entry(page, parentId)).toContainText('Deleted by');
  await expect(entry(page, parentId)).toContainText('just now');
  await search.fill('proj');
  await expect(entry(page, otherId)).toHaveCount(0);
  await search.fill('nothing like this');
  await expect(dialog.getByTestId('trash-empty')).toHaveText('No page in the trash matches.');
  await search.fill('');
  await expect(entry(page, parentId).getByTestId('restores-to-root')).toHaveCount(0);

  await entry(page, parentId).getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expectOpen(page, parentId, 'Projects');
  await treeItem(page, parentId).getByRole('button', { name: 'Expand node', exact: true }).click();
  await treeItem(page, childId).click();
  await expect(editorOf(page)).toHaveText('Dredge in May');
  expect(await shell.trashed()).toEqual([otherId]);
});

test('says before a restore that the page comes back at the top level', async ({
  page,
  request,
}) => {
  const shell = await createShell(request);
  const parentId = await shell.add('Department');
  const childId = await shell.add('Salaries', parentId);
  await shell.trash(childId);
  await shell.trash(parentId);
  await signIn(page, shell);

  await openTrash(page);
  const warning = entry(page, childId).getByTestId('restores-to-root');
  await expect(warning).toContainText('comes back at the top level');
  await expect(warning).toContainText('access of a top level page');
  const restore = entry(page, childId).getByRole('button', { name: 'Restore', exact: true });
  await expect(restore).toHaveAccessibleDescription(/top level/);
  await restore.click();

  await expectOpen(page, childId, 'Salaries');
  await expect(page.getByTestId('breadcrumb-ancestor')).toHaveCount(0);
  await expect.poll(async () => (await shell.pages()).map((p) => p.parentId)).toEqual([null]);
  expect(await shell.trashed()).toEqual([parentId]);
});

test('Undo does not move a page to the top level without saying so', async ({ page, request }) => {
  const shell = await createShell(request);
  const parentId = await shell.add('Department');
  const childId = await shell.add('Salaries', parentId);
  await signIn(page, shell);
  await treeItem(page, parentId).getByRole('button', { name: 'Expand node', exact: true }).click();
  await treeItem(page, childId).click();
  await trashOpenPage(page);
  // Somebody else moves the parent to the trash before the undo.
  await shell.trash(parentId);
  await toast(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(trashDialog(page)).toBeVisible();
  await expect(entry(page, childId).getByTestId('restores-to-root')).toBeVisible();
  expect(await shell.trashed()).toEqual([parentId, childId]);
});

test('deletes permanently only after a confirmation, with everything inside', async ({
  page,
  request,
}) => {
  const shell = await createShell(request);
  const parentId = await shell.add('Scrap');
  await shell.add('Inside scrap', parentId);
  const keptId = await shell.add('Kept');
  await shell.trash(parentId);
  await signIn(page, shell);

  const dialog = await openTrash(page);
  const remove = entry(page, parentId).getByRole('button', { name: 'Delete permanently' });
  await remove.click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText('Delete “Scrap” permanently?');
  await expect(confirm).toContainText('Everything inside it is deleted too');
  await expect(confirm.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(remove).toBeFocused();
  expect(await shell.trashed()).toEqual([parentId]);

  await remove.click();
  await confirm.getByRole('button', { name: 'Delete permanently', exact: true }).click();
  await expect(dialog.getByTestId('trash-empty')).toHaveText('The trash is empty.');
  await expect(dialog.getByLabel('Search trash')).toBeFocused();
  expect(await shell.trashed()).toEqual([]);
  expect((await shell.pages()).map((p) => p.id)).toEqual([keptId]);
  const restore = await request.post(`/v1/pages/${parentId}/restore`, {
    headers: auth(shell.owner),
  });
  expect(restore.status()).toBe(404);
});

/** Holds the matching requests until `release` is called. */
async function hold(page: Page, url: string, method: string) {
  let release = () => {};
  let arrived = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const requested = new Promise<void>((resolve) => (arrived = resolve));
  await page.route(url, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    arrived();
    await gate;
    return route.fallback();
  });
  return { requested, release: () => release() };
}

async function trashFromRow(page: Page, pageId: string): Promise<void> {
  await openRowMenu(page, pageId);
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
}

test('Undo stays where the page was if its parent is trashed while it runs', async ({
  page,
  request,
}) => {
  const shell = await createShell(request);
  const parentId = await shell.add('Department');
  const childId = await shell.add('Salaries', parentId);
  await signIn(page, shell);
  await treeItem(page, parentId).getByRole('button', { name: 'Expand node', exact: true }).click();
  await treeItem(page, childId).click();
  await trashOpenPage(page);

  const list = await hold(page, `**${shell.path}/trash`, 'GET');
  await toast(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await list.requested;
  await trashFromRow(page, parentId);
  list.release();

  await expect(toast(page)).toContainText('“Department” was moved to the trash.');
  await expect.poll(async () => (await shell.pages()).map((p) => p.id)).toEqual([]);
  expect(await shell.trashed()).toEqual([parentId]);
});

test('Undo of one page keeps the offer to undo another', async ({ page, request }) => {
  const shell = await createShell(request);
  const firstId = await shell.add('First');
  const secondId = await shell.add('Second');
  await signIn(page, shell);
  await treeItem(page, firstId).click();
  await trashOpenPage(page);

  // The restore is stored, and the undo waits for the page list while another page is trashed.
  const pages = await hold(page, `**${shell.path}/pages`, 'GET');
  await toast(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await pages.requested;
  await trashFromRow(page, secondId);
  await expect(toast(page)).toContainText('“Second” was moved to the trash.');
  pages.release();
  await expect(treeItem(page, firstId)).toBeVisible();
  await expect(toast(page)).toContainText('“Second” was moved to the trash.');

  await toast(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(treeItem(page, secondId)).toBeVisible();
  expect(await shell.trashed()).toEqual([]);
});

test('a title that cannot be saved is kept when its page goes to the trash', async ({
  page,
  request,
}) => {
  const shell = await createShell(request);
  const pageId = await shell.add('Draft');
  await signIn(page, shell);
  await treeItem(page, pageId).click();
  let renames = 0;
  await page.route(`**/v1/pages/${pageId}`, (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    renames += 1;
    return route.abort();
  });
  await titleField(page).fill('Final report');
  await titleField(page).press('Enter');
  await expect(page.getByTestId('title-unsaved')).toBeVisible();

  await trashOpenPage(page);
  // The page goes without the title being sent again.
  expect(renames).toBe(1);
  const kept = page.getByTestId('title-kept');
  await expect(kept).toContainText('“Final report” is not saved');

  await toast(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(titleField(page)).toHaveValue('Final report');
  await expect(kept).toHaveCount(0);
  await page.unroute(`**/v1/pages/${pageId}`);
  await page.getByRole('button', { name: 'Retry title', exact: true }).click();
  await expect(page.getByTestId('title-unsaved')).toHaveCount(0);
  await expect(treeItem(page, pageId)).toContainText('Final report');
});

/** Renames the open page while the first request fails. */
async function failRename(page: Page, pageId: string, title: string): Promise<void> {
  await page.route(
    `**/v1/pages/${pageId}`,
    (route) => (route.request().method() === 'PATCH' ? route.abort() : route.fallback()),
    { times: 1 },
  );
  await titleField(page).fill(title);
  await titleField(page).press('Enter');
  await expect(page.getByTestId('title-unsaved')).toBeVisible();
}

const storedTitle = async (request: APIRequestContext, shell: Shell, pageId: string) => {
  const response = await request.get(`${shell.path}/pages`, { headers: auth(shell.owner) });
  const pages = (await response.json()) as { id: string; title: string }[];
  return pages.find((entry) => entry.id === pageId)?.title;
};

async function renameAs(request: APIRequestContext, subject: string, pageId: string) {
  const response = await request.patch(`/v1/pages/${pageId}`, {
    headers: auth(subject),
    data: { title: 'Colleague title' },
  });
  expect(response.status()).toBe(200);
}

test('a colleague’s title survives the trash, Undo and a retry that is not confirmed', async ({
  page,
  request,
}) => {
  const shell = await createShell(request);
  const parentId = await shell.add('Department');
  const childId = await shell.add('Draft', parentId);
  const otherId = await shell.add('Elsewhere');
  const colleague = await addMember(request, shell.seeded(childId));
  await colleague.setLevel('edit');
  await signIn(page, shell);
  await treeItem(page, parentId).getByRole('button', { name: 'Expand node', exact: true }).click();
  await treeItem(page, childId).click();
  await failRename(page, childId, 'My title');

  await treeItem(page, otherId).click();
  await renameAs(request, colleague.subject, childId);
  await trashFromRow(page, parentId);
  await expect(toast(page)).toContainText('“Department” was moved to the trash.');
  await toast(page).getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(treeItem(page, parentId)).toBeVisible();
  expect(await storedTitle(request, shell, childId)).toBe('Colleague title');

  await treeItem(page, parentId).getByRole('button', { name: 'Expand node', exact: true }).click();
  await treeItem(page, childId).click();
  await page.getByRole('button', { name: 'Retry title', exact: true }).click();
  const conflict = page.getByTestId('title-conflict');
  await expect(conflict).toContainText('Stored now: “Colleague title”. Yours: “My title”.');
  // Leaving the field is not a choice.
  await titleField(page).focus();
  await titleField(page).press('Enter');
  await titleField(page).blur();
  await expect(conflict).toBeVisible();
  expect(await storedTitle(request, shell, childId)).toBe('Colleague title');

  await conflict.getByRole('button', { name: 'Use my title', exact: true }).click();
  await expect(conflict).toHaveCount(0);
  await expect.poll(() => storedTitle(request, shell, childId)).toBe('My title');
});

test('Retry title shows a title stored meanwhile although the page list is old', async ({
  page,
  request,
}) => {
  const shell = await createShell(request);
  const pageId = await shell.add('Draft');
  await signIn(page, shell);
  await treeItem(page, pageId).click();
  await failRename(page, pageId, 'My title');
  await renameAs(request, shell.owner, pageId);

  await page.getByRole('button', { name: 'Retry title', exact: true }).click();
  const conflict = page.getByTestId('title-conflict');
  await expect(conflict).toContainText('Stored now: “Colleague title”. Yours: “My title”.');
  expect(await storedTitle(request, shell, pageId)).toBe('Colleague title');

  await conflict.getByRole('button', { name: 'Keep stored title', exact: true }).click();
  await expect(conflict).toHaveCount(0);
  await expect(titleField(page)).toHaveValue('Colleague title');
  expect(await storedTitle(request, shell, pageId)).toBe('Colleague title');
});

test('a kept title is shown in its own workspace only, also after coming back', async ({
  page,
  request,
}) => {
  const shell = await createShell(request);
  const pageId = await shell.add('Draft');
  const created = await request.post('/v1/workspaces', {
    headers: auth(shell.owner),
    data: { name: `${shell.owner}-two`, slug: `${shell.owner}-two` },
  });
  expect(created.status()).toBe(201);
  const { id: otherWorkspaceId } = (await created.json()) as { id: string };
  await signIn(page, shell);
  await treeItem(page, pageId).click();
  await failRename(page, pageId, 'My title');
  await trashOpenPage(page);
  const kept = page.getByTestId('title-kept');
  await expect(kept).toContainText('“My title” is not saved');

  await chooseWorkspace(page, otherWorkspaceId);
  await expect(page.getByRole('button', { name: 'Trash', exact: true })).toBeVisible();
  await expect(kept).toHaveCount(0);

  await chooseWorkspace(page, shell.workspaceId);
  await expect(kept).toContainText('“My title” is not saved');
});

test.describe('a second press never confirms the permanent deletion', () => {
  test.use({ hasTouch: true });

  async function openPurge(page: Page, request: APIRequestContext) {
    const shell = await createShell(request);
    const pageId = await shell.add('Scrap');
    await shell.trash(pageId);
    await signIn(page, shell);
    await openTrash(page);
    const remove = entry(page, pageId).getByRole('button', { name: 'Delete permanently' });
    const confirm = page.getByRole('alertdialog');
    const submit = confirm.getByRole('button', { name: 'Delete permanently', exact: true });
    const expectKept = async () => expect(await shell.trashed()).toEqual([pageId]);
    return { remove, confirm, submit, expectKept };
  }

  async function centreOf(target: Locator): Promise<[number, number]> {
    const box = await target.boundingBox();
    if (box === null) throw new Error('Not on screen');
    return [box.x + box.width / 2, box.y + box.height / 2];
  }

  test('double click', async ({ page, request }) => {
    const { remove, confirm, submit, expectKept } = await openPurge(page, request);
    // Near its lower edge the button is also where the confirming one appears.
    const position = { x: 40, y: 28 };
    const from = await remove.boundingBox();
    await remove.dblclick({ position });
    await expect(confirm).toBeVisible();
    await expectKept();
    const to = await submit.boundingBox();
    if (from === null || to === null) throw new Error('Not on screen');
    expect(from.y + position.y).toBeGreaterThan(to.y);
    expect(from.x + position.x).toBeGreaterThan(to.x);
  });

  test('double tap on a phone', async ({ page, request }) => {
    const { remove, confirm, expectKept } = await openPurge(page, request);
    await page.setViewportSize({ width: 390, height: 844 });
    const [x, y] = await centreOf(remove);
    await page.touchscreen.tap(x, y);
    await page.touchscreen.tap(x, y);
    await expect(confirm).toBeVisible();
    await expectKept();
  });

  test('a second tap that the browser counts as a first one', async ({ page, request }) => {
    await page.clock.install();
    const { remove, confirm, submit, expectKept } = await openPurge(page, request);
    await page.clock.pauseAt(Date.now() + 60_000);
    await remove.click();
    const [x, y] = await centreOf(submit);
    await page.mouse.click(x, y);
    await expect(confirm).toBeVisible();
    await expectKept();
    await page.clock.runFor(600);
    // The second half of a slow double click stays without effect after the pause, too.
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await expect(confirm).toBeVisible();
    await expectKept();
    // A single press after the pause is meant.
    await page.mouse.click(x, y);
    await expect(page.getByTestId('trash-empty')).toBeVisible();
  });

  test('held or repeated Enter', async ({ page, request }) => {
    const { remove, confirm, submit, expectKept } = await openPurge(page, request);
    await remove.focus();
    for (let repeat = 0; repeat < 6; repeat += 1) await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await expectKept();
    if (await confirm.isVisible()) await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);

    // Still held when the focus reaches the confirming button.
    await remove.focus();
    await page.keyboard.down('Enter');
    await page.keyboard.press('Tab');
    await expect(submit).toBeFocused();
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await expect(confirm).toBeVisible();
    await expectKept();
  });
});

test('an open page that somebody else moves to the trash closes within 10 seconds', async ({
  page,
  request,
}) => {
  const shell = await createShell(request);
  const pageId = await shell.add('Shared agenda');
  const otherId = await shell.add('Other');
  const member = await addMember(request, shell.seeded(pageId));
  await signIn(page, shell, member.subject);
  await treeItem(page, pageId).click();
  await expect(page.getByTestId('collab-status')).toHaveText('Live sync', { timeout: 15_000 });
  await editorOf(page).click();
  await page.keyboard.type('Item one');
  await expect.poll(() => storedXml(request, shell.seeded(pageId))).toContain('Item one');

  await shell.trash(pageId);
  const trashedAt = Date.now();
  await expect(editorOf(page)).toHaveCount(0, { timeout: 10_000 });
  expect(Date.now() - trashedAt).toBeLessThan(10_000);
  await expect(page.locator('[data-state="page-access-ended"]')).toContainText(
    'moved to the trash or deleted',
  );
  await expect(toast(page)).toHaveCount(0);
  await expect(treeItem(page, pageId)).toHaveCount(0);
  await expect(treeItem(page, otherId)).toBeVisible();
  await expect(page).toHaveTitle('NotNote');
});

test('favorites: star, both lists, reorder by drag and keyboard, reload', async ({
  page,
  request,
}) => {
  const shell = await createShell(request);
  const alphaId = await shell.add('Alpha');
  const betaId = await shell.add('Beta');
  const gammaId = await shell.add('Gamma');
  await signIn(page, shell);
  await expect(favorites(page)).toHaveCount(0);

  await treeItem(page, alphaId).click();
  await page.getByRole('button', { name: 'Add to favorites', exact: true }).click();
  await expect(favoriteRows(page)).toHaveText(['Alpha']);
  await treeItem(page, betaId).click();
  await choosePageOption(page, 'Add to favorites');
  const gamma = treeItem(page, gammaId).locator('.nn-treeitem-row');
  await gamma.hover();
  await gamma.getByRole('button', { name: 'Page actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Add to favorites', exact: true }).click();
  await expect(favoriteRows(page)).toHaveText(['Alpha', 'Beta', 'Gamma']);
  await expect.poll(() => shell.favorites()).toEqual([alphaId, betaId, gammaId]);

  await favoriteRows(page)
    .nth(2)
    .dragTo(favoriteRows(page).nth(0), { targetPosition: { x: 40, y: 4 } });
  await expect.poll(() => favoriteOrder(page)).toEqual([gammaId, alphaId, betaId]);
  await expect.poll(() => shell.favorites()).toEqual([gammaId, alphaId, betaId]);

  await favorites(page).getByRole('button', { name: 'Beta', exact: true }).focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect.poll(() => favoriteOrder(page)).toEqual([gammaId, betaId, alphaId]);
  await expect(favorites(page).getByRole('button', { name: 'Beta', exact: true })).toBeFocused();
  await expect(favorites(page).getByRole('status')).toHaveText('Beta moved to position 2 of 3');
  await expect.poll(() => shell.favorites()).toEqual([gammaId, betaId, alphaId]);

  await page.reload();
  await switchStubUser(page, shell.owner);
  await chooseWorkspace(page, shell.workspaceId);
  await expect(favoriteRows(page)).toHaveText(['Gamma', 'Beta', 'Alpha']);

  // A rename, a move and a deletion show in both lists.
  await favorites(page).getByRole('button', { name: 'Beta', exact: true }).click();
  await titleField(page).fill('Beta renamed');
  await titleField(page).press('Enter');
  await expect(favoriteRows(page).nth(1)).toHaveText('Beta renamed');
  await expect(treeItem(page, betaId)).toContainText('Beta renamed');
  await choosePageOption(page, 'Move to…');
  await page.locator(`[role="option"][data-page-id="${alphaId}"]`).click();
  await expect(page.getByTestId('breadcrumb-ancestor')).toHaveText(['Alpha']);
  await expect(favoriteRows(page)).toHaveText(['Gamma', 'Beta renamed', 'Alpha']);
  // The buttons of a row show when the pointer is on it.
  const alphaRow = favoriteRows(page).nth(2);
  await alphaRow.hover();
  await alphaRow.getByRole('button', { name: 'Favorite actions for Alpha' }).click();
  await page.getByRole('menuitem', { name: 'Move to trash', exact: true }).click();
  await expect(favoriteRows(page)).toHaveText(['Gamma']);
  await expect(treeItem(page, alphaId)).toHaveCount(0);
  await toast(page).getByRole('button', { name: 'Undo', exact: true }).click();
  // They come back at their places.
  await expect(favoriteRows(page)).toHaveText(['Gamma', 'Beta renamed', 'Alpha']);

  await page.getByRole('button', { name: 'Remove from favorites', exact: true }).click();
  await expect(favoriteRows(page)).toHaveText(['Gamma', 'Alpha']);
  await expect.poll(() => shell.favorites()).toEqual([gammaId, alphaId]);
});

test('icon and cover are set, shown everywhere, kept by a reload and removed', async ({
  page,
  request,
}) => {
  const referrers: (string | undefined)[] = [];
  await page.route('https://covers.notnote.test/**', (route) => {
    referrers.push(route.request().headers()['referer']);
    return route.fulfill({ contentType: 'image/png', body: PNG });
  });
  const shell = await createShell(request);
  const parentId = await shell.add('Garden');
  const pageId = await shell.add('Seeds', parentId);
  const shedId = await shell.add('Shed');
  await shell.favorite(pageId);
  await signIn(page, shell);
  await favorites(page).getByRole('button', { name: 'Seeds', exact: true }).click();
  await expect(page).toHaveTitle('Seeds · NotNote');

  const addIcon = page.getByRole('button', { name: 'Add icon', exact: true });
  // The buttons above the title wait until the pointer or the focus is there.
  const offers = page.locator('.nn-appearance-actions');
  await expect(offers).toHaveCSS('opacity', '0');
  await titleField(page).hover();
  await expect(offers).toHaveCSS('opacity', '1');
  await addIcon.click();
  const picker = page.getByRole('dialog', { name: 'Page icon' });
  await expect(picker.getByLabel('Search emoji')).toBeFocused();
  await picker.getByLabel('Search emoji').fill('seedling');
  await picker.getByRole('button', { name: 'seedling', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Change icon 🌱' })).toBeFocused();
  await expect(treeItem(page, pageId)).toContainText('🌱');
  await expect(favorites(page)).toContainText('🌱');
  await expect(page.getByTestId('breadcrumb-current')).toHaveText('🌱Seeds');
  await expect(page).toHaveTitle('🌱 Seeds · NotNote');

  await titleField(page).hover();
  await page.getByRole('button', { name: 'Add cover', exact: true }).click();
  const cover = page.getByRole('dialog', { name: 'Cover image' });
  await expect(cover).toContainText('Everyone who reads this page contacts this address');
  await cover.getByLabel('Image address').fill(COVER);
  await cover.getByRole('button', { name: 'Save cover' }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  const image = page.getByTestId('page-cover').locator('img');
  await expect(image).toHaveAttribute('src', COVER);
  await expect(image).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect(image).toHaveAttribute('loading', 'lazy');
  await expect.poll(() => referrers.length).toBeGreaterThan(0);
  expect(referrers.filter((referrer) => referrer !== undefined)).toEqual([]);
  const box = await image.boundingBox();
  const main = await page.locator('main').boundingBox();
  expect(box?.width).toBeGreaterThan((main?.width ?? 0) - 24);
  expect(box?.height).toBe(220);

  await page.reload();
  await switchStubUser(page, shell.owner);
  await chooseWorkspace(page, shell.workspaceId);
  await treeItem(page, parentId).getByRole('button', { name: 'Expand node', exact: true }).click();
  await treeItem(page, pageId).click();
  await expect(image).toHaveAttribute('src', COVER);
  await expect(page.getByRole('button', { name: 'Change icon 🌱' })).toBeVisible();

  await page.keyboard.press('Control+k');
  await page.getByTestId('page-search-input').fill('Seeds');
  await expect(page.getByTestId('page-search-results')).toContainText('🌱');
  await page.keyboard.press('Escape');
  await treeItem(page, shedId).click();
  await choosePageOption(page, 'Move to…');
  await expect(page.getByRole('option').filter({ hasText: 'Seeds' })).toContainText('🌱');
  await page.keyboard.press('Escape');

  await treeItem(page, pageId).click();
  await trashOpenPage(page);
  await openTrash(page);
  await expect(entry(page, pageId)).toContainText('🌱');
  await entry(page, pageId).getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(titleField(page)).toHaveValue('Seeds');

  await page.getByTestId('page-cover').hover();
  await page.getByRole('button', { name: 'Remove cover', exact: true }).click();
  await expect(page.getByTestId('page-cover')).toHaveCount(0);
  await page.getByRole('button', { name: 'Change icon 🌱' }).click();
  await page.getByRole('button', { name: 'Remove icon', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add icon', exact: true })).toBeFocused();
  await expect(treeItem(page, pageId)).not.toContainText('🌱');
  await expect
    .poll(async () => (await shell.pages()).find((p) => p.id === pageId)?.icon)
    .toBeNull();
});

test('refuses a bad cover address and leaves no broken box', async ({ page, request }) => {
  await page.route('https://covers.notnote.test/**', (route) => route.fulfill({ status: 404 }));
  const shell = await createShell(request);
  const pageId = await shell.add('Plain');
  await signIn(page, shell);
  await treeItem(page, pageId).click();
  await titleField(page).hover();
  await page.getByRole('button', { name: 'Add cover', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Cover image' });
  const field = dialog.getByLabel('Image address');
  const save = dialog.getByRole('button', { name: 'Save cover' });
  for (const address of ['javascript:alert(1)', 'https://me:pw@covers.notnote.test/a.png']) {
    await field.fill(address);
    await save.click();
    await expect(dialog.getByTestId('cover-error')).toBeVisible();
  }
  const stored = async () => {
    const response = await request.get(`${shell.path}/pages`, { headers: auth(shell.owner) });
    return ((await response.json()) as { cover: string | null }[]).map((p) => p.cover);
  };
  expect(await stored()).toEqual([null]);

  // A refusal of the server is shown in the same place.
  await page.route(`**/v1/pages/${pageId}`, (route) =>
    route.fulfill({
      status: 400,
      json: { error: { code: 'invalid_body', message: 'cover must be an http URL' } },
    }),
  );
  await field.fill(BROKEN_COVER);
  await save.click();
  await expect(dialog.getByTestId('cover-error')).toHaveText('cover must be an http URL');
  await page.unroute(`**/v1/pages/${pageId}`);

  await save.click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(page.getByTestId('cover-broken')).toContainText('could not be loaded');
  await expect(page.getByTestId('page-cover')).toHaveCount(0);
  await expect(page.locator('main img')).toHaveCount(0);
  await page.getByRole('button', { name: 'Remove cover', exact: true }).click();
  await expect(page.getByTestId('cover-broken')).toHaveCount(0);
  await expect.poll(stored).toEqual([null]);
});

test('a second user sees neither the trash nor the favorites of the first', async ({
  page,
  request,
}) => {
  const shell = await createShell(request);
  const trashedId = await shell.add('Private draft');
  const sharedId = await shell.add('Team page');
  await shell.favorite(sharedId);
  const member = await addMember(request, shell.seeded(trashedId));
  // Without full access the member has nothing to do with the deleted page.
  await member.setLevel('read');
  await shell.trash(trashedId);
  const shared = await addMember(request, shell.seeded(sharedId));
  await shared.setLevel('edit');

  await signIn(page, shell, member.subject);
  await expect(treeItem(page, sharedId)).toBeVisible();
  await expect(favorites(page)).toHaveCount(0);
  expect(await shell.favorites(member.subject)).toEqual([]);
  const dialog = await openTrash(page);
  await expect(dialog.getByTestId('trash-empty')).toHaveText('The trash is empty.');
  await expect(page.locator('body')).not.toContainText('Private draft');
  await page.keyboard.press('Escape');

  // The refusal says which right is missing, and nothing is lost.
  await switchStubUser(page, shared.subject);
  await chooseWorkspace(page, shell.workspaceId);
  await treeItem(page, sharedId).click();
  await choosePageOption(page, 'Move to trash');
  await expect(page.locator('[data-state="mutation-error"]')).toContainText(
    'You need full access to this page',
  );
  await expect(treeItem(page, sharedId)).toBeVisible();
  expect((await shell.pages()).map((p) => p.id)).toEqual([sharedId]);

  await switchStubUser(page, shell.owner);
  await chooseWorkspace(page, shell.workspaceId);
  await expect(favoriteRows(page)).toHaveText(['Team page']);
  await openTrash(page);
  await expect(entry(page, trashedId)).toBeVisible();
});

test('works with the keyboard only', async ({ page, request }) => {
  await page.route('https://covers.notnote.test/**', (route) =>
    route.fulfill({ contentType: 'image/png', body: PNG }),
  );
  const shell = await createShell(request);
  const oneId = await shell.add('One');
  const twoId = await shell.add('Two');
  await signIn(page, shell);

  await treeItem(page, oneId).focus();
  await page.keyboard.press('Enter');
  await expect(titleField(page)).toHaveValue('One');

  // Icon, from the field below it.
  await titleField(page).focus();
  const addIcon = page.getByRole('button', { name: 'Add icon', exact: true });
  await tabTo(page, addIcon, 'Shift+Tab');
  await expect(page.locator('.nn-appearance-actions')).toHaveCSS('opacity', '1');
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Search emoji')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  const changeIcon = page.getByRole('button', { name: 'Change icon 😄' });
  await expect(changeIcon).toBeFocused();

  const addCover = page.getByRole('button', { name: 'Add cover', exact: true });
  await tabTo(page, addCover);
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Image address')).toBeFocused();
  await page.keyboard.type(COVER);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Change cover', exact: true })).toBeFocused();

  // Favorites.
  const star = page.getByRole('button', { name: 'Add to favorites', exact: true });
  await tabTo(page, star, 'Shift+Tab');
  await page.keyboard.press('Enter');
  await expect(favoriteRows(page)).toHaveCount(1);
  await openRowMenu(page, twoId);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(favoriteRows(page)).toHaveCount(2);
  await favorites(page).getByRole('button', { name: 'Two', exact: true }).focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect.poll(() => shell.favorites()).toEqual([twoId, oneId]);
  await page.keyboard.press('ArrowDown');
  await expect(favorites(page).getByRole('button', { name: 'One', exact: true })).toBeFocused();

  // Delete: the focus is on Undo.
  await openRowMenu(page, twoId);
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  const undo = toast(page).getByRole('button', { name: 'Undo', exact: true });
  await expect(undo).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(treeItem(page, twoId)).toBeFocused();

  await openRowMenu(page, twoId);
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await expect(undo).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(toast(page)).toHaveCount(0);
  await expect(page.getByTestId('new-page')).toBeFocused();

  // Restore.
  const trash = page.getByRole('button', { name: 'Trash', exact: true });
  await tabTo(page, trash, 'Shift+Tab');
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Search trash')).toBeFocused();
  await page.keyboard.type('two');
  await tabTo(page, entry(page, twoId).getByRole('button', { name: 'Restore', exact: true }));
  await page.keyboard.press('Enter');
  await expectOpen(page, twoId, 'Two');
  await expect(trash).toBeFocused();

  // Delete for good.
  await openRowMenu(page, twoId);
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await expect(undo).toBeFocused();
  await page.keyboard.press('Escape');
  await tabTo(page, trash, 'Shift+Tab');
  await page.keyboard.press('Enter');
  await tabTo(page, entry(page, twoId).getByRole('button', { name: 'Delete permanently' }));
  await page.keyboard.press('Enter');
  const confirm = page.getByRole('alertdialog');
  await page.keyboard.press('Tab');
  await expect(
    confirm.getByRole('button', { name: 'Delete permanently', exact: true }),
  ).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('trash-empty')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(trash).toBeFocused();
  expect((await shell.pages()).map((p) => p.id)).toEqual([oneId]);
});
