# Agent Operating Rules

This repository is worked on by multiple automated agents in parallel. These rules exist so that agents do not overwrite each other. Follow them literally.

## Product specification

Read [`docs/product-spec.md`](docs/product-spec.md) before designing or reviewing a product feature, along with `README.md` non-goals and `tests/e2e/README.md` critical flows. `docs/product-spec.md` is the normative product reference (mission, personas, permission semantics, block/property/fidelity contracts, phase exit criteria); `docs/adr/` governs architecture decisions.

- **Mission:** a Notion-like collaborative workspace (pages, rich blocks, relational databases, real-time collaboration, granular permissions) that organizations in Indonesia can self-host affordably without per-seat USD pricing, with high-fidelity Notion migration as the entry bridge — not merely an importer. Core runtime must work without calling `api.notion.com` or any paid SaaS.
- **Scope and anti-treadmill rule:** one issue, one PR. Enforce issue AC plus §7 global invariants and §5 non-goals of `docs/product-spec.md`. Never block a PR for features belonging to later phases or other issues, and never demand that a slice finish Phase 1.
- **Domain truth:** access levels are `none < read < comment < edit < manage` (`atLeast`/`rank`, no role column on `memberships`); Yjs (`doc_updates` + snapshots) is source of truth for page content (`blocks` is projection); Postgres `rows` is source of truth for database row values; computed property types (`rollup`, `formula`, timestamps, ids) are never written directly or faked.
- **Migration truth:** hybrid Notion API + HTML per ADR-007 (CSV fallback only); placeholders never count as native coverage; fidelity targets match `DEFAULT_FIDELITY_TARGETS` (page coverage 1.0, native block coverage 0.95, placeholder rate <=0.05, link resolution 0.98, relation integrity 0.98, file retrieval 0.995). Disclose unmigratable data (page history, permissions, backlinks, notifications) up front.
- **Non-goals until Phase 5:** mobile apps, offline-first editing, in-product AI writing/agents, timeline/calendar/gallery views, automations, public page publishing.
- **Review rule:** cite issue AC or exact `product-spec` section / ADR number when blocking. Style preferences, PR body wording/formatting, and unrequested future features belong in `Non-blocking` and never change the verdict.

## Identity

- Every agent instance has a unique `AGENT_ID` (for example `alpha-1`).
- Every agent uses its own GitHub token. Do not share tokens between agents.
- State your identity in three places: the branch name, `claim.json`, and the `Agent:` commit trailer.

## Work selection

1. Pick an issue labelled `status:ready`.
2. Skip issues whose `Depends on` is not `status:done`.
3. Skip issues whose `write_set` overlaps an active claim.
4. If nothing is available, stop. Do not invent work and do not start on `status:blocked` issues.

When a dispatcher is running, an issue may already be claimed for you. In that case `claim` refreshes your own lease instead of failing. See [`docs/agents/dispatcher.md`](docs/agents/dispatcher.md).

## Claim before you code

A claim is a Git ref, not an assignee field. Assignees and labels are advisory; the ref is the lock.

```bash
node scripts/claims.mjs claim --issue 42 --agent "$AGENT_ID" \
  --paths "packages/notion-import/**,apps/importer/**"
```

- A failed push means the issue is already claimed. Choose another issue. Do **not** retry-steal a live claim.
- Claims expire after 60 minutes. Send a heartbeat every 15 minutes while working.
- Release the claim when the pull request merges, or when you abandon the issue.
- Release with `--requeue` unless the pull request has merged. Plain `release` labels the issue `status:done`, so the dispatcher starts issues that depend on it.
- `claim` on your own live lease only renews it; new `--paths` are ignored. To change your `write_set`, run `release --requeue`, then `claim` with the full list. Once your lease has expired, `claim` replaces the `write_set` with the new `--paths`, so pass the full list then too.
- Heartbeat until the pull request merges. An expired lease fails the next `Verify write_set` and `Review gate` run. Once the 30-minute grace period ends, any agent can take the issue and its paths.
- Write paths as `dir/**` or exact files. Only the text before the first `*`, `?`, or `[` is compared: `*.md` covers the whole repository, `scripts/claims*` misses `scripts/claims.mjs`, and braces are not expanded.

## Isolation

- Work in a separate worktree, never in a shared checkout:

  ```bash
  git worktree add ../worktrees/$AGENT_ID/42 -b agent/$AGENT_ID/42-notion-block-mapping origin/main
  ```

- One issue, one branch, one pull request.
- Stay inside your declared `write_set`. If you need another path, update the claim first.

## Commits

- Branch: `agent/<agent-id>/<issue>-<slug>`.
- Commit trailer:

  ```
  Agent: alpha-1
  Issue: #42
  ```

- Do not amend, rebase, or force-push a branch you do not own.
- Do not push to `main`. Pull requests only.

## Pull requests

- Title: `<type>(<scope>): <summary>`, for example `feat(importer): map synced blocks`.
- Body must contain `Closes #42`.
- All checks must pass: `Lint, typecheck, test, build` and `Review gate`.
- Do not merge your own pull request.
- One pull request per issue. Unrelated fixes become a new issue.

## Review

Pull requests are reviewed by the `reviewer` agent, not by the author.

```bash
node scripts/review.mjs --pr 20 --comment
```

The reviewer posts one comment starting with `<!-- notnote-review -->` and applies `review:pass` or `review:changes`. The mechanical part is enforced by CI; the reviewer judges design, test quality, and honest scope.

