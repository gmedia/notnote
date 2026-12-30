import { expect } from '@playwright/test';
import type { Locator } from '@playwright/test';

/** `true` and `false` set a checkbox, and an array chooses several options. */
export type CellInput = string | boolean | readonly string[];

export function gridOf(panel: Locator): Locator {
  return panel.getByRole('grid', { name: 'Database rows', exact: true });
}

export function cellIn(row: Locator, column: string): Locator {
  return row.locator(`td[data-cell][data-column="${column}"]`);
}

/** Opens a cell with the mouse and returns its control. */
export async function openCell(cell: Locator): Promise<Locator> {
  // Not in the middle, where the icon of a link can be.
  await cell.click({ position: { x: 6, y: 6 } });
  const control = cell.locator('input, textarea');
  await expect(control).toBeFocused();
  return control;
}

export async function setCell(cell: Locator, value: CellInput): Promise<void> {
  if (typeof value === 'boolean') {
    const box = cell.getByRole('checkbox');
    if ((await box.getAttribute('aria-checked')) !== String(value)) await cell.click();
    await expect(box).toHaveAttribute('aria-checked', String(value));
    return;
  }
  const control = await openCell(cell);
  for (const text of typeof value === 'string' ? [value] : value) {
    await control.fill(text);
    if (typeof value !== 'string') await control.press('Enter');
  }
  await control.press('Enter');
  await expect(control).toHaveCount(0);
}

/** Ends the edit of a row and waits until the values are saved and the rows were loaded again. */
export async function leaveRow(panel: Locator): Promise<void> {
  await panel.page().evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await expect(gridOf(panel)).toHaveAttribute('aria-busy', 'false');
}

/** Changes one cell like the form for a row did before: the rows are loaded again at the end. */
export async function editCell(panel: Locator, cell: Locator, value: CellInput): Promise<void> {
  await setCell(cell, value);
  await leaveRow(panel);
}

/** Adds a row with `New`. The title comes first, because its cell is open already. */
export async function addRow(
  panel: Locator,
  title: string,
  values: ReadonlyMap<string, CellInput> = new Map(),
): Promise<void> {
  await panel.getByRole('button', { name: 'New', exact: true }).click();
  const control = gridOf(panel).getByLabel('Edit Name', { exact: true });
  await expect(control).toBeFocused();
  await expect(control).toHaveValue('');
  await control.fill(title);
  await control.press('Enter');
  const row = gridOf(panel).locator('tbody tr').last();
  await expect(cellIn(row, 'Name')).toHaveText(title);
  for (const [column, value] of values) await setCell(cellIn(row, column), value);
  await leaveRow(panel);
}
