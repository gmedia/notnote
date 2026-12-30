-- The foreign keys lock pages and users against writes for a moment. Without a limit, one long
-- transaction there would make every later change wait behind this file.
-- When it fails, nothing has changed: run it again.
SET LOCAL lock_timeout = '5s';

CREATE TABLE comment_threads (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  page_id uuid NOT NULL,
  -- The order on the page. Times can be equal, and paging needs an order without ties.
  position integer NOT NULL,
  -- The mark in the text, and the text it was on. The mark can disappear, so nothing here refers to it.
  anchor_id text,
  anchor_quote text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by uuid,
  CONSTRAINT comment_threads_pkey PRIMARY KEY (workspace_id, id),
  CONSTRAINT comment_threads_position_uq UNIQUE (workspace_id, page_id, position),
  CONSTRAINT comment_threads_position_check CHECK (position > 0),
  CONSTRAINT comment_threads_anchor_check CHECK ((anchor_id IS NULL) = (anchor_quote IS NULL)),
  CONSTRAINT comment_threads_anchor_id_check CHECK (anchor_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  CONSTRAINT comment_threads_anchor_quote_check CHECK (char_length(anchor_quote) BETWEEN 1 AND 500),
  CONSTRAINT comment_threads_resolver_check CHECK (resolved_by IS NULL OR resolved_at IS NOT NULL),
  CONSTRAINT comment_threads_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT comment_threads_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT comment_threads_resolved_by_fk FOREIGN KEY (resolved_by) REFERENCES users (id) ON DELETE SET NULL
);

CREATE TABLE comments (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL,
  -- 1 is the comment that opened the thread, everything else is a reply.
  position integer NOT NULL,
  -- A user, not a member: a comment stays when its author leaves the workspace.
  author_id uuid,
  body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  edited_at timestamptz,
  deleted_at timestamptz,
  CONSTRAINT comments_pkey PRIMARY KEY (workspace_id, id),
  CONSTRAINT comments_position_uq UNIQUE (workspace_id, thread_id, position),
  CONSTRAINT comments_position_check CHECK (position > 0),
  CONSTRAINT comments_body_array_check CHECK (jsonb_typeof(body) = 'array'),
  -- Only the first comment leaves an empty place, and that keeps neither text nor author.
  CONSTRAINT comments_deleted_check CHECK (deleted_at IS NULL OR (position = 1 AND body = '[]'::jsonb AND author_id IS NULL AND edited_at IS NULL)),
  CONSTRAINT comments_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT comments_thread_fk FOREIGN KEY (workspace_id, thread_id) REFERENCES comment_threads (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT comments_author_fk FOREIGN KEY (author_id) REFERENCES users (id) ON DELETE SET NULL
);

-- An entry holds only IDs. Title, text and names are read together with the access to the page, so
-- nothing has to be cleaned up when access ends.
CREATE TABLE comment_notifications (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  comment_id uuid NOT NULL,
  kind text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  CONSTRAINT comment_notifications_pkey PRIMARY KEY (workspace_id, id),
  CONSTRAINT comment_notifications_once_uq UNIQUE (workspace_id, comment_id, user_id),
  CONSTRAINT comment_notifications_kind_check CHECK (kind IN ('mention', 'reply')),
  CONSTRAINT comment_notifications_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT comment_notifications_comment_fk FOREIGN KEY (workspace_id, comment_id) REFERENCES comments (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT comment_notifications_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

-- The unique constraints above serve the foreign keys to page, thread and comment. These start with
-- the user, so each serves the foreign key to users as well as a query for one user.
CREATE INDEX comment_threads_resolved_by_idx ON comment_threads (resolved_by, workspace_id) WHERE resolved_by IS NOT NULL;
CREATE INDEX comments_author_idx ON comments (author_id, workspace_id) WHERE author_id IS NOT NULL;
CREATE INDEX comment_notifications_inbox_idx ON comment_notifications (user_id, workspace_id, created_at, id);
CREATE INDEX comment_notifications_unread_idx ON comment_notifications (user_id, workspace_id) WHERE read_at IS NULL;

ALTER TABLE comment_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE comment_threads FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON comment_threads FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE comments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON comments FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE comment_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE comment_notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON comment_notifications FOR ALL USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid);

-- The policy on users shows notnote_app only current members, but old comments keep the name of
-- somebody who left. A wider policy would also open the e-mail address and change every other query
-- on users. This gives the name alone, and only of members and of people who wrote or resolved here.
CREATE FUNCTION comment_user_names(user_ids uuid[]) RETURNS TABLE (user_id uuid, display_name text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT u.id, u.display_name
  FROM public.users u
  CROSS JOIN (SELECT NULLIF(current_setting('app.workspace_id', true), '')::uuid AS id) w
  WHERE u.id = ANY (user_ids) AND (
    EXISTS (SELECT 1 FROM public.memberships m WHERE m.workspace_id = w.id AND m.user_id = u.id)
    OR EXISTS (SELECT 1 FROM public.comments c WHERE c.workspace_id = w.id AND c.author_id = u.id)
    OR EXISTS (SELECT 1 FROM public.comment_threads t WHERE t.workspace_id = w.id AND t.resolved_by = u.id)
  )
$$;
REVOKE ALL ON FUNCTION comment_user_names(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION comment_user_names(uuid[]) TO notnote_app;

REVOKE ALL ON comment_threads, comments, comment_notifications FROM notnote_app;
GRANT SELECT, DELETE ON comment_threads, comments, comment_notifications TO notnote_app;
GRANT INSERT (workspace_id, page_id, position, anchor_id, anchor_quote) ON comment_threads TO notnote_app;
GRANT UPDATE (resolved_at, resolved_by) ON comment_threads TO notnote_app;
GRANT INSERT (workspace_id, thread_id, position, author_id, body) ON comments TO notnote_app;
GRANT UPDATE (author_id, body, edited_at, deleted_at) ON comments TO notnote_app;
GRANT INSERT (workspace_id, user_id, comment_id, kind) ON comment_notifications TO notnote_app;
GRANT UPDATE (read_at) ON comment_notifications TO notnote_app;
