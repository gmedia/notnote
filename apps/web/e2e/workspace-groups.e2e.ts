import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { chooseWorkspace, closeDialog, openSettings, switchStubUser } from './shell-helpers.ts';
import { pgAdminUrl } from './stack-config.ts';

const auth = (subject: string) => ({ authorization: `Bearer stub:${subject}` });
const newRunId = () => randomBytes(4).toString('hex');

async function postForId(
  request: APIRequestContext,
  path: string,
  data: Readonly<Record<string, string | null>>,
): Promise<string> {
  const res = await request.post(path, { headers: auth('alice'), data });
  expect(res.status()).toBe(201);
  const body: unknown = await res.json();
  if (typeof body !== 'object' || body === null || !('id' in body)) throw new Error('Missing ID');
  return String(body.id);
}

const createWorkspace = (request: APIRequestContext, name: string) =>
  postForId(request, '/v1/workspaces', { name, slug: name });

/** A user who exists on this server. Their ID is also their subject. */
async function seedUser(displayName: string): Promise<string> {
  const userId = randomUUID();
  const pool = new Pool({ connectionString: pgAdminUrl });
  try {
    await pool.query('INSERT INTO users(id, oidc_subject, display_name) VALUES($1,$2,$3)', [
      userId,
      `seed-${userId}`,
      displayName,
    ]);
  } finally {
    await pool.end();
  }
  return userId;
}

async function openAs(page: Page, subject: string, workspaceId: string): Promise<void> {
  await switchStubUser(page, subject);
  await chooseWorkspace(page, workspaceId);
  await openSettings(page);
  await expect(page.getByTestId('workspace-members-status')).toHaveAttribute('data-state', 'ready');
  await expect(page.getByTestId('groups-status')).toHaveAttribute('data-state', 'ready');
}

const button = (scope: Page | Locator, name: string) =>
  scope.getByRole('button', { name, exact: true });
const field = (scope: Page | Locator, label: string) => scope.getByLabel(label, { exact: true });
const memberRow = (page: Page, userId: string) =>
  page.locator(`[data-testid="workspace-member-row"][data-user-id="${userId}"]`);
const groupRow = (page: Page, name: string) =>
  page
    .getByTestId('group-row')
    .filter({ has: page.getByRole('heading', { name, exact: true, level: 4 }) });
const groupMember = (row: Locator, userId: string) =>
  row.locator(`[data-testid="group-member"][data-user-id="${userId}"]`);

