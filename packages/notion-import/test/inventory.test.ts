import { describe, expect, it } from 'vitest';
import { planInventory, resolveBlockParents } from '../src/index.js';
import type { Inventory, InventoryEntry, NotionObject } from '../src/index.js';

const WORKSPACE = { type: 'workspace', workspace: true };
const EDITED = '2026-01-02T03:04:00.000Z';

type LinkType = 'page_id' | 'database_id' | 'block_id';

function below(type: LinkType, id: string): Record<string, unknown> {
  return { type, [type]: id };
}

function richText(parts: readonly string[]): unknown[] {
  return parts.map((part) => ({ type: 'text', plain_text: part }));
}

function page(id: string, parent: unknown = WORKSPACE, extra: object = {}): NotionObject {
  return {
    object: 'page',
    id,
    parent,
    archived: false,
    in_trash: false,
    url: 'https://notion.example/' + id,
    last_edited_time: EDITED,
    properties: { Name: { id: 'title', type: 'title', title: richText(['Page ', id]) } },
    ...extra,
  };
}

function database(id: string, parent: unknown = WORKSPACE, extra: object = {}): NotionObject {
  return {
    object: 'database',
    id,
    parent,
    archived: false,
    in_trash: false,
    url: 'https://notion.example/' + id,
    last_edited_time: EDITED,
    title: richText(['Database ', id]),
    properties: { Name: { id: 'title', type: 'title', title: {} } },
    ...extra,
  };
}

function ids(entries: readonly InventoryEntry[]): string[] {
  return entries.map((entry) => entry.id);
}

function parentsOf(inventory: Inventory): Map<string, string | null> {
  const entries = [...inventory.pages, ...inventory.databases, ...inventory.rows];
  return new Map(entries.map((entry) => [entry.id, entry.parentId]));
}

function expectValidOrder(inventory: Inventory): void {
  const parents = parentsOf(inventory);
  const seen = new Set<string>();
  let misplaced = 0;
  for (const id of inventory.order) {
    const parentId = parents.get(id);
    if (parentId === undefined || (parentId !== null && !seen.has(parentId))) {
      misplaced += 1;
    }
    seen.add(id);
  }
  expect(misplaced).toBe(0);
  expect(inventory.order).toHaveLength(parents.size);
  expect(seen.size).toBe(parents.size);
}

function deepFreeze(value: unknown): void {
  if (typeof value === 'object' && value !== null) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
}

