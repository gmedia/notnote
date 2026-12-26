import { listCodeBlocks } from './code-blocks.js';
import type { CodeBlock, ExportedCodePage } from './code-blocks.js';

export interface CodeBlockPageChange {
  readonly change: 'added' | 'removed' | 'changed';
  readonly title: string;
  readonly id: string;
  readonly previousBlocks: readonly CodeBlock[];
  readonly blocks: readonly CodeBlock[];
}

export interface CodeBlocksComparison {
  readonly pages: readonly CodeBlockPageChange[];
  readonly unchanged: number;
}

interface MergedPage {
  readonly title: string;
  readonly blocks: CodeBlock[];
}

export function compareCodeBlocks(oldPath: string, newPath: string): CodeBlocksComparison {
  const oldResult = listCodeBlocks(oldPath);
  const newResult = listCodeBlocks(newPath);
  const oldPages = toMap(oldResult.pages);
  const newPages = toMap(newResult.pages);
  const added: CodeBlockPageChange[] = [];
  const removed: CodeBlockPageChange[] = [];
  const changed: CodeBlockPageChange[] = [];
  let unchanged = 0;

  for (const [id, newPage] of newPages) {
    const oldPage = oldPages.get(id);
    if (oldPage === undefined) {
      added.push({
        change: 'added',
        title: newPage.title,
        id,
        previousBlocks: [],
        blocks: [...newPage.blocks],
      });
      continue;
    }
    if (haveSameBlocks(oldPage.blocks, newPage.blocks)) {
      unchanged += 1;
      continue;
    }
    changed.push({
      change: 'changed',
      title: newPage.title,
      id,
      previousBlocks: [...oldPage.blocks],
      blocks: [...newPage.blocks],
    });
  }

  for (const [id, oldPage] of oldPages) {
    if (!newPages.has(id)) {
      removed.push({
        change: 'removed',
        title: oldPage.title,
        id,
        previousBlocks: [...oldPage.blocks],
        blocks: [],
      });
    }
  }

  return {
    pages: [...added.sort(byId), ...removed.sort(byId), ...changed.sort(byId)],
    unchanged,
  };
}

function toMap(pages: readonly ExportedCodePage[]): Map<string, MergedPage> {
  const map = new Map<string, MergedPage>();
  for (const page of pages) {
    const existing = map.get(page.id);
    if (existing === undefined) {
      map.set(page.id, { title: page.title, blocks: [...page.blocks] });
    } else {
      for (const block of page.blocks) {
        existing.blocks.push(block);
      }
    }
  }
  return map;
}

function haveSameBlocks(a: readonly CodeBlock[], b: readonly CodeBlock[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (left === undefined || right === undefined) return false;
    if (left.id !== right.id || left.language !== right.language || left.text !== right.text) {
      return false;
    }
  }
  return true;
}

function byId(a: CodeBlockPageChange, b: CodeBlockPageChange): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
