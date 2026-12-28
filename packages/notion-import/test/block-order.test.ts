import { describe, expect, it } from 'vitest';
import { planBlockInsertionOrder } from '../src/index.js';
import type { BlockInsertionPlan, BlockOrderNode, InvalidBlockOrderItem } from '../src/index.js';

function makeNode(
  key: string,
  parentKey: string | null,
  position: number,
  type = 'paragraph',
): BlockOrderNode {
  return { key, parentKey, position, type };
}

function expectParentBeforeChild(plan: BlockInsertionPlan): void {
  const indexByKey = new Map<string, number>();
  plan.ordered.forEach((node, index) => {
    indexByKey.set(node.key, index);
  });
  for (const node of plan.ordered) {
    if (node.parentKey !== null) {
      const parentIndex = indexByKey.get(node.parentKey);
      const nodeIndex = indexByKey.get(node.key);
      expect(parentIndex).toBeDefined();
      expect(nodeIndex).toBeDefined();
      if (parentIndex !== undefined && nodeIndex !== undefined) {
        expect(parentIndex).toBeLessThan(nodeIndex);
      }
    }
  }
}

function reasonsByKey(items: readonly InvalidBlockOrderItem[]): Map<string, string> {
  const result = new Map<string, string>();
  for (const item of items) {
    result.set(item.node.key, item.reason);
  }
  return result;
}

