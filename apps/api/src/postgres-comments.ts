import { livePageSql, withWorkspaceTransaction } from '@notnote/db-engine';
import { atLeast, type AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';
import {
  MAX_PAGE_THREADS,
  commentNotFound,
  mentionNotAllowed,
  mentionedUserIds,
  newMentions,
  threadLimitReached,
  threadNotFound,
  threadResolved,
  toThreadList,
  type CommentPartInput,
  type CommentStore,
  type CommentTarget,
  type CommentThreadDto,
  type NotificationKind,
  type PageTarget,
  type ThreadTarget,
} from './comments.js';
import { effectivePageAccess } from './page-grants.js';
import {
  COMMENT_COLUMNS_SQL,
  loadNames,
  peopleOf,
  toCommentDto,
  toIso,
  toPerson,
  type CommentRow,
  type Names,
} from './postgres-comment-rows.js';
import {
  chainGrantsInTx,
  chainGrantsSql,
  hasMembership,
  pageLevelOf,
  type ChainGrantRow,
} from './postgres-page-access.js';

/*
 * Every change locks in one order: workspace, page, thread, and then the comments and notifications of
 * that thread. The first two are shared with other commenters. A change of the tree or of grants takes
 * the workspace exclusively, so the access that is read after these locks stays true until the commit.
 */
export const SHARE_WORKSPACE_FOR_COMMENTS_SQL =
  'SELECT id FROM workspaces WHERE id = $1 FOR KEY SHARE';
/** What the foreign keys take later anyway, but then after the thread and so in the wrong order. */
export const SHARE_PAGE_SQL = `SELECT id FROM pages WHERE workspace_id = $1 AND id = $2 AND ${livePageSql('pages')} FOR KEY SHARE`;
/** New threads of one page run one at a time, for their number and their order. Replies do not wait. */
export const LOCK_PAGE_THREADS_SQL = `SELECT id FROM pages WHERE workspace_id = $1 AND id = $2 AND ${livePageSql('pages')} FOR NO KEY UPDATE`;
export const LOCK_THREAD_SQL =
  'SELECT resolved_at IS NOT NULL AS resolved FROM comment_threads WHERE workspace_id = $1 AND page_id = $2 AND id = $3 FOR UPDATE';

const COUNT_COMMENTS_SQL =
  '(SELECT count(*)::int FROM comments n WHERE n.workspace_id = t.workspace_id AND n.thread_id = t.id)';
const THREAD_COLUMNS_SQL = `t.id AS thread_id, t.page_id, t.anchor_id, t.anchor_quote, t.created_at AS thread_created_at, t.resolved_at, t.resolved_by, ${COUNT_COMMENTS_SQL} AS comment_count`;
/**
 * A flat list of comments, so that a long thread is cut like everything else. `OFFSET 0` keeps the
 * count of a thread from being repeated for each of its comments.
 */
export const LIST_THREADS_SQL = `SELECT t.*, c.position AS comment_position, ${COMMENT_COLUMNS_SQL} FROM (SELECT t.workspace_id, t.position AS thread_position, ${THREAD_COLUMNS_SQL} FROM comment_threads t WHERE t.workspace_id = $1 AND t.page_id = $2 AND ($3::boolean IS NULL OR (t.resolved_at IS NOT NULL) = $3::boolean) AND t.position >= $4::int ORDER BY t.position ASC OFFSET 0) t JOIN comments c ON c.workspace_id = t.workspace_id AND c.thread_id = t.thread_id WHERE (t.thread_position, c.position) > ($4::int, $5::int) ORDER BY t.thread_position ASC, c.position ASC LIMIT $6::int`;
export const THREAD_SQL = `SELECT ${THREAD_COLUMNS_SQL} FROM comment_threads t WHERE t.workspace_id = $1 AND t.id = $2`;
export const PAGE_THREADS_SQL =
  'SELECT count(*)::int AS count, COALESCE(max(position), 0)::int + 1 AS next FROM comment_threads WHERE workspace_id = $1 AND page_id = $2';
export const INSERT_THREAD_SQL =
  'INSERT INTO comment_threads (workspace_id, page_id, position, anchor_id, anchor_quote) VALUES ($1, $2, $3, $4, $5) RETURNING id';
/** The lock on the thread, or a thread that nobody else can see yet, keeps the position free. */
export const INSERT_COMMENT_SQL = `INSERT INTO comments AS c (workspace_id, thread_id, position, author_id, body) SELECT $1::uuid, $2::uuid, COALESCE(max(o.position), 0) + 1, $3::uuid, $4::jsonb FROM comments o WHERE o.workspace_id = $1::uuid AND o.thread_id = $2::uuid RETURNING ${COMMENT_COLUMNS_SQL}`;
export const COMMENT_SQL = `SELECT c.position AS comment_position, ${COMMENT_COLUMNS_SQL} FROM comments c WHERE c.workspace_id = $1 AND c.thread_id = $2 AND c.id = $3 AND c.deleted_at IS NULL`;
export const EDIT_COMMENT_SQL = `UPDATE comments c SET body = $3::jsonb, edited_at = now() WHERE c.workspace_id = $1 AND c.id = $2 RETURNING ${COMMENT_COLUMNS_SQL}`;
export const OTHER_COMMENTS_SQL =
  'SELECT 1 FROM comments WHERE workspace_id = $1 AND thread_id = $2 AND id <> $3 AND deleted_at IS NULL LIMIT 1';
export const DELETE_THREAD_SQL = 'DELETE FROM comment_threads WHERE workspace_id = $1 AND id = $2';
export const DELETE_COMMENT_SQL = 'DELETE FROM comments WHERE workspace_id = $1 AND id = $2';
export const EMPTY_COMMENT_SQL =
  "UPDATE comments SET body = '[]'::jsonb, author_id = NULL, edited_at = NULL, deleted_at = now() WHERE workspace_id = $1 AND id = $2";
export const FORGET_COMMENT_SQL =
  'DELETE FROM comment_notifications WHERE workspace_id = $1 AND comment_id = $2';
/** A second request changes nothing, so the first person and time stay. */
export const RESOLVE_THREAD_SQL =
  'UPDATE comment_threads SET resolved_at = now(), resolved_by = $3 WHERE workspace_id = $1 AND id = $2 AND resolved_at IS NULL';
export const REOPEN_THREAD_SQL =
  'UPDATE comment_threads SET resolved_at = NULL, resolved_by = NULL WHERE workspace_id = $1 AND id = $2';
/** Members only. A participant without access gets the entry too, and sees it when access returns. */
export const PARTICIPANTS_SQL =
  'SELECT DISTINCT c.author_id AS user_id FROM comments c JOIN memberships m ON m.workspace_id = c.workspace_id AND m.user_id = c.author_id WHERE c.workspace_id = $1 AND c.thread_id = $2';
export const NOTIFY_SQL =
  'INSERT INTO comment_notifications (workspace_id, user_id, comment_id, kind) SELECT $1::uuid, r.user_id, $2::uuid, $3::text FROM unnest($4::uuid[]) AS r (user_id) ON CONFLICT (workspace_id, comment_id, user_id) DO NOTHING';
/** The access of each wanted member to the page; everybody else gives no row. */
export const MENTIONED_LEVELS_SQL = `SELECT m.user_id, (SELECT json_agg(chain) FROM (${chainGrantsSql('$2', 'm.user_id')}) chain) AS page_chain FROM memberships m WHERE m.workspace_id = $1 AND m.user_id = ANY($3::uuid[])`;

type ThreadRow = {
  thread_id: string;
  page_id: string;
  anchor_id: string | null;
  anchor_quote: string | null;
  thread_created_at: Date;
  resolved_at: Date | null;
  resolved_by: string | null;
  comment_count: number;
};
type ListRow = ThreadRow & CommentRow & { thread_position: number; comment_position: number };
type MentionedRow = { user_id: string; page_chain: readonly ChainGrantRow[] | null };

function toThreadDto(row: ThreadRow, names: Names): CommentThreadDto {
  const { anchor_id: id, anchor_quote: quote } = row;
  return {
    id: row.thread_id,
    pageId: row.page_id,
    anchor: id === null || quote === null ? null : { id, quote },
    createdAt: toIso(row.thread_created_at),
    resolvedAt: row.resolved_at === null ? null : toIso(row.resolved_at),
    resolvedBy: row.resolved_by === null ? null : toPerson(row.resolved_by, names),
    commentCount: row.comment_count,
  };
}
function onlyRow<T>(rows: readonly T[]): T {
  const [row] = rows;
  if (row === undefined) throw new Error('A comment statement returned no row');
  return row;
}
const forbidden = (): NotNoteError => new NotNoteError('forbidden', 'Forbidden');

/** The level of the caller on the page. A denied page and one in the trash look like a missing one. */
async function requirePage(
  client: PoolClient,
  { workspaceId, pageId, userId }: PageTarget,
  required: AccessLevel,
): Promise<AccessLevel> {
  const { grantsByPageId, pageIdChain } = await chainGrantsInTx(
    client,
    workspaceId,
    pageId,
    userId,
  );
  const level = effectivePageAccess(grantsByPageId, pageIdChain, userId);
  if (pageIdChain.length === 0 || level === 'none')
    throw new NotNoteError('page_not_found', 'Page not found');
  if (!atLeast(level, required)) throw forbidden();
  return level;
}
async function requireMentionable(
  client: PoolClient,
  { workspaceId, pageId }: PageTarget,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  const { rows } = await client.query<MentionedRow>(MENTIONED_LEVELS_SQL, [
    workspaceId,
    pageId,
    ids,
  ]);
  const allowed = new Set(
    rows
      .filter(
        ({ page_chain: chain, user_id: id }) =>
          chain !== null && atLeast(pageLevelOf(chain, id), 'read'),
      )
      .map((row) => row.user_id),
  );
  const refused = ids.find((id) => !allowed.has(id));
  if (refused !== undefined) throw mentionNotAllowed(refused);
}
async function notify(
  client: PoolClient,
  { workspaceId, userId }: PageTarget,
  commentId: string,
  recipients: Readonly<Partial<Record<NotificationKind, readonly string[]>>>,
): Promise<void> {
  // Mentions come first: somebody who is mentioned in a reply gets that one entry.
  for (const kind of ['mention', 'reply'] as const) {
    const others = (recipients[kind] ?? []).filter((id) => id !== userId);
    if (others.length > 0) await client.query(NOTIFY_SQL, [workspaceId, commentId, kind, others]);
  }
}
async function addComment(
  client: PoolClient,
  { workspaceId, userId }: PageTarget,
  threadId: string,
  parts: readonly CommentPartInput[],
): Promise<CommentRow> {
  const params = [workspaceId, threadId, userId, JSON.stringify(parts)];
  return onlyRow((await client.query<CommentRow>(INSERT_COMMENT_SQL, params)).rows);
}
async function lockThread(
  client: PoolClient,
  { workspaceId, pageId, threadId }: ThreadTarget,
): Promise<{ readonly resolved: boolean }> {
  const params = [workspaceId, pageId, threadId];
  const [thread] = (await client.query<{ resolved: boolean }>(LOCK_THREAD_SQL, params)).rows;
  if (thread === undefined) throw threadNotFound();
  return thread;
}
async function requireComment(
  client: PoolClient,
  { workspaceId, threadId, commentId }: CommentTarget,
): Promise<CommentRow & { readonly comment_position: number }> {
  const params = [workspaceId, threadId, commentId];
  const { rows } = await client.query<CommentRow & { comment_position: number }>(
    COMMENT_SQL,
    params,
  );
  const [comment] = rows;
  if (comment === undefined) throw commentNotFound();
  return comment;
}

type ThreadMethods = Pick<
  CommentStore,
  'listThreads' | 'createThread' | 'setResolved' | 'reply' | 'editComment' | 'deleteComment'
>;

export function createPostgresComments(pool: Pool): ThreadMethods {
  async function inWorkspace<T>(
    { userId, workspaceId }: PageTarget,
    run: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    return withWorkspaceTransaction(pool, workspaceId, async (client) => {
      if (!(await hasMembership(client, workspaceId, userId)))
        throw new NotNoteError('workspace_not_found', 'Workspace not found');
      return run(client);
    });
  }
  /** Runs `change` with the locks on workspace and page, for a caller who may comment on the page. */
  async function changePage<T>(
    target: PageTarget,
    lockPageSql: string,
    change: (client: PoolClient, level: AccessLevel) => Promise<T>,
  ): Promise<T> {
    return inWorkspace(target, async (client) => {
      await client.query(SHARE_WORKSPACE_FOR_COMMENTS_SQL, [target.workspaceId]);
      await client.query(lockPageSql, [target.workspaceId, target.pageId]);
      return change(client, await requirePage(client, target, 'comment'));
    });
  }

  return {
    async listThreads(target, { state, limit, after }) {
      const { workspaceId, pageId } = target;
      return inWorkspace(target, async (client) => {
        await requirePage(client, target, 'read');
        const { rows } = await client.query<ListRow>(LIST_THREADS_SQL, [
          workspaceId,
          pageId,
          state === 'all' ? null : state === 'resolved',
          after?.thread ?? 0,
          after?.comment ?? 0,
          limit + 1,
        ]);
        const names = await loadNames(
          client,
          rows.flatMap((row) => [...peopleOf(row), row.resolved_by]),
        );
        const items = rows.map((row) => ({
          thread: toThreadDto(row, names),
          comment: toCommentDto(row, names),
          cursor: { thread: row.thread_position, comment: row.comment_position },
        }));
        return toThreadList(items, limit);
      });
    },

    async createThread(target, { parts, anchor }) {
      const { workspaceId, pageId } = target;
      return changePage(target, LOCK_PAGE_THREADS_SQL, async (client) => {
        const mentions = [...mentionedUserIds(parts)];
        await requireMentionable(client, target, mentions);
        const onPage = onlyRow(
          (
            await client.query<{ count: number; next: number }>(PAGE_THREADS_SQL, [
              workspaceId,
              pageId,
            ])
          ).rows,
        );
        if (onPage.count >= MAX_PAGE_THREADS) throw threadLimitReached();
        const inserted = await client.query<{ id: string }>(INSERT_THREAD_SQL, [
          workspaceId,
          pageId,
          onPage.next,
          anchor?.id ?? null,
          anchor?.quote ?? null,
        ]);
        const { id } = onlyRow(inserted.rows);
        const comment = await addComment(client, target, id, parts);
        await notify(client, target, comment.id, { mention: mentions });
        const thread = onlyRow((await client.query<ThreadRow>(THREAD_SQL, [workspaceId, id])).rows);
        const names = await loadNames(client, peopleOf(comment));
        return { ...toThreadDto(thread, names), comments: [toCommentDto(comment, names)] };
      });
    },

    async setResolved(target, resolved) {
      const { workspaceId, threadId, userId } = target;
      return changePage(target, SHARE_PAGE_SQL, async (client) => {
        await lockThread(client, target);
        if (resolved) await client.query(RESOLVE_THREAD_SQL, [workspaceId, threadId, userId]);
        else await client.query(REOPEN_THREAD_SQL, [workspaceId, threadId]);
        const thread = onlyRow(
          (await client.query<ThreadRow>(THREAD_SQL, [workspaceId, threadId])).rows,
        );
        return toThreadDto(thread, await loadNames(client, [thread.resolved_by]));
      });
    },

    async reply(target, parts) {
      const { workspaceId, threadId } = target;
      return changePage(target, SHARE_PAGE_SQL, async (client) => {
        if ((await lockThread(client, target)).resolved) throw threadResolved();
        const mentions = [...mentionedUserIds(parts)];
        await requireMentionable(client, target, mentions);
        const participants = await client.query<{ user_id: string }>(PARTICIPANTS_SQL, [
          workspaceId,
          threadId,
        ]);
        const comment = await addComment(client, target, threadId, parts);
        const reply = participants.rows.map((row) => row.user_id);
        await notify(client, target, comment.id, { mention: mentions, reply });
        return toCommentDto(comment, await loadNames(client, peopleOf(comment)));
      });
    },

    async editComment(target, parts) {
      const { workspaceId, commentId, userId } = target;
      return changePage(target, SHARE_PAGE_SQL, async (client) => {
        await lockThread(client, target);
        const before = await requireComment(client, target);
        if (before.author_id !== userId) throw forbidden();
        const mention = newMentions(before.body, parts);
        await requireMentionable(client, target, mention);
        const params = [workspaceId, commentId, JSON.stringify(parts)];
        const comment = onlyRow((await client.query<CommentRow>(EDIT_COMMENT_SQL, params)).rows);
        await notify(client, target, commentId, { mention });
        return toCommentDto(comment, await loadNames(client, peopleOf(comment)));
      });
    },

    async deleteComment(target) {
      const { workspaceId, threadId, commentId, userId } = target;
      await changePage(target, SHARE_PAGE_SQL, async (client, level) => {
        await lockThread(client, target);
        const comment = await requireComment(client, target);
        if (comment.author_id !== userId && !atLeast(level, 'manage')) throw forbidden();
        const others = await client.query(OTHER_COMMENTS_SQL, [workspaceId, threadId, commentId]);
        if (others.rows.length === 0) {
          await client.query(DELETE_THREAD_SQL, [workspaceId, threadId]);
        } else if (comment.comment_position === 1) {
          await client.query(EMPTY_COMMENT_SQL, [workspaceId, commentId]);
          await client.query(FORGET_COMMENT_SQL, [workspaceId, commentId]);
        } else {
          await client.query(DELETE_COMMENT_SQL, [workspaceId, commentId]);
        }
      });
    },
  };
}
