import { describe, expect, it } from 'vitest';
import {
  ACCESS_LEVELS,
  atLeast,
  canComment,
  canEdit,
  canManage,
  canRead,
  effectiveLevel,
  rank,
  resolveChainAccess,
} from '../src/index';
import type { AccessLevel, ChainGrants, EffectiveLevelInput } from '../src/index';

interface MatrixRow {
  readonly name: string;
  readonly explicit: AccessLevel | undefined;
  readonly inherited: readonly AccessLevel[];
  readonly workspaceDefault: AccessLevel | undefined;
  readonly expected: AccessLevel;
}

const DOWNGRADE_MATRIX: readonly MatrixRow[] = [
  {
    name: 'explicit-none-over-parent-edit',
    explicit: 'none',
    inherited: ['edit', 'manage'],
    workspaceDefault: undefined,
    expected: 'none',
  },
  {
    name: 'parent-edit-child-none-grandchild-read-explicit (grandchild target)',
    explicit: 'read',
    inherited: ['none', 'edit'],
    workspaceDefault: undefined,
    expected: 'read',
  },
  {
    name: 'parent-edit-child-none-grandchild-read-explicit (child target)',
    explicit: 'none',
    inherited: ['edit'],
    workspaceDefault: undefined,
    expected: 'none',
  },
  {
    name: 'parent-edit-child-none-grandchild-no-grant',
    explicit: undefined,
    inherited: ['none', 'edit'],
    workspaceDefault: undefined,
    expected: 'none',
  },
  {
    name: 'explicit-read-downgrade-over-parent-manage',
    explicit: 'read',
    inherited: ['manage'],
    workspaceDefault: undefined,
    expected: 'read',
  },
  {
    name: 'explicit-comment-downgrade-over-parent-edit',
    explicit: 'comment',
    inherited: ['edit'],
    workspaceDefault: undefined,
    expected: 'comment',
  },
  {
    name: 'explicit-edit-downgrade-over-parent-manage',
    explicit: 'edit',
    inherited: ['manage'],
    workspaceDefault: undefined,
    expected: 'edit',
  },
  {
    name: 'explicit-manage-override-under-parent-none',
    explicit: 'manage',
    inherited: ['none'],
    workspaceDefault: undefined,
    expected: 'manage',
  },
  {
    name: 'root-explicit-none-on-root-target-with-workspace-manage',
    explicit: 'none',
    inherited: [],
    workspaceDefault: 'manage',
    expected: 'none',
  },
  {
    name: 'root-explicit-none-inherited-by-child-over-workspace-manage',
    explicit: undefined,
    inherited: ['none'],
    workspaceDefault: 'manage',
    expected: 'none',
  },
  {
    name: 'mid-chain-none-over-root-manage',
    explicit: undefined,
    inherited: ['none', 'manage'],
    workspaceDefault: undefined,
    expected: 'none',
  },
  {
    name: 'mid-chain-edit-nearer-than-root-none-for-descendant',
    explicit: undefined,
    inherited: ['edit', 'none'],
    workspaceDefault: undefined,
    expected: 'edit',
  },
  {
    name: 'nearer-parent-comment-over-farther-root-edit',
    explicit: undefined,
    inherited: ['comment', 'edit'],
    workspaceDefault: undefined,
    expected: 'comment',
  },
  {
    name: 'grant-less-parent-skipped-in-inherited',
    explicit: undefined,
    inherited: ['edit'],
    workspaceDefault: undefined,
    expected: 'edit',
  },
  {
    name: 'sibling-branch-of-none-inherits-root-manage',
    explicit: undefined,
    inherited: ['manage'],
    workspaceDefault: undefined,
    expected: 'manage',
  },
  {
    name: 'workspace-default-manage-with-no-explicit-grants',
    explicit: undefined,
    inherited: [],
    workspaceDefault: 'manage',
    expected: 'manage',
  },
  {
    name: 'workspace-default-comment-with-no-explicit-grants',
    explicit: undefined,
    inherited: [],
    workspaceDefault: 'comment',
    expected: 'comment',
  },
  {
    name: 'mid-chain-none-beats-workspace-default-manage',
    explicit: undefined,
    inherited: ['none'],
    workspaceDefault: 'manage',
    expected: 'none',
  },
  {
    name: 'target-explicit-none-with-grantless-ancestors-beats-workspace-manage',
    explicit: 'none',
    inherited: [],
    workspaceDefault: 'manage',
    expected: 'none',
  },
  {
    name: 'root-no-grants-workspace-default-read',
    explicit: undefined,
    inherited: [],
    workspaceDefault: 'read',
    expected: 'read',
  },
  {
    name: 'root-no-grants-workspace-default-omitted',
    explicit: undefined,
    inherited: [],
    workspaceDefault: undefined,
    expected: 'none',
  },
  {
    name: 'workspace-default-none-with-empty-chain',
    explicit: undefined,
    inherited: [],
    workspaceDefault: 'none',
    expected: 'none',
  },
  {
    name: 'explicit-edit-on-target-under-ancestor-none-and-manage-chain',
    explicit: 'edit',
    inherited: ['none', 'manage'],
    workspaceDefault: undefined,
    expected: 'edit',
  },
  {
    name: 'nearer-ancestor-read-beats-farther-comment-and-manage',
    explicit: undefined,
    inherited: ['read', 'comment', 'manage'],
    workspaceDefault: undefined,
    expected: 'read',
  },
];

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

const SLOT_VALUES = [undefined, 'none', 'read', 'comment', 'edit', 'manage'] as const;

function buildChains(length: number): (readonly (AccessLevel | undefined)[])[] {
  if (length === 0) {
    return [[]];
  }
  const prefixes = buildChains(length - 1);
  const chains: (readonly (AccessLevel | undefined)[])[] = [];
  for (const prefix of prefixes) {
    for (const value of SLOT_VALUES) {
      chains.push([...prefix, value]);
    }
  }
  return chains;
}