test('a member manages the members and groups of a workspace in the settings', async ({
  page,
  request,
}) => {
  const runId = newRunId();
  const workspaceId = await createWorkspace(request, `groups-${runId}`);
  const bobName = `Bob ${runId}`;
  const bobId = await seedUser(bobName);
  const firstName = `Design ${runId}`;
  const otherName = `Sales ${runId}`;
  const newName = `Research ${runId}`;

  await page.goto('/');
  await openAs(page, 'alice', workspaceId);
  const members = page.getByTestId('workspace-member-row');
  await expect(members).toHaveCount(1);

  await test.step('add a member', async () => {
    const input = field(page, 'Member user ID');
    await button(page, 'Add member').click();
    await expect(page.getByTestId('member-add-error')).toHaveText(
      'Enter the ID of the user to add',
    );

    const unknownId = randomUUID();
    await input.fill(unknownId);
    await button(page, 'Add member').click();
    await expect(page.getByTestId('member-add-error')).toHaveText('User not found');
    await expect(input).toHaveValue(unknownId);

    await input.fill(bobId);
    await button(page, 'Add member').click();
    await expect(memberRow(page, bobId)).toContainText(bobName);
    await expect(memberRow(page, bobId)).toContainText(bobId);
    await expect(members).toHaveCount(2);
    await expect(input).toHaveValue('');
    await expect(page.getByTestId('member-add-error')).toHaveCount(0);

    await input.fill(bobId);
    await input.press('Enter');
    await expect(page.getByTestId('member-add-notice')).toHaveText(
      `${bobName} is already a member`,
    );
    await expect(members).toHaveCount(2);
  });

  await test.step('create groups, each with a name of its own', async () => {
    await expect(page.getByTestId('groups-empty')).toBeVisible();
    const input = field(page, 'New group name');
    await input.fill(firstName);
    await button(page, 'Create group').click();
    await expect(groupRow(page, firstName)).toBeVisible();
    await expect(input).toHaveValue('');
    await expect(page.getByTestId('groups-empty')).toHaveCount(0);

    await input.fill(firstName);
    await button(page, 'Create group').click();
    await expect(page.getByTestId('group-create-error')).toHaveText('Group name already exists');
    await expect(input).toHaveValue(firstName);

    await input.fill(otherName);
    await button(page, 'Create group').click();
    await expect(page.getByTestId('group-row')).toHaveCount(2);
    await expect(page.getByTestId('group-create-error')).toHaveCount(0);
  });

  await test.step('rename a group', async () => {
    await button(page, `Rename ${firstName}`).click();
    const input = field(page, `New name for ${firstName}`);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(firstName);
    // Escape leaves the form, not the settings.
    await input.press('Escape');
    await expect(input).toHaveCount(0);
    await expect(button(page, `Rename ${firstName}`)).toBeFocused();

    await button(page, `Rename ${firstName}`).click();
    await input.fill(otherName);
    await button(page, 'Save group name').click();
    await expect(groupRow(page, firstName).getByTestId('group-row-error')).toHaveText(
      'Group name already exists',
    );
    await expect(input).toHaveValue(otherName);

    await input.fill(newName);
    await button(page, 'Save group name').click();
    await expect(groupRow(page, newName)).toBeVisible();
    await expect(groupRow(page, firstName)).toHaveCount(0);
    await expect(page.getByTestId('group-row-error')).toHaveCount(0);
  });

  const row = groupRow(page, newName);
  await test.step('add a member to a group and remove them', async () => {
    const select = field(page, `Member to add to ${newName}`);
    await select.selectOption(bobId);
    await expect(select.locator('option:checked')).toHaveText(`${bobName} (${bobId})`);
    await button(row, 'Add to group').click();
    await expect(groupMember(row, bobId)).toContainText(bobName);
    await expect(select.locator(`option[value="${bobId}"]`)).toHaveCount(0);

    await button(row, `Remove ${bobId} from ${newName}`).click();
    await expect(row.getByTestId('group-member')).toHaveCount(0);
    await select.selectOption(bobId);
    await button(row, 'Add to group').click();
    await expect(groupMember(row, bobId)).toBeVisible();
  });

  await test.step('delete a group only after a confirmation', async () => {
    await button(page, `Delete ${otherName}`).click();
    await expect(button(groupRow(page, otherName), 'Cancel')).toBeFocused();
    await button(groupRow(page, otherName), 'Cancel').click();
    await expect(button(page, `Delete ${otherName}`)).toBeFocused();

    // Closing the settings takes the question back.
    await button(page, `Delete ${otherName}`).click();
    await closeDialog(page);
    await openSettings(page);
    await expect(button(page, `Confirm delete ${otherName}`)).toHaveCount(0);

    await button(page, `Delete ${otherName}`).click();
    await button(page, `Confirm delete ${otherName}`).click();
    await expect(groupRow(page, otherName)).toHaveCount(0);
    await expect(page.getByTestId('group-row')).toHaveCount(1);
  });

  const expectStored = async (): Promise<void> => {
    await expect(members).toHaveCount(2);
    await expect(memberRow(page, bobId)).toContainText(bobName);
    await expect(page.getByTestId('group-row')).toHaveCount(1);
    await expect(groupMember(row, bobId)).toContainText(bobName);
  };
  await test.step('everything is still there later', async () => {
    await closeDialog(page);
    await openSettings(page);
    await expectStored();
    await page.reload();
    await openAs(page, 'alice', workspaceId);
    await expectStored();
  });
});

test('a restricted member sees members and groups but cannot change them', async ({
  page,
  request,
}) => {
  const runId = newRunId();
  const workspaceId = await createWorkspace(request, `restricted-${runId}`);
  const workspacePath = `/v1/workspaces/${workspaceId}`;
  const bobId = await seedUser(`Bob ${runId}`);
  const groupName = `Team ${runId}`;
  const headers = auth('alice');
  const added = await request.post(`${workspacePath}/members`, {
    headers,
    data: { userId: bobId },
  });
  expect(added.status()).toBe(201);
  await postForId(request, `${workspacePath}/groups`, { name: groupName });
  const pageId = await postForId(request, `${workspacePath}/pages`, {
    title: `Page ${runId}`,
    parentId: null,
  });
  const granted = await request.put(`${workspacePath}/pages/${pageId}/grants/${bobId}`, {
    headers,
    data: { level: 'read' },
  });
  expect(granted.status()).toBe(200);

  await page.goto('/');
  await openAs(page, bobId, workspaceId);
  await expect(page.getByTestId('workspace-member-row')).toHaveCount(2);
  await expect(groupRow(page, groupName)).toBeVisible();

  const refusal = 'Your own access is restricted, so you cannot change members or groups.';
  await field(page, 'New group name').fill(`Mine ${runId}`);
  await button(page, 'Create group').click();
  await expect(page.getByTestId('group-create-error')).toHaveText(refusal);
  await expect(field(page, 'New group name')).toHaveValue(`Mine ${runId}`);

  await button(page, `Delete ${groupName}`).click();
  await button(page, `Confirm delete ${groupName}`).click();
  await expect(page.getByTestId('group-row-error')).toHaveText(refusal);
  await expect(groupRow(page, groupName)).toBeVisible();

  await field(page, 'Member user ID').fill(randomUUID());
  await button(page, 'Add member').click();
  await expect(page.getByTestId('member-add-error')).toHaveText(refusal);
});
