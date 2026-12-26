import { byTitleThenId } from './databases.js';
import { listPageParents, type PageParent, type PageWithParents } from './page-parents.js';

export interface ParentChange {
  readonly change: 'added' | 'removed' | 'changed';
  readonly title: string;
  readonly id: string;
  readonly parents: readonly PageParent[];
  readonly previousParents: readonly PageParent[];
}

export interface ParentsComparison {
  readonly pages: readonly ParentChange[];
  readonly unchanged: number;
}

export function compareParents(oldPath: string, newPath: string): ParentsComparison {
  const oldPages = pagesById(listPageParents(oldPath));
  const newPages = pagesById(listPageParents(newPath));
  const added: ParentChange[] = [];
  const removed: ParentChange[] = [];
  const changed: ParentChange[] = [];
  let unchanged = 0;

  for (const [id, newPage] of newPages) {
    const oldPage = oldPages.get(id);
    if (oldPage === undefined) {
      added.push({
        change: 'added',
        title: newPage.title,
        id,
        parents: newPage.parents,
        previousParents: [],
      });
    } else if (haveSameParents(oldPage.parents, newPage.parents)) {
      unchanged += 1;
    } else {
      changed.push({
        change: 'changed',
        title: newPage.title,
        id,
        parents: newPage.parents,
        previousParents: oldPage.parents,
      });
    }
  }
  for (const [id, oldPage] of oldPages) {
    if (!newPages.has(id)) {
      removed.push({
        change: 'removed',
        title: oldPage.title,
        id,
        parents: [],
        previousParents: oldPage.parents,
      });
    }
  }
  return {
    pages: [...added.sort(byIdOnly), ...removed.sort(byIdOnly), ...changed.sort(byIdOnly)],
    unchanged,
  };
}

function pagesById(pages: readonly PageWithParents[]): Map<string, PageWithParents> {
  const byId = new Map<string, PageWithParents>();
  for (const page of pages) {
    const id = page.id.toLowerCase();
    const existing = byId.get(id);
    byId.set(id, {
      title: existing?.title ?? page.title,
      id,
      parents: mergeParents([...(existing?.parents ?? []), ...page.parents]),
    });
  }
  return byId;
}

function mergeParents(parents: readonly PageParent[]): PageParent[] {
  const byIdentity = new Map<string, PageParent>();
  for (const parent of parents) {
    const identity = parentIdentity(parent);
    if (!byIdentity.has(identity)) {
      byIdentity.set(identity, parent);
    }
  }
  return [...byIdentity.values()].sort(byParent);
}

function haveSameParents(a: readonly PageParent[], b: readonly PageParent[]): boolean {
  const identitiesA = new Set(a.map(parentIdentity));
  const identitiesB = new Set(b.map(parentIdentity));
  return (
    identitiesA.size === identitiesB.size &&
    [...identitiesA].every((identity) => identitiesB.has(identity))
  );
}

function parentIdentity(parent: PageParent): string {
  if (parent.kind === 'workspace') {
    return 'workspace';
  }
  if (parent.kind === 'unknown') {
    return `unknown:${parent.folder}`;
  }
  return `${parent.kind}:${parent.id.toLowerCase()}`;
}

function byIdOnly(a: ParentChange, b: ParentChange): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function byParent(a: PageParent, b: PageParent): number {
  const titleA = parentTitle(a);
  const titleB = parentTitle(b);
  const idA = parentId(a);
  const idB = parentId(b);
  if (titleA === titleB && idA === idB) {
    return 0;
  }
  return byTitleThenId({ title: titleA, id: idA }, { title: titleB, id: idB });
}

function parentTitle(parent: PageParent): string {
  if (parent.kind === 'page' || parent.kind === 'database') {
    return parent.title;
  }
  return parent.kind === 'unknown' ? parent.folder : '';
}

function parentId(parent: PageParent): string {
  return parent.kind === 'page' || parent.kind === 'database' ? parent.id : '';
}
