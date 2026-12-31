import { expect, test } from '@playwright/test';
import type { APIRequestContext, Browser, Page } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { pgAdminUrl } from './stack-config.ts';
import { chooseWorkspace, save, switchStubUser } from './shell-helpers.ts';

/**
 * The panel asks every 5 s, the closed one every 20 s and the unread count every 30 s. The wait is
 * longer than one such pause, so that one slow or failed read does not end a test.
 */
const PANEL_WAIT = { timeout: 30_000 };

// Two browsers that wait for each other's polling need more than the usual minute on a busy machine.
test.describe.configure({ timeout: 150_000 });

interface Team {
  readonly owner: string;
  readonly bob: string;
  readonly workspaceId: string;
  readonly pageId: string;
  readonly title: string;
  setBobsLevel(level: string): Promise<void>;
  /** Starts a thread as this user, past the browser. Returns its ID. */
  startThread(subject: string, parts: readonly Part[]): Promise<string>;
  /** Changes a thread as this user, past the browser. */
  changeThread(subject: string, threadId: string, change: 'resolve' | 'reopen'): Promise<void>;
}

type Part =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'mention'; readonly userId: string };

/** A workspace of its own owner with one page, in which Bob is the second member. */
async function createTeam(request: APIRequestContext): Promise<Team> {
  const runId = randomBytes(4).toString('hex');
  const owner = `comments-${runId}`;
  const bob = randomUUID();
  const headers = { authorization: `Bearer stub:${owner}` };
  const post = async (path: string, data: Record<string, unknown>) => {
    const response = await request.post(path, { headers, data });
    expect(response.status()).toBe(201);
    return (await response.json()) as { readonly id: string };
  };
  const { id: workspaceId } = await post('/v1/workspaces', { name: owner, slug: owner });
  const path = `/v1/workspaces/${workspaceId}`;
  const title = `Roadmap ${runId}`;
  const { id: pageId } = await post(`${path}/pages`, { title, parentId: null });
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    await pool.query('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
      bob,
      bob,
      'Bob Stone',
    ]);
    await pool.query('INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)', [
      workspaceId,
      bob,
    ]);
  } finally {
    await pool.end();
  }
  const setBobsLevel = async (level: string): Promise<void> => {
    const url = `${path}/pages/${pageId}/grants/${bob}`;
    expect((await request.put(url, { headers, data: { level } })).status()).toBe(200);
  };
  const as = (subject: string) => ({ headers: { authorization: `Bearer stub:${subject}` } });
  const threadsPath = `${path}/pages/${pageId}/threads`;
  const startThread = async (subject: string, parts: readonly Part[]): Promise<string> => {
    const response = await request.post(threadsPath, { ...as(subject), data: { parts } });
    expect(response.status()).toBe(201);
    return ((await response.json()) as { readonly id: string }).id;
  };
  const changeThread = async (subject: string, threadId: string, change: string): Promise<void> => {
    const response = await request.post(`${threadsPath}/${threadId}/${change}`, as(subject));
    expect(response.status()).toBe(200);
  };
  return { owner, bob, workspaceId, pageId, title, setBobsLevel, startThread, changeThread };
}

const editorOf = (page: Page) => page.locator('[data-testid="content-editor"] .ProseMirror');
const panelOf = (page: Page) => page.getByRole('complementary', { name: 'Comments' });
const threads = (page: Page) => panelOf(page).getByRole('article');
const commentsButton = (page: Page) => page.getByRole('button', { name: /^Comments/ });
const inboxButton = (page: Page) => page.getByTestId('open-inbox');
const inbox = (page: Page) => page.getByRole('dialog', { name: 'Inbox' });
const highlight = (page: Page) => editorOf(page).locator('[data-comment-thread]');
const newComment = (page: Page) =>
  panelOf(page).getByRole('textbox', { name: /^(New comment|Comment on the selection)$/ });

async function signIn(page: Page, team: Team, subject: string): Promise<void> {
  await page.goto('/');
  await switchStubUser(page, subject);
  await chooseWorkspace(page, team.workspaceId);
}

async function openPage(page: Page, team: Team): Promise<void> {
  await page.locator(`#treeitem-${team.pageId}`).click();
  await expect(editorOf(page)).toBeVisible();
  await expect(page.getByTestId('content-status')).toHaveAttribute('data-state', /ready|saved/);
}

async function asUser(browser: Browser, team: Team, subject: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, team, subject);
  return page;
}

