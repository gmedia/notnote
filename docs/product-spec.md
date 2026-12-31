# NotNote Product Specification

- **Status:** Normative product reference for humans, coding agents (`sleepy`), and reviewers.
- **Authority:** Defines mission, users, scope, non-goals, and product invariants. Architecture decisions live in `docs/adr/` and `AGENTS.md`. Individual GitHub issue acceptance criteria (AC) define one PR's scope.

## 1. Mission and positioning

NotNote is a **Notion-like collaborative workspace** — pages with rich blocks, relational databases with views and typed properties, real-time collaboration, and granular page permissions — that organizations can own and afford.

High-fidelity migration from Notion (notion.so) is the **entry bridge**, not the whole product: teams leave Notion only if databases, relations, and formatting survive migration; the product they use every day is a Notion-like workspace.

The economic driver is **affordability for Indonesian organizations**: companies (especially SMEs/startups), schools, campuses, and non-profits that cannot keep paying Notion's per-seat USD subscriptions, worsened by a rising USD exchange rate. NotNote answers this by being:

- **Self-hostable:** runs on an organization's own server via Docker Compose (and Helm `infra/helm` later) with **no per-seat USD licensing meter**, keeping data under the organization's control.
- **Open source (AGPL-3.0):** licensed under `AGPL-3.0-only` so organizations can use, self-host, inspect, and modify it without per-seat licensing fees (§1.1).
- **Notion-familiar, not Notion-locked:** pages, subpages, blocks, databases, properties, relations, and views follow familiar Notion mental models, and steady-state runtime never requires a Notion account.

### 1.1 Open-source license (`AGPL-3.0`)

NotNote is open source under the **GNU Affero General Public License v3.0** (`AGPL-3.0-only` in `package.json` and `LICENSE`). Organizations may use NotNote internally and self-host it for their business without per-seat license fees.

- **Network copyleft (AGPL §13):** if a modified version of NotNote is offered to users interacting with it remotely over a network, those users must be offered the corresponding source code under `AGPL-3.0-only`. This keeps self-hosting free for organizations while preventing closed-source SaaS re-hosting of NotNote forks.
- **Third-party dependencies:** npm dependencies carry their own permissive licenses from the approved allowlist (§7 item 7) compatible with AGPL-3.0.
- **License file governance:** `LICENSE` holds the verbatim canonical license text and must not be edited for wording tweaks. Agents and reviewers must not modify `LICENSE` unless an issue AC explicitly instructs it.

### 1.2 Self-host and runtime independence

- Core workspace features (pages, editor, databases, permissions, collaboration, attachments, search when built) **must run end-to-end without `api.notion.com` or any paid external SaaS**. Local stack services in `infra/docker/compose.yml` are `postgres` (PostgreSQL), `valkey` (Valkey/Redis protocol), and `storage` (SeaweedFS S3-compatible storage).
- Notion API credentials and rate limits (~3 requests/second per integration, ADR-007) apply **only** during an explicitly started import/sync and never throttle or break normal editing.
- UI copy defaults to clean, localization-ready English; a Bahasa Indonesia locale is a later-phase target (§6), not an existing claim.

## 2. Precedence and anti-treadmill scope rule

When documents disagree, apply in order (highest first):

1. **Global safety invariants (§7)** — tenant isolation, secret hygiene, data integrity, no falsified work. Issue AC can never override these. If an AC seems to demand violating one, do not silently weaken AC: document in `NOTES.md` and stop safely; reviewers block under security/integrity.
2. **Explicit issue AC** in the GitHub issue being built (including explicit owner amendments written into the issue body).
3. **This `docs/product-spec.md`** (scope, personas, non-goals, fidelity targets, invariants) plus `README.md` non-goals and `tests/e2e/README.md` critical flows.
4. **Relevant accepted ADRs** in `docs/adr/` for architecture decisions.
5. **Code constants/types** in `@notnote/shared`, `db-engine`, `permissions`, `notion-import`, and `editor` for exact enum/type names and numeric defaults.

