import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

/** Shared steps for database view tabs so e2e specs assert the same tab flow and data. */

export const dbPanel = (page) => page.locator('section[aria-label="Databases"]');
export const plainTableTab = (page) => dbPanel(page).getByTestId('view-tab-plain');
export const savedViewTabs = (page) => dbPanel(page).getByTestId('view-tab');
export const viewTab = (page, name) => dbPanel(page).getByRole('tab', { name, exact: true });
export const addViewButton = (page) => dbPanel(page).getByTestId('add-view-button');

export async function expectTabNames(page, names) {
  await expect(dbPanel(page).locator('[role="tab"] .nn-view-tab-name')).toHaveText([...names]);
}

export async function expectActiveTab(page, name) {
  const tab = name === null ? plainTableTab(page) : viewTab(page, name);
  await expect(tab).toHaveAttribute('aria-selected', 'true');
}

export function viewDialog(page, action) {
  const title = `${action} view`;
  const dialog = page.getByRole('dialog', { name: title, exact: true });
  const nameLabel = action === 'Add' ? 'New view name' : `${title} name`;
  const submitLabel = action === 'Add' ? 'Create view' : title;
  return {
    dialog,
    input: dialog.getByLabel(nameLabel, { exact: true }),
    submit: dialog.getByRole('button', { name: submitLabel, exact: true }),
    cancel: dialog.getByRole('button', { name: 'Cancel', exact: true }),
  };
}

export async function openAddDialog(page) {
  const { dialog } = viewDialog(page, 'Add');
  await expect(addViewButton(page)).toBeEnabled();
  await addViewButton(page).click();
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function submitAddDialog(page, name) {
  await openAddDialog(page);
  const { dialog, input, submit } = viewDialog(page, 'Add');
  await input.fill(name);
  await submit.click();
  return dialog;
}

export async function cancelDialog(dialog) {
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).not.toBeVisible();
}

export async function openPlainTable(page) {
  const tab = plainTableTab(page);
  await expect(tab).toBeVisible();
  await expect(addViewButton(page)).toBeEnabled();
  const wasSelected = (await tab.getAttribute('aria-selected')) === 'true';
  const loaded = wasSelected
    ? null
    : page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          response.request().method() === 'GET' &&
          url.pathname.endsWith('/rows') &&
          url.search === ''
        );
      });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  if (loaded !== null) await loaded;
}

/** Choosing a tab applies its view at once; on the active tab, Reset reapplies its saved config. */
export async function applyViewTab(page, name) {
  const tab = viewTab(page, name);
  await expect(tab).toBeVisible();
  if ((await tab.getAttribute('aria-selected')) === 'true') {
    const reset = dbPanel(page).getByTestId('reset-view-button');
    if ((await reset.count()) === 1) {
      await reset.click();
      return;
    }
    await openPlainTable(page);
  }
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
}

export async function addViewTab(page, options) {
  await openAddDialog(page);
  const { dialog, input, submit } = viewDialog(page, 'Add');
  await input.fill(options.name);
  if (options.layout !== undefined)
    await dialog.getByLabel('New view layout', { exact: true }).selectOption(options.layout);
  if (options.groupBy !== undefined)
    await dialog.getByLabel('New view group column', { exact: true }).selectOption(options.groupBy);
  await submit.click();
  await expect(dialog).not.toBeVisible();
  await expectActiveTab(page, options.name);
}

export async function chooseTabMenuItem(page, viewName, item) {
  await dbPanel(page)
    .getByRole('button', { name: `Options for ${viewName}`, exact: true })
    .click();
  await page.getByRole('menuitem', { name: item, exact: true }).click();
}

async function runNameDialog(page, action, currentName, nextName) {
  await chooseTabMenuItem(page, currentName, action);
  const { dialog, input, submit } = viewDialog(page, action);
  await expect(dialog).toBeVisible();
  await input.fill(nextName);
  await submit.click();
  await expect(dialog).not.toBeVisible();
}

export const renameViewTab = (page, currentName, newName) =>
  runNameDialog(page, 'Rename', currentName, newName);

export const duplicateViewTab = (page, currentName, copyName) =>
  runNameDialog(page, 'Duplicate', currentName, copyName);

export async function deleteViewTab(page, name) {
  await chooseTabMenuItem(page, name, 'Delete');
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await page.getByRole('button', { name: 'Delete view', exact: true }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
}

export const moveViewTab = (page, name, direction) =>
  chooseTabMenuItem(page, name, direction === 'left' ? 'Move left' : 'Move right');

export const saveForEveryone = (page) => dbPanel(page).getByTestId('save-view-everyone').click();

export const resetViewChanges = (page) => dbPanel(page).getByTestId('reset-view-button').click();
