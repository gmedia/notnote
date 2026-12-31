SET LOCAL lock_timeout = '5s';

-- The objects stay in the storage. Empty the bucket by hand if they are not needed any more.
DROP TABLE IF EXISTS files;
DROP TABLE IF EXISTS file_deletions;
DROP FUNCTION IF EXISTS queue_file_deletion();
