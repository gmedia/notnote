import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import { isPageCover, isPageIcon, reorderFavorites } from '../src/page-features';
import {
  LOCK_SUBTREE_ROWS_SQL,
  DELETE_SUBTREE_SQL,
  LIST_TRASH_SQL,
  TRASH_PAGES_SQL,
} from '../src/postgres-page-trash';
import {
  ALL_PAGES_SQL,
  CHAIN_GRANTS_CTE_SQL,
  PAGES_WITH_LEVELS_SQL,
  PAGE_ID_SQL,
} from '../src/postgres-page-access';
import { buildListRowsSql } from '../src/database-rows';
import type { WorkspacePageStore } from '../src/repository';
import { createApiServer } from '../src/server';
import {
  INVALID_COVERS,
  INVALID_ICONS,
  VALID_COVERS,
  VALID_ICONS,
  runPageFeatureCases,
  type FeatureCall,
} from './page-feature-cases';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function serve(store: WorkspacePageStore): Promise<FeatureCall> {
  const server = createApiServer({ store });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  return async (user, method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: { authorization: `Bearer stub:${user}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, json: text === '' ? null : (JSON.parse(text) as unknown) };
  };
}

describe('page features over HTTP with the in-memory store', () => {
  it('tells the shared story', async () => {
    let time = Date.parse('2026-01-01T00:00:00.000Z');
    const store = createInMemoryWorkspacePageStore({ now: () => new Date((time += 1_000)) });
    await runPageFeatureCases(
      await serve(store),
      { owner: randomUUID(), member: randomUUID(), outsider: randomUUID() },
      (actual, expected, label) => expect(actual, label).toEqual(expected),
    );
  });

  it('refuses the page of a row and hides it with its parent', async () => {
    const [ws, owner, reader] = [randomUUID(), randomUUID(), randomUUID()];
    const [folder, row, below] = [randomUUID(), randomUUID(), randomUUID()];
    const store = createInMemoryWorkspacePageStore({
      workspaces: [{ id: ws, name: 'W', slug: 'w', memberIds: [owner, reader] }],
      pages: [
        { id: folder, workspaceId: ws, title: 'Folder', kind: 'page' },
        { id: row, workspaceId: ws, title: 'Row', parentId: folder, kind: 'database_row' },
        { id: below, workspaceId: ws, title: 'Below', parentId: row, kind: 'page' },
      ],
      grants: [{ workspaceId: ws, pageId: folder, userId: reader, level: 'read' }],
    });
    const call = await serve(store);
    const refused = await call(owner, 'POST', `/v1/pages/${row}/trash`);
    expect(refused).toMatchObject({
      status: 409,
      json: { error: { code: 'row_page_not_trashable' } },
    });
    expect((await call(reader, 'POST', `/v1/pages/${row}/trash`)).status).toBe(403);
    expect((await call(owner, 'POST', `/v1/pages/${folder}/trash`)).status).toBe(204);
    expect((await call(owner, 'GET', `/v1/workspaces/${ws}/pages`)).json).toEqual([]);
    expect((await call(owner, 'POST', `/v1/pages/${folder}/restore`)).status).toBe(200);
    expect(await store.listPages(owner, ws)).toHaveLength(3);
  });

  it('answers 404 for a store without these methods', async () => {
    const full = createInMemoryWorkspacePageStore();
    const { listWorkspaces, createWorkspace, listPages, createPage, updatePage, deletePage } = full;
    const call = await serve({
      listWorkspaces,
      createWorkspace,
      listPages,
      createPage,
      updatePage,
      deletePage,
    });
    const [ws, page] = [randomUUID(), randomUUID()];
    for (const [method, path, body] of [
      ['POST', `/v1/pages/${page}/trash`],
      ['POST', `/v1/pages/${page}/restore`],
      ['DELETE', `/v1/pages/${page}?permanent=true`],
      ['GET', `/v1/workspaces/${ws}/trash`],
      ['GET', `/v1/workspaces/${ws}/favorites`],
      ['PUT', `/v1/workspaces/${ws}/favorites/${page}`],
      ['PUT', `/v1/workspaces/${ws}/favorites-order`, { pageIds: [] }],
    ] as const)
      expect((await call(randomUUID(), method, path, body)).status, path).toBe(404);
  });
});

describe('page feature rules', () => {
  it('accepts one emoji and http URLs only', () => {
    for (const icon of [null, ...VALID_ICONS]) expect(isPageIcon(icon), String(icon)).toBe(true);
    for (const icon of INVALID_ICONS) expect(isPageIcon(icon), JSON.stringify(icon)).toBe(false);
    for (const cover of [null, ...VALID_COVERS]) expect(isPageCover(cover)).toBe(true);
    for (const cover of INVALID_COVERS)
      expect(isPageCover(cover), JSON.stringify(cover)).toBe(false);
    expect(VALID_COVERS.at(-1)).toHaveLength(2_000);
  });

  it('keeps hidden favorites in their place when the visible ones change order', () => {
    const visible = new Set(['a', 'c', 'e', 'not a favorite']);
    expect(reorderFavorites(['a', 'b', 'c', 'd', 'e'], visible, ['e', 'a', 'c'])).toEqual([
      'e',
      'b',
      'a',
      'd',
      'c',
    ]);
    for (const wanted of [['a', 'c'], ['a', 'c', 'e', 'b'], ['a', 'c', 'b'], []])
      expect(() => reorderFavorites(['a', 'b', 'c', 'd', 'e'], visible, wanted)).toThrow(
        'pageIds must contain exactly all visible favorites',
      );
  });

  it('uses the shared condition in every query that finds pages, with bound values only', () => {
    const rows = buildListRowsSql(randomUUID(), randomUUID(), {}, randomUUID()).sql;
    for (const sql of [
      ALL_PAGES_SQL,
      PAGE_ID_SQL,
      PAGES_WITH_LEVELS_SQL,
      CHAIN_GRANTS_CTE_SQL,
      TRASH_PAGES_SQL,
      rows,
    ])
      expect(sql).toContain('trash_root_id IS NULL');
    for (const sql of [LIST_TRASH_SQL, DELETE_SUBTREE_SQL, LOCK_SUBTREE_ROWS_SQL])
      expect(sql).toContain('workspace_id = $1');
  });
});
