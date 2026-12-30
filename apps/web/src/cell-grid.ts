export const HEAD_ROW = 'head';
export const SELECTION_STOP = 'selection';
export const ACTIONS_STOP = 'actions';

/** A place in the grid that can have the focus. A database may have a column called `actions`. */
export interface GridStop {
  readonly rowId: string;
  readonly stop: string;
}

export function columnStop(name: string): string {
  return `column:${name}`;
}

function clamp(index: number, count: number): number {
  return Math.min(Math.max(index, 0), count - 1);
}

/** The stop after a key, or null if the key does not move the focus. Nothing wraps around. */
export function moveInGrid(
  rowIds: readonly string[],
  stops: readonly string[],
  from: GridStop,
  key: string,
  toGridEdge = false,
): GridStop | null {
  const row = rowIds.indexOf(from.rowId);
  const column = stops.indexOf(from.stop);
  if (row === -1 || column === -1) return null;
  const lastRow = rowIds.length - 1;
  const lastColumn = stops.length - 1;
  const targets = new Map<string, readonly [number, number]>([
    ['Home', [toGridEdge ? 0 : row, 0]],
    ['End', [toGridEdge ? lastRow : row, lastColumn]],
    ...(toGridEdge
      ? []
      : ([
          ['ArrowLeft', [row, column - 1]],
          ['ArrowRight', [row, column + 1]],
          ['ArrowUp', [row - 1, column]],
          ['ArrowDown', [row + 1, column]],
        ] as const)),
  ]);
  const target = targets.get(key);
  if (target === undefined) return null;
  const rowId = rowIds[target[0]];
  const stop = stops[target[1]];
  if (rowId === undefined || stop === undefined) return null;
  return rowId === from.rowId && stop === from.stop ? null : { rowId, stop };
}

/** The cell that Tab goes to. After the last cell of a row comes the first one of the next row. */
export function stepCell(
  rowIds: readonly string[],
  stops: readonly string[],
  from: GridStop,
  step: 1 | -1,
): GridStop | null {
  const row = rowIds.indexOf(from.rowId);
  const column = stops.indexOf(from.stop);
  if (row === -1 || column === -1) return null;
  const index = row * stops.length + column + step;
  const rowId = rowIds[Math.floor(index / stops.length)];
  const stop = stops[index % stops.length];
  return rowId === undefined || stop === undefined ? null : { rowId, stop };
}

/** Keeps the one tab stop of the grid on a cell that exists. `rowIndex` is where its row was. */
export function findTabStop(
  rowIds: readonly string[],
  stops: readonly string[],
  wanted: GridStop | null,
  rowIndex: number,
): GridStop | null {
  const first = stops.find((stop) => stop !== SELECTION_STOP) ?? stops[0];
  if (first === undefined || rowIds.length === 0) return null;
  const stop = wanted !== null && stops.includes(wanted.stop) ? wanted.stop : first;
  const isShown = wanted !== null && rowIds.includes(wanted.rowId);
  const rowId = isShown ? wanted.rowId : rowIds[clamp(rowIndex, rowIds.length)];
  return rowId === undefined ? null : { rowId, stop };
}
