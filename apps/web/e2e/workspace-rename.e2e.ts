import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import {
  chooseWorkspace,
  expectWorkspace,
  selectedWorkspaceName,
  switchStubUser,
  workspaceOption,
} from './shell-helpers.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function seed(
  request: APIRequestContext,
  subject: string,
  path: string,
  data: Record<string, unknown>,
): Promise<string> {
  const res = await request.post(path, {
    headers: { authorization: `Bearer stub:${subject}` },
    data,
  });
  expect(res.status()).toBe(201);
  const body: unknown = await res.json();
  if (!isRecord(body) || typeof body['id'] !== 'string') {
    throw new Error(`Response of ${path} is missing id`);
  }
  return body['id'];
}

async function openRenameForm(page: Page): Promise<void> {
  await page.locator('#workspace-switcher').click();
  await page.getByRole('menuitem', { name: 'Rename workspace', exact: true }).click();
  await expect(page.getByRole('form', { name: 'Rename workspace', exact: true })).toBeVisible();
}

async function openWorkspace(page: Page, subject: string, workspaceId: string): Promise<void> {
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchStubUser(page, subject);
  await expect(workspaceOption(page, workspaceId)).toHaveCount(1);
  await chooseWorkspace(page, workspaceId);
  await expectWorkspace(page, workspaceId);
  await expect(page.getByRole('tree')).toBeVisible();
}

function trackRenames(page: Page): string[] {
  const renames: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'PATCH' && new URL(req.url()).pathname.startsWith('/v1/workspaces/')) {
      renames.push(req.postData() ?? '');
    }
  });
  return renames;
}

test('rename the selected workspace, keep the selected page and persist after reload', async ({
  page,
  request,
}) => {
  const runId = randomBytes(4).toString('hex');
  const subject = `rename-${runId}`;
  const oldName = `Old ${runId}`;
  const newName = `New ${runId}`;
  const workspaceId = await seed(request, subject, '/v1/workspaces', {
    name: oldName,
    slug: `ws-rename-${runId}`,
  });
  const otherId = await seed(request, subject, '/v1/workspaces', {
    name: `Other ${runId}`,
    slug: `ws-other-${runId}`,
  });
  const pageId = await seed(request, subject, `/v1/workspaces/${workspaceId}/pages`, {
    title: `Page ${runId}`,
    parentId: null,
  });
  const renames = trackRenames(page);

  await page.goto('/');
  await openWorkspace(page, subject, workspaceId);
  const treeItem = page.locator(`#treeitem-${pageId}`);
  await treeItem.click();
  await expect(treeItem).toHaveAttribute('aria-selected', 'true');

  await openRenameForm(page);
  const form = page.getByRole('form', { name: 'Rename workspace', exact: true });
  // The dialog closes after a rename; its field stays in the page.
  const input = page.locator(
    'form[aria-label="Rename workspace"] input[aria-label="Workspace name"]',
  );
  await expect(input).toHaveValue(oldName);
  await input.fill(`  ${newName}  `);
  await form.getByRole('button', { name: 'Rename workspace', exact: true }).click();

  await expect(selectedWorkspaceName(page)).toHaveText(newName);
  await expectWorkspace(page, workspaceId);
  await expect(workspaceOption(page, otherId).locator('.nn-workspace-name')).toHaveText(
    `Other ${runId}`,
  );
  await expect(input).toHaveValue(newName);
  await expect(treeItem).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-state="mutation-error"]')).toHaveCount(0);
  expect(renames).toHaveLength(1);

  await page.reload();
  await openWorkspace(page, subject, workspaceId);
  await expect(selectedWorkspaceName(page)).toHaveText(newName);
  await expect(input).toHaveValue(newName);
});

test('blank name sends nothing, API error keeps the draft, workspace switch resets it', async ({
  page,
  request,
}) => {
  const runId = randomBytes(4).toString('hex');
  const subject = `rename-${runId}`;
  const names = [`First ${runId}`, `Second ${runId}`];
  const ids: string[] = [];
  for (const [index, name] of names.entries()) {
    const id = await seed(request, subject, '/v1/workspaces', {
      name,
      slug: `ws-${index}-${runId}`,
    });
    await seed(request, subject, `/v1/workspaces/${id}/pages`, { title: 'Page', parentId: null });
    ids.push(id);
  }
  const [firstId = '', secondId = ''] = ids;
  const renames = trackRenames(page);

  await page.goto('/');
  await openWorkspace(page, subject, firstId);
  await openRenameForm(page);
  const form = page.getByRole('form', { name: 'Rename workspace', exact: true });
  const input = form.getByLabel('Workspace name', { exact: true });
  const submit = form.getByRole('button', { name: 'Rename workspace', exact: true });
  await input.fill('   ');
  await submit.click();
  await expect(form.getByRole('alert')).toHaveText('Workspace name must be non-blank');
  expect(renames).toEqual([]);

  await page.route(`**/v1/workspaces/${firstId}`, (route) =>
    route.fulfill({
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'invalid_body', message: 'Name was rejected' } }),
    }),
  );
  await input.fill('Rejected name');
  await submit.click();
  await expect(page.locator('[data-state="mutation-error"]')).toHaveText('Name was rejected');
  await expect(input).toHaveValue('Rejected name');
  await expect(form.getByRole('alert')).toHaveCount(0);
  await expect(selectedWorkspaceName(page)).toHaveText(`First ${runId}`);
  expect(renames).toHaveLength(1);

  await chooseWorkspace(page, secondId);
  await openRenameForm(page);
  await expect(input).toHaveValue(`Second ${runId}`);
});
