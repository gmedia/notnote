import { renderCellValue } from './database-client.js';
import type { DatabasePropertyConfigDto } from './database-client.js';
import { formatCellValue } from './number-format.js';
import { optionLabelsFor } from './property-config.js';
import type { OptionLabelView } from './property-config.js';

export type BoardRowLike = {
  readonly id: string;
  readonly values: Record<string, unknown>;
};

export type BoardColumn<T extends BoardRowLike = BoardRowLike> = {
  readonly key: string;
  readonly label: string;
  readonly rows: readonly T[];
};

export const UNGROUPED_COLUMN_KEY = '__ungrouped__';
export const NO_VALUE_LABEL = 'No value';
export const MAX_CARD_VALUES = 4;

const BOARD_CANDIDATE_TYPES: ReadonlySet<string> = new Set(['select', 'status', 'text', 'title']);

export type GroupCandidate = { readonly name: string; readonly type: string };

export type BoardPropertyLike = {
  readonly name: string;
  readonly type: string;
  readonly config?: unknown;
};

const BOARD_GROUP_TYPES = ['select', 'status', 'text'] as const;

function groupLabelForValue(value: unknown): string | null {
  if (typeof value === 'string') return value.trim().length > 0 ? value : null;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value === 'boolean') return String(value);
  return null;
}

