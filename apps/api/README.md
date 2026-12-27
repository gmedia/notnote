# @notnote/api

HTTP API for workspaces and pages, built on Node's `node:http` with Postgres persistence via `pg` and row-level security (RLS). Without a database it also runs against an in-memory store for local experiments and tests.

## Running and settings

- Build and start: `pnpm --filter @notnote/api... build` then `node apps/api/dist/main.js`.
- Settings (unchanged): `API_HOST` (default `127.0.0.1`), `API_PORT` (default `4000`, integer 0–65535), `API_CORS_ORIGIN` (optional exact http/https origin, no path/query/fragment/credentials).
- Database mode is selected when `DATABASE_URL` is set to a non-empty string and no `store` is injected into `runServer`. Without `DATABASE_URL` or an injected store the server uses an empty in-memory store and prints nothing extra on startup.
- Postgres deployment setup order: (1) apply schema v0 migrations with `applyMigrations` from `packages/db-engine` using the migration/admin role, and (2) start the API with `DATABASE_URL` on `notnote_app` and `DATABASE_ADMIN_URL` on the bootstrap/admin role. No API-specific tables, schemas, triggers, or migrations exist or are needed. The runtime server never creates or alters tables or schemas.
- `GET /v1/health` (and `HEAD /v1/health`) is public and returns `200` with `{"status":"ok","service":"notnote-api","version":"v1"}`, `content-type: application/json`, and `cache-control: no-store`. Non-GET/HEAD methods on `/v1/health` return `405` with `Allow: GET, HEAD`. `SIGINT`/`SIGTERM` close the HTTP server gracefully (connections still open after `stopLimitMs`, default 5 seconds, are destroyed) and then close both pools owned by `runServer` (RLS and admin) in parallel within `stopLimitMs` (exit code `0` on a clean close; a pool close error or timeout writes a fixed message to stderr and returns exit code `1`, and on timeout connecting and active pool client sockets are destroyed and awaited before returning exit code `1`).

## Local OIDC bearer-token stub

Tokens are supplied as `Authorization: Bearer stub:<rawSubject>`.

- **Header grammar:** scheme `Bearer` is case-insensitive (`bearer` works), followed by one or more ASCII spaces and an exact lowercase `stub:` prefix (the `STUB:` prefix is rejected). `<rawSubject>` is any non-empty token without whitespace or control characters (commas inside a subject such as `stub:a,b` are allowed and hashed like any other non-UUID subject; whitespace after a comma is rejected). The header value must be a single header line (duplicate `Authorization` lines are rejected).
- **Mapping to `users.id` (`resolveStubUserId(rawSubject)`):**
  1. If `<rawSubject>` is a UUID (case-insensitive), the user id is that UUID lowercased.
  2. Otherwise the user id is a deterministic RFC 9562 UUIDv8 (SHA-256, version nibble `8`, RFC variant bits) over the 16 namespace bytes of URL namespace `6ba7b811-9dad-11d1-80b4-00c04fd430c8` concatenated with the UTF-8 bytes of `'notnote:stub-user:' + rawSubject` (first 16 digest bytes, formatted `8-4-4-4-12` lowercase hex). UUIDv8 is the RFC 9562 custom version for name-based UUIDs using hashes other than SHA-1, so no weak hash is used:
     - `stub:alice` -> `fb197f7b-e3bd-8f8a-a050-9efd778686b4`
     - `stub:bob` -> `9e777c17-80a7-8b22-adae-a4354792f031`
  3. Use the exported `resolveStubUserId(rawSubject)` helper to compute the exact UUID for any subject.
