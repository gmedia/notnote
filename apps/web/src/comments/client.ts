import { ApiClientError, isValidStubSubject, parseErrorMessage } from '../api.js';
import { withTimeout } from '../page-content-sync.js';
import { parseCount, parseInbox, parseMembers, parseThreadList } from './parse.js';
import type {
  CommentAnchor,
  CommentPartInput,
  CommentThread,
  InboxEntry,
  Member,
} from './types.js';

export interface CommentClientOptions {
  readonly workspaceId: string;
  readonly subject: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

/** Without a limit, one request that hangs would end the polling and keep a comment in "Sending". */
export const COMMENT_TIMEOUT_MS = 15_000;

/** A thread that does not exist. Asking to reopen it tells whether the user may comment. */
const NO_THREAD = '00000000-0000-4000-8000-000000000000';

export type CommentClient = ReturnType<typeof createCommentClient>;

export function createCommentClient(options: CommentClientOptions) {
  const { subject, workspaceId } = options;
  if (!isValidStubSubject(subject)) throw new Error('Invalid stub subject');
  const base = (options.baseUrl ?? '').replace(/\/+$/, '');
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const root = `${base}/v1/workspaces/${encodeURIComponent(workspaceId)}`;
  const threadsPath = (pageId: string): string =>
    `${root}/pages/${encodeURIComponent(pageId)}/threads`;
  const threadPath = (pageId: string, threadId: string): string =>
    `${threadsPath(pageId)}/${encodeURIComponent(threadId)}`;

  const request = async (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer stub:${subject}`,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    try {
      return await withTimeout(options.timeoutMs ?? COMMENT_TIMEOUT_MS, async (expired) => {
        const res = await fetchImpl(url, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: signal === undefined ? expired : AbortSignal.any([signal, expired]),
        });
        if (!res.ok) {
          const failure = await parseErrorMessage(res);
          throw new ApiClientError(failure.message, res.status, failure.code);
        }
        return res.status === 204 ? null : ((await res.json()) as unknown);
      });
    } catch (error) {
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError('Could not reach the API', 0, 'network_error');
    }
  };

  return {
    /** All threads of the page, also resolved ones. A long thread comes in several answers. */
    async listThreads(pageId: string, signal?: AbortSignal): Promise<readonly CommentThread[]> {
      const threads = new Map<string, CommentThread>();
      let cursor: string | null = null;
      do {
        const query: string =
          cursor === null ? '?state=all' : `?state=all&cursor=${encodeURIComponent(cursor)}`;
        const answer = parseThreadList(
          await request('GET', `${threadsPath(pageId)}${query}`, undefined, signal),
        );
        for (const thread of answer.threads) {
          const known = threads.get(thread.id);
          threads.set(
            thread.id,
            known === undefined
              ? thread
              : { ...thread, comments: [...known.comments, ...thread.comments] },
          );
        }
        if (answer.nextCursor !== null && answer.nextCursor === cursor) {
          throw new Error('The comment cursor did not advance');
        }
        cursor = answer.nextCursor;
      } while (cursor !== null);
      return [...threads.values()];
    },
    /**
     * The API has no route that tells the level of the caller. Reopening a thread that does not exist
     * changes nothing and is refused before the thread is looked up, so `false` means read only.
     */
    async mayComment(pageId: string, signal?: AbortSignal): Promise<boolean> {
      try {
        await request('POST', `${threadPath(pageId, NO_THREAD)}/reopen`, undefined, signal);
        return true;
      } catch (error) {
        if (!(error instanceof ApiClientError)) throw error;
        if (error.code === 'thread_not_found') return true;
        if (error.status === 403) return false;
        throw error;
      }
    },
    async createThread(
      pageId: string,
      parts: readonly CommentPartInput[],
      anchor: CommentAnchor | null,
    ): Promise<void> {
      await request('POST', threadsPath(pageId), { parts, anchor });
    },
    async reply(
      pageId: string,
      threadId: string,
      parts: readonly CommentPartInput[],
    ): Promise<void> {
      await request('POST', `${threadPath(pageId, threadId)}/comments`, { parts });
    },
    async editComment(
      pageId: string,
      threadId: string,
      commentId: string,
      parts: readonly CommentPartInput[],
    ): Promise<void> {
      const url = `${threadPath(pageId, threadId)}/comments/${encodeURIComponent(commentId)}`;
      await request('PATCH', url, { parts });
    },
    async deleteComment(pageId: string, threadId: string, commentId: string): Promise<void> {
      const url = `${threadPath(pageId, threadId)}/comments/${encodeURIComponent(commentId)}`;
      await request('DELETE', url);
    },
    async setResolved(pageId: string, threadId: string, resolved: boolean): Promise<void> {
      await request('POST', `${threadPath(pageId, threadId)}/${resolved ? 'resolve' : 'reopen'}`);
    },
    async listMembers(signal?: AbortSignal): Promise<readonly Member[]> {
      return parseMembers(await request('GET', `${root}/members`, undefined, signal));
    },
    async listInbox(
      cursor: string | null,
      signal?: AbortSignal,
    ): Promise<{ readonly entries: readonly InboxEntry[]; readonly nextCursor: string | null }> {
      const query = cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`;
      return parseInbox(await request('GET', `${root}/inbox${query}`, undefined, signal));
    },
    async countUnread(signal?: AbortSignal): Promise<number> {
      return parseCount(await request('GET', `${root}/inbox/unread-count`, undefined, signal));
    },
    async markRead(notificationId: string): Promise<void> {
      await request('POST', `${root}/inbox/${encodeURIComponent(notificationId)}/read`);
    },
    async markAllRead(): Promise<void> {
      await request('POST', `${root}/inbox/read`);
    },
  };
}
