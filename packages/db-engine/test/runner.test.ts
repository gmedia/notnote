import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';
import {
  applyMigrations,
  rollbackMigrations,
  runMigrations,
  withWorkspaceTransaction,
} from '../src/index';
import type { SqlMigration } from '../src/index';

interface FakeState {
  tables: Set<string>;
  ledger: Set<string>;
}

function cloneState(state: FakeState): FakeState {
  return { tables: new Set(state.tables), ledger: new Set(state.ledger) };
}

interface RecordedCall {
  readonly text: string;
  readonly values: readonly unknown[] | undefined;
}

class FakePool {
  state: FakeState = { tables: new Set(), ledger: new Set() };
  snapshot: FakeState | null = null;
  calls: RecordedCall[] = [];
  events: string[] = [];
  connectCalls = 0;
  releaseArgs: (boolean | undefined)[] = [];
  lockHeld = false;
  failWhen: ((text: string) => boolean) | null = null;
  failureError: Error = new Error('injected SQL failure');
  failRollback = false;
  readonly client: FakeClient;

  constructor() {
    this.client = new FakeClient(this);
  }

  async connect(): Promise<FakeClient> {
    this.connectCalls++;
    return this.client;
  }

  async query(): Promise<never> {
    throw new Error('pool.query() must never be used by the runner');
  }

  release(destroy?: boolean): void {
    this.releaseArgs.push(destroy);
    this.events.push(`release:${String(destroy)}`);
  }

  asPool(): Pool {
    return this as unknown as Pool;
  }

  seedApplied(versions: readonly string[]): void {
    this.state.tables.add('schema_migrations');
    for (const version of versions) this.state.ledger.add(version);
  }
}

class FakeClient {
  constructor(private readonly pool: FakePool) {}

  async query(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }> {
    const { pool } = this;
    pool.calls.push({ text, values });

    if (text === 'BEGIN') {
      pool.snapshot = cloneState(pool.state);
      pool.events.push('sql:BEGIN');
      return { rows: [] };
    }
    if (text === 'COMMIT') {
      pool.snapshot = null;
      pool.events.push('sql:COMMIT');
      return { rows: [] };
    }
    if (text === 'ROLLBACK') {
      pool.events.push('sql:ROLLBACK');
      if (pool.failRollback) {
        pool.snapshot = null;
        throw new Error('simulated connection loss during ROLLBACK');
      }
      if (pool.snapshot) {
        const snapshot = pool.snapshot;
        pool.state.tables.clear();
        for (const name of snapshot.tables) pool.state.tables.add(name);
        pool.state.ledger.clear();
        for (const version of snapshot.ledger) pool.state.ledger.add(version);
      }
      pool.snapshot = null;
      return { rows: [] };
    }

    pool.events.push(`sql:${text}`);
    if (text.includes('pg_advisory_lock(')) {
      pool.lockHeld = true;
      return { rows: [{}] };
    }
    if (text.includes('pg_advisory_unlock(')) {
      pool.lockHeld = false;
      return { rows: [{ unlocked: true }] };
    }
    if (text.includes('to_regclass(')) {
      const reg = pool.state.tables.has('schema_migrations') ? 'schema_migrations' : null;
      return { rows: [{ reg }] };
    }
    if (text.startsWith('CREATE TABLE IF NOT EXISTS schema_migrations')) {
      pool.state.tables.add('schema_migrations');
      return { rows: [] };
    }
    if (text === 'SELECT version FROM schema_migrations') {
      return { rows: [...pool.state.ledger].map((version) => ({ version })) };
    }
    if (text === 'INSERT INTO schema_migrations (version) VALUES ($1)') {
      pool.state.ledger.add(String(values?.[0]));
      return { rows: [] };
    }
    if (text === 'DELETE FROM schema_migrations WHERE version = $1') {
      pool.state.ledger.delete(String(values?.[0]));
      return { rows: [] };
    }
    if (text.startsWith('DROP TABLE IF EXISTS schema_migrations')) {
      pool.state.tables.delete('schema_migrations');
      pool.state.ledger.clear();
      return { rows: [] };
    }

    const createPattern = /CREATE TABLE (?:IF NOT EXISTS )?([a-z_][a-z0-9_]*)/g;
    for (const match of text.matchAll(createPattern)) {
      if (match[1]) pool.state.tables.add(match[1]);
    }
    const dropPattern = /DROP TABLE (?:IF EXISTS )?([a-z_][a-z0-9_]*)/g;
    for (const match of text.matchAll(dropPattern)) {
      if (!match[1]) continue;
      pool.state.tables.delete(match[1]);
      if (match[1] === 'schema_migrations') pool.state.ledger.clear();
    }

    if (pool.failWhen && pool.failWhen(text)) {
      throw pool.failureError;
    }
    return { rows: [{ ok: true }] };
  }

