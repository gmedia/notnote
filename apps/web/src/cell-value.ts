import { isReadOnlyColumnType } from './add-column-model.js';
import { bulkValuesFor } from './bulk-rows.js';
import type { DatabaseRowDto } from './database-client.js';
import { imageUrl } from './editor/links.js';
import { filterControlValue } from './filter-operators.js';
import {
  relationConfigOf,
  relationLimitMax,
  relationLinksEqual,
  relationValueOf,
} from './relation-model.js';
import type { RelationLink } from './relation-model.js';
import { initialEditDrafts } from './row-edit-model.js';
import type { RowEditProperty } from './row-edit-model.js';

/** What was typed in a cell. Options use `labels` and relations use `links`. */
export interface CellDraft {
  readonly text: string;
  readonly labels: readonly string[];
  readonly links?: readonly RelationLink[] | undefined;
}

export type CellValueResult =
  | {
      readonly ok: true;
      readonly value: unknown;
      readonly isChanged: boolean;
      /** What to show before the server answer arrives, when it differs from the sent value. */
      readonly shownValue?: unknown;
    }
  | { readonly ok: false; readonly message: string };

const MAX_LABELS = 20;
const MAX_LABEL_LENGTH = 200;
const MAX_LENGTHS: ReadonlyMap<string, number> = new Map([
  ['title', 500],
  ['text', 20_000],
  ['url', 2000],
]);

export function hasOptions(type: string): boolean {
  return type === 'select' || type === 'status' || type === 'multi_select';
}

function labelsOf(value: unknown): readonly string[] {
  const items: readonly unknown[] = Array.isArray(value) ? value : [value];
  return items.filter((item): item is string => typeof item === 'string' && item !== '');
}

export function cellDraftOf(column: RowEditProperty, value: unknown): CellDraft {
  if (column.type === 'relation') {
    return { text: '', labels: [], links: relationValueOf(value).items };
  }
  if (hasOptions(column.type)) return { text: '', labels: labelsOf(value) };
  const values = Object.fromEntries([[column.name, value]]);
  const text = initialEditDrafts({ values }, [column]).get(column.name);
  return { text: typeof text === 'string' ? text : '', labels: [] };
}

export function isSameDraft(a: CellDraft, b: CellDraft): boolean {
  if (a.text !== b.text || JSON.stringify(a.labels) !== JSON.stringify(b.labels)) return false;
  return relationLinksEqual(a.links ?? [], b.links ?? []);
}

export function draftText({ text, labels, links }: CellDraft): string {
  const shownLinks = (links ?? []).map((link) => link.title);
  return [...labels, ...shownLinks, ...(text.trim() === '' ? [] : [text])].join(', ');
}

function isEmail(value: string): boolean {
  const at = value.indexOf('@');
  if (value.length > 254 || at < 1 || at > 64 || at === value.length - 1) return false;
  return at === value.lastIndexOf('@') && !/\s/.test(value);
}

function isPhone(value: string): boolean {
  const characters = [...value];
  if (value.length > 32 || !characters.every((char) => '0123456789+-() '.includes(char))) {
    return false;
  }
  return characters.filter((char) => char >= '0' && char <= '9').length >= 5;
}

/** Why the API would refuse the value, or null. */
function findProblem(type: string, value: unknown): string | null {
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
    return 'has too many digits to be saved exactly';
  }
  if (typeof value !== 'string') return null;
  const max = MAX_LENGTHS.get(type);
  if (max !== undefined && value.length > max) return `must have at most ${max} characters`;
  if (type === 'date' && filterControlValue('date', value) === '') return 'must be a complete date';
  if (type === 'url' && imageUrl(value) === null) {
    return 'must be an address that starts with http:// or https://';
  }
  if (type === 'email' && !isEmail(value)) return 'must be an email address';
  if (type === 'phone' && !isPhone(value)) {
    return 'must be a phone number: at least 5 digits, and only +, -, ( ) and spaces between them';
  }
  return null;
}

function readLabels({ type, name }: RowEditProperty, labels: readonly string[]): CellValueResult {
  if (labels.length > MAX_LABELS) {
    return { ok: false, message: `Row ${name} must have at most ${MAX_LABELS} options` };
  }
  if (labels.some((label) => label.length > MAX_LABEL_LENGTH)) {
    const message = `Row ${name} must have options of at most ${MAX_LABEL_LENGTH} characters`;
    return { ok: false, message };
  }
  const value = type === 'multi_select' ? labels : labels[0];
  return { ok: true, value: labels.length === 0 ? null : value, isChanged: true };
}

