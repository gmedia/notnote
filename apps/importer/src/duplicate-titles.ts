import { listPages, type ExportedPage } from './pages.js';

export interface DuplicateTitlePage {
  readonly id: string;
  readonly folder: string;
}

export interface DuplicateTitleGroup {
  readonly title: string;
  readonly pages: readonly DuplicateTitlePage[];
}

export function listDuplicateTitles(path: string): DuplicateTitleGroup[] {
  const pagesById = new Map<string, ExportedPage>();
  for (const page of listPages(path)) {
    if (!pagesById.has(page.id)) {
      pagesById.set(page.id, page);
    }
  }

  const pagesByTitle = new Map<string, DuplicateTitlePage[]>();
  for (const { title, id, folder } of pagesById.values()) {
    const pages = pagesByTitle.get(title) ?? [];
    pages.push({ id, folder });
    pagesByTitle.set(title, pages);
  }

  return [...pagesByTitle]
    .filter(([, pages]) => pages.length >= 2)
    .map(([title, pages]) => ({
      title,
      pages: pages.sort(byId),
    }))
    .sort(byTitle);
}

function byTitle(a: DuplicateTitleGroup, b: DuplicateTitleGroup): number {
  return compareCodeUnits(a.title, b.title);
}

function byId(a: DuplicateTitlePage, b: DuplicateTitlePage): number {
  return compareCodeUnits(a.id, b.id);
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
