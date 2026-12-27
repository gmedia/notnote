CREATE TABLE IF NOT EXISTS schema_migrations (
  version text PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  oidc_subject text NOT NULL UNIQUE,
  display_name text NOT NULL,
  email text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS memberships (
  workspace_id uuid NOT NULL,
  user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT memberships_pkey PRIMARY KEY (workspace_id, user_id),
  CONSTRAINT memberships_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT memberships_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS groups (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT groups_pkey PRIMARY KEY (workspace_id, id),
  CONSTRAINT groups_workspace_name_uq UNIQUE (workspace_id, name),
  CONSTRAINT groups_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS pages (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  parent_id uuid,
  title text NOT NULL DEFAULT '',
  kind text NOT NULL DEFAULT 'page',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pages_pkey PRIMARY KEY (workspace_id, id),
  CONSTRAINT pages_kind_check CHECK (kind IN ('page', 'database_row')),
  CONSTRAINT pages_parent_not_self_check CHECK (parent_id IS NULL OR parent_id <> id),
  CONSTRAINT pages_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT pages_parent_fk FOREIGN KEY (workspace_id, parent_id) REFERENCES pages (workspace_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS page_ancestors (
  workspace_id uuid NOT NULL,
  page_id uuid NOT NULL,
  ancestor_id uuid NOT NULL,
  depth integer NOT NULL,
  CONSTRAINT page_ancestors_pkey PRIMARY KEY (workspace_id, page_id, ancestor_id),
  CONSTRAINT page_ancestors_depth_uq UNIQUE (workspace_id, page_id, depth),
  CONSTRAINT page_ancestors_depth_check CHECK (depth > 0),
  CONSTRAINT page_ancestors_not_self_check CHECK (page_id <> ancestor_id),
  CONSTRAINT page_ancestors_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT page_ancestors_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT page_ancestors_ancestor_fk FOREIGN KEY (workspace_id, ancestor_id) REFERENCES pages (workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS blocks (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  page_id uuid NOT NULL,
  parent_block_id uuid,
  type text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  content jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT blocks_pkey PRIMARY KEY (workspace_id, id),
  CONSTRAINT blocks_position_check CHECK (position >= 0),
  CONSTRAINT blocks_content_object_check CHECK (jsonb_typeof(content) = 'object'),
  CONSTRAINT blocks_parent_not_self_check CHECK (parent_block_id IS NULL OR parent_block_id <> id),
  CONSTRAINT blocks_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT blocks_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT blocks_parent_fk FOREIGN KEY (workspace_id, parent_block_id) REFERENCES blocks (workspace_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS databases (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  title text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT databases_pkey PRIMARY KEY (workspace_id, id),
  CONSTRAINT databases_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS data_sources (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  database_id uuid NOT NULL,
  title text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT data_sources_pkey PRIMARY KEY (workspace_id, id),
  CONSTRAINT data_sources_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT data_sources_database_fk FOREIGN KEY (workspace_id, database_id) REFERENCES databases (workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS properties (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  data_source_id uuid NOT NULL,
  name text NOT NULL,
  type text NOT NULL,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT properties_pkey PRIMARY KEY (workspace_id, id),
  CONSTRAINT properties_ds_name_uq UNIQUE (workspace_id, data_source_id, name),
  CONSTRAINT properties_config_object_check CHECK (jsonb_typeof(config) = 'object'),
  CONSTRAINT properties_position_check CHECK (position >= 0),
  CONSTRAINT properties_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT properties_data_source_fk FOREIGN KEY (workspace_id, data_source_id) REFERENCES data_sources (workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS rows (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  data_source_id uuid NOT NULL,
  page_id uuid NOT NULL,
  values jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rows_pkey PRIMARY KEY (workspace_id, id),
  CONSTRAINT rows_page_uq UNIQUE (workspace_id, page_id),
  CONSTRAINT rows_values_object_check CHECK (jsonb_typeof(values) = 'object'),
  CONSTRAINT rows_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT rows_data_source_fk FOREIGN KEY (workspace_id, data_source_id) REFERENCES data_sources (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT rows_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS relations (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  source_row_id uuid NOT NULL,
  target_row_id uuid NOT NULL,
  position integer NOT NULL DEFAULT 0,
  CONSTRAINT relations_pkey PRIMARY KEY (workspace_id, id),
  CONSTRAINT relations_edge_uq UNIQUE (workspace_id, property_id, source_row_id, target_row_id),
  CONSTRAINT relations_position_check CHECK (position >= 0),
  CONSTRAINT relations_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT relations_property_fk FOREIGN KEY (workspace_id, property_id) REFERENCES properties (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT relations_source_row_fk FOREIGN KEY (workspace_id, source_row_id) REFERENCES rows (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT relations_target_row_fk FOREIGN KEY (workspace_id, target_row_id) REFERENCES rows (workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS views (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  data_source_id uuid NOT NULL,
  name text NOT NULL,
  config jsonb NOT NULL DEFAULT '{"filters":[],"sorts":[]}'::jsonb,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT views_pkey PRIMARY KEY (workspace_id, id),
  CONSTRAINT views_config_object_check CHECK (jsonb_typeof(config) = 'object'),
  CONSTRAINT views_position_check CHECK (position >= 0),
  CONSTRAINT views_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT views_data_source_fk FOREIGN KEY (workspace_id, data_source_id) REFERENCES data_sources (workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS grants (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  page_id uuid,
  database_id uuid,
  user_id uuid,
  group_id uuid,
  level text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT grants_pkey PRIMARY KEY (workspace_id, id),
  CONSTRAINT grants_level_check CHECK (level IN ('none', 'read', 'comment', 'edit', 'manage')),
  CONSTRAINT grants_target_xor_check CHECK ((page_id IS NOT NULL)::int + (database_id IS NOT NULL)::int = 1),
  CONSTRAINT grants_subject_xor_check CHECK ((user_id IS NOT NULL)::int + (group_id IS NOT NULL)::int = 1),
  CONSTRAINT grants_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT grants_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT grants_database_fk FOREIGN KEY (workspace_id, database_id) REFERENCES databases (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT grants_group_fk FOREIGN KEY (workspace_id, group_id) REFERENCES groups (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT grants_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS pages_parent_idx ON pages (workspace_id, parent_id);
CREATE INDEX IF NOT EXISTS page_ancestors_ancestor_idx ON page_ancestors (workspace_id, ancestor_id);
CREATE INDEX IF NOT EXISTS blocks_page_position_idx ON blocks (workspace_id, page_id, position);
CREATE INDEX IF NOT EXISTS blocks_parent_idx ON blocks (workspace_id, parent_block_id) WHERE parent_block_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS data_sources_database_idx ON data_sources (workspace_id, database_id);
CREATE INDEX IF NOT EXISTS rows_data_source_idx ON rows (workspace_id, data_source_id);
CREATE INDEX IF NOT EXISTS relations_source_row_idx ON relations (workspace_id, source_row_id);
CREATE INDEX IF NOT EXISTS relations_target_row_idx ON relations (workspace_id, target_row_id);
CREATE INDEX IF NOT EXISTS views_data_source_idx ON views (workspace_id, data_source_id);
CREATE UNIQUE INDEX IF NOT EXISTS grants_page_user_uq ON grants (workspace_id, page_id, user_id) WHERE page_id IS NOT NULL AND user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS grants_database_user_uq ON grants (workspace_id, database_id, user_id) WHERE database_id IS NOT NULL AND user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS grants_page_group_uq ON grants (workspace_id, page_id, group_id) WHERE page_id IS NOT NULL AND group_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS grants_database_group_uq ON grants (workspace_id, database_id, group_id) WHERE database_id IS NOT NULL AND group_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS grants_group_idx ON grants (workspace_id, group_id) WHERE group_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS grants_user_id_idx ON grants (user_id) WHERE user_id IS NOT NULL;

ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON memberships FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE groups FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON groups FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE pages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON pages FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE page_ancestors ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_ancestors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON page_ancestors FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE blocks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON blocks FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE databases ENABLE ROW LEVEL SECURITY;
ALTER TABLE databases FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON databases FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE data_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE data_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON data_sources FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE properties ENABLE ROW LEVEL SECURITY;
ALTER TABLE properties FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON properties FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rows FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE relations ENABLE ROW LEVEL SECURITY;
ALTER TABLE relations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON relations FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE views ENABLE ROW LEVEL SECURITY;
ALTER TABLE views FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON views FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON grants FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspaces FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON workspaces FOR ALL USING (id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_member_visibility ON users FOR SELECT USING (EXISTS (SELECT 1 FROM memberships WHERE memberships.user_id = users.id AND memberships.workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid));

GRANT USAGE ON SCHEMA public TO notnote_app;
GRANT SELECT ON users TO notnote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON workspaces TO notnote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON memberships TO notnote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON groups TO notnote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON pages TO notnote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON page_ancestors TO notnote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON blocks TO notnote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON databases TO notnote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON data_sources TO notnote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON properties TO notnote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON rows TO notnote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON relations TO notnote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON views TO notnote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON grants TO notnote_app;
