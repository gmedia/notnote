export type BoardRowLike = {
  readonly id: string;
  readonly values: Record<string, unknown>;
};

export type BoardColumn = {
  readonly key: string;
  readonly label: string;
  readonly rows: readonly BoardRowLike[];
};

const BOARD_GROUP_TYPES = ['select', 'status', 'text'] as const;

function groupLabelForValue(value: unknown): string | null {
  if (typeof value === 'string') return value.trim().length > 0 ? value : null;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value === 'boolean') return String(value);
  return null;
}

export function groupRowsForBoard(
  rows: readonly BoardRowLike[],
  groupProp: string,
): readonly BoardColumn[] {
  const groups = new Map<string, { label: string; rows: BoardRowLike[] }>();
  const ungrouped: BoardRowLike[] = [];
  for (const row of rows) {
    const raw: unknown = Object.prototype.hasOwnProperty.call(row.values, groupProp)
      ? row.values[groupProp]
      : undefined;
    const label = groupLabelForValue(raw);
    if (label === null) {
      ungrouped.push(row);
      continue;
    }
    const key = 'v:' + label;
    const existing = groups.get(key);
    if (existing === undefined) groups.set(key, { label, rows: [row] });
    else existing.rows.push(row);
  }
  const named: BoardColumn[] = [];
  for (const [key, group] of groups) {
    named.push({ key, label: group.label, rows: group.rows });
  }
  named.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  if (ungrouped.length === 0) return named;
  return [...named, { key: '__ungrouped__', label: 'Ungrouped', rows: ungrouped }];
}

export function pickBoardGroupProperty(
  properties: readonly { readonly name: string; readonly type: string }[],
): string {
  for (const type of BOARD_GROUP_TYPES) {
    const found = properties.find((p) => p.type === type);
    if (found !== undefined) return found.name;
  }
  return '';
}