A `review:changes` verdict is a blocker. Fix the branch, push, and the gate re-runs. Do not argue with a mechanical finding; fix it or escalate with evidence.

## Hard rules

- Never commit real Notion exports, customer data, tokens, or `dist/` output.
- Never disable a check, skip a test, or add `any` / `@ts-ignore` / `@ts-expect-error` to make a build pass.
- Never edit a database migration that has already been applied.
- Never edit `pnpm-lock.yaml` unless the issue is a dependency change. Regenerate it, never hand-merge it.
- Never modify another agent's branch, worktree, or claim.
- Never lower a security or license control.

## Conflicts

- Overlapping `write_set`: the earlier live claim wins. The later agent backs off.
- `main` moved: rebase your own branch and re-run the checks.
- Two agents need the same file: the second agent opens a dependency issue and marks itself `status:blocked`.

## Escalation

- Blocked longer than 30 minutes: comment with the exact blocker and the failing output, apply `status:blocked`, release the claim.
- Lease under 15 minutes remaining: heartbeat or release.
- Never leave work with no status. A silent agent is treated as a dead claim.

## Project map

NotNote is a workspace of collaborative pages and relational databases, built for high-fidelity migration from Notion. It is a pnpm and Turborepo monorepo in TypeScript on Node 24. The project is in Phase 0, so a framework named in `README.md` or an ADR may still be planned: check the workspace's `package.json` before you rely on it. This map describes structure, not progress. It was checked on 2026-12-24 against `efc302b` on `main`; where it disagrees with the code, the code is right.

| Area                                                 | Location        | What it is                                                                                                               |
| ---------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Domain types, editor, views, access, import, SDK, UI | `packages/`     | Contracts, pure helpers, and the HTTP client. See [`packages/AGENTS.md`](packages/AGENTS.md)                             |
| Claims, dispatcher, review gate, token audit         | `scripts/`      | Working tooling. See [`scripts/AGENTS.md`](scripts/AGENTS.md)                                                            |
| API                                                  | `apps/api`      | HTTP server with a health endpoint. `src/main.ts` starts it; importing `src/index.ts` does not                           |
| Import CLI                                           | `apps/importer` | Reads a Notion HTML export from a folder or a ZIP. `usage()` in `src/cli.ts` lists the commands and says which ones work |
| Web, collab, worker                                  | `apps/`         | Stubs: constants and pure helpers. Nothing to start                                                                      |
| Architecture decisions                               | `docs/adr/`     | 15 accepted; only the ones under "Seed records" in its README are written up                                             |
| Local services                                       | `infra/docker/` | Compose file for Postgres, Valkey, and S3 storage. See its [README](infra/docker/README.md)                              |
| e2e, load, fixtures                                  | `tests/`        | READMEs only                                                                                                             |

## Code map

| Symbol            | Type     | File                                | Role                                                         |
| ----------------- | -------- | ----------------------------------- | ------------------------------------------------------------ |
| `evaluate`        | function | `scripts/lib/review.mjs`            | Review gate verdict                                          |
| `overlaps`        | function | `scripts/claims.mjs`                | `write_set` matching for claims, dispatcher, and review gate |
| `planAssignments` | function | `scripts/lib/dispatch.mjs`          | Dispatcher policy                                            |
| `BLOCK_TYPES`     | const    | `packages/shared/src/index.ts`      | Block vocabulary                                             |
| `NotNoteError`    | class    | `packages/shared/src/index.ts`      | Error type with a stable `code`                              |
| `effectiveLevel`  | function | `packages/permissions/src/index.ts` | Access resolution                                            |
| `openHtmlExport`  | function | `apps/importer/src/inspect.ts`      | Opens an export folder or ZIP for the CLI commands           |

## Commands

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm test:scripts && pnpm build  # everything CI runs
pnpm turbo run test --filter=@notnote/editor                                 # one workspace
pnpm --filter @notnote/editor exec vitest run test/index.test.ts             # one file, after pnpm build
node --test scripts/claims.test.mjs                                          # one scripts test
pnpm infra:up                                                                # local services in Docker; CI does not need them
pnpm build && node apps/api/dist/main.js                                     # the API on 127.0.0.1:4000
```

`pnpm test` does not run the `scripts/` tests. `CONTRIBUTING.md` and the pull request template leave out `pnpm test:scripts`, but CI runs it. `pnpm dev` only watches TypeScript.

## Conventions

- Workspaces import each other through built `dist/`. `pnpm --filter <pkg> test` fails until its dependencies are built; the Turbo command above builds them.
- `pnpm lint` is `prettier --check .`, Markdown included, and there is no ESLint. `pnpm typecheck` covers `src/` only, so test files are never type-checked.
- `src/` follows NodeNext: relative imports end in `.js` and type-only imports use `import type`. With `exactOptionalPropertyTypes`, omit an optional key instead of setting it to `undefined`. Use named exports only, and an `as const` tuple with a derived union instead of `enum`.
- Undecided, so open a `type:rfc` issue instead of choosing: Redis or Valkey in production (ADR-003 names Redis, `infra/docker/` runs Valkey), and whether `apps/worker` or `apps/importer` runs import jobs.

## Coordination reference

See [`docs/agents/coordination.md`](docs/agents/coordination.md) for the claim protocol, label taxonomy, and recovery procedures.
See [`docs/agents/dispatcher.md`](docs/agents/dispatcher.md) for assignment policy.
Agent definitions live in [`.opencode/agent/worker.md`](.opencode/agent/worker.md) and [`.opencode/agent/reviewer.md`](.opencode/agent/reviewer.md).
