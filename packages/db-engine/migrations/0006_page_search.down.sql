SET LOCAL lock_timeout = '5s';

ALTER TABLE pages DROP COLUMN IF EXISTS search_text;
