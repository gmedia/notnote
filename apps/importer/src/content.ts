import { findPages, openHtmlExport, reading } from './inspect.js';
import { findContent, type ContentPiece } from './links.js';
import { folderOf, pageTitle } from './pages.js';

export interface ExportedContentPage {
  readonly title: string;
  readonly id: string;
  readonly folder: string;
  readonly content: readonly ContentPiece[];
}

export function listContent(path: string): ExportedContentPage[] {
  return findPages(openHtmlExport(path).counted).map(({ file, name, id }) => {
    const html = reading(file.name, file.readText);
    return {
      title: pageTitle(html, name),
      id,
      folder: folderOf(file),
      content: findContent(html),
    };
  });
}