function readRelationDraft(
  { name, config }: RowEditProperty,
  draft: CellDraft,
  stored: unknown,
): CellValueResult {
  const links = draft.links ?? [];
  const seen = new Set<string>();
  for (const link of links) {
    if (link.rowId === '') return { ok: false, message: `Row ${name} has an empty row ID` };
    if (seen.has(link.rowId)) {
      return { ok: false, message: `Row ${name} has the same row more than once` };
    }
    seen.add(link.rowId);
  }
  const storedValue = relationValueOf(stored);
  const limit = relationConfigOf(config)?.limit ?? 'many';
  const max = relationLimitMax(limit);
  if (links.length + storedValue.hiddenCount > max) {
    return { ok: false, message: `Row ${name} takes at most ${max} links, with the hidden ones` };
  }
  if (relationLinksEqual(links, storedValue.items)) {
    return { ok: true, value: stored ?? null, isChanged: false };
  }
  return {
    ok: true,
    value: links.map((link) => link.rowId),
    isChanged: true,
    shownValue: {
      items: links.map((link) => ({ rowId: link.rowId, title: link.title })),
      hiddenCount: storedValue.hiddenCount,
    },
  };
}

/** Reads a draft for the API. An empty draft removes the value, which is `null` in a request. */
export function readCellDraft(
  column: RowEditProperty,
  draft: CellDraft,
  stored: unknown,
): CellValueResult {
  if (isSameDraft(draft, cellDraftOf(column, stored))) {
    return { ok: true, value: stored ?? null, isChanged: false };
  }
  if (isReadOnlyColumnType(column.type)) {
    return { ok: false, message: `Row ${column.name} cannot be changed` };
  }
  if (column.type === 'relation') return readRelationDraft(column, draft, stored);
  if (hasOptions(column.type)) return readLabels(column, draft.labels);
  const built = bulkValuesFor(column, draft.text);
  if (!built.ok) return built;
  const value = built.values[column.name] ?? null;
  const problem = findProblem(column.type, value);
  if (problem !== null) return { ok: false, message: `Row ${column.name} ${problem}` };
  const isEmptyAlready = value === null && (stored ?? '') === '';
  return { ok: true, value, isChanged: !isEmptyAlready && value !== stored };
}

/** The address behind a cell. Only `http:`, `https:`, `mailto:` and `tel:` are possible. */
export function cellLink(type: string, value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (type === 'url') return imageUrl(value);
  if (type === 'email' && isEmail(value)) {
    return `mailto:${value.split('@').map(encodeURIComponent).join('@')}`;
  }
  if (type === 'phone' && isPhone(value)) {
    const digits = [...value].filter((char) => char >= '0' && char <= '9').join('');
    return `tel:${value.trim().startsWith('+') ? '+' : ''}${digits}`;
  }
  return null;
}

/** The labels that the loaded rows use. Options that only the column config has are not in it. */
export function columnOptions(
  rows: readonly Pick<DatabaseRowDto, 'values'>[],
  name: string,
  chosen: readonly string[],
): readonly string[] {
  const used = rows.flatMap(({ values }) =>
    Object.hasOwn(values, name) ? labelsOf(values[name]) : [],
  );
  return [...new Set([...used, ...chosen])].sort((a, b) => a.localeCompare(b));
}

export interface OptionItem {
  readonly label: string;
  readonly isNew: boolean;
}

/** The options that contain the typed text, and the text itself unless it is an option. */
export function searchOptions(options: readonly string[], typed: string): readonly OptionItem[] {
  const text = typed.trim();
  const lower = text.toLowerCase();
  const found = options.filter((label) => label.toLowerCase().includes(lower));
  const items = found.map((label) => ({ label, isNew: false }));
  const exact = items.filter(({ label }) => label === text);
  const others = items.filter(({ label }) => label !== text);
  const isKnown = text === '' || exact.length > 0;
  return [...exact, ...others, ...(isKnown ? [] : [{ label: text, isNew: true }])];
}

/** A new row is empty, but a checkbox always has a value. */
export function emptyRowValues(columns: readonly RowEditProperty[]): Record<string, unknown> {
  return Object.fromEntries(
    columns.filter(({ type }) => type === 'checkbox').map(({ name }) => [name, false]),
  );
}
