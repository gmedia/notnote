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

const TEXT_OPS: readonly RowFilterOpName[] = [
  'eq',
  'neq',
  'contains',
  'not_contains',
  'starts_with',
  'is_empty',
  'is_not_empty',
];
const SELECT_OPS: readonly RowFilterOpName[] = ['eq', 'neq', 'is_empty', 'is_not_empty'];
const NUMBER_OPS: readonly RowFilterOpName[] = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_empty',
  'is_not_empty',
];
const CHECKBOX_OPS: readonly RowFilterOpName[] = ['eq', 'neq'];
const MULTI_SELECT_OPS: readonly RowFilterOpName[] = ['is_empty', 'is_not_empty'];

const OPS_BY_TYPE: Record<DatabaseType, readonly RowFilterOpName[]> = {
  title: TEXT_OPS,
  text: TEXT_OPS,
  url: TEXT_OPS,
  email: TEXT_OPS,
  phone: TEXT_OPS,
  select: SELECT_OPS,
  status: SELECT_OPS,
  number: NUMBER_OPS,
  date: NUMBER_OPS,
  checkbox: CHECKBOX_OPS,
  multi_select: MULTI_SELECT_OPS,
};

export function filterOpsForType(type: DatabaseType): readonly RowFilterOpName[] {
  return OPS_BY_TYPE[type];
}

export function isSortableType(type: DatabaseType): boolean {
  return type === 'title' || type === 'text' || type === 'number';
}

export function isEmptyFilterOp(op: string): boolean {
  return op === 'is_empty' || op === 'is_not_empty';
}

export function filterParamsMessage(filterProp: string, op: string, value: string): string | null {
  return filterProp !== '' && op === 'starts_with' && value.trim() === ''
    ? 'Filter value must not be empty for starts_with'
    : null;
}

export function shouldApplyAsyncResult(
  scopeRefCurrent: string,
  capturedScope: string,
  mounted: boolean,
): boolean {
  return mounted && scopeRefCurrent === capturedScope;
}

export type PanelErrorChannel = 'create' | 'row' | 'filter' | 'list';
type PanelErrorKey = `${PanelErrorChannel}Error`;
export type PanelErrorState = Record<PanelErrorKey, string | null>;
export type PanelErrorEvent = { type: PanelErrorChannel; message: string | null };
export const INITIAL_PANEL_ERRORS: PanelErrorState = {
  createError: null,
  rowError: null,
  filterError: null,
  listError: null,
};

export function reducePanelErrors(state: PanelErrorState, event: PanelErrorEvent): PanelErrorState {
  const key = `${event.type}Error` as PanelErrorKey;
  if (state[key] === event.message) return state;
  const next = { ...state };
  next[key] = event.message;
  return next;
}

export type TableLoadChannel = 'list' | 'filter';
export type TableLoadDecisionInput = {
  readonly scopeMatches: boolean;
  readonly isLatestTableLoad: boolean;
  readonly isLatestFilter: boolean;
  readonly channel: TableLoadChannel;
};

export function tableLoadDecision(input: TableLoadDecisionInput): {
  readonly writeRows: boolean;
  readonly writeError: boolean;
} {
  if (input.channel === 'filter') {
    const ownsFilter = input.scopeMatches && input.isLatestFilter;
    return { writeRows: ownsFilter && input.isLatestTableLoad, writeError: ownsFilter };
  }
  const ownsList = input.scopeMatches && input.isLatestTableLoad;
  return { writeRows: ownsList, writeError: ownsList };
}

const NUL = String.fromCharCode(0);

function hasLoneSurrogate(s: string): boolean {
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

function isCleanString(v: unknown, min: number, max: number): v is string {
  if (typeof v !== 'string') return false;
  return v.length >= min && v.length <= max && !v.includes(NUL) && !hasLoneSurrogate(v);
}

function isIsoCalendarDate(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(v + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
}

function isValidUrl(v: string): boolean {
  if (!isCleanString(v, 1, 2000)) return false;
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname.length > 0;
  } catch {
    return false;
  }
}

function isValidEmail(v: string): boolean {
  if (!isCleanString(v, 3, 254)) return false;
  const at = v.indexOf('@');
  if (at <= 0 || at > 64 || at !== v.lastIndexOf('@') || at >= v.length - 1) return false;
  for (let i = 0; i < v.length; i += 1) {
    const code = v.charCodeAt(i);
    if (code < 32 || (code >= 127 && code <= 159) || v.charAt(i).trim() === '') return false;
  }
  return true;
}

function isValidPhone(v: string): boolean {
  if (!isCleanString(v, 3, 32)) return false;
  let digits = 0;
  for (let i = 0; i < v.length; i += 1) {
    const ch = v.charAt(i);
    if (!'0123456789+-() '.includes(ch)) return false;
    if (ch >= '0' && ch <= '9') digits += 1;
  }
  return digits >= 5;
}

type Err = { readonly ok: false; readonly message: string };
const fail = (message: string): Err => ({ ok: false, message });
const DIRECT_RULES = new Map<string, (s: string) => boolean>([
  ['text', (s) => isCleanString(s, 0, 20_000)],
  ['date', isIsoCalendarDate],
  ['url', isValidUrl],
  ['email', isValidEmail],
  ['phone', isValidPhone],
]);

export function parseMultiSelectDraft(
  draft: string,
): { readonly ok: true; readonly items: string[] } | Err {
  const items = draft
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t !== '');
  if (items.length > 20) return fail('Multi-select allows at most 20 items');
  if (items.some((item) => !isCleanString(item, 1, 100))) {
    return fail('Each multi-select item must be 1..100 characters without NUL');
  }
  if (new Set(items).size !== items.length) return fail('Duplicate multi-select item');
  return { ok: true, items };
}

export function buildRowValuesFromDraft(
  props: readonly { readonly name: string; readonly type: DatabaseType }[],
  drafts: ReadonlyMap<string, string | boolean>,
): { readonly ok: true; readonly values: RowValues } | Err {
  const entries: Array<[string, unknown]> = [];
  for (const p of props) {
    const d = drafts.get(p.name);
    const name = `Row ${p.name}`;
    if (p.type === 'checkbox') {
      entries.push([p.name, d === true]);
    } else if (p.type === 'title') {
      const title = typeof d === 'string' ? d.trim() : '';
      if (!isCleanString(title, 1, 500)) return fail(`${name} must be 1..500 characters`);
      entries.push([p.name, title]);
    } else if (d === undefined || (typeof d === 'string' && d.trim() === '')) continue;
    else if (typeof d !== 'string') return fail(`${name} must be text`);
    else if (p.type === 'number') {
      if (!Number.isFinite(Number(d))) return fail(`${name} must be a finite number`);
      entries.push([p.name, Number(d)]);
    } else if (p.type === 'select' || p.type === 'status') {
      if (!isCleanString(d.trim(), 1, 100)) return fail(`${name} label must be 1..100 characters`);
      entries.push([p.name, d.trim()]);
    } else if (p.type === 'multi_select') {
      const parsed = parseMultiSelectDraft(d);
      if (!parsed.ok) return fail(`${name}: ${parsed.message}`);
      if (parsed.items.length > 0) entries.push([p.name, parsed.items]);
    } else {
      const rule = DIRECT_RULES.get(p.type);
      if (rule === undefined || !rule(d)) return fail(`${name} has an invalid ${p.type} value`);
      entries.push([p.name, d]);
    }
  }
  return { ok: true, values: Object.fromEntries(entries) };
}