**Anti-treadmill scope rule (binding):** this file describes the whole product roadmap, **not** the scope of every PR. A reviewer may block a PR **only** for (a) an unmet issue AC, (b) a concrete security/cross-workspace leak/data-loss/corruption bug with a clear scenario, or (c) a violation of a §7 invariant, §5 non-goal, or cited ADR decision directly contradicted by what **this PR changes**. Missing features assigned to other issues or later phases — including anything in this spec not claimed by current issue AC — are **never blockers** (`Non-blocking` only at most). Never demand that one PR "finish Phase 1".

## 3. Users, workspace model, and access semantics

### 3.1 Domain facts (must match schema and code)

- Workspace (`workspaces`: `id`, `name`, `slug`) is the tenant boundary (`workspace_id` RLS via `app.workspace_id`).
- **Membership** is a row in `memberships` (`workspace_id`, `user_id`, `created_at`). Schema has **no `role` column on `memberships`** — do not invent `admin`/`owner` membership roles unless an issue explicitly adds them by migration.
- **Access levels:** `ACCESS_LEVELS = ['none', 'read', 'comment', 'edit', 'manage']`, ranks `none=0, read=1, comment=2, edit=3, manage=4`; compare with `atLeast`/`rank`, never string order. `'none'` is a real denial, distinct from "no grant row".
- **Grants** (`grants`) assign `level` to `page_id` or `database_id` (mutually exclusive XOR; non-page targets follow schema checks) and subject `user_id` or `group_id` (XOR; group management UI is later-phase).
- **Personas:** _workspace member_ (has `memberships` row; baseline per membership + `grants`); _guest / external collaborator_ (user with explicit page `grants` on specific pages rather than full workspace membership — guest-only browsing endpoints beyond member routes are future work); _unauthenticated visitor_ (`401` on protected API, redirected to login on web; public publishing is Non-goal).

### 3.2 Permission and revocation rules

- Per-resource decision: `resolveChainAccess` (`@notnote/permissions`, ADR-0016) takes `levels` ordered nearest-first along target-page → ancestors chain; first defined explicit level wins, else `workspaceDefault`. Workspace member page routes currently pass `workspaceDefault = 'manage'`, so members with no restrictive grant keep existing CRUD.
- **List/tree hiding rule (shipped baseline):** in addition to per-page decisions, page lists hide subtrees rooted at a page whose effective level for the caller is `'none'`. Treat both rules as a pair; do not invent a third rule per round.
- **Revocation bound (ADR-0016 baseline, adopted normatively by this spec):** revocation takes effect across web, API, and collaboration sessions **within 10 seconds** of revoking `COMMIT`, even when broadcast invalidation is lost. Decision entry TTL `2,000 ms` default, hard ceiling `3,000 ms`; `acl_version` hint cache TTL ≤`1,000 ms`; invalidation published only **after `COMMIT`** (never on rollback); collaboration live-connection revalidation `2,000 ms` default (allowed `1,500–3,000 ms`, ceiling `3,000 ms`).

## 4. Product pillars and behavior

### 4.1 Workspaces, login, and switching (flow 1)

- Target auth is OIDC; current merged implementation uses the documented local **bearer stub** (`Bearer stub:<subject>`, `resolveStubUserId`, `apps/api/src/auth.ts`). Do not block stub-auth slices for being stubs when AC specifies them; real OIDC provider login is its own slice.
- Users list, create (unique slug; creator membership inserted atomically), and switch workspaces, seeing that workspace's pages. Switching workspace or user clears prior workspace view data so workspace A content never displays as workspace B's.
- Return `401` on missing/malformed auth before DB access, `400` on invalid UUID/input, `409` on slug conflict. UI shows explicit empty states (`workspaces-empty`, `pages-empty`) and error alerts.

### 4.2 Pages and hierarchy (flow 2)

