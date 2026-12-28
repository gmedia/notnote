import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import { withWorkspaceTransaction } from './tenant-transaction.js';

export interface ClosurePageNode {
  readonly id: string;
  readonly parentId: string | null;
}

export interface ClosureEdge {
  readonly pageId: string;
  readonly ancestorId: string;
  readonly depth: number;
}

export interface ClosureDelta {
  readonly expectedCount: number;
  readonly actualCount: number;
  readonly missing: readonly ClosureEdge[];
  readonly extra: readonly ClosureEdge[];
  readonly isConsistent: boolean;
}

export interface ClosureConsistencySummary {
  readonly isConsistent: boolean;
  readonly expectedCount: number;
  readonly actualCount: number;
  readonly missingCount: number;
  readonly extraCount: number;
  readonly missingSample: readonly ClosureEdge[];
  readonly extraSample: readonly ClosureEdge[];
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_SEPARATOR = '\u001f';
const DEFAULT_SAMPLE_LIMIT = 10;
const MIN_SAMPLE_LIMIT = 1;
const MAX_SAMPLE_LIMIT = 100;

const READ_PAGES_SQL =
  'SELECT id::text AS id, parent_id::text AS parent_id FROM pages WHERE workspace_id = $1 ORDER BY id ASC';
const READ_ANCESTORS_SQL =
  'SELECT page_id::text AS page_id, ancestor_id::text AS ancestor_id, depth FROM page_ancestors WHERE workspace_id = $1';

function isNonEmptyId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Canonical order: `pageId` codepoint ascending, then `depth` ascending, then `ancestorId`. */
function compareEdges(a: ClosureEdge, b: ClosureEdge): number {
  const byPage = compareStrings(a.pageId, b.pageId);
  if (byPage !== 0) return byPage;
  if (a.depth !== b.depth) return a.depth - b.depth;
  return compareStrings(a.ancestorId, b.ancestorId);
}

function pairKey(edge: ClosureEdge): string {
  return `${edge.pageId}${KEY_SEPARATOR}${edge.ancestorId}`;
}

function copyEdge(edge: ClosureEdge): ClosureEdge {
  return { pageId: edge.pageId, ancestorId: edge.ancestorId, depth: edge.depth };
}

/**
 * Computes expected ancestor closure edges from `parent_id` links. `depth` 1 is the
 * direct parent, `depth` 2 the grandparent, and a page is never its own ancestor.
 * Ids are used verbatim after validating non-empty non-whitespace strings. Fails fast
 * with `Error` on duplicate `id` (`'duplicate page id'`), self-parent, `parentId`
 * referencing an unknown `id` in `nodes`, or a parent cycle
 * (`'cycle detected in page parent chain'`). Output is sorted by `(pageId, depth)` with
 * a `<`/`>` codepoint comparator. Never mutates `nodes`.
 */
export function computeExpectedClosure(nodes: readonly ClosurePageNode[]): readonly ClosureEdge[] {
  const parents = new Map<string, string | null>();
  for (const node of nodes) {
    if (!isNonEmptyId(node.id)) {
      throw new Error('page id must be a non-empty string');
    }
    if (parents.has(node.id)) {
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
    parents.set(node.id, node.parentId);
  }
  for (const [id, parentId] of parents) {
    if (parentId !== null && !parents.has(parentId)) {
      throw new Error(`unknown parent id referenced by page ${id}`);
    }
  }

  const edges: ClosureEdge[] = [];
  const sortedIds = Array.from(parents.keys()).sort(compareStrings);
  for (const id of sortedIds) {
    const visited = new Set<string>([id]);
    let current = parents.get(id) ?? null;
    let depth = 1;
    while (current !== null) {
      if (visited.has(current)) {
        throw new Error('cycle detected in page parent chain');
      }
      edges.push({ pageId: id, ancestorId: current, depth });
      visited.add(current);
      current = parents.get(current) ?? null;
      depth += 1;
    }
  }
  return edges.sort(compareEdges);
}

/**
 * Diffs expected against stored closure rows keyed by `(pageId, ancestorId)` separated
 * by `\u001f` in `Map`s. Missing pairs go to `missing`, extra pairs to `extra`. A pair
 * present on both sides with a different `depth` is emitted in `missing` (expected edge
 * with expected depth) AND in `extra` (actual edge with stored depth), counting as
 * 1 missing + 1 extra. `missing` and `extra` are fresh sorted arrays (`pageId` codepoint,
 * then `depth`, then `ancestorId`). Inputs are never mutated.
 */
export function diffClosure(
  expected: readonly ClosureEdge[],
  actual: readonly ClosureEdge[],
): ClosureDelta {
  const expectedByKey = new Map<string, ClosureEdge>();
  for (const edge of expected) {
    expectedByKey.set(pairKey(edge), edge);
  }
  const actualByKey = new Map<string, ClosureEdge>();
  for (const edge of actual) {
    actualByKey.set(pairKey(edge), edge);
  }

  const missing: ClosureEdge[] = [];
  const extra: ClosureEdge[] = [];
  for (const [key, exp] of expectedByKey) {
    const act = actualByKey.get(key);
    if (act === undefined) {
      missing.push(copyEdge(exp));
    } else if (act.depth !== exp.depth) {
      missing.push(copyEdge(exp));
      extra.push(copyEdge(act));
    }
  }
  for (const [key, act] of actualByKey) {
    if (!expectedByKey.has(key)) {
      extra.push(copyEdge(act));
    }
  }
  missing.sort(compareEdges);
  extra.sort(compareEdges);
  return {
    expectedCount: expected.length,
    actualCount: actual.length,
    missing,
    extra,
    isConsistent: missing.length === 0 && extra.length === 0,
  };
}

/**
 * Summarizes a closure delta. `sampleLimit` defaults to 10 and must be an integer in
 * 1..100 (else throws `Error`). Sample arrays are new slices; `delta` is never mutated.
 */
export function summarizeClosureDelta(
  delta: ClosureDelta,
  sampleLimit?: number,
): ClosureConsistencySummary {
  const limit = sampleLimit ?? DEFAULT_SAMPLE_LIMIT;
  if (!Number.isInteger(limit) || limit < MIN_SAMPLE_LIMIT || limit > MAX_SAMPLE_LIMIT) {
    throw new Error('sampleLimit must be an integer between 1 and 100');
  }
  return {
    isConsistent: delta.isConsistent,
    expectedCount: delta.expectedCount,
    actualCount: delta.actualCount,
    missingCount: delta.missing.length,
    extraCount: delta.extra.length,
    missingSample: delta.missing.slice(0, limit),
    extraSample: delta.extra.slice(0, limit),
  };
}

function requireTextField(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Expected string field ${field} from database`);
  }
  return value;
}

function readNullableText(value: unknown, field: string): string | null {
  if (value === null) return null;
  return requireTextField(value, field);
}

function readDepth(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value))
    throw new Error('Expected integer depth');
  return value;
}

/**
 * Strictly read-only tenant closure reader. Validates `workspaceId` UUID format before any DB call
 * (`NotNoteError('invalid_body', ...)`), then inside one `withWorkspaceTransaction` runs ONLY two bound
 * `SELECT` statements on `client` (`workspace_id = $1` on `pages` and `page_ancestors`) and returns
 * `diffClosure` of expected vs stored closure. Graph errors propagate and roll back the transaction.
 */
export async function readClosureDelta(pool: Pool, workspaceId: string): Promise<ClosureDelta> {
  if (typeof workspaceId !== 'string' || !UUID_PATTERN.test(workspaceId)) {
    throw new NotNoteError('invalid_body', 'workspaceId must be a valid UUID');
  }
  return withWorkspaceTransaction(pool, workspaceId, async (client) => {
    const pagesResult = await client.query<Record<string, unknown>>(READ_PAGES_SQL, [workspaceId]);
    const ancestorsResult = await client.query<Record<string, unknown>>(READ_ANCESTORS_SQL, [
      workspaceId,
    ]);
    const nodes: ClosurePageNode[] = pagesResult.rows.map((row) => ({
      id: requireTextField(row.id, 'id'),
      parentId: readNullableText(row.parent_id, 'parent_id'),
    }));
    const stored: ClosureEdge[] = ancestorsResult.rows.map((row) => ({
      pageId: requireTextField(row.page_id, 'page_id'),
      ancestorId: requireTextField(row.ancestor_id, 'ancestor_id'),
      depth: readDepth(row.depth),
    }));
    return diffClosure(computeExpectedClosure(nodes), stored);
  });
}

/** Runs `readClosureDelta` and `summarizeClosureDelta` with no extra DB queries beyond its two `SELECT`s. */
export async function auditWorkspaceClosure(
  pool: Pool,
  workspaceId: string,
): Promise<ClosureConsistencySummary> {
  const delta = await readClosureDelta(pool, workspaceId);
  return summarizeClosureDelta(delta);
}