export function groupRowsForBoard<T extends BoardRowLike>(
  rows: readonly T[],
  groupProp: string,
): readonly BoardColumn<T>[] {
  const groups = new Map<string, { label: string; rows: T[] }>();
  const ungrouped: T[] = [];
  for (const row of rows) {
    const raw: unknown = Object.hasOwn(row.values, groupProp) ? row.values[groupProp] : undefined;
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
  const named: BoardColumn<T>[] = [];
  for (const [key, group] of groups) {
    named.push({ key, label: group.label, rows: group.rows });
  }
  named.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  if (ungrouped.length === 0) return named;
  return [...named, { key: UNGROUPED_COLUMN_KEY, label: 'Ungrouped', rows: ungrouped }];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function boardCandidatesFor(
  props: readonly { readonly name: string; readonly type: string }[],
  boardRows: readonly BoardRowLike[],
): GroupCandidate[] {
  const out: GroupCandidate[] = [];
  const known = new Set<string>();
  for (const p of props) {
    if (known.has(p.name)) continue;
    known.add(p.name);
    if (BOARD_CANDIDATE_TYPES.has(p.type)) {
      out.push({ name: p.name, type: p.type });
    }
  }
  for (const row of boardRows) {
    for (const key of Object.keys(row.values)) {
      if (known.has(key)) continue;
      known.add(key);
      out.push({ name: key, type: 'text' });
    }
  }
  return out;
}

/** Group names for the picker and the chosen group column, following the view's groupBy. */
export function boardGroupSelection(
  properties: readonly BoardPropertyLike[],
  boardRows: readonly BoardRowLike[],
  layoutGroupBy: string | undefined,
): { readonly names: readonly string[]; readonly groupBy: string } {
  const candidates = boardCandidatesFor(properties, boardRows);
  const baseGroupNames = candidates.map(({ name }) => name);
  const extraGroup =
    layoutGroupBy === undefined ? undefined : properties.find((p) => p.name === layoutGroupBy);
  const names =
    extraGroup !== undefined && !baseGroupNames.includes(extraGroup.name)
      ? [...baseGroupNames, extraGroup.name]
      : baseGroupNames;
  const pickedGroupProp = pickBoardGroupProperty(candidates);
  const fallbackGroupProp = pickedGroupProp !== '' ? pickedGroupProp : (baseGroupNames[0] ?? '');
  const groupBy =
    layoutGroupBy !== undefined && names.includes(layoutGroupBy)
      ? layoutGroupBy
      : fallbackGroupProp;
  return { names, groupBy };
}

function isBoardOptionName(value: unknown): value is string {
  return typeof value === 'string' && groupLabelForValue(value) !== null;
}

/** Options in the order the API gave them, or checkbox values when the column is a checkbox. */
export function boardOptionNames(
  property: BoardPropertyLike | undefined,
  groupBy: string,
): readonly string[] {
  if (property === undefined || property.name !== groupBy) return [];
  const config = property.config;
  if (isRecord(config) && Array.isArray(config['options'])) {
    const names = config['options'].flatMap((item: unknown) =>
      isRecord(item) && isBoardOptionName(item['name']) ? [item['name']] : [],
    );
    return [...new Set(names)];
  }
  if (property.type === 'checkbox') return ['false', 'true'];
  return [];
}

export interface BoardColumnsOptions {
  readonly optionNames?: readonly string[];
  readonly ungroupedLabel?: string;
  readonly alwaysShowUngrouped?: boolean;
}

/**
 * Columns in option order first, then other values in codepoint order, then `No value` last.
 * Option columns are included even when empty so cards can be dropped or added into them.
 */
export function buildBoardColumns<T extends BoardRowLike>(
  rows: readonly T[],
  groupBy: string,
  options: BoardColumnsOptions = {},
): readonly BoardColumn<T>[] {
  const grouped = groupRowsForBoard(rows, groupBy);
  const byKey = new Map(grouped.map((column) => [column.key, column] as const));
  const ungrouped: readonly T[] = byKey.get(UNGROUPED_COLUMN_KEY)?.rows ?? [];
  byKey.delete(UNGROUPED_COLUMN_KEY);
  const ungroupedLabel = options.ungroupedLabel ?? NO_VALUE_LABEL;
  const alwaysShowUngrouped = options.alwaysShowUngrouped ?? true;

  const ordered: BoardColumn<T>[] = [];
  const used = new Set<string>();
  for (const label of options.optionNames ?? []) {
    if (!isBoardOptionName(label)) continue;
    const key = 'v:' + label;
    if (used.has(key)) continue;
    used.add(key);
    ordered.push({ key, label, rows: byKey.get(key)?.rows ?? [] });
  }
  const rest = [...byKey.values()]
    .filter((column) => !used.has(column.key))
    .sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  ordered.push(...rest);
  if (ungrouped.length > 0 || (alwaysShowUngrouped && groupBy !== '')) {
    ordered.push({ key: UNGROUPED_COLUMN_KEY, label: ungroupedLabel, rows: ungrouped });
  }
  return ordered;
}

/** The value written to the group column for a target column of a board. */
export function boardValueForColumnKey(groupType: string | undefined, columnKey: string): unknown {
  if (columnKey === UNGROUPED_COLUMN_KEY) {
    if (groupType === 'checkbox') return false;
    if (groupType === 'title') return '';
    return null;
  }
  if (columnKey.startsWith('v:')) {
    const label = columnKey.slice(2);
    if (groupType === 'checkbox') return label === 'true';
    if (groupType === 'number') {
      const numeric = Number(label);
      return label.trim() !== '' && Number.isFinite(numeric) ? numeric : null;
    }
    return label;
  }
  return null;
}

/** The column key of a row's current group value. */
export function boardColumnKeyForRow(row: BoardRowLike, groupBy: string): string {
  const raw = Object.hasOwn(row.values, groupBy) ? row.values[groupBy] : undefined;
  const label = groupLabelForValue(raw);
  return label === null ? UNGROUPED_COLUMN_KEY : 'v:' + label;
}

/** Title and up to four non-empty values of visible columns for one card. */
export function boardCardItemForRow(
  row: BoardRowLike,
  visibleColumns: readonly BoardValueColumn[],
  titleName: string | undefined,
) {
  const title = titleName === undefined ? '' : renderCellValue(row.values[titleName]);
  const values: Array<{
    readonly column: string;
    readonly text: string;
    readonly labels?: readonly OptionLabelView[];
  }> = [];
  for (const column of visibleColumns) {
    if (column.name === titleName) continue;
    const raw = row.values[column.name];
    const text = formatCellValue(column.type, column.config, raw);
    if (text === '') continue;
    const labels = optionLabelsFor(column, raw);
    values.push({ column: column.name, text, ...(labels.length === 0 ? {} : { labels }) });
    if (values.length === MAX_CARD_VALUES) break;
  }
  return { title, values };
}

export type BoardValueColumn = {
  readonly name: string;
  readonly type: string;
  readonly config?: DatabasePropertyConfigDto | undefined;
};

export function pickBoardGroupProperty(
  properties: readonly { readonly name: string; readonly type: string }[],
): string {
  for (const type of BOARD_GROUP_TYPES) {
    const found = properties.find((p) => p.type === type);
    if (found !== undefined) return found.name;
  }
  return '';
}
