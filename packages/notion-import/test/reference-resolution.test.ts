import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FIDELITY_TARGETS,
  NOTION_BLOCK_MAP,
  buildFidelityReport,
  evaluateFidelityTargets,
  isNativeMapping,
  resolvePageLinks,
  resolveRelationEdges,
} from '../src/index.js';
import type { PageLinkInput, PageLinkResolution, RelationTripleInput } from '../src/index.js';

function itemAt<T>(items: readonly T[], index: number): T {
  const item = items.at(index);
  if (item === undefined) {
    throw new Error(`Expected an item at index ${index}`);
  }
  return item;
}

function expectNonNegativeSafeCounts(counts: readonly number[]): void {
  for (const value of counts) {
    expect(Number.isNaN(value)).toBe(false);
    expect(Number.isSafeInteger(value)).toBe(true);
    expect(value >= 0).toBe(true);
  }
}

function makeStructuralReadonlyMap(
  entries: ReadonlyArray<readonly [string, string]>,
): ReadonlyMap<string, string> {
  const backing = new Map<string, string>();
  for (const [key, value] of entries) {
    backing.set(key, value);
  }
  return {
    get size(): number {
      return backing.size;
    },
    get: (key: string): string | undefined => backing.get(key),
    has: (key: string): boolean => backing.has(key),
    entries: () => backing.entries(),
    keys: () => backing.keys(),
    values: () => backing.values(),
    forEach: (
      callbackfn: (value: string, key: string, map: ReadonlyMap<string, string>) => void,
    ): void => {
      backing.forEach((value, key) => callbackfn(value, key, backing));
    },
    [Symbol.iterator]: () => backing.entries(),
  };
}

function evaluateLinksAndRelations(
  pageLinks: PageLinkResolution,
  relationsTotal: number,
  relationsValid: number,
) {
  const report = buildFidelityReport({
    pagesTotal: 1,
    pagesImported: 1,
    blocksTotal: 100,
    blocksNative: 100,
    linksTotal: pageLinks.linksTotal,
    linksResolved: pageLinks.linksResolved,
    relationsTotal,
    relationsValid,
    unsupported: [],
    generatedAt: '2026-12-28T00:00:00.000Z',
  });
  return evaluateFidelityTargets(report, { expected: 0, retrieved: 0 }, DEFAULT_FIDELITY_TARGETS);
}

