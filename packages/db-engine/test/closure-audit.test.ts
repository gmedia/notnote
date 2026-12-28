import { NotNoteError } from '@notnote/shared';
import { Client, Pool } from 'pg';
import type { PoolClient, QueryArrayConfig, QueryConfig, QueryResult, Submittable } from 'pg';
import { describe, expect, it } from 'vitest';
import * as root from '../src/index.js';
import {
  auditWorkspaceClosure,
  computeExpectedClosure,
  diffClosure,
  readClosureDelta,
  summarizeClosureDelta,
} from '../src/index.js';
import type {
  ClosureConsistencySummary,
  ClosureDelta,
  ClosureEdge,
  ClosurePageNode,
} from '../src/index.js';

const WS_UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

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
    return Promise.reject(new Error('pool.query must never be used by closure-audit'));
  }
}

function edge(pageId: string, ancestorId: string, depth: number): ClosureEdge {
  return { pageId, ancestorId, depth };
}

function frozenCopy<T>(value: readonly T[]): readonly T[] {
  return Object.freeze(value.map((item) => Object.freeze({ ...item })));
}

function captureSyncError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('Expected function to throw');
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject');
}

function expectErrorMessage(value: unknown, message: string): void {
  expect(value).toBeInstanceOf(Error);
  if (!(value instanceof Error)) throw new Error('Expected an Error instance');
  expect(value.message).toBe(message);
}

function expectNotNoteErrorCode(value: unknown, code: string): void {
  expect(value).toBeInstanceOf(NotNoteError);
  if (!(value instanceof NotNoteError)) throw new Error('Expected a NotNoteError instance');
  expect(value.code).toBe(code);
}

describe('closure-audit exports', () => {
  it('re-exports closure audit functions and types alongside existing exports', () => {
    expect(typeof root.computeExpectedClosure).toBe('function');
    expect(typeof root.diffClosure).toBe('function');
    expect(typeof root.summarizeClosureDelta).toBe('function');
    expect(typeof root.readClosureDelta).toBe('function');
    expect(typeof root.auditWorkspaceClosure).toBe('function');
    expect(typeof root.withWorkspaceTransaction).toBe('function');
    expect(typeof root.applyMigrations).toBe('function');
    expect(Array.isArray(root.PROPERTY_TYPES)).toBe(true);
    const _types: [ClosurePageNode, ClosureEdge, ClosureDelta, ClosureConsistencySummary] = [
      { id: 'A', parentId: null },
      edge('B', 'A', 1),
      diffClosure([], []),
      summarizeClosureDelta(diffClosure([], [])),
    ];
    expect(_types).toHaveLength(4);
  });
});