- `PageKind = 'page' | 'database_row'`. Parent FK `pages_parent_fk (workspace_id, parent_id)` is **`ON DELETE RESTRICT`** in migration `0001`; cross-workspace parents are forbidden (composite FK + explicit checks).
- Operations: create (root or `parentId`), rename, move, delete, persisted across reload. Moves reject cycles (self or descendant) and cross-workspace reparenting with deterministic 4xx and zero partial mutation.
- Never assume schema cascades delete child pages (parent FK is `RESTRICT`): non-leaf page deletion must follow the issue's explicit store/API contract (refuse conflict or explicit subtree handling), not ad-hoc orphaning. Leaf block cleanup follows schema FK cascades.
- **Trash:** a page with everything below it can be moved to the trash and restored; both need `manage`, and moving it also needs `edit` on the database of every row that it hides. A page in the trash is hidden everywhere at once (lists, search, breadcrumbs, favorites, content, grants, database rows, collaboration within the §3.2 bound) and looks like a missing page. A restore brings back exactly what that deletion hid, and goes to the root when the parent is in the trash too; the page then has the access of a root page, and the trash list says so beforehand. Only an explicit request by a member with `manage` on every affected page and `edit` on the database of every affected row deletes a page in the trash for good; nothing empties the trash by itself. The page of a database row cannot be put in the trash on its own yet.

### 4.3 Editor, blocks, and content persistence (flows 3 and 4)

- Framework: **TipTap 3 on ProseMirror**, **MIT extensions only** (ADR-001 — no `@tiptap/pro` or paid extensions). Rich text supports `RichTextAnnotations` (`bold`, `italic`, `strikethrough`, `underline`, `code`, `color`) and `RichTextSpan.link`.
- Block vocabulary is `BlockType`/`BLOCK_TYPES` (`@notnote/shared`) with `BLOCK_CAPABILITIES` (`@notnote/editor`):
  - Text: `paragraph`, `heading1`–`heading4`, `bulleted_list_item`, `numbered_list_item`, `task`, `toggle`, `quote`, `callout`, `code`.
  - Containers: `table`/`table_row`, `columns`/`column`, `tabs`/`tab`, `synced_block`, `template`.
  - Leaf/media: `image`, `video`, `audio`, `file`, `pdf`, `bookmark`, `embed`, `link_preview`, `equation`, `divider`, `table_of_contents`, `breadcrumb`.
  - References & fallback: `child_page`, `child_database`, `link_to_page`, `meeting_notes`, and **`unsupported`** — intentional lossless fallback for source blocks that cannot be represented natively yet, never silently dropped on import/load.
- Editor UX (slash menu, drag reorder, bubble toolbar) ships in vertical slices naming their supported block types/actions. Never render a button/control that fakes an action.
- **Content truth (ADR-003):** Yjs document state (`doc_updates` append-only log + `page_snapshots` pointer) is source of truth for page body; `blocks` is a projection that never overwrites newer Yjs state. `notnote_app` inserts into `doc_updates` omit `seq` and insert one row per statement (trigger rules).
- **Single-user save/reload (shipped baseline):** `apps/web` mounts TipTap `StarterKit.configure({ undoRedo: false })` + `Collaboration` on fragment `'content'`, loads by replaying `GET .../pages/:pageId/updates` sorted by `BigInt(seq)`, and on **`Save content`** saves the changes that the server is not known to have via `POST` (all deletions included; an update above 1 MiB is split). Idempotent replay restores exact content across reloads and multiple saves.
- **Real-time collaboration (flow 4 target):** two users editing via `apps/collab` converge to identical state without manual reload and survive reconnect/reload. Belongs only to issues whose AC claims real-time sync; single-user save/reload PRs are not blocked for lacking WebSockets.
- Full offline-first editing is a Non-goal (§5); transient network/save failures must not corrupt local editor state (mark dirty/error, allow retry).

#### Images and files

- An uploaded file belongs to exactly **one page** and has the access of that page: `read` to see it, `edit` to upload or delete it. On a page that is in the trash or closed to the caller it looks like a missing file. The §3.2 revocation bound applies: a file disappears from the screen with its page.
- All bytes go through the API with the authentication of the user. No address of the storage and no token in an address ever reaches a client.
- The server measures type, size and hash itself. Only PNG, JPEG, GIF, WebP and AVIF are shown; everything else is a download.
- **Copying a block to another page** never opens the original to the readers of the target. The person who pastes gets a new, independent copy if they can read the original, and otherwise a block that says why there is no file. NotNote asks first, unless the block was just copied in the same tab from the page that has the file, because every reader of the target can open the copy. The question shows the real name of the file. A double click or a held key does not answer it.
- During an upload the text can be edited, other people see a placeholder, and the upload goes on when its user opens another page. Closing the tab asks first. A failed upload stays visible until the user repeats or removes it.
- Deleting a page for good deletes its files. Export to Markdown and HTML names uploaded files but does not contain them.
- File storage is optional. Without it, images can only be inserted by address.

