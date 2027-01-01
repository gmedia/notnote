import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, expect, it } from 'vitest';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import { buildSearchSnippet, MAX_SEARCH_SNIPPET_LENGTH } from '../src/page-search';
import {
  CHAIN_GRANTS_CTE_SQL,
  LOCK_WORKSPACE_SQL,
  MEMBERSHIP_SQL,
  PAGES_WITH_LEVELS_SQL,
  PAGE_ID_SQL,
  SEARCH_PAGES_WITH_LEVELS_SQL,
  UPDATE_PAGE_SEARCH_TEXT_SQL,
  createPostgresWorkspacePageStore,
} from '../src/postgres-store';
import type { SearchPageDto, WorkspacePageStore } from '../src/repository';
import { createApiServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };
type H = Record<string, string>;

const SET_WORKSPACE_SQL = "SELECT set_config('app.workspace_id', $1, true)";
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
});

async function start(options: Parameters<typeof createApiServer>[0] = {}): Promise<string> {
  const server = createApiServer(options);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No TCP address');
  return `http://127.0.0.1:${address.port}`;
}

async function api(
  base: string,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<Res> {
  const headers: H = token === undefined ? {} : { authorization: token };
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(base + path, {
    method,
    headers,
    ...(payload === undefined ? {} : { body: payload }),
  });
  const text = await response.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: response.status, headers: response.headers, text, json };
}

const codeOf = (json: unknown): string =>
  (json as { error?: { code?: string } })?.error?.code ?? '';

const searchPath = (ws: string, q: string): string =>
  `/v1/workspaces/${ws}/search?q=${encodeURIComponent(q)}`;

const searchTextPath = (ws: string, pageId: string): string =>
  `/v1/workspaces/${ws}/pages/${pageId}/search-text`;

function tokens() {
  const userA = randomUUID();
  const userB = randomUUID();
  const userC = randomUUID();
  return { userA, userB, userC, tokA: `Bearer stub:${userA}`, tokB: `Bearer stub:${userB}` };
}

function seedWorkspace(wsId: string, memberIds: readonly string[]) {
  return { id: wsId, name: 'Search WS', slug: `ws-${wsId.slice(0, 8)}`, memberIds };
}

interface FakePage {
  readonly id: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly parentId: string | null;
  readonly kind: 'page' | 'database_row';
  searchText: string;
  readonly trashed?: boolean;
}

function fakePgPool(
  pages: FakePage[],
  membersByWs: ReadonlyMap<string, ReadonlySet<string>>,
  grantsByWs: ReadonlyMap<string, ReadonlyMap<string, ReadonlyMap<string, string>>>,
) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const rows = (value: Record<string, unknown>[]) => ({ rows: value });
  const live = (ws: string) =>
    pages
      .filter((page) => page.workspaceId === ws && page.trashed !== true)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const client = {
    connection: { stream: { write: () => true } },
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql === SET_WORKSPACE_SQL) {
        return rows([]);
      }
      if (sql === MEMBERSHIP_SQL) {
        const ws = String(params[0]).toLowerCase();
        const uid = String(params[1]);
        return rows(membersByWs.get(ws)?.has(uid) === true ? [{ one: 1 }] : []);
      }
      if (sql === PAGES_WITH_LEVELS_SQL || sql === SEARCH_PAGES_WITH_LEVELS_SQL) {
        const ws = String(params[0]).toLowerCase();
        const uid = String(params[1]);
        return rows(
          live(ws).map((page) => ({
            id: page.id,
            title: page.title,
            parent_id: page.parentId,
            kind: page.kind,
            icon: null,
            cover: null,
            search_text: page.searchText,
            level: grantsByWs.get(ws)?.get(page.id)?.get(uid) ?? null,
          })),
        );
      }
      if (sql === LOCK_WORKSPACE_SQL) return rows([]);
      if (sql === PAGE_ID_SQL) {
        const ws = String(params[0]).toLowerCase();
        const pid = String(params[1]).toLowerCase();
        const page = live(ws).find((candidate) => candidate.id === pid);
        return rows(page === undefined ? [] : [{ id: page.id }]);
      }
      if (sql === CHAIN_GRANTS_CTE_SQL) {
        const ws = String(params[0]).toLowerCase();
        const pid = String(params[1]).toLowerCase();
        const uid = String(params[2]);
        const byId = new Map(live(ws).map((page) => [page.id, page]));
        const chain: FakePage[] = [];
        let current = byId.get(pid);
        while (current !== undefined) {
          chain.push(current);
          current = current.parentId === null ? undefined : byId.get(current.parentId);
        }
        return rows(
          chain.map((page, depth) => ({
            page_id: page.id,
            depth,
            level: grantsByWs.get(ws)?.get(page.id)?.get(uid) ?? null,
            database_level: null,
          })),
        );
      }
      if (sql === UPDATE_PAGE_SEARCH_TEXT_SQL) {
        const ws = String(params[0]).toLowerCase();
        const pid = String(params[1]).toLowerCase();
        const page = live(ws).find((candidate) => candidate.id === pid);
        if (page !== undefined) page.searchText = String(params[2]);
        return rows([]);
      }
      throw new Error('Unexpected SQL in fake pool: ' + sql);
    },
    release: () => undefined,
  };
  const pool = {
    connect: async () => client,
    query: () => {
      throw new Error('pool.query must not be used');
    },
  } as unknown as Pool;
  const adminPool = {
    query: () => {
      throw new Error('adminPool must not be used');
    },
  } as unknown as Pool;
  return { pool, adminPool, queries };
}

