import { treePages } from './tree-model.js';
import type { PlacedDatabase } from './tree-model.js';
import type { PageDto } from './types.js';
import type { DatabaseChoice } from './use-database-nav.js';

export interface DatabasePlacement {
  readonly inPages: readonly PlacedDatabase[];
  readonly atRoot: readonly DatabaseChoice[];
}

/**
 * Splits the databases into those inside a page of the tree and those at the top level. The page list
 * can be newer than the database list, for example after a page went to the trash, so a database whose
 * page is not listed stays reachable at the top level. `arePagesLoading` holds it back instead, because
 * it would only show there until the pages are known.
 */
export function placeDatabases(
  databases: readonly DatabaseChoice[],
  pages: readonly PageDto[],
  arePagesLoading: boolean,
): DatabasePlacement {
  const pageIds = new Set(treePages(pages).map((page) => page.id));
  const inPages: PlacedDatabase[] = [];
  const atRoot: DatabaseChoice[] = [];
  for (const database of databases) {
    const { dataSourceId, title, parentId } = database;
    if (parentId === undefined) atRoot.push(database);
    else if (pageIds.has(parentId)) inPages.push({ dataSourceId, title, parentId });
    else if (!arePagesLoading) atRoot.push(database);
  }
  return { inPages, atRoot };
}
