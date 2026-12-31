import type { PageGrantItem } from '../grant-client.js';

/**
 * The members without access to a page. `chain` is the page and then its parents, the nearest first:
 * the nearest grant of a member counts, as in the API. Only a manager may read grants; for everybody
 * else nobody is left out, and the API refuses such a mention.
 */
export async function findDeniedMembers(
  chain: readonly string[],
  listGrants: (pageId: string) => Promise<readonly PageGrantItem[]>,
): Promise<ReadonlySet<string>> {
  const [page, ...parents] = chain;
  if (page === undefined) return new Set();
  const own = await listGrants(page).catch(() => null);
  if (own === null) return new Set();
  const inherited = await Promise.all(parents.map((id) => listGrants(id).catch(() => [])));
  const levels = new Map<string, string>();
  for (const { userId, level } of [own, ...inherited].flat()) {
    if (!levels.has(userId)) levels.set(userId, level);
  }
  return new Set([...levels].flatMap(([userId, level]) => (level === 'none' ? [userId] : [])));
}
