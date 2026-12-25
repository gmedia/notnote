import { byTitleThenId } from './databases.js';
import { listPageParents, type PageParent, type PageWithParents } from './page-parents.js';

export type PageTreeNode =
  | {
      readonly kind: 'page';
      readonly title: string;
      readonly id: string;
      readonly children: readonly PageTreeNode[];
    }
  | {
      readonly kind: 'database';
      readonly title: string;
      readonly id: string;
      readonly children: readonly PageTreeNode[];
    }
  | {
      readonly kind: 'unknown';
      readonly folder: string;
      readonly children: readonly PageTreeNode[];
    };

export interface ExportPageTree {
  readonly tree: readonly PageTreeNode[];
  readonly pages: number;
}

interface PageEntry {
  readonly title: string;
  readonly id: string;
  readonly parents: readonly PageParent[];
  readonly index: number;
}

interface DatabaseRoot {
  readonly title: string;
  readonly id: string;
  readonly order: number;
}

interface UnknownRoot {
  readonly folder: string;
  readonly order: number;
}

interface OrderedNode {
  readonly node: PageTreeNode;
  readonly title: string;
  readonly id: string;
  readonly order: number;
}

const NO_ANCESTORS: ReadonlySet<number> = new Set();

export function listPageTree(path: string): ExportPageTree {
  return buildPageTree(listPageParents(path));
}

export function buildPageTree(pages: readonly PageWithParents[]): ExportPageTree {
  const entries: PageEntry[] = pages.map(({ title, id, parents }, index) => ({
    title,
    id,
    parents,
    index,
  }));
  const pageChildren = new Map<string, PageEntry[]>();
  const databaseChildren = new Map<string, PageEntry[]>();
  const unknownChildren = new Map<string, PageEntry[]>();
  const databaseRoots = new Map<string, DatabaseRoot>();
  const unknownRoots = new Map<string, UnknownRoot>();
  const workspace: PageEntry[] = [];

  for (const entry of entries) {
    const seenPage = new Set<string>();
    const seenDatabase = new Set<string>();
    const seenUnknown = new Set<string>();
    let isWorkspace = false;
    for (const parent of entry.parents) {
      if (parent.kind === 'workspace') {
        isWorkspace = true;
      } else if (parent.kind === 'page') {
        const key = pageKey(parent.title, parent.id);
        if (!seenPage.has(key)) {
          seenPage.add(key);
          addChild(pageChildren, key, entry);
        }
      } else if (parent.kind === 'database') {
        if (!seenDatabase.has(parent.id)) {
          seenDatabase.add(parent.id);
          addChild(databaseChildren, parent.id, entry);
        }
        if (!databaseRoots.has(parent.id)) {
          databaseRoots.set(parent.id, { title: parent.title, id: parent.id, order: entry.index });
        }
      } else {
        if (!seenUnknown.has(parent.folder)) {
          seenUnknown.add(parent.folder);
          addChild(unknownChildren, parent.folder, entry);
        }
        if (!unknownRoots.has(parent.folder)) {
          unknownRoots.set(parent.folder, { folder: parent.folder, order: entry.index });
        }
      }
    }
    if (isWorkspace) {
      workspace.push(entry);
    }
  }

  const visited = new Set<number>();
  const buildPage = (entry: PageEntry, ancestors: ReadonlySet<number>): PageTreeNode => {
    visited.add(entry.index);
    const path = new Set(ancestors);
    path.add(entry.index);
    const children = sortedEntries(
      pageChildren.get(pageKey(entry.title, entry.id)) ?? [],
      path,
    ).map((child) => buildPage(child, path));
    return { kind: 'page', title: entry.title, id: entry.id, children };
  };

  const roots: OrderedNode[] = [];
  for (const entry of workspace) {
    roots.push({
      node: buildPage(entry, NO_ANCESTORS),
      title: entry.title,
      id: entry.id,
      order: entry.index,
    });
  }
  for (const root of databaseRoots.values()) {
    const children = sortedEntries(databaseChildren.get(root.id) ?? []).map((entry) =>
      buildPage(entry, NO_ANCESTORS),
    );
    roots.push({
      node: { kind: 'database', title: root.title, id: root.id, children },
      title: root.title,
      id: root.id,
      order: root.order,
    });
  }
  for (const root of unknownRoots.values()) {
    const children = sortedEntries(unknownChildren.get(root.folder) ?? []).map((entry) =>
      buildPage(entry, NO_ANCESTORS),
    );
    roots.push({
      node: { kind: 'unknown', folder: root.folder, children },
      title: root.folder,
      id: '',
      order: root.order,
    });
  }

  const promote = (entry: PageEntry): void => {
    roots.push({
      node: buildPage(entry, NO_ANCESTORS),
      title: entry.title,
      id: entry.id,
      order: entry.index,
    });
  };
  const entriesByKey = new Map<string, PageEntry[]>();
  for (const entry of entries) {
    addChild(entriesByKey, pageKey(entry.title, entry.id), entry);
  }
  const parentEntries = (entry: PageEntry): PageEntry[] =>
    entry.parents.flatMap((parent) =>
      parent.kind === 'page' ? (entriesByKey.get(pageKey(parent.title, parent.id)) ?? []) : [],
    );
  const isOnCycle = (start: PageEntry): boolean => {
    const seen = new Set<number>();
    const stack = [...parentEntries(start)];
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === undefined) {
        continue;
      }
      if (current.index === start.index) {
        return true;
      }
      if (!seen.has(current.index)) {
        seen.add(current.index);
        stack.push(...parentEntries(current));
      }
    }
    return false;
  };
  for (const entry of entries) {
    if (!visited.has(entry.index) && parentEntries(entry).length === 0) {
      promote(entry);
    }
  }
  for (const entry of entries) {
    if (!visited.has(entry.index) && isOnCycle(entry)) {
      promote(entry);
    }
  }
  for (const entry of entries) {
    if (!visited.has(entry.index)) {
      promote(entry);
    }
  }

  roots.sort(compareOrdered);
  return { tree: roots.map(({ node }) => node), pages: pages.length };
}

function pageKey(title: string, id: string): string {
  return JSON.stringify([title, id]);
}

function addChild(children: Map<string, PageEntry[]>, key: string, entry: PageEntry): void {
  const entries = children.get(key) ?? [];
  entries.push(entry);
  children.set(key, entries);
}

function sortedEntries(
  entries: readonly PageEntry[],
  ancestors: ReadonlySet<number> = NO_ANCESTORS,
): PageEntry[] {
  return entries.filter((entry) => !ancestors.has(entry.index)).sort(compareEntries);
}

function compareEntries(a: PageEntry, b: PageEntry): number {
  if (a.title === b.title && a.id === b.id) {
    return a.index - b.index;
  }
  return byTitleThenId(a, b);
}

function compareOrdered(a: OrderedNode, b: OrderedNode): number {
  if (a.title === b.title && a.id === b.id) {
    return a.order - b.order;
  }
  return byTitleThenId(a, b);
}
