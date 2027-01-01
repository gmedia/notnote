import { moveTargetPages, pageDisplayTitle } from './tree-model.js';
import type { PageDto } from './types.js';

export interface Destination {
  /** `null` is the top level of the workspace. */
  readonly id: string | null;
  readonly title: string;
  readonly icon?: string;
  /** Titles of the ancestors, to tell pages with equal titles apart. */
  readonly path: string;
}

/** Ancestors of a page, the root first. Stops at a missing page or a cycle. */
export function ancestorPages(pages: readonly PageDto[], pageId: string): readonly PageDto[] {
  const byId = new Map(pages.map((page) => [page.id, page]));
  const seen = new Set([pageId]);
  const ancestors: PageDto[] = [];
  let parentId = byId.get(pageId)?.parentId ?? null;
  while (parentId !== null && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (parent === undefined) break;
    ancestors.unshift(parent);
    parentId = parent.parentId;
  }
  return ancestors;
}

/** A page after its ancestors, the root first. Empty for a page that is not in the list. */
export function pagePath(pages: readonly PageDto[], pageId: string): readonly PageDto[] {
  const page = pages.find((item) => item.id === pageId);
  return page === undefined ? [] : [...ancestorPages(pages, pageId), page];
}

/** Where a page can move to. The place it already is in is left out, because it changes nothing. */
export function moveDestinations(
  pages: readonly PageDto[],
  movingPageId: string,
  query: string,
): readonly Destination[] {
  const parentId = pages.find((page) => page.id === movingPageId)?.parentId ?? null;
  const top: readonly Destination[] =
    parentId === null ? [] : [{ id: null, title: 'Top level', path: '' }];
  const targets = moveTargetPages(pages, movingPageId)
    .filter((page) => page.id !== parentId)
    .map((page) => ({
      id: page.id,
      title: pageDisplayTitle(page.title),
      ...(page.icon ? { icon: page.icon } : {}),
      path: ancestorPages(pages, page.id)
        .map((ancestor) => pageDisplayTitle(ancestor.title))
        .join(' / '),
    }));
  const needle = query.trim().toLocaleLowerCase();
  return [...top, ...targets].filter((target) => target.title.toLocaleLowerCase().includes(needle));
}
