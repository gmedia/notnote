import { livePageSql, withWorkspaceTransaction } from '@notnote/db-engine';
import { atLeast } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';
import {
  notificationNotFound,
  type CommentStore,
  type InboxEntryDto,
  type InboxTarget,
  type NotificationKind,
} from './comments.js';
import {
  COMMENT_COLUMNS_SQL,
  loadNames,
  peopleOf,
  toCommentDto,
  toIso,
  type CommentRow,
  type Names,
} from './postgres-comment-rows.js';
import {
  chainGrantsSql,
  hasMembership,
  pageLevelOf,
  type ChainGrantRow,
} from './postgres-page-access.js';

const ENTRIES_SQL =
  'comment_notifications n JOIN comments c ON c.workspace_id = n.workspace_id AND c.id = n.comment_id JOIN comment_threads t ON t.workspace_id = c.workspace_id AND t.id = c.thread_id';
const OWN_SQL = 'n.workspace_id = $1 AND n.user_id = $2';
const chainOfSql = (page: string): string =>
  `(SELECT json_agg(chain) FROM (${chainGrantsSql(page, '$2')}) chain) AS page_chain`;
/** The pages that the entries are about, with the access to each and the number of entries. */
const inboxPagesSql = (condition: string): string =>
  `SELECT seen.page_id, seen.entries, ${chainOfSql('seen.page_id')} FROM (SELECT t.page_id, count(*)::int AS entries FROM ${ENTRIES_SQL} WHERE ${OWN_SQL}${condition} GROUP BY t.page_id) seen`;
export const INBOX_PAGES_SQL = inboxPagesSql('');
export const UNREAD_PAGES_SQL = inboxPagesSql(' AND n.read_at IS NULL');
export const ENTRY_PAGE_SQL = inboxPagesSql(' AND n.id = $3');
/**
 * `$3` has the pages that were readable a moment ago, which keeps full answers full. The access is read
 * again here, in the statement that reads title and text, so a revocation in between shows nothing.
 */
export const LIST_INBOX_SQL = `SELECT n.id AS entry_id, n.kind, n.created_at AS entry_created_at, (extract(epoch FROM n.created_at) * 1000000)::bigint::text AS entry_micros, n.read_at, c.thread_id, ${COMMENT_COLUMNS_SQL}, p.id AS page_id, p.title, p.icon, ${chainOfSql('t.page_id')} FROM ${ENTRIES_SQL} JOIN pages p ON p.workspace_id = t.workspace_id AND p.id = t.page_id AND ${livePageSql('p')} WHERE ${OWN_SQL} AND t.page_id = ANY($3::uuid[]) AND ($4::bigint IS NULL OR (n.created_at, n.id) < ('epoch'::timestamptz + $4::bigint * interval '1 microsecond', $5::uuid)) ORDER BY n.created_at DESC, n.id DESC LIMIT $6::int`;
export const MARK_READ_SQL =
  'UPDATE comment_notifications SET read_at = now() WHERE workspace_id = $1 AND user_id = $2 AND id = $3 AND read_at IS NULL';
/**
 * Only entries that the reader can see. A hidden one is still unread when access returns. An entry that
 * is locked is being read or deleted already, and without waiting for it this can never deadlock.
 */
export const MARK_ALL_READ_SQL = `UPDATE comment_notifications SET read_at = now() WHERE workspace_id = $1 AND id IN (SELECT n.id FROM ${ENTRIES_SQL} WHERE ${OWN_SQL} AND n.read_at IS NULL AND t.page_id = ANY($3::uuid[]) FOR UPDATE OF n SKIP LOCKED)`;

type ChainRow = { page_id: string; page_chain: readonly ChainGrantRow[] | null };
type InboxPageRow = ChainRow & { entries: number };
type InboxRow = ChainRow &
  CommentRow & {
    entry_id: string;
    kind: NotificationKind;
    entry_created_at: Date;
    entry_micros: string;
    read_at: Date | null;
    thread_id: string;
    title: string;
    icon: string | null;
  };

/** Without a chain there is no page, and an empty chain would count as the default of every member. */
const isReadable = ({ page_chain: chain }: ChainRow, userId: string): boolean =>
  chain !== null && atLeast(pageLevelOf(chain, userId), 'read');

function toEntryDto(row: InboxRow, names: Names): InboxEntryDto {
  return {
    id: row.entry_id,
    kind: row.kind,
    createdAt: toIso(row.entry_created_at),
    readAt: row.read_at === null ? null : toIso(row.read_at),
    page: { id: row.page_id, title: row.title, icon: row.icon },
    threadId: row.thread_id,
    comment: toCommentDto(row, names),
  };
}

export function createPostgresInbox(
  pool: Pool,
): Pick<CommentStore, 'listInbox' | 'countUnread' | 'markRead' | 'markAllRead'> {
  async function inWorkspace<T>(
    { userId, workspaceId }: InboxTarget,
    run: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    return withWorkspaceTransaction(pool, workspaceId, async (client) => {
      if (!(await hasMembership(client, workspaceId, userId)))
        throw new NotNoteError('workspace_not_found', 'Workspace not found');
      return run(client);
    });
  }
  async function readablePages(
    client: PoolClient,
    sql: string,
    params: readonly [workspaceId: string, userId: string, entryId?: string],
  ): Promise<readonly InboxPageRow[]> {
    const { rows } = await client.query<InboxPageRow>(sql, [...params]);
    return rows.filter((row) => isReadable(row, params[1]));
  }

  return {
    async listInbox(target, { limit, after }) {
      const { workspaceId, userId } = target;
      return inWorkspace(target, async (client) => {
        const pages = await readablePages(client, INBOX_PAGES_SQL, [workspaceId, userId]);
        const { rows } = await client.query<InboxRow>(LIST_INBOX_SQL, [
          workspaceId,
          userId,
          pages.map((page) => page.page_id),
          after?.micros ?? null,
          after?.id ?? null,
          limit + 1,
        ]);
        const cut = rows.slice(0, limit);
        const shown = cut.filter((row) => isReadable(row, userId));
        const names = await loadNames(client, shown.flatMap(peopleOf));
        const last = rows.length > limit ? cut.at(-1) : undefined;
        return {
          entries: shown.map((row) => toEntryDto(row, names)),
          nextCursor: last === undefined ? null : `${last.entry_micros}.${last.entry_id}`,
        };
      });
    },

    async countUnread(target) {
      const { workspaceId, userId } = target;
      return inWorkspace(target, async (client) => {
        const pages = await readablePages(client, UNREAD_PAGES_SQL, [workspaceId, userId]);
        return pages.reduce((sum, page) => sum + page.entries, 0);
      });
    },

    async markRead(target, notificationId) {
      const { workspaceId, userId } = target;
      await inWorkspace(target, async (client) => {
        const params = [workspaceId, userId, notificationId] as const;
        if ((await readablePages(client, ENTRY_PAGE_SQL, params)).length === 0)
          throw notificationNotFound();
        await client.query(MARK_READ_SQL, [...params]);
      });
    },

    async markAllRead(target) {
      const { workspaceId, userId } = target;
      await inWorkspace(target, async (client) => {
        const pages = await readablePages(client, UNREAD_PAGES_SQL, [workspaceId, userId]);
        const pageIds = pages.map((page) => page.page_id);
        await client.query(MARK_ALL_READ_SQL, [workspaceId, userId, pageIds]);
      });
    },
  };
}
