# NotNote

Collaborative workspace with pages and relational databases, designed for **high-fidelity migration from Notion**.

> **Status:** Phase 0 (foundation). Not production-ready. Phase 0 foundation is implemented: Postgres schema with workspace RLS and SQL migrations via `pg`, explicit-deny permission evaluation and versioned ACL cache in `packages/permissions`, rate-limited Notion API read client in `packages/notion-import`, workspace/page REST API with local OIDC bearer stub in `apps/api`, React + Vite web shell with workspace switcher and page tree in `apps/web`, `doc_updates`/`page_snapshots` tables, and a Playwright e2e smoke test in `apps/web/e2e`. Higher-layer features are still being built in Phase 1.
>
> **License:** open source under the GNU Affero General Public License v3.0 (`AGPL-3.0-only`). See [`LICENSE`](LICENSE).

## Why

Teams leaving Notion lose data because most importers consume Markdown/CSV exports, which cannot represent database schemas, relations, rollups, formulas, or views. NotNote treats migration as a first-class product capability on the way into a full Notion-like workspace that organizations can self-host affordably (see the normative [product specification](docs/product-spec.md)):

- **Pages and formatting** come from the Notion HTML export.
- **Databases, properties, relations, and views** come from the official Notion API.
- Every import produces a **fidelity report** with native coverage, placeholder rate, broken links, and unsupported features.
- CSV is a fallback, never the primary source for relational data.

## Repository layout

```
apps/
  web/          React + Vite web client
  api/          REST API and application services
  collab/       Real-time collaboration server (Yjs)
  worker/       Background jobs: projection, search, export
  importer/     Notion migration CLI and service
packages/
  shared/       Domain types, schemas, errors
  editor/       Editor schema and block registry
  db-engine/    Property types, view compiler, formula
  permissions/  Authorization evaluator
  notion-import/ Notion extractor, IR, mapper, loader, verifier
  ui/           Design system
  sdk/          Public API client
docs/
  adr/          Architecture decision records
  product-spec.md Normative product specification (scope, non-goals, fidelity targets)
  agents/       Multi-agent coordination protocol
  runbooks/     Operational runbooks
scripts/        Repository tooling, including the claim lease CLI
tests/
  e2e/          Playwright suites
  load/         k6 suites
  fixtures/     Synthetic import fixtures (never real customer data)
infra/
  docker/       Local development compose files
  helm/         Self-host chart
```

## Requirements

- Node.js 24+
- pnpm 12+ (`corepack enable`)
- Docker (for Postgres, Redis, and object storage in later phases)

## Quickstart

```bash
corepack enable
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

## Scripts

| Command          | Description                                  |
| ---------------- | -------------------------------------------- |
| `pnpm build`     | Build every workspace package with Turborepo |
| `pnpm dev`       | Run development tasks in parallel            |
| `pnpm typecheck` | Type-check every package                     |
| `pnpm test`      | Run unit tests                               |
| `pnpm lint`      | Check formatting with Prettier               |
| `pnpm format`    | Format the repository                        |
| `pnpm clean`     | Remove build output and dependencies         |

## Architecture decisions

See [`docs/adr/`](docs/adr/README.md). Key decisions:

- **ADR-001** — TipTap/ProseMirror for the editor (MIT).
- **ADR-003** — Yjs is the source of truth for page content; the SQL block table is a projection.
- **ADR-004** — Postgres is the source of truth for database rows.
- **ADR-007** — Hybrid Notion API + HTML import, not Markdown/CSV.
- **ADR-008** — Shared schema with `workspace_id` and row-level security.

## Non-goals (until Phase 5)

Mobile apps, offline editing, AI writing/agents, timeline/calendar/gallery views, automations, public page publishing.

## Working with agents

Work is coordinated through GitHub Issues plus Git ref leases, not assignees. Each agent claims an issue before writing code:

```bash
node scripts/claims.mjs claim --issue 42 --agent alpha-1 \
  --paths "packages/notion-import/**,apps/importer/**"
```

Read [`AGENTS.md`](AGENTS.md) before starting, and [`docs/agents/coordination.md`](docs/agents/coordination.md) for the protocol, label taxonomy, and recovery procedures.

## Security

Report vulnerabilities through GitHub private security advisories. See [`SECURITY.md`](SECURITY.md). Never commit real Notion exports or customer data to this repository.

## License

NotNote is open-source software licensed under the **GNU Affero General Public License v3.0** (`AGPL-3.0-only`). Copyright (c) 2026 gmedia.

You may run, self-host, modify, and use NotNote for internal business and other commercial purposes without per-seat fees under the terms of [`LICENSE`](LICENSE). If you modify NotNote and make it available to users interacting with it over a network, AGPL-3.0 requires offering those users the corresponding source code under the same license. Third-party dependencies retain their own licenses (see approved dependency licenses in [`CONTRIBUTING.md`](CONTRIBUTING.md)).
