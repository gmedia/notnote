import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';

export interface MigrationFilePair {
  readonly version: string;
  readonly name: string;
}

export interface SqlMigration {
  readonly version: string;
  readonly name: string;
  readonly upSql: string;
  readonly downSql: string;
}

export type MigrationDirection = 'up' | 'down';

export interface MigrationOptions {
  readonly migrationsDir?: string;
  readonly migrations?: readonly SqlMigration[];
}

export const SCHEMA_MIGRATIONS_TABLE_SQL =
  'CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY)';

const FILE_PATTERN = /^(\d{4})_([a-z0-9]+(?:_[a-z0-9]+)*)\.(up|down)\.sql$/;
const VERSION_PATTERN = /^\d{4}$/;
const STEM_PATTERN = /^\d{4}_[a-z0-9]+(?:_[a-z0-9]+)*$/;
const LOCK_SQL = "SELECT pg_advisory_lock(hashtext('notnote'), hashtext('schema_migrations'))";
const UNLOCK_SQL = "SELECT pg_advisory_unlock(hashtext('notnote'), hashtext('schema_migrations'))";
const INSERT_LEDGER_SQL = 'INSERT INTO schema_migrations (version) VALUES ($1)';
const DELETE_LEDGER_SQL = 'DELETE FROM schema_migrations WHERE version = $1';

interface MutablePair {
  version: string;
  name: string;
  up: boolean;
  down: boolean;
}

