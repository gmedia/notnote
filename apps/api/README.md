# @notnote/api

HTTP API for workspaces and pages, built on Node's `node:http` with Postgres persistence via `pg` and row-level security (RLS). Without a database it also runs against an in-memory store for local experiments and tests.

## Running and settings

- Build and start: `pnpm --filter @notnote/api... build` then `node apps/api/dist/main.js`.
- Settings (unchanged): `API_HOST` (default `127.0.0.1`), `API_PORT` (default `4000`, integer 0–65535), `API_CORS_ORIGIN` (optional exact http/https origin, no path/query/fragment/credentials).
- Database mode is selected when `DATABASE_URL` is set to a non-empty string and no `store` is injected into `runServer`. Without `DATABASE_URL` or an injected store the server uses an empty in-memory store and prints nothing extra on startup.
- `GET /v1/health` (and `HEAD /v1/health`) is public and returns `200` with `{"status":"ok","service":"notnote-api","version":"v1"}`, `content-type: application/json`, and `cache-control: no-store`. Non-GET/HEAD methods on `/v1/health` return `405` with `Allow: GET, HEAD`. `SIGINT`/`SIGTERM` close the HTTP server gracefully and then close any pool owned by `runServer` (exit code `0`; if closing the pool fails a fixed message is written to stderr and exit code is `1`).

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
- RLS policies in schema v0 isolate rows by `app.workspace_id` GUC only — they do **not** verify caller membership. Therefore the first domain SQL statement in every transaction touching an existing workspace is `SELECT 1 FROM memberships WHERE workspace_id = $1 AND user_id = $2`. Only after that check succeeds does the store lock the workspace row or read/write `pages`/`page_ancestors`/`workspaces`. `createWorkspace` is the sole exception because it creates a brand-new workspace under its own new UUID GUC and immediately inserts the creator's membership in the same transaction.
- `set_config(..., true)` is transaction-local: after `COMMIT` or `ROLLBACK` on a reused backend, `app.workspace_id` resets (the policies use `NULLIF(current_setting('app.workspace_id', true), '')`, so empty values match zero rows).
- Pool ownership: an injected `store` is never closed by the server. A pool created by `runServer` from `DATABASE_URL` is closed with `pool.end()` after HTTP shutdown on `SIGINT`/`SIGTERM`. Idle backend errors log only the fixed line `PostgreSQL pool error` to stderr (never the connection string or raw error).

## Workspace discovery and `API_WORKSPACE_IDS`

Schema v0 forces per-workspace RLS with no cross-workspace bypass and no cross-workspace SQL function. A session with one GUC set cannot enumerate all of a user's memberships across every workspace. To list workspaces and locate pages for unscoped `PATCH /v1/pages/:pageId` and `DELETE /v1/pages/:pageId` without bypassing RLS, `PostgresWorkspacePageStore` keeps a **non-authoritative** in-memory routing directory of candidate workspace UUIDs and `pageId -> workspaceId` hints. Every candidate probe still opens its own `withWorkspaceTransaction` and verifies `memberships` in SQL before touching workspace or page data; hints never authorize access.

Candidate workspace IDs come from:

1. The optional `API_WORKSPACE_IDS` environment variable: a comma-separated list of UUIDs (trimmed, lowercased, deduplicated). If any entry is invalid, `runServer` writes `API_WORKSPACE_IDS must be a comma-separated list of UUIDs` to stderr and exits with code `1` before listening and before installing signal handlers. Store option `workspaceIds` works the same way when constructing `createPostgresWorkspacePageStore` directly.
2. Workspaces successfully created via `POST /v1/workspaces` (added after commit).
3. Workspaces passed to a membership-verified `GET` or `POST` page call that succeeded.

**Cold-restart limitation:** workspaces created via `POST /v1/workspaces` are remembered for the life of the process. Pre-existing workspaces seeded outside the API are not listed by `GET /v1/workspaces` after a fresh API process starts until either their UUIDs are supplied in `API_WORKSPACE_IDS` or a member calls a workspace-scoped page route (for example `GET /v1/workspaces/<id>/pages`) for them. Downstream clients that manage workspace lists across restarts should pass known workspace IDs in `API_WORKSPACE_IDS` or create workspaces through the API.

## Request body handling

- JSON bodies are parsed regardless of the `Content-Type` header (Node `fetch` with a plain string body defaults to `text/plain;charset=UTF-8`). The parsed JSON must be a non-null, non-array object, otherwise the API responds `400 invalid_json`.
- Maximum body size is 1 MiB (`1_048_576` bytes), checked on `Content-Length` and streamed bytes. Oversize bodies return `413 payload_too_large` with `connection: close` after draining the stream.

## Commands and tests

- Unit checks (no Docker or database needed): from repo root `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`. Default `apps/api` tests use an injected in-memory store or a stateful fake `Pool` and never connect to Postgres.
- Build and run: `pnpm build` then `node apps/api/dist/main.js` (set `DATABASE_URL` for Postgres mode).
- Non-default integration tests: `pnpm --filter @notnote/api test:integration`. They require `DATABASE_URL` (runtime role URL, `notnote_app`) and `DATABASE_ADMIN_URL` (migration/superuser URL) in the environment, pointing to a local Postgres whose cluster has the `notnote_app` role. See `infra/docker/README.md` for the documented public local-development placeholder connection URLs (do not commit or create `.env` files). The suite creates an isolated temporary database `notnote_api_it_<hex>`, applies `packages/db-engine` migrations via `applyMigrations`, runs real HTTP and RLS checks, and drops the temporary database afterwards. It does not require Valkey or S3.