describe('computeExpectedClosure', () => {
  it('computes exact depths for chain A(root) -> B -> C without mutating nodes', () => {
    const nodes = frozenCopy<ClosurePageNode>([
      { id: 'C', parentId: 'B' },
      { id: 'A', parentId: null },
      { id: 'B', parentId: 'A' },
    ]);
    const result = computeExpectedClosure(nodes);
    expect(result).toEqual([
      { pageId: 'B', ancestorId: 'A', depth: 1 },
      { pageId: 'C', ancestorId: 'B', depth: 1 },
      { pageId: 'C', ancestorId: 'A', depth: 2 },
    ]);
    expect(result.filter((e) => e.pageId === 'A')).toEqual([]);
    expect(result.filter((e) => e.pageId === 'B')).toEqual([
      { pageId: 'B', ancestorId: 'A', depth: 1 },
    ]);
  });

  it('returns deterministic codepoint (not locale) pageId order and never self-ancestors', () => {
    const result = computeExpectedClosure([
      { id: 'a', parentId: 'Z' },
      { id: 'Z', parentId: 'A' },
      { id: 'A', parentId: null },
    ]);
    expect(result.map((e) => `${e.pageId}:${e.ancestorId}:${e.depth}`)).toEqual([
      'Z:A:1',
      'a:Z:1',
      'a:A:2',
    ]);
    for (const e of result) {
      expect(e.pageId).not.toBe(e.ancestorId);
    }
  });

  it('returns empty closure for root-only graph and empty input', () => {
    expect(computeExpectedClosure([])).toEqual([]);
    expect(computeExpectedClosure([{ id: 'root', parentId: null }])).toEqual([]);
  });

  it('throws Error on self-parent', () => {
    expect(() => computeExpectedClosure([{ id: 'A', parentId: 'A' }])).toThrow(Error);
  });

  it('throws Error on parentId referencing unknown id', () => {
    expect(() =>
      computeExpectedClosure([
        { id: 'A', parentId: null },
        { id: 'B', parentId: 'missing' },
      ]),
    ).toThrow(Error);
  });

  it('throws cycle error on 2-node and longer cycles without partial output', () => {
    const twoCycle = captureSyncError(() =>
      computeExpectedClosure([
        { id: 'A', parentId: 'B' },
        { id: 'B', parentId: 'A' },
      ]),
    );
    expectErrorMessage(twoCycle, 'cycle detected in page parent chain');
    expect(() =>
      computeExpectedClosure([
        { id: 'A', parentId: 'C' },
        { id: 'B', parentId: 'A' },
        { id: 'C', parentId: 'B' },
      ]),
    ).toThrow('cycle detected in page parent chain');
  });

  it('throws exact duplicate page id error and rejects empty ids', () => {
    const dup = captureSyncError(() =>
      computeExpectedClosure([
        { id: 'A', parentId: null },
        { id: 'A', parentId: null },
      ]),
    );
    expectErrorMessage(dup, 'duplicate page id');
    expect(() => computeExpectedClosure([{ id: '', parentId: null }])).toThrow(Error);
    expect(() => computeExpectedClosure([{ id: '   ', parentId: null }])).toThrow(Error);
  });
});

describe('diffClosure', () => {
  const expected = frozenCopy([edge('B', 'A', 1), edge('C', 'B', 1), edge('C', 'A', 2)]);

  it('marks identical sets consistent with empty missing/extra and samples', () => {
    const actual = frozenCopy([edge('C', 'A', 2), edge('B', 'A', 1), edge('C', 'B', 1)]);
    const delta = diffClosure(expected, actual);
    expect(delta).toEqual({
      expectedCount: 3,
      actualCount: 3,
      missing: [],
      extra: [],
      isConsistent: true,
    });
    const summary = summarizeClosureDelta(delta);
    expect(summary).toEqual({
      isConsistent: true,
      expectedCount: 3,
      actualCount: 3,
      missingCount: 0,
      extraCount: 0,
      missingSample: [],
      extraSample: [],
    });
  });

  it('detects a missing edge', () => {
    const delta = diffClosure(expected, [edge('B', 'A', 1), edge('C', 'B', 1)]);
    expect(delta.isConsistent).toBe(false);
    expect(delta.expectedCount).toBe(3);
    expect(delta.actualCount).toBe(2);
    expect(delta.missing).toEqual([edge('C', 'A', 2)]);
    expect(delta.extra).toEqual([]);
  });

  it('detects an extra edge', () => {
    const delta = diffClosure(expected, [...expected, edge('C', 'Z', 3)]);
    expect(delta.isConsistent).toBe(false);
    expect(delta.missing).toEqual([]);
    expect(delta.extra).toEqual([edge('C', 'Z', 3)]);
  });

  it('reports depth mismatch in both missing (expected depth) and extra (stored depth)', () => {
    const delta = diffClosure(expected, [edge('B', 'A', 1), edge('C', 'B', 1), edge('C', 'A', 1)]);
    expect(delta.isConsistent).toBe(false);
    expect(delta.expectedCount).toBe(3);
    expect(delta.actualCount).toBe(3);
    expect(delta.missing).toEqual([edge('C', 'A', 2)]);
    expect(delta.extra).toEqual([edge('C', 'A', 1)]);
    const summary = summarizeClosureDelta(delta);
    expect(summary.missingCount).toBe(1);
    expect(summary.extraCount).toBe(1);
  });

  it('sorts missing and extra deterministically by pageId codepoint, depth, then ancestorId', () => {
    const exp = [
      edge('b', 'z', 2),
      edge('a', 'y', 2),
      edge('a', 'x', 1),
      edge('a', 'w', 2),
      edge('B', 'q', 1),
    ];
    const delta = diffClosure(frozenCopy(exp), []);
    expect(delta.missing).toEqual([
      edge('B', 'q', 1),
      edge('a', 'x', 1),
      edge('a', 'w', 2),
      edge('a', 'y', 2),
      edge('b', 'z', 2),
    ]);
  });
});

