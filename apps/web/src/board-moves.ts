import { cellDraftOf, emptyRowValues, readCellDraft } from './cell-value.js';
import type { CellDraft } from './cell-value.js';
import type { CellChange } from './cell-saves.js';
import type { DatabaseRowDto, DatabasePropertyDto } from './database-client.js';
import {
  UNGROUPED_COLUMN_KEY,
  boardColumnKeyForRow,
  boardValueForColumnKey,
} from './board-model.js';
import type { BoardRowLike } from './board-model.js';

export interface BoardColumnMoveArgs {
  readonly dataSourceId: string;
  readonly row: BoardRowLike;
  readonly groupBy: string;
  readonly groupType: string | undefined;
  readonly targetKey: string;
  readonly rowLabel: string;
}

/**
 * The cell save for moving one card to a board column, or `null` when the card is already there.
 * `CellSaves` shows `value` at once, sends requests of one row in order, and restores the last
 * saved value when the latest save fails.
 */
export function planBoardColumnMove(args: BoardColumnMoveArgs): CellChange | null {
  const { dataSourceId, row, groupBy, groupType, targetKey, rowLabel } = args;
  if (groupBy === '') return null;
  if (boardColumnKeyForRow(row, groupBy) === targetKey) return null;
  const value = boardValueForColumnKey(groupType, targetKey);
  const draft = cellDraftOf({ name: groupBy, type: groupType ?? 'text' }, value);
  return { dataSourceId, rowId: row.id, rowLabel, column: groupBy, value, draft };
}

export type BoardTitlePlan =
  | { readonly ok: true; readonly change: CellChange | null }
  | { readonly ok: false; readonly message: string };

/** Checks a typed card title before it is sent; invalid text stays with the caller. */
export function planBoardTitleSave(args: {
  readonly dataSourceId: string;
  readonly rowId: string;
  readonly titleName: string;
  readonly draftText: string;
  readonly storedTitle: unknown;
  readonly rowLabel: string;
}): BoardTitlePlan {
  const { dataSourceId, rowId, titleName, draftText, storedTitle, rowLabel } = args;
  const draft: CellDraft = { text: draftText, labels: [] };
  const result = readCellDraft({ name: titleName, type: 'title' }, draft, storedTitle);
  if (!result.ok) return { ok: false, message: result.message };
  if (!result.isChanged) return { ok: true, change: null };
  return {
    ok: true,
    change: { dataSourceId, rowId, rowLabel, column: titleName, value: result.value, draft },
  };
}

/** Values for a row added with `New` in a column: checkboxes default and the column's own value. */
export function boardNewRowValues(
  columns: readonly Pick<DatabasePropertyDto, 'name' | 'type'>[],
  groupBy: string,
  groupType: string | undefined,
  columnKey: string,
): Record<string, unknown> {
  const base = emptyRowValues(columns);
  if (groupBy === '') return base;
  const value = boardValueForColumnKey(groupType, columnKey);
  if (value === null) return base;
  if (columnKey === UNGROUPED_COLUMN_KEY) return base;
  return { ...base, [groupBy]: value };
}

/** Finds the stored title of a row for a title edit. */
export function boardStoredTitle(row: DatabaseRowDto, titleName: string | undefined): unknown {
  if (titleName === undefined || !Object.hasOwn(row.values, titleName)) return undefined;
  return row.values[titleName];
}
