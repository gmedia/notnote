import { relationValueOf } from './relation-model.js';

export const ROLLUP_FUNCTIONS = [
  'count',
  'count_values',
  'count_unique',
  'sum',
  'average',
  'min',
  'max',
  'percent_checked',
  'show_values',
] as const;

export type RollupFunction = (typeof ROLLUP_FUNCTIONS)[number];

export const ROLLUP_FUNCTION_LABELS: Readonly<Record<RollupFunction, string>> = {
  count: 'Count of linked rows',
  count_values: 'Count of values',
  count_unique: 'Count of unique values',
  sum: 'Sum',
  average: 'Average',
  min: 'Minimum',
  max: 'Maximum',
  percent_checked: 'Percent checked',
  show_values: 'Show values',
};

const EVERY_TARGET_TYPES: ReadonlySet<string> = new Set([
  'title',
  'text',
  'number',
  'checkbox',
  'select',
  'multi_select',
  'status',
  'date',
  'url',
  'email',
  'phone',
  'created_time',
  'last_edited_time',
]);
const COMPARABLE_TYPES: ReadonlySet<string> = new Set([
  'number',
  'date',
  'created_time',
  'last_edited_time',
]);

export function rollupFunctionsFor(type: string): readonly RollupFunction[] {
  if (!EVERY_TARGET_TYPES.has(type)) return [];
  const functions: RollupFunction[] = ['count', 'count_values', 'count_unique'];
  if (type === 'number') functions.push('sum', 'average');
  if (COMPARABLE_TYPES.has(type)) functions.push('min', 'max');
  if (type === 'checkbox') functions.push('percent_checked');
  functions.push('show_values');
  return functions;
}

export function rollupFunctionLabel(name: RollupFunction): string {
  return ROLLUP_FUNCTION_LABELS[name];
}

export interface RollupConfig {
  readonly relation: string;
  readonly property: string;
  readonly function: RollupFunction;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function rollupConfigOf(config: unknown): RollupConfig | null {
  if (!isRecord(config)) return null;
  const relation = config['relation'];
  const property = config['property'];
  const name = config['function'];
  const known = ROLLUP_FUNCTIONS.find((item) => item === name);
  if (typeof relation !== 'string' || relation === '') return null;
  if (typeof property !== 'string' || property === '') return null;
  if (known === undefined) return null;
  return { relation, property, function: known };
}

export function formulaConfigOf(config: unknown): { readonly expression: string } | null {
  if (!isRecord(config)) return null;
  const expression = config['expression'];
  return typeof expression === 'string' ? { expression } : null;
}

export interface FormattedValue {
  readonly text: string;
  /** Why there is no value, or null when there is one. */
  readonly reason: string | null;
}

const MISSING: FormattedValue = { text: '-', reason: 'No value to compute' };

function browserLocale(): string {
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    const language = navigator.language.trim();
    if (language !== '') return language;
  }
  return 'en-US';
}

function localeOf(locale: string | undefined): string {
  return locale === undefined || locale.trim() === '' ? browserLocale() : locale;
}

export function formatPlainNumber(value: number, locale?: string): string {
  if (!Number.isFinite(value)) return '';
  const language = localeOf(locale);
  const options: Intl.NumberFormatOptions = { maximumFractionDigits: 20, useGrouping: false };
  try {
    return new Intl.NumberFormat(language, options).format(value);
  } catch {
    return new Intl.NumberFormat('en-US', options).format(value);
  }
}

function dateOnly(value: string): Date | null {
  if (value.length !== 10) return null;
  const time = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(time)) return null;
  const parsed = new Date(time);
  return parsed.toISOString().slice(0, 10) === value ? parsed : null;
}

function parseTime(value: string): Date | null {
  if (!value.includes('T')) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time) : null;
}

export function formatDateOnly(value: string, locale?: string): string | null {
  const parsed = dateOnly(value);
  if (parsed === null) return null;
  const language = localeOf(locale);
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  };
  try {
    return new Intl.DateTimeFormat(language, options).format(parsed);
  } catch {
    return new Intl.DateTimeFormat('en-US', options).format(parsed);
  }
}

export function formatTimestamp(value: string, locale?: string): string | null {
  const parsed = parseTime(value);
  if (parsed === null) return null;
  const language = localeOf(locale);
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: 'UTC',
    timeZoneName: 'short',
  };
  try {
    return new Intl.DateTimeFormat(language, options).format(parsed);
  } catch {
    return new Intl.DateTimeFormat('en-US', options).format(parsed);
  }
}

export function formatReadableDate(value: string, locale?: string): string | null {
  if (value.length === 10) {
    const formatted = formatDateOnly(value, locale);
    if (formatted !== null) return formatted;
  }
  return formatTimestamp(value, locale);
}

export function formatTimeCell(value: unknown, locale?: string): FormattedValue {
  if (typeof value !== 'string' || value === '') {
    return { text: '-', reason: 'No time' };
  }
  const formatted = formatTimestamp(value, locale);
  if (formatted === null) {
    return { text: '-', reason: 'The time is not a valid timestamp' };
  }
  return { text: formatted, reason: null };
}

