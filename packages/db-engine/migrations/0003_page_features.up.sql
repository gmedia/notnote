-- Without this, one long transaction on pages would make every later page read wait behind this file.
-- When it fails, nothing has changed: run it again.
SET LOCAL lock_timeout = '5s';

-- Nullable columns without a default, so existing rows stay as they are and the table is not rewritten.
ALTER TABLE pages
  ADD COLUMN icon text,
  ADD COLUMN cover text,
  -- NULL: not in the trash. Otherwise the page whose deletion hid this one, or the page itself.
  -- Every page of a subtree carries it, so one column answers "is this page in the trash".
  ADD COLUMN trash_root_id uuid,
  ADD COLUMN trashed_at timestamptz,
  ADD COLUMN trashed_by uuid,
  ADD CONSTRAINT pages_icon_check CHECK (icon IS NULL OR octet_length(icon) BETWEEN 1 AND 32),
  ADD CONSTRAINT pages_cover_check CHECK (cover IS NULL OR char_length(cover) BETWEEN 1 AND 2000),
  -- Only the page that was put in the trash itself records when and by whom.
  ADD CONSTRAINT pages_trash_entry_check CHECK ((trash_root_id IS NOT DISTINCT FROM id) = (trashed_at IS NOT NULL)),
  ADD CONSTRAINT pages_trash_author_check CHECK (trashed_by IS NULL OR trashed_at IS NOT NULL),
  ADD CONSTRAINT pages_trash_root_fk FOREIGN KEY (workspace_id, trash_root_id) REFERENCES pages (workspace_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT pages_trashed_by_fk FOREIGN KEY (trashed_by) REFERENCES users (id) ON DELETE SET NULL;

CREATE INDEX pages_trash_idx ON pages (workspace_id, trash_root_id) WHERE trash_root_id IS NOT NULL;
-- For grants_page_fk: the unique indexes on page_id cover only user or only group grants, so each
-- deleted page would read all grants of the workspace.
CREATE INDEX grants_page_idx ON grants (workspace_id, page_id) WHERE page_id IS NOT NULL;

CREATE TABLE page_favorites (
  workspace_id uuid NOT NULL,
  user_id uuid NOT NULL,
  page_id uuid NOT NULL,
  position integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT page_favorites_pkey PRIMARY KEY (workspace_id, user_id, page_id),
  CONSTRAINT page_favorites_position_check CHECK (position >= 0),
  CONSTRAINT page_favorites_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT page_favorites_member_fk FOREIGN KEY (workspace_id, user_id) REFERENCES memberships (workspace_id, user_id) ON DELETE CASCADE,
  CONSTRAINT page_favorites_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX page_favorites_page_idx ON page_favorites (workspace_id, page_id);

ALTER TABLE page_favorites ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_favorites FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON page_favorites FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

REVOKE ALL ON page_favorites FROM notnote_app;
GRANT SELECT, DELETE ON page_favorites TO notnote_app;
GRANT INSERT (workspace_id, user_id, page_id, position) ON page_favorites TO notnote_app;
GRANT UPDATE (position) ON page_favorites TO notnote_app;
