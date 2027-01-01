import { describe, expect, it } from 'vitest';
import {
  MAX_RELATION_LINKS,
  relationAvailableLinks,
  relationConfigOf,
  relationLimitMax,
  relationToggleLink,
  relationValueOf,
} from '../src/relation-model.js';
import type { RelationLink } from '../src/relation-model.js';

const a: RelationLink = { rowId: 'r1', title: 'One' };
const b: RelationLink = { rowId: 'r2', title: 'Two' };

describe('relation config and value', () => {
  it('reads a target and defaults the limit to many', () => {
    expect(relationConfigOf({ dataSourceId: 'ds' })).toEqual({
      dataSourceId: 'ds',
      limit: 'many',
    });
    expect(relationConfigOf({ dataSourceId: 'ds', limit: 'one' })).toEqual({
      dataSourceId: 'ds',
      limit: 'one',
    });
    expect(relationConfigOf({ dataSourceId: 'ds', limit: 'some' })).toBeNull();
    expect(relationConfigOf({})).toBeNull();
  });

  it('reads visible links and counts hidden ones without naming them', () => {
    expect(
      relationValueOf({
        items: [{ rowId: 'r1', title: 'One' }, { bad: true }],
        hiddenCount: 2,
      }),
    ).toEqual({ items: [{ rowId: 'r1', title: 'One' }], hiddenCount: 2 });
    expect(relationValueOf(null)).toEqual({ items: [], hiddenCount: 0 });
    expect(relationValueOf({ items: [], hiddenCount: -1 }).hiddenCount).toBe(0);
  });

  it('counts hidden links toward the limit', () => {
    expect(relationLimitMax('one')).toBe(1);
    expect(relationLimitMax('many')).toBe(MAX_RELATION_LINKS);
    expect(relationAvailableLinks('many', 2)).toBe(MAX_RELATION_LINKS - 2);
    expect(relationAvailableLinks('one', 1)).toBe(0);
  });
});

describe('relationToggleLink', () => {
  it('adds and removes links in order', () => {
    const added = relationToggleLink({ links: [a], picked: b, limit: 'many', hiddenCount: 0 });
    expect(added).toEqual({ ok: true, links: [a, b] });
    expect(relationToggleLink({ links: [a, b], picked: a, limit: 'many', hiddenCount: 0 })).toEqual(
      { ok: true, links: [b] },
    );
  });

  it('replaces the single link of a limit-one relation', () => {
    expect(relationToggleLink({ links: [a], picked: b, limit: 'one', hiddenCount: 0 })).toEqual({
      ok: true,
      links: [b],
    });
  });

  it('refuses a link when hidden links fill the limit', () => {
    const one = relationToggleLink({ links: [], picked: a, limit: 'one', hiddenCount: 1 });
    expect(one.ok).toBe(false);
    if (!one.ok) expect(one.message).toContain('hidden');
    const many = relationToggleLink({
      links: Array.from({ length: MAX_RELATION_LINKS - 1 }, (_, index) => ({
        rowId: `row-${index}`,
        title: 'Row',
      })),
      picked: a,
      limit: 'many',
      hiddenCount: 1,
    });
    expect(many.ok).toBe(false);
    if (!many.ok) expect(many.message).toContain('100');
  });

  it('allows removing a visible link when hidden links exist', () => {
    expect(relationToggleLink({ links: [a], picked: a, limit: 'one', hiddenCount: 1 })).toEqual({
      ok: true,
      links: [],
    });
  });
});
