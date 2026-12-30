export interface Cell {
  readonly x: number;
  readonly y: number;
}

/**
 * The cell that an arrow key moves to in a grid whose rows may be of different length, or `null` if
 * the key does not move. `cells` are in reading order.
 */
export function nextGridIndex(key: string, index: number, cells: readonly Cell[]): number | null {
  const from = cells[index];
  if (from === undefined) return null;
  if (key === 'ArrowRight') return Math.min(index + 1, cells.length - 1);
  if (key === 'ArrowLeft') return Math.max(index - 1, 0);
  if (key === 'Home') return 0;
  if (key === 'End') return cells.length - 1;
  if (key !== 'ArrowUp' && key !== 'ArrowDown') return null;
  const down = key === 'ArrowDown';
  const beyond = cells.filter((cell) => (down ? cell.y > from.y : cell.y < from.y));
  if (beyond.length === 0) return index;
  const rows = beyond.map((cell) => cell.y);
  const row = down ? Math.min(...rows) : Math.max(...rows);
  let best = index;
  let distance = Number.POSITIVE_INFINITY;
  cells.forEach((cell, at) => {
    if (cell.y !== row || Math.abs(cell.x - from.x) >= distance) return;
    best = at;
    distance = Math.abs(cell.x - from.x);
  });
  return best;
}
