# scripts

Coordination tooling: the claim lock, the dispatcher, the review gate, and the token audit. Everything is plain `.mjs` on Node built-ins plus the `git` and `gh` CLIs.

## Where to look

| Task                         | File                                                       | Notes                                                              |
| ---------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------ |
| Claim lock and its CLI       | `claims.mjs`                                               | Also a library for the dispatcher and the review gate              |
| Assignment policy            | `lib/dispatch.mjs`                                         | `planAssignments` is pure; change its test first                   |
| Assignment I/O               | `dispatch.mjs`                                             | Reads the roster from `docs/agents/agents.json`                    |
| Issue body and label parsing | `lib/issues.mjs`                                           | `write_set`, dependencies, area, readiness                         |
| Gate rules                   | `lib/review.mjs`                                           | `evaluate`, `SECRET_PATTERNS`, `POLICY_PATTERNS`                   |
| Gate I/O                     | `review.mjs`                                               | Pull request from `gh`, diff from local `git`                      |
| Token audit                  | `verify-tokens.mjs`, `lib/credentials.mjs`, `lib/probe.sh` | Run by an operator, not CI. Needs a gitignored `agents.local.json` |

## Side effects

- `claims.mjs claim`, `heartbeat`, and `release` push to the remote at once. There is no dry run.
- `claims.mjs gc` only reports until you pass `--apply`. It ignores `--dry-run`, so `gc --dry-run --apply` deletes expired claims.
- `dispatch.mjs` claims issues and comments on them unless you pass `--dry-run`. Only the GitHub workflow defaults to a dry run.
- `review.mjs --comment` posts or updates the comment and changes the labels. `--gate` only sets the exit code.
- `verify-tokens.mjs` opens an SSH session to each remote host in its map and sends GitHub write requests with invalid payloads, including `POST /user/keys`.

Try claim changes against a scratch remote, starting from the root of your worktree:

```bash
lab=$(mktemp -d) && git clone -q . "$lab/repo" && git init -q --bare "$lab/claims.git"
git -C "$lab/repo" remote add scratch "$lab/claims.git"
script="$PWD/scripts/claims.mjs"
cd "$lab/repo" && env -u GITHUB_REPOSITORY CLAIM_REMOTE=scratch node "$script" list
```

Keep `GITHUB_REPOSITORY` unset there, or label sync edits the real issues.

## Invariants

- No npm packages: four workflows run these files without an install step.
- Claim commits have no parent, so a plain push cannot replace an existing claim. Replace one only with `--force-with-lease=<ref>:<sha>`; a plain `--force` breaks the lock.
- `releaseIssue` deletes the ref without a lease check. Do not copy that pattern.
- `claims.mjs` has two lease checks. `isExpired` fails the holder's pull request; `isReclaimable` adds the grace period and decides when other agents may take over. `evaluate` in `lib/review.mjs` has its own copy of the expiry check, so change it together with `isExpired`.
- Keep the `invokedDirectly` guard. Four modules import `claims.mjs`, and an unguarded CLI would run on import.
- A finding never repeats a line that contains a secret, because the CI log and the review comment are public. `printable` in `lib/review.mjs` hides it for every rule.
- Never print raw probe output. `lib/probe.sh` emits the first 16 characters of the token.

## Silent failures

Each of these looks like success.

- `review.mjs` scans the local `HEAD`, not the pull request, so a run from `main` scans nothing and passes. Check out the pull request branch first.
- A claim checks for overlapping paths and then pushes, in two steps. Two claims on different issues that are pushed at the same moment can overlap. `claims.mjs check --issue <n> --paths <list>` shows it afterwards.
- `fetchClaims` ignores fetch errors. Offline, `list` and `check` use cached refs, or find no claims at all and still exit 0.
- Started through a symlinked path, `claims.mjs` does nothing and exits 0, because its guard compares that path with the real one.
- Label sync ignores `gh` errors, so a claim can succeed while the issue keeps `status:ready`. No script ever sets `status:in-review`.
- `scanAdded` skips lines that start with `//` or `*`, so a standalone `// @ts-ignore` passes. It matches `as any` but not `: any`.
- The review gate applies its issue, claim, `write_set`, workflow, and lockfile blockers only to `agent/` branches.
- `parseWriteSet` drops any line with braces, brackets, parentheses, or spaces, without a warning.
- `dispatch.mjs` reads 200 issues per state, so a dependency on an older closed issue never resolves.
- The token audit reports `pass` when the push check is inconclusive. A failed SSH connection is reported as `no-credential`.

## Tests

- Tests use `node:test` and `node:assert/strict`, and sit beside the module as `*.test.mjs`. `pnpm test:scripts` looks only in `scripts/` and `scripts/lib/`.
- `claims.test.mjs` runs the CLI against a throwaway Git remote, and `review.test.mjs` adds a fake `gh`. Release, `gc --apply`, `dispatchOnce`, `verify-tokens.mjs`, and `probe.sh` have no tests.
- Put fixtures that contain banned patterns in `lib/review.test.mjs`. Only `docs/` and `scripts/lib/review*` are exempt from the policy scan.
- No path is exempt from the secret scan. Build fake tokens at run time, as `review.test.mjs` does.