describe('resolvePageLinks', () => {
  it('resolves happy paths and partial failures without deduplicating link occurrences', () => {
    const pageIdByKey = new Map([
      ['p1', 'uuid-A'],
      ['p2', 'uuid-B'],
    ]);
    const links: readonly PageLinkInput[] = [
      { fromPageKey: 'p1', toPageKey: 'p2' },
      { fromPageKey: 'p1', toPageKey: 'p2' },
      { fromPageKey: 'p1', toPageKey: 'missingKey' },
      { fromPageKey: 'missingFrom', toPageKey: 'p2' },
      { fromPageKey: 'p1', toPageKey: '' },
    ];

    const result = resolvePageLinks(links, pageIdByKey);

    expect(result.linksTotal).toBe(5);
    expect(result.linksResolved).toBe(2);
    expect(result.resolved).toHaveLength(2);
    expect(result.resolved).toEqual([
      { fromPageId: 'uuid-A', toPageId: 'uuid-B' },
      { fromPageId: 'uuid-A', toPageId: 'uuid-B' },
    ]);
    expect(itemAt(result.resolved, 0)).not.toBe(itemAt(result.resolved, 1));

    expect(result.unresolved).toHaveLength(3);
    expect(result.unresolved).toEqual([
      { fromPageKey: 'p1', toPageKey: 'missingKey' },
      { fromPageKey: 'missingFrom', toPageKey: 'p2' },
      { fromPageKey: 'p1', toPageKey: '' },
    ]);
    expect(result.resolved.length).toBe(result.linksResolved);
    expect(result.linksResolved + result.unresolved.length).toBe(result.linksTotal);
    expectNonNegativeSafeCounts([result.linksTotal, result.linksResolved]);
  });

  it('returns empty outputs and zero counts for empty links (zero-denominator safe)', () => {
    const result = resolvePageLinks([], new Map([['p1', 'uuid-A']]));
    expect(result).toEqual({
      resolved: [],
      linksTotal: 0,
      linksResolved: 0,
      unresolved: [],
    });

    const evaluation = evaluateLinksAndRelations(result, 0, 0);
    expect(evaluation.metrics.linkResolution).toBe(1);
    expect(evaluation.passes.linkResolution).toBe(true);
    expect(evaluation.metrics.relationIntegrity).toBe(1);
    expect(evaluation.passes.relationIntegrity).toBe(true);
  });

  it('feeds exact link counts into the §4.6 linkResolution fidelity metric', () => {
    const pageIdByKey = new Map([
      ['src', 'page-src'],
      ['dst', 'page-dst'],
    ]);
    const links: PageLinkInput[] = [];
    for (let i = 0; i < 49; i += 1) {
      links.push({ fromPageKey: 'src', toPageKey: 'dst' });
    }
    links.push({ fromPageKey: 'src', toPageKey: 'not-imported' });

    const result = resolvePageLinks(links, pageIdByKey);
    expect(result.linksTotal).toBe(50);
    expect(result.linksResolved).toBe(49);
    expect(result.unresolved).toEqual([{ fromPageKey: 'src', toPageKey: 'not-imported' }]);

    const evaluation = evaluateLinksAndRelations(result, 0, 0);
    expect(evaluation.metrics.linkResolution).toBe(0.98);
    expect(evaluation.passes.linkResolution).toBe(true);
  });

  it('returns space-padded mapped IDs verbatim while rejecting blank mapped values', () => {
    const pageIdByKey = new Map([
      ['p1', '  uuid-A  '],
      ['blankMapped', '   '],
      ['tabMapped', '\t'],
    ]);
    const result = resolvePageLinks(
      [
        { fromPageKey: 'p1', toPageKey: 'p1' },
        { fromPageKey: 'p1', toPageKey: 'blankMapped' },
        { fromPageKey: 'tabMapped', toPageKey: 'p1' },
      ],
      pageIdByKey,
    );

    expect(result.linksTotal).toBe(3);
    expect(result.linksResolved).toBe(1);
    expect(result.resolved).toEqual([{ fromPageId: '  uuid-A  ', toPageId: '  uuid-A  ' }]);
    expect(itemAt(result.resolved, 0)?.fromPageId).toBe('  uuid-A  ');
    expect(result.unresolved).toEqual([
      { fromPageKey: 'p1', toPageKey: 'blankMapped' },
      { fromPageKey: 'tabMapped', toPageKey: 'p1' },
    ]);
  });

  it('rejects empty and whitespace-only keys even when present in the lookup map', () => {
    const pageIdByKey = new Map([
      ['', 'uuid-empty-key'],
      ['   ', 'uuid-space-key'],
      ['p1', 'uuid-A'],
    ]);
    const result = resolvePageLinks(
      [
        { fromPageKey: '', toPageKey: 'p1' },
        { fromPageKey: 'p1', toPageKey: '' },
        { fromPageKey: '   ', toPageKey: 'p1' },
        { fromPageKey: 'p1', toPageKey: ' \t\n ' },
      ],
      pageIdByKey,
    );

    expect(result.linksTotal).toBe(4);
    expect(result.linksResolved).toBe(0);
    expect(result.resolved).toEqual([]);
    expect(result.unresolved).toEqual([
      { fromPageKey: '', toPageKey: 'p1' },
      { fromPageKey: 'p1', toPageKey: '' },
      { fromPageKey: '   ', toPageKey: 'p1' },
      { fromPageKey: 'p1', toPageKey: ' \t\n ' },
    ]);
  });

  it('preserves input order deterministically and accepts a non-Map ReadonlyMap', () => {
    const pageIdByKey = makeStructuralReadonlyMap([
      ['p1', 'id-1'],
      ['p2', 'id-2'],
    ]);
    expect(pageIdByKey instanceof Map).toBe(false);

    const links = [
      { fromPageKey: 'p2', toPageKey: 'missing-1' },
      { fromPageKey: 'p1', toPageKey: 'p2' },
      { fromPageKey: 'missing-2', toPageKey: 'p2' },
      { fromPageKey: 'p2', toPageKey: 'p1' },
    ];

    const first = resolvePageLinks(links, pageIdByKey);
    const second = resolvePageLinks(links, pageIdByKey);
    expect(first).toEqual(second);
    expect(first.resolved).not.toBe(second.resolved);
    expect(first.unresolved).not.toBe(second.unresolved);

    expect(first.resolved).toEqual([
      { fromPageId: 'id-1', toPageId: 'id-2' },
      { fromPageId: 'id-2', toPageId: 'id-1' },
    ]);
    expect(first.unresolved).toEqual([
      { fromPageKey: 'p2', toPageKey: 'missing-1' },
      { fromPageKey: 'missing-2', toPageKey: 'p2' },
    ]);
  });
});

