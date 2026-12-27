import type { Pool } from 'pg';

const DIRECTORY_LOCK_SQL = 'SELECT pg_advisory_xact_lock($1, $2)';
const DIRECTORY_LOCK_KEYS: readonly [number, number] = [712901, 173];

export const API_DIRECTORY_UP_SQL = `
CREATE TABLE IF NOT EXISTS api_membership_directory (
  workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX IF NOT EXISTS api_membership_directory_user_idx
  ON api_membership_directory (user_id);

CREATE TABLE IF NOT EXISTS api_page_directory (
  workspace_id uuid NOT NULL,
  page_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, page_id),
  CONSTRAINT api_page_directory_page_fk
    FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS api_page_directory_page_idx
  ON api_page_directory (page_id);

CREATE OR REPLACE FUNCTION api_directory_sync_membership() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'UPDATE' THEN
    DELETE FROM api_membership_directory
    WHERE workspace_id = OLD.workspace_id AND user_id = OLD.user_id;
  END IF;
  IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
    INSERT INTO api_membership_directory (workspace_id, user_id)
    VALUES (NEW.workspace_id, NEW.user_id)
    ON CONFLICT (workspace_id, user_id) DO NOTHING;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION api_directory_sync_page() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'UPDATE' THEN
    DELETE FROM api_page_directory
    WHERE workspace_id = OLD.workspace_id AND page_id = OLD.id;
  END IF;
  IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
    INSERT INTO api_page_directory (workspace_id, page_id)
    VALUES (NEW.workspace_id, NEW.id)
    ON CONFLICT (workspace_id, page_id) DO NOTHING;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS api_directory_memberships_sync ON memberships;
CREATE TRIGGER api_directory_memberships_sync
  AFTER INSERT OR UPDATE OR DELETE ON memberships
  FOR EACH ROW EXECUTE FUNCTION api_directory_sync_membership();

DROP TRIGGER IF EXISTS api_directory_pages_sync ON pages;
CREATE TRIGGER api_directory_pages_sync
  AFTER INSERT OR UPDATE OR DELETE ON pages
  FOR EACH ROW EXECUTE FUNCTION api_directory_sync_page();

GRANT SELECT, INSERT, DELETE ON api_membership_directory TO notnote_app;
GRANT SELECT, INSERT, DELETE ON api_page_directory TO notnote_app;
GRANT EXECUTE ON FUNCTION api_directory_sync_membership() TO notnote_app;
GRANT EXECUTE ON FUNCTION api_directory_sync_page() TO notnote_app;

INSERT INTO api_membership_directory (workspace_id, user_id)
SELECT workspace_id, user_id FROM memberships
ON CONFLICT (workspace_id, user_id) DO NOTHING;

INSERT INTO api_page_directory (workspace_id, page_id)
SELECT workspace_id, id FROM pages
ON CONFLICT (workspace_id, page_id) DO NOTHING;
`;

export const API_DIRECTORY_DOWN_SQL = `
DROP TRIGGER IF EXISTS api_directory_pages_sync ON pages;
DROP TRIGGER IF EXISTS api_directory_memberships_sync ON memberships;
DROP FUNCTION IF EXISTS api_directory_sync_page();
DROP FUNCTION IF EXISTS api_directory_sync_membership();
DROP TABLE IF EXISTS api_page_directory;
DROP TABLE IF EXISTS api_membership_directory;
`;

async function runDirectoryScript(pool: Pool, sql: string): Promise<void> {
  const client = await pool.connect();
  let destroyClient = false;
  try {
    await client.query('BEGIN');
    await client.query(DIRECTORY_LOCK_SQL, [...DIRECTORY_LOCK_KEYS]);
    await client.query(sql);
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      destroyClient = true;
    }
    throw error;
  } finally {
    client.release(destroyClient);
  }
}

export function applyApiDirectorySetup(pool: Pool): Promise<void> {
  return runDirectoryScript(pool, API_DIRECTORY_UP_SQL);
}

export function rollbackApiDirectorySetup(pool: Pool): Promise<void> {
  return runDirectoryScript(pool, API_DIRECTORY_DOWN_SQL);
}