function callSearch(
  store: WorkspacePageStore,
  userId: string,
  wsId: string,
  query: string,
): Promise<readonly SearchPageDto[]> {
  const fn = store.searchPages;
  if (fn === undefined) throw new Error('searchPages missing');
  return fn.call(store, userId, wsId, query);
}

it('content-only matches carry a bounded snippet, title matches keep the exact PageDto', async () => {
  const wsId = randomUUID();
  const { userA, tokA } = tokens();
  const store = createInMemoryWorkspacePageStore({
    workspaces: [seedWorkspace(wsId, [userA])],
  });
  const titleMatch = await store.createPage(userA, wsId, { title: 'Roadmap' });
  const contentMatch = await store.createPage(userA, wsId, { title: 'Notes' });
  const both = await store.createPage(userA, wsId, { title: 'Roadmap Notes' });
  const longText = `${'before '.repeat(40)}Road Trip in the mountains${' after'.repeat(40)}`;
  await store.setPageSearchText?.(userA, wsId, contentMatch.id, longText);
  await store.setPageSearchText?.(userA, wsId, both.id, 'road');
  const base = await start({ store });

  const response = await api(base, 'GET', searchPath(wsId, '  ROAD  '), tokA);
  expect(response.status).toBe(200);
  expect(Object.keys(response.json as object)).toEqual(['pages']);
  const pages = (response.json as { pages: SearchPageDto[] }).pages;
  expect(new Set(pages.map((page) => page.id))).toEqual(
    new Set([titleMatch.id, contentMatch.id, both.id]),
  );
  const byId = new Map(pages.map((page) => [page.id, page]));
  const titlePage = byId.get(titleMatch.id);
  const contentPage = byId.get(contentMatch.id);
  const bothPage = byId.get(both.id);
  expect(Object.keys(titlePage ?? {}).sort()).toEqual([
    'cover',
    'icon',
    'id',
    'kind',
    'parentId',
    'title',
  ]);
  expect(titlePage?.snippet).toBeUndefined();
  expect(bothPage?.snippet).toBeUndefined();
  const snippet = contentPage?.snippet;
  expect(snippet).toBeDefined();
  expect(snippet?.length).toBeLessThanOrEqual(MAX_SEARCH_SNIPPET_LENGTH);
  expect(snippet).toContain('Road Trip in the mountains');
  expect(snippet?.startsWith('…')).toBe(true);
  expect(snippet?.endsWith('…')).toBe(true);
  expect(response.text).not.toContain('search_text');

  await store.setPageSearchText?.(userA, wsId, contentMatch.id, '');
  const cleared = await api(base, 'GET', searchPath(wsId, 'trip'), tokA);
  expect((cleared.json as { pages: SearchPageDto[] }).pages).toEqual([]);
});

