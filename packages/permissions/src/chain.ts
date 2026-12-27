import type { AccessLevel } from './index.js';

/** Target-to-root explicit grants for one subject; undefined means no explicit grant at that slot. */
export type ChainGrants = readonly (AccessLevel | undefined)[];

/**
 * Resolves the nearest explicit grant on a single resource ancestor chain (target first, root last),
 * returning `workspaceDefault` (or `'none'`) when every slot is undefined.
 *
 * - `'none'` is an explicit denial grant and is never skipped; only `undefined` slots are skipped.
 * - Non-`none` explicit grants nearer than an ancestor `'none'` win for that branch (ADR-016).
 * - Caller contract: single subject, single workspace, ancestor-only chain (siblings excluded, block
 *   chain assembled by the caller, cross-principal group merging done before calling).
 * - Equivalent to projecting `chain[0]` to `explicit` and defined `chain.slice(1)` entries to
 *   `inherited` and evaluating `effectiveLevel` (ADR-016 chain-scan equivalence).
 */
export function resolveChainAccess(
  chain: ChainGrants,
  workspaceDefault?: AccessLevel,
): AccessLevel {
  for (const level of chain) {
    if (level !== undefined) {
      return level;
    }
  }
  return workspaceDefault ?? 'none';
}
