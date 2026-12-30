import { NotNoteError } from '@notnote/shared';
import { Client, Pool } from 'pg';
import type { PoolClient, QueryArrayConfig, QueryConfig, QueryResult, Submittable } from 'pg';
import { describe, expect, it } from 'vitest';
import * as root from '../src/index.js';
import { listAncestorIds, traceAncestorIds } from '../src/index.js';
import type { ClosurePageNode } from '../src/index.js';

const WS_UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const WS_B_UUID = '7b1f6c2a-9e4d-4a1b-8c3d-123456789abc';
const ROOT_UUID = '11111111-1111-4111-8111-111111111111';
const MID_UUID = '22222222-2222-4222-8222-222222222222';
const LEAF_UUID = '33333333-3333-4333-8333-333333333333';
const OTHER_UUID = '44444444-4444-4444-8444-444444444444';
const MISSING_UUID = '55555555-5555-4555-8555-555555555555';

interface RecordedQuery {
  readonly text: string;
  readonly params: readonly unknown[] | undefined;
}

type Responder = (
  text: string,
  params: readonly unknown[] | undefined,
) => { readonly rows: readonly Record<string, unknown>[] };

function makeQueryResult(rows: Record<string, unknown>[]): QueryResult {
  return { command: 'SELECT', rowCount: rows.length, oid: 0, fields: [], rows };
}

function queryTextAndParams(
  queryTextOrConfig: string | QueryConfig | QueryArrayConfig,
  values?: readonly unknown[],
): { text: string; params: readonly unknown[] | undefined } {
  if (typeof queryTextOrConfig === 'string') {
    return { text: queryTextOrConfig, params: values };
  }
  const fromConfig: unknown = queryTextOrConfig.values;
  return {
    text: queryTextOrConfig.text,
    params: values ?? (Array.isArray(fromConfig) ? fromConfig : undefined),
  };
}

class FakePoolClient extends Client implements PoolClient {
  constructor(private readonly owner: FakePool) {
    super({ host: '127.0.0.1', port: 1, user: 'fake' });
  }

  override query<T extends Submittable>(queryStream: T): T;
  override query(queryConfig: QueryConfig | QueryArrayConfig): Promise<QueryResult>;
  override query(text: string, values?: readonly unknown[]): Promise<QueryResult>;
  override query(
    queryTextOrConfig: string | QueryConfig | QueryArrayConfig,
    values?: readonly unknown[],
  ): Promise<QueryResult> {
    const { text, params } = queryTextAndParams(queryTextOrConfig, values);
    const { owner } = this;
    owner.clientQueries.push({ text, params });
    if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
      owner.timeline.push(text);
      return Promise.resolve(makeQueryResult([]));
    }
    if (text.startsWith('SELECT set_config(')) {
      owner.timeline.push('set_config');
      return Promise.resolve(makeQueryResult([{ set_config: params?.[0] }]));
    }
    owner.timeline.push(text);
    try {
      const result = owner.responder(text, params);
      return Promise.resolve(makeQueryResult(result.rows.map((row) => ({ ...row }))));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  release(err?: Error | boolean): void {
    this.owner.releaseArgs.push(typeof err === 'boolean' ? err : undefined);
    this.owner.timeline.push('release');
  }
}

class FakePool extends Pool {
  readonly clientQueries: RecordedQuery[] = [];
  readonly poolQueries: RecordedQuery[] = [];
  readonly timeline: string[] = [];
  readonly releaseArgs: (boolean | undefined)[] = [];
  connectCalls = 0;
  responder: Responder;

  constructor(responder?: Responder) {
    super({ host: '127.0.0.1', port: 1, user: 'fake' });
    this.responder = responder ?? (() => ({ rows: [] }));
  }

  nonTxQueries(): readonly RecordedQuery[] {
    return this.clientQueries.filter(
      (q) => q.text !== 'BEGIN' && q.text !== 'COMMIT' && q.text !== 'ROLLBACK',
    );
  }

  dataSelects(): readonly RecordedQuery[] {
    return this.nonTxQueries().filter((q) => !q.text.startsWith('SELECT set_config('));
  }

  asPool(): Pool {
    return this;
  }

  override async connect(): Promise<PoolClient> {
    this.connectCalls += 1;
    return new FakePoolClient(this);
  }

  override query<T extends Submittable>(queryStream: T): T;
  override query(queryConfig: QueryConfig | QueryArrayConfig): Promise<QueryResult>;
  override query(text: string, values?: readonly unknown[]): Promise<QueryResult>;
  override query(
    queryTextOrConfig: string | QueryConfig | QueryArrayConfig,
    values?: readonly unknown[],
  ): Promise<QueryResult> {
    const { text, params } = queryTextAndParams(queryTextOrConfig, values);
    this.poolQueries.push({ text, params });
    return Promise.reject(new Error('pool.query must never be used by ancestry'));
  }
}

function frozenNodes(items: readonly ClosurePageNode[]): readonly ClosurePageNode[] {
  return Object.freeze(items.map((node) => Object.freeze({ ...node })));
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject');
}

function captureSyncError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('Expected function to throw');
}