### 4.4 Databases, properties, rows, and views (flow 6)

- `PROPERTY_TYPES` (21 in `packages/db-engine/src/index.ts`): `title`, `text`, `number`, `select`, `multi_select`, `status`, `date`, `checkbox`, `url`, `email`, `phone`, `people`, `files`, `relation`, `rollup`, `formula`, `created_time`, `created_by`, `last_edited_time`, `last_edited_by`, `unique_id`.
- `COMPUTED_PROPERTY_TYPES` (7 read-only): `rollup`, `formula`, `created_time`, `created_by`, `last_edited_time`, `last_edited_by`, `unique_id` — never directly writable (`400` on row write attempts). Unimplemented formula/rollup values surface an explicit uncomputed/unsupported state, **never fabricated numbers**.
- `FILTER_OPERATORS` (15 domain operators): `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `not_contains`, `starts_with`, `ends_with`, `is_empty`, `is_not_empty`, `before`, `after`, `within`.
- **Typed subset rule:** each slice states its supported property type × filter operator matrix in AC (shipped API slice `database-rows` supports `title`/`text`/`number`/`checkbox` with `eq`/`contains`/`gt`/`lt` plus text sort) and **rejects unsupported types, operators, or sort keys with `400`**.
- **No silent filter/sort ignoring:** unsupported/malformed filter or sort parameters return an error (or UI validation blocks them), never an unfiltered list pretending to be filtered. SQL uses bound values and allowlisted operator/direction literals (no SQL string interpolation; numeric filters compare numerically, not lexicographically).
- **Storage truth:** rows in Postgres `rows` (linked to companion `pages` `kind='database_row'`, `data_sources`, ordered `properties.position`) under `workspace_id` RLS via `withWorkspaceTransaction`. `compileView` is currently a Phase 2 placeholder that throws — do not call it until implemented.
- **Views:** table view first (columns by `position`, add row, edit cells, filter, sort, reload — flow 6). List and board (Kanban) views are later-phase (§6); timeline/calendar/gallery are Non-goals until Phase 5 (§5).

### 4.5 Sharing, guests, and sessions (flow 7)

- Page sharing uses `grants` (`PUT .../pages/:pageId/grants/:userId` shipped for member callers; database and group management UI follow in dedicated slices).
- **Guest cannot access an ungranted subtree (flow 7):** users without permission (non-members or restricted by `none`) get neither page data nor `doc_updates` content, never discover ungranted/`none`-subtree titles in lists/trees/search, and receive non-disclosing `403`/`404` (never revealing whether an ID exists in another workspace). Revocation honors the §3.2 10-second bound.

### 4.6 Notion import and fidelity report (flow 5 and migration bridge)

Follow ADR-007 (`docs/adr/0007-hybrid-notion-import.md`):

| Source              | Responsibility                                                        |
| ------------------- | --------------------------------------------------------------------- |
| Official Notion API | Block structure, database schema, rows, relations, views, timestamps  |
| Notion HTML export  | Formatting fallback, attachments, comments, unsupported block content |
| CSV export          | Fallback only — **never** primary source for relational data          |

- **Pipeline:** `inventory → extract → normalize (IR) → map IDs → load (3 pass) → verify → report`. Pass 1 creates containers (pages, databases, data sources, properties, views, rows); Pass 2 writes content (blocks, rich text, files, comments, mentions); Pass 3 resolves references (relations, rollups, formulas, synced block references, view filters).
- **Resumability & replay:** loader is **idempotent and checkpointed per object** so 3 req/s rate-limited runs resume without duplicates. Raw payloads are stored **content-addressed** so replay/verify does not re-call Notion. **Delta sync** uses manifest diff plus content and schema hashes (`last_edited_time` alone misses deletions, reordering, schema changes).
- **Files:** file URLs expire in ~1 hour — download during extraction and store with checksums.
- **Block mapping:** `NOTION_BLOCK_MAP` maps 37 `NotionBlockType` values to `BlockType`; `isNativeMapping(type)` = `NOTION_BLOCK_MAP[type] !== 'unsupported'`. `CRITICAL_NOTION_BLOCKS` = `paragraph`, `heading_1`, `heading_2`, `heading_3`, `bulleted_list_item`, `numbered_list_item`, `table`, `image`, `code` — native loss of these critical blocks is acceptable **only if reported** (counted in placeholders and listed in unsupported details).
- **Fidelity targets (`DEFAULT_FIDELITY_TARGETS`, normative defaults):**

| Metric                | Target          | Formula (matches shipped `apps/importer/src/fidelity.ts` / `@notnote/notion-import` rules)                                                                                                                          |
| --------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pageCoverage`        | `1.0` (100%)    | `pagesTotal === 0 ? 1 : pagesImported / pagesTotal` (HTML CLI check uses `sitemap.total === 0 ? 1 : sitemap.exported / sitemap.total`)                                                                              |
| `nativeBlockCoverage` | `0.95` (95%)    | `blocksTotal === 0 ? 0 : blocksNative / blocksTotal` — **zero-block result is `0` in shipped code so an empty import fails this target, never passes vacuously**; `blocksNative + blocksPlaceholder == blocksTotal` |
| `placeholderRate`     | ≤ `0.05` (5%)   | `placeholderRate(blocksTotal, blocksPlaceholder)` = `blocksTotal === 0 ? 0 : blocksPlaceholder / blocksTotal`; placeholders **never** counted in `blocksNative`                                                     |
| `linkResolution`      | `0.98` (98%)    | `linksTotal === 0 ? 1 : linksResolved / linksTotal` (HTML CLI uses `local` link count with `local === 0 ? 1 : resolved / local`)                                                                                    |
| `relationIntegrity`   | `0.98` (98%)    | `relationsTotal === 0 ? 1 : relationsValid / relationsTotal` (`relations.total === 0 ? 1 : relations.resolved / relations.total` in code)                                                                           |
| `fileRetrieval`       | `0.995` (99.5%) | `expected files === 0 ? 1 : retrieved / expected` (`files.total === 0 ? 1 : files.retrieved / files.total` in code), stored with verified checksums                                                                 |