function compareVersions(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function parseMigrationFileNames(
  fileNames: readonly string[],
): readonly MigrationFilePair[] {
  const byStem = new Map<string, MutablePair>();
  const stemByVersion = new Map<string, string>();

  for (const fileName of fileNames) {
    if (!fileName.endsWith('.sql')) continue;
    const match = FILE_PATTERN.exec(fileName);
    if (!match) {
      throw new NotNoteError('invalid_migration_file', `Invalid migration filename: ${fileName}`);
    }
    const version = match[1] ?? '';
    const namePart = match[2] ?? '';
    const direction = match[3] ?? '';
    const stem = `${version}_${namePart}`;
    const knownStem = stemByVersion.get(version);
    if (knownStem !== undefined && knownStem !== stem) {
      throw new NotNoteError(
        'duplicate_migration_version',
        `Duplicate migration version ${version}`,
      );
    }
    stemByVersion.set(version, stem);
    const entry = byStem.get(stem) ?? { version, name: stem, up: false, down: false };
    if (direction === 'up') entry.up = true;
    else entry.down = true;
    byStem.set(stem, entry);
  }

  const pairs: MutablePair[] = [];
  for (const entry of byStem.values()) {
    if (!entry.up || !entry.down) {
      throw new NotNoteError(
        'migration_pair_mismatch',
        `Migration ${entry.name} is missing its .up.sql or .down.sql half`,
      );
    }
    pairs.push(entry);
  }
  pairs.sort((a, b) => compareVersions(a.version, b.version));
  return pairs.map(({ version, name }) => ({ version, name }));
}

function validateSqlMigrations(migrations: readonly SqlMigration[]): SqlMigration[] {
  const seenVersions = new Set<string>();
  for (const migration of migrations) {
    if (!VERSION_PATTERN.test(migration.version) || !STEM_PATTERN.test(migration.name)) {
      throw new NotNoteError(
        'invalid_migration',
        `Invalid migration version or name: ${migration.name}`,
      );
    }
    if (!migration.name.startsWith(`${migration.version}_`)) {
      throw new NotNoteError(
        'invalid_migration',
        `Migration name ${migration.name} does not match version ${migration.version}`,
      );
    }
    if (seenVersions.has(migration.version)) {
      throw new NotNoteError(
        'duplicate_migration_version',
        `Duplicate migration version ${migration.version}`,
      );
    }
    seenVersions.add(migration.version);
    if (migration.upSql.trim() === '' || migration.downSql.trim() === '') {
      throw new NotNoteError(
        'invalid_migration',
        `Migration ${migration.name} has empty up or down SQL`,
      );
    }
  }
  return [...migrations].sort((a, b) => compareVersions(a.version, b.version));
}

export async function loadMigrations(migrationsDir?: string): Promise<readonly SqlMigration[]> {
  const dir = migrationsDir ?? fileURLToPath(new URL('../migrations/', import.meta.url));
  const entries = await readdir(dir);
  const pairs = parseMigrationFileNames(entries);
  return Promise.all(
    pairs.map(async (pair) => ({
      version: pair.version,
      name: pair.name,
      upSql: await readFile(join(dir, `${pair.name}.up.sql`), 'utf8'),
      downSql: await readFile(join(dir, `${pair.name}.down.sql`), 'utf8'),
    })),
  );
}

async function resolveMigrations(options?: MigrationOptions): Promise<readonly SqlMigration[]> {
  if (options?.migrations !== undefined) return validateSqlMigrations(options.migrations);
  const loaded = await loadMigrations(options?.migrationsDir);
  return validateSqlMigrations(loaded);
}

async function rollbackOrDestroy(
  client: { query(text: string): Promise<unknown> },
  onDestroy: () => void,
): Promise<void> {
  try {
    await client.query('ROLLBACK');
  } catch {
    onDestroy();
  }
}

async function runBatch(
  pool: Pool,
  direction: MigrationDirection,
  options?: MigrationOptions,
): Promise<readonly string[]> {
  const migrations = await resolveMigrations(options);
  const client = await pool.connect();
  let destroyClient = false;
  let lockHeld = false;

  try {
    await client.query(LOCK_SQL);
    lockHeld = true;
    const regResult = await client.query<{ reg: string | null }>(
      "SELECT to_regclass('public.schema_migrations') AS reg",
    );
    const ledgerExisted = regResult.rows[0]?.reg != null;
    await client.query(SCHEMA_MIGRATIONS_TABLE_SQL);
    const appliedResult = await client.query<{ version: string }>(
      'SELECT version FROM schema_migrations',
    );
    const applied = new Set(appliedResult.rows.map((row) => row.version));
    const localVersions = new Set(migrations.map((migration) => migration.version));

    for (const version of applied) {
      if (!localVersions.has(version)) {
        throw new NotNoteError(
          'unknown_applied_migration',
          `Applied migration version ${version} is not present locally`,
        );
      }
    }

    const executed: string[] = [];
    if (direction === 'up') {
      for (const migration of migrations) {
        if (applied.has(migration.version)) continue;
        try {
          await client.query('BEGIN');
          await client.query(migration.upSql);
          await client.query(INSERT_LEDGER_SQL, [migration.version]);
          await client.query('COMMIT');
        } catch (error) {
          await rollbackOrDestroy(client, () => {
            destroyClient = true;
          });
          throw new NotNoteError('migration_failed', `Failed to apply ${migration.name}`, {
            cause: error,
          });
        }
        executed.push(migration.version);
      }
      return executed;
    }

    const pendingDown = migrations.filter((migration) => applied.has(migration.version)).reverse();
    if (pendingDown.length === 0) {
      if (!ledgerExisted) {
        await client.query('DROP TABLE IF EXISTS schema_migrations');
      }
      return [];
    }
    for (const migration of pendingDown) {
      try {
        await client.query('BEGIN');
        await client.query(DELETE_LEDGER_SQL, [migration.version]);
        await client.query(migration.downSql);
        await client.query('COMMIT');
      } catch (error) {
        await rollbackOrDestroy(client, () => {
          destroyClient = true;
        });
        throw new NotNoteError('migration_failed', `Failed to roll back ${migration.name}`, {
          cause: error,
        });
      }
      executed.push(migration.version);
    }
    return executed;
  } finally {
    if (lockHeld && !destroyClient) {
      try {
        await client.query(UNLOCK_SQL);
      } catch {
        destroyClient = true;
      }
    }
    client.release(destroyClient);
  }
}

export function applyMigrations(
  pool: Pool,
  options?: MigrationOptions,
): Promise<readonly string[]> {
  return runBatch(pool, 'up', options);
}

export function rollbackMigrations(
  pool: Pool,
  options?: MigrationOptions,
): Promise<readonly string[]> {
  return runBatch(pool, 'down', options);
}

export function runMigrations(
  pool: Pool,
  direction: MigrationDirection,
  options?: MigrationOptions,
): Promise<readonly string[]> {
  return direction === 'up' ? applyMigrations(pool, options) : rollbackMigrations(pool, options);
}
