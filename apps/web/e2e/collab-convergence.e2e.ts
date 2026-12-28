import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { apiOrigin, pgAdminUrl, webOrigin } from './stack-config.ts';

const USER_A_ID = 'fb197f7b-e3bd-8f8a-a050-9efd778686b4';
const USER_B_ID = '9e777c17-80a7-8b22-adae-a4354792f031';
const PAGE_TITLE = 'Shared page';
const EDITOR_SELECTOR = '[data-testid="content-editor"] .ProseMirror';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function postForId(path: string, body: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${apiOrigin}${path}`, {
    method: 'POST',
    headers: { authorization: 'Bearer stub:alice', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (res.status !== 201) {
    throw new Error(`Seed POST ${path} failed with status ${res.status}: ${text.slice(0, 200)}`);
  }
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error(`Seed POST ${path} returned non-object JSON`);
  }
  const id = parsed['id'];
  if (typeof id !== 'string') {
    throw new Error(`Seed POST ${path} response is missing string id`);
  }
  return id;
}

async function openSharedPage(
  page: Page,
  workspaceId: string,
  pageId: string,
  subject: string,
  waitForCollabOpen = true,
): Promise<void> {
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await page.getByLabel('Stub user subject').fill(subject);
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await expect(page.getByLabel('Stub user subject')).toHaveValue(subject);
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);

  const switcher = page.locator('#workspace-switcher');
  await expect(switcher).toBeVisible();
  await expect(switcher.locator(`option[value="${workspaceId}"]`)).toHaveCount(1);
  await switcher.selectOption(workspaceId);
  await expect(switcher).toHaveValue(workspaceId);
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);

  const treeItem = page.locator(`#treeitem-${pageId}`);
  await expect(treeItem).toBeVisible();
  await expect(treeItem.locator('.nn-page-label')).toHaveText(PAGE_TITLE);
  await treeItem.click();
  await expect(page.locator(`#treeitem-${pageId}[aria-selected="true"]`)).toHaveCount(1);
  await expect(page.getByTestId('content-status')).toHaveAttribute('data-state', 'ready');
  await expect(page.locator(EDITOR_SELECTOR)).toBeVisible();
  if (waitForCollabOpen) {
    await expect(page.getByTestId('collab-status')).toHaveAttribute('data-state', 'open', {
      timeout: 15_000,
    });
  }
}

