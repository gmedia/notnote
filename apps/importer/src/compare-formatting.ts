import { FORMATTING_LABELS } from './formatting.js';
import { findPages, openHtmlExport, reading } from './inspect.js';
import { findFormatting, type FormattingCounts } from './links.js';
import { pageTitle } from './pages.js';

export interface FormattingValueChange {
  readonly name: string;
  readonly previous: number;
  readonly current: number;
}

export interface FormattingDiff {
  readonly marks: readonly FormattingValueChange[];
  readonly colors: readonly FormattingValueChange[];
}

export interface FormattingPageChange {
  readonly change: 'added' | 'removed' | 'changed';
  readonly title: string;
  readonly previousTitle: string | null;
  readonly id: string;
  readonly formatting: FormattingDiff;
}

export interface FormattingComparison {
  readonly pages: readonly FormattingPageChange[];
  readonly unchanged: number;
}

interface FormattingPage {
  readonly title: string;
  readonly versions: Map<string, FormattingCounts>;
}

type MarkName = (typeof FORMATTING_LABELS)[number][0];

type MarkCounts = Record<MarkName, number>;

interface Totals {
  readonly marks: MarkCounts;
  readonly colors: ReadonlyMap<string, number>;
}

export function compareFormatting(oldPath: string, newPath: string): FormattingComparison {
  const oldPages = readPages(oldPath);
  const newPages = readPages(newPath);
  const added: FormattingPageChange[] = [];
  const removed: FormattingPageChange[] = [];
  const changed: FormattingPageChange[] = [];
  let unchanged = 0;

  for (const [id, newPage] of newPages) {
    const newKeys = sortedKeys(newPage.versions);
    const oldPage = oldPages.get(id);
    if (oldPage === undefined) {
      added.push({
        change: 'added',
        title: newPage.title,
        previousTitle: null,
        id,
        formatting: diffTotals(emptyTotals(), sumVersions(newPage.versions, newKeys)),
      });
      continue;
    }

    const oldKeys = sortedKeys(oldPage.versions);
    if (haveSameKeys(oldKeys, newKeys)) {
      unchanged += 1;
      continue;
    }

    const previousTitle = oldPage.title === newPage.title ? null : oldPage.title;
    changed.push({
      change: 'changed',
      title: newPage.title,
      previousTitle,
      id,
      formatting: diffTotals(
        sumVersions(oldPage.versions, oldKeys),
        sumVersions(newPage.versions, newKeys),
      ),
    });
  }

  for (const [id, oldPage] of oldPages) {
    if (newPages.has(id)) {
      continue;
    }
    const oldKeys = sortedKeys(oldPage.versions);
    removed.push({
      change: 'removed',
      title: oldPage.title,
      previousTitle: null,
      id,
      formatting: diffTotals(sumVersions(oldPage.versions, oldKeys), emptyTotals()),
    });
  }

  return {
    pages: [...added.sort(byId), ...removed.sort(byId), ...changed.sort(byId)],
    unchanged,
  };
}

function readPages(path: string): Map<string, FormattingPage> {
  const pages = new Map<string, FormattingPage>();
  for (const { file, name, id } of findPages(openHtmlExport(path).counted)) {
    const html = reading(file.name, file.readText);
    const title = pageTitle(html, name);
    const formatting = findFormatting(html);
    const key = id.toLowerCase();
    const page = pages.get(key) ?? { title, versions: new Map() };
    const versionKey = JSON.stringify([title, formatting]);
    if (!page.versions.has(versionKey)) {
      page.versions.set(versionKey, formatting);
    }
    pages.set(key, page);
  }
  return pages;
}

function sortedKeys(versions: ReadonlyMap<string, FormattingCounts>): string[] {
  return [...versions.keys()].sort(compareCodeUnits);
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function byId(a: FormattingPageChange, b: FormattingPageChange): number {
  return compareCodeUnits(a.id, b.id);
}

function haveSameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

function emptyTotals(): Totals {
  return {
    marks: { bold: 0, italic: 0, strikethrough: 0, underline: 0, code: 0 },
    colors: new Map(),
  };
}

function sumVersions(
  versions: ReadonlyMap<string, FormattingCounts>,
  keys: readonly string[],
): Totals {
  const marks: MarkCounts = { bold: 0, italic: 0, strikethrough: 0, underline: 0, code: 0 };
  const colors = new Map<string, number>();
  for (const key of keys) {
    const formatting = versions.get(key);
    if (formatting === undefined) {
      continue;
    }
    for (const [mark] of FORMATTING_LABELS) {
      marks[mark] += formatting[mark];
    }
    for (const { name, count } of formatting.colors) {
      colors.set(name, (colors.get(name) ?? 0) + count);
    }
  }
  return { marks, colors };
}

function diffTotals(previous: Totals, current: Totals): FormattingDiff {
  const marks: FormattingValueChange[] = [];
  for (const [name] of FORMATTING_LABELS) {
    const before = previous.marks[name];
    const after = current.marks[name];
    if (before !== after) {
      marks.push({ name, previous: before, current: after });
    }
  }
  const colorNames = new Set([...previous.colors.keys(), ...current.colors.keys()]);
  const colors: FormattingValueChange[] = [];
  for (const name of [...colorNames].sort(compareCodeUnits)) {
    const before = previous.colors.get(name) ?? 0;
    const after = current.colors.get(name) ?? 0;
    if (before !== after) {
      colors.push({ name, previous: before, current: after });
    }
  }
  return { marks, colors };
}
