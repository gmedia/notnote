import { ACCESS_LEVELS, atLeast, resolveChainAccess, type AccessLevel } from '@notnote/permissions';
import { describe, expect, it } from 'vitest';
import {
  canWriteUnderParent,
  effectivePageAccess,
  hasDeniedAncestorOnChain,
  isAccessLevel,
  isPageListVisible,
  pageChainFromParents,
  type GrantsByPageId,
} from '../src/page-grants';

const ROOT = '11111111-1111-4111-8111-111111111111';
const PARENT = '22222222-2222-4222-8222-222222222222';
const GRANDPARENT = '33333333-3333-4333-8333-333333333333';
const TARGET = '44444444-4444-4444-8444-444444444444';
const SIBLING = '55555555-5555-4555-8555-555555555555';
const GREAT = '66666666-6666-4666-8666-666666666666';

const MEMBER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEMBER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function table(entries: Record<string, Record<string, AccessLevel>>): GrantsByPageId {
  const outer = new Map<string, ReadonlyMap<string, AccessLevel>>();
  for (const [pageId, inner] of Object.entries(entries)) {
    outer.set(pageId, new Map(Object.entries(inner)));
  }
  return outer;
}

describe('isAccessLevel', () => {
  it('accepts exactly the five ACCESS_LEVELS strings', () => {
    expect(ACCESS_LEVELS).toEqual(['none', 'read', 'comment', 'edit', 'manage']);
    for (const level of ACCESS_LEVELS) {
      expect(isAccessLevel(level)).toBe(true);
    }
  });

  it('rejects non-AccessLevel strings and non-string values', () => {
    const invalid: unknown[] = [
      'owner',
      'READ',
      '',
      ' read',
      'none ',
      'Manage',
      null,
      undefined,
      0,
      1,
      Number.NaN,
      true,
      false,
      [],
      ['none'],
      {},
      { level: 'read' },
    ];
    for (const value of invalid) {
      expect(isAccessLevel(value)).toBe(false);
    }
  });
});

