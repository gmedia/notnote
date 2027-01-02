import { describe, expect, it } from 'vitest';
import { loadMigrations } from '../src/index';

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

describe('0009_api_tokens SQL invariants', () => {
  it('loads the 0009 pair with the api_tokens table, constraints, RLS and grants', async () => {
    const loaded = await loadMigrations();
    const migration = loaded.find((entry) => entry.version === '0009');
    expect(migration).toBeDefined();
    expect(migration?.name).toBe('0009_api_tokens');
    const up = normalizeSql(migration?.upSql ?? '');
    const down = normalizeSql(migration?.downSql ?? '');

    expect(up).toContain("SET LOCAL lock_timeout = '5s';");
    expect(up).toContain('CREATE TABLE api_tokens (');
    expect(up).toContain('id uuid PRIMARY KEY DEFAULT gen_random_uuid()');
    expect(up).toContain('user_id uuid NOT NULL');
    expect(up).toContain('name text NOT NULL');
    expect(up).toContain('token_hash text NOT NULL');
    expect(up).toContain('token_prefix text NOT NULL');
    expect(up).toContain('created_at timestamptz NOT NULL DEFAULT now()');
    expect(up).toContain('last_used_at timestamptz');
    expect(up).not.toContain('last_used_at timestamptz NOT NULL');
    expect(up).toContain('CONSTRAINT api_tokens_token_hash_key UNIQUE (token_hash)');
    expect(up).toContain(
      'CONSTRAINT api_tokens_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE',
    );
    expect(up).toContain(
      'CONSTRAINT api_tokens_name_check CHECK (char_length(name) BETWEEN 1 AND 100)',
    );
    expect(up).toContain(
      "CONSTRAINT api_tokens_token_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$')",
    );
    expect(up).toContain(
      'CONSTRAINT api_tokens_token_prefix_check CHECK (char_length(token_prefix) BETWEEN 1 AND 32)',
    );
    expect(up).toContain(
      'CREATE INDEX api_tokens_user_idx ON api_tokens (user_id, created_at DESC);',
    );
    expect(up).toContain('ALTER TABLE api_tokens ENABLE ROW LEVEL SECURITY;');
    expect(up).toContain('ALTER TABLE api_tokens FORCE ROW LEVEL SECURITY;');
    expect(up).toContain(
      "CREATE POLICY user_isolation ON api_tokens FOR ALL USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid) WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);",
    );
    expect(up).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON api_tokens TO notnote_app;');
    expect(down).toBe('DROP TABLE IF EXISTS api_tokens;');
  });
});
