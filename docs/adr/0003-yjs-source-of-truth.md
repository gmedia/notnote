# ADR-003: Yjs is the source of truth for page content

- **Status:** Accepted
- **Date:** 2026-11-09

## Context

Page content changes continuously during collaborative editing. Persisting each edit directly into a relational block table creates write amplification, projection races, and conflicts with the CRDT merge order.

## Decision

- Each page is a Yjs document.
- The durable update log lives in Postgres (`doc_updates`). Redis is transport and cache only and may be lost without data loss.
- Snapshots are written to object storage with a two-phase commit: write and verify the object, then advance the page snapshot pointer.
- A per-document lease with a fencing token prevents two collaboration servers from writing snapshots concurrently.
- The `blocks` table is a **projection** for search, export, and permission checks. It is rebuildable and never wins over the Yjs snapshot.

Yjs updates are commutative and idempotent. Duplicate updates are ignored, not rejected. There is no global "out-of-order" rejection.

## Consequences

- Page content survives Redis failure and collaboration server restarts.
- The projection worker must be idempotent and guarded by the snapshot version.
- Rebuilding projections is required after schema changes and must be tested.

## Implementation note: doc_updates and page_snapshots

The `0002_doc_updates` migration pair on top of schema v0 adds `doc_updates` and `page_snapshots` under [ADR-008](0008-tenancy-rls.md) tenancy rules.

- `doc_updates` has `workspace_id`, `page_id`, `seq bigint NOT NULL`, `update bytea NOT NULL`, and `created_at timestamptz NOT NULL DEFAULT now()`, with primary key `(workspace_id, page_id, seq)`. A `BEFORE INSERT` trigger (`doc_updates_assign_seq` executing `assign_doc_update_seq()`) first takes `pg_advisory_xact_lock(hashtext(workspace_id), hashtext(page_id))` (held until transaction commit or rollback) and reads the current per-page `max(seq)` high-water mark. An omitted (`NULL`) `seq` becomes `high_water + 1`; an explicit non-NULL `seq` is accepted only when strictly greater than `high_water`, otherwise the trigger raises SQLSTATE `22000`. Concurrent writers on the same page therefore serialize allocation through commit: a later transaction cannot obtain its `seq` or commit until every earlier writer on that page has committed, and an explicit lower or equal `seq` cannot commit behind an already-allocated value. Commit visibility order matches `seq` order, so a replay cursor or snapshot watermark advanced to the highest visible `seq` cannot skip a late-committing lower `seq`. Explicit higher `seq` values (for example backfills) can leave gaps; different pages do not block each other. Allocation is enforced one row per `INSERT` statement: an `AFTER INSERT ... REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT` trigger (`doc_updates_reject_multi_row` executing `reject_multi_row_doc_update()`) rejects any `INSERT` statement whose inserted set has more than one row (including multi-row `VALUES`, `INSERT ... SELECT`, and mixed explicit/omitted `seq` rows) with SQLSTATE `22000`, which rolls back the entire statement atomically and leaves the per-page high-water mark unchanged. Callers appending several updates issue sequential single-row `INSERT` statements (optionally inside one transaction); PostgreSQL permits transition tables only on `AFTER` triggers, and the statement-level exception rolls back every row already processed by that statement. A composite foreign key `(workspace_id, page_id)` references `pages (workspace_id, id)` on delete cascade, and `workspace_id` references `workspaces (id)` on delete cascade.
- `page_snapshots` is the snapshot pointer table: one current pointer row per page with primary key `(workspace_id, page_id)`, columns `object_key text NOT NULL`, `version bigint NOT NULL`, `sha256 text NOT NULL`, `updated_at timestamptz NOT NULL DEFAULT now()`, and the same two cascading composite/root foreign keys. Because each row is keyed by its page, `pages` needs no added column and `0001` stays untouched.
- Both tables enable and force row-level security with one `FOR ALL` policy `tenant_isolation` using and checking `workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid`. `notnote_app` receives `SELECT, INSERT` on `doc_updates` (append-only for the runtime role, so runtime `UPDATE`/`DELETE` fail with `42501` and cannot delete or reorder rows used to derive the next `seq`) and `SELECT, INSERT, UPDATE, DELETE` on `page_snapshots`, with no access to `schema_migrations`. A second `BEFORE UPDATE` trigger (`doc_updates_prevent_seq_update` executing `prevent_doc_update_seq_update()`) rejects any change to `seq` (`IS DISTINCT FROM OLD.seq`, SQLSTATE `22000`) even for roles holding table `UPDATE` privilege. All three trigger functions run as `SECURITY INVOKER` with `SET search_path = pg_catalog, public, pg_temp` (`pg_temp` last) and the insert allocator reads schema-qualified `public.doc_updates`, so a session-local temporary `pg_temp.doc_updates` table cannot shadow the log or spoof its high-water mark; the insert trigger relies on `SELECT` on `public.doc_updates` under the same RLS policy. Deleting a page still cascades to both tables. `down` drops `page_snapshots` then `doc_updates` (removing their triggers and policies automatically) and runs `DROP FUNCTION IF EXISTS` for `assign_doc_update_seq()`, `prevent_doc_update_seq_update()`, and `reject_multi_row_doc_update()` without `CASCADE`, leaving `schema_migrations` and all `0001` tables intact.
- Two-phase snapshot commit: phase one writes the snapshot object to S3 and verifies its hash outside Postgres; phase two advances the pointer atomically inside `withWorkspaceTransaction` with `INSERT ... ON CONFLICT (workspace_id, page_id) DO UPDATE SET object_key = EXCLUDED.object_key, version = EXCLUDED.version, sha256 = EXCLUDED.sha256, updated_at = now() WHERE page_snapshots.version < EXCLUDED.version`. Zero affected rows means the existing pointer version is not older and was left unchanged.
- Not covered by this schema pair: Redis transport, Hocuspocus server wiring, S3 upload and verification code, the per-document lease and fencing-token store and its enforcement on pointer writes, compaction deletion of superseded `doc_updates` rows, and ADR-015 history snapshots. The durable high-water guarantee for `max(seq)` relies on runtime append-only privileges and `seq` immutability; a future privileged compaction job that deletes log rows must preserve the per-page high-water mark rather than deleting rows in a way that lets `max(seq)` fall. Lease holders must still be validated by the collaboration server before issuing pointer updates.
