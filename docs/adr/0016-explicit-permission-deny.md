# ADR-016: Explicit permission denial semantics

- **Status:** Proposed
- **Date:** 2026-12-27

## Context

RFC #12 proposes explicit permission denial so a sensitive page can be restricted inside a shared parent without moving that page elsewhere in the workspace hierarchy. Today `packages/permissions` defines `AccessLevel` values `none`, `read`, `comment`, `edit`, and `manage` with ranks 0 through 4, and `effectiveLevel` already treats an explicit `none` as a real grant rather than the absence of a rule. However, the repository does not yet state one normative ancestor-chain contract or how a permission revocation reaches web, API, and collaboration sessions within 10 seconds.

ADR-006 (Authorization: server-authoritative ACL) makes the server the authorization boundary, and ADR-002 (CRDT: Yjs + Hocuspocus) selects Yjs and Hocuspocus for collaborative editing. [ADR-003](0003-yjs-source-of-truth.md) makes Postgres durable and keeps Redis-protocol services as transport and cache only, so losing the cache must never lose data or grant access. [ADR-008](0008-tenancy-rls.md) enforces tenant isolation with `workspace_id` and Postgres row-level security (RLS) using `SET LOCAL app.workspace_id`. RLS prevents cross-workspace access; it does not decide per-page explicit denial and never substitutes for an ACL check. [ADR-018](0018-postgres-client-and-migrations.md) supplies the transactional Postgres access and SQL migration conventions used by future schema work.

This ADR complements ADR-006 rather than superseding it. It specifies the single-subject, single-resource grant chain and the revocation contract. Combining a user's individual grants with grants from multiple groups is performed by the server-authoritative ACL caller outside `effectiveLevel`; ADR-016 does not change cross-principal aggregation policy.

## Decision

### Nearest explicit grant and effectiveLevel resolution

Access levels and ranks are `none` (0), `read` (1), `comment` (2), `edit` (3), and `manage` (4), matching `packages/permissions/src/index.ts`. `none` is an explicit `AccessLevel` grant value, not "no rule" and not an omitted slot.

The resolution rule is **nearest explicit grant wins, including `none`**. Walk from the target resource upward — target itself first, then nearest parent, and so on to the root — and stop at the first ancestor-or-self that has an explicit grant for the subject. That grant is the effective level even when its rank is lower than a farther grant and even when its value is `none`. Implementations must never take maximum rank across the chain and must never apply a farther `none` when a nearer explicit grant exists on that branch.

Subtree and branch rules:

- An explicit `none` on resource X applies to X and its descendants, except that a descendant with its own explicit grant nearer than that `none` resolves to its own grant. Nodes below such a nearer-granted descendant inherit from that nearer grant until another explicit grant intervenes.
- An explicit `none` on X never affects X's siblings, X's parent, or sibling subtrees, because X is not on their ancestor path.
- Non-`none` explicit downgrades also win: a target with `edit` under a `manage` parent resolves to `edit`; a target with `comment` or `read` under an `edit` or `manage` ancestor resolves to `comment` or `read`. Explicit non-`none` grants inside an ancestor's `none` subtree also win for that branch: `none` on a parent and `read` or `edit` on a child yields `read` or `edit` on that child.
- Capability predicates are `canRead` (`rank >= rank('read')`), `canEdit` (`rank >= rank('edit')`), and `canManage` (`rank >= rank('manage')`). `none` passes none of them; `read` passes `canRead` only; `comment` passes `canRead` and comment intent (`rank >= rank('comment')`, while `canEdit` is false). Comment-record write authorization checks that comment capability through the same server ACL path. Permission changes and share operations require `canManage`.

`effectiveLevel` evaluates one resolved subject's explicit-only ancestor chain on one resource within one `workspaceId`. Its input contract is `{ explicit?, inherited, workspaceDefault? }`, where every supplied level is an `AccessLevel`. A key is "defined" only when its value is `!== undefined`; `'none'` is defined. Because the repository uses `exactOptionalPropertyTypes`, callers omit `explicit` or `workspaceDefault` keys when their value is `undefined` rather than passing an explicit `undefined` value.

