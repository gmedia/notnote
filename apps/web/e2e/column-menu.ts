import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

/** Shared steps for the column head menu and its dialogs. */

export const dbPanel = (page: Page): Locator => page.locator('section[aria-label="Databases"]');

export const columnMenuButton = (page: Page, name: string): Locator =>
  dbPanel(page).getByRole('button', { name: `Options for column ${name}`, exact: true });

export const renameDialog = (page: Page): Locator =>
  page.getByRole('dialog', { name: 'Rename column', exact: true });

export const settingsDialog = (page: Page): Locator =>
  page.getByRole('dialog', { name: 'Column settings', exact: true });

export const deleteDialog = (page: Page): Locator =>
  page.getByRole('alertdialog', { name: 'Delete column', exact: true });

export async function openColumnMenu(page: Page, name: string): Promise<Locator> {
  const button = columnMenuButton(page, name);
  await expect(button).toBeEnabled();
  await button.click();
  const menu = page.getByRole('menu', { name: `Options for column ${name}`, exact: true });
  await expect(menu).toBeVisible();
  return menu;
}

export async function chooseColumnMenuItem(page: Page, name: string, item: string): Promise<void> {
  await openColumnMenu(page, name);
  const entry = page.getByRole('menuitem', { name: item, exact: true });
  await expect(entry).toBeVisible();
  await entry.click();
  await expect(
    page.getByRole('menu', { name: `Options for column ${name}`, exact: true }),
  ).toHaveCount(0);
}

export async function openRenameDialog(page: Page, name: string): Promise<Locator> {
  await chooseColumnMenuItem(page, name, 'Rename');
  const dialog = renameDialog(page);
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function renameColumn(page: Page, from: string, to: string): Promise<void> {
  const dialog = await openRenameDialog(page, from);
  await dialog.getByLabel('New column name', { exact: true }).fill(to);
  await dialog.getByRole('button', { name: 'Rename column', exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

export async function deleteColumn(page: Page, name: string): Promise<void> {
  await chooseColumnMenuItem(page, name, 'Delete');
  const dialog = deleteDialog(page);
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Confirm delete column', exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

export async function moveColumn(
  page: Page,
  name: string,
  direction: 'left' | 'right',
): Promise<void> {
  await chooseColumnMenuItem(page, name, direction === 'left' ? 'Move left' : 'Move right');
}

export async function moveColumnByKeyboard(
  page: Page,
  name: string,
  direction: 'left' | 'right',
): Promise<void> {
  await columnMenuButton(page, name).focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu', { name: `Options for column ${name}`, exact: true });
  await expect(menu).toBeVisible();
  const item = menu.getByRole('menuitem', {
    name: direction === 'left' ? 'Move left' : 'Move right',
    exact: true,
  });
  for (let step = 0; step < 12; step += 1) {
    const isFocused = await item.evaluate((element) => element === document.activeElement);
    if (isFocused) break;
    await page.keyboard.press('ArrowDown');
  }
  await expect(item).toBeFocused();
  await page.keyboard.press('Enter');
}

export async function expectColumnMoveAvailability(
  page: Page,
  names: readonly string[],
): Promise<void> {
  for (const [index, name] of names.entries()) {
    const menu = await openColumnMenu(page, name);
    const left = menu.getByRole('menuitem', { name: 'Move left', exact: true });
    const right = menu.getByRole('menuitem', { name: 'Move right', exact: true });
    if (index === 0) await expect(left).toBeDisabled();
    else await expect(left).toBeEnabled();
    if (index === names.length - 1) await expect(right).toBeDisabled();
    else await expect(right).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  }
}

export async function openSettingsDialog(page: Page, name: string): Promise<Locator> {
  await chooseColumnMenuItem(page, name, 'Settings');
  const dialog = settingsDialog(page);
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function saveColumnSettings(page: Page): Promise<void> {
  const dialog = settingsDialog(page);
  await dialog.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect(dialog).toHaveCount(0);
}
