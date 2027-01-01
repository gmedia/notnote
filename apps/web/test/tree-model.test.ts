import { describe, expect, it } from 'vitest';
import {
  collectDescendantIds,
  flattenVisiblePages,
  isTreeNavigationKey,
  moveTargetPages,
  pageDisplayTitle,
  reduceTreeKey,
  toggleExpanded,
  upsertPage,
} from '../src/index';
import type { PageDto, PlacedDatabase } from '../src/index';

function page(id: string, parentId: string | null = null, title = id): PageDto {
  return { id, parentId, title, kind: 'page' };
}

const treePages: readonly PageDto[] = [
  page('A'),
  page('A1', 'A'),
  page('A11', 'A1'),
  page('A2', 'A'),
  page('B'),
];

describe('flattenVisiblePages', () => {
  it('flattens nested pages according to expandedIds with exact metadata', () => {
    expect(flattenVisiblePages(treePages, []).map((n) => n.id)).toEqual(['A', 'B']);
    const openA = flattenVisiblePages(treePages, ['A']);
    expect(openA.map((n) => n.id)).toEqual(['A', 'A1', 'A2', 'B']);
    expect(openA.map((n) => n.depth)).toEqual([0, 1, 1, 0]);
    expect(openA[0]).toMatchObject({
      id: 'A',
      parentId: null,
      hasChildren: true,
      isExpanded: true,
    });
    expect(openA[1]).toMatchObject({
      id: 'A1',
      parentId: 'A',
      hasChildren: true,
      isExpanded: false,
    });
    expect(flattenVisiblePages(treePages, ['A', 'A1']).map((n) => n.id)).toEqual([
      'A',
      'A1',
      'A11',
      'A2',
      'B',
    ]);
  });

  it('treats orphan and cycle-trapped pages safely so every id appears at most once', () => {
    const orphan = flattenVisiblePages([page('orphan', 'missing-parent')], []);
    expect(orphan).toHaveLength(1);
    expect(orphan[0]?.parentId).toBeNull();

    const cyclic = [page('x', 'y'), page('y', 'x')];
    const flattenedCycle = flattenVisiblePages(cyclic, ['x', 'y']);
    expect(flattenedCycle.map((n) => n.id).sort()).toEqual(['x', 'y']);
  });
});

describe('reduceTreeKey', () => {
  it('handles ArrowRight expand, move-to-child, and leaf no-op', () => {
    const expanded = reduceTreeKey(treePages, [], 'A', null, 'ArrowRight');
    expect(expanded.handled).toBe(true);
    expect(expanded.expandedIds).toEqual(['A']);
    expect(expanded.focusedId).toBe('A');

    const movedToChild = reduceTreeKey(treePages, ['A'], 'A', null, 'ArrowRight');
    expect(movedToChild.expandedIds).toEqual(['A']);
    expect(movedToChild.focusedId).toBe('A1');

    const leaf = reduceTreeKey(treePages, ['A'], 'A2', null, 'ArrowRight');
    expect(leaf.handled).toBe(true);
    expect(leaf.focusedId).toBe('A2');
    expect(leaf.expandedIds).toEqual(['A']);
  });

  it('handles ArrowLeft collapse, move-to-parent, and root no-op', () => {
    const collapsed = reduceTreeKey(treePages, ['A'], 'A', null, 'ArrowLeft');
    expect(collapsed.expandedIds).toEqual([]);
    expect(collapsed.focusedId).toBe('A');

    const toParent = reduceTreeKey(treePages, ['A'], 'A1', null, 'ArrowLeft');
    expect(toParent.focusedId).toBe('A');
    expect(toParent.expandedIds).toEqual(['A']);

    const root = reduceTreeKey(treePages, [], 'A', null, 'ArrowLeft');
    expect(root.handled).toBe(true);
    expect(root.focusedId).toBe('A');
  });

  it('moves ArrowDown/ArrowUp across visible nodes, skips collapsed children, and clamps at ends', () => {
    const down = reduceTreeKey(treePages, [], 'A', null, 'ArrowDown');
    expect(down.focusedId).toBe('B');
    const clampBottom = reduceTreeKey(treePages, [], 'B', null, 'ArrowDown');
    expect(clampBottom.focusedId).toBe('B');
    const up = reduceTreeKey(treePages, ['A'], 'A2', null, 'ArrowUp');
    expect(up.focusedId).toBe('A1');
    const clampTop = reduceTreeKey(treePages, [], 'A', null, 'ArrowUp');
    expect(clampTop.focusedId).toBe('A');
  });

  it('sets selectedId on Enter and leaves non-navigation keys unhandled with same references', () => {
    const enter = reduceTreeKey(treePages, ['A'], 'A1', null, 'Enter');
    expect(enter.selectedId).toBe('A1');
    expect(enter.expandedIds).toEqual(['A']);
    expect(enter.handled).toBe(true);

    const expanded = ['A'];
    const other = reduceTreeKey(treePages, expanded, 'A', null, 'Space');
    expect(other.handled).toBe(false);
    expect(other.expandedIds).toBe(expanded);
  });
});

