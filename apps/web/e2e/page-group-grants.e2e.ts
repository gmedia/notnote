import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import {
  chooseWorkspace,
  closeDialog,
  createPageInShell,
  openSettings,
  openShare,
  switchStubUser,
} from './shell-helpers.ts';

const headers = { authorization: 'Bearer stub:alice' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function postForId(
  request: APIRequestContext,
  path: string,
  data: Readonly<Record<string, string>>,
): Promise<string> {
  const res = await request.post(path, { headers, data });
  expect(res.status()).toBe(201);
  const body: unknown = await res.json();
  if (!isRecord(body) || typeof body['id'] !== 'string') throw new Error('Missing ID');
  return body['id'];
}

/** A new workspace of Alice with one page, which is open. */
async function openNewPage(page: Page, request: APIRequestContext) {
  const runId = randomBytes(4).toString('hex');
  const name = `group-grants-${runId}`;
  const workspaceId = await postForId(request, '/v1/workspaces', { name, slug: name });
  await page.goto('/');
  await switchStubUser(page, 'alice');
  await chooseWorkspace(page, workspaceId);
  const pageId = await createPageInShell(page, `Shared page ${runId}`);
  const workspacePath = `/v1/workspaces/${workspaceId}`;
  const groupGrants = async (): Promise<unknown> => {
    const res = await request.get(`${workspacePath}/pages/${pageId}/grants`, { headers });
    expect(res.status()).toBe(200);
    const body: unknown = await res.json();
    return isRecord(body) ? body['groupGrants'] : undefined;
  };
  return { runId, workspaceId, workspacePath, pageId, groupGrants };
}

const sharing = (page: Page) => page.locator('section[aria-label="Page sharing"]');
const groupSelect = (page: Page) => sharing(page).getByLabel('Group', { exact: true });
const levelSelect = (page: Page) => sharing(page).getByLabel('Group grant level', { exact: true });
const saveButton = (page: Page) =>
  sharing(page).getByRole('button', { name: 'Save group grant', exact: true });
const row = (page: Page, groupId: string) =>
  page.locator(`[data-testid="page-group-grant-row"][data-group-id="${groupId}"]`);

test('a page is shared with a group and the grant is revoked', async ({ page, request }) => {
  const { runId, workspaceId, workspacePath, pageId, groupGrants } = await openNewPage(
    page,
    request,
  );
  const groupName = `Readers ${runId}`;
  // Made while the page is open already, so the panel must load the groups when it opens.
  const groupId = await postForId(request, `${workspacePath}/groups`, { name: groupName });

  await openShare(page);
  await expect(page.getByTestId('page-group-grants-empty')).toHaveText('No group grants');
  await expect(page.getByTestId('group-grant-status')).toHaveAttribute('data-state', 'idle');
  await expect(levelSelect(page)).toHaveValue('read');
  await expect(saveButton(page)).toBeDisabled();

  await groupSelect(page).selectOption({ label: groupName });
  await saveButton(page).click();
  await expect(page.getByTestId('group-grant-status')).toHaveText('Saved');
  await expect(row(page, groupId)).toContainText(groupName);
  await expect(row(page, groupId)).toContainText('read');
  await expect(page.getByTestId('page-group-grants-empty')).toHaveCount(0);
  expect(await groupGrants()).toEqual([{ pageId, groupId, level: 'read' }]);

  await levelSelect(page).selectOption('comment');
  await expect(page.getByTestId('group-grant-status')).toHaveAttribute('data-state', 'idle');
  await saveButton(page).click();
  await expect(row(page, groupId)).toContainText('comment');
  await expect(page.getByTestId('page-group-grant-row')).toHaveCount(1);

  await page.reload();
  await chooseWorkspace(page, workspaceId);
  await page.locator(`#treeitem-${pageId} > .nn-treeitem-row .nn-page-label`).click();
  await openShare(page);
  await expect(row(page, groupId)).toContainText('comment');
  // The grants of users are a list of their own.
  await expect(page.getByTestId('page-grants-empty')).toBeVisible();

  await sharing(page)
    .getByRole('button', { name: `Revoke group grant for ${groupName}`, exact: true })
    .click();
  await expect(row(page, groupId)).toHaveCount(0);
  await expect(page.getByTestId('page-group-grants-empty')).toBeVisible();
  expect(await groupGrants()).toEqual([]);
});

test('a manager cannot lock themselves out through their own group', async ({ page, request }) => {
  const { runId, groupGrants } = await openNewPage(page, request);
  const groupName = `Owners ${runId}`;

  // Alice joins the group in the settings, and the open page can be shared with it right after.
  await openSettings(page);
  await page.getByLabel('New group name', { exact: true }).fill(groupName);
  await page.getByRole('button', { name: 'Create group', exact: true }).click();
  const aliceId = await page.getByTestId('workspace-member-row').getAttribute('data-user-id');
  if (aliceId === null) throw new Error('Missing the ID of Alice');
  await page.getByLabel(`Member to add to ${groupName}`, { exact: true }).selectOption(aliceId);
  await page.getByRole('button', { name: 'Add to group', exact: true }).click();
  await expect(page.getByTestId('group-member')).toHaveCount(1);
  await closeDialog(page);

  await openShare(page);
  await groupSelect(page).selectOption({ label: groupName });
  await levelSelect(page).selectOption('none');
  await saveButton(page).click();
  const status = page.getByTestId('group-grant-status');
  await expect(status).toHaveAttribute('data-state', 'error');
  await expect(status).toHaveText('You cannot give up your own manage access');
  await expect(levelSelect(page)).toHaveValue('none');
  await expect(page.getByTestId('page-group-grants-empty')).toBeVisible();
  expect(await groupGrants()).toEqual([]);

  await levelSelect(page).selectOption('manage');
  await saveButton(page).click();
  await expect(status).toHaveText('Saved');
  await expect(page.getByTestId('page-group-grant-row')).toContainText('manage');
});
