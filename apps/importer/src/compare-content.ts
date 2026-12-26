import { listContent } from './content.js';
import type { ContentPiece } from './links.js';

export interface ContentDiff {
  readonly added: readonly ContentPiece[];
  readonly removed: readonly ContentPiece[];
  readonly reordered: boolean;
}

export interface ContentPageChange {
  readonly change: 'added' | 'removed' | 'changed';
  readonly title: string;
  readonly previousTitle: string | null;
  readonly id: string;
  readonly content: ContentDiff;
}

export interface ContentComparison {
  readonly pages: readonly ContentPageChange[];
  readonly unchanged: number;
}

interface ContentPage {
  readonly title: string;
  readonly versions: Map<string, readonly ContentPiece[]>;
}

export function compareContent(oldPath: string, newPath: string): ContentComparison {
  const oldPages = readPages(oldPath);
  const newPages = readPages(newPath);
  const added: ContentPageChange[] = [];
  const removed: ContentPageChange[] = [];
  const changed: ContentPageChange[] = [];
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
        content: {
          added: flattenPieces(newPage.versions, newKeys),
          removed: [],
          reordered: false,
        },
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
      content: diffContent(
        flattenPieces(oldPage.versions, oldKeys),
        flattenPieces(newPage.versions, newKeys),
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
      content: {
        added: [],
        removed: flattenPieces(oldPage.versions, oldKeys),
        reordered: false,
      },
    });
  }

  return {
    pages: [...added.sort(byId), ...removed.sort(byId), ...changed.sort(byId)],
    unchanged,
  };
}

function readPages(path: string): Map<string, ContentPage> {
  const pages = new Map<string, ContentPage>();
  for (const { title, id, content } of listContent(path)) {
    const key = id.toLowerCase();
    const page = pages.get(key) ?? { title, versions: new Map() };
    const versionKey = JSON.stringify([title, content]);
    if (!page.versions.has(versionKey)) {
      page.versions.set(versionKey, content);
    }
    pages.set(key, page);
  }
  return pages;
}

function sortedKeys(versions: ReadonlyMap<string, readonly ContentPiece[]>): string[] {
  return [...versions.keys()].sort(compareCodeUnits);
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function byId(a: ContentPageChange, b: ContentPageChange): number {
  return compareCodeUnits(a.id, b.id);
}

function haveSameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

function flattenPieces(
  versions: ReadonlyMap<string, readonly ContentPiece[]>,
  keys: readonly string[],
): readonly ContentPiece[] {
  if (keys.length === 1) {
    const [key] = keys;
    return (key === undefined ? undefined : versions.get(key)) ?? [];
  }
  const pieces: ContentPiece[] = [];
  for (const key of keys) {
    const content = versions.get(key);
    if (content === undefined) {
      continue;
    }
    for (const piece of content) {
      pieces.push(piece);
    }
  }
  return pieces;
}

function diffContent(
  oldPieces: readonly ContentPiece[],
  newPieces: readonly ContentPiece[],
): ContentDiff {
  const oldCounts = countPieces(oldPieces);
  const newCounts = countPieces(newPieces);
  const common = new Map<string, number>();
  for (const [key, oldCount] of oldCounts) {
    const newCount = newCounts.get(key) ?? 0;
    if (newCount > 0) {
      common.set(key, Math.min(oldCount, newCount));
    }
  }
  const added = excessPieces(newPieces, common);
  const removed = excessPieces(oldPieces, common);
  return {
    added,
    removed,
    reordered:
      added.length === 0 && removed.length === 0 && haveDifferentOrder(oldPieces, newPieces),
  };
}

function countPieces(pieces: readonly ContentPiece[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const piece of pieces) {
    const key = pieceKey(piece);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function excessPieces(
  pieces: readonly ContentPiece[],
  common: ReadonlyMap<string, number>,
): ContentPiece[] {
  const seen = new Map<string, number>();
  const excess: ContentPiece[] = [];
  for (const piece of pieces) {
    const key = pieceKey(piece);
    const count = seen.get(key) ?? 0;
    if (count >= (common.get(key) ?? 0)) {
      excess.push(piece);
    }
    seen.set(key, count + 1);
  }
  return excess;
}

function haveDifferentOrder(
  oldPieces: readonly ContentPiece[],
  newPieces: readonly ContentPiece[],
): boolean {
  if (oldPieces.length !== newPieces.length) {
    return true;
  }
  return oldPieces.some((piece, index) => {
    const other = newPieces[index];
    return other === undefined || pieceKey(piece) !== pieceKey(other);
  });
}

function pieceKey([kind, value]: ContentPiece): string {
  return `${kind}\u0000${value}`;
}
