import { ApiClientError, formatRequestError } from './api.js';

export type TrashAction = 'trash' | 'restore' | 'delete';

const FAILED: Readonly<Record<TrashAction, string>> = {
  trash: 'The page was not moved to the trash.',
  restore: 'The page was not restored.',
  delete: 'The page was not deleted.',
};

/** The API gives one `forbidden` for both missing rights, so the text names both. */
const FORBIDDEN: Readonly<Record<TrashAction, string>> = {
  trash:
    'You need full access to this page, and edit access to every database inside it, to move it to the trash.',
  restore: 'You need full access to this page to restore it.',
  delete:
    'You need full access to every page inside, and edit access to every database inside, to delete it permanently.',
};

const BY_CODE: Readonly<Record<string, string>> = {
  row_page_not_trashable:
    'This is the page of a database row. Delete the row in its database instead.',
  page_not_found:
    'The page is no longer available. It may be in the trash already, or your access ended.',
  page_not_in_trash: 'The page is not in the trash any more. Someone else may have restored it.',
  manager_required: 'After this you would no longer have full access to the page.',
};

/** A sentence that says what did not happen and why. */
export function trashErrorMessage(action: TrashAction, error: unknown): string {
  const code = error instanceof ApiClientError ? error.code : null;
  const reason =
    code === 'forbidden' ? FORBIDDEN[action] : (BY_CODE[code ?? ''] ?? formatRequestError(error));
  return `${FAILED[action]} ${reason}`;
}