function computedListItemText(value: unknown, locale?: string): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return formatPlainNumber(value, locale);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return '';
}

export function formatRollupValue(value: unknown, locale?: string): FormattedValue {
  if (value === null || value === undefined) return MISSING;
  if (!isRecord(value)) return { text: '-', reason: 'The rollup value is not valid' };
  const type = value['type'];
  const payload = value['value'];
  if (type === 'number') {
    if (typeof payload === 'number' && Number.isFinite(payload)) {
      return { text: formatPlainNumber(payload, locale), reason: null };
    }
    return { text: '-', reason: 'The rollup has no valid number' };
  }
  if (type === 'date') {
    if (typeof payload === 'string' && payload !== '') {
      const formatted = formatReadableDate(payload, locale);
      if (formatted !== null) return { text: formatted, reason: null };
    }
    return { text: '-', reason: 'The rollup has no valid date' };
  }
  if (type === 'list') {
    if (!Array.isArray(payload)) {
      return { text: '-', reason: 'The rollup list is not valid' };
    }
    const parts = payload.map((item) => computedListItemText(item, locale)).filter((t) => t !== '');
    return { text: parts.join(', '), reason: null };
  }
  return { text: '-', reason: 'The rollup value is not valid' };
}

export function formulaErrorReason(code: string): string {
  switch (code) {
    case 'division_by_zero':
      return 'The formula divided by zero';
    case 'number_out_of_range':
      return 'The formula result is too large for a number';
    case 'invalid_argument':
      return 'A formula function received an invalid argument';
    case 'invalid_date':
      return 'The formula produced an invalid date';
    case 'invalid_value':
      return 'The formula used a value of the wrong type';
    case 'too_many_steps':
      return 'The formula needs too many steps';
    case 'invalid_formula':
      return 'The formula is not valid';
    default:
      return `The formula could not be computed (${code})`;
  }
}

export function formatFormulaValue(value: unknown, locale?: string): FormattedValue {
  if (value === null || value === undefined) return { text: '-', reason: 'No value' };
  if (!isRecord(value)) return { text: '-', reason: 'The formula value is not valid' };
  const type = value['type'];
  if (type === 'error') {
    const code = value['code'];
    const reason = formulaErrorReason(typeof code === 'string' ? code : 'unknown');
    return { text: `Error: ${reason}`, reason };
  }
  const payload = value['value'];
  if (type === 'number') {
    if (payload === null) return { text: '-', reason: 'No value' };
    if (typeof payload === 'number' && Number.isFinite(payload)) {
      return { text: formatPlainNumber(payload, locale), reason: null };
    }
    return { text: '-', reason: 'The formula value is not a valid number' };
  }
  if (type === 'text') {
    if (payload === null) return { text: '-', reason: 'No value' };
    if (typeof payload === 'string') return { text: payload, reason: null };
    return { text: '-', reason: 'The formula value is not valid text' };
  }
  if (type === 'checkbox') {
    if (typeof payload === 'boolean') return { text: payload ? 'true' : 'false', reason: null };
    return { text: '-', reason: 'The formula value is not a checkbox' };
  }
  if (type === 'date') {
    if (payload === null) return { text: '-', reason: 'No value' };
    if (typeof payload === 'string') {
      const formatted = formatReadableDate(payload, locale);
      if (formatted !== null) return { text: formatted, reason: null };
    }
    return { text: '-', reason: 'The formula value is not a valid date' };
  }
  if (type === 'list') {
    if (!Array.isArray(payload)) {
      return { text: '-', reason: 'The formula list is not valid' };
    }
    const parts = payload.filter((item): item is string => typeof item === 'string');
    return { text: parts.join(', '), reason: null };
  }
  return { text: '-', reason: 'The formula value is not valid' };
}

export function formatComputedValue(type: string, value: unknown, locale?: string): FormattedValue {
  if (type === 'rollup') return formatRollupValue(value, locale);
  if (type === 'formula') return formatFormulaValue(value, locale);
  if (type === 'created_time' || type === 'last_edited_time') {
    return formatTimeCell(value, locale);
  }
  if (typeof value === 'string') return { text: value, reason: null };
  if (typeof value === 'number') return { text: formatPlainNumber(value, locale), reason: null };
  if (typeof value === 'boolean') return { text: value ? 'true' : 'false', reason: null };
  return { text: '', reason: null };
}

export function formatRelationText(value: unknown, includeHidden = true): string {
  const relation = relationValueOf(value);
  const titles = relation.items.map(({ title }) => (title.trim() === '' ? 'Untitled' : title));
  const hidden = relation.hiddenCount > 0 && includeHidden ? `+${relation.hiddenCount} hidden` : '';
  if (titles.length === 0) return hidden;
  const joined = titles.join(', ');
  return hidden === '' ? joined : `${joined} ${hidden}`;
}
