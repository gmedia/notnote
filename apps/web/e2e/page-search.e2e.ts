import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page, Route } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { pgAdminUrl } from './stack-config.ts';
import {
  chooseWorkspace,
  expectOtherWorkspace,
  expectWorkspace,
  openSearch,
  openWorkspaceForm,
  selectedWorkspaceId,
  switchStubUser,
  workspaceOption,
} from './shell-helpers.ts';

const auth = (subject: string) => ({ authorization: `Bearer stub:${subject}` });

async function switchUser(page: Page, subject: string): Promise<void> {
  await switchStubUser(page, subject);
  await expect(page.getByLabel('Stub user subject')).toHaveValue(subject);
}

async function createWorkspace(page: Page, name: string, slug: string): Promise<string> {
  const switcher = page.locator('#workspace-switcher');
  const nameInput = page.getByLabel('New workspace name');
  await openWorkspaceForm(page);
  const prev = (await switcher.count()) === 1 ? await selectedWorkspaceId(page) : '';
  await nameInput.fill(name);
  await page.getByLabel('New workspace slug').fill(slug);
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await expect(switcher).toBeVisible();
  await expectOtherWorkspace(page, prev);
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
  await expect(page.locator('[data-state="mutation-error"]')).toHaveCount(0);
  return selectedWorkspaceId(page);
}

async function selectWorkspace(page: Page, workspaceId: string): Promise<void> {
  const switcher = page.locator('#workspace-switcher');
  await expect(switcher).toBeVisible();
  await chooseWorkspace(page, workspaceId);
  await expectWorkspace(page, workspaceId);
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);
}

async function createPageViaApi(
  request: APIRequestContext,
  workspaceId: string,
  subject: string,
  title: string,
): Promise<string> {
  const res = await request.post(`/v1/workspaces/${encodeURIComponent(workspaceId)}/pages`, {
    headers: auth(subject),
    data: { title, parentId: null },
  });
  expect(res.status()).toBe(201);
  const body: unknown = await res.json();
  if (typeof body !== 'object' || body === null || !('id' in body) || typeof body.id !== 'string') {
    throw new Error('Create page response missing id');
  }
  return body.id;
}

