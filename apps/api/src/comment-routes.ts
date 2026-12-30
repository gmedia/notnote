import { NotNoteError } from '@notnote/shared';
import {
  parseCommentBody,
  parseCreateThreadBody,
  parseInboxQuery,
  parseThreadQuery,
  type CommentStore,
  type InboxTarget,
} from './comments.js';

const PAGE = '/v1/workspaces/([^/]+)/pages/([^/]+)/threads';
const INBOX = '/v1/workspaces/([^/]+)/inbox';
const ROUTES = [
  { name: 'threads', path: PAGE, methods: ['GET', 'POST'] },
  { name: 'resolve', path: `${PAGE}/([^/]+)/resolve`, methods: ['POST'] },
  { name: 'reopen', path: `${PAGE}/([^/]+)/reopen`, methods: ['POST'] },
  { name: 'replies', path: `${PAGE}/([^/]+)/comments`, methods: ['POST'] },
  { name: 'comment', path: `${PAGE}/([^/]+)/comments/([^/]+)`, methods: ['PATCH', 'DELETE'] },
  { name: 'inbox', path: INBOX, methods: ['GET'] },
  { name: 'unreadCount', path: `${INBOX}/unread-count`, methods: ['GET'] },
  { name: 'readAll', path: `${INBOX}/read`, methods: ['POST'] },
  { name: 'readOne', path: `${INBOX}/([^/]+)/read`, methods: ['POST'] },
] as const;
const PATTERNS = ROUTES.map(({ path }) => new RegExp(`^${path}$`));

export interface CommentRoute {
  readonly name: (typeof ROUTES)[number]['name'];
  readonly methods: readonly string[];
  /** The path parameters as they were sent. */
  readonly params: readonly string[];
}

export function matchCommentRoute(pathname: string): CommentRoute | null {
  for (const [index, { name, methods }] of ROUTES.entries()) {
    const match = PATTERNS[index]?.exec(pathname);
    if (match) return { name, methods, params: match.slice(1) };
  }
  return null;
}

/** What the server does for these routes as for all others. */
export interface CommentRequest {
  readonly userId: string;
  readonly method: string;
  readonly searchParams: URLSearchParams;
  /** Decodes a path parameter to a lowercase UUID or throws with this code. */
  decodeId(raw: string, code: string): string;
  readBody(): Promise<unknown>;
  ignoreBody(): void;
}
export interface CommentReply {
  readonly status: 200 | 201 | 204;
  readonly json?: unknown;
}

export async function answerCommentRoute(
  store: CommentStore | undefined,
  { name, params }: CommentRoute,
  request: CommentRequest,
): Promise<CommentReply> {
  const { userId, method, searchParams } = request;
  const id = (index: number, code: string): string => request.decodeId(params[index] ?? '', code);
  const takesBody =
    method === 'PATCH' || (method === 'POST' && (name === 'threads' || name === 'replies'));
  if (!takesBody) request.ignoreBody();
  const inbox: InboxTarget = { userId, workspaceId: id(0, 'invalid_workspace_id') };

  if (name === 'inbox' || name === 'unreadCount' || name === 'readAll' || name === 'readOne') {
    const entryId = name === 'readOne' ? id(1, 'invalid_notification_id') : '';
    if (store === undefined) throw new NotNoteError('workspace_not_found', 'Workspace not found');
    switch (name) {
      case 'inbox':
        return { status: 200, json: await store.listInbox(inbox, parseInboxQuery(searchParams)) };
      case 'unreadCount':
        return { status: 200, json: { count: await store.countUnread(inbox) } };
      case 'readAll':
        await store.markAllRead(inbox);
        return { status: 204 };
      case 'readOne':
        await store.markRead(inbox, entryId);
        return { status: 204 };
    }
  }

  const page = { ...inbox, pageId: id(1, 'invalid_page_id') };
  const comments = (): CommentStore => {
    if (store === undefined) throw new NotNoteError('page_not_found', 'Page not found');
    return store;
  };
  if (name === 'threads') {
    if (method === 'GET')
      return {
        status: 200,
        json: await comments().listThreads(page, parseThreadQuery(searchParams)),
      };
    const input = parseCreateThreadBody(await request.readBody());
    return { status: 201, json: await comments().createThread(page, input) };
  }

  const thread = { ...page, threadId: id(2, 'invalid_thread_id') };
  switch (name) {
    case 'resolve':
    case 'reopen':
      return { status: 200, json: await comments().setResolved(thread, name === 'resolve') };
    case 'replies': {
      const parts = parseCommentBody(await request.readBody());
      return { status: 201, json: await comments().reply(thread, parts) };
    }
    case 'comment': {
      const target = { ...thread, commentId: id(3, 'invalid_comment_id') };
      if (method === 'DELETE') {
        await comments().deleteComment(target);
        return { status: 204 };
      }
      const parts = parseCommentBody(await request.readBody());
      return { status: 200, json: await comments().editComment(target, parts) };
    }
  }
}
