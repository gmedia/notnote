import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FIDELITY_TARGETS,
  NOTION_BLOCK_MAP,
  canonicalJson,
  diffManifests,
  hashCanonical,
  hashManifestItem,
  isNativeMapping,
  mapNotionRichText,
  placeholderRate,
  resolvePageLinks,
} from '../src/index.js';
import type { DeltaSyncPlan, ManifestHashEntry, ManifestSourceItem } from '../src/index.js';

const HEX_64 = /^[0-9a-f]{64}$/;

function itemAt<T>(items: readonly T[], index: number): T {
  const item = items.at(index);
  if (item === undefined) {
    throw new Error(`Expected an item at index ${index}`);
  }
  return item;
}

function keysOf(entries: readonly ManifestHashEntry[]): string[] {
  return entries.map((entry) => entry.key);
}

function makeEntry(
  key: string,
  position: number,
  content: unknown,
  schema: unknown = null,
  kind = 'block',
): ManifestHashEntry {
  return hashManifestItem({ key, kind, position, content, schema });
}

describe('canonicalJson', () => {
  it('serializes object keys deterministically with codepoint order and stable hashes', () => {
    const left = { b: 1, a: { y: 2, x: 3 } };
    const right = { a: { x: 3, y: 2 }, b: 1 };

    expect(canonicalJson(left)).toBe('{"a":{"x":3,"y":2},"b":1}');
    expect(canonicalJson(right)).toBe('{"a":{"x":3,"y":2},"b":1}');
    expect(hashCanonical(left)).toBe(hashCanonical(right));
    expect(hashCanonical(left)).toMatch(HEX_64);

    const codepointKeys = { ä: 5, a: 4, Z: 3, '2': 2, '10': 1 };
    expect(canonicalJson(codepointKeys)).toBe('{"10":1,"2":2,"Z":3,"a":4,"ä":5}');
  });

  it('hashes canonical UTF-8 JSON with SHA-256 lowercase hex', () => {
    expect(canonicalJson({ b: 1, a: '✓' })).toBe('{"a":"✓","b":1}');
    expect(hashCanonical({ a: '✓', b: 1 })).toBe(
      '36fc7acf6702d4d9ee56f25b59ed5e86ffecf0862b2c286b6eb6aba1a5b8e019',
    );
    expect(hashCanonical(null)).toMatch(HEX_64);
    expect(hashCanonical(null)).not.toBe(hashCanonical(false));
  });

  it('encodes JSON primitives, escapes strings, and normalizes negative zero', () => {
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson(false)).toBe('false');
    expect(canonicalJson('  quote " newline \n ✓  ')).toBe(
      JSON.stringify('  quote " newline \n ✓  '),
    );
    expect(canonicalJson(0)).toBe('0');
    expect(canonicalJson(-0)).toBe('0');
    expect(canonicalJson(-12.5)).toBe('-12.5');
    expect(hashCanonical(0)).toBe(hashCanonical(-0));
  });

  it('preserves array order while canonicalizing nested object elements', () => {
    expect(canonicalJson([1, 2])).toBe('[1,2]');
    expect(canonicalJson([2, 1])).toBe('[2,1]');
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
    expect(hashCanonical([1, 2])).not.toBe(hashCanonical([2, 1]));
    expect(canonicalJson([{ z: 1, a: 2 }, null, true])).toBe('[{"a":2,"z":1},null,true]');
  });

  it('omits undefined object keys deterministically but never drops array positions', () => {
    expect(canonicalJson({ b: undefined, a: 1 })).toBe('{"a":1}');
    expect(canonicalJson({ b: undefined, a: 1 })).toBe(canonicalJson({ a: 1 }));
    expect(hashCanonical({ a: 1, omitted: undefined })).toBe(hashCanonical({ a: 1 }));
    expect(canonicalJson({ a: null })).toBe('{"a":null}');
    expect(canonicalJson({ a: null })).not.toBe(canonicalJson({}));

    const nullPrototypeRecord: Record<string, unknown> = { b: 2, a: 1 };
    Object.setPrototypeOf(nullPrototypeRecord, null);
    expect(canonicalJson(nullPrototypeRecord)).toBe('{"a":1,"b":2}');

    const sparse: unknown[] = new Array<unknown>(2);
    const invalidValues: readonly unknown[] = [undefined, [1, undefined], [undefined], sparse];
    for (const value of invalidValues) {
      expect(() => canonicalJson(value)).toThrow(Error);
    }
  });

  it('rejects non-finite numbers with a descriptive Error', () => {
    for (const value of [NaN, Infinity, -Infinity]) {
      expect(() => canonicalJson(value)).toThrow(Error);
      expect(() => canonicalJson(value)).toThrow('non-finite number in canonical JSON');
      expect(() => canonicalJson({ nested: [value] })).toThrow(Error);
    }
  });

  it('throws Error on circular structures without rejecting shared acyclic values', () => {
    const c: { self?: unknown } = {};
    c.self = c;
    expect(() => canonicalJson(c)).toThrow(Error);
    expect(() => canonicalJson(c)).toThrow('cycle in canonical JSON');

    const indirectA: { next?: unknown } = {};
    const indirectB: { next?: unknown } = { next: indirectA };
    indirectA.next = indirectB;
    expect(() => canonicalJson(indirectA)).toThrow(Error);

    const cycleArray: unknown[] = [];
    cycleArray.push(cycleArray);
    expect(() => canonicalJson(cycleArray)).toThrow(Error);

    const shared = { x: 1 };
    expect(canonicalJson({ left: shared, right: shared })).toBe('{"left":{"x":1},"right":{"x":1}}');
    expect(canonicalJson([shared, shared])).toBe('[{"x":1},{"x":1}]');
  });

  it('rejects Map, Set, Date, class instances, RegExp, and typed arrays', () => {
    class ExampleBox {
      readonly value = 1;
    }
    const values: readonly unknown[] = [
      new Map([['a', 1]]),
      new Set([1, 2]),
      new Date('2026-01-01T00:00:00.000Z'),
      new ExampleBox(),
      /pattern/,
      new Uint8Array([1, 2]),
    ];
    for (const value of values) {
      expect(() => canonicalJson(value)).toThrow(Error);
      expect(() => canonicalJson({ wrapper: value })).toThrow(Error);
      expect(() => hashCanonical(value)).toThrow(Error);
    }
  });

  it('rejects bigint, function, and symbol values rather than dropping them', () => {
    const values: readonly unknown[] = [
      10n,
      () => 'value',
      Symbol('tag'),
      { bad: 1n },
      { bad: () => 1 },
      { bad: Symbol('nested') },
    ];
    for (const value of values) {
      expect(() => canonicalJson(value)).toThrow(Error);
      expect(() => hashCanonical(value)).toThrow(Error);
    }
  });

  it('never mutates deep-frozen inputs', () => {
    const frozenNested = Object.freeze({ z: 3, a: 1 });
    const frozenArray = Object.freeze([3, 1, 2]);
    const frozenRoot = Object.freeze({
      list: frozenArray,
      obj: frozenNested,
      keep: undefined,
    });

    expect(canonicalJson(frozenRoot)).toBe('{"list":[3,1,2],"obj":{"a":1,"z":3}}');
    expect(Object.keys(frozenRoot)).toEqual(['list', 'obj', 'keep']);
    expect(Object.keys(frozenNested)).toEqual(['z', 'a']);
    expect([...frozenArray]).toEqual([3, 1, 2]);
  });
});