describe('resolveRelationEdges', () => {
  it('resolves the six-triple matrix separating relationsValid from deduplicated edges', () => {
    const propertyIdByKey = new Map([['rel1', 'prop-uuid-1']]);
    const rowIdByKey = new Map([
      ['r1', 'row-1'],
      ['r2', 'row-2'],
    ]);
    const relations: readonly RelationTripleInput[] = [
      { propertyKey: 'rel1', sourceRowKey: 'r1', targetRowKey: 'r2' },
      { propertyKey: 'rel1', sourceRowKey: 'r1', targetRowKey: 'r2' },
      { propertyKey: 'rel1', sourceRowKey: 'r2', targetRowKey: 'r1' },
      { propertyKey: 'rel1', sourceRowKey: 'r1', targetRowKey: 'r1' },
      { propertyKey: 'rel1', sourceRowKey: 'r1', targetRowKey: 'missing-row' },
      { propertyKey: 'unknown-prop', sourceRowKey: 'r1', targetRowKey: 'r2' },
    ];

    const result = resolveRelationEdges({ relations, propertyIdByKey, rowIdByKey });

    expect(result.relationsTotal).toBe(6);
    expect(result.relationsValid).toBe(4);
    expect(result.unresolved).toHaveLength(2);
    expect(result.unresolved).toEqual([
      { propertyKey: 'rel1', sourceRowKey: 'r1', targetRowKey: 'missing-row' },
      { propertyKey: 'unknown-prop', sourceRowKey: 'r1', targetRowKey: 'r2' },
    ]);
    expect(result.relationsValid + result.unresolved.length).toBe(result.relationsTotal);

    expect(result.edges).toHaveLength(3);
    expect(result.edges.length).toBeLessThanOrEqual(result.relationsValid);
    expect(result.edges).toEqual([
      { propertyId: 'prop-uuid-1', sourceRowId: 'row-1', targetRowId: 'row-2' },
      { propertyId: 'prop-uuid-1', sourceRowId: 'row-2', targetRowId: 'row-1' },
      { propertyId: 'prop-uuid-1', sourceRowId: 'row-1', targetRowId: 'row-1' },
    ]);
    expectNonNegativeSafeCounts([result.relationsTotal, result.relationsValid]);

    const links = resolvePageLinks([], new Map());
    const evaluation = evaluateLinksAndRelations(
      links,
      result.relationsTotal,
      result.relationsValid,
    );
    expect(evaluation.metrics.relationIntegrity).toBeCloseTo(4 / 6, 12);
    expect(evaluation.passes.relationIntegrity).toBe(false);
  });

  it('keeps unresolved missing-source, blank-key, and blank-value triples out of edges and counts', () => {
    const propertyIdByKey = new Map([
      ['rel1', 'prop-uuid-1'],
      ['blankProp', '   '],
      ['', 'prop-empty-key'],
    ]);
    const rowIdByKey = new Map([
      ['r1', 'row-1'],
      ['r2', 'row-2'],
      ['blankRow', '  '],
      ['', 'row-empty-key'],
    ]);
    const relations: readonly RelationTripleInput[] = [
      { propertyKey: 'rel1', sourceRowKey: 'missing-source', targetRowKey: 'r2' },
      { propertyKey: 'rel1', sourceRowKey: '', targetRowKey: 'r2' },
      { propertyKey: 'rel1', sourceRowKey: 'r1', targetRowKey: '' },
      { propertyKey: 'rel1', sourceRowKey: '   ', targetRowKey: 'r2' },
      { propertyKey: 'blankProp', sourceRowKey: 'r1', targetRowKey: 'r2' },
      { propertyKey: ' \t ', sourceRowKey: 'r1', targetRowKey: 'r2' },
      { propertyKey: 'rel1', sourceRowKey: 'blankRow', targetRowKey: 'r2' },
      { propertyKey: 'rel1', sourceRowKey: 'r2', targetRowKey: 'r2' },
    ];

    const result = resolveRelationEdges({ relations, propertyIdByKey, rowIdByKey });

    expect(result.relationsTotal).toBe(8);
    expect(result.relationsValid).toBe(1);
    expect(result.unresolved).toHaveLength(7);
    expect(result.unresolved).toEqual(relations.slice(0, 7));
    expect(result.relationsValid + result.unresolved.length).toBe(result.relationsTotal);
    expect(result.edges).toEqual([
      { propertyId: 'prop-uuid-1', sourceRowId: 'row-2', targetRowId: 'row-2' },
    ]);
    expect(result.edges.length).toBeLessThanOrEqual(result.relationsValid);
  });

  it('returns verbatim space-padded property and row IDs and separates edges by propertyId', () => {
    const propertyIdByKey = new Map([
      ['relA', ' prop-A '],
      ['relB', 'prop-B'],
    ]);
    const rowIdByKey = new Map([
      ['r1', ' row-1 '],
      ['r2', 'row-2'],
    ]);
    const relations = [
      { propertyKey: 'relA', sourceRowKey: 'r1', targetRowKey: 'r2' },
      { propertyKey: 'relA', sourceRowKey: 'r1', targetRowKey: 'r2' },
      { propertyKey: 'relB', sourceRowKey: 'r1', targetRowKey: 'r2' },
    ];

    const result = resolveRelationEdges({ relations, propertyIdByKey, rowIdByKey });

    expect(result.relationsTotal).toBe(3);
    expect(result.relationsValid).toBe(3);
    expect(result.unresolved).toEqual([]);
    expect(result.edges).toEqual([
      { propertyId: ' prop-A ', sourceRowId: ' row-1 ', targetRowId: 'row-2' },
      { propertyId: 'prop-B', sourceRowId: ' row-1 ', targetRowId: 'row-2' },
    ]);
  });

  it('uses an unambiguous separator so distinct triples never collide in dedupe keys', () => {
    const propertyIdByKey = new Map([
      ['pA', 'a'],
      ['pAB', 'ab'],
    ]);
    const rowIdByKey = new Map([
      ['rBC', 'bc'],
      ['rC', 'c'],
      ['rD', 'd'],
    ]);
    const relations = [
      { propertyKey: 'pA', sourceRowKey: 'rBC', targetRowKey: 'rD' },
      { propertyKey: 'pAB', sourceRowKey: 'rC', targetRowKey: 'rD' },
    ];

    const result = resolveRelationEdges({ relations, propertyIdByKey, rowIdByKey });
    expect(result.relationsValid).toBe(2);
    expect(result.edges).toHaveLength(2);
    expect(result.edges).toEqual([
      { propertyId: 'a', sourceRowId: 'bc', targetRowId: 'd' },
      { propertyId: 'ab', sourceRowId: 'c', targetRowId: 'd' },
    ]);
  });

  it('keeps distinct triples containing U+001F separators inside IDs from colliding in dedupe', () => {
    const propertyIdByKey = new Map([
      ['propA', 'a'],
      ['propSep', 'a\u001fb'],
      ['propOther', 'p\u001fq'],
    ]);
    const rowIdByKey = new Map([
      ['srcB', 'b\u001fc'],
      ['srcC', 'c'],
      ['dstD', 'd'],
      ['srcXy', 'x\u001fy'],
      ['srcX', 'x'],
      ['dstZ', 'z'],
      ['dstYz', 'y\u001fz'],
    ]);
    const relations = [
      { propertyKey: 'propA', sourceRowKey: 'srcB', targetRowKey: 'dstD' },
      { propertyKey: 'propSep', sourceRowKey: 'srcC', targetRowKey: 'dstD' },
      { propertyKey: 'propA', sourceRowKey: 'srcB', targetRowKey: 'dstD' },
      { propertyKey: 'propOther', sourceRowKey: 'srcXy', targetRowKey: 'dstZ' },
      { propertyKey: 'propOther', sourceRowKey: 'srcX', targetRowKey: 'dstYz' },
    ];

    const result = resolveRelationEdges({ relations, propertyIdByKey, rowIdByKey });

    expect(result.relationsTotal).toBe(5);
    expect(result.relationsValid).toBe(5);
    expect(result.unresolved).toEqual([]);
    expect(result.edges).toHaveLength(4);
    expect(result.edges).toEqual([
      { propertyId: 'a', sourceRowId: 'b\u001fc', targetRowId: 'd' },
      { propertyId: 'a\u001fb', sourceRowId: 'c', targetRowId: 'd' },
      { propertyId: 'p\u001fq', sourceRowId: 'x\u001fy', targetRowId: 'z' },
      { propertyId: 'p\u001fq', sourceRowId: 'x', targetRowId: 'y\u001fz' },
    ]);
  });

  it('handles empty relations and returns structural non-Map ReadonlyMap lookups', () => {
    const empty = resolveRelationEdges({
      relations: [],
      propertyIdByKey: new Map(),
      rowIdByKey: new Map(),
    });
    expect(empty).toEqual({ edges: [], relationsTotal: 0, relationsValid: 0, unresolved: [] });

    const propertyIdByKey = makeStructuralReadonlyMap([['rel1', 'prop-1']]);
    const rowIdByKey = makeStructuralReadonlyMap([['r1', 'row-1']]);
    const result = resolveRelationEdges({
      relations: [{ propertyKey: 'rel1', sourceRowKey: 'r1', targetRowKey: 'r1' }],
      propertyIdByKey,
      rowIdByKey,
    });
    expect(result.relationsTotal).toBe(1);
    expect(result.relationsValid).toBe(1);
    expect(result.edges).toEqual([
      { propertyId: 'prop-1', sourceRowId: 'row-1', targetRowId: 'row-1' },
    ]);
  });
});