it('builds snippets at most 160 characters around the first match', () => {
  const text = `${'a'.repeat(300)}needle${'b'.repeat(300)}`;
  const snippet = buildSearchSnippet(text, 'needle');
  expect(snippet).toBeDefined();
  expect(snippet?.length).toBeLessThanOrEqual(MAX_SEARCH_SNIPPET_LENGTH);
  expect(snippet).toContain('needle');
  expect(snippet?.startsWith('…')).toBe(true);
  expect(snippet?.endsWith('…')).toBe(true);
  expect(buildSearchSnippet('short text', 'short')).toBe('short text');
  expect(buildSearchSnippet('no match', 'needle')).toBeUndefined();
  expect(buildSearchSnippet('needle', '')).toBeUndefined();
  const nearEnd = buildSearchSnippet(`${'a'.repeat(300)}Needle`, 'needle');
  expect(nearEnd?.length).toBeLessThanOrEqual(MAX_SEARCH_SNIPPET_LENGTH);
  expect(nearEnd).toContain('Needle');
  expect(nearEnd?.startsWith('…')).toBe(true);
  expect(nearEnd?.endsWith('…')).toBe(false);
});

it('maps lowercase matches back to original offsets for U+0130 and keeps snippets surrogate-safe', () => {
  const dotted = '\u0130';
  const text = dotted.repeat(100) + 'needle' + 'x'.repeat(1000);
  const snippet = buildSearchSnippet(text, 'needle');
  expect(snippet).toBeDefined();
  expect(snippet?.length).toBeLessThanOrEqual(MAX_SEARCH_SNIPPET_LENGTH);
  expect(snippet).toContain('needle');
  expect(snippet?.isWellFormed()).toBe(true);

  const emoji = '\u{1F600}';
  for (const needle of ['need', 'needle', 'abcdefgh', 'abc']) {
    for (const pre of [0, 1, 2]) {
      const emojiText = 'a'.repeat(pre) + emoji.repeat(150) + needle + 'b'.repeat(500);
      const emojiSnippet = buildSearchSnippet(emojiText, needle);
      expect(emojiSnippet).toBeDefined();
      expect(emojiSnippet?.length).toBeLessThanOrEqual(MAX_SEARCH_SNIPPET_LENGTH);
      expect(emojiSnippet?.isWellFormed()).toBe(true);
      expect(emojiSnippet).toContain(needle);
    }
  }
});

it('randomized snippets never split code points and keep a short query when it fits', () => {
  const alphabet = ['a', 'b', 'A', 'B', '\u0130', '\u{1F600}', '\u{1F4A9}'];
  let seed = 0x12345678;
  const random = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x1_0000_0000;
  };
  let matched = 0;
  for (let iteration = 0; iteration < 2000; iteration += 1) {
    const length = 1 + Math.floor(random() * 400);
    let text = '';
    for (let i = 0; i < length; i += 1) {
      text += alphabet[Math.floor(random() * alphabet.length)];
    }
    const codePoints = Array.from(text);
    const queryStart = Math.floor(random() * codePoints.length);
    const queryLength = 1 + Math.floor(random() * Math.min(8, codePoints.length - queryStart));
    const query = codePoints.slice(queryStart, queryStart + queryLength).join('');
    const needle = query.toLowerCase();
    if (!text.toLowerCase().includes(needle)) continue;
    matched += 1;
    const snippet = buildSearchSnippet(text, needle);
    const label = JSON.stringify({ text, needle });
    expect(snippet, label).toBeDefined();
    if (snippet === undefined) continue;
    expect(snippet.length, label).toBeLessThanOrEqual(MAX_SEARCH_SNIPPET_LENGTH);
    expect(snippet.isWellFormed(), label).toBe(true);
    expect(snippet.toLowerCase().includes(needle), label).toBe(true);
  }
  expect(matched).toBe(2000);
});

