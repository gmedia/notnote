export const DATABASE_COLUMN_TYPES = [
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
] as const;

export type DatabaseType = (typeof DATABASE_COLUMN_TYPES)[number];
export type RowValues = Record<string, unknown>;
export type RowFilterOpName =
  | 'eq'
  | 'neq'
  | 'contains'
  | 'not_contains'
  | 'starts_with'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'is_empty'
  | 'is_not_empty';

const TEXT_FILTER_OPS = [
  'eq',
  'neq',
  'contains',
  'not_contains',
  'starts_with',
  'is_empty',
  'is_not_empty',
] as const satisfies readonly RowFilterOpName[];
const SELECT_FILTER_OPS = [
  'eq',
  'neq',
  'is_empty',
  'is_not_empty',
] as const satisfies readonly RowFilterOpName[];
const ORDERED_FILTER_OPS = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_empty',
  'is_not_empty',
] as const satisfies readonly RowFilterOpName[];
const CHECKBOX_FILTER_OPS = ['eq', 'neq'] as const satisfies readonly RowFilterOpName[];
const MULTI_SELECT_FILTER_OPS = [
  'is_empty',
  'is_not_empty',
] as const satisfies readonly RowFilterOpName[];

const NUL = String.fromCharCode(0);
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function filterOpsForType(type: DatabaseType): readonly RowFilterOpName[] {
  if (
    type === 'title' ||
    type === 'text' ||
    type === 'url' ||
    type === 'email' ||
    type === 'phone'
  ) {
    return TEXT_FILTER_OPS;
  }
  if (type === 'select' || type === 'status') return SELECT_FILTER_OPS;
  if (type === 'number' || type === 'date') return ORDERED_FILTER_OPS;
  if (type === 'checkbox') return CHECKBOX_FILTER_OPS;
  return MULTI_SELECT_FILTER_OPS;
}

export function isEmptyFilterOp(op: string): boolean {
  return op === 'is_empty' || op === 'is_not_empty';
}

export function isSortableType(type: DatabaseType): boolean {
  return type === 'title' || type === 'text' || type === 'number';
}

function hasUnpairedSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function isCleanLength(v: unknown, min: number, max: number): v is string {
  return (
    typeof v === 'string' &&
    v.length >= min &&
    v.length <= max &&
    !v.includes(NUL) &&
    !hasUnpairedSurrogate(v)
  );
}

function isIsoCalendarDate(v: unknown): v is string {
  if (typeof v !== 'string' || !ISO_DATE_PATTERN.test(v)) return false;
  const t = Date.parse(v + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
}

function isValidUrl(v: unknown): v is string {
  if (!isCleanLength(v, 1, 2000)) return false;
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname.length > 0;
  } catch {
    return false;
  }
}

function isValidEmail(v: unknown): v is string {
  if (typeof v !== 'string' || v.length < 3 || v.length > 254 || hasUnpairedSurrogate(v)) {
    return false;
  }
  const at = v.indexOf('@');
  if (at <= 0 || at > 64 || at !== v.lastIndexOf('@') || at >= v.length - 1) return false;
  for (let i = 0; i < v.length; i += 1) {
    const code = v.charCodeAt(i);
    if (code < 32 || (code >= 127 && code <= 159) || v.charAt(i).trim() === '') return false;
  }
  return true;
}

function isValidPhone(v: unknown): v is string {
  if (typeof v !== 'string' || v.length < 3 || v.length > 32) return false;
  let digits = 0;
  for (let i = 0; i < v.length; i += 1) {
    const ch = v.charAt(i);
    if (!'0123456789+-() '.includes(ch)) return false;
    if (ch >= '0' && ch <= '9') digits += 1;
  }
  return digits >= 5;
}

export function parseMultiSelectDraft(
  raw: string,
):
  | { readonly ok: true; readonly items: string[] }
  | { readonly ok: false; readonly message: string } {
  const items = raw
    .split(',')
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  if (items.length > 20) return { ok: false, message: 'At most 20 values allowed' };
  for (const item of items) {
    if (item.length > 100) {
      return { ok: false, message: 'Each value must be at most 100 characters' };
    }
    if (!isCleanLength(item, 1, 100)) {
      return { ok: false, message: 'Values must be clean text without NUL characters' };
    }
  }
  if (new Set(items).size !== items.length) {
    return { ok: false, message: 'Duplicate values are not allowed' };
  }
  return { ok: true, items };
}

export function formatDraftInitialValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) {
    return value
      .map((item) => formatDraftInitialValue(item))
      .filter((item) => item !== '')
      .join(', ');
  }
  return '';
}

type DraftFailure = { readonly ok: false; readonly message: string };

function fail(name: string, reason: string): DraftFailure {
  return { ok: false, message: `${name}: ${reason}` };
}

export function buildRowValuesFromDraft(
  props: readonly { readonly name: string; readonly type: DatabaseType }[],
  drafts: ReadonlyMap<string, string | boolean>,
):
  | { readonly ok: true; readonly values: RowValues }
  | { readonly ok: false; readonly message: string } {
  const entries: Array<[string, unknown]> = [];
  for (const p of props) {
    const d = drafts.get(p.name);
    if (
      p.type !== 'title' &&
      p.type !== 'checkbox' &&
      (d === undefined || (typeof d === 'string' && d.trim() === ''))
    ) {
      continue;
    }
    switch (p.type) {
      case 'title': {
        if (typeof d !== 'string') return fail(p.name, 'Title is required');
        const clean = d.trim();
        if (!isCleanLength(clean, 1, 500)) return fail(p.name, 'Title must be 1-500 characters');
        entries.push([p.name, clean]);
        break;
      }
      case 'text': {
        if (!isCleanLength(d, 0, 20_000)) {
          return fail(p.name, 'Text must be at most 20000 clean characters');
        }
        entries.push([p.name, d]);
        break;
      }
      case 'number': {
        if (typeof d !== 'string' || d.trim() === '') {
          return fail(p.name, 'Must be a finite number');
        }
        const n = Number(d);
        if (!Number.isFinite(n)) return fail(p.name, 'Must be a finite number');
        entries.push([p.name, n]);
        break;
      }
      case 'checkbox': {
        entries.push([p.name, d === true]);
        break;
      }
      case 'select':
      case 'status': {
        if (typeof d !== 'string') return fail(p.name, 'Label must be 1-100 characters');
        const label = d.trim();
        if (!isCleanLength(label, 1, 100)) return fail(p.name, 'Label must be 1-100 characters');
        entries.push([p.name, label]);
        break;
      }
      case 'multi_select': {
        const raw = typeof d === 'string' ? d : '';
        const parsed = parseMultiSelectDraft(raw);
        if (!parsed.ok) return { ok: false, message: `${p.name}: ${parsed.message}` };
        if (parsed.items.length > 0) entries.push([p.name, parsed.items]);
        break;
      }
      case 'date': {
        if (!isIsoCalendarDate(d)) return fail(p.name, 'Invalid date');
        entries.push([p.name, d]);
        break;
      }
      case 'url': {
        if (!isValidUrl(d)) return fail(p.name, 'Invalid URL (must be http or https)');
        entries.push([p.name, d]);
        break;
      }
      case 'email': {
        if (!isValidEmail(d)) return fail(p.name, 'Invalid email');
        entries.push([p.name, d]);
        break;
      }
      case 'phone': {
        if (!isValidPhone(d)) {
          return fail(p.name, 'Invalid phone (3-32 allowed characters, at least 5 digits)');
        }
        entries.push([p.name, d]);
        break;
      }
    }
  }
  return { ok: true, values: Object.fromEntries(entries) };
}