describe('effectivePageAccess', () => {
  const rootChain = [ROOT];
  const childChain = [TARGET, ROOT];
  const deepChain = [TARGET, PARENT, GRANDPARENT, ROOT];

  it('returns member manage default on grant-less chains and honors explicit workspaceDefault', () => {
    const empty: GrantsByPageId = new Map();
    expect(effectivePageAccess(empty, rootChain, MEMBER_A)).toBe('manage');
    expect(effectivePageAccess(empty, childChain, MEMBER_A)).toBe('manage');
    expect(effectivePageAccess(empty, [], MEMBER_A)).toBe('manage');
    expect(effectivePageAccess(empty, childChain, MEMBER_A, 'read')).toBe('read');
    expect(effectivePageAccess(empty, childChain, MEMBER_A, 'comment')).toBe('comment');
    expect(effectivePageAccess(empty, childChain, MEMBER_A, 'none')).toBe('none');
    expect(effectivePageAccess(empty, [], MEMBER_A, 'edit')).toBe('edit');
  });

  it('treats explicit none as a real value on self and ancestors, never skipped', () => {
    const selfNone = table({ [TARGET]: { [MEMBER_A]: 'none' } });
    expect(effectivePageAccess(selfNone, childChain, MEMBER_A, 'manage')).toBe('none');

    const ancestorNone = table({ [ROOT]: { [MEMBER_A]: 'none' } });
    expect(effectivePageAccess(ancestorNone, childChain, MEMBER_A)).toBe('none');
    expect(effectivePageAccess(ancestorNone, deepChain, MEMBER_A)).toBe('none');
  });

  it('resolves nearest explicit non-undefined grant and isolates memberId keys', () => {
    const grants = table({
      [ROOT]: { [MEMBER_A]: 'manage', [MEMBER_B]: 'read' },
      [PARENT]: { [MEMBER_A]: 'none', [MEMBER_B]: 'comment' },
      [TARGET]: { [MEMBER_A]: 'edit' },
    });
    expect(effectivePageAccess(grants, deepChain, MEMBER_A)).toBe('edit');
    expect(effectivePageAccess(grants, [PARENT, ROOT], MEMBER_A)).toBe('none');
    expect(effectivePageAccess(grants, deepChain, MEMBER_B)).toBe('comment');
    expect(effectivePageAccess(grants, [GRANDPARENT, ROOT], MEMBER_A)).toBe('manage');
    expect(effectivePageAccess(grants, [GRANDPARENT, ROOT], MEMBER_B)).toBe('read');
    expect(effectivePageAccess(grants, [TARGET, ROOT], 'unrelated-user')).toBe('manage');
  });

  it('matches resolveChainAccess parity across representative ADR-016 matrix chains', () => {
    const cases: {
      readonly slots: readonly (AccessLevel | undefined)[];
      readonly wsDefault?: AccessLevel;
      readonly expectedWithManage: AccessLevel;
    }[] = [
      { slots: ['none', 'edit', undefined, 'manage'], expectedWithManage: 'none' },
      { slots: ['read', 'none', 'edit', undefined], expectedWithManage: 'read' },
      { slots: ['none', 'edit', undefined, undefined], expectedWithManage: 'none' },
      { slots: [undefined, 'none', 'edit', undefined], expectedWithManage: 'none' },
      { slots: ['read', 'manage', undefined, undefined], expectedWithManage: 'read' },
      { slots: ['comment', 'edit', undefined, undefined], expectedWithManage: 'comment' },
      { slots: ['edit', 'manage', undefined, undefined], expectedWithManage: 'edit' },
      { slots: ['manage', 'none', undefined, undefined], expectedWithManage: 'manage' },
      {
        slots: ['none', undefined, undefined, undefined],
        wsDefault: 'manage',
        expectedWithManage: 'none',
      },
      {
        slots: [undefined, 'none', undefined, undefined],
        wsDefault: 'manage',
        expectedWithManage: 'none',
      },
      { slots: [undefined, 'none', undefined, 'manage'], expectedWithManage: 'none' },
      { slots: [undefined, 'edit', undefined, 'none'], expectedWithManage: 'edit' },
      { slots: [undefined, 'comment', undefined, 'edit'], expectedWithManage: 'comment' },
      { slots: [undefined, undefined, 'edit', undefined], expectedWithManage: 'edit' },
      { slots: [undefined, undefined, undefined, 'manage'], expectedWithManage: 'manage' },
      {
        slots: [undefined, undefined, undefined, undefined],
        wsDefault: 'manage',
        expectedWithManage: 'manage',
      },
      {
        slots: [undefined, undefined, undefined, undefined],
        wsDefault: 'comment',
        expectedWithManage: 'comment',
      },
      {
        slots: [undefined, 'none', undefined, undefined],
        wsDefault: 'manage',
        expectedWithManage: 'none',
      },
      {
        slots: ['none', undefined, undefined, undefined],
        wsDefault: 'manage',
        expectedWithManage: 'none',
      },
      {
        slots: [undefined, undefined, undefined, undefined],
        wsDefault: 'read',
        expectedWithManage: 'read',
      },
      { slots: ['edit', 'none', undefined, 'manage'], expectedWithManage: 'edit' },
      { slots: [undefined, 'read', 'comment', 'manage'], expectedWithManage: 'read' },
      { slots: ['edit', undefined, 'read', 'manage'], expectedWithManage: 'edit' },
      {
        slots: [undefined, undefined, 'none', 'manage'],
        wsDefault: 'comment',
        expectedWithManage: 'none',
      },
    ];

    for (const item of cases) {
      const grants = new Map<string, Map<string, AccessLevel>>();
      const chainIds = [TARGET, PARENT, GRANDPARENT, ROOT].slice(0, item.slots.length);
      item.slots.forEach((level, index) => {
        const pageId = chainIds[index];
        if (level !== undefined && pageId !== undefined) {
          grants.set(pageId, new Map([[MEMBER_A, level]]));
        }
      });
      const expectedDirect = resolveChainAccess(
        item.slots,
        item.wsDefault === undefined ? 'manage' : item.wsDefault,
      );
      expect(effectivePageAccess(grants, chainIds, MEMBER_A, item.wsDefault ?? 'manage')).toBe(
        expectedDirect,
      );
      if (item.wsDefault === undefined) {
        expect(effectivePageAccess(grants, chainIds, MEMBER_A)).toBe(item.expectedWithManage);
      }
    }
  });
});

