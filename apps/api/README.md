# @notnote/api

HTTP API for workspaces and pages, built on Node's `node:http` with Postgres persistence via `pg` and row-level security (RLS). Without a database it also runs against an in-memory store for local experiments and tests.

## Running and settings

- Build and start: `pnpm --filter @notnote/api... build` then `node apps/api/dist/main.js`.
- Settings (unchanged): `API_HOST` (default `127.0.0.1`), `API_PORT` (default `4000`, integer 0–65535), `API_CORS_ORIGIN` (optional exact http/https origin, no path/query/fragment/credentials).
- Database mode is selected when `DATABASE_URL` is set to a non-empty string and no `store` is injected into `runServer`. Without `DATABASE_URL` or an injected store the server uses an empty in-memory store and prints nothing extra on startup.
- Postgres deployment setup order: (1) apply schema v0 migrations with `applyMigrations` from `packages/db-engine` using the migration/admin role, (2) apply the API routing directory once with `pnpm --filter @notnote/api migrate:directory` (with `DATABASE_ADMIN_URL` set to the migration/admin Postgres URL) or by calling exported `applyApiDirectorySetup(adminPool)`, and (3) start the API with `DATABASE_URL` on `notnote_app`. The runtime server never creates or alters tables.
- `GET /v1/health` (and `HEAD /v1/health`) is public and returns `200` with `{"status":"ok","service":"notnote-api","version":"v1"}`, `content-type: application/json`, and `cache-control: no-store`. Non-GET/HEAD methods on `/v1/health` return `405` with `Allow: GET, HEAD`. `SIGINT`/`SIGTERM` close the HTTP server gracefully (connections still open after `stopLimitMs`, default 5 seconds, are destroyed) and then close any pool owned by `runServer` within `stopLimitMs` (exit code `0` on a clean pool close; a pool close error or timeout writes a fixed message to stderr and returns exit code `1`, and on timeout active pool client sockets are destroyed to end outstanding database queries and release process handles).

## Local OIDC bearer-token stub

Tokens are supplied as `Authorization: Bearer stub:<rawSubject>`.

- **Header grammar:** scheme `Bearer` is case-insensitive (`bearer` works), followed by one or more ASCII spaces and an exact lowercase `stub:` prefix (the `STUB:` prefix is rejected). `<rawSubject>` is a non-empty string with no whitespace, control characters, or commas. The header value must be a single header line (duplicate `Authorization` lines are rejected).
- **Mapping to `users.id` (`resolveStubUserId(rawSubject)`):**
  1. If `<rawSubject>` is a UUID (case-insensitive), the user id is that UUID lowercased.
  2. Otherwise the user id is a deterministic RFC 9562 UUIDv8 (SHA-256, version nibble `8`, RFC variant bits) over the 16 namespace bytes of URL namespace `6ba7b811-9dad-11d1-80b4-00c04fd430c8` concatenated with the UTF-8 bytes of `'notnote:stub-user:' + rawSubject` (first 16 digest bytes, formatted `8-4-4-4-12` lowercase hex). UUIDv8 is the RFC 9562 custom version for name-based UUIDs using hashes other than SHA-1, so no weak hash is used:
     - `stub:alice` -> `fb197f7b-e3bd-8f8a-a050-9efd778686b4`
     - `stub:bob` -> `9e777c17-80a7-8b22-adae-a4354792f031`
  3. Use the exported `resolveStubUserId(rawSubject)` helper to compute the exact UUID for any subject.
- **Postgres user provisioning:** runtime connections use the `notnote_app` role, which has `SELECT` only on `users` and `NOBYPASSRLS`. The API never inserts into `users` and never uses an admin pool. Before a token can create workspaces in Postgres mode, an operator or migration admin must seed a row in `users` with the mapped UUID and a unique `oidc_subject`, for example:

  ```sql
  INSERT INTO users (id, oidc_subject, display_name)
  VALUES ($1, $2, $3);
  -- Example parameters for stub:alice:
  -- $1 = 'fb197f7b-e3bd-8f8a-a050-9efd778686b4'
  -- $2 = 'stub:alice'
  -- $3 = 'Alice'
  ```

  If `POST /v1/workspaces` is called with a token whose mapped user has no `users` row, the membership foreign key fails and the transaction rolls back completely (no orphan workspace is committed): the client receives HTTP `403` with code `user_not_provisioned`. In-memory mode does not need seeded `users` rows.

