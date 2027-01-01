import type { PageDto, SearchPageDto } from './types.js';

const RESULT_LIMIT = 50;

/**
 * The search of the API leaves database rows out. The page list has them, with the same access
 * rules, and it is the only other way to a row now that the tree does not show them.
 */
export async function searchWithRows(
  searchPages: () => Promise<readonly SearchPageDto[]>,
  listPages: () => Promise<readonly PageDto[]>,
  query: string,
): Promise<readonly SearchPageDto[]> {
  const needle = query.trim().toLowerCase();
  const [found, all] = await Promise.all([
    searchPages(),
    // Without the list the pages are still found.
    listPages().catch((): readonly PageDto[] => []),
  ]);
  const known = new Set(found.map((page) => page.id));
  const rows = all.filter(
    (page) =>
      page.kind === 'database_row' &&
      !known.has(page.id) &&
      page.title.toLowerCase().includes(needle),
  );
  return [...found, ...rows].slice(0, RESULT_LIMIT);
}
