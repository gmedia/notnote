import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AccessLevel } from '@notnote/permissions';
import type { Pool, PoolClient } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildListRowsSql,
  buildViewRowsSql,
  type DatabaseRowsStore,
  type RowValues,
} from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  createInMemoryWorkspacePageStore,
  type InMemoryPageSeed,
  type InMemoryStoreOptions,
} from '../src/in-memory-store';
import {
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  SELECT_ROW_FOR_UPDATE_SQL,
  SELECT_ROW_PAGE_FOR_UPDATE_SQL,
  SELECT_ROW_SQL,
  UPDATE_ROW_VALUES_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import {
  ADMIN_PAGE_WORKSPACE_SQL,
  ALL_PAGES_SQL,
  CHAIN_GRANTS_CTE_SQL,
  CHILD_PAGE_SQL,
  DELETE_PAGE_SQL,
  LOCK_WORKSPACE_SQL,
  MEMBERSHIP_SQL,
  PAGE_ID_SQL,
  SYNC_ROW_TITLE_VALUE_SQL,
  UPDATE_PAGE_SQL,
  UPSERT_PAGE_GRANT_SQL,
  createPostgresWorkspacePageStore,
  shouldEnforcePageGrants,
} from '../src/postgres-store';
import type { WorkspacePageStore } from '../src/repository';
import { createApiServer } from '../src/server';

const WS = '11111111-1111-4111-8111-111111111111';
const ANN = 'aaaaaaaa-0000-4000-8000-000000000001';
const BEN = 'bbbbbbbb-0000-4000-8000-000000000002';
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function serve(stores: {
  store?: WorkspacePageStore;
  databaseRowsStore?: DatabaseRowsStore;
}) {
  const server = createApiServer(stores);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  return async (user: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: { authorization: `Bearer stub:${user}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    const json: unknown = text === '' ? undefined : JSON.parse(text);
    const error = (json as { error?: { code?: string } | string } | undefined)?.error;
    return { status: res.status, json, code: typeof error === 'string' ? error : error?.code };
  };
}

const page = (id: string, parentId: string | null, title = 'P'): InMemoryPageSeed => ({
  id,
  workspaceId: WS,
  title,
  parentId,
  kind: 'page',
});
const pageStore = (options: InMemoryStoreOptions = {}) =>
  createInMemoryWorkspacePageStore({
    workspaces: [{ id: WS, name: 'W', slug: 'w', memberIds: [ANN, BEN] }],
    ...options,
  });
const pageGrant = (id: string, user: string) => `/v1/workspaces/${WS}/pages/${id}/grants/${user}`;

describe('length limits of new names', () => {
  it('accepts a page title of 500 characters and rejects 501 on create and rename', async () => {
    const call = await serve({ store: pageStore() });
    const pages = `/v1/workspaces/${WS}/pages`;
    const made = await call(ANN, 'POST', pages, { title: 'x'.repeat(500) });
    expect(made.status).toBe(201);
    const path = '/v1/pages/' + (made.json as { id: string }).id;
    expect((await call(ANN, 'PATCH', path, { title: 'y'.repeat(500) })).status).toBe(200);
    for (const [method, target] of [
      ['POST', pages],
      ['PATCH', path],
    ] as const) {
      const res = await call(ANN, method, target, { title: 'x'.repeat(501) });
      expect([res.status, res.code]).toEqual([400, 'invalid_body']);
    }
  });

  it('keeps a longer stored title readable, movable and deletable', async () => {
    const [long, folder] = [randomUUID(), randomUUID()];
    const title = 'x'.repeat(5_000);
    const store = pageStore({ pages: [page(long, null, title), page(folder, null)] });
    const call = await serve({ store });
    expect((await store.listPages(ANN, WS)).map((p) => p.title)).toContain(title);
    const moved = await call(ANN, 'PATCH', '/v1/pages/' + long, { parentId: folder });
    expect(moved.json).toMatchObject({ title, parentId: folder });
    expect((await call(ANN, 'DELETE', '/v1/pages/' + long)).status).toBe(204);
  });

  it('limits the workspace name to 200 and the slug to 100 characters', async () => {
    const call = await serve({ store: pageStore() });
    const create = (name: number, slug: number) =>
      call(ANN, 'POST', '/v1/workspaces', { name: 'n'.repeat(name), slug: 's'.repeat(slug) });
    expect((await create(200, 100)).status).toBe(201);
    for (const [name, slug] of [
      [201, 5],
      [5, 101],
    ] as const) {
      const res = await create(name, slug);
      expect([res.status, res.code]).toEqual([400, 'invalid_body']);
    }
  });

  it('applies the same limits in both stores before any query', async () => {
    const unused = { connect: () => Promise.reject(new Error('no query expected')) };
    const pool = unused as unknown as Pool;
    for (const store of [
      pageStore(),
      createPostgresWorkspacePageStore({ pool, adminPool: pool }),
    ]) {
      const long = 'x'.repeat(501);
      for (const attempt of [
        store.createPage(ANN, WS, { title: long }),
        store.createWorkspace(ANN, { name: 'x'.repeat(201), slug: 'a' }),
        store.createWorkspace(ANN, { name: 'a', slug: 'x'.repeat(101) }),
      ])
        await expect(attempt).rejects.toMatchObject({ code: 'invalid_body' });
    }
  });
});

describe('managers keep their own access', () => {
  it('refuses to give up manage on a page, also through the parent, and changes nothing', async () => {
    const [top, child] = [randomUUID(), randomUUID()];
    const store = pageStore({
      pages: [page(top, null), page(child, top)],
      grants: [
        { workspaceId: WS, pageId: top, userId: ANN, level: 'read' },
        { workspaceId: WS, pageId: child, userId: ANN, level: 'manage' },
      ],
    });
    const call = await serve({ store });
    const own = pageGrant(child, ANN);
    for (const level of ['none', 'read', 'comment', 'edit']) {
      const res = await call(ANN, 'PUT', own, { level });
      expect([res.status, res.code], level).toEqual([409, 'manager_required']);
    }
    const revoked = await call(ANN, 'DELETE', own);
    expect([revoked.status, revoked.code]).toEqual([409, 'manager_required']);
    expect(await store.pageAccessLevel?.(ANN, WS, child)).toBe('manage');

    expect((await call(ANN, 'PUT', own, { level: 'manage' })).status).toBe(200);
    expect((await call(BEN, 'PUT', own, { level: 'none' })).status).toBe(200);
    expect(await store.pageAccessLevel?.(ANN, WS, child)).toBe('none');
  });

  it('allows removing the own grant where manage is inherited', async () => {
    const id = randomUUID();
    const store = pageStore({ pages: [page(id, null)] });
    const call = await serve({ store });
    expect((await call(ANN, 'PUT', pageGrant(id, ANN), { level: 'manage' })).status).toBe(200);
    expect((await call(ANN, 'DELETE', pageGrant(id, ANN))).status).toBe(204);
    expect((await call(ANN, 'DELETE', pageGrant(id, ANN))).status).toBe(204);
  });

  it('applies the same rule to databases', async () => {
    const databaseRowsStore = createInMemoryDatabaseRowsStore({
      workspaces: [{ id: WS, memberIds: [ANN, BEN] }],
    });
    const { id } = await databaseRowsStore.createDatabase(ANN, WS, {
      title: 'D',
      properties: [{ name: 'Name', type: 'title' }],
    });
    const call = await serve({ databaseRowsStore });
    const own = `/v1/workspaces/${WS}/databases/${id}/grants/${ANN}`;
    const refused = await call(ANN, 'PUT', own, { level: 'edit' });
    expect([refused.status, refused.code]).toEqual([409, 'manager_required']);
    expect(await databaseRowsStore.listDatabaseGrants?.(ANN, WS, id)).toEqual([]);
    expect((await call(ANN, 'PUT', own, { level: 'manage' })).status).toBe(200);
    expect((await call(ANN, 'DELETE', own)).status).toBe(204);
    expect((await call(BEN, 'PUT', own, { level: 'read' })).status).toBe(200);
    expect((await call(ANN, 'PUT', own, { level: 'manage' })).status).toBe(403);
  });
});

describe('hidden parents', () => {
  it('returns parentId null when the caller may not see the parent', async () => {
    const [top, middle, child] = [randomUUID(), randomUUID(), randomUUID()];
    const store = pageStore({
      pages: [page(top, null), page(middle, top), page(child, middle)],
      grants: [
        { workspaceId: WS, pageId: top, userId: BEN, level: 'none' },
        { workspaceId: WS, pageId: child, userId: BEN, level: 'edit' },
      ],
    });
    const rename = async (user: string, body: object) =>
      (await (await serve({ store }))(user, 'PATCH', '/v1/pages/' + child, body)).json;
    expect(await rename(BEN, { title: 'b' })).toMatchObject({ title: 'b', parentId: null });
    expect(await rename(ANN, { title: 'a' })).toMatchObject({ title: 'a', parentId: middle });
    // The parent is still in place, so the null was only an answer and not a move.
    expect(await store.pageAccessLevel?.(ANN, WS, child)).toBe('manage');
    expect((await store.listPages(ANN, WS)).find((p) => p.id === child)?.parentId).toBe(middle);
  });
});

it('enforces page grants for every client unless a test opts out', () => {
  for (const client of [
    {},
    { connection: {} },
    { connection: { stream: { write: () => true } } },
  ]) {
    const fake = client as unknown as PoolClient;
    expect(shouldEnforcePageGrants(fake)).toBe(true);
    expect(shouldEnforcePageGrants(fake, undefined)).toBe(true);
    expect(shouldEnforcePageGrants(fake, true)).toBe(true);
    expect(shouldEnforcePageGrants(fake, false)).toBe(false);
  }
});

type Answers = Readonly<Record<string, readonly object[]>>;
function fakePool(answers: Answers) {
  const queries: { sql: string; params: readonly unknown[] }[] = [];
  const query = async (sql: string, params: readonly unknown[] = []) => {
    queries.push({ sql, params });
    return { rows: answers[sql] ?? [] };
  };
  const pool = { connect: async () => ({ query, release: () => undefined }), query };
  const ran = () => queries.map((q) => q.sql);
  return { pool: pool as unknown as Pool, queries, ran };
}
const levelOf = (id: string, level: AccessLevel | null, parents: readonly object[] = []) => [
  { page_id: id, depth: 0, level },
  ...parents,
];

describe('Postgres grant changes (fake pool)', () => {
  const id = randomUUID();
  const base: Answers = { [MEMBERSHIP_SQL]: [{}], [PAGE_ID_SQL]: [{ id }] };

  it('locks the workspace before reading the level of the caller', async () => {
    const f = fakePool({
      ...base,
      [CHAIN_GRANTS_CTE_SQL]: levelOf(id, 'manage'),
      [UPSERT_PAGE_GRANT_SQL]: [{ level: 'read' }],
    });
    const store = createPostgresWorkspacePageStore({ pool: f.pool, adminPool: f.pool });
    await store.putPageGrant?.(ANN, WS, id, BEN, 'read');
    await store.deletePageGrant?.(ANN, WS, id, BEN);
    const order = f.ran().filter((s) => s === LOCK_WORKSPACE_SQL || s === CHAIN_GRANTS_CTE_SQL);
    const once = [LOCK_WORKSPACE_SQL, CHAIN_GRANTS_CTE_SQL];
    expect(order).toEqual([...once, ...once]);
  });

  it('rolls back when the caller would lose manage', async () => {
    const f = fakePool({ ...base, [CHAIN_GRANTS_CTE_SQL]: levelOf(id, 'manage') });
    const store = createPostgresWorkspacePageStore({ pool: f.pool, adminPool: f.pool });
    await expect(
      store.putPageGrant?.(ANN, WS, id, ANN.toUpperCase(), 'edit'),
    ).rejects.toMatchObject({
      code: 'manager_required',
    });
    expect(f.ran()).not.toContain(UPSERT_PAGE_GRANT_SQL);
    expect(f.ran().at(-1)).toBe('ROLLBACK');
  });
});

describe('rows and their pages (fake pool)', () => {
  const [ds, row, pageId] = [randomUUID(), randomUUID(), randomUUID()];
  const values: RowValues = { Name: 'secret' };
  const stored = [{ id: row, page_id: pageId, values }];
  const answers = (level: AccessLevel | null, parents: readonly object[] = []): Answers => ({
    [MEMBERSHIP_SQL]: [{}],
    [DATA_SOURCE_ID_SQL]: [{ id: ds, access_level: null }],
    [DATA_SOURCE_PROPERTIES_SQL]: [{ name: 'Name', type: 'title' }],
    [SELECT_ROW_SQL]: [{ ...stored[0], page_chain: levelOf(pageId, level, parents) }],
    [SELECT_ROW_FOR_UPDATE_SQL]: stored,
    [SELECT_ROW_PAGE_FOR_UPDATE_SQL]: stored,
    [UPDATE_ROW_VALUES_SQL]: stored,
    [CHAIN_GRANTS_CTE_SQL]: levelOf(pageId, level, parents),
    // Only a caller who may delete the row may learn that its page has child pages.
    [CHILD_PAGE_SQL]: [{ id: randomUUID() }],
  });
  const run = async (level: AccessLevel | null, parents: readonly object[] = []) => {
    const f = fakePool(answers(level, parents));
    const store = createPostgresDatabaseRowsStore({ pool: f.pool }) as Required<DatabaseRowsStore>;
    const code = (work: Promise<unknown>) =>
      work.then(
        () => 'ok',
        (error: { code?: string }) => error.code,
      );
    const codes = [
      await code(store.getRow(ANN, WS, ds, row)),
      await code(store.updateRow(ANN, WS, ds, row, { values: { Name: 'x' } })),
      await code(store.updateRow(ANN, WS, ds, row, { bad: 1 })),
      await code(store.deleteRow(ANN, WS, ds, row)),
    ];
    const wrote = f.ran().some((s) => s === UPDATE_ROW_VALUES_SQL || s === DELETE_PAGE_SQL);
    return { codes, wrote };
  };

  it('hides a denied row and keeps a readable one unchanged', async () => {
    const hidden = Array.from({ length: 4 }, () => 'row_not_found');
    const readOnly = ['ok', 'forbidden', 'forbidden', 'forbidden'];
    const open = ['ok', 'ok', 'invalid_body', 'page_has_children'];
    expect(await run('none')).toEqual({ codes: hidden, wrote: false });
    expect(await run('read')).toEqual({ codes: readOnly, wrote: false });
    expect(await run('comment')).toEqual({ codes: readOnly, wrote: false });
    expect(await run('edit')).toEqual({ codes: open, wrote: true });
    expect(await run(null)).toEqual({ codes: open, wrote: true });
    const denied = [{ page_id: randomUUID(), depth: 1, level: 'none' }];
    expect(await run(null, denied)).toEqual({ codes: hidden, wrote: false });
    expect(await run('edit', denied)).toEqual({ codes: open, wrote: true });
  });

  it('filters hidden rows before sorting and paging and binds the reader last', () => {
    const query = {
      filters: [{ prop: 'Name', kind: 'text_eq' as const, value: 'x' }],
      sorts: [{ prop: 'Name', order: 'asc' as const }],
      page: { limit: 10, offset: 20 },
    };
    const { sql, params } = buildViewRowsSql(WS, ds, query, ANN);
    expect(params).toEqual([WS, ds, 'Name', 'x', 'Name', 11, 20, ANN]);
    expect(sql.indexOf(' r.page_id NOT IN ')).toBeLessThan(sql.indexOf(' ORDER BY '));
    expect(sql).toContain('g.user_id = $8');
    expect(sql).not.toContain(ANN);
    const [filter] = query.filters;
    const [sort] = query.sorts;
    if (filter === undefined || sort === undefined) throw new Error('Expected a filter and a sort');
    const list = buildListRowsSql(WS, ds, { filter, sort, page: query.page }, ANN);
    expect(list).toEqual({ sql, params });
  });
});

describe('titles of row pages (fake pool)', () => {
  const id = randomUUID();
  const rename = async (kind: 'page' | 'database_row', patch: { title?: string }) => {
    const stored = { id, title: 'old', parent_id: null, kind };
    const f = fakePool({
      [ADMIN_PAGE_WORKSPACE_SQL]: [{ workspace_id: WS }],
      [MEMBERSHIP_SQL]: [{}],
      [PAGE_ID_SQL]: [{ id }],
      [ALL_PAGES_SQL]: [stored],
      [CHAIN_GRANTS_CTE_SQL]: levelOf(id, 'edit'),
      [UPDATE_PAGE_SQL]: [stored],
    });
    const store = createPostgresWorkspacePageStore({ pool: f.pool, adminPool: f.pool });
    const result = await store.updatePage(ANN, id, patch).then(
      () => 'ok',
      (error: { code?: string }) => error.code,
    );
    const writes = f.queries.filter((q) =>
      [SYNC_ROW_TITLE_VALUE_SQL, UPDATE_PAGE_SQL].includes(q.sql),
    );
    return { result, writes, last: f.ran().at(-1) };
  };

  it('writes the row before its page in the same transaction', async () => {
    const { result, writes, last } = await rename('database_row', { title: 'new' });
    expect(result).toBe('ok');
    expect(writes).toEqual([
      { sql: SYNC_ROW_TITLE_VALUE_SQL, params: [WS, id, 'new'] },
      { sql: UPDATE_PAGE_SQL, params: [WS, id, 'new', null] },
    ]);
    expect(last).toBe('COMMIT');
  });

  it('leaves ordinary pages alone and rejects titles that a row cannot store', async () => {
    const plain = await rename('page', { title: 'new' });
    expect(plain.writes.map((q) => q.sql)).toEqual([UPDATE_PAGE_SQL]);
    const broken = await rename('database_row', { title: 'lone \ud800 surrogate' });
    expect([broken.result, broken.writes, broken.last]).toEqual(['invalid_body', [], 'ROLLBACK']);
    const store = pageStore({ pages: [{ ...page(id, null), kind: 'database_row' }] });
    await expect(store.updatePage(ANN, id, { title: 'lone \ud800' })).rejects.toMatchObject({
      code: 'invalid_body',
    });
    expect((await store.updatePage(ANN, id, { title: '' })).title).toBe('');
  });
});