describe('hashManifestItem', () => {
  it('returns exactly five fields with hex hashes and verbatim key, kind, position', () => {
    const entry = hashManifestItem({
      key: '  item-1  ',
      kind: ' page ',
      position: 4,
      content: { text: 'hello' },
      schema: null,
    });

    expect(Object.keys(entry).sort()).toEqual([
      'contentHash',
      'key',
      'kind',
      'position',
      'schemaHash',
    ]);
    expect(entry.key).toBe('  item-1  ');
    expect(entry.kind).toBe(' page ');
    expect(entry.position).toBe(4);
    expect(entry.contentHash).toMatch(HEX_64);
    expect(entry.schemaHash).toMatch(HEX_64);
  });

  it('separates schema hashes and ignores object key insertion order', () => {
    const base = { key: 'k1', kind: 'block', position: 0, content: { b: 2, a: 1 } };
    const nullSchema = hashManifestItem({ ...base, schema: null });
    const typedSchema = hashManifestItem({ ...base, schema: { t: 'x' } });
    const reorderedContent = hashManifestItem({
      ...base,
      content: { a: 1, b: 2 },
      schema: null,
    });

    expect(nullSchema.contentHash).toBe(typedSchema.contentHash);
    expect(nullSchema.schemaHash).not.toBe(typedSchema.schemaHash);
    expect(reorderedContent.contentHash).toBe(nullSchema.contentHash);
    expect(reorderedContent).toEqual(nullSchema);
  });

  it('validates key, kind, position, and canonicalizable payloads', () => {
    const valid: ManifestSourceItem = {
      key: 'k1',
      kind: 'block',
      position: 0,
      content: 'body',
      schema: null,
    };
    const invalid: readonly ManifestSourceItem[] = [
      { ...valid, key: '' },
      { ...valid, key: '   ' },
      { ...valid, kind: '' },
      { ...valid, kind: ' \t ' },
      { ...valid, position: -1 },
      { ...valid, position: 1.5 },
      { ...valid, position: NaN },
      { ...valid, position: Infinity },
      { ...valid, content: NaN },
      { ...valid, schema: new Map() },
    ];
    for (const item of invalid) {
      expect(() => hashManifestItem(item)).toThrow(Error);
    }
  });
});

