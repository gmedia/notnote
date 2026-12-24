# Local development services

For problems with the local Postgres, Valkey and object storage. Setup, ports and variables are in [`infra/docker/README.md`](../../infra/docker/README.md).

Run every command from the repository root. If you started your own stack with `COMPOSE_PROJECT_NAME`, set it again first, along with its port variables.

## Symptoms

| What you see                                                                                       | Go to                                                                 |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `port is already allocated` or `address already in use`                                            | [Port taken](#port-taken)                                             |
| `infra:up` ends with `container ... is unhealthy`                                                  | [Service unhealthy](#service-unhealthy)                               |
| `ECONNREFUSED` from a test or application                                                          | [Connection refused](#connection-refused)                             |
| `password authentication failed for user "notnote_app"`, or an edit to the setup SQL has no effect | [Setup SQL not applied](#setup-sql-not-applied)                       |
| `permission denied for table`                                                                      | [Table not readable](#table-not-readable)                             |
| A tenancy test sees rows from every workspace                                                      | [Row-level security has no effect](#row-level-security-has-no-effect) |
| Storage answers 403                                                                                | [Storage refuses requests](#storage-refuses-requests)                 |

## Blast radius

One machine. Production and other developers are not affected, and `pnpm dev` works without these services.

Agents on the same machine share one stack unless they set `COMPOSE_PROJECT_NAME`. Stopping or resetting it interrupts all of them.

## Diagnosis

```bash
docker compose -f infra/docker/compose.yml ps -a
docker compose -f infra/docker/compose.yml logs --tail 50
```

All three services should be `healthy`. To read the last health check results of one service:

```bash
docker inspect --format '{{json .State.Health.Log}}' "$(docker compose -f infra/docker/compose.yml ps -aq storage)"
```

## Mitigation

### Port taken

Find out what holds the port, for example 5432:

```bash
docker ps --filter publish=5432
ss -ltn 'sport = :5432'
```

Stop it, or choose another port for this stack and change the matching URL:

```bash
POSTGRES_PORT=15432 pnpm infra:up
```

### Service unhealthy

1. Read that service's log and health check results, as shown under [Diagnosis](#diagnosis).
2. Run `pnpm infra:down`, then `pnpm infra:up`. This keeps the data.
3. If it is still unhealthy, do a [full reset](#full-reset). This is also needed after changing the Postgres major version, because the new version cannot read the old data.

### Connection refused

The stack is stopped or still starting. Containers do not come back after a reboot. Run `pnpm infra:up`, which waits until everything is ready.

If it is running, compare the ports from `docker compose -f infra/docker/compose.yml ps` with the ones in your variables.

### Setup SQL not applied

Postgres runs `infra/docker/postgres/init/` only when its data volume is empty. Do a [full reset](#full-reset).

### Table not readable

The migration that created the table does not grant access to `notnote_app`. Add the `GRANT` to a migration. Do not point `DATABASE_URL` at the superuser: the error goes away, but so does row-level security.

### Row-level security has no effect

The test is probably connected as the superuser. Check from the same connection:

```sql
SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user;
```

Expect `notnote_app`, `f`, `f`. If the role is right, check that the table has row-level security enabled and that `notnote_app` does not own it, because owners bypass policies by default.

### Storage refuses requests

Check that the request is signed and that the keys match [`.env.example`](../../.env.example). A presigned link works only with the exact host it was signed for, so `localhost` and `127.0.0.1` are not interchangeable.

### Full reset

**This deletes the local database and all stored objects, for every agent using this stack.**

```bash
pnpm infra:reset
pnpm infra:up
```

## Rollback

To remove the services and their data from a machine, run `pnpm infra:reset`. Do this before reverting the change that added them, because the revert also removes the script.

## Verification

```bash
pnpm infra:up
docker compose -f infra/docker/compose.yml exec postgres psql -U notnote_app -d notnote -c 'SELECT current_user'
docker compose -f infra/docker/compose.yml exec valkey valkey-cli ping
curl -fsS --aws-sigv4 aws:amz:us-east-1:s3 --user notnote:notnote-local-only http://127.0.0.1:8333/notnote
```

`infra:up` exits 0, and the other three print `notnote_app`, `PONG` and an XML listing of the bucket.
