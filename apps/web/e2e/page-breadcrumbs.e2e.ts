import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page, Route } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import {
  chooseWorkspace,
  expectWorkspace,
  moveOpenPage,
  selectedWorkspaceId,
  switchStubUser,
} from './shell-helpers.ts';

const auth = (subject: string) => ({ authorization: `Bearer stub:${subject}` });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readId(value: unknown, label: string): string {
  if (!isRecord(value) || typeof value['id'] !== 'string' || value['id'] === '') {
    throw new Error(`${label} response missing id`);
  }
  return value['id'];
}

async function createWorkspace(
  request: APIRequestContext,
  subject: string,
  slug: string,
): Promise<string> {
  const res = await request.post('/v1/workspaces', {
    headers: auth(subject),
    data: { name: slug, slug },
  });
  expect(res.status()).toBe(201);
  return readId(await res.json(), 'Create workspace');
}

async function createPage(
  request: APIRequestContext,
  workspaceId: string,
  subject: string,
  title: string,
  parentId: string | null,
): Promise<string> {
  const res = await request.post(`/v1/workspaces/${encodeURIComponent(workspaceId)}/pages`, {
    headers: auth(subject),
    data: { title, parentId },
  });
  expect(res.status()).toBe(201);
  return readId(await res.json(), 'Create page');
}

async function switchUser(page: Page, subject: string): Promise<void> {
  await switchStubUser(page, subject);
  await expect(page.getByLabel('Stub user subject')).toHaveValue(subject);
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
}

async function selectWorkspace(page: Page, workspaceId: string): Promise<void> {
  const switcher = page.locator('#workspace-switcher');
  await expect(switcher).toBeVisible();
  if ((await selectedWorkspaceId(page)) !== workspaceId) {
    await chooseWorkspace(page, workspaceId);
  }
  await expectWorkspace(page, workspaceId);
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);
}

async function expandTreeItem(page: Page, pageId: string): Promise<void> {
  const item = page.locator(`#treeitem-${pageId}`);
  await expect(item).toBeVisible({ timeout: 15_000 });
  await item.getByRole('button', { name: 'Expand node', exact: true }).click();
  await expect(item).toHaveAttribute('aria-expanded', 'true');
}

interface TrailFixture {
  readonly workspaceId: string;
  readonly rootId: string;
  readonly childId: string;
  readonly grandId: string;
}

async function seedTrail(
  request: APIRequestContext,
  runId: string,
): Promise<{ readonly subject: string; readonly fixture: TrailFixture }> {
  const subject = `trail-${runId}`;
  const workspaceId = await createWorkspace(request, subject, `ws-trail-${runId}`);
  const rootId = await createPage(request, workspaceId, subject, 'RootB Trail', null);
  const childId = await createPage(request, workspaceId, subject, 'ChildB Trail', rootId);
  const grandId = await createPage(request, workspaceId, subject, 'GrandB Trail', childId);
  return { subject, fixture: { workspaceId, rootId, childId, grandId } };
}

async function openGrandPage(page: Page, subject: string, fixture: TrailFixture): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchUser(page, subject);
  await selectWorkspace(page, fixture.workspaceId);
  await expandTreeItem(page, fixture.rootId);
  await expandTreeItem(page, fixture.childId);
  const grandItem = page.locator(`#treeitem-${fixture.grandId}`);
  await expect(grandItem).toBeVisible();
  await grandItem.click();
}

test('page breadcrumbs show the ancestor trail, navigate on ancestor click, and survive reload', async ({
  page,
  request,
}) => {
  const runId = randomBytes(4).toString('hex');
  const { subject, fixture } = await seedTrail(request, runId);

  await openGrandPage(page, subject, fixture);
  const breadcrumbs = page.getByTestId('page-breadcrumbs');
  await expect(breadcrumbs).toHaveAttribute('data-state', 'ready');
  const ancestorButtons = breadcrumbs.getByTestId('breadcrumb-ancestor');
  await expect(ancestorButtons).toHaveCount(2);
  expect(await ancestorButtons.allTextContents()).toEqual(['RootB Trail', 'ChildB Trail']);
  expect(
    await ancestorButtons.evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-page-id')),
    ),
  ).toEqual([fixture.rootId, fixture.childId]);
  await expect(breadcrumbs.getByTestId('breadcrumb-current')).toHaveText('GrandB Trail');
  const rootBox = await ancestorButtons.first().boundingBox();
  const currentBox = await breadcrumbs.getByTestId('breadcrumb-current').boundingBox();
  if (rootBox === null || currentBox === null) throw new Error('Breadcrumb trail is not visible');
  expect(currentBox.x).toBeGreaterThan(rootBox.x + rootBox.width);
  expect(currentBox.y).toBeLessThan(rootBox.y + rootBox.height);

  await breadcrumbs.getByRole('button', { name: 'ChildB Trail', exact: true }).click();
  await expect(breadcrumbs.getByTestId('breadcrumb-current')).toHaveText('ChildB Trail');
  await expect(ancestorButtons).toHaveCount(1);
  expect(await ancestorButtons.allTextContents()).toEqual(['RootB Trail']);
  await expect(page.locator(`#treeitem-${fixture.childId}`)).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.locator(`#treeitem-${fixture.grandId}`)).toHaveAttribute(
    'aria-selected',
    'false',
  );
  await expect(page.locator('[data-testid="content-status"]')).toHaveAttribute(
    'data-state',
    'ready',
  );

  await breadcrumbs.getByRole('button', { name: 'RootB Trail', exact: true }).click();
  await expect(breadcrumbs.getByTestId('breadcrumb-current')).toHaveText('RootB Trail');
  await expect(ancestorButtons).toHaveCount(0);
  await expect(page.locator(`#treeitem-${fixture.rootId}`)).toHaveAttribute(
    'aria-selected',
    'true',
  );

  await page.reload();
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchUser(page, subject);
  await selectWorkspace(page, fixture.workspaceId);
  await expandTreeItem(page, fixture.rootId);
  await expandTreeItem(page, fixture.childId);
  await page.locator(`#treeitem-${fixture.grandId}`).click();
  await expect(breadcrumbs).toHaveAttribute('data-state', 'ready');
  await expect(ancestorButtons).toHaveCount(2);
  expect(await ancestorButtons.allTextContents()).toEqual(['RootB Trail', 'ChildB Trail']);
  await expect(breadcrumbs.getByTestId('breadcrumb-current')).toHaveText('GrandB Trail');
});

