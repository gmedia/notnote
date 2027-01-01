import { planView } from './active-view.js';
import { changeFilter, changeLines, changeRowsSource } from './column-edit.js';
import {
  changeOptionControls,
  changeOptionLines,
  changeOptionRowsSource,
} from './property-config.js';
import type { OptionChange } from './property-config.js';
import type { ColumnChange } from './column-edit.js';
import { renderCellValue } from './database-client.js';
import { formatCellValue } from './number-format.js';
import { optionLabelsFor } from './property-config.js';
import type { OptionLabelView } from './property-config.js';
import type {
  DatabasePropertyConfigDto,
  DatabasePropertyDto,
  DatabaseViewConfigDto,
  DatabaseViewDto,
  DatabaseViewFilterDto,
  DatabaseViewLayoutDto,
  DatabaseViewSortDto,
} from './database-client.js';
import { operatorNeedsValue } from './filter-operators.js';
import type { RowsSource } from './rows-source.js';
import { controlsToViewConfig } from './saved-view-model.js';
import type { ViewControlOptions, ViewControls } from './saved-view-model.js';
import { NO_LINES, viewConfigToLines } from './view-lines.js';
import type { ViewLines } from './view-lines.js';

export const PLAIN_TAB_ID = '';
export type ViewLayoutType = 'table' | 'board' | 'list';
export const GROUPABLE_LAYOUT_TYPES = new Set(['select', 'status', 'checkbox']);

export const MIN_COLUMN_WIDTH = 60;
export const MAX_COLUMN_WIDTH = 1000;
export const DEFAULT_COLUMN_WIDTH = 160;
export const COLUMN_WIDTH_STEP = 20;

export interface ViewLayout {
  type: ViewLayoutType;
  groupBy?: string | undefined;
  hidden: readonly string[];
  widths: Readonly<Record<string, number>>;
  wrap?: boolean | undefined;
}

export interface ViewDraft {
  filter: ViewControls;
  lines: ViewLines;
  source: RowsSource;
  layout: ViewLayout;
}

type FilterSorts = Pick<DatabaseViewConfigDto, 'filters' | 'sorts'>;

export type NamedColumn = {
  name: string;
  type: string;
  config?: DatabasePropertyConfigDto | undefined;
};

export const EMPTY_FILTER_CONTROLS: ViewControls = {
  filterProp: '',
  op: 'eq',
  value: '',
  sortProp: '',
  order: 'asc',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isViewLayoutType(value: unknown): value is ViewLayoutType {
  return value === 'table' || value === 'board' || value === 'list';
}

const groupField = (type: ViewLayoutType, groupBy: string | undefined) =>
  type === 'board' && groupBy !== undefined && groupBy !== '' ? { groupBy } : {};
const wrapField = (wrap: boolean | undefined) => (wrap === undefined ? {} : { wrap });
const packLayout = (l: ViewLayout) => ({
  type: l.type,
  ...groupField(l.type, l.groupBy),
  hidden: l.hidden,
  widths: l.widths,
  ...wrapField(l.wrap),
});

export function normalizeLayout(raw: unknown) {
  const record = isRecord(raw) ? raw : {};
  const type = isViewLayoutType(record['type']) ? record['type'] : 'table';
  const rawGroup = record['groupBy'];
  const groupBy = typeof rawGroup === 'string' && rawGroup !== '' ? rawGroup : undefined;
  const rawHidden = record['hidden'];
  const hidden = Array.isArray(rawHidden)
    ? [...new Set(rawHidden.filter((item) => typeof item === 'string'))]
    : [];
  const widths: Record<string, number> = {};
  if (isRecord(record['widths'])) {
    for (const [k, v] of Object.entries(record['widths'])) {
      if (typeof v === 'number' && Number.isFinite(v)) widths[k] = v;
    }
  }
  const wrap = typeof record['wrap'] === 'boolean' ? record['wrap'] : undefined;
  return packLayout({ type, hidden, widths, groupBy, wrap });
}

/** Drops names that are no longer columns, never hides the title, and clamps widths. */
export function cleanLayoutForColumns(layout: ViewLayout, columns: readonly NamedColumn[]) {
  const types = new Map(columns.map((c) => [c.name, c.type] as const));
  const hidden = [...new Set(layout.hidden)].filter(
    (n) => types.get(n) !== undefined && types.get(n) !== 'title',
  );
  const widths: Record<string, number> = {};
  for (const [k, w] of Object.entries(layout.widths))
    if (types.has(k)) widths[k] = clampColumnWidth(w);
  return packLayout({ ...layout, hidden, widths });
}

/** Layout body for the API; empty parts are omitted so a plain table stays `{ type: 'table' }`. */
export function layoutToDto(layout: ViewLayout) {
  const widths = Object.fromEntries(
    Object.entries(layout.widths).map(([name, width]) => [name, clampColumnWidth(width)]),
  );
  return {
    type: layout.type,
    ...groupField(layout.type, layout.groupBy),
    ...(layout.hidden.length > 0 ? { hidden: [...layout.hidden] } : {}),
    ...(Object.keys(widths).length > 0 ? { widths } : {}),
    ...wrapField(layout.wrap),
  };
}

export function clampColumnWidth(width: number) {
  return Number.isFinite(width)
    ? Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, Math.round(width)))
    : DEFAULT_COLUMN_WIDTH;
}