```text
effectiveLevel(input):                         # input: { explicit?, inherited, workspaceDefault? }
  if input.explicit is defined:                # defined means !== undefined; 'none' is defined
    return input.explicit
  if input.inherited[0] is defined:            # inherited is non-empty
    return input.inherited[0]
  if input.workspaceDefault is defined:
    return input.workspaceDefault
  return 'none'
```

Equivalently: return the first defined value in `[explicit, ...inherited]`, skipping only `undefined` and never skipping `'none'`, else `workspaceDefault ?? 'none'`.

Normative construction of `inherited`:

- `inherited` contains only explicit grants on ancestors of the target for the same subject, ordered nearest parent first up to root. Include explicit `'none'` and omit every ancestor that has no explicit grant.
- Never insert placeholder entries (`'none'` or `'read'`) for grant-less ancestors. Never put computed effective levels, inherited results from another subject, or `workspaceDefault` into `inherited`. Only `inherited[0]` is used by `effectiveLevel`.

Root cases (a root resource has no parent resource, so its `inherited` array is `[]`):

- A root's own `explicit` grant, including `'none'`, wins over `workspaceDefault`.
- A root with no explicit grant has `inherited: []` and resolves to `workspaceDefault` when supplied, else `'none'`. Thus `workspaceDefault: 'manage'` gives `manage` on a grant-less root, but never overrides the root's own explicit `none`.

Mid-chain cases:

- An ancestor's explicit `none` with no nearer explicit grant on the target's branch resolves to `none`, even if the root has `manage` or `workspaceDefault` is `manage`.
- A nearer explicit grant on the target or between the target and the `none` ancestor beats that `none` and is the level passed down to non-explicit descendants below it.
- Grant-less intermediate ancestors are skipped when building `inherited`; they neither block inheritance from a grant-holding grandparent nor create a placeholder `none`.

Hierarchy and tenancy scope: the parent chain consists only of ancestor resources inside the same `workspaceId` and never crosses a workspace boundary. Non-page blocks inherit access from their containing page (ADR-003 page model). Callers must supply the chain of that one resource; sibling branches are never placed in `inherited`.

Chain-scan equivalence for a full-chain resolver such as `resolveChainAccess`:

```text
Given raw target-to-root grants C = [g0 (target), g1 (parent), ..., gk (root)]
where each gi is an AccessLevel (possibly 'none') or undefined (no explicit grant):
scan(C, workspaceDefault) = first gi with gi !== undefined, else (workspaceDefault ?? 'none')
projection for effectiveLevel: explicit = g0 (omit key if undefined),
  inherited = [g1..gk] with undefined entries removed preserving order,
  workspaceDefault = workspaceDefault (omit key if undefined)
Both return identical results because removing undefined elements never changes the first defined element.
```

### Revocation within 10 seconds

Permission revocation must take effect across web, API, and collaboration sessions within 10 seconds of the revoking transaction's commit, even when broadcast invalidation messages are lost. The design combines a durable monotonically increasing `acl_version`, versioned cache namespaces with bounded TTLs, and broadcast invalidation with reconciliation. The numeric TTLs and lag bounds below are proposed defaults subject to maintainer confirmation in ADR review.

Durable counters and transactional bumps:

- `acl_version` is a durable integer counter stored in Postgres, never derived from wall-clock timestamps and never trusted solely from a cache. Maintain a per-workspace counter keyed by `workspace_id` and a per-resource counter keyed by `(workspace_id, resource_id)`. Physical table and column names are left to the future ADR-018-style migration (`NNNN_name.up.sql` and `NNNN_name.down.sql`), because tenant ACL counter tables do not exist yet.
- Every committed ACL change — inserting, updating, or deleting an explicit grant for a subject on a resource (including creating or removing an explicit `'none'`), or changing `workspaceDefault` — executes `acl_version = acl_version + 1` on the workspace counter in the same Postgres transaction as the ACL write, and also increments the affected resource's counter when the change is resource-scoped. Workspace `acl_version` therefore advances on every ACL or `workspaceDefault` change in that workspace.
- Counter increments use PostgreSQL `UPDATE` row-level locking held until `COMMIT`. Concurrent updates to the same workspace counter serialize, so committed versions are strictly increasing and never duplicated or reused. Counters run on tenant-context transactions following ADR-008 and ADR-018 (`SET LOCAL app.workspace_id` or `set_config(..., true)` on one checked-out client).
- Publish the invalidation broadcast only after successful `COMMIT`, never before commit and never on rollback. If the process crashes between commit and publish, the TTL and reconnect rules below still bound staleness well below 10 seconds.

