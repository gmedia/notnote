import { findPages, openHtmlExport, reading } from './inspect.js';
import { findPageLinks } from './links.js';
import { pageTitle } from './pages.js';

export interface LinkedPage {
  readonly title: string;
  readonly id: string;
  readonly pages: number;
}

export interface ExportBacklinks {
  readonly backlinks: readonly LinkedPage[];
  readonly notLinked: number;
}

export function listBacklinks(path: string): ExportBacklinks {
  const files = findPages(openHtmlExport(path).counted);
  const sources = new Map(files.map(({ id }) => [id, new Set<string>()]));
  const titles = new Map<string, string>();

  for (const { file, name, id } of files) {
    const html = reading(file.name, file.readText);
    if (!titles.has(id)) {
      titles.set(id, pageTitle(html, name));
    }
    for (const linkedId of findPageLinks(html)) {
      if (linkedId !== id) {
        sources.get(linkedId)?.add(id);
      }
    }
  }

  const backlinks = [...titles]
    .map(([id, title]) => ({ title, id, pages: sources.get(id)?.size ?? 0 }))
    .filter(({ pages }) => pages > 0)
    .sort(byPages);
  return { backlinks, notLinked: titles.size - backlinks.length };
}

function byPages(a: LinkedPage, b: LinkedPage): number {
  return b.pages - a.pages;
}