it('PUT search-text validates body, length boundary, methods, and missing store support', async () => {
  const wsId = randomUUID();
  const { userA, tokA } = tokens();
  const store = createInMemoryWorkspacePageStore({
    workspaces: [seedWorkspace(wsId, [userA])],
  });
  const page = await store.createPage(userA, wsId, { title: 'Page' });
  const base = await start({ store });
  const path = searchTextPath(wsId, page.id);

  const maxText = 'x'.repeat(100_000);
  expect((await api(base, 'PUT', path, tokA, { text: maxText })).status).toBe(204);
  expect((await api(base, 'PUT', path, tokA, { text: `${maxText}x` })).status).toBe(400);
  expect(codeOf((await api(base, 'PUT', path, tokA, { text: `${maxText}x` })).json)).toBe(
    'invalid_body',
  );
  for (const body of [
    {},
    { text: null },
    { text: 1 },
    { text: [] },
    { text: {} },
    { text: true },
  ]) {
    const response = await api(base, 'PUT', path, tokA, body);
    expect(response.status).toBe(400);
    expect(codeOf(response.json)).toBe('invalid_body');
  }
  const nul = await api(base, 'PUT', path, tokA, { text: 'a\u0000b' });
  expect(nul.status).toBe(400);
  expect(codeOf(nul.json)).toBe('invalid_body');
  const huge = await api(base, 'PUT', path, tokA, { text: 'x'.repeat(1_048_576) });
  expect(huge.status).toBe(413);
  expect(codeOf(huge.json)).toBe('payload_too_large');

  for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
    const response = await api(base, method, path, tokA);
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('PUT');
    if (method !== 'HEAD') expect(codeOf(response.json)).toBe('method_not_allowed');
  }
  const badId = await api(base, 'PUT', searchTextPath('bad', page.id), tokA, { text: '' });
  expect(badId.status).toBe(400);
  expect(codeOf(badId.json)).toBe('invalid_workspace_id');

  const minimal: WorkspacePageStore = {
    listWorkspaces: store.listWorkspaces,
    createWorkspace: store.createWorkspace,
    listPages: store.listPages,
    createPage: store.createPage,
    updatePage: store.updatePage,
    deletePage: store.deletePage,
  };
  const unsupported = await start({ store: minimal });
  const noStore = await api(unsupported, 'PUT', path, tokA, { text: 'x' });
  expect(noStore.status).toBe(500);
  expect(codeOf(noStore.json)).toBe('internal_error');
});

it('refuses non-members, read/comment grants, hidden, missing and trashed pages', async () => {
  const wsId = randomUUID();
  const { userA, userB, userC, tokA, tokB } = tokens();
  const store = createInMemoryWorkspacePageStore({
    workspaces: [seedWorkspace(wsId, [userA, userB])],
  });
  const page = await store.createPage(userA, wsId, { title: 'Page' });
  const trashed = await store.createPage(userA, wsId, { title: 'Trashed' });
  await store.trashPage?.(userA, trashed.id);
  const base = await start({ store });
  const path = searchTextPath(wsId, page.id);

  await store.putPageGrant?.(userA, wsId, page.id, userB, 'read');
  const read = await api(base, 'PUT', path, tokB, { text: 'read' });
  expect(read.status).toBe(403);
  expect(read.json).toEqual({ error: 'forbidden' });

  await store.putPageGrant?.(userA, wsId, page.id, userB, 'comment');
  expect((await api(base, 'PUT', path, tokB, { text: 'comment' })).status).toBe(403);

  await store.putPageGrant?.(userA, wsId, page.id, userB, 'none');
  const none = await api(base, 'PUT', path, tokB, { text: 'none' });
  expect(none.status).toBe(404);
  expect(codeOf(none.json)).toBe('page_not_found');

  const nonMember = await api(base, 'PUT', path, `Bearer stub:${userC}`, { text: 'x' });
  expect(nonMember.status).toBe(404);
  expect(codeOf(nonMember.json)).toBe('workspace_not_found');

  const missing = await api(base, 'PUT', searchTextPath(wsId, randomUUID()), tokA, { text: 'x' });
  expect(missing.status).toBe(404);
  expect(codeOf(missing.json)).toBe('page_not_found');

  const trashedResponse = await api(base, 'PUT', searchTextPath(wsId, trashed.id), tokA, {
    text: 'x',
  });
  expect(trashedResponse.status).toBe(404);
  expect(codeOf(trashedResponse.json)).toBe('page_not_found');

  const ok = await api(base, 'PUT', path, tokA, { text: 'manager writes' });
  expect(ok.status).toBe(204);
  expect(ok.text).toBe('');
});

