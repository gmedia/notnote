import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { pgAdminUrl } from './stack-config.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const auth = (subject: string) => ({ authorization: `Bearer stub:${subject}` });
const visible = (loc: Locator) => expect(loc).toBeVisible();
const countIs = (loc: Locator, n: number) => expect(loc).toHaveCount(n);
const dataState = (loc: Locator, state: string) => expect(loc).toHaveAttribute('data-state', state);

interface GrantDtoShape {
  readonly pageId: string;
  readonly userId: string;
  readonly level: string;
}

async function switchUser(page: Page, subject: string) {
  await page.getByLabel('Stub user subject').fill(subject);
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await expect(page.getByLabel('Stub user subject')).toHaveValue(subject);
  await countIs(page.locator('[data-state="workspaces-loading"]'), 0);
  await countIs(page.locator('[data-state="workspaces-error"]'), 0);
  await visible(page.locator('[data-state="workspaces-empty"], #workspace-switcher').first());
  await countIs(page.locator('[data-state="pages-loading"]'), 0);
}

async function switchToAlice(page: Page) {
  await page.goto('/');
  await visible(page.getByRole('heading', { name: 'NotNote', exact: true }));
  await switchUser(page, 'alice');
  await countIs(page.locator('[data-state="workspaces-loading"]'), 0);
  await visible(page.locator('[data-state="workspaces-empty"], #workspace-switcher').first());
}

async function createWorkspace(page: Page, name: string, slug: string) {
  const switcher = page.locator('#workspace-switcher');
  const nameInput = page.getByLabel('New workspace name');
  await visible(nameInput);
  const prev = (await switcher.count()) === 1 ? await switcher.inputValue() : '';
  await nameInput.fill(name);
  await page.getByLabel('New workspace slug').fill(slug);
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await visible(switcher);
  await expect(switcher).not.toHaveValue(prev);
  await visible(page.locator('[data-state="pages-empty"], [role="tree"]').first());
  await countIs(page.locator('[data-state="mutation-error"]'), 0);
  return switcher.inputValue();
}

async function createPageWithParent(page: Page, title: string, parentId: string | null) {
  const parentSelect = page.locator('#create-page-parent');
  const titleInput = page.getByLabel('New page title');
  await visible(parentSelect);
  await parentSelect.selectOption(parentId ?? '');
  await titleInput.fill(title);
  await page.getByRole('button', { name: 'Create page', exact: true }).click();
  const item = page.locator('[role="treeitem"][aria-selected="true"]');
  await countIs(item, 1);
  await expect(item.locator('.nn-page-label')).toHaveText(title);
  await expect(titleInput).toHaveValue('');
  await countIs(page.locator('[data-state="mutation-error"]'), 0);
  const id = await item.getAttribute('data-page-id');
  if (!id) throw new Error('Created page missing data-page-id');
  return id;
}

function labelOf(page: Page, id: string): Locator {
  return page.locator(`#treeitem-${id} > .nn-treeitem-row .nn-page-label`);
}

function rowFor(page: Page, userId: string): Locator {
  return page.locator('[data-testid="page-grant-row"][data-user-id="' + userId + '"]');
}

async function openPageGrantsPanel(
  page: Page,
  workspaceId: string,
  pageId: string,
  expectedListState = 'ready',
): Promise<Locator> {
  const switcher = page.locator('#workspace-switcher');
  await visible(switcher);
  await switcher.selectOption(workspaceId);
  await expect(switcher).toHaveValue(workspaceId);
  await countIs(page.locator('[data-state="pages-loading"]'), 0);
  const label = labelOf(page, pageId);
  await visible(label);
  await label.click();
  await countIs(page.locator(`#treeitem-${pageId}[aria-selected="true"]`), 1);
  const sharing = page.locator('section[aria-label="Page sharing"]');
  await countIs(sharing, 1);
  await visible(sharing);
  await dataState(page.getByTestId('page-grants-status'), expectedListState);
  return sharing;
}

async function grantViaForm(page: Page, sharing: Locator, targetUserId: string, level: string) {
  const grantUserInput = sharing.getByLabel('Grant user ID', { exact: true });
  const grantLevelSelect = sharing.getByLabel('Grant level', { exact: true });
  await grantUserInput.fill(targetUserId);
  await grantLevelSelect.selectOption(level);
  await expect(grantLevelSelect).toHaveValue(level);
  const putDone = page.waitForResponse(
    (r) => r.url().includes(`/grants/${targetUserId}`) && r.request().method() === 'PUT',
  );
  await sharing.getByRole('button', { name: 'Save grant', exact: true }).click();
  const putRes = await putDone;
  expect(putRes.status()).toBe(200);
  await dataState(page.getByTestId('grant-status'), 'saved');
  await expect(page.getByTestId('grant-status')).toHaveText('Saved');
}

