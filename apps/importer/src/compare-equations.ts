import { findPages, openHtmlExport, reading } from './inspect.js';
import { findEquations, type Equation } from './links.js';
import { pageTitle } from './pages.js';

export interface EquationPageChange {
  readonly change: 'added' | 'removed' | 'changed';
  readonly title: string;
  readonly id: string;
  readonly added: readonly Equation[];
  readonly removed: readonly Equation[];
  readonly reordered: boolean;
}

export interface EquationComparison {
  readonly pages: readonly EquationPageChange[];
  readonly unchanged: number;
}

interface Candidate {
  readonly key: readonly [string, string, string];
  readonly title: string;
  readonly equations: readonly Equation[];
}

interface EquationDiff {
  readonly added: Equation[];
  readonly removed: Equation[];
  readonly reordered: boolean;
}

export function compareEquations(oldPath: string, newPath: string): EquationComparison {
  const oldPages = readCanonical(oldPath);
  const newPages = readCanonical(newPath);
  const added: EquationPageChange[] = [];
  const removed: EquationPageChange[] = [];
  const changed: EquationPageChange[] = [];
  let unchanged = 0;

  for (const [id, newPage] of newPages) {
    const oldPage = oldPages.get(id);
    if (oldPage === undefined) {
      added.push({
        change: 'added',
        title: newPage.title,
        id,
        added: copyEquations(newPage.equations),
        removed: [],
        reordered: false,
      });
      continue;
    }
    if (haveSameEquations(oldPage.equations, newPage.equations)) {
      unchanged += 1;
      continue;
    }
    const diff = diffEquations(oldPage.equations, newPage.equations);
    changed.push({
      change: 'changed',
      title: newPage.title,
      id,
      added: diff.added,
      removed: diff.removed,
      reordered: diff.reordered,
    });
  }

  for (const [id, oldPage] of oldPages) {
    if (!newPages.has(id)) {
      removed.push({
        change: 'removed',
        title: oldPage.title,
        id,
        added: [],
        removed: copyEquations(oldPage.equations),
        reordered: false,
      });
    }
  }

  return {
    pages: [...added.sort(byId), ...removed.sort(byId), ...changed.sort(byId)],
    unchanged,
  };
}

function readCanonical(path: string): Map<string, Candidate> {
  const canonical = new Map<string, Candidate>();
  for (const { file, name, id } of findPages(openHtmlExport(path).counted)) {
    const html = reading(file.name, file.readText);
    const equations = findEquations(html);
    const title = pageTitle(html, name);
    const key: readonly [string, string, string] = [file.name, JSON.stringify(equations), title];
    const keyId = id.toLowerCase();
    const best = canonical.get(keyId);
    if (best === undefined || compareKeys(key, best.key) < 0) {
      canonical.set(keyId, { key, title, equations });
    }
  }
  return canonical;
}

function compareKeys(
  a: readonly [string, string, string],
  b: readonly [string, string, string],
): number {
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index] ?? '';
    const right = b[index] ?? '';
    if (left < right) return -1;
    if (left > right) return 1;
  }
  return 0;
}

function haveSameEquations(a: readonly Equation[], b: readonly Equation[]): boolean {
  return (
    a.length === b.length &&
    a.every((item, index) => {
      const other = b[index];
      return other !== undefined && item.kind === other.kind && item.latex === other.latex;
    })
  );
}

function copyEquations(equations: readonly Equation[]): Equation[] {
  return equations.map(({ kind, latex }) => ({ kind, latex }));
}

function keyOf(item: Equation): string {
  return `${item.kind}\u0000${item.latex}`;
}

function countEquations(pieces: readonly Equation[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const piece of pieces) {
    const key = keyOf(piece);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function excessEquations(
  pieces: readonly Equation[],
  common: ReadonlyMap<string, number>,
): Equation[] {
  const seen = new Map<string, number>();
  const excess: Equation[] = [];
  for (const piece of pieces) {
    const key = keyOf(piece);
    const count = seen.get(key) ?? 0;
    if (count >= (common.get(key) ?? 0)) {
      excess.push({ kind: piece.kind, latex: piece.latex });
    }
    seen.set(key, count + 1);
  }
  return excess;
}

function diffEquations(oldEq: readonly Equation[], newEq: readonly Equation[]): EquationDiff {
  const oldCounts = countEquations(oldEq);
  const newCounts = countEquations(newEq);
  const common = new Map<string, number>();
  for (const [key, oldCount] of oldCounts) {
    const newCount = newCounts.get(key) ?? 0;
    if (newCount > 0) {
      common.set(key, Math.min(oldCount, newCount));
    }
  }
  const added = excessEquations(newEq, common);
  const removed = excessEquations(oldEq, common);
  return { added, removed, reordered: added.length === 0 && removed.length === 0 };
}

function byId(a: EquationPageChange, b: EquationPageChange): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