describe('summarizeClosureDelta', () => {
  it('uses default sampleLimit 10, respects custom limit 2, and never mutates delta arrays', () => {
    const many = Array.from({ length: 15 }, (_, i) => edge(`p${i}`, 'root', i + 1));
    const delta: ClosureDelta = {
      expectedCount: 15,
      actualCount: 0,
      missing: Object.freeze(many.map((e) => Object.freeze(e))),
      extra: [],
      isConsistent: false,
    };
    const def = summarizeClosureDelta(delta);
    expect(def.missingCount).toBe(15);
    expect(def.missingSample).toHaveLength(10);
    expect(def.missingSample).not.toBe(delta.missing);
    expect(def.missingSample[0]).toEqual(many[0]);

    const two = summarizeClosureDelta(delta, 2);
    expect(two.missingCount).toBe(15);
    expect(two.missingSample).toEqual([many[0], many[1]]);
    expect(two.extraSample).toEqual([]);

    const hundred = summarizeClosureDelta(delta, 100);
    expect(hundred.missingSample).toHaveLength(15);
  });

  it('rejects sampleLimit outside integer 1..100', () => {
    const delta = diffClosure([], []);
    for (const limit of [0, 1.5, 101, -1, NaN, Infinity]) {
      expect(() => summarizeClosureDelta(delta, limit)).toThrow(Error);
    }
  });
});