- **Report shape & UI:** implements `ImportFidelityReport` (`pagesTotal`, `pagesImported`, `blocksTotal`, `blocksNative`, `blocksPlaceholder`, `linksTotal`, `linksResolved`, `relationsTotal`, `relationsValid`, `unsupported: readonly string[]`, `generatedAt`). Flow 5 opens this report in the UI (not server logs only), showing metrics, `unsupported` list, and `generatedAt`. Unsupported items go in `unsupported`, never into `blocksNative`.
- **Unmigratable disclosure (ADR-007):** Notion API does not expose **page history, permissions, backlinks, or notifications** (and resolved comment behavior may differ). Disclose these limits **up front before cutover** in product/import UX.
- **Fixtures safety:** automated tests use **synthetic fixtures only** (`tests/fixtures`). Never commit real Notion exports, customer data, or tokens. Live workspace spikes run under operator control outside the coding sandbox with tokens never entering agent prompts or files.

### 4.7 Comments, mentions, and inbox

- **Threads:** a thread belongs to a page. It is about the whole page or about a piece of text, which it names by the ID of a mark in the text and by a quote of at most 500 characters. The Yjs document stays the only source of the content (§4.3): the server never reads it for comments, and a thread stays when its text is deleted.
- **Comments:** a comment is a list of plain text and mentions of members, never HTML. Reading needs `read` on the page and writing needs `comment` or higher (§3.2). Only the author edits a comment; the author or a member with `manage` deletes it. A deleted first comment with replies leaves an empty place without text and author.
- **Resolving:** everybody who may comment can resolve and reopen a thread. A resolved thread takes no replies.
- **Inbox:** a member is notified about a mention and about a reply in a thread in which they wrote, never about own actions, and once per comment. Somebody who cannot read the page cannot be mentioned there, and the answer does not say why.
- **Access decides at the time of reading:** entries about a page that is denied or in the trash are neither shown nor counted, and come back with the access. No title, text, or name reaches a person through the inbox after their access has ended.
- **Personal data:** only the display name is shown. It stays on the comments of a person who has left the workspace.