describe('list visibility, ancestor denial, and parent write helpers', () => {
  it('hides a none node itself and its whole subtree from list while leaving siblings and root visible', () => {
    const grants = table({
      [PARENT]: { [MEMBER_A]: 'none' },
    });
    const parentChain = [PARENT, ROOT];
    const childChain = [TARGET, PARENT, ROOT];
    const greatChain = [GREAT, TARGET, PARENT, ROOT];
    const siblingChain = [SIBLING, ROOT];

    expect(effectivePageAccess(grants, parentChain, MEMBER_A)).toBe('none');
    expect(hasDeniedAncestorOnChain(grants, parentChain, MEMBER_A)).toBe(false);
    expect(isPageListVisible(grants, parentChain, MEMBER_A)).toBe(false);

    expect(effectivePageAccess(grants, childChain, MEMBER_A)).toBe('none');
    expect(hasDeniedAncestorOnChain(grants, childChain, MEMBER_A)).toBe(true);
    expect(isPageListVisible(grants, childChain, MEMBER_A)).toBe(false);

    expect(hasDeniedAncestorOnChain(grants, greatChain, MEMBER_A)).toBe(true);
    expect(isPageListVisible(grants, greatChain, MEMBER_A)).toBe(false);

    expect(isPageListVisible(grants, siblingChain, MEMBER_A)).toBe(true);
    expect(isPageListVisible(grants, [ROOT], MEMBER_A)).toBe(true);
  });

  it('pins the contrast between nearest-explicit edit on grandchild and ancestor-hidden list rule', () => {
    const grants = table({
      [PARENT]: { [MEMBER_A]: 'none' },
      [TARGET]: { [MEMBER_A]: 'edit' },
    });
    const grandchildChain = [TARGET, PARENT, ROOT];
    const greatGrandchildChain = [GREAT, TARGET, PARENT, ROOT];

    expect(effectivePageAccess(grants, grandchildChain, MEMBER_A)).toBe('edit');
    expect(atLeast(effectivePageAccess(grants, grandchildChain, MEMBER_A), 'edit')).toBe(true);
    expect(isPageListVisible(grants, grandchildChain, MEMBER_A)).toBe(false);
    expect(hasDeniedAncestorOnChain(grants, grandchildChain, MEMBER_A)).toBe(true);

    expect(effectivePageAccess(grants, greatGrandchildChain, MEMBER_A)).toBe('edit');
    expect(isPageListVisible(grants, greatGrandchildChain, MEMBER_A)).toBe(false);
    expect(isPageListVisible(grants, [ROOT], MEMBER_A)).toBe(true);
  });

  it('blocks canWriteUnderParent for read/comment parents, ancestor-none bypass, and allows edit/manage', () => {
    for (const level of ['read', 'comment', 'none'] as const) {
      const grants = table({ [PARENT]: { [MEMBER_A]: level } });
      expect(canWriteUnderParent(grants, [PARENT, ROOT], MEMBER_A)).toBe(false);
    }
    for (const level of ['edit', 'manage'] as const) {
      const grants = table({ [PARENT]: { [MEMBER_A]: level } });
      expect(canWriteUnderParent(grants, [PARENT, ROOT], MEMBER_A)).toBe(true);
    }

    const bypass = table({
      [GRANDPARENT]: { [MEMBER_A]: 'none' },
      [PARENT]: { [MEMBER_A]: 'edit' },
    });
    const parentChain = [PARENT, GRANDPARENT, ROOT];
    expect(effectivePageAccess(bypass, parentChain, MEMBER_A)).toBe('edit');
    expect(hasDeniedAncestorOnChain(bypass, parentChain, MEMBER_A)).toBe(true);
    expect(canWriteUnderParent(bypass, parentChain, MEMBER_A)).toBe(false);

    const readSelfOverride = table({
      [PARENT]: { [MEMBER_A]: 'read' },
      [TARGET]: { [MEMBER_A]: 'edit' },
    });
    expect(canWriteUnderParent(readSelfOverride, [TARGET, PARENT, ROOT], MEMBER_A)).toBe(true);

    expect(canWriteUnderParent(new Map(), [], MEMBER_A)).toBe(true);
  });

  it('keeps read and comment pages visible in list and keeps workspaceDefault parameter consistent', () => {
    for (const level of ['read', 'comment', 'edit', 'manage'] as const) {
      const grants = table({ [PARENT]: { [MEMBER_A]: level } });
      expect(isPageListVisible(grants, [PARENT, ROOT], MEMBER_A)).toBe(true);
    }
    const selfNone = table({ [TARGET]: { [MEMBER_A]: 'none' } });
    expect(isPageListVisible(selfNone, [TARGET], MEMBER_A, 'manage')).toBe(false);
    expect(effectivePageAccess(new Map(), [TARGET], MEMBER_A, 'none')).toBe('none');
  });

  it('pageChainFromParents builds [self, parent, grandparent, ...] order and terminates on cycles', () => {
    const parents = new Map<string, string | null>([
      [ROOT, null],
      [PARENT, ROOT],
      [TARGET, PARENT],
      [SIBLING, ROOT],
    ]);
    expect(pageChainFromParents(parents, TARGET)).toEqual([TARGET, PARENT, ROOT]);
    expect(pageChainFromParents(parents, ROOT)).toEqual([ROOT]);
    expect(pageChainFromParents(parents, SIBLING)).toEqual([SIBLING, ROOT]);
    expect(pageChainFromParents(parents, 'missing')).toEqual(['missing']);

    const cyclic = new Map<string, string | null>([
      [PARENT, TARGET],
      [TARGET, PARENT],
    ]);
    const cyclicChain = pageChainFromParents(cyclic, TARGET);
    expect(cyclicChain[0]).toBe(TARGET);
    expect(cyclicChain.length).toBeLessThanOrEqual(2);
  });
});