- **Postgres user bootstrap:** the runtime `notnote_app` role has `SELECT` only on `users` and `NOBYPASSRLS`. After a bearer token is validated and mapped with `resolveStubUserId`, `POST /v1/workspaces` first runs one idempotent parameterized insert on the admin/bootstrap pool (`DATABASE_ADMIN_URL`) before its RLS transaction inserts into `memberships`:

  ```sql
  INSERT INTO users (id, oidc_subject, display_name)
  VALUES ($1, $2, $3)
  ON CONFLICT (id) DO NOTHING;
  -- $1 = resolveStubUserId(rawSubject), $2 = 'stub:' + mappedUserId, $3 = mappedUserId
  ```

  Only the authenticated caller's own user row is inserted. Operators do not need to pre-seed `users` rows for stub tokens. As a defensive backstop, if `INSERT INTO memberships` still fails with a foreign-key violation (`23503`), the workspace transaction rolls back completely (no orphan workspace) and returns `403 user_not_provisioned`. In-memory mode needs no database.

- Missing or malformed credentials return `401` JSON `{ "error": { "code": "invalid_token", "message": "..." } }` with `www-authenticate: Bearer`, `cache-control: no-store`, and `connection: close`, without touching the store or database.

## Endpoints

All workspace and page endpoints require the bearer stub token above. Cross-workspace and non-member access returns `404` (anti-enumeration), never another tenant's rows.

| Method | Path                                                                           | Request JSON                                                       | Success response                                               |
| ------ | ------------------------------------------------------------------------------ | ------------------------------------------------------------------ | -------------------------------------------------------------- |
| GET    | `/v1/workspaces`                                                               | —                                                                  | `200` bare array of `WorkspaceDto`                             |
| POST   | `/v1/workspaces`                                                               | `{ "name": string, "slug": string }`                               | `201` `WorkspaceDto`                                           |
| GET    | `/v1/workspaces/:workspaceId/pages`                                            | —                                                                  | `200` bare array of `PageDto`                                  |
| POST   | `/v1/workspaces/:workspaceId/pages`                                            | `{ "title": string, "parentId"?: string \| null }`                 | `201` `PageDto`                                                |
| PATCH  | `/v1/pages/:pageId`                                                            | `{ "title"?: string, "parentId"?: string \| null }` (at least one) | `200` `PageDto`                                                |
| DELETE | `/v1/pages/:pageId`                                                            | —                                                                  | `204` empty body                                               |
| POST   | `/v1/workspaces/:workspaceId/pages/:pageId/updates`                            | `{ "update": "<base64>" }`                                         | `201` `{ "seq", "createdAt" }` (string `seq`, ISO `createdAt`) |
| GET    | `/v1/workspaces/:workspaceId/pages/:pageId/updates?afterSeq=<int>&limit=<int>` | —                                                                  | `200` `{ "updates", "nextAfterSeq" }`                          |

Shapes and semantics:

- `WorkspaceDto` = `{ "id": string, "name": string, "slug": string, "createdAt": string }` (`createdAt` ISO timestamp). Workspace lists are sorted by `(createdAt, id)` ascending.
- `PageDto` = exactly `{ "id", "title", "parentId", "kind" }` with `kind` `'page'` or `'database_row'`. Pages are ordered by `created_at ASC, id ASC`. API-created pages always have `kind: 'page'`.
- `name` and `slug` must be non-blank after trimming and contain no NUL; original case and whitespace are preserved. Slugs are globally unique and case-sensitive: a duplicate returns `409 workspace_slug_conflict`. Unknown body keys are ignored (`kind`, `id`, `workspace_id` can never be set from the body).
- `title` must be a string without NUL; `""` is allowed. `parentId` omitted or `null` on POST means root; on PATCH omitted fields stay unchanged and `parentId: null` moves a page back to root. A parent UUID must exist in the same workspace, otherwise `400 invalid_parent`. Cross-workspace moves are not supported.
- Moving a page onto itself or a descendant returns `409 page_cycle`. Page-mutating transactions lock the workspace row (`SELECT ... FOR UPDATE`) and maintain `page_ancestors` closure rows for moved subtrees atomically.
- Deleting a page with children returns `409 page_has_children` (schema uses `ON DELETE RESTRICT` on `pages_parent_fk`); deleting a leaf returns `204` and schema cascades clean up page-owned rows (`blocks`, `page_ancestors`, etc.).
- Authorization scope is workspace membership (`memberships` rows). Page-level `grants` ACLs are not enforced by these endpoints yet.