test('workspace page search selects visible pages and hides none-granted titles from member B', async ({
  page,
  request,
}) => {
  const runId = randomBytes(4).toString('hex');
  // UUID subjects make resolveStubUserId return the lowercase UUID itself for both members.
  const userAId = randomUUID().toLowerCase();
  const userBId = randomUUID().toLowerCase();
  const subjectA = userAId;
  const subjectB = userBId;
  expect(userAId).not.toBe(userBId);
  const publicTitle = 'PublicRoadmapPage';
  const secretTitle = 'SecretConfidentialRoadmap';

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchUser(page, subjectA);
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  const workspaceId = await createWorkspace(page, `ws-search-${runId}`, `ws-search-${runId}`);

  const publicPageId = await createPageViaApi(request, workspaceId, subjectA, publicTitle);
  const secretPageId = await createPageViaApi(request, workspaceId, subjectA, secretTitle);

  const pool = new Pool({ connectionString: pgAdminUrl });
  try {
    const sqlU =
      'INSERT INTO users(id, oidc_subject, display_name) VALUES($1,$2,$3),($4,$5,$6) ON CONFLICT DO NOTHING';
    await pool.query(sqlU, [
      userAId,
      'stub:' + userAId,
      'A ' + runId,
      userBId,
      'stub:' + userBId,
      'B ' + runId,
    ]);
    const sqlM =
      'INSERT INTO memberships(workspace_id, user_id) VALUES($1,$2),($1,$3) ON CONFLICT DO NOTHING';
    await pool.query(sqlM, [workspaceId, userAId, userBId]);
    const members = await pool.query('SELECT user_id FROM memberships WHERE workspace_id = $1', [
      workspaceId,
    ]);
    const memberIds = members.rows.map((row: { user_id: string }) => row.user_id.toLowerCase());
    expect(memberIds.sort()).toEqual([userAId, userBId].sort());
  } finally {
    await pool.end();
  }
  expect([pool.totalCount, pool.idleCount]).toEqual([0, 0]);

  const grantRes = await request.put(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/pages/${encodeURIComponent(secretPageId)}/grants/${encodeURIComponent(userBId)}`,
    { headers: auth(subjectA), data: { level: 'none' } },
  );
  expect(grantRes.status()).toBe(200);
  expect(await grantRes.json()).toEqual({
    pageId: secretPageId,
    userId: userBId,
    level: 'none',
  });

  const wsPagesPath = `/v1/workspaces/${encodeURIComponent(workspaceId)}/pages`;
  const bListRes = await request.get(wsPagesPath, { headers: auth(subjectB) });
  expect(bListRes.status()).toBe(200);
  const bListText = await bListRes.text();
  expect(bListText).toContain(publicPageId);
  expect(bListText).toContain(publicTitle);
  expect(bListText).not.toContain(secretPageId);
  expect(bListText).not.toContain(secretTitle);

  const aListRes = await request.get(wsPagesPath, { headers: auth(subjectA) });
  expect(aListRes.status()).toBe(200);
  const aListText = await aListRes.text();
  expect(aListText).toContain(publicPageId);
  expect(aListText).toContain(secretPageId);

  const bApiSearch = await request.get(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/search?q=${encodeURIComponent('SecretConfidential')}`,
    { headers: auth(subjectB) },
  );
  expect(bApiSearch.status()).toBe(200);
  expect(await bApiSearch.json()).toEqual({ pages: [] });

  // Step 1: user A searches case-insensitively, clicks the result, and opens Page content.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchUser(page, subjectA);
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  await selectWorkspace(page, workspaceId);
  await expect(page.locator(`#treeitem-${publicPageId}`)).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(`#treeitem-${secretPageId}`)).toBeVisible();

  const searchSection = page.locator('section[aria-label="Page search"]');
  const input = page.getByTestId('page-search-input');
  const status = page.getByTestId('page-search-status');
  const results = page.getByTestId('page-search-results');
  await expect(page.locator('section[aria-label="Page content"]')).toHaveCount(0);

  await openSearch(page);
  await expect(searchSection).toBeVisible();
  await input.fill('publicroadmap');
  await searchSection.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(results).toContainText('PublicRoadmapPage', { timeout: 15_000 });
  await expect(results).not.toContainText(secretTitle);
  await expect(page.locator('section[aria-label="Page content"]')).toHaveCount(0);

  const resultButton = results.locator(`button[data-page-id="${publicPageId}"]`);
  await expect(resultButton).toHaveCount(1);
  await expect(resultButton).toHaveText(publicTitle);
  await resultButton.click();
  await expect(page.locator('section[aria-label="Page content"]')).toBeVisible({
    timeout: 15_000,
  });

  // Step 2: switch to user B via UI, re-select workspace, and verify zero leakage via Enter search.
  await switchUser(page, subjectB);
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  await selectWorkspace(page, workspaceId);
  await expect(page.locator(`#treeitem-${publicPageId}`)).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(`#treeitem-${secretPageId}`)).toHaveCount(0);
  await expect(page.locator('section[aria-label="Page content"]')).toHaveCount(0);
  await expect(input).toHaveValue('');

  await openSearch(page);
  await input.fill('SecretConfidential');
  await input.press('Enter');
  await expect(status).toHaveAttribute('data-state', 'done', { timeout: 15_000 });
  await expect(results).toContainText('No matching pages');
  await expect(results).not.toContainText(secretTitle);
  await expect(page.locator('[data-testid="page-search-results"] button')).toHaveCount(0);
  await expect(results.locator(`[data-page-id="${secretPageId}"]`)).toHaveCount(0);
  await expect(searchSection.locator('[role="alert"]')).toHaveCount(0);

  const alertTexts = await page.locator('[role="alert"]').allTextContents();
  for (const text of alertTexts) {
    expect(text).not.toContain(secretTitle);
    expect(text).not.toContain(secretPageId);
  }
  const bodyText = (await page.locator('body').textContent()) ?? '';
  expect(bodyText).not.toContain(secretTitle);
  expect(bodyText).not.toContain(secretPageId);

  // Non-vacuous proof that user B's search still finds pages B is allowed to see.
  await input.fill('PublicRoadmap');
  await searchSection.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(status).toHaveAttribute('data-state', 'done', { timeout: 15_000 });
  await expect(results).toContainText(publicTitle);
  await expect(results.locator(`button[data-page-id="${publicPageId}"]`)).toHaveCount(1);
  await expect(results).not.toContainText(secretTitle);

  // Blank query submits without calling the API and resets to idle with cleared results.
  await input.fill('   ');
  await input.press('Enter');
  await expect(status).toHaveAttribute('data-state', 'idle');
  await expect(results).toHaveText('');
});

