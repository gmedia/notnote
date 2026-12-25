import { isNativeMapping } from '@notnote/notion-import';
import { findPages, openHtmlExport, reading, type PageFile } from './inspect.js';
import { findFidelityBlocks } from './links.js';
import { copyWithoutPage, pageTitle } from './pages.js';

export interface ExportedPlaceholder {
  readonly title: string;
  readonly id: string;
  readonly blockId: string;
  readonly element: string;
  readonly classes: readonly string[];
}

export interface ExportPlaceholders {
  readonly placeholders: readonly ExportedPlaceholder[];
  readonly pagesWithPlaceholders: number;
  readonly pages: number;
}

export function listPlaceholders(path: string): ExportPlaceholders {
  const pages = findPages(openHtmlExport(path).counted).map(readPlaceholders);
  return {
    placeholders: pages.flat(),
    pagesWithPlaceholders: pages.filter((placeholders) => placeholders.length > 0).length,
    pages: pages.length,
  };
}

function readPlaceholders({ file, name, id }: PageFile): ExportedPlaceholder[] {
  const html = reading(file.name, file.readText);
  const title = pageTitle(html, name);
  return findFidelityBlocks(html)
    .filter(({ type }) => !isNativeMapping(type))
    .map((block) => ({
      title,
      id,
      blockId: copyWithoutPage(block.id),
      element: copyWithoutPage(block.element),
      classes: block.classes.map(copyWithoutPage),
    }));
}