Errors use the envelope `{ "error": { "code": string, "message": string } }` with `content-type: application/json` and `cache-control: no-store`:

| Code                      | HTTP | Meaning                                                                                                                     |
| ------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------- |
| `invalid_token`           | 401  | Missing/malformed bearer stub token (`www-authenticate: Bearer`)                                                            |
| `invalid_workspace_id`    | 400  | Path workspace id or `API_WORKSPACE_IDS` entry is not a UUID                                                                |
| `invalid_page_id`         | 400  | Path page id is not a UUID                                                                                                  |
| `invalid_body`            | 400  | Bad field type, blank/NUL field, non-UUID `parentId`, empty PATCH, invalid update base64/size, or oversize update JSON body |
| `invalid_json`            | 400  | Empty body, malformed JSON, or non-object JSON                                                                              |
| `invalid_query`           | 400  | Invalid `afterSeq` or `limit` query parameter                                                                               |
| `payload_too_large`       | 413  | JSON body exceeds 1 MiB (`connection: close`)                                                                               |
| `method_not_allowed`      | 405  | Wrong method on a matched route (`Allow` header set)                                                                        |
| `workspace_not_found`     | 404  | Workspace missing or caller is not a member                                                                                 |
| `page_not_found`          | 404  | Page missing or in a workspace the caller cannot access                                                                     |
| `invalid_parent`          | 400  | `parentId` not found in the target workspace                                                                                |
| `page_cycle`              | 409  | Self or descendant move cycle                                                                                               |
| `page_has_children`       | 409  | Non-leaf page delete rejected                                                                                               |
| `workspace_slug_conflict` | 409  | Slug already exists globally                                                                                                |
| `user_not_provisioned`    | 403  | Membership user FK failed backstop (rolled back)                                                                            |
| `internal_error`          | 500  | Unexpected server or database failure (no internal details serialized)                                                      |

## Page Yjs update log endpoints

Append and replay opaque page update bytes from `doc_updates` (ADR-003 / migration `0002`) over HTTP. Updates are treated as opaque `Buffer` bytes — never parsed or merged in the API. Duplicate update bytes are appended as separate rows (idempotency belongs to the Yjs layer).

