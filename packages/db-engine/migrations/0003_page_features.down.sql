SET LOCAL lock_timeout = '5s';

-- Pages in the trash become normal pages again; nothing is deleted except icons, covers and favorites.
DROP TABLE IF EXISTS page_favorites;
DROP INDEX IF EXISTS grants_page_idx;
ALTER TABLE pages
  DROP CONSTRAINT IF EXISTS pages_trashed_by_fk,
  DROP CONSTRAINT IF EXISTS pages_trash_root_fk,
  DROP CONSTRAINT IF EXISTS pages_trash_author_check,
  DROP CONSTRAINT IF EXISTS pages_trash_entry_check,
  DROP COLUMN IF EXISTS trashed_by,
  DROP COLUMN IF EXISTS trashed_at,
  DROP COLUMN IF EXISTS trash_root_id,
  DROP COLUMN IF EXISTS cover,
  DROP COLUMN IF EXISTS icon;
