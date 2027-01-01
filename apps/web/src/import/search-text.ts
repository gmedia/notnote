import type { EditorDocument } from '@notnote/editor';
import { searchTextOf } from '../search-text-client.js';
import type { NotionExportTarget } from './http-target.js';

/**
 * Makes the text of an imported page searchable. The page itself is complete without it, so a
 * failure is only returned as false; opening the page in the editor sends its text again.
 */
export async function indexImportedPage(
  target: Pick<NotionExportTarget, 'setSearchText'>,
  pageId: string,
  document: EditorDocument,
): Promise<boolean> {
  try {
    return (await target.setSearchText(pageId, searchTextOf(document))) === 'stored';
  } catch {
    return false;
  }
}