describe('diffManifests', () => {
  it('classifies added, changed, moved, unchanged, and removed into exact buckets', () => {
    const previous: readonly ManifestHashEntry[] = [
      makeEntry('k1', 0, 'A', 's1'),
      makeEntry('k2', 1, 'B', 's1'),
      makeEntry('k3', 2, 'C', 's1'),
      makeEntry('k4', 3, 'D', 's1'),
      makeEntry('k5', 4, 'E', 's1'),
    ];
    const current: readonly ManifestHashEntry[] = [
      makeEntry('k2', 2, 'B', 's1'),
      makeEntry('k6', 3, 'F', 's2'),
      makeEntry('k1', 0, 'A', 's1'),
      makeEntry('k3', 1, 'C2', 's1'),
    ];

    const plan: DeltaSyncPlan = diffManifests(previous, current);

    expect(keysOf(plan.added)).toEqual(['k6']);
    expect(keysOf(plan.changed)).toEqual(['k3']);
    expect(keysOf(plan.moved)).toEqual(['k2']);
    expect(keysOf(plan.unchanged)).toEqual(['k1']);
    expect(keysOf(plan.removed)).toEqual(['k4', 'k5']);

    expect(plan).toEqual({
      added: [itemAt(current, 1)],
      changed: [itemAt(current, 3)],
      moved: [itemAt(current, 0)],
      unchanged: [itemAt(current, 2)],
      removed: [itemAt(previous, 3), itemAt(previous, 4)],
    });

    const currentPartitionCount =
      plan.added.length + plan.changed.length + plan.moved.length + plan.unchanged.length;
    expect(currentPartitionCount).toBe(current.length);
    expect(current.length - plan.added.length + plan.removed.length).toBe(previous.length);
  });

  it('classifies schema-only and kind-only differences as changed, never moved', () => {
    const baseContent = { title: 'Same content' };
    const previous = [
      makeEntry('schema', 0, baseContent, { type: 'old' }),
      makeEntry('kind', 1, baseContent, { type: 'same' }, 'paragraph'),
    ];
    const current = [
      makeEntry('schema', 0, baseContent, { type: 'new' }),
      makeEntry('kind', 1, baseContent, { type: 'same' }, 'heading1'),
    ];

    const plan = diffManifests(previous, current);
    expect(keysOf(plan.changed)).toEqual(['schema', 'kind']);
    expect(plan.moved).toEqual([]);
    expect(plan.unchanged).toEqual([]);
    expect(itemAt(plan.changed, 0).contentHash).toBe(itemAt(previous, 0).contentHash);
    expect(itemAt(plan.changed, 0).schemaHash).not.toBe(itemAt(previous, 0).schemaHash);

    const alsoMoved = diffManifests(
      [makeEntry('both', 0, 'old', 's1')],
      [makeEntry('both', 5, 'new', 's1')],
    );
    expect(keysOf(alsoMoved.changed)).toEqual(['both']);
    expect(alsoMoved.moved).toEqual([]);
  });

  it('detects edits, deletions, and reordering despite identical timestamps', () => {
    const timestamp = '2026-12-20T12:00:00.000Z';
    const previous = [
      { ...makeEntry('p1', 0, { body: 'one', lastEditedTime: timestamp }), kind: 'page' },
      { ...makeEntry('p2', 1, { body: 'two', lastEditedTime: timestamp }), kind: 'page' },
      { ...makeEntry('p3', 2, { body: 'three', lastEditedTime: timestamp }), kind: 'page' },
    ];
    const current = [
      {
        ...makeEntry('p2', 0, { body: 'two', lastEditedTime: timestamp }, null, 'page'),
        kind: 'page',
      },
      {
        ...makeEntry('p1', 1, { body: 'one-edited', lastEditedTime: timestamp }, null, 'page'),
        kind: 'page',
      },
    ];

    const plan = diffManifests(previous, current);
    expect(keysOf(plan.changed)).toEqual(['p1']);
    expect(keysOf(plan.moved)).toEqual(['p2']);
    expect(keysOf(plan.removed)).toEqual(['p3']);
    expect(plan.unchanged).toEqual([]);
    expect(plan.added).toEqual([]);
  });

  it('sorts every bucket by position asc then codepoint key asc regardless of input order', () => {
    const previous: readonly ManifestHashEntry[] = [
      makeEntry('gone-b', 5, 'x'),
      makeEntry('gone-a', 2, 'x'),
      makeEntry('gone-c', 2, 'x'),
    ];
    const current: readonly ManifestHashEntry[] = [
      makeEntry('b', 1, 'new'),
      makeEntry('a', 1, 'new'),
      makeEntry('B', 1, 'new'),
      makeEntry('first', 0, 'new'),
    ];
    const reversedCurrent = [...current].reverse();
    const reversedPrevious = [...previous].reverse();

    const plan = diffManifests(previous, current);
    expect(keysOf(plan.added)).toEqual(['first', 'B', 'a', 'b']);
    expect(keysOf(plan.removed)).toEqual(['gone-a', 'gone-c', 'gone-b']);
    expect(diffManifests(reversedPrevious, reversedCurrent)).toEqual(plan);
  });

  it('rejects duplicate keys in either previous or current manifests', () => {
    const a1 = makeEntry('dup', 0, 'one');
    const a2 = makeEntry('dup', 1, 'two');
    const other = makeEntry('other', 2, 'three');

    expect(() => diffManifests([a1, a2], [other])).toThrow(Error);
    expect(() => diffManifests([other], [a1, a2])).toThrow(Error);
    expect(() => diffManifests([a1], [a2, a1])).toThrow(Error);
  });

  it('validates manifest entry keys, positions, and string hashes', () => {
    const valid = makeEntry('ok', 0, 'content', 'schema');
    const badBlankKey = { ...valid, key: '   ' };
    const badEmptyKey = { ...valid, key: '' };
    const badNegativePosition = { ...valid, position: -1 };
    const badFractionalPosition = { ...valid, position: 0.5 };
    const badNonStringHash: ManifestHashEntry = { ...valid };
    Reflect.set(badNonStringHash, 'contentHash', 123);

    const invalidLists: ReadonlyArray<readonly ManifestHashEntry[]> = [
      [badBlankKey],
      [badEmptyKey],
      [badNegativePosition],
      [badFractionalPosition],
      [badNonStringHash],
    ];
    for (const list of invalidLists) {
      expect(() => diffManifests(list, [])).toThrow(Error);
      expect(() => diffManifests([], list)).toThrow(Error);
    }
  });

  it('never mutates frozen inputs and returns fresh arrays and fresh entry objects', () => {
    const prevUnchanged = Object.freeze(makeEntry('stay', 0, 'A', 's1'));
    const prevRemoved = Object.freeze(makeEntry('bye', 1, 'B', 's1'));
    const currUnchanged = Object.freeze(makeEntry('stay', 0, 'A', 's1'));
    const currAdded = Object.freeze(makeEntry('new', 1, 'C', 's1'));
    const previous = Object.freeze([prevRemoved, prevUnchanged]);
    const current = Object.freeze([currAdded, currUnchanged]);

    const plan = diffManifests(previous, current);

    expect([...previous]).toEqual([prevRemoved, prevUnchanged]);
    expect([...current]).toEqual([currAdded, currUnchanged]);
    expect(plan.added).not.toBe(current);
    expect(plan.changed).not.toBe(current);
    expect(plan.moved).not.toBe(current);
    expect(plan.unchanged).not.toBe(current);
    expect(plan.removed).not.toBe(previous);
    expect(itemAt(plan.unchanged, 0)).not.toBe(currUnchanged);
    expect(itemAt(plan.added, 0)).not.toBe(currAdded);
    expect(itemAt(plan.removed, 0)).not.toBe(prevRemoved);

    const mutableInput = makeEntry('mut', 0, 'before');
    const mutablePlan = diffManifests([], [mutableInput]);
    Object.assign(itemAt(mutablePlan.added, 0), { key: 'changed-output' });
    expect(mutableInput.key).toBe('mut');

    const empty = diffManifests([], []);
    expect(empty).toEqual({
      added: [],
      changed: [],
      moved: [],
      unchanged: [],
      removed: [],
    });
    expect(empty.added).not.toBe(empty.removed);
  });
});

describe('delta-manifest public re-exports', () => {
  it('exposes canonical hash and diff helpers from root alongside unchanged exports', () => {
    expect(typeof canonicalJson).toBe('function');
    expect(typeof hashCanonical).toBe('function');
    expect(typeof hashManifestItem).toBe('function');
    expect(typeof diffManifests).toBe('function');

    const source: ManifestSourceItem = {
      key: 'smoke',
      kind: 'block',
      position: 0,
      content: { text: 'ok' },
      schema: null,
    };
    const entry: ManifestHashEntry = hashManifestItem(source);
    const plan = diffManifests([], [entry]);
    expect(keysOf(plan.added)).toEqual(['smoke']);

    expect(NOTION_BLOCK_MAP.paragraph).toBe('paragraph');
    expect(isNativeMapping('paragraph')).toBe(true);
    expect(placeholderRate(0, 0)).toBe(0);
    expect(DEFAULT_FIDELITY_TARGETS.fileRetrieval).toBe(0.995);
    expect(mapNotionRichText([])).toEqual({
      spans: [],
      linksTotal: 0,
      linksResolved: 0,
    });
    expect(resolvePageLinks([], new Map()).linksTotal).toBe(0);
  });
});
