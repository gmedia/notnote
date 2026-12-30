SET LOCAL lock_timeout = '5s';

-- This deletes every comment and every inbox. Pages and their content stay as they are.
DROP FUNCTION IF EXISTS comment_user_names(uuid[]);
DROP TABLE IF EXISTS comment_notifications;
DROP TABLE IF EXISTS comments;
DROP TABLE IF EXISTS comment_threads;
