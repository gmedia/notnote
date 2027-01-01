import type {
  DatabasePropertyConfigDto,
  DatabasePropertyDto,
  DatabaseRowDto,
  DatabaseViewConfigDto,
  DatabaseViewDto,
  RowFilterParams,
} from './database-client.js';
import type { RowsSource } from './rows-source.js';
import type { ViewControls } from './saved-view-model.js';
import type { ViewLines } from './view-lines.js';

export const OPTION_COLORS = [
  'default',
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
] as const;
export type OptionColor = (typeof OPTION_COLORS)[number];

export const OPTION_COLOR_PALETTE = [
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
] as const;

export const OPTION_COLOR_LABELS: Readonly<Record<OptionColor, string>> = {
  default: 'Default',
  gray: 'Gray',
  brown: 'Brown',
  orange: 'Orange',
  yellow: 'Yellow',
  green: 'Green',
  blue: 'Blue',
  purple: 'Purple',
  pink: 'Pink',
  red: 'Red',
};

export const OPTION_TYPES = ['select', 'status', 'multi_select'] as const;

export const NUMBER_FORMATS = [
  'plain',
  'integer',
  'decimal2',
  'percent',
  'idr',
  'usd',
  'eur',
] as const;
export type NumberFormat = (typeof NUMBER_FORMATS)[number];

export const NUMBER_FORMAT_LABELS: Readonly<Record<NumberFormat, string>> = {
  plain: 'Plain',
  integer: 'Integer',
  decimal2: '2 decimals',
  percent: 'Percent',
  idr: 'IDR',
  usd: 'USD',
  eur: 'EUR',
};

export const MAX_PROPERTY_OPTIONS = 200;
const MAX_OPTION_NAME_LENGTH = 200;

export interface PropertyOption {
  readonly name: string;
  readonly color: OptionColor;
}

export interface OptionLabelView {
  readonly name: string;
  readonly color: OptionColor;
}

export interface OptionRename {
  readonly from: string;
  readonly to: string;
}

export interface OptionChange {
  readonly propertyName: string;
  readonly renames: readonly OptionRename[];
  readonly removed: readonly string[];
}

export interface OptionDraftItem {
  readonly key: string;
  readonly originalName: string | null;
  readonly name: string;
  readonly color: OptionColor;
}

export interface OptionsPlan {
  readonly config: { readonly options: readonly PropertyOption[] };
  readonly renames: readonly OptionRename[];
  readonly removed: readonly string[];
}

export type OptionsPlanResult =
  | { readonly ok: true; readonly plan: OptionsPlan }
  | { readonly ok: false; readonly message: string };

