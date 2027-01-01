import { describe, expect, it } from 'vitest';
import { placeDatabases } from '../src/database-placement.js';
import type { PageDto } from '../src/types.js';

const page = (id: string, kind: PageDto['kind'] = 'page'): PageDto => ({
  id,
  title: id,
  parentId: null,
  kind,
});
const root = { dataSourceId: 'root', title: 'Root' };
const inside = { dataSourceId: 'inside', title: 'Inside', parentId: 'p1' };

describe('placeDatabases', () => {
  it('splits the databases by the page that contains them', () => {
    expect(placeDatabases([inside, root], [page('p1')], false)).toEqual({
      inPages: [inside],
      atRoot: [root],
    });
  });

  it('keeps a database reachable at the top level when its page is not in the tree', () => {
    for (const pages of [[], [page('p2')], [page('p1', 'database_row')]]) {
      expect(placeDatabases([inside, root], pages, false)).toEqual({
        inPages: [],
        atRoot: [inside, root],
      });
    }
  });

  it('holds such a database back while the pages are still loading', () => {
    expect(placeDatabases([inside, root], [], true)).toEqual({ inPages: [], atRoot: [root] });
  });
});
