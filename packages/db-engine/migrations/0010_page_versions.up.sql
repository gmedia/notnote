-- The foreign keys lock pages, workspaces and users for a moment. Without a limit, one long
-- transaction there would make every later change wait behind this file. When it fails, nothing
-- has changed: run it again.
SET LOCAL lock_timeout = '5s';

CREATE TABLE page_versions (
  workspace_id uuid NOT NULL,
  page_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  version bigint NOT NULL,
  snapshot bytea NOT NULL,
  sha256 text NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT page_versions_pkey PRIMARY KEY (workspace_id, id),
  CONSTRAINT page_versions_version_key UNIQUE (workspace_id, page_id, version),
  CONSTRAINT page_versions_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT page_versions_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT page_versions_created_by_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT page_versions_version_check CHECK (version > 0),
  CONSTRAINT page_versions_snapshot_size_check CHECK (octet_length(snapshot) BETWEEN 1 AND 1048576),
  CONSTRAINT page_versions_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$')
);

CREATE INDEX page_versions_page_idx ON page_versions (workspace_id, page_id, version DESC);

ALTER TABLE page_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON page_versions FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

GRANT SELECT, INSERT ON page_versions TO notnote_app;