test('two users converge via collab WebSocket without reload and survive reload from persisted updates', async ({
  browser,
}) => {
  const runId = randomBytes(4).toString('hex');
  const pool = new Pool({ connectionString: pgAdminUrl, max: 2 });
  let contextA: BrowserContext | undefined;
  let contextB: BrowserContext | undefined;
  let workspaceId: string | null = null;

  try {
    workspaceId = await postForId('/v1/workspaces', {
      name: `Flow4 ${runId}`,
      slug: `flow4-${runId}`,
    });
    const pageId = await postForId(`/v1/workspaces/${encodeURIComponent(workspaceId)}/pages`, {
      title: PAGE_TITLE,
      parentId: null,
    });

    await pool.query(
      'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING',
      [USER_B_ID, `stub:${USER_B_ID}`, 'Bob Flow4'],
    );
    await pool.query(
      'INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2) ON CONFLICT (workspace_id, user_id) DO NOTHING',
      [workspaceId, USER_B_ID],
    );
    const membershipCheck = await pool.query(
      'SELECT user_id FROM memberships WHERE workspace_id = $1 AND user_id IN ($2, $3)',
      [workspaceId, USER_A_ID, USER_B_ID],
    );
    expect(membershipCheck.rows).toHaveLength(2);

    contextA = await browser.newContext({ baseURL: webOrigin });
    contextB = await browser.newContext({ baseURL: webOrigin });
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();
    await Promise.all([pageA.goto('/'), pageB.goto('/')]);

    await openSharedPage(pageA, workspaceId, pageId, 'alice');
    await openSharedPage(pageB, workspaceId, pageId, 'bob');

    const editorA = pageA.locator(EDITOR_SELECTOR);
    const editorB = pageB.locator(EDITOR_SELECTOR);

    await editorA.click();
    await pageA.keyboard.press('Control+End');
    await pageA.keyboard.type('AlphaFlow4 ');
    await expect(editorB).toContainText('AlphaFlow4', { timeout: 20_000 });

    await editorB.click();
    await pageB.keyboard.press('Control+End');
    await pageB.keyboard.type('BetaFlow4 ');

    await expect(editorA).toContainText('AlphaFlow4', { timeout: 20_000 });
    await expect(editorA).toContainText('BetaFlow4', { timeout: 20_000 });
    await expect(editorB).toContainText('AlphaFlow4', { timeout: 20_000 });
    await expect(editorB).toContainText('BetaFlow4', { timeout: 20_000 });
    await expect
      .poll(async () => (await editorA.textContent()) === (await editorB.textContent()), {
        timeout: 10_000,
      })
      .toBe(true);

    await pageA.getByRole('button', { name: 'Save content', exact: true }).click();
    await expect(pageA.getByTestId('content-status')).toHaveAttribute('data-state', 'saved');
    await expect(pageA.getByTestId('content-status')).toHaveText('Saved');
    await expect(pageA.getByTestId('pending-content-save-alert')).toHaveCount(0);

    const httpPageA = await contextA.newPage();
    const httpPageB = await contextB.newPage();
    try {
      let interceptedA = 0;
      let interceptedB = 0;
      await httpPageA.routeWebSocket(/\/collab/, async (ws) => {
        interceptedA += 1;
        await ws.close();
      });
      await httpPageB.routeWebSocket(/\/collab/, async (ws) => {
        interceptedB += 1;
        await ws.close();
      });
      await Promise.all([httpPageA.goto('/'), httpPageB.goto('/')]);
      await openSharedPage(httpPageA, workspaceId, pageId, 'alice', false);
      await openSharedPage(httpPageB, workspaceId, pageId, 'bob', false);
      await expect.poll(() => interceptedA).toBeGreaterThan(0);
      await expect.poll(() => interceptedB).toBeGreaterThan(0);
      await expect(httpPageA.getByTestId('collab-status')).not.toHaveAttribute(
        'data-state',
        'open',
      );
      await expect(httpPageB.getByTestId('collab-status')).not.toHaveAttribute(
        'data-state',
        'open',
      );
      await expect(httpPageA.locator(EDITOR_SELECTOR)).toContainText('AlphaFlow4');
      await expect(httpPageA.locator(EDITOR_SELECTOR)).toContainText('BetaFlow4');
      await expect(httpPageB.locator(EDITOR_SELECTOR)).toContainText('AlphaFlow4');
      await expect(httpPageB.locator(EDITOR_SELECTOR)).toContainText('BetaFlow4');
    } finally {
      await Promise.all([httpPageA.close(), httpPageB.close()]);
    }

    await Promise.all([pageA.reload(), pageB.reload()]);

    await openSharedPage(pageA, workspaceId, pageId, 'alice');
    await openSharedPage(pageB, workspaceId, pageId, 'bob');

    const reloadedEditorA = pageA.locator(EDITOR_SELECTOR);
    const reloadedEditorB = pageB.locator(EDITOR_SELECTOR);
    await expect(reloadedEditorA).toContainText('AlphaFlow4');
    await expect(reloadedEditorA).toContainText('BetaFlow4');
    await expect(reloadedEditorB).toContainText('AlphaFlow4');
    await expect(reloadedEditorB).toContainText('BetaFlow4');
  } finally {
    try {
      await Promise.all([contextA?.close(), contextB?.close()]);
    } finally {
      try {
        if (workspaceId !== null) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          await pool.query('DELETE FROM workspaces WHERE id = $1', [workspaceId]);
        }
      } finally {
        await pool.end();
      }
    }
  }
});
