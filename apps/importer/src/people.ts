import { findPages, openHtmlExport, reading } from './inspect.js';
import { findPeople } from './links.js';
import { copyWithoutPage } from './pages.js';

export interface ExportedPerson {
  readonly name: string;
  readonly pages: number;
}

export function listPeople(path: string): ExportedPerson[] {
  const counts = new Map<string, number>();
  for (const { file } of findPages(openHtmlExport(path).counted)) {
    for (const name of new Set(findPeople(reading(file.name, file.readText)))) {
      const count = counts.get(name);
      if (count === undefined) {
        counts.set(copyWithoutPage(name), 1);
      } else {
        counts.set(name, count + 1);
      }
    }
  }
  return [...counts].map(([name, pages]) => ({ name, pages })).sort(byName);
}

function byName(a: ExportedPerson, b: ExportedPerson): number {
  return a.name < b.name ? -1 : 1;
}
