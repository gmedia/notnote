# Local services

Postgres, Valkey and S3-compatible object storage for local development and integration tests. Not for production: the passwords are public, and every port is published on `127.0.0.1` only.

Requires Docker with the Compose plugin (`docker compose`; tested with 5.1.3). No `.env` file is needed.

## Commands

Run these from the repository root.

| Command            | What it does                                                                     |
| ------------------ | -------------------------------------------------------------------------------- |
| `pnpm infra:up`    | Starts everything and waits until it is healthy. Exits non-zero if it never is   |
| `pnpm infra:down`  | Stops everything and keeps the data                                              |
| `pnpm infra:reset` | Stops everything and **deletes the data**, including data other agents are using |

Without pnpm, `docker compose -f infra/docker/compose.yml up -d` starts the same services but does not wait for them to be healthy.

`pnpm dev` does not start or need these services.

## Services and ports

| Service    | Image                        | Address          | Port override   | Healthy when                                       | Data after `infra:down` |
| ---------- | ---------------------------- | ---------------- | --------------- | -------------------------------------------------- | ----------------------- |
| `postgres` | `postgres:18.7-trixie`       | `127.0.0.1:5432` | `POSTGRES_PORT` | `pg_isready` succeeds over TCP                     | Kept                    |
| `valkey`   | `valkey/valkey:9.2.2-alpine` | `127.0.0.1:6379` | `VALKEY_PORT`   | `valkey-cli ping` prints `PONG`                    | Lost, by design         |
| `storage`  | `chrislusf/seaweedfs:4.58`   | `127.0.0.1:8333` | `S3_PORT`       | A signed request for the `notnote` bucket succeeds | Kept                    |

Each check runs every 2 seconds and gives up after 30 failures, about a minute.

Valkey keeps nothing on disk because the cache must be safe to lose (see [ADR-003](../../docs/adr/0003-yjs-source-of-truth.md)). The storage server is [SeaweedFS](https://github.com/seaweedfs/seaweedfs) (Apache-2.0), with its usage reporting, admin page, WebDAV and table catalogs switched off.

## Connection variables

[`.env.example`](../../.env.example) holds the same values.

| Variable               | Local default                                                 | Use                                                |
| ---------------------- | ------------------------------------------------------------- | -------------------------------------------------- |
| `DATABASE_URL`         | `postgresql://notnote_app:notnote_app@127.0.0.1:5432/notnote` | Application and tests; row-level security applies  |
| `DATABASE_ADMIN_URL`   | `postgresql://notnote:notnote@127.0.0.1:5432/notnote`         | Migrations and test setup; superuser               |
| `VALKEY_URL`           | `redis://127.0.0.1:6379`                                      | Valkey speaks the Redis protocol, hence the scheme |
| `S3_ENDPOINT`          | `http://127.0.0.1:8333`                                       | Object storage                                     |
| `S3_REGION`            | `us-east-1`                                                   | Needed for signing                                 |
| `S3_BUCKET`            | `notnote`                                                     | Created on startup                                 |
| `S3_ACCESS_KEY_ID`     | `notnote`                                                     | Unsigned requests are refused                      |
| `S3_SECRET_ACCESS_KEY` | `notnote-local-only`                                          | Local placeholder                                  |
| `S3_FORCE_PATH_STYLE`  | `true`                                                        | The bucket goes in the path, not in the host name  |

The API uses the `S3_` variables for [uploaded files](../../apps/api/README.md#files). Without them it starts too, but refuses uploads. To check a storage with the client of the API, run `pnpm --filter @notnote/api test:integration:storage`.

The end-to-end tests of `apps/web` start their own Postgres and their own storage. Their ports are `E2E_PG_PORT` (55432) and `E2E_S3_PORT` (48333).

Nothing loads `.env` automatically. To use it in the current shell:

```bash
cp .env.example .env
set -a; . ./.env; set +a
```

For a single Node process, use `node --env-file=.env <file>`.

`pnpm test` does not pass these variables to tests, because Turborepo filters out variables that `turbo.json` does not list. Run the package directly instead:

```bash
pnpm --filter @notnote/db-engine test
```

## The two database roles

Use `DATABASE_URL` for anything that tests tenancy. Postgres superusers bypass row-level security, so a cross-workspace test run through `DATABASE_ADMIN_URL` sees every row and proves nothing (see [ADR-008](../../docs/adr/0008-tenancy-rls.md)).

`notnote_app` starts with no access to any table. Each migration must grant what the application needs. If a query fails with `permission denied for table`, add the missing `GRANT` to the migration; do not switch to the superuser.

The role is created by [`postgres/init/01-app-role.sql`](postgres/init/01-app-role.sql), which Postgres runs only when its data volume is empty. After editing that file, run `pnpm infra:reset` and `pnpm infra:up`.

## Other ports or a second stack

Set the port variables in the shell. Compose does not read the `.env` in the repository root, so setting them there has no effect.

To run a stack of your own beside the shared one, also set a project name. It gets separate containers and data:

```bash
export COMPOSE_PROJECT_NAME=notnote-alpha-1 POSTGRES_PORT=15432 VALKEY_PORT=16379 S3_PORT=18333
pnpm infra:up
```

Change the ports in `DATABASE_URL`, `DATABASE_ADMIN_URL`, `VALKEY_URL` and `S3_ENDPOINT` to match. Keep the same exports for `infra:down` and `infra:reset`, or they act on the shared stack.

## In CI

No workflow uses this yet. Steps for a GitHub Actions job, after checkout and `pnpm install`:

```yaml
- name: Start services
  run: pnpm infra:up

- name: Load connection variables
  run: grep = .env.example >> "$GITHUB_ENV"

- name: Integration tests
  run: pnpm --filter @notnote/db-engine test

- name: Service logs
  if: failure()
  run: docker compose -f infra/docker/compose.yml logs

- name: Stop services
  if: always()
  run: pnpm infra:reset
```

## Problems

See the [local development runbook](../../docs/runbooks/local-dev.md).
