-- The foreign key locks pages for a moment. Without this, one long transaction on pages would make
-- every later request wait behind this file. When it fails, nothing has changed: run it again.
SET LOCAL lock_timeout = '5s';

-- A database can sit inside a page. NULL keeps it at the workspace root. The column list on the
-- foreign key keeps workspace_id, which is NOT NULL, when the page is permanently deleted.
ALTER TABLE databases
  ADD COLUMN parent_page_id uuid,
  ADD CONSTRAINT databases_parent_page_fk FOREIGN KEY (workspace_id, parent_page_id) REFERENCES pages (workspace_id, id) ON DELETE SET NULL (parent_page_id);

CREATE INDEX databases_parent_page_idx ON databases (workspace_id, parent_page_id) WHERE parent_page_id IS NOT NULL;