async function writeText(page: Page, text: string): Promise<void> {
  await editorOf(page).click();
  await page.keyboard.type(text);
  await save(page, 30_000);
}

/** Where the first occurrence of a word is on screen. */
async function boxOf(page: Page, word: string) {
  const box = await editorOf(page).evaluate((root, wanted) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const start = node.textContent?.indexOf(wanted) ?? -1;
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + wanted.length);
      const { x, y, width, height } = range.getBoundingClientRect();
      return { x, y, width, height };
    }
    return null;
  }, word);
  if (box === null) throw new Error(`No "${word}" in the page`);
  return box;
}

async function selectWord(page: Page, word: string): Promise<void> {
  const { x, y, width, height } = await boxOf(page, word);
  await page.mouse.dblclick(x + width / 2, y + height / 2);
}

async function putCursorBefore(page: Page, word: string): Promise<void> {
  const { x, y, height } = await boxOf(page, word);
  await page.mouse.click(x + 1, y + height / 2);
}

async function commentOnSelection(page: Page): Promise<void> {
  await page.getByTestId('bubble-toolbar').getByRole('button', { name: 'Comment' }).click();
  await expect(newComment(page)).toBeFocused();
}

test('a mention reaches the inbox, which opens the thread, and replies come back without a reload', async ({
  browser,
  page,
  request,
}) => {
  const team = await createTeam(request);
  await signIn(page, team, team.owner);
  await openPage(page, team);
  await writeText(page, 'alpha beta gamma');
  await selectWord(page, 'beta');
  await commentOnSelection(page);
  await expect(panelOf(page)).toContainText('beta');

  // The member is chosen with the keyboard.
  await page.keyboard.type('@bob');
  await expect(panelOf(page).getByRole('option', { name: 'Bob Stone' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.keyboard.press('Enter');
  await expect(newComment(page)).toHaveValue('@Bob Stone ');
  await page.keyboard.type('please check <b>this</b>');
  await page.keyboard.press('Enter');

  await expect(threads(page)).toHaveCount(1);
  await expect(threads(page)).toContainText('@Bob Stone please check <b>this</b>');
  await expect(threads(page).locator('b')).toHaveCount(0);
  await expect(newComment(page)).toHaveValue('');
  await expect(highlight(page)).toHaveText('beta');
  await expect(commentsButton(page)).toHaveAccessibleName('Comments, 1 open');

  const bob = await asUser(browser, team, team.bob);
  await expect(inboxButton(bob)).toHaveAccessibleName('Inbox, 1 unread');
  await inboxButton(bob).click();
  await expect(inbox(bob)).toContainText(`mentioned you in ${team.title}`);
  // Escape closes the dialog and gives the focus back.
  await bob.keyboard.press('Escape');
  await expect(inbox(bob)).toBeHidden();
  await expect(inboxButton(bob)).toBeFocused();
  await inboxButton(bob).click();
  await inbox(bob)
    .getByRole('button', { name: /mentioned you in/ })
    .click();

  await expect(inbox(bob)).toBeHidden();
  await expect(panelOf(bob)).toBeVisible();
  await expect(threads(bob)).toBeFocused();
  await expect(highlight(bob)).toHaveText('beta');
  await expect(inboxButton(bob)).toHaveAccessibleName('Inbox');

  await threads(bob).getByRole('button', { name: 'Reply', exact: true }).click();
  await bob.keyboard.type('Looks good to me');
  await bob.keyboard.press('Enter');
  await expect(threads(bob)).toContainText('Looks good to me');
  // Bob may change his own reply, not the comment of the owner.
  await expect(threads(bob).getByRole('button', { name: 'Edit', exact: true })).toHaveCount(1);
  await threads(bob).getByRole('button', { name: 'Edit', exact: true }).click();
  const field = threads(bob).getByRole('textbox', { name: 'Edit comment' });
  await field.fill('Looks fine to me');
  await field.press('Enter');
  await expect(threads(bob)).toContainText('Looks fine to me');
  await expect(threads(bob)).toContainText('(edited)');

  await expect(threads(page)).toContainText('Looks fine to me', PANEL_WAIT);
  await expect(inboxButton(page)).toHaveAccessibleName('Inbox, 1 unread', { timeout: 45_000 });
  await inboxButton(page).click();
  await expect(inbox(page)).toContainText('replied in');
  await inbox(page).getByRole('button', { name: 'Mark all as read' }).click();
  await expect(inbox(page).getByRole('button', { name: 'Mark as read' })).toHaveCount(0);
  await inbox(page).getByRole('button', { name: 'Close inbox' }).click();
  await expect(inboxButton(page)).toHaveAccessibleName('Inbox');

  await threads(page).getByRole('button', { name: 'Resolve' }).click();
  await expect(threads(page)).toHaveCount(0);
  await expect(highlight(page)).toHaveCount(0);
  await expect(commentsButton(page)).toHaveAccessibleName('Comments');
  await panelOf(page)
    .getByRole('button', { name: /^Resolved/ })
    .click();
  await expect(threads(page)).toContainText('Resolved by');
  await threads(page).getByRole('button', { name: 'Reopen' }).click();
  await expect(commentsButton(page)).toHaveAccessibleName('Comments, 1 open');
  await panelOf(page).getByRole('button', { name: /^Open/ }).click();

  // Deleting the own comment leaves an empty place above the reply of Bob.
  const first = threads(page).getByRole('listitem').first();
  await first.getByRole('button', { name: 'Delete', exact: true }).press('Enter');
  await expect(first.getByRole('button', { name: 'Keep' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(threads(page)).toBeFocused();
  await first.getByRole('button', { name: 'Delete', exact: true }).dblclick();
  // The second click of a double click is not the answer to the question that it opened.
  await expect(first.getByRole('button', { name: 'Keep' })).toBeVisible();
  await expect(first).toContainText('please check');
  await expect(first.getByRole('button', { name: 'Confirm delete' })).toHaveAttribute(
    'aria-disabled',
    'false',
  );
  await first.getByRole('button', { name: 'Confirm delete' }).click();
  await expect(threads(page)).toContainText('This comment was deleted.');
  await expect(threads(page)).toContainText('Looks fine to me');

  await panelOf(page).getByRole('button', { name: 'Close comments' }).click();
  await expect(panelOf(page)).toHaveCount(0);
  await bob.context().close();
});

test('a comment keeps its place while others edit the page, and says when the text is gone', async ({
  browser,
  page,
  request,
}) => {
  const team = await createTeam(request);
  await signIn(page, team, team.owner);
  await openPage(page, team);
  await writeText(page, 'alpha beta gamma');
  await selectWord(page, 'beta');
  await page.keyboard.press('Control+Shift+M');
  await expect(newComment(page)).toBeFocused();
  await expect(panelOf(page)).toContainText('beta');
  await page.keyboard.type('About beta');
  await page.keyboard.press('Enter');
  await expect(highlight(page)).toHaveText('beta');

  const bob = await asUser(browser, team, team.bob);
  await openPage(bob, team);
  await expect(highlight(bob)).toHaveText('beta', PANEL_WAIT);
  await highlight(bob).click();
  await expect(threads(bob)).toBeFocused();
  await bob.keyboard.press('Escape');
  await expect(panelOf(bob)).toHaveCount(0);
  await putCursorBefore(bob, 'alpha');
  await bob.keyboard.type('New beta start. ');
  await expect(editorOf(page)).toContainText('New beta start. alpha beta gamma');
  // The one after "alpha", not the new one.
  await expect(highlight(page)).toHaveText('beta');
  await expect
    .poll(() =>
      highlight(page).evaluate((mark) => mark.previousSibling?.textContent?.endsWith('alpha ')),
    )
    .toBe(true);

  // One click opens the thread, a double click only selects the word.
  const box = await highlight(bob).boundingBox();
  if (box === null) throw new Error('No highlight');
  await bob.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  await expect(panelOf(bob)).toHaveCount(0);
  await bob.keyboard.press('Backspace');
  await expect(editorOf(page)).toContainText(/New beta start\. alpha +gamma/);
  await expect(highlight(page)).toHaveCount(0);
  await expect(threads(page)).toContainText('This text is no longer on the page.');
  await expect(threads(page)).toContainText('About beta');
  await bob.context().close();
});

test('comment access comments without editing, read access only reads, no access shows nothing', async ({
  browser,
  page,
  request,
}) => {
  const team = await createTeam(request);
  await signIn(page, team, team.owner);
  await openPage(page, team);
  await writeText(page, 'alpha beta gamma');
  await commentsButton(page).click();
  await expect(newComment(page)).toBeFocused();
  await page.keyboard.type('Secret remark');
  await page.keyboard.press('Enter');
  await expect(threads(page)).toContainText('Secret remark');
  await team.setBobsLevel('comment');

  const bob = await asUser(browser, team, team.bob);
  await openPage(bob, team);
  // A refused edit turns the page read-only; commenting on its text still works.
  await editorOf(bob).click();
  await bob.keyboard.type('x');
  await expect(editorOf(bob)).toHaveAttribute('contenteditable', 'false', PANEL_WAIT);
  await selectWord(bob, 'alpha');
  await commentOnSelection(bob);
  await bob.keyboard.type('From Bob');
  await bob.keyboard.press('Enter');
  await expect(threads(bob)).toHaveCount(2);
  await expect(threads(page)).toHaveCount(2, PANEL_WAIT);

  await team.setBobsLevel('read');
  await expect(panelOf(bob)).toContainText('but not write', PANEL_WAIT);
  await expect(threads(bob)).toHaveCount(2);
  await expect(newComment(bob)).toHaveCount(0);
  await expect(
    panelOf(bob).getByRole('button', { name: /^(Reply|Resolve|Edit|Delete)$/ }),
  ).toHaveCount(0);
  await selectWord(bob, 'gamma');
  await expect(bob.getByRole('button', { name: 'Comment', exact: true })).toHaveCount(0);

  await team.setBobsLevel('none');
  await expect(bob.locator('[data-state="page-access-ended"]')).toBeVisible(PANEL_WAIT);
  await expect(panelOf(bob)).toHaveCount(0);
  await expect(commentsButton(bob)).toHaveCount(0);
  await expect(bob.locator('body')).not.toContainText('Secret remark');
  await expect(bob.locator('body')).not.toContainText('From Bob');
  await bob.context().close();
});

test('text that could not be sent is kept and reported, also on a narrow screen', async ({
  page,
  request,
}) => {
  const team = await createTeam(request);
  await signIn(page, team, team.owner);
  await openPage(page, team);
  await page.setViewportSize({ width: 390, height: 844 });
  await writeText(page, 'alpha beta gamma');
  await selectWord(page, 'beta');
  // The tools over the text stay in one line, so the button is in the bar at the bottom.
  const bar = page.getByTestId('compact-toolbar');
  await bar.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(newComment(page)).toBeFocused();
  await expect(panelOf(page)).toContainText('beta');
  const box = await panelOf(page).boundingBox();
  expect(box).toMatchObject({ x: 0, width: 390 });

  await page.route(/\/threads$/, (route) =>
    route.request().method() === 'POST' ? route.abort() : route.fallback(),
  );
  await page.keyboard.type('Do not lose me');
  await page.keyboard.press('Enter');
  await expect(panelOf(page).getByRole('alert')).toContainText('No answer from the API');
  await expect(newComment(page)).toHaveValue('Do not lose me');

  // Escape closes the panel, gives the focus back and says that the text is kept.
  await page.keyboard.press('Escape');
  await expect(panelOf(page)).toHaveCount(0);
  await expect(editorOf(page)).toBeFocused();
  const notice = page.getByTestId('unsent-comments');
  await expect(notice).toContainText('could not be sent');
  await notice.getByRole('button', { name: 'Show comment' }).click();
  await expect(newComment(page)).toHaveValue('Do not lose me');

  // Opened by its button, the panel gives the focus back to it.
  await panelOf(page).getByRole('button', { name: 'Close comments' }).click();
  await commentsButton(page).press('Enter');
  await expect(newComment(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(commentsButton(page)).toBeFocused();
  await commentsButton(page).click();

  // The sharing dialog needs the page, so the comments make room for it.
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  await expect(panelOf(page)).toHaveCount(0);
  const dialog = page.getByRole('dialog', { name: 'Share page' });
  await expect(dialog.getByRole('textbox').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await commentsButton(page).click();

  await page.unroute(/\/threads$/);
  await panelOf(page).getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(threads(page)).toContainText('Do not lose me');
  await expect(newComment(page)).toBeFocused();
  // The quoted text leads back to the page, which the panel covered.
  await threads(page).getByRole('button', { name: 'beta' }).click();
  await expect(panelOf(page)).toHaveCount(0);
  await expect(highlight(page)).toBeInViewport();
  await expect(notice).toHaveCount(0);
});

test('an entry of the inbox finds a thread that the open page has not read yet', async ({
  page,
  request,
}) => {
  const team = await createTeam(request);
  await signIn(page, team, team.bob);
  await openPage(page, team);
  await commentsButton(page).click();
  await expect(panelOf(page)).toContainText('No open comments.');
  await page.keyboard.press('Escape');
  await expect(panelOf(page)).toHaveCount(0);

  await team.startThread(team.owner, [
    { type: 'mention', userId: team.bob },
    { type: 'text', text: ' brand new' },
  ]);
  await inboxButton(page).click();
  await inbox(page)
    .getByRole('button', { name: /mentioned you in/ })
    .click();
  await expect(threads(page)).toContainText('brand new');
  await expect(threads(page)).toBeFocused();
});

test('a member who may not read the page cannot be mentioned, and the text stays', async ({
  page,
  request,
}) => {
  const team = await createTeam(request);
  await signIn(page, team, team.owner);
  await openPage(page, team);
  await commentsButton(page).click();
  await expect(newComment(page)).toBeFocused();
  await page.keyboard.type('@bob');
  await expect(panelOf(page).getByRole('option', { name: 'Bob Stone' })).toBeVisible();
  await page.keyboard.press('Enter');
  await page.keyboard.type('hello');
  await expect(newComment(page)).toHaveValue('@Bob Stone hello');
  await team.setBobsLevel('none');
  await page.keyboard.press('Enter');
  await expect(panelOf(page).getByRole('alert')).toContainText('Bob Stone cannot be mentioned');
  await expect(newComment(page)).toHaveValue('@Bob Stone hello');
  await expect(threads(page)).toHaveCount(0);

  // The owner manages the page, so the grant is known and Bob is not offered any more.
  await newComment(page).fill('');
  await page.keyboard.type('@');
  await expect(panelOf(page).getByRole('option')).not.toHaveCount(0);
  await expect(panelOf(page).getByRole('option', { name: 'Bob Stone' })).toHaveCount(0);
});

test('a reply stays on screen when somebody else resolves its thread', async ({
  page,
  request,
}) => {
  const team = await createTeam(request);
  const threadId = await team.startThread(team.bob, [{ type: 'text', text: 'A question' }]);
  await signIn(page, team, team.owner);
  await openPage(page, team);
  await commentsButton(page).click();
  await threads(page).getByRole('button', { name: 'Reply', exact: true }).click();
  await page.keyboard.type('Half an answer');
  await team.changeThread(team.bob, threadId, 'resolve');

  const stranded = page.getByTestId('stranded-comment');
  await expect(stranded).toContainText('was resolved', PANEL_WAIT);
  await expect(stranded).toContainText('Half an answer');
  await expect(threads(page)).toHaveCount(0);
  await team.changeThread(team.bob, threadId, 'reopen');
  await expect(threads(page).getByRole('textbox', { name: 'Reply' })).toHaveValue(
    'Half an answer',
    PANEL_WAIT,
  );
  await expect(stranded).toHaveCount(0);
});

test('nothing of the last user stays, also when an answer arrives late', async ({
  page,
  request,
}) => {
  const team = await createTeam(request);
  await team.startThread(team.owner, [
    { type: 'mention', userId: team.bob },
    { type: 'text', text: ' Secret remark' },
  ]);
  await signIn(page, team, team.bob);
  await openPage(page, team);
  await commentsButton(page).click();
  await expect(threads(page)).toContainText('Secret remark');
  await expect(inboxButton(page)).toHaveAccessibleName('Inbox, 1 unread');
  await page.keyboard.type('Bobs draft');

  let release = (): void => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let answered = 0;
  await page.route(/\/threads\?|\/inbox/, async (route) => {
    if (route.request().headers()['authorization'] !== `Bearer stub:${team.bob}`) {
      await route.fallback();
      return;
    }
    const response = await route.fetch();
    await held;
    answered += 1;
    await route.fulfill({ response }).catch(() => {});
  });
  // The panel reads again and the answer is held back.
  await page.waitForRequest(/\/threads\?/, PANEL_WAIT);
  await switchStubUser(page, `stranger-${team.owner}`);
  await expect(panelOf(page)).toHaveCount(0);
  release();
  await expect.poll(() => answered).toBeGreaterThan(0);
  await expect(page.locator('body')).not.toContainText('Secret remark');
  await expect(page.locator('body')).not.toContainText('Bobs draft');
  await expect(page.getByRole('button', { name: /unread/ })).toHaveCount(0);
});
