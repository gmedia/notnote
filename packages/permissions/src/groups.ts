import { rank } from './index.js';
import type { AccessLevel } from './index.js';

/**
 * Merges the explicit grant of one user at one target with the grants that the groups of that user
 * have at the same target.
 *
 * - An explicit user grant always wins, including `none` and a lower level than a group grant.
 * - Without a user grant, the highest-ranked group grant wins. `none` ranks lowest, so `none` is
 *   returned only when every group grant at the target is `none`.
 * - A `none` grant of one group does not override a positive grant of another group: the most
 *   permissive grant among the groups applies.
 * - `undefined` means no user grant and no group grant, so the target inherits through the chain.
 */
export function mergeSubjectGrants(
  userGrant: AccessLevel | undefined,
  groupGrants: readonly AccessLevel[],
): AccessLevel | undefined {
  if (userGrant !== undefined) {
    return userGrant;
  }
  let merged: AccessLevel | undefined;
  for (const level of groupGrants) {
    if (merged === undefined || rank(level) > rank(merged)) {
      merged = level;
    }
  }
  return merged;
}
