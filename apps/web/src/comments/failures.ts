import { ApiClientError, formatRequestError } from '../api.js';

/** The page, or the workspace, is gone for this user. */
export function isPageGone(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    (error.code === 'page_not_found' || error.code === 'workspace_not_found')
  );
}

export function isForbidden(error: unknown): boolean {
  return error instanceof ApiClientError && error.status === 403 && error.code === 'forbidden';
}

/** The refused member of a `mention_not_allowed` answer, which names its ID. */
export function refusedMention(error: unknown): string | null {
  if (!(error instanceof ApiClientError) || error.code !== 'mention_not_allowed') return null;
  return (
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(error.message)?.[0] ?? null
  );
}

/** What the user reads below the text that was not sent. */
export function commentErrorMessage(error: unknown, nameOf: (userId: string) => string): string {
  if (isForbidden(error)) return 'Not sent. You can no longer comment on this page.';
  if (isPageGone(error)) return 'Not sent. The page is in the trash or closed to you.';
  const refused = refusedMention(error);
  if (refused !== null) {
    return `Not sent. ${nameOf(refused)} cannot be mentioned: they have no access to this page.`;
  }
  if (error instanceof ApiClientError) {
    switch (error.code) {
      case 'thread_resolved':
        return 'Not sent. This thread was resolved. Reopen it to reply.';
      case 'thread_not_found':
      case 'comment_not_found':
        return 'Not sent. The comment it belongs to was deleted.';
      case 'network_error':
        return 'No answer from the API. Check whether it arrived before you send again.';
      default:
        return `Not sent. ${error.message}`;
    }
  }
  return `Not sent. ${formatRequestError(error)}`;
}