describe('planInventory', () => {
  it('returns an empty plan for no objects', () => {
    expect(planInventory([])).toEqual({
      pages: [],
      databases: [],
      rows: [],
      order: [],
      blockParents: [],
      problems: [],
    });
  });

  it('separates pages, databases and rows and orders parents before children', () => {
    const plan = planInventory([
      page('row-child', below('page_id', 'row')),
      page('row', below('database_id', 'db')),
      database('db', below('page_id', 'home')),
      page('second'),
      page('home'),
    ]);

    expect(plan.pages).toEqual([
      {
        id: 'row-child',
        title: 'Page row-child',
        parentId: 'row',
        url: 'https://notion.example/row-child',
        lastEditedTime: EDITED,
      },
      expect.objectContaining({ id: 'second', parentId: null }),
      expect.objectContaining({ id: 'home', parentId: null }),
    ]);
    expect(plan.databases).toEqual([
      expect.objectContaining({ id: 'db', title: 'Database db', parentId: 'home' }),
    ]);
    expect(plan.rows).toEqual([
      expect.objectContaining({ id: 'row', title: 'Page row', parentId: 'db' }),
    ]);
    expect(plan.order).toEqual(['second', 'home', 'db', 'row', 'row-child']);
    expect(plan.problems).toEqual([]);
    expectValidOrder(plan);
  });

  it('matches a parent ID that is written without dashes', () => {
    const id = '0a1b2c3d-0000-4000-8000-00000000abcd';
    const plan = planInventory([
      page(id),
      page('child', below('page_id', id.replaceAll('-', '').toUpperCase())),
    ]);
    expect(parentsOf(plan).get('child')).toBe(id);
    expect(plan.problems).toEqual([]);
  });

  it('joins all title parts, keeps an empty title and finds the title under any name', () => {
    const title = (parts: readonly string[]): object => ({
      properties: {
        Notes: { type: 'rich_text', rich_text: richText(['wrong']) },
        'Any name': { type: 'title', title: richText(parts) },
      },
    });
    const plan = planInventory([
      page('joined', WORKSPACE, title([' Plan ', '', '2026 '])),
      page('empty', WORKSPACE, title([])),
      database('db', WORKSPACE, { title: richText(['Ta', 'sks']) }),
      database('empty-db', WORKSPACE, { title: [] }),
    ]);
    expect(plan.pages.map((entry) => entry.title)).toEqual([' Plan 2026 ', '']);
    expect(plan.databases.map((entry) => entry.title)).toEqual(['Tasks', '']);
    expect(plan.problems).toEqual([]);
  });

  it('reports a title that it cannot read instead of treating it as empty', () => {
    const plan = planInventory([
      page('no-properties', WORKSPACE, { properties: undefined }),
      page('no-title', WORKSPACE, { properties: {} }),
      database('bad-part', WORKSPACE, { title: [{ plain_text: 'a' }, {}] }),
    ]);
    expect(plan.problems).toEqual(
      ['no-properties', 'no-title', 'bad-part'].map((id) => ({
        id,
        reason: 'title_unreadable',
        parentId: null,
      })),
    );
    expect(plan.pages.map((entry) => entry.title)).toEqual(['', '']);
    expect(plan.order).toHaveLength(3);
  });

  it('uses null for a missing url or edit time', () => {
    const plan = planInventory([
      page('p', WORKSPACE, { url: undefined, last_edited_time: undefined }),
    ]);
    expect(plan.pages).toEqual([
      { id: 'p', title: 'Page p', parentId: null, url: null, lastEditedTime: null },
    ]);
  });

  it('moves objects with a parent that is not shared to the top level and reports them', () => {
    const plan = planInventory([
      page('p', below('page_id', 'hidden-page')),
      page('r', below('database_id', 'hidden-db')),
      database('d', below('page_id', 'hidden-page')),
      page('child', below('page_id', 'p')),
    ]);
    expect(ids(plan.pages)).toEqual(['p', 'child']);
    expect(ids(plan.rows)).toEqual(['r']);
    expect(plan.order).toEqual(['p', 'r', 'd', 'child']);
    expect(plan.problems).toEqual([
      { id: 'p', reason: 'parent_not_shared', parentId: 'hidden-page' },
      { id: 'r', reason: 'parent_not_shared', parentId: 'hidden-db' },
      { id: 'd', reason: 'parent_not_shared', parentId: 'hidden-page' },
    ]);
  });

  it('does not accept a parent of another type than the object names', () => {
    const plan = planInventory([
      page('home'),
      database('db'),
      page('a', below('page_id', 'db')),
      page('b', below('database_id', 'home')),
    ]);
    expect(plan.problems).toEqual([
      { id: 'a', reason: 'parent_not_shared', parentId: 'db' },
      { id: 'b', reason: 'parent_not_shared', parentId: 'home' },
    ]);
    expect([...parentsOf(plan).values()]).toEqual([null, null, null, null]);
  });

  it('reports a missing or unusable parent', () => {
    const plan = planInventory([
      page('none', null),
      page('unknown', { type: 'space_id', space_id: 's' }),
      page('no-id', { type: 'page_id' }),
      page('empty-id', below('page_id', '')),
    ]);
    expect(plan.order).toEqual(['none', 'unknown', 'no-id', 'empty-id']);
    expect(plan.problems).toEqual(
      plan.order.map((id) => ({ id, reason: 'parent_missing', parentId: null })),
    );
  });

  it('cuts cycles, keeps what is below them and reports only the members', () => {
    const plan = planInventory([
      page('below', below('page_id', 'a')),
      page('a', below('page_id', 'b')),
      page('b', below('page_id', 'c')),
      page('c', below('page_id', 'a')),
      page('self', below('page_id', 'self')),
      page('home'),
    ]);
    expect(plan.problems).toEqual([
      { id: 'a', reason: 'cycle', parentId: 'b' },
      { id: 'b', reason: 'cycle', parentId: 'c' },
      { id: 'c', reason: 'cycle', parentId: 'a' },
      { id: 'self', reason: 'cycle', parentId: 'self' },
    ]);
    expect(plan.order).toEqual(['a', 'b', 'c', 'self', 'home', 'below']);
    expect(parentsOf(plan).get('below')).toBe('a');
    expectValidOrder(plan);
  });

  it('reports archived objects and keeps them in place', () => {
    const plan = planInventory([
      page('old', WORKSPACE, { archived: true }),
      page('child', below('page_id', 'old')),
      database('trash', below('page_id', 'gone'), { in_trash: true }),
    ]);
    expect(plan.order).toEqual(['old', 'trash', 'child']);
    expect(parentsOf(plan).get('child')).toBe('old');
    expect(plan.problems).toEqual([
      { id: 'old', reason: 'archived', parentId: null },
      { id: 'trash', reason: 'archived', parentId: null },
      { id: 'trash', reason: 'parent_not_shared', parentId: 'gone' },
    ]);
  });

  it('reports repeated and invalid objects, so that nothing disappears silently', () => {
    const plan = planInventory([
      page('p'),
      page('p', below('page_id', 'other')),
      { object: 'user', id: 'u' },
      { object: 'page' },
      { object: 'page', id: ' ' },
    ]);
    expect(plan.order).toEqual(['p']);
    expect(plan.problems).toEqual([
      { id: 'p', reason: 'duplicate', parentId: null },
      { id: 'u', reason: 'invalid_object', parentId: null },
      { id: null, reason: 'invalid_object', parentId: null },
      { id: ' ', reason: 'invalid_object', parentId: null },
    ]);
  });
});