function firstDefinedReference(
  chain: readonly (AccessLevel | undefined)[],
  workspaceDefault: AccessLevel | undefined,
): AccessLevel {
  for (let index = 0; index < chain.length; index += 1) {
    const value = chain[index];
    if (value !== undefined) {
      return value;
    }
  }
  return workspaceDefault === undefined ? 'none' : workspaceDefault;
}

describe('explicit-downgrade matrix (ADR-016)', () => {
  for (const row of DOWNGRADE_MATRIX) {
    it(row.name, () => {
      const input: EffectiveLevelInput = {
        ...(row.explicit !== undefined ? { explicit: row.explicit } : {}),
        inherited: row.inherited,
        ...(row.workspaceDefault !== undefined ? { workspaceDefault: row.workspaceDefault } : {}),
      };
      expect(Object.keys(input).includes('explicit')).toBe(row.explicit !== undefined);
      expect(Object.keys(input).includes('workspaceDefault')).toBe(
        row.workspaceDefault !== undefined,
      );
      expect(effectiveLevel(input)).toBe(row.expected);

      const rawChain: (AccessLevel | undefined)[] = [row.explicit, ...row.inherited];
      expect(resolveChainAccess(rawChain, row.workspaceDefault)).toBe(row.expected);

      const compacted: readonly AccessLevel[] = Object.freeze(rawChain.filter(isDefined));
      const snapshot = [...compacted];
      expect(resolveChainAccess(compacted, row.workspaceDefault)).toBe(row.expected);
      expect(compacted).toEqual(snapshot);
    });
  }

  it('has exactly 24 named matrix rows', () => {
    expect(DOWNGRADE_MATRIX).toHaveLength(24);
    expect(new Set(DOWNGRADE_MATRIX.map((row) => row.name)).size).toBe(24);
  });
});

describe('chain-scan and effectiveLevel equivalence', () => {
  it('agrees across 9,330 exhaustive chain and workspace-default combinations', () => {
    const defaults = [undefined, 'none', 'read', 'comment', 'edit', 'manage'] as const;
    const allChains = [0, 1, 2, 3, 4].flatMap((length) => buildChains(length));
    let iterations = 0;

    for (const chain of allChains) {
      for (const workspaceDefault of defaults) {
        const inherited: AccessLevel[] = [];
        for (const item of chain.slice(1)) {
          if (item !== undefined) {
            inherited.push(item);
          }
        }
        const first = chain[0];
        const input: EffectiveLevelInput = {
          ...(first !== undefined ? { explicit: first } : {}),
          inherited,
          ...(workspaceDefault !== undefined ? { workspaceDefault } : {}),
        };
        expect(resolveChainAccess(chain, workspaceDefault)).toBe(effectiveLevel(input));
        expect(resolveChainAccess(chain, workspaceDefault)).toBe(
          firstDefinedReference(chain, workspaceDefault),
        );
        iterations += 1;
      }
    }

    expect(iterations).toBe(9_330);
  });

  it('skips interior undefined slots without skipping explicit none', () => {
    expect(resolveChainAccess([undefined, undefined, 'read', undefined, 'manage'])).toBe('read');
    expect(resolveChainAccess([undefined, undefined, undefined, undefined, 'none'])).toBe('none');
    expect(resolveChainAccess([undefined, 'none', 'manage'], 'edit')).toBe('none');
  });

  it('handles frozen chains and empty chain workspace fallbacks without mutation', () => {
    const frozen: ChainGrants = Object.freeze([undefined, 'read', 'manage']);
    expect(resolveChainAccess(frozen, 'none')).toBe('read');
    expect(frozen).toEqual([undefined, 'read', 'manage']);

    expect(resolveChainAccess([])).toBe('none');
    expect(resolveChainAccess([], 'manage')).toBe('manage');
    expect(resolveChainAccess([], 'comment')).toBe('comment');
    expect(resolveChainAccess([], 'none')).toBe('none');
    expect(resolveChainAccess([undefined, undefined], 'manage')).toBe('manage');
  });
});

describe('access level capabilities', () => {
  const CAPABILITIES: readonly {
    readonly level: AccessLevel;
    readonly rank: number;
    readonly read: boolean;
    readonly comment: boolean;
    readonly edit: boolean;
    readonly manage: boolean;
  }[] = [
    { level: 'none', rank: 0, read: false, comment: false, edit: false, manage: false },
    { level: 'read', rank: 1, read: true, comment: false, edit: false, manage: false },
    { level: 'comment', rank: 2, read: true, comment: true, edit: false, manage: false },
    { level: 'edit', rank: 3, read: true, comment: true, edit: true, manage: false },
    { level: 'manage', rank: 4, read: true, comment: true, edit: true, manage: true },
  ];

  it('keeps ACCESS_LEVELS order and numeric ranks', () => {
    expect(ACCESS_LEVELS).toEqual(['none', 'read', 'comment', 'edit', 'manage']);
    for (const row of CAPABILITIES) {
      expect(rank(row.level)).toBe(row.rank);
    }
  });

  it('matches capability predicates for every access level', () => {
    for (const row of CAPABILITIES) {
      expect(canRead(row.level)).toBe(row.read);
      expect(canComment(row.level)).toBe(row.comment);
      expect(canEdit(row.level)).toBe(row.edit);
      expect(canManage(row.level)).toBe(row.manage);
    }
  });

  it('treats comment rank as above read and below edit', () => {
    expect(atLeast('comment', 'read')).toBe(true);
    expect(atLeast('comment', 'edit')).toBe(false);
  });
});