export type PropertyLike = {
  readonly type: string;
  readonly config?: DatabasePropertyConfigDto | undefined;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isOptionColor(value: unknown): value is OptionColor {
  return typeof value === 'string' && OPTION_COLORS.some((color) => color === value);
}

export function isNumberFormat(value: unknown): value is NumberFormat {
  return typeof value === 'string' && NUMBER_FORMATS.some((format) => format === value);
}

export function isOptionType(type: string): boolean {
  return OPTION_TYPES.some((optionType) => optionType === type);
}

function hasUnpairedSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Why an option name would be refused, or null when it is valid. */
export function optionNameProblem(name: string): string | null {
  if (name.trim() === '') return 'must not be empty';
  if (name.length > MAX_OPTION_NAME_LENGTH) {
    return `must have at most ${MAX_OPTION_NAME_LENGTH} characters`;
  }
  if (name.includes(String.fromCharCode(0))) return 'must not contain a NUL character';
  if (hasUnpairedSurrogate(name)) return 'must not contain an unpaired surrogate';
  return null;
}

/** The options stored in a column config, in display order. */
export function propertyOptions(property: Pick<PropertyLike, 'config'>): readonly PropertyOption[] {
  const raw = property.config?.options;
  if (!Array.isArray(raw)) return [];
  const options: PropertyOption[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const name = item['name'];
    if (typeof name !== 'string' || name === '' || seen.has(name)) continue;
    seen.add(name);
    options.push({ name, color: isOptionColor(item['color']) ? item['color'] : 'default' });
  }
  return options;
}

export function optionColorOf(property: Pick<PropertyLike, 'config'>, name: string): OptionColor {
  for (const option of propertyOptions(property)) {
    if (option.name === name) return option.color;
  }
  return 'default';
}

export function optionValueLabels(value: unknown): readonly string[] {
  const items: readonly unknown[] = Array.isArray(value) ? value : [value];
  return items.filter((item): item is string => typeof item === 'string' && item !== '');
}

export function optionLabelsFor(
  property: PropertyLike,
  value: unknown,
): readonly OptionLabelView[] {
  if (!isOptionType(property.type)) return [];
  const labels = optionValueLabels(value);
  if (labels.length === 0) return [];
  const colors = new Map<string, OptionColor>();
  for (const option of propertyOptions(property)) colors.set(option.name, option.color);
  return labels.map((name) => ({ name, color: colors.get(name) ?? 'default' }));
}

/** The next color of the list, after the last colored option. */
export function nextOptionColor(options: readonly { readonly color: OptionColor }[]): OptionColor {
  for (let index = options.length - 1; index >= 0; index -= 1) {
    const color = options[index]?.color;
    const at = OPTION_COLOR_PALETTE.findIndex((known) => known === color);
    if (at !== -1) {
      return OPTION_COLOR_PALETTE[(at + 1) % OPTION_COLOR_PALETTE.length] ?? 'gray';
    }
  }
  return OPTION_COLOR_PALETTE[0];
}

/** Gives the named options that still have the default color a color of the list in turn. */
export function colorNewOptions(
  options: readonly PropertyOption[],
  newNames: readonly string[],
): readonly PropertyOption[] {
  const wanted = new Set(newNames);
  const result: PropertyOption[] = [];
  const seen = new Set<string>();
  for (const option of options) {
    seen.add(option.name);
    if (wanted.has(option.name) && option.color === 'default') {
      result.push({ name: option.name, color: nextOptionColor(result) });
    } else {
      result.push(option);
    }
  }
  for (const name of newNames) {
    if (seen.has(name)) continue;
    seen.add(name);
    result.push({ name, color: nextOptionColor(result) });
  }
  return result;
}

export function draftItemsFromProperty(
  property: Pick<PropertyLike, 'config'>,
): readonly OptionDraftItem[] {
  return propertyOptions(property).map((option, index) => ({
    key: `original:${index}:${option.name}`,
    originalName: option.name,
    name: option.name,
    color: option.color,
  }));
}

export function planOptionsChange(
  original: readonly PropertyOption[],
  items: readonly OptionDraftItem[],
): OptionsPlanResult {
  if (items.length > MAX_PROPERTY_OPTIONS) {
    return { ok: false, message: `A column can have at most ${MAX_PROPERTY_OPTIONS} options` };
  }
  const names = new Set<string>();
  const options: PropertyOption[] = [];
  for (const [index, item] of items.entries()) {
    const problem = optionNameProblem(item.name);
    if (problem !== null) return { ok: false, message: `Option ${index + 1} name ${problem}` };
    if (names.has(item.name)) {
      return { ok: false, message: `Option name "${item.name}" is used twice` };
    }
    if (!isOptionColor(item.color)) return { ok: false, message: 'Unknown option color' };
    names.add(item.name);
    options.push({ name: item.name, color: item.color });
  }
  const originalNames = new Set(original.map((option) => option.name));
  const renames: OptionRename[] = [];
  for (const item of items) {
    if (item.originalName === null || item.originalName === item.name) continue;
    if (!originalNames.has(item.originalName)) {
      return { ok: false, message: `The option "${item.originalName}" no longer exists` };
    }
    renames.push({ from: item.originalName, to: item.name });
  }
  const renamedFrom = new Set(renames.map((rename) => rename.from));
  const renamedTo = new Set(renames.map((rename) => rename.to));
  if (renamedTo.size !== renames.length) {
    return { ok: false, message: 'Two options cannot get the same name' };
  }
  for (const rename of renames) {
    if (originalNames.has(rename.to) && !renamedFrom.has(rename.to)) {
      return {
        ok: false,
        message: `The name "${rename.to}" belongs to another option that keeps it`,
      };
    }
  }
  const removed = [...originalNames].filter((name) => !renamedFrom.has(name) && !names.has(name));
  return { ok: true, plan: { config: { options }, renames, removed } };
}

export function optionUsageCounts(
  rows: readonly Pick<DatabaseRowDto, 'values'>[],
  propertyName: string,
  optionNames: readonly string[],
): ReadonlyMap<string, number> {
  const wanted = new Set(optionNames);
  const counts = new Map<string, number>(optionNames.map((name) => [name, 0] as const));
  for (const row of rows) {
    if (!Object.hasOwn(row.values, propertyName)) continue;
    const seen = new Set<string>();
    for (const label of optionValueLabels(row.values[propertyName])) {
      if (!wanted.has(label) || seen.has(label)) continue;
      seen.add(label);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
  }
  return counts;
}

function countText(count: number): string {
  return `${count} ${count === 1 ? 'row' : 'rows'}`;
}

/** Says which options the shown rows use and what removing them does. */
export function usedRemovalMessage(
  optionNames: readonly string[],
  counts: ReadonlyMap<string, number>,
): string {
  const used = optionNames.map(
    (name) => `"${name}" is used by ${countText(counts.get(name) ?? 0)}`,
  );
  const multiple = optionNames.length > 1;
  const joined =
    used.length <= 1
      ? (used[0] ?? '')
      : `${used.slice(0, -1).join(', ')} and ${used[used.length - 1] ?? ''}`;
  const subject = optionNames.map((name) => `"${name}"`).join(', ');
  return `${joined}. Removing ${subject} takes ${multiple ? 'them' : 'it'} out of every row, also rows that are not shown. This cannot be undone.`;
}

export function hiddenUsageRemovalMessage(optionNames: readonly string[]): string {
  const subject = optionNames.map((name) => `"${name}"`).join(', ');
  const multiple = optionNames.length > 1;
  return `Rows that are not shown still use ${subject}. Removing ${multiple ? 'them' : 'it'} takes ${multiple ? 'them' : 'it'} out of every row, also rows that are not shown. This cannot be undone.`;
}

function transformOptionValue(
  value: unknown,
  renames: ReadonlyMap<string, string>,
  removed: ReadonlySet<string>,
): unknown {
  if (typeof value === 'string') {
    if (removed.has(value)) return null;
    return renames.get(value) ?? value;
  }
  if (!Array.isArray(value)) return value;
  let changed = false;
  const next: unknown[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      next.push(item);
      continue;
    }
    if (removed.has(item)) {
      changed = true;
      continue;
    }
    const renamed = renames.get(item) ?? item;
    if (renamed !== item) changed = true;
    next.push(renamed);
  }
  return changed ? next : value;
}

export function changeOptionRows(
  rows: readonly DatabaseRowDto[],
  change: OptionChange,
): readonly DatabaseRowDto[] {
  if (change.renames.length === 0 && change.removed.length === 0) return rows;
  const renames = new Map(change.renames.map((rename) => [rename.from, rename.to] as const));
  const removed = new Set(change.removed);
  return rows.map((row) => {
    if (!Object.hasOwn(row.values, change.propertyName)) return row;
    const current = row.values[change.propertyName];
    const next = transformOptionValue(current, renames, removed);
    if (next === current) return row;
    const values = { ...row.values };
    if (next === null) delete values[change.propertyName];
    else values[change.propertyName] = next;
    return { ...row, values };
  });
}

function renameValue(
  value: string | undefined,
  renames: ReadonlyMap<string, string>,
): string | undefined {
  if (value === undefined) return undefined;
  return renames.get(value) ?? value;
}

export function changeOptionFilter<T extends RowFilterParams>(params: T, change: OptionChange): T {
  if (params.filterProp !== change.propertyName || change.renames.length === 0) return params;
  const renames = new Map(change.renames.map((rename) => [rename.from, rename.to] as const));
  const nextValue = renameValue(params.value, renames);
  if (nextValue === undefined || nextValue === params.value) return params;
  return { ...params, value: nextValue };
}

export function changeOptionLines(lines: ViewLines, change: OptionChange): ViewLines {
  if (change.renames.length === 0) return lines;
  const renames = new Map(change.renames.map((rename) => [rename.from, rename.to] as const));
  let changed = false;
  const filters = lines.filters.map((line) => {
    if (line.prop !== change.propertyName) return line;
    const value = renames.get(line.value);
    if (value === undefined) return line;
    changed = true;
    return { ...line, value };
  });
  return changed ? { ...lines, filters } : lines;
}

export function changeOptionConfig(
  config: DatabaseViewConfigDto,
  change: OptionChange,
): DatabaseViewConfigDto {
  if (change.renames.length === 0) return config;
  const renames = new Map(change.renames.map((rename) => [rename.from, rename.to] as const));
  let changed = false;
  const filters = config.filters.map((filter) => {
    if (filter.prop !== change.propertyName || filter.value === undefined) return filter;
    const value = renames.get(filter.value);
    if (value === undefined) return filter;
    changed = true;
    return { ...filter, value };
  });
  return changed ? { ...config, filters } : config;
}

export function changeOptionView(view: DatabaseViewDto, change: OptionChange): DatabaseViewDto {
  const config = changeOptionConfig(view.config, change);
  return config === view.config ? view : { ...view, config };
}

export function changeOptionViews(
  views: readonly DatabaseViewDto[],
  change: OptionChange,
): readonly DatabaseViewDto[] {
  if (change.renames.length === 0) return views;
  let changed = false;
  const next = views.map((view) => {
    const updated = changeOptionView(view, change);
    if (updated !== view) changed = true;
    return updated;
  });
  return changed ? next : views;
}

export function changeOptionRowsSource<T extends RowsSource>(source: T, change: OptionChange): T {
  const { params, view, query } = source;
  const nextParams = params === undefined ? undefined : changeOptionFilter(params, change);
  const nextView = view === undefined ? undefined : changeOptionView(view, change);
  const nextQuery = query === undefined ? undefined : changeOptionConfig(query, change);
  const paramsChanged = nextParams !== undefined && nextParams !== params;
  const viewChanged = nextView !== undefined && nextView !== view;
  const queryChanged = nextQuery !== undefined && nextQuery !== query;
  if (!paramsChanged && !viewChanged && !queryChanged) return source;
  return {
    ...source,
    ...(paramsChanged ? { params: nextParams } : {}),
    ...(viewChanged ? { view: nextView } : {}),
    ...(queryChanged ? { query: nextQuery } : {}),
  };
}

export function changeOptionControls(controls: ViewControls, change: OptionChange): ViewControls {
  return changeOptionFilter(controls, change);
}

export function configForNumberFormat(format: NumberFormat): { readonly format: NumberFormat } {
  return { format };
}

export function updatePropertyInList(
  properties: readonly DatabasePropertyDto[],
  updated: DatabasePropertyDto,
): readonly DatabasePropertyDto[] {
  return properties.map((property) => (property.name === updated.name ? updated : property));
}

export function moveOptionDraftItem(
  items: readonly OptionDraftItem[],
  index: number,
  direction: 'up' | 'down',
): readonly OptionDraftItem[] {
  const item = items[index];
  const target = direction === 'up' ? index - 1 : index + 1;
  const neighbor = items[target];
  if (item === undefined || neighbor === undefined) return items;
  const next = [...items];
  next[index] = neighbor;
  next[target] = item;
  return next;
}