  release(destroy?: boolean): void {
    this.pool.release(destroy);
  }
}

function makeMigration(version: string, overrides?: Partial<SqlMigration>): SqlMigration {
  const suffix = version.replace(/^0+/, '') || '0';
  return {
    version,
    name: `${version}_m${suffix}`,
    upSql: `CREATE TABLE domain_${version} (id integer);`,
    downSql: `DROP TABLE IF EXISTS domain_${version};`,
    ...overrides,
  };
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject, but it resolved');
}

const m1 = makeMigration('0001');
const m2 = makeMigration('0002');
const m3 = makeMigration('0003');

describe('migration runner with stateful fake pool', () => {
  it('applies unsorted migrations ascending on one dedicated client under the advisory lock', async () => {
    const fake = new FakePool();
    const input = [m2, m1];
    const applied = await applyMigrations(fake.asPool(), { migrations: input });

    expect(applied).toEqual(['0001', '0002']);
    expect(input.map((item) => item.version)).toEqual(['0002', '0001']);
    expect(fake.connectCalls).toBe(1);
    expect(fake.lockHeld).toBe(false);
    expect(fake.releaseArgs).toEqual([false]);
    expect(fake.state.ledger.size).toBe(2);

    const events = fake.events;
    const lockIndex = events.findIndex((event) => event.includes('pg_advisory_lock('));
    const bootstrapIndex = events.findIndex((event) =>
      event.startsWith('sql:CREATE TABLE IF NOT EXISTS schema_migrations'),
    );
    const readIndex = events.indexOf('sql:SELECT version FROM schema_migrations');
    const firstBegin = events.indexOf('sql:BEGIN');
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(lockIndex).toBeLessThan(bootstrapIndex);
    expect(bootstrapIndex).toBeLessThan(readIndex);
    expect(readIndex).toBeLessThan(firstBegin);

    for (const migration of [m1, m2]) {
      const upIndex = events.indexOf(`sql:${migration.upSql}`);
      expect(upIndex).toBeGreaterThan(firstBegin);
      expect(events[upIndex - 1]).toBe('sql:BEGIN');
      expect(events[upIndex + 1]).toBe('sql:INSERT INTO schema_migrations (version) VALUES ($1)');
      expect(events[upIndex + 2]).toBe('sql:COMMIT');
    }
    const unlockIndex = events.findIndex((event) => event.includes('pg_advisory_unlock('));
    expect(unlockIndex).toBeGreaterThan(events.lastIndexOf('sql:COMMIT'));
    expect(events.indexOf('release:false')).toBeGreaterThan(unlockIndex);

    const inserts = fake.calls.filter(
      (call) => call.text === 'INSERT INTO schema_migrations (version) VALUES ($1)',
    );
    expect(inserts.map((call) => call.values)).toEqual([['0001'], ['0002']]);
    expect(fake.state.tables.has('domain_0001')).toBe(true);
    expect(fake.state.tables.has('domain_0002')).toBe(true);
  });

  it('accepts a gap, and applies the missing number when it is merged later', async () => {
    const fake = new FakePool();
    const m4 = makeMigration('0004');
    const m5 = makeMigration('0005');
    const apply = (...migrations: SqlMigration[]) => applyMigrations(fake.asPool(), { migrations });
    expect(await apply(m1, m5)).toEqual(['0001', '0005']);
    expect(await apply(m1, m4, m5)).toEqual(['0004']);
    expect(await apply(m1, m4, m5)).toEqual([]);
    const down = await rollbackMigrations(fake.asPool(), { migrations: [m1, m4, m5] });
    expect(down).toEqual(['0005', '0004', '0001']);
  });

  it('skips recorded versions on repeat apply and prefers injected migrations over migrationsDir', async () => {
    const fake = new FakePool();
    const options = {
      migrations: [m1, m2],
      migrationsDir: '/nonexistent-migrations-directory-for-test',
    };
    expect(await applyMigrations(fake.asPool(), options)).toEqual(['0001', '0002']);
    const eventCount = fake.events.length;
    expect(await applyMigrations(fake.asPool(), options)).toEqual([]);
    const laterEvents = fake.events.slice(eventCount);
    expect(laterEvents).not.toContain(`sql:${m1.upSql}`);
    expect(laterEvents).not.toContain(`sql:${m2.upSql}`);
    expect(laterEvents).not.toContain('sql:BEGIN');
    expect(fake.state.ledger.size).toBe(2);
  });

  it('rolls back failed migration 2, keeps 1 committed, and neither auto-downs nor runs 3', async () => {
    const fake = new FakePool();
    const original = new Error('boom in migration 0002');
    fake.failureError = original;
    fake.failWhen = (text) => text.includes('FAIL_0002');

    const failingSecond = makeMigration('0002', {
      upSql: 'CREATE TABLE partial_0002 (id integer);\nFAIL_0002;',
    });
    const trackedFirst = makeMigration('0001', {
      downSql: 'DOWN_MARKER_0001;\nDROP TABLE IF EXISTS domain_0001;',
    });

    const error = await captureRejection(
      applyMigrations(fake.asPool(), { migrations: [m3, failingSecond, trackedFirst] }),
    );
    expect(error).toBeInstanceOf(NotNoteError);
    expect((error as NotNoteError).code).toBe('migration_failed');
    expect((error as NotNoteError).cause).toBe(original);

    expect(fake.state.ledger.has('0001')).toBe(true);
    expect(fake.state.ledger.has('0002')).toBe(false);
    expect(fake.state.ledger.has('0003')).toBe(false);
    expect(fake.state.tables.has('domain_0001')).toBe(true);
    expect(fake.state.tables.has('partial_0002')).toBe(false);

    const executedSql = fake.calls.map((call) => call.text);
    expect(executedSql.some((sql) => sql.includes('DOWN_MARKER_0001'))).toBe(false);
    expect(executedSql.some((sql) => sql.includes('domain_0003'))).toBe(false);
    expect(executedSql).toContain('ROLLBACK');
    expect(fake.lockHeld).toBe(false);
    expect(fake.connectCalls).toBe(1);
    expect(fake.releaseArgs).toEqual([false]);
  });

  it('rejects unknown applied versions with unknown_applied_migration and still unlocks', async () => {
    const fake = new FakePool();
    fake.seedApplied(['0009']);
    const error = await captureRejection(applyMigrations(fake.asPool(), { migrations: [m1] }));
    expect(error).toBeInstanceOf(NotNoteError);
    expect((error as NotNoteError).code).toBe('unknown_applied_migration');
    expect(fake.events).not.toContain(`sql:${m1.upSql}`);
    expect(fake.events).not.toContain('sql:BEGIN');
    expect(fake.lockHeld).toBe(false);
    expect(fake.releaseArgs).toEqual([false]);
  });

  it('rolls back descending with DELETE before downSql in one transaction including ledger drop', async () => {
    const fake = new FakePool();
    const lastMigration = makeMigration('0002', {
      downSql: 'DROP TABLE IF EXISTS domain_0002;',
    });
    const ledgerDropping = makeMigration('0001', {
      downSql: 'DROP TABLE IF EXISTS domain_0001;\nDROP TABLE IF EXISTS schema_migrations;',
    });
    await applyMigrations(fake.asPool(), { migrations: [lastMigration, ledgerDropping] });
    const marker = fake.events.length;

    const rolledBack = await rollbackMigrations(fake.asPool(), {
      migrations: [lastMigration, ledgerDropping],
    });
    expect(rolledBack).toEqual(['0002', '0001']);
    const events = fake.events.slice(marker);

    for (const migration of [lastMigration, ledgerDropping]) {
      const downIndex = events.indexOf(`sql:${migration.downSql}`);
      expect(downIndex).toBeGreaterThan(1);
      expect(events[downIndex - 2]).toBe('sql:BEGIN');
      expect(events[downIndex - 1]).toBe('sql:DELETE FROM schema_migrations WHERE version = $1');
      expect(events[downIndex + 1]).toBe('sql:COMMIT');
    }
    const deletes = fake.calls
      .slice()
      .filter((call) => call.text === 'DELETE FROM schema_migrations WHERE version = $1')
      .map((call) => call.values);
    expect(deletes).toEqual([['0002'], ['0001']]);
    expect(fake.state.ledger.size).toBe(0);
    expect(fake.state.tables.has('schema_migrations')).toBe(false);
    expect(fake.lockHeld).toBe(false);
  });

  it('restores deleted ledger row and partial drops on down failure and destroys client if ROLLBACK fails', async () => {
    const fake = new FakePool();
    const flakyDown = makeMigration('0001', {
      downSql: 'DROP TABLE IF EXISTS domain_0001;\nFAIL_DOWN_0001;',
    });
    await applyMigrations(fake.asPool(), { migrations: [flakyDown] });

    const downError = new Error('down SQL failed');
    fake.failureError = downError;
    fake.failWhen = (text) => text.includes('FAIL_DOWN_0001');

    const error = await captureRejection(
      rollbackMigrations(fake.asPool(), { migrations: [flakyDown] }),
    );
    expect(error).toBeInstanceOf(NotNoteError);
    expect((error as NotNoteError).code).toBe('migration_failed');
    expect((error as NotNoteError).cause).toBe(downError);
    expect(fake.state.ledger.has('0001')).toBe(true);
    expect(fake.state.tables.has('domain_0001')).toBe(true);
    expect(fake.lockHeld).toBe(false);
    expect(fake.releaseArgs).toEqual([false, false]);

    fake.failRollback = true;
    fake.releaseArgs = [];
    fake.events = [];
    const brokenError = await captureRejection(
      rollbackMigrations(fake.asPool(), { migrations: [flakyDown] }),
    );
    expect(brokenError).toBeInstanceOf(NotNoteError);
    expect((brokenError as NotNoteError).code).toBe('migration_failed');
    expect(fake.releaseArgs).toEqual([true]);
    expect(fake.events.some((event) => event.includes('pg_advisory_unlock('))).toBe(false);
  });

  it('leaves a never-migrated clean DB with zero tables after rollback and keeps pre-existing empty ledger', async () => {
    const fake = new FakePool();
    expect(await rollbackMigrations(fake.asPool(), { migrations: [m1] })).toEqual([]);
    expect(fake.state.tables.size).toBe(0);
    expect(fake.state.ledger.size).toBe(0);
    expect(fake.lockHeld).toBe(false);
    expect(fake.releaseArgs).toEqual([false]);

    const existingLedger = new FakePool();
    existingLedger.state.tables.add('schema_migrations');
    expect(await rollbackMigrations(existingLedger.asPool(), { migrations: [m1] })).toEqual([]);
    expect(existingLedger.state.tables.has('schema_migrations')).toBe(true);
  });

  it('runMigrations dispatches up and down', async () => {
    const fake = new FakePool();
    expect(await runMigrations(fake.asPool(), 'up', { migrations: [m1] })).toEqual(['0001']);
    expect(fake.state.ledger.has('0001')).toBe(true);
    expect(await runMigrations(fake.asPool(), 'down', { migrations: [m1] })).toEqual(['0001']);
    expect(fake.state.ledger.size).toBe(0);
  });

  it('rejects invalid injected migration descriptors before connecting', async () => {
    const cases: ReadonlyArray<{ migrations: SqlMigration[]; code: string }> = [
      {
        migrations: [
          { version: '0001', name: '0002_wrong', upSql: 'SELECT 1', downSql: 'SELECT 1' },
        ],
        code: 'invalid_migration',
      },
      {
        migrations: [{ version: '1', name: '1_short', upSql: 'SELECT 1', downSql: 'SELECT 1' }],
        code: 'invalid_migration',
      },
      {
        migrations: [{ version: '0001', name: '0001_a', upSql: 'SELECT 1', downSql: '   ' }],
        code: 'invalid_migration',
      },
      { migrations: [m1, m1], code: 'duplicate_migration_version' },
    ];
    for (const entry of cases) {
      const fake = new FakePool();
      const error = await captureRejection(
        applyMigrations(fake.asPool(), { migrations: entry.migrations }),
      );
      expect(error).toBeInstanceOf(NotNoteError);
      expect((error as NotNoteError).code).toBe(entry.code);
      expect(fake.connectCalls).toBe(0);
    }
  });
});

