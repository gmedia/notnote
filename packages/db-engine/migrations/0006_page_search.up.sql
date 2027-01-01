-- The plain text of a page, derived from its content by the API for search.
SET LOCAL lock_timeout = '5s';

ALTER TABLE pages ADD COLUMN search_text text NOT NULL DEFAULT '';