- **Store seam and wiring:** `PageUpdatesStore` (`append(userId, workspaceId, pageId, update: Buffer)` and `replay(userId, workspaceId, pageId, afterSeq: string, limit: number)`). Both `createApiServer` and `runServer` accept optional `pageUpdatesStore`. `createApiServer` defaults to an in-memory implementation whose membership/page checks delegate to the workspace store's `listPages` (non-member -> `404 workspace_not_found`, page outside that workspace -> `404 page_not_found`). `runServer` mirrors `store` wiring: it uses `createPostgresPageUpdatesStore` on the RLS `DATABASE_URL` pool when `DATABASE_URL` is non-blank and no `store` is injected, otherwise the in-memory default backed by the selected `store`; injected `pageUpdatesStore` always wins. The updates store borrows the RLS pool and never closes it; `runServer` still owns and closes only its two pools.
- **Postgres queries and tenant isolation:** every database call runs inside `withWorkspaceTransaction` on the RLS pool (`DATABASE_URL`, role `notnote_app`), never on `adminPool` and never via `pool.query()`. Inside each transaction the store runs `SELECT 1 FROM memberships WHERE workspace_id = $1 AND user_id = $2` first (else `404 workspace_not_found` before any page or `doc_updates` SQL), then `SELECT id FROM pages WHERE workspace_id = $1 AND id = $2` (else `404 page_not_found` before any `doc_updates` SQL). Page-level `grants` are not checked (separate issue). Missing or malformed bearer tokens return `401` JSON before store or DB access, and non-UUID path parameters return `400` before store or DB access.
- **Append:** `POST /v1/workspaces/:workspaceId/pages/:pageId/updates` accepts `{ "update": "<base64>" }` where `update` is canonical standard base64 (round-trip exact, no URL-safe characters, whitespace, or non-zero pad bits) decoding to `1..1,048,576` bytes; otherwise `400 invalid_body` before store/DB. `runServer` auth and UUID checks run first. The updates JSON reader allows up to 4 MiB raw JSON so an exact 1 MiB binary update (base64 `1,398,104` chars, JSON body `1,398,117` bytes) succeeds with `201`; oversize or >1 MiB-decoded update bodies return `400 invalid_body` (not `413`), while workspace/page JSON endpoints keep their 1 MiB `413 payload_too_large` limit. SQL is exactly `INSERT INTO doc_updates (workspace_id, page_id, update) VALUES ($1, $2, $3) RETURNING seq, created_at` with a `Buffer` param and `seq` omitted so the `0002` `BEFORE INSERT` trigger assigns per-page `seq` under its advisory lock (single-row only). Returns `201 { "seq": "<decimal-string>", "createdAt": "<ISO>" }`. Unknown body keys (such as a forged `seq`) are ignored; duplicates insert new rows.
- **Replay:** `GET /v1/workspaces/:workspaceId/pages/:pageId/updates` takes optional `afterSeq` (default `'0'`, non-negative decimal integer string `<= 9223372036854775807`, normalized via `BigInt`) and `limit` (default `500`, integer `1..2000`); invalid values (including empty `?afterSeq=` or `?limit=`) return `400 invalid_query` before store/DB. It runs `SELECT seq, update, created_at FROM doc_updates WHERE workspace_id = $1 AND page_id = $2 AND seq > $3::bigint ORDER BY seq ASC LIMIT $4` and returns `200 { "updates": [{ "seq", "update", "createdAt" }], "nextAfterSeq" }` where `seq` and `nextAfterSeq` are decimal strings, `update` is base64, `createdAt` is ISO, and `nextAfterSeq` is the last returned `seq` or the requested canonical `afterSeq` when empty (`strict seq > afterSeq`, so paging by feeding `nextAfterSeq` back as `afterSeq` never overlaps).
- **Integration script:** `pnpm --filter @notnote/api test:integration:updates` runs `test-integration/page-updates.integration.ts` against local Postgres migrated with `0001` and `0002` (requires `DATABASE_URL` for `notnote_app` and `DATABASE_ADMIN_URL` for the admin/migration role). It is non-default and never runs in `pnpm test`.

## CORS

When `API_CORS_ORIGIN` is configured, every response carries `vary: Origin`, and requests whose `Origin` header equals that exact origin also receive `access-control-allow-origin` (including non-204 error responses). Health preflights behave as before (`GET, HEAD`). For the three protected route shapes:

