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

async function switchUser(page: Page, subject: string) {
  await page.getByLabel('Stub user subject').fill(subject);
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await expect(page.getByLabel('Stub user subject')).toHaveValue(subject);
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

async function getOkText(req: APIRequestContext, path: string, subj: string) {
  const res = await req.get(path, { headers: auth(subj) });
  expect(res.ok()).toBe(true);
  return res.text();
}

async function fetchPageList(req: APIRequestContext, wsId: string, subj: string) {
  const text = await getOkText(req, `/v1/workspaces/${encodeURIComponent(wsId)}/pages`, subj);
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error('Expected page list array');
  return parsed.filter(isRecord);
}

async function readUpdates(req: APIRequestContext, wsId: string, pageId: string, subj: string) {
  const path = `/v1/workspaces/${encodeURIComponent(wsId)}/pages/${encodeURIComponent(pageId)}/updates`;
  const parsed: unknown = JSON.parse(await getOkText(req, path, subj));
  const raw: unknown = isRecord(parsed) ? parsed['updates'] : null;
  if (!Array.isArray(raw)) throw new Error('Missing updates array');
  const b64 = raw.filter(isRecord).map((r) => String(r['update']));
  return { count: raw.length, b64 };
}

test('page grant none isolates subtree and blocks non-member access', async ({ page, request }) => {
  const runId = randomBytes(4).toString('hex');
  // resolveStubUserId maps a canonical UUID bearer subject to its lowercased UUID, so B token subject is userBId.
  const userBId = randomUUID().toLowerCase();
  const userCId = randomUUID().toLowerCase();
  expect(userBId).not.toBe(userCId);
  const openTitle = `Open note ${runId}`;
  const secretParentTitle = `Secret parent ${runId}`;
  const secretChildTitle = `Secret child ${runId}`;

  await switchToAlice(page);
  const workspaceAId = await createWorkspace(page, `ws-share-${runId}`, `ws-share-${runId}`);
  const switcher = page.locator('#workspace-switcher');
  await switcher.selectOption(workspaceAId);
  await expect(switcher).toHaveValue(workspaceAId);
  await visible(page.locator('[data-state="pages-empty"]'));
  await countIs(page.locator('[data-state="pages-loading"]'), 0);

  // Seed after UI creates workspace A because memberships has a workspace FK; close pool immediately.
  const pool = new Pool({ connectionString: pgAdminUrl });
  try {
    const sqlU = 'INSERT INTO users(id, oidc_subject, display_name) VALUES($1,$2,$3),($4,$5,$6)';
    const vals = [
      userBId,
      'b-seed-' + runId,
      'B ' + runId,
      userCId,
      'c-seed-' + runId,
      'C ' + runId,
    ];
    await pool.query(sqlU, vals);
    const sqlM = 'INSERT INTO memberships(workspace_id,user_id) VALUES($1,$2)';
    await pool.query(sqlM, [workspaceAId, userBId]);
    const selSql = 'SELECT user_id, workspace_id FROM memberships WHERE user_id IN ($1,$2)';
    const mem = await pool.query(selSql, [userBId, userCId]);
    expect(mem.rows).toEqual([{ user_id: userBId, workspace_id: workspaceAId }]);
  } finally {
    await pool.end();
  }
  expect([pool.totalCount, pool.idleCount]).toEqual([0, 0]);

  const openId = await createPageWithParent(page, openTitle, null);
  const secretParentId = await createPageWithParent(page, secretParentTitle, null);
  const secretChildId = await createPageWithParent(page, secretChildTitle, secretParentId);
  const allIds = [openId, secretParentId, secretChildId];
  const labelOf = (id: string) => page.locator(`#treeitem-${id} > .nn-treeitem-row .nn-page-label`);
  expect(new Set(allIds).size).toBe(3);
  for (const id of allIds) await visible(labelOf(id));
  await expect(labelOf(secretParentId)).toHaveText(secretParentTitle);

  await labelOf(secretParentId).click();
  await countIs(page.locator(`#treeitem-${secretParentId}[aria-selected="true"]`), 1);
  const sharing = page.locator('section[aria-label="Page sharing"]');
  await countIs(sharing, 1);
  await visible(sharing);

  const contentStatus = page.getByTestId('content-status');
  await dataState(contentStatus, 'ready');
  await page.locator('[data-testid="content-editor"] .ProseMirror').click();
  await page.keyboard.type(`Secret body ${runId}`);
  await page.getByRole('button', { name: 'Save content', exact: true }).click();
  await dataState(contentStatus, 'saved');
  const seed = await readUpdates(request, workspaceAId, secretParentId, 'alice');
  expect(seed.b64.length).toBeGreaterThan(0);
  expect(seed.count).toBe(seed.b64.length);
  const savedCount = seed.b64.length;
  const sampleUpdate = seed.b64[0];
  if (sampleUpdate === undefined) throw new Error('Expected seed update');

  const grantUserInput = sharing.getByLabel('Grant user ID', { exact: true });
  const grantLevelSelect = sharing.getByLabel('Grant level', { exact: true });
  const grantStatus = page.getByTestId('grant-status');
  await dataState(grantStatus, 'idle');
  await expect(grantUserInput).toHaveValue('');
  await expect(grantLevelSelect).toHaveValue('read');
  await countIs(grantLevelSelect.locator('option'), 5);
  await countIs(sharing.locator('form[aria-label="Set page grant"]'), 1);

  await grantUserInput.fill(userBId);
  await grantLevelSelect.selectOption('none');
  await expect(grantLevelSelect).toHaveValue('none');
  const putDone = page.waitForResponse((r) => r.url().includes(`/grants/${userBId}`));
  await sharing.getByRole('button', { name: 'Save grant', exact: true }).click();
  const putRes = await putDone;
  expect(putRes.request().method()).toBe('PUT');
  expect(putRes.status()).toBe(200);
  const expectedPath = `/v1/workspaces/${workspaceAId}/pages/${secretParentId}/grants/${userBId}`;
  expect(putRes.url()).toContain(expectedPath);
  const expectedDto = { pageId: secretParentId, userId: userBId, level: 'none' };
  const putBody: unknown = await putRes.json();
  expect(putBody).toEqual(expectedDto);
  await dataState(grantStatus, 'saved');
  await expect(grantStatus).toHaveText('Saved');
  await countIs(grantStatus, 1);
  await countIs(sharing.locator('[role="status"][data-testid="grant-status"]'), 1);

  await grantLevelSelect.selectOption('read');
  await dataState(grantStatus, 'idle');
  const aList1 = await fetchPageList(request, workspaceAId, 'alice');
  for (const id of allIds) expect(aList1.some((r) => r['id'] === id)).toBe(true);
  await countIs(page.locator('[data-state="mutation-error"]'), 0);

  await switchUser(page, userBId);
  await expect(switcher).toHaveValue(workspaceAId);
  for (const s of ['workspaces-loading', 'pages-loading'])
    await countIs(page.locator(`[data-state="${s}"]`), 0);
  for (const s of ['workspaces', 'pages', 'mutation'])
    await countIs(page.locator(`[data-state="${s}-error"]`), 0);
  await countIs(page.locator('[data-testid="db-error"]'), 0);
  const tree = page.locator('[role="tree"]');
  await countIs(tree, 1);
  await visible(tree);
  await countIs(tree.getByText(openTitle, { exact: true }), 1);
  await visible(tree.getByText(openTitle, { exact: true }));
  await expect(
    page.locator('[role="tree"]').getByText('Secret parent ' + runId, { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.locator('[role="tree"]').getByText('Secret child ' + runId, { exact: true }),
  ).toHaveCount(0);
  await countIs(page.locator(`#treeitem-${secretParentId}`), 0);
  await countIs(page.locator(`#treeitem-${secretChildId}`), 0);
  await labelOf(openId).click();
  await dataState(page.getByTestId('content-status'), 'ready');
  await visible(page.locator('[data-testid="content-editor"] .ProseMirror'));

  const wsPagesUrl = `/v1/workspaces/${encodeURIComponent(workspaceAId)}/pages`;
  const updUrl = `${wsPagesUrl}/${secretParentId}/updates`;
  const bHdr = auth(userBId);
  const resBList = await request.get(wsPagesUrl, { headers: bHdr });
  expect(resBList.status()).toBe(200);
  expect(resBList.ok()).toBe(true);
  const bListText = await resBList.text();
  const secretNeedles = [secretParentId, secretChildId, secretParentTitle, secretChildTitle];
  for (const n of secretNeedles) expect(bListText).not.toContain(n);
  const bParsed: unknown = JSON.parse(bListText);
  expect(Array.isArray(bParsed)).toBe(true);
  const bItems = (Array.isArray(bParsed) ? bParsed : []).filter(isRecord);
  expect(bItems.some((p) => p['id'] === openId)).toBe(true);
  expect(bItems.some((p) => p['id'] === secretParentId || p['id'] === secretChildId)).toBe(false);

  const updUrls = [updUrl, `${wsPagesUrl}/${secretChildId}/updates`];
  for (const url of updUrls) {
    const res = await request.get(url, { headers: bHdr });
    const text = await res.text();
    expect(res.ok()).toBe(false);
    expect([403, 404]).toContain(res.status());
    for (const b64 of seed.b64) expect(text).not.toContain(b64);
  }
  const bOpenUpd = await request.get(`${wsPagesUrl}/${openId}/updates`, { headers: bHdr });
  expect(bOpenUpd.status()).toBe(200);
  expect(bOpenUpd.ok()).toBe(true);

  const postOpts = { headers: bHdr, data: { update: sampleUpdate } };
  const bPost = await request.post(updUrl, postOpts);
  expect(bPost.ok()).toBe(false);
  expect([403, 404]).toContain(bPost.status());

  const patchOpts = { headers: bHdr, data: { title: 'Hacked title' } };
  const bPatch = await request.patch(`/v1/pages/${secretParentId}`, patchOpts);
  expect(bPatch.ok()).toBe(false);
  expect([403, 404]).toContain(bPatch.status());
  const bPatchText = await bPatch.text();
  expect(bPatchText.length).toBeGreaterThan(0);
  const bPatchBody: unknown = JSON.parse(bPatchText);
  expect(isRecord(bPatchBody) && 'error' in bPatchBody).toBe(true);

  const aList2 = await fetchPageList(request, workspaceAId, 'alice');
  const kept = aList2.some((p) => p['id'] === secretParentId && p['title'] === secretParentTitle);
  expect(kept).toBe(true);
  expect(aList2.some((p) => p['id'] === openId)).toBe(true);
  const afterUpdates = await readUpdates(request, workspaceAId, secretParentId, 'alice');
  expect(afterUpdates.count).toBe(savedCount);

  const resC = await request.get(wsPagesUrl, { headers: auth(userCId) });
  const cText = await resC.text();
  expect(resC.ok()).toBe(false);
  expect([403, 404]).toContain(resC.status());
  expect(resC.status()).toBe(404);
  expect(cText).toContain('workspace_not_found');
  for (const n of [openId, ...secretNeedles]) expect(cText).not.toContain(n);
  const resCUpd = await request.get(updUrl, { headers: auth(userCId) });
  const cUpdText = await resCUpd.text();
  expect(resCUpd.ok()).toBe(false);
  expect([403, 404]).toContain(resCUpd.status());
  for (const b64 of seed.b64) expect(cUpdText).not.toContain(b64);

  expect([pool.totalCount, pool.idleCount]).toEqual([0, 0]);
  await countIs(page.locator('[data-testid="db-error"]'), 0);
  for (const s of ['pages', 'workspaces', 'mutation'])
    await countIs(page.locator(`[data-state="${s}-error"]`), 0);
  await visible(labelOf(openId));
});