describe('reference-resolution immutability and reference isolation', () => {
  it('never mutates deep-frozen inputs or lookup Map contents', () => {
    const links = Object.freeze([
      Object.freeze({ fromPageKey: 'p1', toPageKey: 'p2' }),
      Object.freeze({ fromPageKey: 'p1', toPageKey: 'p2' }),
      Object.freeze({ fromPageKey: 'p1', toPageKey: 'missing' }),
    ]);
    const pageIdByKey = new Map([
      ['p1', 'id-p1'],
      ['p2', 'id-p2'],
    ]);
    const triples = Object.freeze([
      Object.freeze({ propertyKey: 'rel1', sourceRowKey: 'r1', targetRowKey: 'r2' }),
      Object.freeze({ propertyKey: 'rel1', sourceRowKey: 'r1', targetRowKey: 'r2' }),
      Object.freeze({ propertyKey: 'rel1', sourceRowKey: 'r1', targetRowKey: 'missing-row' }),
    ]);
    const propertyIdByKey = new Map([['rel1', 'prop-1']]);
    const rowIdByKey = new Map([
      ['r1', 'row-1'],
      ['r2', 'row-2'],
    ]);

    const pageEntriesBefore = [...pageIdByKey.entries()];
    const propertyEntriesBefore = [...propertyIdByKey.entries()];
    const rowEntriesBefore = [...rowIdByKey.entries()];
    const pageSizeBefore = pageIdByKey.size;
    const propertySizeBefore = propertyIdByKey.size;
    const rowSizeBefore = rowIdByKey.size;

    const pageResult = resolvePageLinks(links, pageIdByKey);
    const relationResult = resolveRelationEdges(
      Object.freeze({ relations: triples, propertyIdByKey, rowIdByKey }),
    );

    expect(pageIdByKey.size).toBe(pageSizeBefore);
    expect(propertyIdByKey.size).toBe(propertySizeBefore);
    expect(rowIdByKey.size).toBe(rowSizeBefore);
    expect([...pageIdByKey.entries()]).toEqual(pageEntriesBefore);
    expect([...propertyIdByKey.entries()]).toEqual(propertyEntriesBefore);
    expect([...rowIdByKey.entries()]).toEqual(rowEntriesBefore);

    expect(pageResult.linksTotal).toBe(3);
    expect(pageResult.linksResolved).toBe(2);
    expect(relationResult.relationsTotal).toBe(3);
    expect(relationResult.relationsValid).toBe(2);
    expect(relationResult.edges).toHaveLength(1);
  });

  it('returns fresh link objects and arrays so mutating outputs never touches inputs', () => {
    const links: PageLinkInput[] = [
      { fromPageKey: 'p1', toPageKey: 'p2' },
      { fromPageKey: 'p1', toPageKey: 'missing' },
      { fromPageKey: 'other-missing', toPageKey: 'p2' },
    ];
    const pageIdByKey = new Map([
      ['p1', 'id-p1'],
      ['p2', 'id-p2'],
    ]);
    const result = resolvePageLinks(links, pageIdByKey);

    const originalUnresolved = links.at(1);
    expect(originalUnresolved).toBeDefined();
    if (!originalUnresolved) {
      throw new Error('Expected unresolved input item at index 1');
    }

    const firstUnresolved = result.unresolved.at(0);
    expect(firstUnresolved).toBeDefined();
    if (!firstUnresolved) {
      throw new Error('Expected unresolved output item at index 0');
    }
    expect(result.unresolved).not.toBe(links);
    expect(firstUnresolved).not.toBe(originalUnresolved);
    expect(itemAt(result.unresolved, 1)).not.toBe(itemAt(result.unresolved, 0));

    Object.assign(firstUnresolved, { fromPageKey: 'mutated-output', toPageKey: 'mutated-target' });
    Object.assign(itemAt(result.resolved, 0), { toPageId: 'mutated-page-id' });

    expect(originalUnresolved).toEqual({ fromPageKey: 'p1', toPageKey: 'missing' });
    expect(itemAt(links, 2)).toEqual({ fromPageKey: 'other-missing', toPageKey: 'p2' });
    expect(itemAt(result.unresolved, 1)).toEqual({
      fromPageKey: 'other-missing',
      toPageKey: 'p2',
    });

    const untouchedSnapshot = resolvePageLinks(links, pageIdByKey);
    pageIdByKey.set('p1', 'id-p1-changed-later');
    expect(itemAt(untouchedSnapshot.resolved, 0)).toEqual({
      fromPageId: 'id-p1',
      toPageId: 'id-p2',
    });

    const freshCall = resolvePageLinks(links, pageIdByKey);
    expect(itemAt(freshCall.unresolved, 0)).toEqual(originalUnresolved);
    expect(itemAt(freshCall.resolved, 0)).toEqual({
      fromPageId: 'id-p1-changed-later',
      toPageId: 'id-p2',
    });
  });

  it('returns fresh relation triples and edges with isolated references', () => {
    const triples: RelationTripleInput[] = [
      { propertyKey: 'rel1', sourceRowKey: 'r1', targetRowKey: 'r2' },
      { propertyKey: 'rel1', sourceRowKey: 'r1', targetRowKey: 'missing' },
    ];
    const propertyIdByKey = new Map([['rel1', 'prop-1']]);
    const rowIdByKey = new Map([
      ['r1', 'row-1'],
      ['r2', 'row-2'],
    ]);
    const result = resolveRelationEdges({ relations: triples, propertyIdByKey, rowIdByKey });

    const originalUnresolved = triples.at(1);
    expect(originalUnresolved).toBeDefined();
    if (!originalUnresolved) {
      throw new Error('Expected unresolved triple at index 1');
    }
    const firstUnresolved = result.unresolved.at(0);
    const firstEdge = result.edges.at(0);
    expect(firstUnresolved).toBeDefined();
    expect(firstEdge).toBeDefined();
    if (!firstUnresolved || !firstEdge) {
      throw new Error('Expected unresolved and edge outputs');
    }

    expect(result.unresolved).not.toBe(triples);
    expect(firstUnresolved).not.toBe(originalUnresolved);
    expect(firstEdge).not.toBe(originalUnresolved);

    Object.assign(firstUnresolved, {
      sourceRowKey: 'mutated-source',
      targetRowKey: 'mutated-target',
    });
    Object.assign(firstEdge, { targetRowId: 'mutated-row-id' });

    expect(originalUnresolved).toEqual({
      propertyKey: 'rel1',
      sourceRowKey: 'r1',
      targetRowKey: 'missing',
    });
    expect(itemAt(triples, 0)).toEqual({
      propertyKey: 'rel1',
      sourceRowKey: 'r1',
      targetRowKey: 'r2',
    });

    const secondCall = resolveRelationEdges({ relations: triples, propertyIdByKey, rowIdByKey });
    expect(secondCall).toEqual({
      edges: [{ propertyId: 'prop-1', sourceRowId: 'row-1', targetRowId: 'row-2' }],
      relationsTotal: 2,
      relationsValid: 1,
      unresolved: [{ propertyKey: 'rel1', sourceRowKey: 'r1', targetRowKey: 'missing' }],
    });
    expect(secondCall.edges).not.toBe(result.edges);
  });
});

describe('reference-resolution public re-exports', () => {
  it('exposes new resolvers from root index alongside unchanged exports', () => {
    expect(typeof resolvePageLinks).toBe('function');
    expect(typeof resolveRelationEdges).toBe('function');
    expect(NOTION_BLOCK_MAP.paragraph).toBe('paragraph');
    expect(NOTION_BLOCK_MAP.unsupported).toBe('unsupported');
    expect(isNativeMapping('paragraph')).toBe(true);
    expect(isNativeMapping('unsupported')).toBe(false);
    expect(DEFAULT_FIDELITY_TARGETS.linkResolution).toBe(0.98);
    expect(DEFAULT_FIDELITY_TARGETS.relationIntegrity).toBe(0.98);
  });
});
