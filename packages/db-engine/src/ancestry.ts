import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import type { ClosurePageNode } from './closure-audit.js';
import { livePageSql } from './page-trash.js';
import { withWorkspaceTransaction } from './tenant-transaction.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const READ_PAGES_SQL = `SELECT id, parent_id FROM pages WHERE workspace_id = $1 AND ${livePageSql('pages')}`;

function isNonEmptyId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function requireUuidLower(value: unknown, label: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new NotNoteError('invalid_body', `${label} must be a valid UUID`);
  }
  return value.toLowerCase();
}

function readPageRow(row: Record<string, unknown>): ClosurePageNode {
  const id: unknown = row.id;
  const parentId: unknown = row.parent_id;
  if (typeof id !== 'string') {
    throw new Error('Expected string field id from database');
  }
  if (parentId !== null && typeof parentId !== 'string') {
    throw new Error('Expected string or null field parent_id from database');
  }
  return { id: id.toLowerCase(), parentId: parentId === null ? null : parentId.toLowerCase() };
}

/**
 * Traces `parent_id` links for `targetPageId` and returns ancestor ids ordered
 * root-first (`[rootId, ..., parentId]`), excluding the page itself. Pure and
 * non-mutating: ids are matched verbatim (no lowercasing or trimming of values).
 * Validation matches `computeExpectedClosure` and throws plain `Error` on empty
 * ids, duplicate `id`, self-parent, unknown `parentId` in `nodes`, a missing
 * `targetPageId`, or a cycle (`'cycle detected in ancestor chain'`).
 */
export function traceAncestorIds(
  nodes: readonly ClosurePageNode[],
  targetPageId: string,
): string[] {
  if (!isNonEmptyId(targetPageId)) {
    throw new Error('targetPageId must be a non-empty string');
  }
  const parentById = new Map<string, string | null>();
  for (const node of nodes) {
    if (!isNonEmptyId(node.id)) {
      throw new Error('page id must be a non-empty string');
    }
    if (parentById.has(node.id)) {
      throw new Error('duplicate page id');
    }
    if (node.parentId !== null) {
      if (!isNonEmptyId(node.parentId)) {
        throw new Error('parentId must be a non-empty string or null');
      }
      if (node.parentId === node.id) {
        throw new Error('page cannot be its own parent');
      }
    }
    parentById.set(node.id, node.parentId);
  }
  for (const [id, parentId] of parentById) {
    if (parentId !== null && !parentById.has(parentId)) {
      throw new Error(`unknown parent id referenced by page ${id}`);
    }
  }

  if (!parentById.has(targetPageId)) {
    throw new Error('target page not found in nodes');
  }
  const visited = new Set<string>([targetPageId]);
  const chain: string[] = [];
  let current = parentById.get(targetPageId) ?? null;
  while (current !== null) {
    if (visited.has(current)) {
      throw new Error('cycle detected in ancestor chain');
    }
    chain.push(current);
    visited.add(current);
    const next = parentById.get(current);
    if (next === undefined) {
      throw new Error('unknown parent id in ancestor chain');
    }
    current = next;
  }
  return chain.reverse();
}

/**
 * Read-only tenant ancestor lookup over `pages.parent_id` under workspace RLS.
 * Validates UUID format of `workspaceId` and `pageId` before any DB call
 * (`NotNoteError('invalid_body', ...)`), then inside one `withWorkspaceTransaction`
 * runs a single bound `SELECT` on `client` (`workspace_id = $1` with `[wsLower]`).
 * If `pageId` is not among the RLS-visible rows (missing, cross-workspace or in the trash), throws
 * non-disclosing `NotNoteError('page_not_found', 'Page not found')`. Returns lowercase
 * ancestor UUID strings root-first; a root page returns `[]`. Never writes.
 */
export async function listAncestorIds(
  pool: Pool,
  workspaceId: string,
  pageId: string,
): Promise<readonly string[]> {
  const wsLower = requireUuidLower(workspaceId, 'workspaceId');
  const pageLower = requireUuidLower(pageId, 'pageId');

  return withWorkspaceTransaction(pool, wsLower, async (client) => {
    const result = await client.query<Record<string, unknown>>(READ_PAGES_SQL, [wsLower]);
    const nodes: ClosurePageNode[] = result.rows.map(readPageRow);
    if (!nodes.some((node) => node.id === pageLower)) {
      throw new NotNoteError('page_not_found', 'Page not found');
    }
    return traceAncestorIds(nodes, pageLower);
  });
}