- Missing or malformed credentials return `401` JSON `{ "error": { "code": "invalid_token", "message": "..." } }` with `www-authenticate: Bearer`, `cache-control: no-store`, and `connection: close`, without touching the store or database.

## Endpoints

All workspace and page endpoints require the bearer stub token above. Cross-workspace and non-member access returns `404` (anti-enumeration), never another tenant's rows.

| Method | Path                                | Request JSON                                                       | Success response                   |
| ------ | ----------------------------------- | ------------------------------------------------------------------ | ---------------------------------- |
| GET    | `/v1/workspaces`                    | —                                                                  | `200` bare array of `WorkspaceDto` |
| POST   | `/v1/workspaces`                    | `{ "name": string, "slug": string }`                               | `201` `WorkspaceDto`               |
| GET    | `/v1/workspaces/:workspaceId/pages` | —                                                                  | `200` bare array of `PageDto`      |
| POST   | `/v1/workspaces/:workspaceId/pages` | `{ "title": string, "parentId"?: string \| null }`                 | `201` `PageDto`                    |
| PATCH  | `/v1/pages/:pageId`                 | `{ "title"?: string, "parentId"?: string \| null }` (at least one) | `200` `PageDto`                    |
| DELETE | `/v1/pages/:pageId`                 | —                                                                  | `204` empty body                   |

Shapes and semantics:

- `WorkspaceDto` = `{ "id": string, "name": string, "slug": string, "createdAt": string }` (`createdAt` ISO timestamp). Workspace lists are sorted by `(createdAt, id)` ascending.
- `PageDto` = exactly `{ "id", "title", "parentId", "kind" }` with `kind` `'page'` or `'database_row'`. Pages are ordered by `created_at ASC, id ASC`. API-created pages always have `kind: 'page'`.
- `name` and `slug` must be non-blank after trimming and contain no NUL; original case and whitespace are preserved. Slugs are globally unique and case-sensitive: a duplicate returns `409 workspace_slug_conflict`. Unknown body keys are ignored (`kind`, `id`, `workspace_id` can never be set from the body).
- `title` must be a string without NUL; `""` is allowed. `parentId` omitted or `null` on POST means root; on PATCH omitted fields stay unchanged and `parentId: null` moves a page back to root. A parent UUID must exist in the same workspace, otherwise `400 invalid_parent`. Cross-workspace moves are not supported.
- Moving a page onto itself or a descendant returns `409 page_cycle`. Page-mutating transactions lock the workspace row (`SELECT ... FOR UPDATE`) and maintain `page_ancestors` closure rows for moved subtrees atomically.
- Deleting a page with children returns `409 page_has_children` (schema uses `ON DELETE RESTRICT` on `pages_parent_fk`); deleting a leaf returns `204` and schema cascades clean up page-owned rows (`blocks`, `page_ancestors`, etc.).
- Authorization scope is workspace membership (`memberships` rows). Page-level `grants` ACLs are not enforced by these endpoints yet.

Errors use the envelope `{ "error": { "code": string, "message": string } }` with `content-type: application/json` and `cache-control: no-store`:

| Code                      | HTTP | Meaning                                                                |
| ------------------------- | ---- | ---------------------------------------------------------------------- |
| `invalid_token`           | 401  | Missing/malformed bearer stub token (`www-authenticate: Bearer`)       |
| `invalid_workspace_id`    | 400  | Path workspace id or `API_WORKSPACE_IDS` entry is not a UUID           |
| `invalid_page_id`         | 400  | Path page id is not a UUID                                             |
| `invalid_body`            | 400  | Bad field type, blank/NUL field, non-UUID `parentId`, empty PATCH      |
| `invalid_json`            | 400  | Empty body, malformed JSON, or non-object JSON                         |
| `payload_too_large`       | 413  | JSON body exceeds 1 MiB (`connection: close`)                          |
| `method_not_allowed`      | 405  | Wrong method on a matched route (`Allow` header set)                   |
| `workspace_not_found`     | 404  | Workspace missing or caller is not a member                            |
| `page_not_found`          | 404  | Page missing or in a workspace the caller cannot access                |
| `invalid_parent`          | 400  | `parentId` not found in the target workspace                           |
| `page_cycle`              | 409  | Self or descendant move cycle                                          |
| `page_has_children`       | 409  | Non-leaf page delete rejected                                          |
| `workspace_slug_conflict` | 409  | Slug already exists globally                                           |
| `user_not_provisioned`    | 403  | Mapped user has no `users` row (rolled back)                           |
| `internal_error`          | 500  | Unexpected server or database failure (no internal details serialized) |

## CORS

When `API_CORS_ORIGIN` is configured, every response carries `vary: Origin`, and requests whose `Origin` header equals that exact origin also receive `access-control-allow-origin` (including non-204 error responses). Health preflights behave as before (`GET, HEAD`). For the three protected route shapes:

- A matching `OPTIONS` request (`Origin` equals `API_CORS_ORIGIN` and `Access-Control-Request-Method` is one of the route's allowed methods, case-sensitive) returns `204` without auth or store calls, with `access-control-allow-methods` set to the route's `Allow` value (`GET, POST` or `PATCH, DELETE`), `access-control-allow-headers: authorization, content-type`, and `content-length: 0`.
- A non-matching `OPTIONS` returns `405` with the route's `Allow` header, `cache-control: no-store`, and an empty body, with no `access-control-allow-methods`.
- Non-OPTIONS requests never emit `access-control-allow-methods`. Without matching preflight headers (or without `API_CORS_ORIGIN`), `OPTIONS` on protected routes requires no token and returns `405` with `Allow`.

## Postgres runtime architecture and tenant isolation

- Runtime uses `DATABASE_URL` for a `pg.Pool` against the `notnote_app` role (`NOSUPERUSER NOBYPASSRLS`, non-table-owner). It never reads `DATABASE_ADMIN_URL` or emits `BYPASSRLS`, `SET ROLE`, or `row_security` overrides. Use session-mode pooling for external poolers.
- Every transaction runs on a dedicated checked-out client through `withWorkspaceTransaction(pool, workspaceId, callback)` from `@notnote/db-engine`, which runs `BEGIN`, parameterized `SELECT set_config('app.workspace_id', $1, true)` (the transaction-local equivalent of `SET LOCAL app.workspace_id`, per ADR-018), the callback, then `COMMIT` or `ROLLBACK` on error and always releases the client (destroying it if rollback failed).
- RLS policies in schema v0 isolate rows by `app.workspace_id` GUC only — they do **not** verify caller membership. Therefore the first domain SQL statement in every transaction touching an existing workspace's tenant tables is `SELECT 1 FROM memberships WHERE workspace_id = $1 AND user_id = $2`. Only after that check succeeds does the store lock the workspace row or read/write `pages`/`page_ancestors`/`workspaces`. `createWorkspace` is the sole exception because it creates a brand-new workspace under its own new UUID GUC and immediately inserts the creator's membership in the same transaction.
- `set_config(..., true)` is transaction-local: after `COMMIT` or `ROLLBACK` on a reused backend, `app.workspace_id` resets (the policies use `NULLIF(current_setting('app.workspace_id', true), '')`, so empty values match zero rows).
- Pool ownership: an injected `store` is never closed by the server. A pool created by `runServer` from `DATABASE_URL` is closed with `pool.end()` after HTTP shutdown on `SIGINT`/`SIGTERM`, bounded by `stopLimitMs` (default 5000 ms). If `pool.end()` does not settle in time (for example a checked-out client blocked on a hung query), `runServer` writes `PostgreSQL pool close timed out` to stderr, destroys active pool client sockets (with client error listeners attached so transport teardown never raises an uncaught client error), attaches handlers to the late `pool.end()` settlement, and resolves with exit code `1` instead of hanging indefinitely. A `pool.end()` rejection writes `Failed to close PostgreSQL pool` and also resolves `1`. `RunServerOptions.createPool` is an optional dependency-injection seam for tests of owned-pool behavior. Idle backend errors log only the fixed line `PostgreSQL pool error` to stderr (never the connection string or raw error).

## Durable workspace discovery and page routing (`api_membership_directory` / `api_page_directory`)

Schema v0 forces RLS on `workspaces`, `memberships`, and `pages` keyed only by the `app.workspace_id` transaction GUC. A session whose GUC names one workspace cannot see rows in another workspace, so one plain RLS-protected SQL query cannot enumerate a user's cross-workspace memberships or find which workspace holds a given `pageId`.

To solve cross-workspace discovery without bypassing RLS on any tenant table, changing schema v0 migrations, or using elevated runtime roles, the API owns two small **non-authoritative routing index tables** (installed by `applyApiDirectorySetup` in `src/directory-schema.ts`, outside `packages/db-engine` migrations):

- `api_membership_directory (workspace_id, user_id)` — maps user UUIDs to candidate workspace UUIDs. Primary key `(workspace_id, user_id)`, index on `(user_id)`, foreign keys `ON DELETE CASCADE` to `workspaces` and `users`.
- `api_page_directory (workspace_id, page_id)` — maps page UUIDs to candidate workspace UUIDs. Primary key `(workspace_id, page_id)`, index on `(page_id)`, composite foreign key `(workspace_id, page_id)` to `pages (workspace_id, id)` `ON DELETE CASCADE`.

Properties and security model:

- **UUID routing keys only:** neither table stores names, slugs, titles, or any other tenant content. Neither table enables RLS because they are cross-workspace key-routing indexes, not tenant data tables. All 14 tenant tables from schema v0 keep their exact policies and `FORCE ROW LEVEL SECURITY`, and runtime `notnote_app` remains `NOSUPERUSER NOBYPASSRLS` and non-owner of every table.
- **Atomic trigger sync plus backfill:** standard trigger functions running with invoker privileges (no elevated privileges, no role switching, no RLS bypass) fire `AFTER INSERT OR UPDATE OR DELETE` on `memberships` and `pages`. Any insert into those tables — from the API, an operator SQL script, or an out-of-band seed — writes the corresponding routing UUID pair in the same transaction (and rolls back with it). Deletes clean up both via triggers and foreign-key cascades. Setup also runs an idempotent `INSERT ... SELECT ... ON CONFLICT DO NOTHING` backfill so memberships and pages that already existed before setup are indexed immediately. `notnote_app` receives only `SELECT, INSERT, DELETE` on the two directory tables (plus trigger function execution).
- **Directory results are hints, never authorization:** the store reads candidate workspace IDs from the directory inside `withWorkspaceTransaction` (using the nil UUID `00000000-0000-0000-0000-000000000000` as the local GUC context on a dedicated client; no tenant tables are queried there). It then probes candidates one `withWorkspaceTransaction` at a time with the candidate workspace's own GUC and runs `SELECT 1 FROM memberships WHERE workspace_id = $1 AND user_id = $2` **first**:
  - `GET /v1/workspaces` lists a candidate workspace's `workspaces` row only after its live `memberships` check passes. Stale directory rows left behind after membership revocation return nothing.
  - `PATCH` and `DELETE` `/v1/pages/:pageId` look up candidate workspace IDs by `page_id` in `api_page_directory` (plus an in-process hint and any optional configured candidate IDs as fallback), check `memberships` in SQL first inside each workspace transaction, and only then look up, lock, or mutate the page. A non-member probing another tenant's `pageId` executes zero page queries and gets `404 page_not_found`. Typical lookups probe only one workspace because `api_page_directory` narrows `pageId` directly to its workspace, and stop on the first verified match.
- **Survives restarts and multi-instance deployments:** all routing state lives in Postgres and updates transactionally with membership/page writes, so a fresh API process or another API instance on the same database immediately lists all of a member's workspaces and routes `PATCH`/`DELETE` by `pageId` without warm-up requests. `pageWorkspaceHints` in memory are only a small ordering optimization.
- **Optional `API_WORKSPACE_IDS` and `workspaceIds` fallback:** `API_WORKSPACE_IDS` (comma-separated UUIDs, trimmed, lowercased, deduplicated) or store option `workspaceIds` can still supply extra candidate workspace IDs for `listWorkspaces`, but they are no longer needed for discovery or cold restarts. Invalid `API_WORKSPACE_IDS` still makes `runServer` write `API_WORKSPACE_IDS must be a comma-separated list of UUIDs` to stderr and exit with code `1` before listening or installing signal handlers. Store option `workspaceIds` validates UUID syntax too.
- **Setup, idempotency, and rollback:** `applyApiDirectorySetup(adminPool)` and `rollbackApiDirectorySetup(adminPool)` run on one dedicated client inside `BEGIN`/`COMMIT` guarded by a transaction-scoped advisory lock and roll back atomically on failure. Setup is safe to run repeatedly (`IF NOT EXISTS` / `CREATE OR REPLACE FUNCTION` / `DROP TRIGGER IF EXISTS` + `CREATE TRIGGER` + idempotent backfill) and does **not** write to `schema_migrations` (so the `packages/db-engine` migration runner ledger is unchanged). The `migrate:directory` script builds and runs `dist/directory-cli.js`, which requires `DATABASE_ADMIN_URL` (exits `1` with a fixed stderr message without printing URLs or secrets if missing, exits `0` with a fixed success line on completion) and never logs the connection string. Rolling back the directory drops only the two routing tables, their triggers/functions, and never touches tenant tables or RLS policies — runtime workspace listing and cold `pageId` routing require the directory tables to exist.

## Request body handling

- JSON bodies are parsed regardless of the `Content-Type` header (Node `fetch` with a plain string body defaults to `text/plain;charset=UTF-8`). The parsed JSON must be a non-null, non-array object, otherwise the API responds `400 invalid_json`.
- Maximum body size is 1 MiB (`1_048_576` bytes), checked on `Content-Length` and streamed bytes. Oversize bodies return `413 payload_too_large` with `connection: close` after draining the stream.

## Commands and tests

- Unit checks (no Docker or database needed): from repo root `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`. Default `apps/api` tests use an injected in-memory store or a stateful fake `Pool` and never connect to Postgres.
- Build and run: `pnpm build` then `node apps/api/dist/main.js` (set `DATABASE_URL` for Postgres mode).
- Postgres routing directory setup: `DATABASE_ADMIN_URL=... pnpm --filter @notnote/api migrate:directory` (after applying schema v0 migrations with `packages/db-engine`). `DATABASE_URL` (`notnote_app`) alone is what `runServer` uses at runtime; the runtime role cannot and never tries to run DDL.
- Non-default integration tests: `pnpm --filter @notnote/api test:integration`. They require `DATABASE_URL` (runtime role URL, `notnote_app`) and `DATABASE_ADMIN_URL` (migration/superuser URL) in the environment, pointing to a local Postgres whose cluster has the `notnote_app` role. See `infra/docker/README.md` for the documented public local-development placeholder connection URLs (do not commit or create `.env` files). The suite creates an isolated temporary database `notnote_api_it_<hex>`, applies `packages/db-engine` migrations via `applyMigrations` plus the API routing directory via `applyApiDirectorySetup`, runs real HTTP and RLS checks (including pre-setup backfill, raw SQL out-of-band trigger sync, cold-restart and second-instance page `PATCH`/`DELETE` on a separate pool without `API_WORKSPACE_IDS`, cross-tenant directory lookup denial, `runServer` without `API_WORKSPACE_IDS`, bounded `runServer` SIGTERM shutdown with an outstanding query blocked on a held row lock, CLI success/failure runs, and directory rollback checks), always emits `SIGTERM` to and awaits every `runServer` instance during cleanup, and attempts `DROP DATABASE ... WITH (FORCE)` even if backend-drain polling fails. It does not require Valkey or S3.