describe('databases inside pages', () => {
  const database = (dataSourceId: string, parentId: string): PlacedDatabase => ({
    dataSourceId,
    title: dataSourceId,
    parentId,
  });
  const databases = [database('dbA', 'A'), database('dbB', 'B'), database('dbA2', 'A')];

  it('shows them after the child pages of an expanded page', () => {
    expect(flattenVisiblePages(treePages, [], databases).map((n) => n.id)).toEqual(['A', 'B']);
    const nodes = flattenVisiblePages(treePages, ['A', 'B'], databases);
    expect(nodes.map((n) => [n.id, n.depth, n.kind])).toEqual([
      ['A', 0, 'page'],
      ['A1', 1, 'page'],
      ['A2', 1, 'page'],
      ['dbA', 1, 'database'],
      ['dbA2', 1, 'database'],
      ['B', 0, 'page'],
      ['dbB', 1, 'database'],
    ]);
    // A page without child pages can be expanded for its database.
    expect(nodes[5]).toMatchObject({ hasChildren: true, isExpanded: true });
    expect(nodes[6]).toMatchObject({ parentId: 'B', hasChildren: false });
  });

  it('moves through them with the arrow keys and never selects one as a page', () => {
    const press = (focusedId: string, key: string) =>
      reduceTreeKey(treePages, ['A', 'B'], focusedId, 'A', key, databases);
    expect(press('A2', 'ArrowDown').focusedId).toBe('dbA');
    expect(press('B', 'ArrowUp').focusedId).toBe('dbA2');
    expect(press('B', 'ArrowRight').focusedId).toBe('dbB');
    expect(press('dbB', 'ArrowRight').focusedId).toBe('dbB');
    expect(press('dbA2', 'ArrowLeft').focusedId).toBe('A');
    expect(press('dbA', 'Enter')).toMatchObject({ focusedId: 'dbA', selectedId: 'A' });
  });
});

describe('tree helpers', () => {
  it('collects descendants and filters move targets excluding self and subtree', () => {
    const chain = [page('a'), page('b', 'a'), page('c', 'b'), page('d')];
    expect([...collectDescendantIds(chain, 'a')].sort()).toEqual(['b', 'c']);
    expect(moveTargetPages(chain, 'a').map((p) => p.id)).toEqual(['d']);
    expect(moveTargetPages(chain, 'c').map((p) => p.id)).toEqual(['a', 'b', 'd']);
  });

  it('formats display titles, toggles expansion, validates keys, and upserts pages in place', () => {
    expect(pageDisplayTitle('')).toBe('Untitled');
    expect(pageDisplayTitle('Real')).toBe('Real');
    expect(isTreeNavigationKey('Enter')).toBe(true);
    expect(isTreeNavigationKey('Escape')).toBe(false);
    expect(toggleExpanded(['a'], 'a')).toEqual([]);
    expect(toggleExpanded([], 'a')).toEqual(['a']);

    const original = [page('1', null, 'First'), page('2', null, 'Second')];
    const replaced = upsertPage(original, page('1', null, 'Updated'));
    expect(replaced.map((p) => p.id)).toEqual(['1', '2']);
    expect(replaced[0]?.title).toBe('Updated');
    const appended = upsertPage(replaced, page('3'));
    expect(appended.map((p) => p.id)).toEqual(['1', '2', '3']);
  });
});
