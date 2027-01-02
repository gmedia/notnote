import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { cellIn, gridOf } from './database-cells.ts';
import {
  chooseWorkspace,
  closeDialog,
  openSettings,
  switchStubUser,
  workspaceOption,
} from './shell-helpers.ts';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';

const PAGE_ID = '11111111111111111111111111111111';
const DATABASE_ID = '22222222222222222222222222222222';
const ROW_ONE_ID = '33333333333333333333333333333333';
const ROW_TWO_ID = '44444444444444444444444444444444';
const TOKEN = 'secret_test_token_1234567890';
const EDITED = '2026-01-02T03:04:00.000Z';
const ANNOTATIONS = {
  bold: false,
  italic: false,
  strikethrough: false,
  underline: false,
  code: false,
  color: 'default',
};

const workspacesToClean: string[] = [];

test.afterEach(async () => {
  const ids = workspacesToClean.splice(0);
  if (ids.length === 0) return;
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    await pool.query('DELETE FROM workspaces WHERE id = ANY($1::uuid[])', [ids]);
  } finally {
    await pool.end();
  }
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function richText(content: string): object {
  return { type: 'text', plain_text: content, href: null, annotations: ANNOTATIONS };
}

function notionBlock(id: string, type: string, content: object, hasChildren = false): object {
  return { object: 'block', id, type, has_children: hasChildren, [type]: content };
}

const launchPage = {
  object: 'page',
  id: PAGE_ID,
  created_time: EDITED,
  last_edited_time: EDITED,
  archived: false,
  in_trash: false,
  icon: null,
  cover: null,
  parent: { type: 'workspace', workspace: true },
  properties: {
    title: { id: 'title', type: 'title', title: [richText('Launch plan')] },
  },
  url: `https://www.notion.so/Launch-plan-${PAGE_ID}`,
};

const tasksDatabase = {
  object: 'database',
  id: DATABASE_ID,
  created_time: EDITED,
  last_edited_time: EDITED,
  archived: false,
  in_trash: false,
  icon: null,
  cover: null,
  parent: { type: 'workspace', workspace: true },
  title: [richText('Tasks')],
  properties: {
    Name: { id: 'title', name: 'Name', type: 'title', title: {} },
    Status: {
      id: 'status',
      name: 'Status',
      type: 'select',
      select: {
        options: [
          { id: 'opt-todo', name: 'Todo', color: 'default' },
          { id: 'opt-done', name: 'Done', color: 'green' },
        ],
      },
    },
  },
  url: `https://www.notion.so/Tasks-${DATABASE_ID}`,
};

function rowPage(id: string, title: string, status: string): object {
  return {
    object: 'page',
    id,
    created_time: EDITED,
    last_edited_time: EDITED,
    archived: false,
    in_trash: false,
    icon: null,
    cover: null,
    parent: { type: 'database_id', database_id: DATABASE_ID },
    properties: {
      Name: { id: 'title', type: 'title', title: [richText(title)] },
      Status: { id: 'status', type: 'select', select: { name: status } },
    },
    url: `https://www.notion.so/${id}`,
  };
}

const pageBlocks = [
  notionBlock('block-heading', 'heading_2', { rich_text: [richText('Project overview')] }),
  notionBlock('block-paragraph', 'paragraph', {
    rich_text: [richText('Launch paragraph from the API.')],
  }),
  notionBlock('block-todo', 'to_do', {
    rich_text: [richText('Confirm the launch')],
    checked: false,
  }),
];

function listBody(results: readonly object[]): object {
  return { object: 'list', results, has_more: false, next_cursor: null };
}

function notionAnswer(
  method: string,
  path: string,
  body: Record<string, unknown> | undefined,
): { readonly status: number; readonly body: unknown } {
  const pathname = path.split('?', 1)[0] ?? '';
  if (method === 'POST' && pathname === '/v1/search') {
    const results = [launchPage, tasksDatabase];
    const pageSize =
      body !== undefined && typeof body['page_size'] === 'number' ? body['page_size'] : null;
    return {
      status: 200,
      body: listBody(pageSize === null ? results : results.slice(0, pageSize)),
    };
  }
  if (method === 'GET' && pathname === `/v1/blocks/${PAGE_ID}/children`) {
    return { status: 200, body: listBody(pageBlocks) };
  }
  if (method === 'GET' && pathname === `/v1/blocks/${ROW_ONE_ID}/children`) {
    return {
      status: 200,
      body: listBody([
        notionBlock('row-one-body', 'paragraph', {
          rich_text: [richText('First row body.')],
        }),
      ]),
    };
  }
  if (method === 'GET' && pathname === `/v1/blocks/${ROW_TWO_ID}/children`) {
    return {
      status: 200,
      body: listBody([
        notionBlock('row-two-body', 'paragraph', {
          rich_text: [richText('Second row body.')],
        }),
      ]),
    };
  }
  if (method === 'GET' && pathname === `/v1/databases/${DATABASE_ID}`) {
    return { status: 200, body: tasksDatabase };
  }
  if (method === 'POST' && pathname === `/v1/databases/${DATABASE_ID}/query`) {
    return {
      status: 200,
      body: listBody([
        rowPage(ROW_ONE_ID, 'First row', 'Todo'),
        rowPage(ROW_TWO_ID, 'Second row', 'Done'),
      ]),
    };
  }
  if (method === 'GET' && pathname.startsWith('/v1/blocks/')) {
    return { status: 200, body: listBody([]) };
  }
  return {
    status: 404,
    body: {
      object: 'error',
      status: 404,
      code: 'object_not_found',
      message: `Not found: ${method} ${pathname}`,
    },
  };
}

interface NotionProxyCall {
  readonly method: string;
  readonly path: string;
  readonly body: Record<string, unknown> | undefined;
}

function parseProxyCall(route: Route): NotionProxyCall {
  const raw: unknown = route.request().postDataJSON();
  if (!isRecord(raw)) return { method: 'GET', path: '', body: undefined };
  const method = typeof raw['method'] === 'string' ? raw['method'] : 'GET';
  const path = typeof raw['path'] === 'string' ? raw['path'] : '';
  const inner = raw['body'];
  return { method, path, body: isRecord(inner) ? inner : undefined };
}

async function switchToUser(page: Page, subject: string): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchStubUser(page, subject);
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
}

