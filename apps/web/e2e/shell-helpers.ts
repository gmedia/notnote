import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

/**
 * Steps through the parts of the shell that tests share: the workspace menu, settings, search, the
 * page tree and the page menu.
 */

/** Exists once there is a workspace. `data-workspace-id` names the selected one. */
export const workspaceSwitcher = (page: Page) => page.locator('#workspace-switcher');
export const workspaceOption = (page: Page, workspaceId: string) =>
  page.locator(`[role="menuitemradio"][data-id="${workspaceId}"]`);
export const selectedWorkspaceName = (page: Page) =>
  page.locator('[role="menuitemradio"][aria-checked="true"] .nn-workspace-name');

export async function selectedWorkspaceId(page: Page): Promise<string> {
  const switcher = workspaceSwitcher(page);
  if ((await switcher.count()) === 0) return '';
  return (await switcher.getAttribute('data-workspace-id')) ?? '';
}

export async function expectWorkspace(page: Page, workspaceId: string): Promise<void> {
  await expect(workspaceSwitcher(page)).toHaveAttribute('data-workspace-id', workspaceId);
}

export async function expectOtherWorkspace(page: Page, previousId: string): Promise<void> {
  await expect(workspaceSwitcher(page)).toHaveAttribute(
    'data-workspace-id',
    new RegExp(`^(?!${previousId}$).+`),
  );
}

export async function closeDialog(page: Page): Promise<void> {
  const dialog = page.locator('dialog[open]');
  if ((await dialog.count()) === 0) return;
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
}

export async function chooseWorkspace(page: Page, workspaceId: string): Promise<void> {
  await expect(workspaceOption(page, workspaceId)).toHaveCount(1);
  await closeDialog(page);
  await workspaceSwitcher(page).click();
  await workspaceOption(page, workspaceId).click();
  await expectWorkspace(page, workspaceId);
}

export async function chooseWorkspaceByName(page: Page, name: string): Promise<void> {
  const option = page.locator('[role="menuitemradio"]').filter({ hasText: name });
  await expect(option).toHaveCount(1);
  const workspaceId = await option.getAttribute('data-id');
  if (workspaceId === null) throw new Error(`Workspace ${name} has no ID`);
  await chooseWorkspace(page, workspaceId);
}

export async function openWorkspaceForm(page: Page): Promise<void> {
  const field = page.getByLabel('New workspace name');
  if (await field.isVisible()) return;
  await closeDialog(page);
  await page.locator('.nn-workspace-trigger').click();
  await page.getByRole('menuitem', { name: 'New workspace', exact: true }).click();
  await expect(field).toBeVisible();
}

export async function openSettings(page: Page): Promise<void> {
  if (await page.getByLabel('Stub user subject').isVisible()) return;
  await closeDialog(page);
  await page.getByRole('button', { name: 'Settings & import', exact: true }).click();
  await expect(page.getByLabel('Stub user subject')).toBeVisible();
}

/** The settings dialog closes itself after the switch. */
export async function switchStubUser(page: Page, subject: string): Promise<void> {
  await openSettings(page);
  await page.getByLabel('Stub user subject').fill(subject);
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
}

export async function openSearch(page: Page): Promise<void> {
  const input = page.getByTestId('page-search-input');
  if (await input.isVisible()) return;
  await closeDialog(page);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(input).toBeVisible();
}

export async function openShare(page: Page): Promise<void> {
  const trigger = page.getByRole('button', { name: 'Share', exact: true });
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
  await expect(page.locator('section[aria-label="Page sharing"]')).toBeVisible();
}

/** Shows the database view with nothing selected yet, or keeps the view that is already open. */
export async function openDatabases(page: Page): Promise<void> {
  const panel = page.locator('section[aria-label="Databases"]');
  // The shell renders after the auth check, so wait for it before reading the panel.
  await page.getByRole('button', { name: 'New database', exact: true }).waitFor();
  if (!(await panel.isVisible())) {
    await page.getByRole('button', { name: 'New database', exact: true }).click();
  }
  await expect(panel).toBeVisible();
}

/** Creates a page from the sidebar and types its title in place. Returns its ID. */
export async function createPageInShell(
  page: Page,
  title: string,
  parentId: string | null = null,
): Promise<string> {
  const selected = page.locator('[role="treeitem"][aria-selected="true"]');
  const previousId =
    (await selected.count()) === 1 ? await selected.getAttribute('data-page-id') : null;
  if (parentId === null) await page.getByTestId('new-page').click();
  else {
    const row = page.locator(`#treeitem-${parentId} > .nn-treeitem-row`);
    await row.hover();
    await row.getByRole('button', { name: 'New page inside', exact: true }).click();
  }
  const created = page.locator(
    previousId === null
      ? '[role="treeitem"][aria-selected="true"]'
      : `[role="treeitem"][aria-selected="true"]:not([data-page-id="${previousId}"])`,
  );
  await expect(created).toHaveCount(1);
  const field = page.getByLabel('Page title', { exact: true });
  await expect(field).toBeFocused();
  await page.keyboard.type(title);
  await field.press('Enter');
  await expect(created.locator('> .nn-treeitem-row .nn-page-label')).toHaveText(title);
  const pageId = await created.getAttribute('data-page-id');
  if (pageId === null || pageId === '') {
    throw new Error('Created page treeitem is missing data-page-id');
  }
  return pageId;
}

/** Opens the page menu and returns one of its entries. */
export async function pageOption(page: Page, name: string): Promise<Locator> {
  await page.getByRole('button', { name: 'Page options', exact: true }).click();
  return page.getByRole('menuitem', { name, exact: true });
}

export async function choosePageOption(page: Page, name: string): Promise<void> {
  await (await pageOption(page, name)).click();
}

/** Undo or redo until there is nothing left of that kind. */
export async function repeatPageOption(page: Page, name: string): Promise<void> {
  for (;;) {
    const option = await pageOption(page, name);
    if (await option.isDisabled()) break;
    await option.click();
  }
  await page.keyboard.press('Escape');
}

export async function expectPageOptionDisabled(page: Page, name: string): Promise<void> {
  await expect(await pageOption(page, name)).toBeDisabled();
  await page.keyboard.press('Escape');
}

/** Edits are saved without a button. This waits until every edit of the open page is stored. */
export async function save(page: Page, timeout = 10_000): Promise<void> {
  const status = page.getByTestId('content-status');
  await expect(status).toHaveAttribute('data-state', 'saved', { timeout });
  await expect(status).toHaveText('Saved');
}

/** Asks for the save without waiting for the pause after the last edit. */
export async function pressSave(page: Page): Promise<void> {
  await page.keyboard.press('ControlOrMeta+s');
}

/** Moves the open page through the dialog. `null` is the top level. */
export async function moveOpenPage(page: Page, parentId: string | null): Promise<void> {
  await choosePageOption(page, 'Move to…');
  await page.locator(`[role="option"][data-page-id="${parentId ?? ''}"]`).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
}

/** Moves the open page to the trash. There is no question first, only the offer to undo. */
export async function trashOpenPage(page: Page): Promise<void> {
  await choosePageOption(page, 'Move to trash');
  await expect(page.getByTestId('trash-toast')).toContainText('was moved to the trash');
}
