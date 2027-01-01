import type { DatabaseClient } from './database-client.js';

export const MAX_RELATION_LINKS = 100;

export interface RelationLink {
  readonly rowId: string;
  readonly title: string;
}

export interface RelationCellValue {
  readonly items: readonly RelationLink[];
  readonly hiddenCount: number;
}

export type RelationLimit = 'one' | 'many';

export interface RelationConfig {
  readonly dataSourceId: string;
  readonly limit: RelationLimit;
}

export type RelationToggleResult =
  | { readonly ok: true; readonly links: readonly RelationLink[] }
  | { readonly ok: false; readonly message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function relationConfigOf(config: unknown): RelationConfig | null {
  if (!isRecord(config)) return null;
  const dataSourceId = config['dataSourceId'];
  if (typeof dataSourceId !== 'string' || dataSourceId === '') return null;
  const limit = config['limit'];
  if (limit !== undefined && limit !== 'one' && limit !== 'many') return null;
  return { dataSourceId, limit: limit ?? 'many' };
}

export function relationValueOf(value: unknown): RelationCellValue {
  if (!isRecord(value)) return { items: [], hiddenCount: 0 };
  const rawItems = Array.isArray(value['items']) ? value['items'] : [];
  const items: RelationLink[] = [];
  for (const item of rawItems) {
    if (!isRecord(item)) continue;
    const rowId = item['rowId'];
    const title = item['title'];
    if (typeof rowId !== 'string' || rowId === '' || typeof title !== 'string') continue;
    items.push({ rowId, title });
  }
  const rawHidden = value['hiddenCount'];
  const hiddenCount =
    typeof rawHidden === 'number' && Number.isInteger(rawHidden) && rawHidden > 0 ? rawHidden : 0;
  return { items, hiddenCount };
}

export function relationLimitMax(limit: RelationLimit): number {
  return limit === 'one' ? 1 : MAX_RELATION_LINKS;
}

export function relationHiddenCount(stored: unknown): number {
  return relationValueOf(stored).hiddenCount;
}

export function relationAvailableLinks(limit: RelationLimit, hiddenCount: number): number {
  return Math.max(0, relationLimitMax(limit) - Math.max(0, hiddenCount));
}

export function relationLinkTitle(link: RelationLink): string {
  const title = link.title.trim();
  return title === '' ? 'Untitled' : title;
}

export function relationToggleLink(args: {
  readonly links: readonly RelationLink[];
  readonly picked: RelationLink;
  readonly limit: RelationLimit;
  readonly hiddenCount: number;
}): RelationToggleResult {
  const { links, picked, limit, hiddenCount } = args;
  if (links.some((link) => link.rowId === picked.rowId)) {
    return { ok: true, links: links.filter((link) => link.rowId !== picked.rowId) };
  }
  const max = relationLimitMax(limit);
  const hidden = Math.max(0, hiddenCount);
  if (limit === 'one') {
    if (hidden > 0) {
      return {
        ok: false,
        message: `At most ${max} link is allowed, including hidden links`,
      };
    }
    return { ok: true, links: [picked] };
  }
  if (links.length + hidden >= max) {
    return {
      ok: false,
      message: `At most ${max} links are allowed, including hidden links`,
    };
  }
  return { ok: true, links: [...links, picked] };
}

export function relationLinksEqual(
  a: readonly RelationLink[],
  b: readonly RelationLink[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((link, index) => link.rowId === b[index]?.rowId);
}

export type RelationEditorClient = Pick<DatabaseClient, 'listDatabases' | 'listRowsPage'>;
