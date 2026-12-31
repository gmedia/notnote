import { expect } from '@playwright/test';
import type { Locator } from '@playwright/test';

/** Shared board locators and card assertions for board e2e specs. */

export const boardCardById = (board: Locator, rowId: string): Locator =>
  board.locator(`[data-testid="board-card"][data-row-id="${rowId}"]`);

export const boardColumnByLabel = (board: Locator, label: string): Locator =>
  board.locator(`[data-testid="board-column"][data-column-label="${label}"]`);

export const boardColumnCardTitles = (board: Locator, label: string): Locator =>
  boardColumnByLabel(board, label).getByTestId('board-card-title');

export async function expectBoardColumnCardTitles(
  board: Locator,
  label: string,
  titles: readonly string[],
): Promise<void> {
  await expect(boardColumnCardTitles(board, label)).toHaveText([...titles]);
}