describe('withWorkspaceTransaction', () => {
  const workspaceA = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  const workspaceB = '7b1f6c2a-9e4d-4a1b-8c3d-123456789abc';

  it('validates UUID before connecting', async () => {
    for (const bad of ['not-a-uuid', `${workspaceA}; DROP TABLE workspaces`, '']) {
      const fake = new FakePool();
      const error = await captureRejection(
        withWorkspaceTransaction(fake.asPool(), bad, async () => 'never'),
      );
      expect(error).toBeInstanceOf(NotNoteError);
      expect((error as NotNoteError).code).toBe('invalid_workspace_id');
      expect(fake.connectCalls).toBe(0);
    }
  });

  it('runs BEGIN, set_config, callback SQL, and COMMIT on one client and returns result', async () => {
    const fake = new FakePool();
    const value = await withWorkspaceTransaction(
      fake.asPool(),
      workspaceA,
      async (client: PoolClient) => {
        const result = await client.query('SELECT count(*) FROM pages');
        return result.rows.length;
      },
    );
    expect(value).toBe(1);
    expect(fake.connectCalls).toBe(1);
    expect(fake.releaseArgs).toEqual([false]);
    const setIndex = fake.events.indexOf("sql:SELECT set_config('app.workspace_id', $1, true)");
    expect(fake.events[setIndex - 1]).toBe('sql:BEGIN');
    expect(fake.events[setIndex + 1]).toBe('sql:SELECT count(*) FROM pages');
    expect(fake.events[setIndex + 2]).toBe('sql:COMMIT');
    expect(fake.calls.find((call) => call.text.includes('set_config'))?.values).toEqual([
      workspaceA,
    ]);
  });

  it('rolls back on callback throw and rethrows exact original error', async () => {
    const fake = new FakePool();
    const original = new Error('tenant callback failed');
    const error = await captureRejection(
      withWorkspaceTransaction(fake.asPool(), workspaceB, async () => {
        throw original;
      }),
    );
    expect(error).toBe(original);
    expect(fake.events).toContain('sql:ROLLBACK');
    expect(fake.events).not.toContain('sql:COMMIT');
    expect(fake.releaseArgs).toEqual([false]);
  });

  it('destroys client when ROLLBACK fails while preserving original error', async () => {
    const fake = new FakePool();
    const original = new Error('original failure');
    fake.failRollback = true;
    const error = await captureRejection(
      withWorkspaceTransaction(fake.asPool(), workspaceA, async () => {
        throw original;
      }),
    );
    expect(error).toBe(original);
    expect(fake.releaseArgs).toEqual([true]);
  });
});