function expectNotNoteErrorCode(value: unknown, code: string): void {
  expect(value).toBeInstanceOf(NotNoteError);
  if (!(value instanceof NotNoteError)) throw new Error('Expected a NotNoteError instance');
  expect(value.code).toBe(code);
}

describe('ancestry exports', () => {
  it('re-exports traceAncestorIds and listAncestorIds alongside existing exports', () => {
    expect(typeof root.traceAncestorIds).toBe('function');
    expect(typeof root.listAncestorIds).toBe('function');
    expect(typeof root.computeExpectedClosure).toBe('function');
    expect(typeof root.withWorkspaceTransaction).toBe('function');
    expect(Array.isArray(root.PROPERTY_TYPES)).toBe(true);
    const node: ClosurePageNode = { id: 'A', parentId: null };
    expect(node.id).toBe('A');
  });
});

describe('traceAncestorIds', () => {
  it('returns root-first ancestors [A, B] for A(root) -> B -> C target C, excluding target', () => {
    const nodes = frozenNodes([
      { id: 'C', parentId: 'B' },
      { id: 'A', parentId: null },
      { id: 'B', parentId: 'A' },
    ]);
    const before = nodes.map((node) => ({ ...node }));
    const result = traceAncestorIds(nodes, 'C');
    expect(result).toEqual(['A', 'B']);
    expect(result).not.toEqual(['B', 'A']);
    expect(result).not.toContain('C');
    expect(nodes).toEqual(before);
  });

  it('returns root-first order for deeper chains regardless of input node order', () => {
    const nodes = [
      { id: 'D', parentId: 'C' },
      { id: 'B', parentId: 'A' },
      { id: 'D2', parentId: 'D' },
      { id: 'A', parentId: null },
      { id: 'C', parentId: 'B' },
    ];
    expect(traceAncestorIds(nodes, 'D2')).toEqual(['A', 'B', 'C', 'D']);
  });

  it('returns [] for a root target or root-only graph and returns fresh arrays', () => {
    const nodes = frozenNodes([
      { id: 'A', parentId: null },
      { id: 'B', parentId: 'A' },
    ]);
    expect(traceAncestorIds(nodes, 'A')).toEqual([]);
    expect(traceAncestorIds([{ id: 'solo', parentId: null }], 'solo')).toEqual([]);
    const first = traceAncestorIds(nodes, 'B');
    first.push('mutated');
    expect(traceAncestorIds(nodes, 'B')).toEqual(['A']);
  });

  it('throws plain Error when target id is missing, empty, or whitespace-only', () => {
    const nodes = [{ id: 'A', parentId: null }];
    for (const target of ['missing', '', '   ']) {
      const err = captureSyncError(() => traceAncestorIds(nodes, target));
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(NotNoteError);
    }
    const missing = captureSyncError(() => traceAncestorIds(nodes, 'missing'));
    expect(missing).toBeInstanceOf(Error);
    if (!(missing instanceof Error)) throw new Error('Expected an Error instance');
    expect(missing.message).toBe('target page not found in nodes');
  });

  it('throws Error on self-parent, 2-node cycles, and 3-node cycles on target chain', () => {
    expect(() => traceAncestorIds([{ id: 'A', parentId: 'A' }], 'A')).toThrow(Error);
    expect(() =>
      traceAncestorIds(
        [
          { id: 'A', parentId: 'B' },
          { id: 'B', parentId: 'A' },
        ],
        'A',
      ),
    ).toThrow(Error);
    expect(() =>
      traceAncestorIds(
        [
          { id: 'A', parentId: 'B' },
          { id: 'B', parentId: 'C' },
          { id: 'C', parentId: 'A' },
        ],
        'C',
      ),
    ).toThrow('cycle detected in ancestor chain');
  });

  it('throws Error on unknown parent, duplicate id, empty id, and blank parentId', () => {
    const invalidNodes: readonly (readonly [ClosurePageNode, string])[] = [
      [{ id: 'B', parentId: 'missing' }, 'unknown parent id referenced by page B'],
      [{ id: 'A', parentId: null }, 'duplicate page id'],
      [{ id: '', parentId: null }, 'page id must be a non-empty string'],
      [{ id: '   ', parentId: null }, 'page id must be a non-empty string'],
      [{ id: 'B', parentId: '' }, 'parentId must be a non-empty string or null'],
      [{ id: 'B', parentId: '  ' }, 'parentId must be a non-empty string or null'],
    ];
    for (const [invalidNode, message] of invalidNodes) {
      const graph: readonly ClosurePageNode[] = [{ id: 'A', parentId: null }, invalidNode];
      const error = captureSyncError(() => traceAncestorIds(graph, 'A'));
      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw new Error('Expected an Error instance');
      expect(error.message).toBe(message);
    }
  });
});

