import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { pgAdminUrl } from './stack-config.ts';
import {
  chooseWorkspace,
  closeDialog,
  expectWorkspace,
  openSettings,
  openWorkspaceForm,
  workspaceOption,
} from './shell-helpers.ts';

const ALICE = { authorization: 'Bearer stub:alice' };

let runIdToClean = '';

test.afterEach(async () => {
  if (runIdToClean === '') return;
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    await pool.query(
      'DELETE FROM memberships WHERE workspace_id IN (SELECT id FROM workspaces WHERE slug = ANY($1))',
      [[`background-${runIdToClean}`, `late-${runIdToClean}`]],
    );
  } finally {
    await pool.end();
    runIdToClean = '';
  }
});

interface Seed {
  readonly runId: string;
  readonly workspaceId: string;
  readonly parentId: string;
  readonly childId: string;
}

async function postForId(
  request: APIRequestContext,
  path: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await request.post(path, { headers: ALICE, data });
  expect(response.status()).toBe(201);
  const body = (await response.json()) as { id: string };
  return body.id;
}

const editorOf = (page: Page) => page.locator('[data-testid="content-editor"] .ProseMirror');

async function seedAndOpen(page: Page, request: APIRequestContext): Promise<Seed> {
  const runId = randomBytes(4).toString('hex');
  runIdToClean = runId;
  const slug = `background-${runId}`;
  const workspaceId = await postForId(request, '/v1/workspaces', { name: slug, slug });
  const pagesPath = `/v1/workspaces/${workspaceId}/pages`;
  const parentId = await postForId(request, pagesPath, { title: 'Open page', parentId: null });
  const childId = await postForId(request, pagesPath, { title: 'Child page', parentId });
  await page.goto('/');
  await expect(workspaceOption(page, workspaceId)).toHaveCount(1);
  await chooseWorkspace(page, workspaceId);
  const parent = page.locator(`#treeitem-${parentId}`);
  await parent.getByRole('button', { name: 'Expand node', exact: true }).click();
  await parent.locator('.nn-page-label').first().click();
  await expect(parent).toHaveAttribute('aria-selected', 'true');
  await parent.press('Enter');
  await expect(editorOf(page)).toBeVisible();
  return { runId, workspaceId, parentId, childId };
}

async function holdResponse(page: Page, path: RegExp) {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let answered: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    answered = resolve;
  });
  await page.route(path, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    answered();
    await gate;
    return route.fulfill({ response });
  });
  return { ready, release };
}

async function typeWhileHeld(
  page: Page,
  seed: Seed,
  held: { readonly ready: Promise<void>; readonly release: () => void },
  expectResult: () => Promise<void>,
): Promise<void> {
  await held.ready;
  await editorOf(page).click();
  await page.keyboard.type(`before ${seed.runId}`);
  const mounted = await editorOf(page).elementHandle();
  if (mounted === null) throw new Error('The editor is not mounted');
  held.release();
  await expectResult();
  expect(await mounted.evaluate((element) => element.isConnected)).toBe(true);
  await expect(editorOf(page)).toBeFocused();
  await page.keyboard.type(' after');
  await expect(editorOf(page)).toHaveText(`before ${seed.runId} after`);
  await expect(page.locator(`#treeitem-${seed.parentId}`)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator(`#treeitem-${seed.childId}`)).toBeVisible();
  await expectWorkspace(page, seed.workspaceId);
}

test('a finished import keeps the open page and the cursor', async ({ page, request }) => {
  const seed = await seedAndOpen(page, request);
  const held = await holdResponse(page, /\/imports\/synthetic$/);
  await openSettings(page);
  await page.getByTestId('import-sample-button').click();
  await closeDialog(page);
  await typeWhileHeld(page, seed, held, async () => {
    await expect(page.getByTestId('import-status')).toHaveAttribute('data-state', 'success');
    await expect(
      page.locator('[role="treeitem"]').filter({ hasText: 'Synthetic launch plan' }),
    ).toHaveCount(1);
  });
});

test('a created page only appears in the tree while the user types', async ({ page, request }) => {
  const seed = await seedAndOpen(page, request);
  const held = await holdResponse(page, /\/v1\/workspaces\/[^/]+\/pages$/);
  // The new page has no title yet, so it shows as "Untitled".
  await page.getByTestId('new-page').click();
  await typeWhileHeld(page, seed, held, async () => {
    const created = page.locator('[role="treeitem"]').filter({ hasText: 'Untitled' });
    await expect(created).toHaveCount(1);
    await expect(created).toHaveAttribute('aria-selected', 'false');
  });
});

test('a created workspace only appears in the list while the user types', async ({
  page,
  request,
}) => {
  const seed = await seedAndOpen(page, request);
  const held = await holdResponse(page, /\/v1\/workspaces$/);
  const slug = `late-${seed.runId}`;
  await openWorkspaceForm(page);
  await page.getByLabel('New workspace name').fill(slug);
  await page.getByLabel('New workspace slug').fill(slug);
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await closeDialog(page);
  await typeWhileHeld(page, seed, held, async () => {
    await expect(page.locator('[role="menuitemradio"]', { hasText: slug })).toHaveCount(1);
  });
});