async function fetchGrantsApi(
  request: APIRequestContext,
  wsId: string,
  pageId: string,
): Promise<readonly GrantDtoShape[]> {
  const res = await request.get(
    `/v1/workspaces/${encodeURIComponent(wsId)}/pages/${encodeURIComponent(pageId)}/grants`,
    { headers: auth('alice') },
  );
  expect(res.status()).toBe(200);
  const body: unknown = await res.json();
  if (!isRecord(body) || !Array.isArray(body['grants'])) {
    throw new Error('Expected grants array from API');
  }
  const out: GrantDtoShape[] = [];
  for (const item of body['grants']) {
    if (!isRecord(item)) throw new Error('Invalid grant entry from API');
    out.push({
      pageId: String(item['pageId']),
      userId: String(item['userId']),
      level: String(item['level']),
    });
  }
  return out;
}

test('page grant list shows, persists, revokes, isolates scope, and hides rows on forbidden', async ({
  page,
  request,
}) => {
  const runId = randomBytes(4).toString('hex');
  const userBId = randomUUID().toLowerCase();
  const userCId = randomUUID().toLowerCase();
  expect(userBId).not.toBe(userCId);
  // UUID oidc_subject values resolve via resolveStubUserId to these exact lowercase user IDs.
  const subjectB = userBId;
  const subjectC = userCId;
  const page1Title = `Grants page one ${runId}`;
  const page2Title = `Grants page two ${runId}`;

  await switchToAlice(page);
  const workspaceId = await createWorkspace(page, `ws-grants-${runId}`, `ws-grants-${runId}`);
  const switcher = page.locator('#workspace-switcher');
  await switcher.selectOption(workspaceId);
  await expect(switcher).toHaveValue(workspaceId);
  await visible(page.locator('[data-state="pages-empty"]'));
  await countIs(page.locator('[data-state="pages-loading"]'), 0);

  const pool = new Pool({ connectionString: pgAdminUrl });
  try {
    const sqlU = 'INSERT INTO users(id, oidc_subject, display_name) VALUES($1,$2,$3),($4,$5,$6)';
    await pool.query(sqlU, [userBId, subjectB, 'B ' + runId, userCId, subjectC, 'C ' + runId]);
    const sqlM = 'INSERT INTO memberships(workspace_id,user_id) VALUES($1,$2),($3,$4)';
    await pool.query(sqlM, [workspaceId, userBId, workspaceId, userCId]);
    const mem = await pool.query(
      'SELECT user_id, workspace_id FROM memberships WHERE user_id IN ($1,$2) ORDER BY user_id ASC',
      [userBId, userCId],
    );
    expect(mem.rows).toHaveLength(2);
    expect(mem.rows).toContainEqual({ user_id: userBId, workspace_id: workspaceId });
    expect(mem.rows).toContainEqual({ user_id: userCId, workspace_id: workspaceId });
  } finally {
    await pool.end();
  }
  expect([pool.totalCount, pool.idleCount]).toEqual([0, 0]);

  const page1Id = await createPageWithParent(page, page1Title, null);
  const page2Id = await createPageWithParent(page, page2Title, null);
  expect(page1Id).not.toBe(page2Id);

  const sharing1 = await openPageGrantsPanel(page, workspaceId, page1Id);
  const grantStatusLine = page.getByTestId('page-grants-status');
  await dataState(grantStatusLine, 'ready');
  await visible(page.getByTestId('page-grants-empty'));
  await expect(page.getByTestId('page-grants-empty')).toHaveText('No explicit grants');
  await countIs(page.getByTestId('page-grant-row'), 0);
  await countIs(page.getByTestId('grant-list-error'), 0);
  await countIs(page.getByTestId('page-grants-list'), 1);
  await expect(sharing1.getByLabel('Grant user ID', { exact: true })).toHaveValue('');
  await expect(sharing1.getByLabel('Grant level', { exact: true })).toHaveValue('read');
  await dataState(page.getByTestId('grant-status'), 'idle');

  await grantViaForm(page, sharing1, userBId, 'read');
  const rowBInitial = rowFor(page, userBId);
  await visible(rowBInitial);
  await expect(rowBInitial.locator('[data-testid="page-grant-level"]')).toHaveText('read');
  await expect(rowBInitial.getByTestId('revoke-grant-button')).toBeEnabled();
  await dataState(grantStatusLine, 'ready');
  await countIs(page.getByTestId('page-grants-empty'), 0);

  await grantViaForm(page, sharing1, userCId, 'edit');
  await countIs(page.getByTestId('page-grant-row'), 2);
  await dataState(grantStatusLine, 'ready');
  const sortedPair = [userBId, userCId].sort();
  expect(
    await page
      .getByTestId('page-grant-row')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-user-id'))),
  ).toEqual(sortedPair);

  const page2Put = await request.put(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/pages/${encodeURIComponent(page2Id)}/grants/${encodeURIComponent(userBId)}`,
    { headers: auth('alice'), data: { level: 'comment' } },
  );
  expect(page2Put.ok()).toBe(true);

  await page.reload();
  await visible(page.getByRole('heading', { name: 'NotNote', exact: true }));
  await expect(page.getByLabel('Stub user subject')).toHaveValue('alice');
  await openPageGrantsPanel(page, workspaceId, page1Id);
  await visible(rowFor(page, userBId));
  await countIs(page.getByTestId('page-grant-row'), 2);

  const rowB = rowFor(page, userBId);
  const revokeButtonB = rowB.getByRole('button', { name: 'Revoke' });
  const deleteDone = page.waitForResponse(
    (r) => r.url().includes(`/grants/${userBId}`) && r.request().method() === 'DELETE',
  );
  await revokeButtonB.click();
  const delRes = await deleteDone;
  expect(delRes.status()).toBe(204);
  await expect(rowB).toHaveCount(0);
  await dataState(grantStatusLine, 'ready');
  await visible(rowFor(page, userCId));
  await countIs(page.getByTestId('page-grant-row'), 1);
  await countIs(page.getByTestId('grant-list-error'), 0);

  await page.reload();
  await visible(page.getByRole('heading', { name: 'NotNote', exact: true }));
  await openPageGrantsPanel(page, workspaceId, page1Id);
  await expect(rowFor(page, userBId)).toHaveCount(0);
  await visible(rowFor(page, userCId));
  await expect(rowFor(page, userCId).locator('[data-testid="page-grant-level"]')).toHaveText(
    'edit',
  );
  await countIs(page.getByTestId('page-grant-row'), 1);

  await labelOf(page, page2Id).click();
  await countIs(page.locator(`#treeitem-${page2Id}[aria-selected="true"]`), 1);
  await dataState(grantStatusLine, 'ready');
  const page2ApiGrants = await fetchGrantsApi(request, workspaceId, page2Id);
  await countIs(page.getByTestId('page-grant-row'), page2ApiGrants.length);
  expect(page2ApiGrants.length).toBe(1);
  await visible(rowFor(page, userBId));
  await expect(rowFor(page, userBId).locator('[data-testid="page-grant-level"]')).toHaveText(
    'comment',
  );
  await expect(rowFor(page, userCId)).toHaveCount(0);

  await switchUser(page, subjectC);
  await expect(switcher.locator('option[value="' + workspaceId + '"]')).toHaveCount(1);
  await openPageGrantsPanel(page, workspaceId, page1Id, 'error');
  const errorAlert = page.getByTestId('grant-list-error');
  await visible(errorAlert);
  await expect(errorAlert).toHaveAttribute('role', 'alert');
  await expect(errorAlert).not.toHaveText('');
  await expect(page.getByTestId('page-grant-row')).toHaveCount(0);
  await expect(page.getByTestId('page-grants-empty')).toHaveCount(0);

  await switchUser(page, 'alice');
  await openPageGrantsPanel(page, workspaceId, page1Id);
  await dataState(grantStatusLine, 'ready');
  await countIs(page.getByTestId('grant-list-error'), 0);
  await visible(rowFor(page, userCId));
  await countIs(page.getByTestId('page-grant-row'), 1);
  await expect(rowFor(page, userBId)).toHaveCount(0);

  await countIs(page.locator('[data-testid="db-error"]'), 0);
  await countIs(page.locator('[data-state="mutation-error"]'), 0);
});