describe('resolveBlockParents', () => {
  const objects = [
    database('inline', below('block_id', 'block-1')),
    page('row', below('database_id', 'inline')),
    page('in-row', below('block_id', 'block-2')),
    page('home'),
  ];

  it('lists block parents first and then places the objects with the lookup', () => {
    const plan = planInventory(objects);
    expect(plan.blockParents).toEqual([
      { id: 'inline', blockId: 'block-1' },
      { id: 'in-row', blockId: 'block-2' },
    ]);
    expect(plan.problems).toEqual([]);
    expect(plan.order).toEqual(['inline', 'in-row', 'home', 'row']);

    const pageOfBlock = new Map([
      ['block-1', 'home'],
      ['block-2', 'row'],
    ]);
    const resolved = resolveBlockParents(plan, (blockId) => pageOfBlock.get(blockId));
    expect(resolved.order).toEqual(['home', 'inline', 'row', 'in-row']);
    expect(Object.fromEntries(parentsOf(resolved))).toEqual({
      home: null,
      inline: 'home',
      row: 'inline',
      'in-row': 'row',
    });
    expect(resolved.blockParents).toEqual([]);
    expect(resolved.problems).toEqual([]);
    expect(ids(resolved.pages)).toEqual(ids(plan.pages));
    expectValidOrder(resolved);
  });

  it('keeps earlier problems and reports unknown blocks and pages that are not shared', () => {
    const plan = planInventory([
      page('a', below('block_id', 'unknown')),
      page('b', below('block_id', 'hidden')),
      page('c', below('block_id', 'in-database')),
      database('db', null),
    ]);
    const pageOfBlock = new Map([
      ['hidden', 'hidden-page'],
      ['in-database', 'db'],
    ]);
    const resolved = resolveBlockParents(plan, (blockId) => pageOfBlock.get(blockId) ?? null);
    expect(resolved.order).toEqual(['a', 'b', 'c', 'db']);
    expect(resolved.problems).toEqual([
      { id: 'db', reason: 'parent_missing', parentId: null },
      { id: 'a', reason: 'parent_missing', parentId: 'unknown' },
      { id: 'b', reason: 'parent_not_shared', parentId: 'hidden-page' },
      { id: 'c', reason: 'parent_not_shared', parentId: 'db' },
    ]);
  });

  it('cuts a cycle that only the lookup reveals', () => {
    const plan = planInventory([
      page('a', below('block_id', 'block-in-b')),
      page('b', below('page_id', 'a')),
      page('c', below('page_id', 'b')),
    ]);
    expect(plan.problems).toEqual([]);
    const resolved = resolveBlockParents(plan, () => 'b');
    expect(resolved.problems).toEqual([
      { id: 'a', reason: 'cycle', parentId: 'b' },
      { id: 'b', reason: 'cycle', parentId: 'a' },
    ]);
    expect(resolved.order).toEqual(['a', 'b', 'c']);
    expectValidOrder(resolved);
  });
});

