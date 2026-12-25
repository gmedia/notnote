import { findPages, openHtmlExport, reading } from './inspect.js';
import { findFormatting, type FormattingCounts } from './links.js';
import { folderOf, pageTitle } from './pages.js';

export const FORMATTING_LABELS = [
  ['bold', 'Bold'],
  ['italic', 'Italic'],
  ['strikethrough', 'Strikethrough'],
  ['underline', 'Underline'],
  ['code', 'Code'],
] as const;

export interface ExportedFormattingPage {
  readonly title: string;
  readonly id: string;
  readonly folder: string;
  readonly formatting: FormattingCounts;
}

export interface ExportFormatting {
  readonly pages: readonly ExportedFormattingPage[];
  readonly pagesRead: number;
}

export function listFormatting(path: string): ExportFormatting {
  const files = findPages(openHtmlExport(path).counted);
  const pages: ExportedFormattingPage[] = [];
  for (const { file, name, id } of files) {
    const html = reading(file.name, file.readText);
    const formatting = findFormatting(html);
    if (!hasFormatting(formatting)) {
      continue;
    }
    pages.push({
      title: pageTitle(html, name),
      id,
      folder: folderOf(file),
      formatting,
    });
  }
  return { pages, pagesRead: files.length };
}

function hasFormatting({
  bold,
  italic,
  strikethrough,
  underline,
  code,
  colors,
}: FormattingCounts): boolean {
  return (
    bold +
      italic +
      strikethrough +
      underline +
      code +
      colors.reduce((total, { count }) => total + count, 0) >
    0
  );
}