test('page breadcrumbs show loading with no stale ancestors and an alert on error', async ({
  page,
  request,
}) => {
  const runId = randomBytes(4).toString('hex');
  const { subject, fixture } = await seedTrail(request, runId);

  await openGrandPage(page, subject, fixture);
  const breadcrumbs = page.getByTestId('page-breadcrumbs');
  await expect(breadcrumbs).toHaveAttribute('data-state', 'ready');
  await expect(breadcrumbs.getByTestId('breadcrumb-ancestor')).toHaveCount(2);

  const childBreadcrumbsPath = `/v1/workspaces/${fixture.workspaceId}/pages/${fixture.childId}/breadcrumbs`;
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
    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'page_not_found', message: 'Page not found' } }),
    });
  };
  await page.route((url) => url.pathname === childBreadcrumbsPath, routeHandler);

  try {
    // The row itself: the middle of an open branch is one of its subpages.
    await page.locator(`#treeitem-${fixture.childId} > .nn-treeitem-row .nn-page-label`).click();
    await arrived;
    await expect(breadcrumbs).toHaveAttribute('data-state', 'loading');
    await expect(page.getByTestId('breadcrumbs-loading')).toBeVisible();
    await expect(breadcrumbs.getByTestId('breadcrumb-ancestor')).toHaveCount(0);

    releaseRoute();
    await expect(breadcrumbs).toHaveAttribute('data-state', 'error');
    const alert = breadcrumbs.getByTestId('breadcrumbs-error');
    await expect(alert).toHaveAttribute('role', 'alert');
    await expect(alert).toHaveText('Page not found');
    await expect(breadcrumbs.getByTestId('breadcrumb-ancestor')).toHaveCount(0);
  } finally {
    releaseRoute();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('page breadcrumbs refresh when the open page is moved', async ({ page, request }) => {
  const runId = randomBytes(4).toString('hex');
  const { subject, fixture } = await seedTrail(request, runId);

  await openGrandPage(page, subject, fixture);
  const breadcrumbs = page.getByTestId('page-breadcrumbs');
  const ancestorButtons = breadcrumbs.getByTestId('breadcrumb-ancestor');
  await expect(ancestorButtons).toHaveCount(2);

  await moveOpenPage(page, fixture.rootId);

  await expect(ancestorButtons).toHaveCount(1);
  expect(await ancestorButtons.allTextContents()).toEqual(['RootB Trail']);
  await expect(breadcrumbs.getByTestId('breadcrumb-current')).toHaveText('GrandB Trail');
});

test('page breadcrumbs never replay a cached trail after switching user and back', async ({
  page,
  request,
}) => {
  const runId = randomBytes(4).toString('hex');
  const { subject, fixture } = await seedTrail(request, runId);

  await openGrandPage(page, subject, fixture);
  const breadcrumbs = page.getByTestId('page-breadcrumbs');
  await expect(breadcrumbs).toHaveAttribute('data-state', 'ready');

  await switchUser(page, `other-${runId}`);
  await expect(breadcrumbs).toHaveCount(0);
  await switchUser(page, subject);
  await selectWorkspace(page, fixture.workspaceId);
  await expandTreeItem(page, fixture.rootId);
  await expandTreeItem(page, fixture.childId);

  await page.evaluate(() => {
    const previousStates: string[] = [];
    new MutationObserver((records) => {
      for (const record of records) {
        const target = record.target;
        if (!(target instanceof Element)) continue;
        if (target.getAttribute('data-testid') !== 'page-breadcrumbs') continue;
        previousStates.push(record.oldValue ?? '');
      }
    }).observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ['data-state'],
      attributeOldValue: true,
    });
    Reflect.set(globalThis, 'breadcrumbStates', previousStates);
  });

  await page.locator(`#treeitem-${fixture.grandId}`).click();
  await expect(breadcrumbs).toHaveAttribute('data-state', 'ready');
  const previousStates: unknown = await page.evaluate(() =>
    Reflect.get(globalThis, 'breadcrumbStates'),
  );
  expect(previousStates).toEqual(['loading']);
});