/** Far above the linear time, also on a slow machine. */
const SIZE_TEST_TIMEOUT_MS = 30_000;

describe('inventory purity and size', () => {
  it('does not change its input', () => {
    const objects = [
      page('a', below('page_id', 'b')),
      page('b', below('page_id', 'a')),
      page('c', below('block_id', 'block')),
    ];
    const before = structuredClone(objects);
    deepFreeze(objects);
    const plan = planInventory(objects);
    expect(objects).toEqual(before);

    const planBefore = structuredClone(plan);
    deepFreeze(plan);
    resolveBlockParents(plan, () => 'a');
    expect(plan).toEqual(planBefore);
  });

  it(
    'plans 100,000 objects in chains of depth 5,000 that are listed deepest first',
    { timeout: SIZE_TEST_TIMEOUT_MS },
    () => {
      const total = 100_000;
      const depth = 5_000;
      const objects = Array.from({ length: total }, (_unused, index) =>
        page(
          'p' + String(index),
          index % depth === 0
            ? below('block_id', 'block-' + String(index))
            : below('page_id', 'p' + String(index - 1)),
        ),
      ).toReversed();

      const plan = planInventory(objects);
      expect(plan.order).toHaveLength(total);
      expect(plan.blockParents).toHaveLength(total / depth);
      expect(plan.problems).toHaveLength(0);
      expectValidOrder(plan);

      const resolved = resolveBlockParents(plan, (blockId) =>
        blockId === 'block-0' ? null : 'p' + String(Number(blockId.slice('block-'.length)) - 1),
      );
      expect(resolved.problems).toEqual([
        { id: 'p0', reason: 'parent_missing', parentId: 'block-0' },
      ]);
      expect(resolved.order.at(0)).toBe('p0');
      expect(resolved.order.at(-1)).toBe('p' + String(total - 1));
      expectValidOrder(resolved);
    },
  );

  it.each([
    ['two-node chains', (index: number) => (index % 2 === 0 ? null : index - 1), 0],
    [
      'nested three-node chains',
      (index: number) => (index === 0 ? null : index - (index % 3 === 0 ? 3 : 1)),
      0,
    ],
    ['one chain that ends in a cycle', (index: number) => (index === 0 ? 1 : index - 1), 2],
  ])('plans 100,000 objects in %s', { timeout: SIZE_TEST_TIMEOUT_MS }, (_name, parentOf, cycle) => {
    const objects = Array.from({ length: 100_000 }, (_unused, index) => {
      const parent = parentOf(index);
      return page(
        'p' + String(index),
        parent === null ? WORKSPACE : below('page_id', 'p' + parent),
      );
    });
    for (const list of [objects, objects.toReversed()]) {
      const plan = planInventory(list);
      expect(plan.problems.map((problem) => problem.reason)).toEqual(
        Array.from({ length: cycle }, () => 'cycle'),
      );
      expectValidOrder(plan);
    }
  });

  it('cuts one cycle of 100,000 objects', { timeout: SIZE_TEST_TIMEOUT_MS }, () => {
    const total = 100_000;
    const plan = planInventory(
      Array.from({ length: total }, (_unused, index) =>
        page('p' + String(index), below('page_id', 'p' + String((index + 1) % total))),
      ),
    );
    expect(plan.problems).toHaveLength(total);
    expect(plan.order).toHaveLength(total);
    expectValidOrder(plan);
  });
});