function treeItem(page: Page, title: string) {
  return page
    .getByRole('tree', { name: 'Pages' })
    .locator('[role="treeitem"][data-page-id]')
    .filter({ has: page.locator(':scope > .nn-treeitem-row').getByText(title, { exact: true }) });
}

test('imports pages and a database from the Notion API through the proxy', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const runId = randomBytes(4).toString('hex');
  const subject = `notion-api-${runId}`;
  const slug = `ws-notion-api-${runId}`;
  const auth = { authorization: `Bearer stub:${subject}` };

  const wsResponse = await request.post(`${apiOrigin}/v1/workspaces`, {
    headers: auth,
    data: { name: slug, slug },
  });
  expect(wsResponse.status()).toBe(201);
  const { id: wsId } = (await wsResponse.json()) as { id: string };
  workspacesToClean.push(wsId);

  let leakedToken = false;
  const tokensSeen: string[] = [];
  const proxyPaths: string[] = [];
  await page.route('**/v1/workspaces/*/notion-api', async (route) => {
    const request = route.request();
    const headerToken = request.headers()['x-notion-token'];
    if (headerToken !== undefined) tokensSeen.push(headerToken);
    const call = parseProxyCall(route);
    proxyPaths.push(`${call.method} ${call.path}`);
    if (
      request.url().includes(TOKEN) ||
      JSON.stringify(call.body ?? {}).includes(TOKEN) ||
      JSON.stringify(call.path).includes(TOKEN)
    ) {
      leakedToken = true;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(notionAnswer(call.method, call.path, call.body)),
    });
  });

  await switchToUser(page, subject);
  await expect(workspaceOption(page, wsId)).toHaveCount(1);
  await chooseWorkspace(page, wsId);
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);
  await openSettings(page);

  const section = page.locator('section[aria-label="Import from Notion (API)"]');
  await expect(section).toBeVisible();
  await expect(section).toContainText('Notion integration token');
  await expect(section).toContainText('internal integration');
  await expect(section).toContainText(
    'Leave empty to import everything shared with the integration.',
  );
  const tokenInput = section.getByTestId('notion-api-token');
  await expect(tokenInput).toHaveAttribute('type', 'password');
  await expect(tokenInput).toHaveAttribute('autocomplete', 'off');
  await expect(section.getByTestId('notion-api-import-button')).toBeDisabled();

  await page.setViewportSize({ width: 390, height: 844 });
  const box = await section.boundingBox();
  expect(box).not.toBeNull();
  expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? 999)).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= 390)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 900 });

  await tokenInput.fill(TOKEN);
  await section.getByTestId('notion-api-test-button').click();
  await expect(section.getByTestId('notion-api-test-status')).toHaveAttribute(
    'data-state',
    'connected',
  );
  await expect(section.getByTestId('notion-api-test-status')).toHaveText(
    'Connected — 1 object visible',
  );
  await expect(section.getByTestId('notion-api-test-error')).toHaveCount(0);

  await section.getByTestId('notion-api-import-button').click();
  const summary = section.getByTestId('notion-api-summary');
  await expect(summary).toBeVisible({ timeout: 45_000 });
  await expect(section.getByTestId('notion-api-error')).toHaveCount(0);
  await expect(section.getByTestId('notion-api-status')).toHaveAttribute('data-state', 'done');
  await expect(section.getByTestId('notion-api-pages-imported')).toHaveText('4 of 4');
  await expect(section.getByTestId('notion-api-blocks-native')).toHaveText('5 of 5');
  await expect(section.getByTestId('notion-api-blocks-placeholder')).toHaveText('0');
  await expect(section.getByTestId('notion-api-links-resolved')).toHaveText('0 of 0');
  await expect(section.getByTestId('notion-api-relations-valid')).toHaveText('0 of 0');
  await expect(section.getByTestId('notion-api-unsupported-count')).toHaveText('0');
  await expect(section.getByTestId('notion-api-issues')).toHaveCount(0);
  const openLink = section.getByTestId('notion-api-open-page');
  await expect(openLink).toBeVisible();
  const openHref = await openLink.getAttribute('href');
  expect(new URL(openHref ?? '', 'http://127.0.0.1').searchParams.get('page')).toBeTruthy();
  await expect(section).not.toContainText(TOKEN);
  expect(leakedToken).toBe(false);
  expect(tokensSeen.length).toBeGreaterThan(0);
  expect(tokensSeen.every((token) => token === TOKEN)).toBe(true);
  expect(proxyPaths).toContain('POST /v1/search');
  expect(proxyPaths).toContain(`GET /v1/blocks/${PAGE_ID}/children`);
  expect(proxyPaths).toContain(`GET /v1/databases/${DATABASE_ID}`);
  expect(proxyPaths).toContain(`POST /v1/databases/${DATABASE_ID}/query`);
  const storageHasToken = await page.evaluate((token) => {
    const values = [
      ...Object.values(localStorage),
      ...Object.values(sessionStorage),
      ...Object.keys(localStorage),
      ...Object.keys(sessionStorage),
    ];
    return values.some((value) => value.includes(token));
  }, TOKEN);
  expect(storageHasToken).toBe(false);

  await closeDialog(page);

  const launchItem = treeItem(page, 'Launch plan');
  await expect(launchItem).toHaveCount(1, { timeout: 15_000 });
  await launchItem.locator('.nn-page-label').click();
  await expect(launchItem).toHaveAttribute('aria-selected', 'true');
  const editor = page.locator('section[aria-label="Page content"] .ProseMirror');
  await expect(editor).toBeVisible();
  await expect(editor).toContainText('Project overview');
  await expect(editor).toContainText('Launch paragraph from the API.');
  await expect(editor).toContainText('Confirm the launch');

  const databaseList = page.locator('section[aria-label="Database list"]');
  const databaseButton = databaseList
    .locator('button[data-data-source-id]')
    .filter({ hasText: 'Tasks' });
  await expect(databaseButton).toHaveCount(1, { timeout: 15_000 });
  await databaseButton.click();
  const databasePanel = page.locator('section[aria-label="Databases"]');
  await expect(databasePanel).toBeVisible();
  const grid = gridOf(databasePanel);
  await expect(grid).toBeVisible();
  await expect(grid.locator('thead th').filter({ hasText: 'Name' })).toHaveCount(1);
  await expect(grid.locator('thead th').filter({ hasText: 'Status' })).toHaveCount(1);
  await expect(grid.locator('tbody tr[data-row-id]')).toHaveCount(2);
  const firstRow = grid.locator('tbody tr[data-row-id]').filter({ hasText: 'First row' });
  const secondRow = grid.locator('tbody tr[data-row-id]').filter({ hasText: 'Second row' });
  await expect(firstRow).toHaveCount(1);
  await expect(secondRow).toHaveCount(1);
  await expect(cellIn(firstRow, 'Name')).toHaveText('First row');
  await expect(cellIn(firstRow, 'Status')).toHaveText('Todo');
  await expect(cellIn(secondRow, 'Name')).toHaveText('Second row');
  await expect(cellIn(secondRow, 'Status')).toHaveText('Done');
});