describe('planBlockInsertionOrder', () => {
  it('orders a scrambled tree parent-first with siblings sorted by position then key', () => {
    const input: readonly BlockOrderNode[] = Object.freeze([
      Object.freeze(makeNode('g1', 'c2', 0)),
      Object.freeze(makeNode('rB', null, 1)),
      Object.freeze(makeNode('c1', 'rA', 1)),
      Object.freeze(makeNode('c2', 'rA', 0)),
      Object.freeze(makeNode('rA', null, 0)),
    ]);
    const snapshot = input.map((node) => ({ ...node }));

    const plan = planBlockInsertionOrder(input);

    expect(plan.ordered.map((node) => node.key)).toEqual(['rA', 'c2', 'g1', 'c1', 'rB']);
    expect(plan.invalid).toEqual([]);
    expectParentBeforeChild(plan);
    expect(plan.ordered).not.toBe(input);
    expect(input.map((node) => ({ ...node }))).toEqual(snapshot);
    expect(plan.ordered.map((node) => node.key)).toEqual(
      planBlockInsertionOrder(input).ordered.map((node) => node.key),
    );
  });

  it('breaks sibling and root position ties by codepoint key order', () => {
    const plan = planBlockInsertionOrder([
      makeNode('rootB', null, 0),
      makeNode('rootA', null, 0),
      makeNode('childZ', 'rootA', 1),
      makeNode('childA', 'rootA', 1),
      makeNode('childM', 'rootA', 0),
    ]);

    expect(plan.ordered.map((node) => node.key)).toEqual([
      'rootA',
      'childM',
      'childA',
      'childZ',
      'rootB',
    ]);
    expect(plan.invalid).toEqual([]);
    expectParentBeforeChild(plan);
  });

  it('reports missing parents and entire orphan subtrees in invalid', () => {
    const input: readonly BlockOrderNode[] = [
      makeNode('rA', null, 0),
      makeNode('o', 'ghost-missing', 0),
      makeNode('oChild', 'o', 1),
      makeNode('oGrandChild', 'oChild', 2),
    ];

    const plan = planBlockInsertionOrder(input);

    expect(plan.ordered.map((node) => node.key)).toEqual(['rA']);
    expect(plan.invalid.map((item) => item.node.key)).toEqual(['o', 'oChild', 'oGrandChild']);
    const reasons = reasonsByKey(plan.invalid);
    expect(reasons.get('o')).toBe('missing-parent');
    expect(reasons.get('oChild')).toBe('missing-parent');
    expect(reasons.get('oGrandChild')).toBe('missing-parent');
    expect(plan.ordered.length + plan.invalid.length).toBe(input.length);
  });

  it('reports parent cycles of length two or more in invalid and keeps clean trees ordered', () => {
    const input: readonly BlockOrderNode[] = [
      makeNode('rA', null, 0),
      makeNode('okChild', 'rA', 0),
      makeNode('A', 'B', 0),
      makeNode('B', 'A', 0),
      makeNode('tail', 'A', 0),
    ];

    const plan = planBlockInsertionOrder(input);

    expect(plan.ordered.map((node) => node.key)).toEqual(['rA', 'okChild']);
    expect(plan.invalid.map((item) => item.node.key)).toEqual(['A', 'B', 'tail']);
    const reasons = reasonsByKey(plan.invalid);
    expect(reasons.get('A')).toBe('cycle');
    expect(reasons.get('B')).toBe('cycle');
    expect(reasons.get('tail')).toBe('cycle');
    expect(plan.ordered.length + plan.invalid.length).toBe(input.length);
    expectParentBeforeChild(plan);
  });

  it('throws for self-parent, blank parent keys, duplicate keys, invalid positions, blank keys, and non-string fields', () => {
    expect(() => planBlockInsertionOrder([makeNode('a', 'a', 0)])).toThrow(Error);
    expect(() => planBlockInsertionOrder([makeNode('a', '', 0)])).toThrow(Error);
    expect(() => planBlockInsertionOrder([makeNode('a', '   ', 0)])).toThrow(Error);
    expect(() =>
      planBlockInsertionOrder([makeNode('dup', null, 0), makeNode('dup', null, 1)]),
    ).toThrow('duplicate block key in input');
    expect(() => planBlockInsertionOrder([makeNode('a', null, -1)])).toThrow(/position/);
    expect(() => planBlockInsertionOrder([makeNode('a', null, 1.5)])).toThrow(/position/);
    expect(() => planBlockInsertionOrder([makeNode('a', null, Number.NaN)])).toThrow(/position/);
    expect(() => planBlockInsertionOrder([makeNode('', null, 0)])).toThrow(Error);
    expect(() => planBlockInsertionOrder([makeNode('   ', null, 0)])).toThrow(Error);

    const badType: BlockOrderNode = JSON.parse(
      '{"key":"bad-type","parentKey":null,"position":0,"type":1}',
    );
    expect(() => planBlockInsertionOrder([badType])).toThrow(Error);

    const badPosition: BlockOrderNode = JSON.parse(
      '{"key":"bad-position","parentKey":null,"position":"1","type":"paragraph"}',
    );
    expect(() => planBlockInsertionOrder([badPosition])).toThrow(/position/);

    const badKey: BlockOrderNode = JSON.parse(
      '{"key":1,"parentKey":null,"position":0,"type":"paragraph"}',
    );
    expect(() => planBlockInsertionOrder([badKey])).toThrow(Error);
  });

  it('returns fresh empty arrays for empty input', () => {
    const first = planBlockInsertionOrder([]);
    const second = planBlockInsertionOrder([]);

    expect(first.ordered).toEqual([]);
    expect(first.invalid).toEqual([]);
    expect(first.ordered).not.toBe(second.ordered);
    expect(first.invalid).not.toBe(second.invalid);
  });

  it('plans a 20,000-node deep chain iteratively without stack overflow', () => {
    const depth = 20_000;
    const nodes: BlockOrderNode[] = [];
    for (let index = 0; index < depth; index += 1) {
      const parentKey = index === 0 ? null : `k${index - 1}`;
      nodes.push(Object.freeze(makeNode(`k${index}`, parentKey, index)));
    }
    const frozenNodes = Object.freeze(nodes);

    const plan = planBlockInsertionOrder(frozenNodes);

    expect(plan.invalid).toEqual([]);
    expect(plan.ordered).toHaveLength(depth);
    expect(plan.ordered[0]?.key).toBe('k0');
    expect(plan.ordered[depth - 1]?.key).toBe(`k${depth - 1}`);
    expect(plan.ordered.map((node) => node.key)).toEqual(nodes.map((node) => node.key));
    expect(frozenNodes).toHaveLength(depth);
  });
});
