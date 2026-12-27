import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  API_DIRECTORY_DOWN_SQL,
  API_DIRECTORY_UP_SQL,
  applyApiDirectorySetup,
  rollbackApiDirectorySetup,
} from '../src/directory-schema';

interface FakeClientRecord {
  queries: { sql: string; params: readonly unknown[] }[];
  released: number;
  destroy: boolean | undefined;
}

function makePool(options?: { failOnSql?: string; failRollback?: boolean }) {
  const records: FakeClientRecord[] = [];
  let poolQueryCalls = 0;
  const pool = {
    async connect() {
      const record: FakeClientRecord = { queries: [], released: 0, destroy: undefined };
      records.push(record);
      return {
        async query(sql: string, params?: readonly unknown[]) {
          record.queries.push({ sql, params: params ?? [] });
          if (options?.failOnSql !== undefined && sql === options.failOnSql) {
            throw new Error('simulated directory setup failure');
          }
          if (options?.failRollback && sql === 'ROLLBACK') {
            throw new Error('simulated rollback failure');
          }
          return { rows: [], rowCount: 0 };
        },
        release(destroy?: boolean) {
          record.released += 1;
          record.destroy = destroy ?? false;
        },
      };
    },
    async query() {
      poolQueryCalls += 1;
      throw new Error('pool.query() must never be used');
    },
  };
  return { pool: pool as unknown as Pool, records, poolQueryCalls: () => poolQueryCalls };
}

describe('API directory setup migration runner', () => {
  it('applies directory DDL transactionally on one dedicated client', async () => {
    const fake = makePool();
    await applyApiDirectorySetup(fake.pool);

    expect(fake.poolQueryCalls()).toBe(0);
    expect(fake.records).toHaveLength(1);
    const record = fake.records[0];
    if (!record) throw new Error('missing client record');
    expect(record.queries.map((q) => q.sql)).toEqual([
      'BEGIN',
      'SELECT pg_advisory_xact_lock($1, $2)',
      API_DIRECTORY_UP_SQL,
      'COMMIT',
    ]);
    expect(record.released).toBe(1);
    expect(record.destroy).toBe(false);
  });

  it('rolls back failed directory setup and destroys client if rollback fails', async () => {
    const failing = makePool({ failOnSql: API_DIRECTORY_UP_SQL });
    await expect(applyApiDirectorySetup(failing.pool)).rejects.toThrow(
      'simulated directory setup failure',
    );
    const first = failing.records[0];
    if (!first) throw new Error('missing client record');
    expect(first.queries.at(-1)?.sql).toBe('ROLLBACK');
    expect(first.released).toBe(1);
    expect(first.destroy).toBe(false);

    const brokenRollback = makePool({ failOnSql: API_DIRECTORY_UP_SQL, failRollback: true });
    await expect(applyApiDirectorySetup(brokenRollback.pool)).rejects.toThrow(
      'simulated directory setup failure',
    );
    const second = brokenRollback.records[0];
    if (!second) throw new Error('missing client record');
    expect(second.released).toBe(1);
    expect(second.destroy).toBe(true);
  });

  it('rolls back directory objects in dependency-safe order transactionally', async () => {
    const fake = makePool();
    await rollbackApiDirectorySetup(fake.pool);

    expect(fake.poolQueryCalls()).toBe(0);
    const record = fake.records[0];
    if (!record) throw new Error('missing client record');
    expect(record.queries.map((q) => q.sql)).toEqual([
      'BEGIN',
      'SELECT pg_advisory_xact_lock($1, $2)',
      API_DIRECTORY_DOWN_SQL,
      'COMMIT',
    ]);
  });

  it('keeps all tenant RLS policies and roles untouched and avoids security definer or bypass', () => {
    for (const sql of [API_DIRECTORY_UP_SQL, API_DIRECTORY_DOWN_SQL]) {
      expect(sql).not.toMatch(/\bBYPASSRLS\b/i);
      expect(sql).not.toMatch(/SECURITY\s+DEFINER/i);
      expect(sql).not.toMatch(/\bSET\s+ROLE\b/i);
      expect(sql).not.toMatch(/\brow_security\s*=/i);
      expect(sql).not.toMatch(/ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
      expect(sql).not.toMatch(/FORCE\s+ROW\s+LEVEL\s+SECURITY/i);
      expect(sql).not.toMatch(/ALTER\s+TABLE\s+(workspaces|pages|memberships)\b/i);
      expect(sql).not.toMatch(/CREATE\s+POLICY|DROP\s+POLICY/i);
      expect(sql).not.toMatch(/GRANT\s+.*ON\s+(workspaces|pages|memberships)\b/i);
    }

    expect(API_DIRECTORY_UP_SQL).toContain('CREATE TABLE IF NOT EXISTS api_membership_directory');
    expect(API_DIRECTORY_UP_SQL).toContain('CREATE TABLE IF NOT EXISTS api_page_directory');
    expect(API_DIRECTORY_UP_SQL).toContain('AFTER INSERT OR UPDATE OR DELETE ON memberships');
    expect(API_DIRECTORY_UP_SQL).toContain('AFTER INSERT OR UPDATE OR DELETE ON pages');
    expect(API_DIRECTORY_UP_SQL).toContain('ON CONFLICT (workspace_id, user_id) DO NOTHING');
    expect(API_DIRECTORY_UP_SQL).toContain('ON CONFLICT (workspace_id, page_id) DO NOTHING');
    expect(API_DIRECTORY_UP_SQL).toContain(
      'GRANT SELECT, INSERT, DELETE ON api_page_directory TO notnote_app',
    );
    expect(API_DIRECTORY_DOWN_SQL).toContain('DROP TABLE IF EXISTS api_page_directory');
    expect(API_DIRECTORY_DOWN_SQL).toContain('DROP TABLE IF EXISTS api_membership_directory');
  });
});