test('switching workspace clears search synchronously and ignores late prior-workspace responses', async ({
  page,
  request,
}) => {
  const runId = randomBytes(4).toString('hex');
  const subjectA = randomUUID().toLowerCase();
  const titleOne = `AlphaOnlyTitle${runId}`;
  const titleTwo = `BetaOnlyTitle${runId}`;

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchUser(page, subjectA);
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);

  const workspaceOneId = await createWorkspace(page, `ws-a-${runId}`, `ws-a-${runId}`);
  const pageOneId = await createPageViaApi(request, workspaceOneId, subjectA, titleOne);
  const workspaceTwoId = await createWorkspace(page, `ws-b-${runId}`, `ws-b-${runId}`);
  await createPageViaApi(request, workspaceTwoId, subjectA, titleTwo);

  const switcher = page.locator('#workspace-switcher');
  await expect(workspaceOption(page, workspaceOneId)).toHaveCount(1);
  await expect(workspaceOption(page, workspaceTwoId)).toHaveCount(1);
  await selectWorkspace(page, workspaceOneId);
  await expect(page.locator(`#treeitem-${pageOneId}`)).toBeVisible({ timeout: 15_000 });

  const searchSection = page.locator('section[aria-label="Page search"]');
  const input = page.getByTestId('page-search-input');
  const status = page.getByTestId('page-search-status');
  const results = page.getByTestId('page-search-results');

  await openSearch(page);
  await input.fill('AlphaOnly');
  await searchSection.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(status).toHaveAttribute('data-state', 'done', { timeout: 15_000 });
  await expect(results).toContainText(titleOne);
  await expect(input).toHaveValue('AlphaOnly');

  // Observe every DOM mutation before paint to catch even a transient prior-workspace commit.
  await page.evaluate(
    ({ wsTwo, forbiddenTitle }) => {
      const leaks: string[] = [];
      const audit = (): void => {
        const currentSwitcher = document.querySelector('#workspace-switcher');
        const currentResults = document.querySelector('[data-testid="page-search-results"]');
        const currentInput = document.querySelector<HTMLInputElement>(
          '[data-testid="page-search-input"]',
        );
        if (currentSwitcher?.getAttribute('data-workspace-id') !== wsTwo) return;
        if (
          currentResults !== null &&
          currentResults.textContent !== null &&
          currentResults.textContent.includes(forbiddenTitle)
        ) {
          leaks.push(`results: ${currentResults.textContent}`);
        }
        if (currentInput !== null && currentInput.value !== '') {
          leaks.push(`draft: ${currentInput.value}`);
        }
      };
      const observer = new MutationObserver(audit);
      observer.observe(document.body, {
        attributes: true,
        childList: true,
        characterData: true,
        subtree: true,
      });
      Reflect.set(globalThis, 'searchSwitchLeakAudit', {
        leaks,
        stop: () => observer.disconnect(),
      });
      audit();
    },
    { wsTwo: workspaceTwoId, forbiddenTitle: titleOne },
  );

  await chooseWorkspace(page, workspaceTwoId);
  await expectWorkspace(page, workspaceTwoId);
  await expect(input).toHaveValue('');
  await expect(results).toHaveText('');
  await expect(status).toHaveAttribute('data-state', 'idle');
  await expect(searchSection).not.toContainText(titleOne);

  const leaks = await page.evaluate(() => {
    const audit: unknown = Reflect.get(globalThis, 'searchSwitchLeakAudit');
    if (typeof audit !== 'object' || audit === null || !('leaks' in audit) || !('stop' in audit)) {
      return ['audit-missing'];
    }
    const { leaks: recorded, stop } = audit;
    if (typeof stop === 'function') stop();
    return Array.isArray(recorded)
      ? recorded.filter((item): item is string => typeof item === 'string')
      : ['bad-leaks'];
  });
  expect(leaks).toEqual([]);

  // Start a search in workspace A whose HTTP response is held until after switching to workspace B.
  await selectWorkspace(page, workspaceOneId);
  await expect(page.locator(`#treeitem-${pageOneId}`)).toBeVisible({ timeout: 15_000 });
  await expect(input).toHaveValue('');

  const searchPath = `/v1/workspaces/${workspaceOneId}/search`;
  let releaseRoute: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseRoute = resolve;
  });
  let markArrived: () => void = () => {};
  const arrived = new Promise<void>((resolve) => {
    markArrived = resolve;
  });
  const routeHandler = async (route: Route): Promise<void> => {
    markArrived();
    await gate;
    await route.continue();
  };
  await page.route((url) => url.pathname === searchPath, routeHandler);

  try {
    await openSearch(page);
    await input.fill('AlphaOnly');
    await searchSection.getByRole('button', { name: 'Search', exact: true }).click();
    await arrived;
    await expect(status).toHaveAttribute('data-state', 'loading');

    await chooseWorkspace(page, workspaceTwoId);
    await expectWorkspace(page, workspaceTwoId);
    await expect(input).toHaveValue('');
    await expect(results).toHaveText('');
    await expect(status).toHaveAttribute('data-state', 'idle');

    const lateResponsePromise = page.waitForResponse(
      (res) => res.request().method() === 'GET' && new URL(res.url()).pathname === searchPath,
      { timeout: 15_000 },
    );
    releaseRoute();
    const lateResponse = await lateResponsePromise;
    expect(lateResponse.status()).toBe(200);
    const lateBody: unknown = await lateResponse.json();
    expect(JSON.stringify(lateBody)).toContain(titleOne);

    await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
    await expect(status).toHaveAttribute('data-state', 'idle');
    await expect(results).toHaveText('');
    await expect(input).toHaveValue('');
    await expect(searchSection).not.toContainText(titleOne);

    await openSearch(page);
    await input.fill('BetaOnly');
    await input.press('Enter');
    await expect(status).toHaveAttribute('data-state', 'done', { timeout: 15_000 });
    await expect(results).toContainText(titleTwo);
    await expect(results).not.toContainText(titleOne);
  } finally {
    releaseRoute();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});
