import type { PageDto } from './types.js';

/** A database that is shown inside a page. */
export interface PlacedDatabase {
  readonly dataSourceId: string;
  readonly title: string;
  readonly parentId: string;
}

interface TreeNodeBase {
  /** The ID of the page, or the data source ID of the database. */
  readonly id: string;
  readonly depth: number;
  readonly parentId: string | null;
  readonly hasChildren: boolean;
  readonly isExpanded: boolean;
}

export interface VisiblePageNode extends TreeNodeBase {
  readonly kind: 'page';
  readonly page: PageDto;
}

/** A leaf: the rows of a database are not in the tree. */
export interface VisibleDatabaseNode extends TreeNodeBase {
  readonly kind: 'database';
  readonly database: PlacedDatabase;
}

export type VisibleTreeNode = VisiblePageNode | VisibleDatabaseNode;

type StackFrame = {
  readonly depth: number;
  readonly structuralParentId: string | null;
} & (
  | { readonly kind: 'page'; readonly page: PageDto }
  | { readonly kind: 'database'; readonly database: PlacedDatabase }
);

/** A database row is a page, but it belongs to its table: search and links open it. */
export function treePages(pages: readonly PageDto[]): readonly PageDto[] {
  return pages.filter((page) => page.kind !== 'database_row');
}

/** The databases of a page follow its child pages. One whose page is not in the list is left out. */
export function flattenVisiblePages(
  all: readonly PageDto[],
  expandedIds: readonly string[],
  databases: readonly PlacedDatabase[] = [],
): readonly VisibleTreeNode[] {
  const pages = treePages(all);
  const childrenByParent = new Map<string, PageDto[]>();
  const idSet = new Set<string>();
  for (const page of pages) {
    idSet.add(page.id);
    if (page.parentId !== null) {
      const siblings = childrenByParent.get(page.parentId) ?? [];
      siblings.push(page);
      childrenByParent.set(page.parentId, siblings);
    }
  }

  const databasesByParent = new Map<string, PlacedDatabase[]>();
  for (const database of databases) {
    const siblings = databasesByParent.get(database.parentId) ?? [];
    siblings.push(database);
    databasesByParent.set(database.parentId, siblings);
  }

  const expandedSet = new Set(expandedIds);
  const visited = new Set<string>();
  const result: VisibleTreeNode[] = [];
  const stack: StackFrame[] = [];

  const drain = (): void => {
    while (stack.length > 0) {
      const frame = stack.pop();
      if (frame === undefined) break;
      const { depth, structuralParentId } = frame;
      if (frame.kind === 'database') {
        const { database } = frame;
        result.push({
          kind: 'database',
          id: database.dataSourceId,
          database,
          depth,
          parentId: structuralParentId,
          hasChildren: false,
          isExpanded: false,
        });
        continue;
      }
      const { page } = frame;
      const inside = databasesByParent.get(page.id) ?? [];
      const hasChildren = (childrenByParent.get(page.id)?.length ?? 0) + inside.length > 0;
      const isExpanded = hasChildren && expandedSet.has(page.id);
      result.push({
        kind: 'page',
        id: page.id,
        page,
        depth,
        parentId: structuralParentId,
        hasChildren,
        isExpanded,
      });
      if (isExpanded) {
        const place = { depth: depth + 1, structuralParentId: page.id };
        for (const database of inside.toReversed()) {
          stack.push({ kind: 'database', database, ...place });
        }
        const children = childrenByParent.get(page.id) ?? [];
        for (let i = children.length - 1; i >= 0; i -= 1) {
          const child = children[i];
          if (child !== undefined && !visited.has(child.id)) {
            visited.add(child.id);
            stack.push({ kind: 'page', page: child, ...place });
          }
        }
      }
    }
  };

  for (let i = pages.length - 1; i >= 0; i -= 1) {
    const page = pages[i];
    if (page !== undefined && (page.parentId === null || !idSet.has(page.parentId))) {
      visited.add(page.id);
      stack.push({ kind: 'page', page, depth: 0, structuralParentId: null });
    }
  }
  drain();

  const reachableFromRoots = new Set<string>();
  const reachQueue: PageDto[] = pages.filter(
    (page) => page.parentId === null || !idSet.has(page.parentId),
  );
  for (let cursor = 0; cursor < reachQueue.length; cursor += 1) {
    const current = reachQueue[cursor];
    if (current === undefined || reachableFromRoots.has(current.id)) continue;
    reachableFromRoots.add(current.id);
    for (const child of childrenByParent.get(current.id) ?? []) {
      if (!reachableFromRoots.has(child.id)) reachQueue.push(child);
    }
  }

  for (const page of pages) {
    if (!reachableFromRoots.has(page.id) && !visited.has(page.id)) {
      visited.add(page.id);
      stack.push({ kind: 'page', page, depth: 0, structuralParentId: null });
      drain();
    }
  }

  return result;
}

export function toggleExpanded(expandedIds: readonly string[], pageId: string): readonly string[] {
  return expandedIds.includes(pageId)
    ? expandedIds.filter((id) => id !== pageId)
    : [...expandedIds, pageId];
}