- A matching `OPTIONS` request (`Origin` equals `API_CORS_ORIGIN` and `Access-Control-Request-Method` is one of the route's allowed methods, case-sensitive) returns `204` without auth or store calls, with `access-control-allow-methods` set to the route's `Allow` value (`GET, POST` or `PATCH, DELETE`), `access-control-allow-headers: authorization, content-type`, and `content-length: 0`.
- A non-matching `OPTIONS` returns `405` with the route's `Allow` header, `cache-control: no-store`, and an empty body, with no `access-control-allow-methods`.
- Non-OPTIONS requests never emit `access-control-allow-methods`. Without matching preflight headers (or without `API_CORS_ORIGIN`), `OPTIONS` on protected routes requires no token and returns `405` with `Allow`.

## Postgres runtime architecture and tenant isolation (two-pool model)

The API uses two `pg.Pool` instances and **only** the schema v0 tables from `packages/db-engine` (#10). It never creates tables, schemas, triggers, or directory/routing tables, never modifies `packages/db-engine` migrations, and never emits `BYPASSRLS`, `SET ROLE`, or `row_security` overrides. Use session-mode pooling for external poolers.

### 1. RLS pool (`DATABASE_URL`, role `notnote_app`)

- Used for **all** `workspaces` / `pages` / `memberships` data access. Role `notnote_app` is `NOSUPERUSER NOBYPASSRLS` and non-table-owner.
- Every query runs on a single dedicated checked-out client through `withWorkspaceTransaction(pool, workspaceId, callback)` from `@notnote/db-engine`: `BEGIN`, parameterized `SELECT set_config('app.workspace_id', $1, true)` (the transaction-local equivalent of `SET LOCAL app.workspace_id`, per ADR-018), callback, then `COMMIT` (or `ROLLBACK` on error) and `client.release()` in `finally`. `pool.query()` is never used on the RLS pool.
- Schema v0 RLS policies isolate rows by the `app.workspace_id` GUC only — they do **not** verify caller membership. Therefore `SELECT 1 FROM memberships WHERE workspace_id = $1 AND user_id = $2` is the first table query in every transaction touching an existing workspace, before any workspace lock or page/workspace read or write. Non-members get `404` (`workspace_not_found` or `page_not_found`) with zero page rows returned or mutated. `createWorkspace` is the sole exception in shape: it runs on the RLS pool with `app.workspace_id` set to the freshly generated `crypto.randomUUID()` workspace id and runs `INSERT INTO workspaces (id, name, slug) VALUES ($1, $2, $3)` followed by `INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)` in that one transaction, satisfying the schema v0 `WITH CHECK` policies without RLS bypass.
- `set_config(..., true)` is transaction-local: after `COMMIT` or `ROLLBACK` on a reused backend, `app.workspace_id` resets (policies use `NULLIF(current_setting('app.workspace_id', true), '')`, so empty values match zero rows).

### 2. Admin/bootstrap pool (`DATABASE_ADMIN_URL`, default `postgresql://notnote:notnote@127.0.0.1:5432/notnote`)

Used **only** for the following three parameterized queries and nothing else on `pages`/`memberships`/`users` (never page content reads or writes):

1. User bootstrap (after token validation, before the FK-dependent membership insert, in `POST /v1/workspaces`):
   `INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING` with `[userId, 'stub:' + userId, userId]` for the authenticated stub user only.
2. Workspace discovery (`GET /v1/workspaces` only):
   `SELECT w.id, w.name, w.slug FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = $1` with `[userId]` — strictly filtered by the caller's `user_id`. For each discovered workspace the store then runs an RLS-pool transaction under that workspace's GUC with the live `memberships` check and reads `created_at` from `workspaces` so responses keep the exact 4-field `WorkspaceDto` (`id`, `name`, `slug`, `createdAt`).
3. Page-to-workspace routing lookup (`PATCH /v1/pages/:pageId` and `DELETE /v1/pages/:pageId` only):
   `SELECT workspace_id FROM pages WHERE id = $1` with `[pageId]` — used only to find candidate workspace ids. Every candidate is then verified on the **RLS pool** inside `withWorkspaceTransaction` (`set_config('app.workspace_id', ...)` + `SELECT 1 FROM memberships ...`) **before any page read or write**. Non-members receive `404 page_not_found` without revealing whether the page exists in another workspace; a nonexistent page id returns zero candidate ids from the admin pool and touches zero RLS workspace transactions.

Because discovery uses live Postgres rows via these narrow queries, cold restarts and multiple API instances list all of a member's workspaces and route `PATCH`/`DELETE` by `pageId` immediately, including workspaces and pages seeded out-of-band.

### Pool ownership and bounded shutdown

An injected `store` is never closed by the server and creates no pools. Without an injected `store`, when `DATABASE_URL` is non-empty `runServer` creates and owns both the RLS pool and the admin pool, each configured with `connectionTimeoutMillis: 5000` (5 seconds) so a blackholed initial TCP/startup connection is bounded rather than pending forever. After HTTP shutdown on `SIGINT`/`SIGTERM`, both owned pools are closed with `pool.end()` in parallel, each bounded by `stopLimitMs` (default 5000 ms). If `pool.end()` does not settle in time (for example an in-progress connection stuck against an unresponsive Postgres server or a checked-out client blocked on a hung query), `runServer` writes `PostgreSQL pool close timed out` to stderr, destroys all connecting and active pool client sockets (with client and stream error listeners attached so transport teardown never raises an uncaught error), awaits both `pool.end()` settlement and socket `'close'` events within a bounded grace window (25–250 ms, scaled to `stopLimitMs`), and only then resolves with exit code `1` so no connecting socket is left open or referenced when `runServer` returns. Late `pool.end()` settlements after a timeout still resolve `'timed_out'` (exit code `1`), never `'closed'`. A `pool.end()` rejection before the timeout writes `Failed to close PostgreSQL pool` and resolves `1`. `RunServerOptions.createPool` is an optional dependency-injection seam for tests of owned-pool behavior and receives `{ connectionString, connectionTimeoutMillis }`. Idle backend errors log only the fixed line `PostgreSQL pool error` to stderr (never the connection string or raw error).

## Request body handling

- JSON bodies are parsed regardless of the `Content-Type` header (Node `fetch` with a plain string body defaults to `text/plain;charset=UTF-8`). The parsed JSON must be a non-null, non-array object, otherwise the API responds `400 invalid_json`.
- Maximum body size is 1 MiB (`1_048_576` bytes) on `/v1/workspaces` and workspace `pages` endpoints, checked on `Content-Length` and streamed bytes. Oversize bodies there return `413 payload_too_large` with `connection: close` after draining the stream. The page updates POST endpoint instead uses a 4 MiB raw JSON cap (returning `400 invalid_body` on oversize bodies after draining) so 1 MiB binary updates fit in base64 and oversized update payloads return `400` rather than `413`.

## Commands and tests

- Unit checks (no Docker or database needed): from repo root `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`. Default `apps/api` tests use an injected in-memory store or a stateful fake `Pool` and never connect to Postgres.
- Build and run: `pnpm build` then `node apps/api/dist/main.js` (set `DATABASE_URL` for Postgres mode; optionally set `DATABASE_ADMIN_URL` to override the default local bootstrap URL above). `DATABASE_URL` (`notnote_app`) runs all RLS tenant queries and `DATABASE_ADMIN_URL` runs only the three bootstrap/discovery queries above; neither role path ever runs DDL.
- Non-default integration tests: `pnpm --filter @notnote/api test:integration`. They require `DATABASE_URL` (runtime role URL, `notnote_app`) and `DATABASE_ADMIN_URL` (migration/superuser URL) in the environment, pointing to a local Postgres whose cluster has the `notnote_app` role. See `infra/docker/README.md` for the documented public local-development placeholder connection URLs (do not commit or create `.env` files). The suite creates an isolated temporary database `notnote_api_it_<hex>`, applies `packages/db-engine` migrations via `applyMigrations` (without any API DDL or extra tables), runs real HTTP and RLS checks on the two-pool model (including automatic user bootstrap for unseeded stub tokens, strict caller-only workspace discovery, cold-restart and second-instance `PATCH`/`DELETE` on seeded pages via admin lookup plus RLS membership verification, cross-tenant 404 denial with unchanged victim rows, absence of non-#10 tables, `runServer` with `DATABASE_URL` and `DATABASE_ADMIN_URL`, and bounded `runServer` SIGTERM shutdown with an outstanding query blocked on a held row lock), always emits `SIGTERM` to and awaits every `runServer` instance during cleanup, and attempts `DROP DATABASE ... WITH (FORCE)` even if backend-drain polling fails. It does not require Valkey or S3.
- Page update log integration tests (non-default): `pnpm --filter @notnote/api test:integration:updates`. Uses the same `DATABASE_URL` and `DATABASE_ADMIN_URL` environment variables on a cluster with the `notnote_app` role. Creates an isolated temporary database `notnote_api_upd_it_<hex>`, applies `0001` and `0002` via `applyMigrations`, and verifies real trigger sequence allocation across sequential and concurrent requests, exact binary/1 MiB round-trip, membership/cross-workspace 404 denial under `notnote_app` (`NOSUPERUSER NOBYPASSRLS`), zero writes on 400 rejections, and `runServer` `DATABASE_URL` persistence directly in `doc_updates`, then stops servers, drops the temporary database, and exits.