Cache keying and stale-key non-reuse:

- Permission-decision caches are caches keyed by `(workspaceId, aclVersion)`. The `aclVersion` in this tuple is the workspace-wide `acl_version` counter. The proposed baseline topology is per-node in-process decision caches on API and collaboration servers under `(workspaceId, aclVersion)` namespaces, invalidated by broadcast and TTL; any shared-cache tier added later must obey identical keying, monotonic, and TTL rules.
- Once a reader knows version `v'` for a workspace with `v' > v`, entries under namespace `(workspaceId, v)` are unreachable from that reader and are never read again or refreshed. Entries under `(workspaceId, v)` are never updated in place with post-bump decisions; they are evicted by broadcast or left to expire by TTL only. Per-resource counters may also be used by resource-scoped consumers, but never replace the workspace version in `(workspaceId, aclVersion)`.
- Inside a `(workspaceId, aclVersion)` namespace, entries are discriminated by `(subjectId, resourceId)` — logically the full key `(workspaceId, aclVersion, subjectId, resourceId)`, or a per-namespace map keyed by `(subjectId, resourceId)`. A single shared access level must never be stored under `(workspaceId, aclVersion)` without subject and resource discrimination.
- Race-safe fill rule: on a cache miss, read the authoritative workspace `acl_version` before reading grants and read it again after reading grants. Compute `effectiveLevel` from the grant read and write it into namespace `(workspaceId, aclVersion)` only if both version reads returned the same version `aclVersion` and `aclVersion` is not below the node's `knownAclVersion` for that workspace. If the versions differ or have fallen behind `knownAclVersion`, discard the candidate entry and retry once with fresh reads or compute and return without caching. This prevents storing pre-revocation grant data under a post-revocation version key.

TTL bounds and worst-case staleness budget:

