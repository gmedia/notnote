-- The foreign keys lock pages, workspaces and users for a moment. Without this, one long transaction
-- on them would make every later request wait behind this file. When it fails, nothing has changed:
-- run it again.
SET LOCAL lock_timeout = '5s';

-- A file of one page. The bytes are in the object storage, under a key made of the two IDs only.
CREATE TABLE files (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  page_id uuid NOT NULL,
  uploaded_by uuid,
  name text NOT NULL,
  -- The row exists before the first byte is stored, so no object is ever without a trace here.
  state text NOT NULL DEFAULT 'uploading',
  -- What the server measured, never what the client said. NULL while the upload runs.
  media_type text,
  size bigint,
  sha256 text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CONSTRAINT files_pkey PRIMARY KEY (workspace_id, id),
  CONSTRAINT files_name_check CHECK (char_length(name) BETWEEN 1 AND 255),
  CONSTRAINT files_state_check CHECK (state IN ('uploading', 'ready')),
  CONSTRAINT files_size_check CHECK (size >= 0),
  CONSTRAINT files_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT files_ready_check CHECK ((state = 'ready') = (num_nulls(media_type, size, sha256, completed_at) = 0)),
  CONSTRAINT files_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT files_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT files_uploaded_by_fk FOREIGN KEY (uploaded_by) REFERENCES users (id) ON DELETE SET NULL
);

CREATE INDEX files_page_idx ON files (workspace_id, page_id);
CREATE INDEX files_uploaded_by_idx ON files (uploaded_by) WHERE uploaded_by IS NOT NULL;
CREATE INDEX files_uploading_idx ON files (created_at) WHERE state = 'uploading';

-- Objects that nobody needs any more. It has no foreign key, because it must outlive the workspace.
CREATE TABLE file_deletions (
  workspace_id uuid NOT NULL,
  file_id uuid NOT NULL,
  run_after timestamptz NOT NULL,
  CONSTRAINT file_deletions_pkey PRIMARY KEY (workspace_id, file_id)
);

CREATE INDEX file_deletions_run_after_idx ON file_deletions (run_after);

-- A trigger and not the API, because most files go with the cascade of their page. So no way to
-- delete a page can forget its objects, and both happen in one transaction.
CREATE FUNCTION queue_file_deletion() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO public.file_deletions (workspace_id, file_id, run_after)
  VALUES (
    OLD.workspace_id,
    OLD.id,
    -- An upload that still runs could store its object after the deletion. The API ends every upload
    -- long before this hour is over.
    CASE WHEN OLD.state = 'uploading' THEN OLD.created_at + interval '1 hour' ELSE now() END
  )
  ON CONFLICT (workspace_id, file_id) DO NOTHING;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION queue_file_deletion() FROM PUBLIC;

CREATE TRIGGER files_queue_deletion AFTER DELETE ON files FOR EACH ROW EXECUTE FUNCTION queue_file_deletion();

ALTER TABLE files ENABLE ROW LEVEL SECURITY;
ALTER TABLE files FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON files FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE file_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE file_deletions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON file_deletions FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

REVOKE ALL ON files, file_deletions FROM notnote_app;
GRANT SELECT, DELETE ON files TO notnote_app;
GRANT INSERT (workspace_id, id, page_id, uploaded_by, name) ON files TO notnote_app;
GRANT UPDATE (state, media_type, size, sha256, completed_at) ON files TO notnote_app;
GRANT SELECT, DELETE ON file_deletions TO notnote_app;
GRANT UPDATE (run_after) ON file_deletions TO notnote_app;
