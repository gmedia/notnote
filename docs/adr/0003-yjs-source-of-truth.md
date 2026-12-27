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

- `doc_updates` has `workspace_id`, `page_id`, `seq bigint NOT NULL`, `update bytea NOT NULL`, and `created_at timestamptz NOT NULL DEFAULT now()`, with primary key `(workspace_id, page_id, seq)`. A `BEFORE INSERT` trigger (`doc_updates_assign_seq` executing `assign_doc_update_seq()`) fills `seq` when omitted as `max(seq) + 1` per `(workspace_id, page_id)` (starting at 1) after taking `pg_advisory_xact_lock(hashtext(workspace_id), hashtext(page_id))`, which PostgreSQL holds until the inserting transaction commits or rolls back. Concurrent inserts on the same page therefore serialize allocation through commit: a later transaction on that page cannot obtain its `seq` or commit until every earlier sequence holder on that page has committed. Commit visibility order matches `seq` order, so a replay cursor or snapshot watermark advanced to the highest visible `seq` cannot permanently skip a late-committing lower `seq`. Rolled-back transactions or explicit `seq` backfills can leave gaps, and different pages do not block each other. Explicit `seq` values are respected so backfills and duplicate-key checks keep working. A composite foreign key `(workspace_id, page_id)` references `pages (workspace_id, id)` on delete cascade, and `workspace_id` references `workspaces (id)` on delete cascade.
- `page_snapshots` is the snapshot pointer table: one current pointer row per page with primary key `(workspace_id, page_id)`, columns `object_key text NOT NULL`, `version bigint NOT NULL`, `sha256 text NOT NULL`, `updated_at timestamptz NOT NULL DEFAULT now()`, and the same two cascading composite/root foreign keys. Because each row is keyed by its page, `pages` needs no added column and `0001` stays untouched.
- Both tables enable and force row-level security with one `FOR ALL` policy `tenant_isolation` using and checking `workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid`. `notnote_app` receives `SELECT, INSERT, UPDATE, DELETE` on both tables and no access to `schema_migrations`; the trigger function runs as `SECURITY INVOKER` using that table access under the same RLS policy. `down` drops `page_snapshots` then `doc_updates` (removing their triggers and policies automatically) and runs `DROP FUNCTION IF EXISTS assign_doc_update_seq()`, all without `CASCADE` and without dropping `schema_migrations`.
- Two-phase snapshot commit: phase one writes the snapshot object to S3 and verifies its hash outside Postgres; phase two advances the pointer atomically inside `withWorkspaceTransaction` with `INSERT ... ON CONFLICT (workspace_id, page_id) DO UPDATE SET object_key = EXCLUDED.object_key, version = EXCLUDED.version, sha256 = EXCLUDED.sha256, updated_at = now() WHERE page_snapshots.version < EXCLUDED.version`. Zero affected rows means the existing pointer version is not older and was left unchanged.
- Not covered by this schema pair: Redis transport, Hocuspocus server wiring, S3 upload and verification code, the per-document lease and fencing-token store and its enforcement on pointer writes, compaction deletion of superseded `doc_updates` rows, and ADR-015 history snapshots. Lease holders must still be validated by the collaboration server before issuing pointer updates.
