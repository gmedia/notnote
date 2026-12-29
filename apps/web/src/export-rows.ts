import { ApiClientError } from './api.js';
import type { DatabaseRowDto, DatabaseRowsPage, RowsPageRequest } from './database-client.js';
import { ROWS_PAGE_SIZE } from './rows-paging.js';

/**
 * Loads page after page and returns every row once, or `null` after a cancel. Pages are not a
 * snapshot: a row added between two requests can push a known row onto the next page.
 */
export async function loadAllRows(
  loadPage: (page: RowsPageRequest) => Promise<DatabaseRowsPage>,
  signal: AbortSignal,
  onProgress: (rowCount: number) => void,
): Promise<readonly DatabaseRowDto[] | null> {
  const byId = new Map<string, DatabaseRowDto>();
  let offset: number | null = 0;
  while (offset !== null) {
    const page: DatabaseRowsPage = await loadPage({ limit: ROWS_PAGE_SIZE, offset });
    if (signal.aborted) return null;
    if (page.nextOffset !== null && page.nextOffset <= offset) {
      throw new ApiClientError('The API returned an invalid next page', 200, 'invalid_response');
    }
    for (const row of page.rows) {
      if (!byId.has(row.id)) byId.set(row.id, row);
    }
    onProgress(byId.size);
    offset = page.nextOffset;
  }
  return [...byId.values()];
}
