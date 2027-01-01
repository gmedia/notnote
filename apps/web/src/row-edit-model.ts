export type RowEditDraft = string | boolean;

export interface RowEditProperty {
  readonly name: string;
  readonly type: string;
  readonly config?: Readonly<Record<string, unknown>> | undefined;
}

export interface RowEditSource {
  readonly values: Record<string, unknown>;
}

export type BuildUpdateValuesResult =
  | { readonly ok: true; readonly values: Record<string, unknown> }
  | { readonly ok: false; readonly message: string };

export function initialEditDrafts(
  row: RowEditSource,
  props: readonly RowEditProperty[],
): Map<string, RowEditDraft> {
  const drafts = new Map<string, RowEditDraft>();
  for (const p of props) {
    const value = Object.hasOwn(row.values, p.name) ? row.values[p.name] : undefined;
    if (p.type === 'checkbox') {
      drafts.set(p.name, value === true);
    } else if (p.type === 'multi_select' || Array.isArray(value)) {
      if (Array.isArray(value)) {
        drafts.set(p.name, value.map((item) => String(item)).join(', '));
      } else if (typeof value === 'string') {
        drafts.set(p.name, value);
      } else {
        drafts.set(p.name, '');
      }
    } else if (typeof value === 'string') {
      drafts.set(p.name, value);
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      drafts.set(p.name, String(value));
    } else {
      drafts.set(p.name, '');
    }
  }
  return drafts;
}

function parseMultiSelect(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const label = part.trim();
    if (label === '' || seen.has(label)) continue;
    seen.add(label);
    out.push(label);
  }
  return out;
}

export function findClearError(
  row: RowEditSource,
  props: readonly RowEditProperty[],
  drafts: ReadonlyMap<string, RowEditDraft>,
): string | null {
  const stored = initialEditDrafts(row, props);
  for (const p of props) {
    if (['title', 'checkbox', 'text', 'multi_select'].includes(p.type)) continue;
    const before = stored.get(p.name);
    const draft = drafts.get(p.name);
    if (typeof before !== 'string' || before.trim() === '') continue;
    if (typeof draft === 'string' && draft.trim() === '') {
      return `Row ${p.name} cannot be cleared; enter a value or cancel`;
    }
  }
  return null;
}

export function buildUpdateValues(
  props: readonly RowEditProperty[],
  drafts: ReadonlyMap<string, RowEditDraft>,
): BuildUpdateValuesResult {
  const entries: [string, unknown][] = [];
  for (const p of props) {
    const draft = drafts.get(p.name);
    if (p.type === 'checkbox') {
      entries.push([p.name, draft === true]);
      continue;
    }
    const raw = typeof draft === 'string' ? draft : '';
    if (p.type === 'title') {
      const trimmed = raw.trim();
      if (trimmed === '') return { ok: false, message: `Row ${p.name} must not be empty` };
      entries.push([p.name, trimmed]);
      continue;
    }
    if (p.type === 'number') {
      const trimmed = raw.trim();
      if (trimmed === '') continue;
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) {
        return { ok: false, message: `Row ${p.name} must be a finite number` };
      }
      entries.push([p.name, parsed]);
      continue;
    }
    if (p.type === 'multi_select') {
      if (draft === undefined) continue;
      entries.push([p.name, parseMultiSelect(raw)]);
      continue;
    }
    if (p.type === 'text') {
      if (draft === undefined) continue;
      entries.push([p.name, raw]);
      continue;
    }
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    entries.push([p.name, trimmed]);
  }
  return { ok: true, values: Object.fromEntries(entries) };
}