describe('listAncestorIds', () => {
  const chainRows = [
    { id: LEAF_UUID.toUpperCase(), parent_id: MID_UUID.toUpperCase() },
    { id: ROOT_UUID.toUpperCase(), parent_id: null },
    { id: MID_UUID.toUpperCase(), parent_id: ROOT_UUID.toUpperCase() },
    { id: OTHER_UUID.toUpperCase(), parent_id: null },
  ];

  function poolWithChain(rows: readonly Record<string, unknown>[] = chainRows): FakePool {
    return new FakePool(() => ({ rows }));
  }

  it('runs one SELECT with lowercase $1 workspace param under RLS transaction and returns lowercase root-first chain', async () => {
    const fake = poolWithChain();
    const result = await listAncestorIds(
      fake.asPool(),
      WS_UUID.toUpperCase(),
      LEAF_UUID.toUpperCase(),
    );
    expect(result).toEqual([ROOT_UUID, MID_UUID]);

    expect(fake.connectCalls).toBe(1);
    expect(fake.poolQueries).toEqual([]);
    expect(fake.timeline[0]).toBe('BEGIN');
    expect(fake.timeline[1]).toBe('set_config');
    expect(fake.timeline.at(-2)).toBe('COMMIT');
    expect(fake.timeline.at(-1)).toBe('release');
    expect(fake.releaseArgs).toEqual([false]);

    const setConfig = fake.nonTxQueries().find((q) => q.text.startsWith('SELECT set_config('));
    expect(setConfig?.params?.[0]).toBe(WS_UUID);

    const data = fake.dataSelects();
    expect(data).toHaveLength(1);
    const query = data[0];
    expect(query).toBeDefined();
    if (query === undefined) throw new Error('Expected one data SELECT query');
    expect(query.text).toBe(
      'SELECT id, parent_id FROM pages WHERE workspace_id = $1 AND pages.trash_root_id IS NULL',
    );
    expect(query.text.trim().toUpperCase().startsWith('SELECT')).toBe(true);
    expect(query.text.toUpperCase()).not.toContain('INSERT');
    expect(query.text.toUpperCase()).not.toContain('UPDATE');
    expect(query.text.toUpperCase()).not.toContain('DELETE');
    expect(query.params).toEqual([WS_UUID]);
    expect(query.params?.[0]).toBe(WS_UUID);
    expect(query.text.includes(WS_UUID)).toBe(false);
    expect(query.text.includes(WS_UUID.toUpperCase())).toBe(false);
  });

  it('returns [] for a root page and exact direct parent list for a mid-level page', async () => {
    const rootResult = await listAncestorIds(poolWithChain().asPool(), WS_UUID, ROOT_UUID);
    expect(rootResult).toEqual([]);
    const midResult = await listAncestorIds(poolWithChain().asPool(), WS_UUID, MID_UUID);
    expect(midResult).toEqual([ROOT_UUID]);
  });

  it('throws NotNoteError page_not_found when target is missing or hidden by RLS, and rolls back', async () => {
    const fake = poolWithChain();
    const missingError = await captureError(listAncestorIds(fake.asPool(), WS_UUID, MISSING_UUID));
    expectNotNoteErrorCode(missingError, 'page_not_found');
    expect(fake.timeline).toContain('ROLLBACK');
    expect(fake.timeline).not.toContain('COMMIT');
    expect(fake.timeline.at(-1)).toBe('release');

    const rlsFiltered = new FakePool((_text, params) => ({
      rows: params?.[0] === WS_B_UUID ? [{ id: OTHER_UUID, parent_id: null }] : chainRows,
    }));
    const crossError = await captureError(
      listAncestorIds(rlsFiltered.asPool(), WS_B_UUID, LEAF_UUID),
    );
    expectNotNoteErrorCode(crossError, 'page_not_found');
  });

  it('rejects non-UUID workspaceId or pageId with invalid_body before pool.connect()', async () => {
    for (const bad of ['not-a-uuid', '', `${WS_UUID} `, '12345']) {
      const wsFake = poolWithChain();
      const wsError = await captureError(listAncestorIds(wsFake.asPool(), bad, LEAF_UUID));
      expectNotNoteErrorCode(wsError, 'invalid_body');
      expect(wsFake.connectCalls).toBe(0);
      expect(wsFake.clientQueries).toHaveLength(0);
      expect(wsFake.poolQueries).toHaveLength(0);

      const pageFake = poolWithChain();
      const pageError = await captureError(listAncestorIds(pageFake.asPool(), WS_UUID, bad));
      expectNotNoteErrorCode(pageError, 'invalid_body');
      expect(pageFake.connectCalls).toBe(0);
      expect(pageFake.clientQueries).toHaveLength(0);
      expect(pageFake.poolQueries).toHaveLength(0);
    }
  });

  it('rejects malformed database row fields with Error and rolls back', async () => {
    const fake = poolWithChain([{ id: LEAF_UUID, parent_id: 123 }]);
    const error = await captureError(listAncestorIds(fake.asPool(), WS_UUID, LEAF_UUID));
    expect(error).toBeInstanceOf(Error);
    expect(fake.timeline).toContain('ROLLBACK');
    expect(fake.timeline.at(-1)).toBe('release');
  });
});
