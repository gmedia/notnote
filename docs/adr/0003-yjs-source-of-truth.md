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

- `doc_updates` has `workspace_id`, `page_id`, `seq bigserial NOT NULL`, `update bytea NOT NULL`, and `created_at timestamptz NOT NULL DEFAULT now()`, with primary key `(workspace_id, page_id, seq)`. `seq` draws from one owned sequence `doc_updates_seq_seq`, so values for a page are distinct and increase in sequence-assignment order but can have gaps and can be committed out of `seq` order by concurrent transactions. Yjs updates are commutative and idempotent, so `seq` is a per-page log cursor, not a cross-transaction ordering barrier. A composite foreign key `(workspace_id, page_id)` references `pages (workspace_id, id)` on delete cascade, and `workspace_id` references `workspaces (id)` on delete cascade.
- `page_snapshots` is the snapshot pointer table: one current pointer row per page with primary key `(workspace_id, page_id)`, columns `object_key text NOT NULL`, `version bigint NOT NULL`, `sha256 text NOT NULL`, `updated_at timestamptz NOT NULL DEFAULT now()`, and the same two cascading composite/root foreign keys. Because each row is keyed by its page, `pages` needs no added column and `0001` stays untouched.
- Both tables enable and force row-level security with one `FOR ALL` policy `tenant_isolation` using and checking `workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid`. `notnote_app` receives `SELECT, INSERT, UPDATE, DELETE` on both tables and `USAGE` on sequence `doc_updates_seq_seq` (required for `nextval` defaults), and no access to `schema_migrations`. Table drops in `down` remove their policies and the owned sequence without `CASCADE` and without dropping `schema_migrations`.
- Two-phase snapshot commit: phase one writes the snapshot object to S3 and verifies its hash outside Postgres; phase two advances the pointer atomically inside `withWorkspaceTransaction` with `INSERT ... ON CONFLICT (workspace_id, page_id) DO UPDATE SET object_key = EXCLUDED.object_key, version = EXCLUDED.version, sha256 = EXCLUDED.sha256, updated_at = now() WHERE page_snapshots.version < EXCLUDED.version`. Zero affected rows means the existing pointer version is not older and was left unchanged.
- Not covered by this schema pair: Redis transport, Hocuspocus server wiring, S3 upload and verification code, the per-document lease and fencing-token store and its enforcement on pointer writes, compaction deletion of superseded `doc_updates` rows, and ADR-015 history snapshots. Lease holders must still be validated by the collaboration server before issuing pointer updates.
