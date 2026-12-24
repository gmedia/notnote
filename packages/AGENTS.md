# packages

Domain libraries. Each one is a single `src/index.ts` of types, constants, and pure functions; only `sdk` performs I/O.

## Packages

| Package         | Owns                                                                        | State                                                                                         |
| --------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `shared`        | Branded IDs, `BLOCK_TYPES`, `NotNoteError`, `Result`, fidelity report shape | Frozen contract: a change needs a `type:rfc` issue and architect review                       |
| `editor`        | Block capabilities, later the TipTap schema                                 | Capability table only                                                                         |
| `db-engine`     | Property types, filter operators, view compiler                             | `compileView` always throws until Phase 2                                                     |
| `permissions`   | Access levels and inheritance                                               | Working evaluator that nothing calls yet                                                      |
| `notion-import` | Notion block map, fidelity targets                                          | No extractor, loader, or verifier yet                                                         |
| `ui`            | Design tokens                                                               | Colors are `--nn-*` variables; `themes` and `themeCss()` give their light and dark values     |
| `sdk`           | HTTP client                                                                 | `request` with a JSON body, a timeout, and stable error codes, plus the typed `health` method |

## Dependencies

- A package imports only `shared`. Among the apps, `importer` also imports `notion-import`. Manifests also declare links that no code uses, such as `notion-import` on `editor`, so trust the imports over `package.json`.
- No package imports an app, and `shared` and `ui` import no workspace. No document states this as a rule, but every manifest follows it.
- Each package exports only `.`, so a deep import such as `@notnote/shared/src/index` fails.
- Any new dependency, even `workspace:*`, changes `pnpm-lock.yaml`. The review gate blocks that on `agent/` branches unless the issue is labelled `dependencies` or `area:platform`.

## Adding a block type

1. Add it to `BLOCK_TYPES` in `shared`. This needs the RFC.
2. Add it to `BLOCK_CAPABILITIES` in `editor`. The build fails until you do, so both changes belong in one pull request.
3. If Notion has the block, add it to `NOTION_BLOCK_TYPES` and `NOTION_BLOCK_MAP` in `notion-import`. The compiler does not catch a missing entry, because the map is keyed by Notion's types.
4. ADR-001 requires a schema, renderer, parser, and serializer for every custom node. None exist yet.

## Rules by package

- `permissions`: an explicit grant beats an inherited one, and `none` is an explicit grant.
- `permissions`: `inherited` is ordered nearest first and only the first entry counts. Leave out ancestors without a grant, because a placeholder `none` denies access.
- `db-engine`: keep `compileView` throwing until it is complete. A partial query could leak rows across workspaces.
- `db-engine`: every tenant table needs `workspace_id`, composite foreign keys that include it, and a row-level security policy (ADR-008).
- `db-engine`: `isSupported` is true for every property type today, so it filters nothing.
- `editor`: use MIT-licensed TipTap extensions only, never TipTap Pro (ADR-001).
- `editor`: the Yjs document owns page content. The `blocks` table is a rebuildable projection (ADR-003).
- `notion-import`: schemas, rows, and relations come from the Notion API. CSV is a fallback only (ADR-007).
- `notion-import`: loading takes three passes and must be idempotent and resumable (ADR-007).
- `notion-import`: `last_edited_time` alone misses deletions and reordering. Report placeholders separately, never as native coverage (ADR-007).
- `sdk`: `request` resolves to `undefined` for a 204, a 205, and a `HEAD` request. Any other successful response must be JSON, or it rejects with `invalid_response`.
- `sdk`: a failed request rejects with a `NotNoteError`. The one exception is a caller that aborts, who gets back the reason of its own signal.

## Conventions

- Throw `NotNoteError` with a snake_case code such as `invalid_base_url`, not a plain `Error`.
- Interface fields are `readonly`. Timestamps are ISO strings, not `Date`.
- Before you add a `.tsx` file or DOM code, extend that package's `tsconfig.json`. `include` matches only `.ts`, `jsx` is unset, and `lib` has no `DOM`, so the build silently skips a `.tsx` file that nothing imports.
- Tests live in `test/index.test.ts` and import `../src/index` without an extension. Inject fakes, like the `fetchImpl` option in `sdk`; no test in `packages/` uses `vi.mock`.
- `--passWithNoTests` is set, so a package with no test files still passes.
