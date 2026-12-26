import { findPages, openHtmlExport, reading } from './inspect.js';
import { findEquations, type Equation } from './links.js';
import { folderOf, pageTitle } from './pages.js';

export interface ExportedEquationPage {
  readonly title: string;
  readonly id: string;
  readonly folder: string;
  readonly equations: readonly Equation[];
}

export interface ExportEquations {
  readonly pages: readonly ExportedEquationPage[];
  readonly pagesRead: number;
}

export function listEquations(path: string): ExportEquations {
  const files = findPages(openHtmlExport(path).counted);
  const pages: ExportedEquationPage[] = [];
  for (const { file, name, id } of files) {
    const html = reading(file.name, file.readText);
    const equations = findEquations(html);
    if (equations.length === 0) {
      continue;
    }
    pages.push({
      title: pageTitle(html, name),
      id,
      folder: folderOf(file),
      equations,
    });
  }
  return { pages, pagesRead: files.length };
}
