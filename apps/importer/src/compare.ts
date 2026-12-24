import { createHash } from 'node:crypto';
import { findPages, openHtmlExport, reading } from './inspect.js';
import { findContent } from './links.js';
import { pageTitle } from './pages.js';

export interface PageChange {
  readonly change: 'added' | 'removed' | 'changed';
  readonly title: string;
  readonly previousTitle: string | null;
  readonly id: string;
}

export interface ExportComparison {
  readonly pages: readonly PageChange[];
  readonly unchanged: number;
}

interface ComparedPage {
  readonly title: string;
  readonly fingerprints: Set<string>;
}

export function compareExports(oldPath: string, newPath: string): ExportComparison {
  const oldPages = readPages(oldPath);
  const newPages = readPages(newPath);
  const added: PageChange[] = [];
  const removed: PageChange[] = [];
  const changed: PageChange[] = [];
  let unchanged = 0;

  for (const [id, { title, fingerprints }] of newPages) {
    const oldPage = oldPages.get(id);
    if (oldPage === undefined) {
      added.push({ change: 'added', title, previousTitle: null, id });
    } else if (haveSameValues(oldPage.fingerprints, fingerprints)) {
      unchanged += 1;
    } else {
      const previousTitle = oldPage.title === title ? null : oldPage.title;
      changed.push({ change: 'changed', title, previousTitle, id });
    }
  }
  for (const [id, { title }] of oldPages) {
    if (!newPages.has(id)) {
      removed.push({ change: 'removed', title, previousTitle: null, id });
    }
  }
  return { pages: [...added, ...removed, ...changed], unchanged };
}

function readPages(path: string): Map<string, ComparedPage> {
  const pages = new Map<string, ComparedPage>();
  for (const { file, name, id } of findPages(openHtmlExport(path).counted)) {
    const html = reading(file.name, file.readText);
    const title = pageTitle(html, name);
    const page = pages.get(id) ?? { title, fingerprints: new Set() };
    page.fingerprints.add(fingerprint(title, html));
    pages.set(id, page);
  }
  return pages;
}

function fingerprint(title: string, html: string): string {
  return createHash('sha256')
    .update(JSON.stringify([title, findContent(html)]))
    .digest('hex');
}

function haveSameValues(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((value) => b.has(value));
}
