import {
  checkedId,
  cursorParam,
  isEmpty,
  isListOf,
  isRecord,
  limitParam,
  read,
  readCursorPages,
  write,
  type WorkspaceReadOptions,
  type WorkspaceWriteOptions,
  type SendRequest,
} from './api-call.js';
import { isComment, type Comment } from './comments.js';

export const NOTIFICATION_KINDS = ['mention', 'reply'] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export interface InboxPage {
  readonly id: string;
  readonly title: string;
  readonly icon: string | null;
}

interface InboxEntryBase {
  readonly id: string;
  readonly createdAt: string;
  readonly readAt: string | null;
  readonly page: InboxPage;
  readonly threadId: string;
  readonly comment: Comment;
}

export interface KnownInboxEntry extends InboxEntryBase {
  readonly kind: NotificationKind;
}

/** An entry of a kind that this version does not know yet; other fields are `unknown`. */
export type UnknownInboxEntry = InboxEntryBase &
  Readonly<Record<string, unknown>> & {
    readonly kind: string;
  };

export type InboxEntry = KnownInboxEntry | UnknownInboxEntry;

export interface InboxList {
  readonly entries: readonly InboxEntry[];
  /** Cursor of the API to pass as `cursor` of the next answer, or `null` on the last answer. */
  readonly nextCursor: string | null;
}

export interface InboxUnreadCount {
  readonly count: number;
}

export interface InboxListOptions extends WorkspaceReadOptions {
  /** Number of entries per answer, from 1 to 100 (50 by default on the API). */
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
}

/** Whether this version knows `entry.kind`. */
export function isKnownInboxEntry(entry: InboxEntry): entry is KnownInboxEntry {
  return NOTIFICATION_KINDS.some((kind) => kind === entry.kind);
}

export interface InboxApi {
  /** One answer of inbox entries, newest first. Entries of pages no longer readable are left out. */
  readonly list: (options: InboxListOptions) => Promise<InboxList>;
  /** Reads all answers one by one and yields every entry. Stops on a repeated cursor. Not a snapshot. */
  readonly allEntries: (options: InboxListOptions) => AsyncGenerator<InboxEntry, void, undefined>;
  readonly unreadCount: (options: WorkspaceReadOptions) => Promise<InboxUnreadCount>;
  readonly markRead: (notificationId: string, options: WorkspaceWriteOptions) => Promise<void>;
  /** Marks all entries that the caller can see now as read. */
  readonly markAllRead: (options: WorkspaceWriteOptions) => Promise<void>;
}

export function createInboxApi(send: SendRequest): InboxApi {
  return {
    async list(options) {
      return read(
        send,
        {
          name: 'inbox.list',
          path: inboxPath(options.workspaceId),
          query: { ...limitParam(options.limit, MAX_INBOX_LIMIT), ...cursorParam(options.cursor) },
          accepts: isInboxList,
        },
        options,
      );
    },
    async *allEntries(options) {
      const path = inboxPath(options.workspaceId);
      const query = { ...limitParam(options.limit, MAX_INBOX_LIMIT) };
      const pages = readCursorPages(
        options.cursor,
        (cursor) =>
          read(
            send,
            {
              name: 'inbox.allEntries',
              path,
              query: { ...query, ...cursorParam(cursor) },
              accepts: isInboxList,
            },
            options,
          ),
        options.signal,
      );
      for await (const page of pages) {
        for (const entry of page.entries) {
          options.signal?.throwIfAborted();
          yield entry;
        }
      }
    },
    async unreadCount(options) {
      return read(
        send,
        {
          name: 'inbox.unreadCount',
          path: `${inboxPath(options.workspaceId)}/unread-count`,
          accepts: isUnreadCount,
        },
        options,
      );
    },
    async markRead(notificationId, options) {
      const id = checkedId('notificationId', notificationId);
      return write(
        send,
        {
          name: 'inbox.markRead',
          method: 'POST',
          path: `${inboxPath(options.workspaceId)}/${id}/read`,
          accepts: isEmpty,
        },
        options,
      );
    },
    async markAllRead(options) {
      return write(
        send,
        {
          name: 'inbox.markAllRead',
          method: 'POST',
          path: `${inboxPath(options.workspaceId)}/read`,
          accepts: isEmpty,
        },
        options,
      );
    },
  };
}

const MAX_INBOX_LIMIT = 100;

function inboxPath(workspaceId: string): string {
  return `/v1/workspaces/${checkedId('workspaceId', workspaceId)}/inbox`;
}

function isInboxPage(value: unknown): value is InboxPage {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['title'] === 'string' &&
    (value['icon'] === null || typeof value['icon'] === 'string')
  );
}

function isInboxEntry(value: unknown): value is InboxEntry {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['kind'] === 'string' &&
    typeof value['createdAt'] === 'string' &&
    (value['readAt'] === null || typeof value['readAt'] === 'string') &&
    isInboxPage(value['page']) &&
    typeof value['threadId'] === 'string' &&
    isComment(value['comment'])
  );
}

function isInboxList(value: unknown): value is InboxList {
  return (
    isRecord(value) &&
    isListOf(value['entries'], isInboxEntry) &&
    (value['nextCursor'] === null || typeof value['nextCursor'] === 'string')
  );
}

function isUnreadCount(value: unknown): value is InboxUnreadCount {
  return isRecord(value) && Number.isSafeInteger(value['count']) && Number(value['count']) >= 0;
}