test('shows a clear error for an upstream 401 and creates no pages', async ({ page, request }) => {
  test.setTimeout(120_000);
  const runId = randomBytes(4).toString('hex');
  const subject = `notion-api-401-${runId}`;
  const slug = `ws-notion-api-401-${runId}`;
  const auth = { authorization: `Bearer stub:${subject}` };

  const wsResponse = await request.post(`${apiOrigin}/v1/workspaces`, {
    headers: auth,
    data: { name: slug, slug },
  });
  expect(wsResponse.status()).toBe(201);
  const { id: wsId } = (await wsResponse.json()) as { id: string };
  workspacesToClean.push(wsId);

  let leakedToken = false;
  await page.route('**/v1/workspaces/*/notion-api', async (route) => {
    const request = route.request();
    const call = parseProxyCall(route);
    if (
      request.url().includes(TOKEN) ||
      JSON.stringify(call.body ?? {}).includes(TOKEN) ||
      request.headers()['x-notion-token'] !== TOKEN
    ) {
      leakedToken = true;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 401,
        body: {
          object: 'error',
          status: 401,
          code: 'unauthorized',
          message: 'API token is invalid.',
        },
      }),
    });
  });

  await switchToUser(page, subject);
  await expect(workspaceOption(page, wsId)).toHaveCount(1);
  await chooseWorkspace(page, wsId);
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);
  await openSettings(page);

  const section = page.locator('section[aria-label="Import from Notion (API)"]');
  await expect(section).toBeVisible();
  await section.getByTestId('notion-api-token').fill(TOKEN);

  await section.getByTestId('notion-api-test-button').click();
  const testError = section.getByTestId('notion-api-test-error');
  await expect(testError).toBeVisible();
  await expect(testError).toContainText('Invalid Notion token');
  await expect(testError).not.toContainText(TOKEN);

  await section.getByTestId('notion-api-import-button').click();
  const runError = section.getByTestId('notion-api-error');
  await expect(runError).toBeVisible();
  await expect(runError).toContainText('Invalid Notion token');
  await expect(runError).not.toContainText(TOKEN);
  await expect(section.getByTestId('notion-api-status')).toHaveAttribute('data-state', 'error');
  await expect(section.getByTestId('notion-api-summary')).toHaveCount(0);
  await expect(section).not.toContainText(TOKEN);
  expect(leakedToken).toBe(false);

  const pagesResponse = await request.get(`${apiOrigin}/v1/workspaces/${wsId}/pages`, {
    headers: auth,
  });
  expect(pagesResponse.status()).toBe(200);
  expect(await pagesResponse.json()).toEqual([]);

  const storageHasToken = await page.evaluate((token) => {
    const values = [
      ...Object.values(localStorage),
      ...Object.values(sessionStorage),
      ...Object.keys(localStorage),
      ...Object.keys(sessionStorage),
    ];
    return values.some((value) => value.includes(token));
  }, TOKEN);
  expect(storageHasToken).toBe(false);
});