it('in-memory search text accepts a database_row page held by the database rows store', async () => {
  const wsId = randomUUID();
  const { userA, userB, userC, tokA, tokB } = tokens();
  const store = createInMemoryWorkspacePageStore({
    workspaces: [seedWorkspace(wsId, [userA, userB])],
  });
  const databaseRowsStore = createInMemoryDatabaseRowsStore({
    checkMembership: async (userId, workspaceId) => {
      await store.listPages(userId, workspaceId);
    },
  });
  const database = await databaseRowsStore.createDatabase(userA, wsId, {
    title: 'Tasks',
    properties: [{ name: 'Name', type: 'title' }],
  });
  const row = await databaseRowsStore.addRow(userA, wsId, database.dataSourceId, { Name: 'Row' });
  const base = await start({ store, databaseRowsStore });
  const path = searchTextPath(wsId, row.pageId);

  const ok = await api(base, 'PUT', path, tokA, { text: 'row text' });
  expect(ok.status).toBe(204);
  expect(ok.text).toBe('');
  const page = databaseRowsStore.snapshot().pages.find((entry) => entry.id === row.pageId);
  expect(page?.searchText).toBe('row text');

  await databaseRowsStore.putDatabaseGrant?.(userA, wsId, database.id, userB, 'read');
  const read = await api(base, 'PUT', path, tokB, { text: 'read' });
  expect(read.status).toBe(403);
  expect(read.json).toEqual({ error: 'forbidden' });
  await databaseRowsStore.putDatabaseGrant?.(userA, wsId, database.id, userB, 'comment');
  expect((await api(base, 'PUT', path, tokB, { text: 'comment' })).status).toBe(403);
  await databaseRowsStore.putDatabaseGrant?.(userA, wsId, database.id, userB, 'none');
  const none = await api(base, 'PUT', path, tokB, { text: 'none' });
  expect(none.status).toBe(404);
  expect(codeOf(none.json)).toBe('page_not_found');

  const nonMember = await api(base, 'PUT', path, `Bearer stub:${userC}`, { text: 'x' });
  expect(nonMember.status).toBe(404);
  expect(codeOf(nonMember.json)).toBe('workspace_not_found');
  const missing = await api(base, 'PUT', searchTextPath(wsId, randomUUID()), tokA, { text: 'x' });
  expect(missing.status).toBe(404);
  expect(codeOf(missing.json)).toBe('page_not_found');
  expect(
    databaseRowsStore.snapshot().pages.find((entry) => entry.id === row.pageId)?.searchText,
  ).toBe('row text');
});

