import { findPages, openHtmlExport, reading, type PageFile } from './inspect.js';
import { findEmbedHosts } from './links.js';
import { copyWithoutPage, pageTitle } from './pages.js';

export interface ExportedEmbed {
  readonly host: string;
  readonly title: string;
  readonly id: string;
  readonly count: number;
}

export function listEmbeds(path: string): ExportedEmbed[] {
  return findPages(openHtmlExport(path).counted).flatMap(readEmbeds).sort(byHost);
}

function readEmbeds({ file, name, id }: PageFile): ExportedEmbed[] {
  const html = reading(file.name, file.readText);
  const title = pageTitle(html, name);
  const counts = new Map<string, number>();
  for (const host of findEmbedHosts(html)) {
    counts.set(host, (counts.get(host) ?? 0) + 1);
  }
  return [...counts].map(([host, count]) => ({ host: copyWithoutPage(host), title, id, count }));
}

function byHost(a: ExportedEmbed, b: ExportedEmbed): number {
  if (a.host === b.host) {
    return 0;
  }
  return a.host < b.host ? -1 : 1;
}
