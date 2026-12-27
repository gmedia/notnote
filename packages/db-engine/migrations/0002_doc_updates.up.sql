CREATE TABLE doc_updates (
  workspace_id uuid NOT NULL,
  page_id uuid NOT NULL,
  seq bigserial NOT NULL,
  update bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT doc_updates_pkey PRIMARY KEY (workspace_id, page_id, seq),
  CONSTRAINT doc_updates_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT doc_updates_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE page_snapshots (
  workspace_id uuid NOT NULL,
  page_id uuid NOT NULL,
  object_key text NOT NULL,
  version bigint NOT NULL,
  sha256 text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT page_snapshots_pkey PRIMARY KEY (workspace_id, page_id),
  CONSTRAINT page_snapshots_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT page_snapshots_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id) ON DELETE CASCADE
);

ALTER TABLE doc_updates ENABLE ROW LEVEL SECURITY;
ALTER TABLE doc_updates FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON doc_updates FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE page_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON page_snapshots FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON doc_updates TO notnote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON page_snapshots TO notnote_app;
GRANT USAGE ON SEQUENCE doc_updates_seq_seq TO notnote_app;