describe('readClosureDelta and auditWorkspaceClosure', () => {
  const pagesRows = [
    { id: 'page-c', parent_id: 'page-b' },
    { id: 'page-a', parent_id: null },
    { id: 'page-b', parent_id: 'page-a' },
  ];
  const cleanEdges = [
    { page_id: 'page-c', ancestor_id: 'page-a', depth: 2 },
    { page_id: 'page-b', ancestor_id: 'page-a', depth: 1 },
    { page_id: 'page-c', ancestor_id: 'page-b', depth: 1 },
  ];

  function makePoolWithRows(
    pages: readonly Record<string, unknown>[],
    ancestors: readonly Record<string, unknown>[],
    failOn?: string,
  ): FakePool {
    return new FakePool((text) => {
      if (text.includes('FROM pages')) return { rows: pages };
      if (text.includes('FROM page_ancestors')) {
        if (failOn !== undefined) throw new Error(failOn);
        return { rows: ancestors };
      }
      return { rows: [] };
    });
  }

  it('reads closure via two SELECTs inside withWorkspaceTransaction and returns expected delta', async () => {
    const fake = makePoolWithRows(pagesRows, cleanEdges);
    const delta = await readClosureDelta(fake.asPool(), WS_UUID);
    expect(delta).toEqual({
      expectedCount: 3,
      actualCount: 3,
      missing: [],
      extra: [],
      isConsistent: true,
    });

    expect(fake.connectCalls).toBe(1);
    expect(fake.poolQueries).toEqual([]);
    expect(fake.timeline[0]).toBe('BEGIN');
    expect(fake.timeline[1]).toBe('set_config');
    expect(fake.timeline.at(-2)).toBe('COMMIT');
    expect(fake.timeline.at(-1)).toBe('release');
    expect(fake.releaseArgs).toHaveLength(1);
    expect(fake.dataSelects()).toHaveLength(2);

    const nonTx = fake.nonTxQueries();
    for (const q of nonTx) {
      expect(q.text.trim().toUpperCase().startsWith('SELECT')).toBe(true);
      expect(q.params?.[0]).toBe(WS_UUID);
      expect(q.text.includes(WS_UUID)).toBe(false);
    }
  });

  it('reports missing and extra edges from controlled stored rows and returns summary with samples', async () => {
    const missingOne = cleanEdges.slice(1);
    const withExtra = [...missingOne, { page_id: 'page-c', ancestor_id: 'page-x', depth: 3 }];
    const fake = makePoolWithRows(pagesRows, withExtra);
    const delta = await readClosureDelta(fake.asPool(), WS_UUID);
    expect(delta.isConsistent).toBe(false);
    expect(delta.expectedCount).toBe(3);
    expect(delta.actualCount).toBe(3);
    expect(delta.missing).toEqual([edge('page-c', 'page-a', 2)]);
    expect(delta.extra).toEqual([edge('page-c', 'page-x', 3)]);

    const summary = await auditWorkspaceClosure(fake.asPool(), WS_UUID);
    expect(summary).toEqual({
      isConsistent: false,
      expectedCount: 3,
      actualCount: 3,
      missingCount: 1,
      extraCount: 1,
      missingSample: [edge('page-c', 'page-a', 2)],
      extraSample: [edge('page-c', 'page-x', 3)],
    });
    expect(fake.connectCalls).toBe(2);
  });

  it('rolls back and releases client when a SELECT fails', async () => {
    const fake = makePoolWithRows(pagesRows, [], 'synthetic select failure');
    const error = await captureError(readClosureDelta(fake.asPool(), WS_UUID));
    expectErrorMessage(error, 'synthetic select failure');
    expect(fake.timeline).toContain('ROLLBACK');
    expect(fake.timeline).not.toContain('COMMIT');
    expect(fake.timeline.at(-1)).toBe('release');
    expect(fake.releaseArgs).toHaveLength(1);
  });

  it('propagates cycle graph errors inside transaction and rolls back without fabricating result', async () => {
    const cyclePages = [
      { id: 'page-a', parent_id: 'page-b' },
      { id: 'page-b', parent_id: 'page-a' },
    ];
    const fake = makePoolWithRows(cyclePages, []);
    const error = await captureError(readClosureDelta(fake.asPool(), WS_UUID));
    expectErrorMessage(error, 'cycle detected in page parent chain');
    expect(fake.timeline).toContain('ROLLBACK');
    expect(fake.timeline).not.toContain('COMMIT');
    expect(fake.timeline.at(-1)).toBe('release');
  });

  it('rejects non-integer depth values from database rows with Error', async () => {
    const badDepth = [{ page_id: 'page-b', ancestor_id: 'page-a', depth: '1' }];
    const fake = makePoolWithRows(pagesRows, badDepth);
    await expect(readClosureDelta(fake.asPool(), WS_UUID)).rejects.toThrow(Error);
    expect(fake.timeline).toContain('ROLLBACK');
  });

  it('rejects non-UUID workspaceId with NotNoteError invalid_body before pool.connect()', async () => {
    for (const bad of ['not-a-uuid', '', `${WS_UUID} `, '12345']) {
      const fake = makePoolWithRows(pagesRows, cleanEdges);
      const error = await captureError(readClosureDelta(fake.asPool(), bad));
      expectNotNoteErrorCode(error, 'invalid_body');
      const auditError = await captureError(auditWorkspaceClosure(fake.asPool(), bad));
      expectNotNoteErrorCode(auditError, 'invalid_body');
      expect(fake.connectCalls).toBe(0);
      expect(fake.clientQueries).toHaveLength(0);
    }
  });
});
