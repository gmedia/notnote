import { describe, expect, it } from 'vitest';
import { ACCESS_LEVELS, mergeSubjectGrants } from '../src/index';
import type { AccessLevel } from '../src/index';

describe('mergeSubjectGrants', () => {
  it('lets an explicit user grant win over group grants, including none and lower levels', () => {
    expect(mergeSubjectGrants('read', ['manage', 'edit'])).toBe('read');
    expect(mergeSubjectGrants('none', ['manage', 'edit'])).toBe('none');
    expect(mergeSubjectGrants('edit', ['none'])).toBe('edit');
    expect(mergeSubjectGrants('manage', ['none'])).toBe('manage');
  });

  it('returns the highest-ranked group grant without a user grant', () => {
    expect(mergeSubjectGrants(undefined, ['read', 'edit', 'comment'])).toBe('edit');
    expect(mergeSubjectGrants(undefined, ['none', 'comment', 'read'])).toBe('comment');
    expect(mergeSubjectGrants(undefined, ['manage', 'none', 'edit'])).toBe('manage');
  });

  it('does not let an explicit none in one group override a positive grant in another', () => {
    expect(mergeSubjectGrants(undefined, ['none', 'read'])).toBe('read');
    expect(mergeSubjectGrants(undefined, ['none', 'none'])).toBe('none');
    expect(mergeSubjectGrants(undefined, ['none'])).toBe('none');
  });

  it('returns none when the only group grants are none', () => {
    expect(mergeSubjectGrants(undefined, ['none'])).toBe('none');
    expect(mergeSubjectGrants(undefined, ['none', 'none', 'none'])).toBe('none');
  });

  it('returns undefined when neither the user nor a group has a grant', () => {
    expect(mergeSubjectGrants(undefined, [])).toBeUndefined();
  });

  it('agrees with a rank-based reference across every level pair', () => {
    const rank = (level: AccessLevel): number => ACCESS_LEVELS.indexOf(level);
    for (const userGrant of [undefined, ...ACCESS_LEVELS]) {
      for (const groupGrant of ACCESS_LEVELS) {
        for (const other of ACCESS_LEVELS) {
          const expected = userGrant ?? (rank(groupGrant) >= rank(other) ? groupGrant : other);
          expect(mergeSubjectGrants(userGrant, [groupGrant, other])).toBe(expected);
        }
      }
    }
  });
});