## 5. Non-goals (binding until Phase 5 unless owner changes `README.md`)

- **Mobile apps** (native iOS/Android).
- **Offline editing** (offline-first multi-day editing/sync; transient resilience in §4.3 is allowed).
- **AI writing / AI agents in the product** for end users (coding agents building this repository are development tooling, not a violation).
- **Timeline, calendar, and gallery views** (table, list, and board views are allowed).
- **Automations** (user-configured trigger/action workflow builder).
- **Public page publishing** (anonymous public publishing of pages).

Engineering non-goals: CSV as primary relational importer, silently dropping unsupported imported content without reporting, committing real customer exports/secrets, requiring paid external cloud services for core self-host runtime.

## 6. Phased roadmap and exit criteria

- **Phase 0 — Foundation (complete on `main`):** RLS schema/migrations, core ADRs, permission chain + ACL cache, Notion API read client, workspace/page REST API with stub auth, `doc_updates`/`page_snapshots`, React+Vite web shell with page tree CRUD, Playwright smoke e2e.
- **Phase 1 — Notion-like MVP core (fixed exit gate = all 7 critical flows in `tests/e2e/README.md`):** complete as a milestone only when all 7 pass in automated Playwright e2e against real Postgres, real API, and real web build:
  1. OIDC stub login and switch workspace (member sees only own workspaces/pages; no cross-workspace residue).
  2. Create, rename, move, and delete a page (persists across reload; cycles/cross-workspace rejected; delete honors §4.2 `RESTRICT` contract).
  3. Edit content, reload, and verify persistence (rich text via TipTap StarterKit saved to `doc_updates`, restored after reload — shipped baseline).
  4. Two users edit the same page and converge (via `apps/collab` Yjs transport, not manual reload; survives reload from persisted updates).
  5. Import a synthetic Notion page and open the fidelity report (hybrid mapper/loader on synthetic fixtures, `ImportFidelityReport` shown in UI with `unsupported` and unmigratable-data notice).
  6. Create a database, add rows, filter, sort, and reload (server slice exists for 4 types; table UI + full flow completes flow 6 with no silent filter ignoring).
  7. Verify a guest cannot access an ungranted subtree (end-to-end API and web tree isolation, no leaked titles, revocation bound where claimed).

  **Per-issue rule:** judge each issue only on its AC slice; Phase 1 incompleteness elsewhere is never a blocker.

- **Phases 2–4 (roadmap defaults for planning future issues; owner-adjustable — do not pull into Phase 1 slices):**
  - **Phase 2 (breadth & polish):** editor slash menu, drag-handle reorder/duplicate, bubble toolbar; editable types `select`, `multi_select`, `status`, `date`, `url`, `email`, `phone` with matching filter matrix; list and board (Kanban) views; SQL/worker workspace search; comments & mentions UI; templates; real OIDC provider login config for deployments; initial Bahasa Indonesia UI locale.
  - **Phase 3 (relational power & admin):** `relation`, `rollup`, `formula` evaluation with honest computation semantics; people/files flows via local S3; page version history via Yjs snapshots; group grants UI (`grants.group_id`); workspace invitations/settings UX; audit log; complete Bahasa Indonesia localization on core screens.
  - **Phase 4 (production self-host readiness):** Helm chart hardening (`infra/helm`), backup and restore verification across Postgres, S3 assets, and `doc_updates`; rate limits/quotas; k6 load suites (`tests/load`); disaster-recovery runbooks; migration/upgrade compatibility checks. Core runtime still never requires external SaaS (§1.2).
  - **Phase 5+:** Non-goals reconsidered only by explicit owner change in `README.md` and this file.

