import {
  countListedPages,
  findListedPages,
  openHtmlExport,
  readSitemaps,
  resolveAsWritten,
  type ListedPage,
  type SitemapTotals,
} from './inspect.js';
import { folderOf } from './pages.js';

export interface MissingPage {
  readonly title: string;
  readonly id: string;
  readonly folder: string;
}

export interface ExportMissingPages {
  readonly sitemap: SitemapTotals;
  readonly missingPages: readonly MissingPage[];
}

export function listMissingPages(path: string): ExportMissingPages {
  const { counted } = openHtmlExport(path);
  const listed = findListedPages(counted, readSitemaps(counted));
  return {
    sitemap: countListedPages(listed),
    missingPages: listed
      .filter(({ isExported }) => !isExported)
      .map((page) => ({ title: page.title, id: page.id, folder: linkedFolder(page) })),
  };
}

function linkedFolder({ sitemap, path }: ListedPage): string {
  return folderOf({ name: resolveAsWritten(sitemap, path).replace(/^\/|\/$/g, '') });
}