export function resizeWidthBy(current: number | undefined, delta: number) {
  return clampColumnWidth((current ?? DEFAULT_COLUMN_WIDTH) + delta);
}

export function columnWidthStyle(width: number | undefined) {
  return width === undefined ? undefined : { width, minWidth: width, maxWidth: width };
}

export function visibleColumnsFor<T extends NamedColumn>(
  columns: readonly T[],
  hidden: readonly string[],
) {
  return columns.filter((c) => c.type === 'title' || !hidden.includes(c.name));
}

type ListValueItem = {
  column: string;
  text: string;
  labels?: readonly OptionLabelView[];
};

/** One line of a list layout: the title and up to three non-empty values of visible columns. */
export function listItemForRow(
  row: { values: Record<string, unknown> },
  visibleColumns: readonly NamedColumn[],
  titleName: string | undefined,
) {
  const title = titleName === undefined ? '' : renderCellValue(row.values[titleName]);
  const values: ListValueItem[] = [];
  for (const column of visibleColumns) {
    if (column.name === titleName) continue;
    const raw = row.values[column.name];
    const text = formatCellValue(column.type, column.config, raw);
    if (text === '') continue;
    const labels = optionLabelsFor(column, raw);
    values.push({ column: column.name, text, ...(labels.length === 0 ? {} : { labels }) });
    if (values.length === 3) break;
  }
  return { title, values };
}

/** Explains why a view cannot be shown at all, or null when its layout is supported. */
export function viewLayoutIssue(view: DatabaseViewDto, columns: readonly NamedColumn[]) {
  const raw = view.config.layout;
  if (raw === undefined) return null;
  if (!isViewLayoutType(raw.type))
    return `The layout "${String(raw.type)}" of this view cannot be shown here.`;
  if (raw.type !== 'board') return null;
  const groupBy = raw.groupBy;
  if (typeof groupBy !== 'string' || groupBy === '')
    return 'This board view has no group column to group by.';
  const column = columns.find((item) => item.name === groupBy);
  if (column === undefined)
    return `The group column "${groupBy}" of this view was deleted or does not exist.`;
  if (!GROUPABLE_LAYOUT_TYPES.has(column.type))
    return `The group column "${groupBy}" cannot group a board (it needs select, status, or checkbox).`;
  return null;
}

export function sameFiltersSorts(a: FilterSorts, b: FilterSorts) {
  const key = (fs: FilterSorts) =>
    JSON.stringify([
      fs.filters.map((f) => [f.prop, f.op, operatorNeedsValue(f.op) ? (f.value ?? '') : '']),
      fs.sorts.map((s) => [s.prop, s.order]),
    ]);
  return key(a) === key(b);
}

export function sameLayout(a: ViewLayout, b: ViewLayout) {
  if (a.type !== b.type || Boolean(a.wrap) !== Boolean(b.wrap)) return false;
  const groupA = a.type === 'board' ? (a.groupBy ?? '') : '';
  const groupB = b.type === 'board' ? (b.groupBy ?? '') : '';
  if (groupA !== groupB) return false;
  if ([...a.hidden].sort().join('\u0000') !== [...b.hidden].sort().join('\u0000')) return false;
  const keysA = Object.keys(a.widths);
  return (
    Object.keys(b.widths).length === keysA.length && keysA.every((k) => a.widths[k] === b.widths[k])
  );
}

/** The filters and sorts that the current controls or applied view represent for saving and dirty checks. */
export function currentFiltersSorts(
  args: Pick<ViewSettingsSnapshot, 'filter' | 'linesConfig' | 'view'>,
) {
  return args.linesConfig ?? args.view?.config ?? controlsToViewConfig(args.filter);
}

export interface ViewSettingsSnapshot {
  filter: ViewControls;
  linesConfig: DatabaseViewConfigDto | null;
  view: DatabaseViewDto | undefined;
  layout: ViewLayout;
}

