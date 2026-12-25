import type { NotionBlockType } from '@notnote/notion-import';
import { findPages, openHtmlExport, reading } from './inspect.js';
import { findFidelityBlockTypes } from './links.js';
import { pageTitle } from './pages.js';

export interface BlockTypePageChange {
  readonly change: 'added' | 'removed' | 'changed';
  readonly title: string;
  readonly id: string;
  readonly previousBlocks: readonly NotionBlockType[];
  readonly blocks: readonly NotionBlockType[];
}

export interface BlockTypeComparison {
  readonly pages: readonly BlockTypePageChange[];
  readonly unchanged: number;
}

interface Candidate {
  readonly key: readonly [string, string, string];
  readonly title: string;
  readonly sequence: readonly NotionBlockType[];
}

export function compareBlockTypes(oldPath: string, newPath: string): BlockTypeComparison {
  const oldPages = readCanonical(oldPath);
  const newPages = readCanonical(newPath);
  const added: BlockTypePageChange[] = [];
  const removed: BlockTypePageChange[] = [];
  const changed: BlockTypePageChange[] = [];
  let unchanged = 0;

  for (const [id, newPage] of newPages) {
    const oldPage = oldPages.get(id);
    if (oldPage === undefined) {
      added.push({
        change: 'added',
        title: newPage.title,
        id,
        previousBlocks: [],
        blocks: [...newPage.sequence],
      });
      continue;
    }
    if (haveSameSequence(oldPage.sequence, newPage.sequence)) {
      unchanged += 1;
      continue;
    }
    changed.push({
      change: 'changed',
      title: newPage.title,
      id,
      previousBlocks: [...oldPage.sequence],
      blocks: [...newPage.sequence],
    });
  }

  for (const [id, oldPage] of oldPages) {
    if (!newPages.has(id)) {
      removed.push({
        change: 'removed',
        title: oldPage.title,
        id,
        previousBlocks: [...oldPage.sequence],
        blocks: [],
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
    const sequence = findFidelityBlockTypes(html);
    const title = pageTitle(html, name);
    const key: readonly [string, string, string] = [file.name, JSON.stringify(sequence), title];
    const keyId = id.toLowerCase();
    const best = canonical.get(keyId);
    if (best === undefined || compareKeys(key, best.key) < 0) {
      canonical.set(keyId, { key, title, sequence });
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

function haveSameSequence(a: readonly NotionBlockType[], b: readonly NotionBlockType[]): boolean {
  return a.length === b.length && a.every((type, index) => type === b[index]);
}

function byId(a: BlockTypePageChange, b: BlockTypePageChange): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