it('in-memory and Postgres search return identical results for the same data', async () => {
  const wsId = randomUUID();
  const { userA, userB } = tokens();
  const hiddenParentId = '00000000-0000-4000-8000-000000000001';
  const hiddenChildId = '00000000-0000-4000-8000-000000000002';
  const titleId = '00000000-0000-4000-8000-000000000003';
  const contentId = '00000000-0000-4000-8000-000000000004';
  const bothId = '00000000-0000-4000-8000-000000000005';
  const rowId = '00000000-0000-4000-8000-000000000006';
  const now = () => new Date('2026-01-01T00:00:00.000Z');
  const memory = createInMemoryWorkspacePageStore({
    now,
    workspaces: [seedWorkspace(wsId, [userA, userB])],
    pages: [
      { id: hiddenParentId, workspaceId: wsId, title: 'Hidden parent', kind: 'page' },
      {
        id: hiddenChildId,
        workspaceId: wsId,
        title: 'Hidden child',
        parentId: hiddenParentId,
        kind: 'page',
      },
      { id: titleId, workspaceId: wsId, title: 'Roadmap title', kind: 'page' },
      { id: contentId, workspaceId: wsId, title: 'Plain notes', kind: 'page' },
      { id: bothId, workspaceId: wsId, title: 'Roadmap Zebra both', kind: 'page' },
      { id: rowId, workspaceId: wsId, title: 'Row companion', kind: 'database_row' },
    ],
  });
  const contentText = `${'prefix '.repeat(50)}zebra crossing${' suffix'.repeat(50)}`;
  await memory.setPageSearchText?.(userA, wsId, contentId, contentText);
  await memory.setPageSearchText?.(userA, wsId, bothId, 'zebra');
  await memory.setPageSearchText?.(userA, wsId, rowId, 'zebra');
  await memory.setPageSearchText?.(userA, wsId, hiddenChildId, 'zebra secret');
  await memory.putPageGrant?.(userA, wsId, hiddenParentId, userB, 'none');

  const fakePages: FakePage[] = [
    {
      id: hiddenParentId,
      workspaceId: wsId,
      title: 'Hidden parent',
      parentId: null,
      kind: 'page',
      searchText: '',
    },
    {
      id: hiddenChildId,
      workspaceId: wsId,
      title: 'Hidden child',
      parentId: hiddenParentId,
      kind: 'page',
      searchText: 'zebra secret',
    },
    {
      id: titleId,
      workspaceId: wsId,
      title: 'Roadmap title',
      parentId: null,
      kind: 'page',
      searchText: '',
    },
    {
      id: contentId,
      workspaceId: wsId,
      title: 'Plain notes',
      parentId: null,
      kind: 'page',
      searchText: contentText,
    },
    {
      id: bothId,
      workspaceId: wsId,
      title: 'Roadmap Zebra both',
      parentId: null,
      kind: 'page',
      searchText: 'zebra',
    },
    {
      id: rowId,
      workspaceId: wsId,
      title: 'Row companion',
      parentId: null,
      kind: 'database_row',
      searchText: 'zebra',
    },
  ];
  const members = new Map([[wsId, new Set([userA, userB])]]);
  const grants = new Map([[wsId, new Map([[hiddenParentId, new Map([[userB, 'none']])]])]]);
  const fake = fakePgPool(fakePages, members, grants);
  const postgres = createPostgresWorkspacePageStore({
    pool: fake.pool,
    adminPool: fake.adminPool,
  });

  for (const user of [userA, userB]) {
    for (const query of ['road', '  ZEBRA  ', 'title', 'nothing']) {
      const memoryResult = await callSearch(memory, user, wsId, query);
      const postgresResult = await callSearch(postgres, user, wsId, query);
      expect(postgresResult).toEqual(memoryResult);
    }
  }
  const contentResults = await callSearch(memory, userA, wsId, 'zebra');
  expect(contentResults.map((page) => page.id)).toEqual([hiddenChildId, contentId, bothId]);
  expect(contentResults[0]?.snippet).toContain('zebra secret');
  expect(contentResults[1]?.snippet).toContain('zebra crossing');
  expect(contentResults[2]?.snippet).toBeUndefined();
  const hiddenResults = await callSearch(memory, userB, wsId, 'zebra');
  expect(hiddenResults.map((page) => page.id)).toEqual([contentId, bothId]);
});

it('Postgres setPageSearchText checks access like append and updates only search_text', async () => {
  const wsId = randomUUID();
  const pageId = '00000000-0000-4000-8000-000000000011';
  const userA = randomUUID();
  const userB = randomUUID();
  const userC = randomUUID();
  const pages: FakePage[] = [
    {
      id: pageId,
      workspaceId: wsId,
      title: 'Page',
      parentId: null,
      kind: 'page',
      searchText: '',
    },
  ];
  const members = new Map([[wsId, new Set([userA, userB])]]);
  const grants = new Map([[wsId, new Map([[pageId, new Map([[userB, 'read']])]])]]);
  const fake = fakePgPool(pages, members, grants);
  const store = createPostgresWorkspacePageStore({
    pool: fake.pool,
    adminPool: fake.adminPool,
  });
  const set = store.setPageSearchText;
  if (set === undefined) throw new Error('setPageSearchText missing');

  await set.call(store, userA, wsId, pageId, 'hello world');
  expect(pages[0]?.searchText).toBe('hello world');
  expect(fake.queries.some((query) => query.sql.includes('updated_at'))).toBe(false);
  const update = fake.queries.find((query) => query.sql === UPDATE_PAGE_SEARCH_TEXT_SQL);
  expect(update?.params).toEqual([wsId, pageId, 'hello world']);

  await expect(set.call(store, userB, wsId, pageId, 'read')).rejects.toMatchObject({
    code: 'forbidden',
  });
  await expect(set.call(store, userC, wsId, pageId, 'x')).rejects.toMatchObject({
    code: 'workspace_not_found',
  });
  await expect(set.call(store, userA, wsId, randomUUID(), 'x')).rejects.toMatchObject({
    code: 'page_not_found',
  });
  await expect(set.call(store, userA, wsId, pageId, 'x'.repeat(100_001))).rejects.toMatchObject({
    code: 'invalid_body',
  });
  expect(pages[0]?.searchText).toBe('hello world');
});
