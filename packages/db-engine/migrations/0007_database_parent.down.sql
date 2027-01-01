SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS databases_parent_page_idx;
ALTER TABLE databases DROP CONSTRAINT IF EXISTS databases_parent_page_fk;
ALTER TABLE databases DROP COLUMN IF EXISTS parent_page_id;