## 7. Global non-negotiable invariants (apply to EVERY PR)

1. **Tenant isolation & server-side authz:** tenant queries run under `withWorkspaceTransaction`/`app.workspace_id` RLS on the `notnote_app` pool; authorization checked server-side. Cross-workspace reads/writes (including in-memory fakes or admin pools used beyond narrow lookup) block merge.
2. **Atomic integrity & no fabricated results:** multi-table invariants (workspace+membership, database+data_source+properties, row+companion page, membership-checked multi-step mutations) commit atomically in one transaction. Never swallow errors in new domain logic or report success on failed persistence. Never fabricate computed values, counts, or fidelity numbers.
3. **`doc_updates` append-only contract:** `notnote_app` inserts omit `seq` and are single-row; never weaken sequence or RLS triggers to pass tests.
4. **Migration discipline:** per `AGENTS.md`, **never edit a migration already applied in a shared environment** (add a new forward `NNNN_name.up.sql`/`.down.sql` pair; editing pre-production migrations requires explicit owner authorization in AC as for `0002`). Run via `applyMigrations`.
5. **Secrets & public hygiene:** never read, print, or commit tokens, `.env` secrets, keys, customer exports, or personal data; no host-specific internal addresses or private machine paths in committed files.
6. **No weakened checks:** no `as any`, `: any`, `<any>`, `@ts-ignore`, `@ts-expect-error`, `.skip`/`.only`/`.skipIf`/`.todo`, or script changes that disable CI gates. Keep strict TS flags (`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`).
7. **Dependencies & MIT editor extensions:** TipTap extensions MIT only; npm additions come from the registry with integrity hashes and approved licenses (`MIT`, `0BSD`, `ISC`, `BSD-2-Clause`, `BSD-3-Clause`, `Apache-2.0`, `MPL-2.0`) and lockfile changes obey publisher rules. Prefer ADR-named well-known packages.
8. **Honest UI & scope:** active buttons perform their stated action or show an error; unfinished features are marked unavailable or omitted, never faked. Stay inside `write_set` and respect §5 non-goals.

## 8. How `sleepy` and `reviewer` use this document

### For `sleepy` (builder)

1. Before designing, read `TASK.md`, `AGENTS.md`, this spec (embedded excerpts in `TASK.md` and `docs/product-spec.md` in your clone), `README.md` non-goals, and ADRs listed for your task. Verify signatures against actual code — code contracts in AC outrank stale prose maps.
2. Build only what issue AC asks within `write_set`, choosing Notion-familiar UX/names consistent with existing blocks/properties/personas and never violating §5 non-goals or §7 invariants.
3. Edit minimally on follow-up rounds (never rewrite working modules from scratch for one defect), keep code/tests consistent, and run required checks before `DONE.md`.
4. If AC and an ADR/spec rule conflict (outside §7 global safety invariants), follow literal AC narrowly, record the tension and interpretation in `NOTES.md` and `PR.md` risk section, and never secretly alter behavior outside AC.

### For `reviewer`

1. Judge using the issue AC, the provided product-spec/ADR material, `AGENTS.md` rules, PR text, and diff — never undocumented personal design preferences.
2. Apply your blocker categories: (a) unmet issue AC (quote AC); (b) concrete security/cross-workspace/credential/data-loss/corruption bug with scenario; (c) fake/stub-as-working, swallowed error, weakened check/hook, repo rule violation, or a **specific §5 non-goal, §7 invariant, or cited ADR decision in the provided material that this PR's own changes contradict**. When invoking (c) from product/architecture rules, **cite exact section (e.g. `product-spec §5`) or ADR number**.
3. Never block for capabilities belonging to other issues or later phases (§2). Alternatives, extra hardening, style, and nice-to-have UX go in `Non-blocking` only; `PR.md` wording and formatting are never blockers. At most 5 blockers; `PASS` iff zero blockers. Facts marked "shipped baseline" describe context, not a demand to rewrite them in an unrelated PR.
