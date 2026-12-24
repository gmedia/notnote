import type { NotionBlockType } from '@notnote/notion-import';
import { findPages, openHtmlExport, reading, type PageFile } from './inspect.js';
import { findBlockTypes } from './links.js';
import { pageTitle } from './pages.js';

export interface ExportedBlock {
  readonly type: NotionBlockType;
  readonly title: string;
  readonly id: string;
  readonly count: number;
}

export function listBlocks(path: string): ExportedBlock[] {
  return findPages(openHtmlExport(path).counted).flatMap(readBlocks).sort(byType);
}

function readBlocks({ file, name, id }: PageFile): ExportedBlock[] {
  const html = reading(file.name, file.readText);
  const title = pageTitle(html, name);
  const counts = new Map<NotionBlockType, number>();
  for (const type of findBlockTypes(html)) {
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  return [...counts].map(([type, count]) => ({ type, title, id, count }));
}

function byType(a: ExportedBlock, b: ExportedBlock): number {
  if (a.type === b.type) {
    return 0;
  }
  return a.type < b.type ? -1 : 1;
}