- Decision entry TTL is `2,000 ms` (2 seconds) by default, with a hard ceiling of `3,000 ms` for any configured override. An entry expires when `now >= storedAt + ttlMs` on a monotonic clock and must never be served stale; there is no serve-stale-while-revalidate or serve-stale-on-error fallback for authorization allows.
- The `acl_version` lookup-hint cache (the node's `knownAclVersion` cached from store reads rather than broadcasts) has a TTL of at most `1,000 ms`. Broadcast receipt updates `knownAclVersion` immediately subject to the monotonic guard below. A node that reads current `acl_version` from the authoritative store on every check has a zero hint TTL and satisfies the same bound.
- Worst-case staleness after commit when broadcasts are missed is `staleness <= P + V + T`, where `P` is the maximum commit-to-version-visibility / publish lag bound (`1,000 ms`), `V` is the version-hint TTL (`<= 1,000 ms`), and `T` is the decision-entry TTL (`2,000 ms` default, `<= 3,000 ms` hard max). Default worst case is `1,000 + 1,000 + 2,000 = 4,000 ms` (4 seconds), and the hard-override worst case is `1,000 + 1,000 + 3,000 = 5,000 ms` (5 seconds) — both well below 10 seconds (`10,000 ms`). Broadcast delivery normally makes revocation visible sooner by updating `knownAclVersion` and evicting lower-version entries immediately.

Broadcast transport, payload, and recovery:

- Broadcast invalidation uses Redis-protocol Pub/Sub over the project's transport/cache layer: ADR-003 assigns Redis-protocol infrastructure a transport/cache-only role, and local development runs Valkey (`VALKEY_URL` in `infra/docker/`). This ADR explicitly does not choose production Redis versus Valkey, which remains an open `type:rfc` decision. In-process-only invalidation is insufficient because API and collaboration servers run multiple replicas that would otherwise miss each other's changes.
- All workspaces share one channel named `acl:invalidate`, with `workspaceId` carried in every message. Each published message carries `workspaceId`, integer `aclVersion` (the new workspace counter value), optional `resourceIds`, and `occurredAt`. `resourceIds` is an advisory optimization hint only: receivers must always advance workspace `acl_version` knowledge regardless of which resources are listed, because `acl_version` is workspace-wide. `occurredAt` is diagnostic metadata only and is never used for ordering or TTL math.
- Receiver monotonic guard: for the message's `workspaceId`, if incoming `aclVersion > knownAclVersion`, set `knownAclVersion` to incoming and evict or drop local decision entries and namespace handles for lower versions. If incoming `aclVersion <= knownAclVersion`, ignore the stale or duplicate message: never move `knownAclVersion` backwards and never delete entries for newer or equal current versions because of an older message.
- Redis-protocol Pub/Sub has at-most-once delivery semantics and drops messages published while a subscriber is disconnected. Therefore, on every initial subscribe, reconnect, or subscription resync, a node reads the authoritative workspace `acl_version` from Postgres, advances `knownAclVersion` monotonically, and drops lower-version local entries. On process restart, in-memory decision caches start empty and the initial version comes from Postgres rather than trusting a cache server alone. These reconciliation steps plus bounded TTLs guarantee the 10-second ceiling without depending on broadcast delivery.

Per-surface enforcement across web, API, and collaboration sessions:

- **Web (browser client):** Authorization is server-authoritative; browser caches and route guards are never an authorization boundary. Permissioned API responses carry `Cache-Control: no-store` (already set in `apps/api/src/server.ts`) so browsers and shared proxies never replay cached allowed responses after revocation. On a revocation signal or an access-denied response for a protected resource, the web client purges cached page/query data for that resource, blocks further protected UI actions, and for collaboration stops retrying local edits after a permission close. Access denial returns no protected content.
- **API:** Every read, edit, comment, or share/permission operation checks `effectiveLevel` (or the equivalent chain scan) under the current `(workspaceId, aclVersion)` namespace with the required capability (`canRead` for reads, `canEdit` for edits, comment capability for comments, `canManage` for permission/share changes) and the TTL bounds above. New requests after the propagation window never receive old-version cached allows. If the authoritative version or grants cannot be verified, the API fails closed with a denial or transient error and never serves expired or old-version allows or protected content. Postgres RLS on `workspace_id` remains tenant isolation only, not per-page ACL.
- **Collaboration sessions:** Collaboration currently consists of a stub in `apps/collab`; these are the normative rules for the planned Hocuspocus server from ADR-002:
  - Track active connections per `(workspaceId, resourceId, userId)` in Hocuspocus `context` plus a server-side registry, and remove disconnected sockets from the registry in `onDisconnect`.
  - Re-check `canEdit` in `beforeHandleMessage` using the versioned, TTL-bounded decision cache on incoming update messages. On insufficient level, throw an error or CloseEvent so Hocuspocus rejects the message and closes the connection, preventing continued editing by an already-open socket even if a broadcast is missed.
  - On `acl:invalidate` receipt, update `knownAclVersion`, drop stale local cache entries, and re-evaluate affected live connections. If `canRead` is false (effective `none`), call `connection.close()` on every matching socket so both reading and writing stop. If `canRead` remains true but `canEdit` becomes false, set `connection.readOnly = true` to block edits while retaining read sync. Never leave a `none`-revoked socket merely `readOnly`, because a read-only connection can still read document updates.
  - Re-check effective level under the current `acl_version` in `onAuthenticate` and `onConnect` (and `onTokenSync` if token sync is enabled) before admitting a connection or reconnect. Closing a socket without an authentication-time permission re-check would let a revoked user reconnect immediately.

Clock, version comparison, and test determinism:

- Compare `acl_version` values only as integer versions (`>`, `<=`, `===`), never by timestamps. Compare TTL deadlines on an injected monotonic clock (`performance.now()` semantics by default), never on cross-machine wall clocks.
- Unit tests for these rules inject a clock/fake clock, a store/loader interface, and a broadcast publisher/subscriber interface (and an injected `sleep` function if any delay abstraction is used), matching repository dependency-injection conventions. Tests advance fake time and deliver or drop fake messages deterministically; no test sleeps in real time for 10 seconds.

### Explicit-downgrade test matrix

The matrix covers `parent edit + child explicit none + grandchild read explicit`, `root explicit none`, `workspace default manage`, mid-chain `none`, and `comment`/`edit` explicit-downgrade ranks. It also covers sibling isolation from `none`, grant-less intermediate ancestors, explicit non-`none` overrides inside a `none` subtree, and omitted `workspaceDefault` fallbacks.

In this table, `undefined` means omit the optional key when constructing `EffectiveLevelInput` under `exactOptionalPropertyTypes`. `inherited` is explicit-only, ordered nearest parent first, with grant-less ancestors omitted. For a full-chain evaluator (`resolveChainAccess` or equivalent), chain entries from target upward correspond to `[explicit, ...inherited]` after omitting `undefined` values, or to the raw chain with grant-less `undefined` slots, which yields identical results by the chain-scan equivalence above. The matrix defines the expected outcomes that permission test suites must assert.

| #   | Case                                                                 | Scenario (target and its ancestors)                                                                   | explicit    | inherited                       | workspaceDefault | Expected  |
| --- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------- | ------------------------------- | ---------------- | --------- |
| 1   | explicit-none-over-parent-edit                                       | target `none`; parent `edit`; root `manage`                                                           | `none`      | `['edit', 'manage']`            | `undefined`      | `none`    |
| 2   | parent-edit-child-none-grandchild-read-explicit (grandchild target)  | target is grandchild with explicit `read`; child `none`; parent `edit`                                | `read`      | `['none', 'edit']`              | `undefined`      | `read`    |
| 3   | parent-edit-child-none-grandchild-read-explicit (child target)       | target is child with explicit `none`; parent `edit`                                                   | `none`      | `['edit']`                      | `undefined`      | `none`    |
| 4   | parent-edit-child-none-grandchild-no-grant                           | target is another grandchild with no grant; child `none`; parent `edit`                               | `undefined` | `['none', 'edit']`              | `undefined`      | `none`    |
| 5   | explicit-read-downgrade-over-parent-manage                           | target `read`; parent `manage`                                                                        | `read`      | `['manage']`                    | `undefined`      | `read`    |
| 6   | explicit-comment-downgrade-over-parent-edit                          | target `comment`; parent `edit`                                                                       | `comment`   | `['edit']`                      | `undefined`      | `comment` |
| 7   | explicit-edit-downgrade-over-parent-manage                           | target `edit`; parent `manage`                                                                        | `edit`      | `['manage']`                    | `undefined`      | `edit`    |
| 8   | explicit-manage-override-under-parent-none                           | target `manage`; parent `none`                                                                        | `manage`    | `['none']`                      | `undefined`      | `manage`  |
| 9   | root-explicit-none-on-root-target-with-workspace-manage              | target is root with explicit `none`; no parent resource                                               | `none`      | `[]`                            | `manage`         | `none`    |
| 10  | root-explicit-none-inherited-by-child-over-workspace-manage          | target has no grant; root `none`                                                                      | `undefined` | `['none']`                      | `manage`         | `none`    |
| 11  | mid-chain-none-over-root-manage                                      | target no grant; parent `none`; root `manage`                                                         | `undefined` | `['none', 'manage']`            | `undefined`      | `none`    |
| 12  | mid-chain-edit-nearer-than-root-none-for-descendant                  | target no grant; parent `edit`; root `none`                                                           | `undefined` | `['edit', 'none']`              | `undefined`      | `edit`    |
| 13  | nearer-parent-comment-over-farther-root-edit                         | target no grant; parent `comment`; root `edit`                                                        | `undefined` | `['comment', 'edit']`           | `undefined`      | `comment` |
| 14  | grant-less-parent-skipped-in-inherited                               | target no grant; parent has no explicit grant; root `edit`                                            | `undefined` | `['edit']`                      | `undefined`      | `edit`    |
| 15  | sibling-branch-of-none-inherits-root-manage                          | target on branch A (no branch grants); `none` is on sibling branch B (not an ancestor); root `manage` | `undefined` | `['manage']`                    | `undefined`      | `manage`  |
| 16  | workspace-default-manage-with-no-explicit-grants                     | target no grant; root no grant                                                                        | `undefined` | `[]`                            | `manage`         | `manage`  |
| 17  | workspace-default-comment-with-no-explicit-grants                    | target no grant; root no grant                                                                        | `undefined` | `[]`                            | `comment`        | `comment` |
| 18  | mid-chain-none-beats-workspace-default-manage                        | target no grant; parent `none`                                                                        | `undefined` | `['none']`                      | `manage`         | `none`    |
| 19  | target-explicit-none-with-grantless-ancestors-beats-workspace-manage | target `none`; all ancestors grant-less                                                               | `none`      | `[]`                            | `manage`         | `none`    |
| 20  | root-no-grants-workspace-default-read                                | target is root with no explicit grant                                                                 | `undefined` | `[]`                            | `read`           | `read`    |
| 21  | root-no-grants-workspace-default-omitted                             | target is root, no grant, no default supplied                                                         | `undefined` | `[]`                            | `undefined`      | `none`    |
| 22  | workspace-default-none-with-empty-chain                              | no explicit grants on chain; default `none`                                                           | `undefined` | `[]`                            | `none`           | `none`    |
| 23  | explicit-edit-on-target-under-ancestor-none-and-manage-chain         | target `edit`; parent `none`; root `manage`                                                           | `edit`      | `['none', 'manage']`            | `undefined`      | `edit`    |
| 24  | nearer-ancestor-read-beats-farther-comment-and-manage                | target no grant; parent `read`; grandparent `comment`; root `manage`                                  | `undefined` | `['read', 'comment', 'manage']` | `undefined`      | `read`    |

Revocation and cache behavior must also be verified by deterministic unit tests using an injected fake clock, injected store/loader, and injected broadcast publisher/subscriber, with no real-time sleeps:

1. **cached-edit-invalidated-by-version-advance:** cache `edit` under `(workspaceId, 10, subjectId, resourceId)`; advance `acl_version` to 11 and deliver a broadcast with `aclVersion: 11`. Assert that a lookup under version 11 never returns the version-10 entry even before `2,000 ms` elapses, and that the stale namespace `(workspaceId, 10)` is not read.
2. **ttl-expiry-causes-refetch:** simulate a completely lost broadcast and advance the fake clock to exactly `expiresAt` (`2,000 ms` after storage for the default TTL). Assert that `now >= expiresAt` treats the old entry as a miss and forces a loader/store re-read, bounding the missed-broadcast window by `V + T` within `P + V + T`.
3. **version-hint-cap-respects-1000ms:** populate a version-hint cache hit and advance the fake clock to `1,000 ms` with the broadcast still missed. Assert that the hint is never trusted at or beyond `1,000 ms`, the node re-reads authoritative `acl_version` from the store, and it switches to the new version namespace.
4. **out-of-order-or-duplicate-broadcast-ignored:** after a node has learned `knownAclVersion = 12`, deliver broadcasts carrying `aclVersion: 11` and then a duplicate `aclVersion: 12`. Assert that `knownAclVersion` stays `12`, entries under version `12` are not evicted by the version-`11` message, and a duplicate version-`12` message does not regress or clear current-version decisions improperly.
5. **reconnect-reconciles-from-postgres:** disconnect the broadcast subscriber while Postgres `acl_version` advances from `20` to `23` so the version-`21` through `23` messages are lost under at-most-once delivery. Simulate reconnect and assert that the node reads `23` from Postgres, advances `knownAclVersion` monotonically, and never serves cached version-`20` decisions.
6. **race-between-grant-read-and-version-bump-not-cached-under-new-version:** during a cache-miss load, advance `acl_version` between the initial version read (before grants) and the post-grant version re-read. Assert that the computed decision is not cached under the new version key, is discarded, and is re-resolved against a consistent version (or returned uncached without populating any namespace).

## Alternatives

- **Allow-only inheritance (`allow-only inheritance`):** rejected. If only non-`none` grants can override an ancestor's grants, a user cannot restrict a child page inside a shared parent without restructuring the tree or moving the page outside that parent's subtree. It also contradicts `none` being an explicit grant in `packages/AGENTS.md`, `packages/permissions/src/index.ts`, and RFC #12.
- **Deny-list overlay (`deny-list overlay`):** rejected. As RFC #12 states, a separate deny list is harder to reason about and easier to misconfigure. Layering a parallel deny rule table over allow grants forces extra precedence rules for nested re-grants — for example, re-granting `read` inside a denied branch — and invites misconfiguration compared with resolving one `AccessLevel` chain (where `none` is simply one possible explicit value) by nearest explicit grant.
- **Maximum-rank union along the chain (and cross-chain max inside `effectiveLevel`):** rejected. Taking `max` by rank lets `manage` or `edit` override `none`, defeating explicit denial; RFC #12 explicitly resolves the nearest explicit grant, not the maximum rank. Notion's documented broadest-access behavior across multiple group or workspace rules is a cross-principal aggregation policy, not a justification for unioning grants along one subject's ancestor chain or overriding an explicit chain denial inside `effectiveLevel`.

## Consequences

- Restricted subpages become expressible inside shared parents: an owner can set a child to `none`, `read`, or `comment` without moving it, while a deeper descendant can still carry an explicit re-grant such as `read` or `edit`. One `effectiveLevel` input contract and chain-scan equivalence serve API and collaboration callers without two implementations disagreeing on root or mid-chain cases.
- Cache invalidation becomes a correctness requirement, not an optimization. ACL writes and `acl_version` increments must commit in one Postgres transaction, broadcasts must publish only after commit, readers must never touch known-stale version namespaces, and missed broadcasts are bounded by `P + V + T` (`4,000 ms` default worst case, `5,000 ms` hard-override worst case, well under `10,000 ms`).
- Keying namespaces by the workspace-wide `acl_version` means an ACL change on one resource invalidates cached decisions for unrelated resources in the same workspace. This cross-resource cache-miss amplification is accepted in exchange for simple, provably safe keys. Old-version entries are never refreshed once a newer version is known and expire quickly by their bounded TTL (or immediately on broadcast eviction).
- The per-workspace counter row in Postgres serializes concurrent ACL writes for that workspace because its row-update lock is held until `COMMIT`. ACL grant changes are low-frequency administrative traffic, and this hot-row contention is accepted, provided ACL transactions stay short and do not hold the counter lock across unrelated work.
- Collaboration servers must maintain live connection registries keyed by workspace, resource/page, and user; re-check `canEdit` on incoming update messages; re-evaluate live sockets on invalidation; and close or downgrade sockets appropriately. Per-message checks add small overhead amortized by the versioned decision cache, while `connection.close()` and reconnect authentication checks prevent revoked users from continuing to read or edit through long-lived sockets.
- This ADR PR is documentation only: no data migration is run and no runtime behavior changes. Future counter storage uses ADR-018-style migrations (`NNNN_name.up.sql` and `NNNN_name.down.sql`) with non-null initial counter defaults (for example starting at `1` or `0` consistently per counter row), applied with tenant RLS policies and grants. Per RFC #12's migration note, existing workspaces need no grant-data migration: they fall back to workspace-level grants until explicit grants are created. Rollback of this PR is `Revert the pull request. No persistent state is migrated.`
- Implementing a chain resolver such as `resolveChainAccess`, the transactional counter schema/migrations, the versioned TTL cache helper, `acl:invalidate` publishers/subscribers, API checks, and Hocuspocus hooks is follow-up implementation work (starting with `packages/permissions`) and is not part of this ADR proposal. Accepting this ADR and closing RFC #12 await maintainer review; this proposal by itself closes neither.