/** True when no filter, sort or layout setting changed between two snapshots. */
export function sameViewSettings(a: ViewSettingsSnapshot, b: ViewSettingsSnapshot) {
  return (
    sameFiltersSorts(currentFiltersSorts(a), currentFiltersSorts(b)) &&
    sameLayout(a.layout, b.layout)
  );
}

export function isViewDirty(
  args: ViewSettingsSnapshot & {
    saved: DatabaseViewDto;
    columns: readonly NamedColumn[];
  },
) {
  const saved = cleanLayoutForColumns(normalizeLayout(args.saved.config.layout), args.columns);
  return (
    !sameFiltersSorts(currentFiltersSorts(args), args.saved.config) ||
    !sameLayout(cleanLayoutForColumns(args.layout, args.columns), saved)
  );
}

/** Builds the controls, lines, row source and layout that opening a view applies. */
export function defaultViewDraft(
  view: DatabaseViewDto,
  columns: readonly DatabasePropertyDto[],
  options: ViewControlOptions,
) {
  const plan = planView(view.config, options, columns);
  const opened = viewConfigToLines(view.config, columns);
  const filter = plan.way === 'controls' ? plan.controls : { ...EMPTY_FILTER_CONTROLS };
  const lines = plan.way === 'server' && opened.ok ? opened.lines : NO_LINES;
  const source = plan.way === 'controls' ? { params: plan.params } : { view };
  const layout = cleanLayoutForColumns(normalizeLayout(view.config.layout), columns);
  return { filter, lines, source, layout };
}

export function putViewDraft(
  drafts: ReadonlyMap<string, ViewDraft>,
  key: string,
  draft: ViewDraft,
) {
  return new Map(drafts).set(key, draft);
}

export function forgetViewDraft(drafts: ReadonlyMap<string, ViewDraft>, key: string) {
  if (!drafts.has(key)) return drafts;
  const next = new Map(drafts);
  next.delete(key);
  return next;
}
export function changeLayoutColumns(layout: ViewLayout, change: ColumnChange) {
  const to = change.to;
  const groupBy = layout.groupBy === change.from ? (to ?? undefined) : layout.groupBy;
  const widths = Object.fromEntries(
    Object.entries(layout.widths).flatMap(([name, w]) =>
      name === change.from ? (to === null ? [] : [[to, w]]) : [[name, w]],
    ),
  );
  const hidden =
    to === null
      ? layout.hidden.filter((name) => name !== change.from)
      : layout.hidden.map((name) => (name === change.from ? to : name));
  return packLayout({ ...layout, groupBy, hidden, widths });
}

/** Follows an option rename in session drafts. */
export function changeViewDraftOptions(draft: ViewDraft, change: OptionChange): ViewDraft {
  return {
    filter: changeOptionControls(draft.filter, change),
    lines: changeOptionLines(draft.lines, change),
    source: changeOptionRowsSource(draft.source, change),
    layout: draft.layout,
  };
}

/** Follows a column rename in session drafts. */
export function changeViewDraft(draft: ViewDraft, change: ColumnChange) {
  return {
    filter: changeFilter(draft.filter, change),
    lines: changeLines(draft.lines, draft.source, change),
    source: changeRowsSource(draft.source, change),
    layout: changeLayoutColumns(draft.layout, change),
  };
}

function rememberedTabStorageKey(workspaceId: string, dataSourceId: string) {
  return `notnote:view-tab:${btoa(workspaceId)}.${btoa(dataSourceId)}`;
}

export function readRememberedTabId(
  storage: Pick<Storage, 'getItem'> | undefined,
  workspaceId: string,
  dataSourceId: string,
) {
  if (storage === undefined) return PLAIN_TAB_ID;
  try {
    const encoded = storage.getItem(rememberedTabStorageKey(workspaceId, dataSourceId));
    return encoded === null ? PLAIN_TAB_ID : atob(encoded);
  } catch {
    return PLAIN_TAB_ID;
  }
}

/** Stores only the (encoded) view ID per database; the plain table removes the entry. */
export function writeRememberedTabId(
  storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined,
  workspaceId: string,
  dataSourceId: string,
  viewId: string,
) {
  if (storage === undefined) return;
  try {
    const key = rememberedTabStorageKey(workspaceId, dataSourceId);
    if (viewId === PLAIN_TAB_ID) storage.removeItem(key);
    else storage.setItem(key, btoa(viewId));
  } catch {
    // A browser that blocks storage still uses tabs for this session.
  }
}