export function withExpanded(expandedIds: readonly string[], pageId: string): readonly string[] {
  return expandedIds.includes(pageId) ? expandedIds : [...expandedIds, pageId];
}

export function resolveFocusedId(
  visible: readonly VisibleTreeNode[],
  focusedId: string | null,
): string | null {
  if (visible.length === 0) return null;
  if (focusedId !== null && visible.some((node) => node.id === focusedId)) return focusedId;
  return visible[0]?.id ?? null;
}

export const TREE_NAVIGATION_KEYS = [
  'ArrowRight',
  'ArrowLeft',
  'ArrowUp',
  'ArrowDown',
  'Enter',
] as const;

export type TreeNavigationKey = (typeof TREE_NAVIGATION_KEYS)[number];

export function isTreeNavigationKey(key: string): key is TreeNavigationKey {
  return TREE_NAVIGATION_KEYS.some((candidate) => candidate === key);
}

export interface TreeKeyResult {
  readonly expandedIds: readonly string[];
  readonly focusedId: string | null;
  readonly selectedId: string | null;
  readonly handled: boolean;
}

export function reduceTreeKey(
  pages: readonly PageDto[],
  expandedIds: readonly string[],
  focusedId: string | null,
  selectedId: string | null,
  key: string,
  databases: readonly PlacedDatabase[] = [],
): TreeKeyResult {
  if (!isTreeNavigationKey(key)) {
    return { expandedIds, focusedId, selectedId, handled: false };
  }
  const visible = flattenVisiblePages(pages, expandedIds, databases);
  const effectiveId = resolveFocusedId(visible, focusedId);
  const index = visible.findIndex((node) => node.id === effectiveId);
  const node = visible[index];
  if (node === undefined) {
    return { expandedIds, focusedId: effectiveId, selectedId, handled: true };
  }

  switch (key) {
    case 'ArrowDown': {
      const nextId = visible[Math.min(index + 1, visible.length - 1)]?.id ?? effectiveId;
      return { expandedIds, focusedId: nextId, selectedId, handled: true };
    }
    case 'ArrowUp': {
      const prevId = visible[Math.max(index - 1, 0)]?.id ?? effectiveId;
      return { expandedIds, focusedId: prevId, selectedId, handled: true };
    }
    case 'ArrowRight': {
      if (!node.hasChildren) {
        return { expandedIds, focusedId: effectiveId, selectedId, handled: true };
      }
      if (!node.isExpanded) {
        return {
          expandedIds: withExpanded(expandedIds, node.id),
          focusedId: node.id,
          selectedId,
          handled: true,
        };
      }
      return {
        expandedIds,
        focusedId: visible[index + 1]?.id ?? effectiveId,
        selectedId,
        handled: true,
      };
    }
    case 'ArrowLeft': {
      if (node.hasChildren && node.isExpanded) {
        return {
          expandedIds: expandedIds.filter((id) => id !== node.id),
          focusedId: node.id,
          selectedId,
          handled: true,
        };
      }
      if (node.parentId !== null && visible.some((item) => item.id === node.parentId)) {
        return { expandedIds, focusedId: node.parentId, selectedId, handled: true };
      }
      return { expandedIds, focusedId: effectiveId, selectedId, handled: true };
    }
    case 'Enter':
      // Only a page can be the selected one. The tree opens a database itself.
      if (node.kind === 'database') {
        return { expandedIds, focusedId: effectiveId, selectedId, handled: true };
      }
      return { expandedIds, focusedId: effectiveId, selectedId: effectiveId, handled: true };
  }
}

export function collectDescendantIds(
  pages: readonly PageDto[],
  rootId: string,
): ReadonlySet<string> {
  const childrenByParent = new Map<string, string[]>();
  for (const page of pages) {
    if (page.parentId !== null) {
      const children = childrenByParent.get(page.parentId) ?? [];
      children.push(page.id);
      childrenByParent.set(page.parentId, children);
    }
  }
  const seen = new Set<string>([rootId]);
  const descendants = new Set<string>();
  const queue = [rootId];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor];
    if (current === undefined) continue;
    for (const childId of childrenByParent.get(current) ?? []) {
      if (!seen.has(childId)) {
        seen.add(childId);
        descendants.add(childId);
        queue.push(childId);
      }
    }
  }
  return descendants;
}

export function moveTargetPages(
  pages: readonly PageDto[],
  movingPageId: string,
): readonly PageDto[] {
  const descendants = collectDescendantIds(pages, movingPageId);
  return pages.filter((page) => page.id !== movingPageId && !descendants.has(page.id));
}

export function pageDisplayTitle(title: string): string {
  return title === '' ? 'Untitled' : title;
}

export function upsertPage(pages: readonly PageDto[], page: PageDto): readonly PageDto[] {
  return pages.some((item) => item.id === page.id)
    ? pages.map((item) => (item.id === page.id ? page : item))
    : [...pages, page];
}
