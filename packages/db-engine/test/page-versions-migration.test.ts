import { describe, expect, it } from 'vitest';
import { loadMigrations } from '../src/index';

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

describe('0010_page_versions SQL invariants', () => {
  it('loads the 0010 pair with the page_versions table, constraints, RLS and grants', async () => {
    const loaded = await loadMigrations();
    const migration = loaded.find((entry) => entry.version === '0010');
    expect(migration).toBeDefined();
    expect(migration?.name).toBe('0010_page_versions');
    const up = normalizeSql(migration?.upSql ?? '');
    const down = normalizeSql(migration?.downSql ?? '');

    expect(up).toContain("SET LOCAL lock_timeout = '5s';");
    expect(up).toContain('CREATE TABLE page_versions (');
    expect(up).toContain('workspace_id uuid NOT NULL');
    expect(up).toContain('page_id uuid NOT NULL');
    expect(up).toContain('id uuid NOT NULL DEFAULT gen_random_uuid()');
    expect(up).toContain('version bigint NOT NULL');
    expect(up).toContain('snapshot bytea NOT NULL');
    expect(up).toContain('sha256 text NOT NULL');
    expect(up).toContain('created_by uuid');
    expect(up).not.toContain('created_by uuid NOT NULL');
    expect(up).toContain('created_at timestamptz NOT NULL DEFAULT now()');
    expect(up).toContain('CONSTRAINT page_versions_pkey PRIMARY KEY (workspace_id, id)');
    expect(up).toContain(
      'CONSTRAINT page_versions_version_key UNIQUE (workspace_id, page_id, version)',
    );
    expect(up).toContain(
      'CONSTRAINT page_versions_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE',
    );
    expect(up).toContain(
      'CONSTRAINT page_versions_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id) ON DELETE CASCADE',
    );
    expect(up).toContain(
      'CONSTRAINT page_versions_created_by_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL',
    );
    expect(up).toContain('CONSTRAINT page_versions_version_check CHECK (version > 0)');
    expect(up).toContain(
      'CONSTRAINT page_versions_snapshot_size_check CHECK (octet_length(snapshot) BETWEEN 1 AND 1048576)',
    );
    expect(up).toContain("CONSTRAINT page_versions_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$')");
    expect(up).toContain(
      'CREATE INDEX page_versions_page_idx ON page_versions (workspace_id, page_id, version DESC);',
    );
    expect(up).toContain('ALTER TABLE page_versions ENABLE ROW LEVEL SECURITY;');
    expect(up).toContain('ALTER TABLE page_versions FORCE ROW LEVEL SECURITY;');
    expect(up).toContain(
      "CREATE POLICY tenant_isolation ON page_versions FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);",
    );
    expect(up).toContain('GRANT SELECT, INSERT ON page_versions TO notnote_app;');
    expect((up.match(/\bGRANT\b/g) ?? []).length).toBe(1);
    expect(up).not.toContain('GRANT SELECT, INSERT, UPDATE');
    expect(up).not.toContain('GRANT ALL');
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    expect(down).toContain('DROP TABLE IF EXISTS page_versions;');
  });
});
