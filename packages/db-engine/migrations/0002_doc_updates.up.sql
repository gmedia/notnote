CREATE TABLE doc_updates (
  workspace_id uuid NOT NULL,
  page_id uuid NOT NULL,
  seq bigint NOT NULL,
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

CREATE FUNCTION assign_doc_update_seq() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  high_water bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(NEW.workspace_id::text), hashtext(NEW.page_id::text));
  SELECT COALESCE(max(seq), 0) INTO high_water FROM public.doc_updates WHERE workspace_id = NEW.workspace_id AND page_id = NEW.page_id;
  IF NEW.seq IS NULL THEN
    NEW.seq := high_water + 1;
  ELSIF NEW.seq <= high_water THEN
    RAISE EXCEPTION 'doc_updates.seq % must exceed per-page high-water mark %', NEW.seq, high_water USING ERRCODE = '22000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION prevent_doc_update_seq_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.seq IS DISTINCT FROM OLD.seq THEN
    RAISE EXCEPTION 'doc_updates.seq is immutable' USING ERRCODE = '22000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION reject_multi_row_doc_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  row_count bigint;
BEGIN
  SELECT count(*) INTO row_count FROM new_rows;
  IF row_count > 1 THEN
    RAISE EXCEPTION 'doc_updates requires single-row INSERT statements, got % rows', row_count USING ERRCODE = '22000';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER doc_updates_assign_seq BEFORE INSERT ON doc_updates FOR EACH ROW EXECUTE FUNCTION assign_doc_update_seq();
CREATE TRIGGER doc_updates_prevent_seq_update BEFORE UPDATE ON doc_updates FOR EACH ROW EXECUTE FUNCTION prevent_doc_update_seq_update();
CREATE TRIGGER doc_updates_reject_multi_row AFTER INSERT ON doc_updates REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION reject_multi_row_doc_update();

ALTER TABLE doc_updates ENABLE ROW LEVEL SECURITY;
ALTER TABLE doc_updates FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON doc_updates FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE page_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON page_snapshots FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

GRANT SELECT ON doc_updates TO notnote_app;
REVOKE INSERT ON public.doc_updates FROM notnote_app;
GRANT INSERT (workspace_id, page_id, update, created_at) ON public.doc_updates TO notnote_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON page_snapshots TO notnote_app;
