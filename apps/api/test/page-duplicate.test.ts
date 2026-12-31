import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { createInMemoryPageUpdatesStore } from '../src/in-memory-page-updates-store';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import {
  DUPLICATE_LIMIT_MESSAGE,
  DUPLICATE_STORE_UNSUPPORTED_MESSAGE,
  MAX_DUPLICATE_PAGES,
  copyDuplicatedPageContents,
  parseDuplicatePageBody,
  planPageCopy,
} from '../src/page-duplicate';
import type { PageUpdatesStore } from '../src/page-updates';
import {
  createPostgresPageUpdatesStore,
  INSERT_PAGE_UPDATE_SQL,
  SELECT_PAGE_UPDATES_SQL,
} from '../src/postgres-page-updates-store';
import {
  ALL_PAGES_SQL,
  CHAIN_GRANTS_CTE_SQL,
  INSERT_ANCESTOR_SQL,
  INSERT_DUPLICATED_PAGE_SQL,
  LOCK_WORKSPACE_SQL,
  MEMBERSHIP_SQL,
  PAGES_WITH_LEVELS_SQL,
  PAGE_ID_SQL,
  createPostgresWorkspacePageStore,
} from '../src/postgres-store';
import type { PageDto, WorkspacePageStore } from '../src/repository';
import { createApiServer } from '../src/server';
import {
  runDuplicateAccessAndTrashCases,
  runDuplicateLimitAndBodyCases,
  runDuplicateSubtreeCases,
  type DupCall,
  type DupUsers,
} from './page-duplicate-cases';

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
  return `http://127.0.0.1:${address.port}`;
}

async function serveInMemory(store?: WorkspacePageStore, pageUpdatesStore?: PageUpdatesStore) {
  const server = createApiServer({
    ...(store === undefined ? {} : { store }),
    ...(pageUpdatesStore === undefined ? {} : { pageUpdatesStore }),
  });
  const url = await listen(server);
  const call: DupCall = async (user, method, path, body, rawBody) => {
    const payload =
      rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body);
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        ...(user === '' ? {} : { authorization: `Bearer stub:${user}` }),
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(payload === undefined ? {} : { body: payload }),
    });
    const text = await res.text();
    return {
      status: res.status,
      json: text === '' ? undefined : (JSON.parse(text) as unknown),
      allow: res.headers.get('allow'),
    };
  };
  return { call, url };
}

const users = (): DupUsers => ({
  owner: randomUUID(),
  member: randomUUID(),
  outsider: randomUUID(),
});
const storyAssert = {
  eq: (actual: unknown, expected: unknown, label?: string) =>
    expect(actual, label).toEqual(expected),
  ok: (value: boolean, label: string) => expect(value, label).toBe(true),
};

describe('duplicate page over HTTP (in-memory stores)', () => {
  it('copies a subtree with title, icon, cover, parent, order and content, and no favorites or comments', async () => {
    await runDuplicateSubtreeCases((await serveInMemory()).call, storyAssert, users());
  });
  it('skips unreadable children, honors target write rules and treats trash like missing', async () => {
    await runDuplicateAccessAndTrashCases((await serveInMemory()).call, storyAssert, users());
  });
  it('enforces the 500 page limit before writes and validates body and method', async () => {
    await runDuplicateLimitAndBodyCases((await serveInMemory()).call, storyAssert, users());
  });

  it('requires auth and answers 404 page_not_found for a custom store without createPageCopies', async () => {
    const { listWorkspaces, createWorkspace, listPages, createPage, updatePage, deletePage } =
      createInMemoryWorkspacePageStore();
    const { call, url } = await serveInMemory({
      listWorkspaces,
      createWorkspace,
      listPages,
      createPage,
      updatePage,
      deletePage,
    });
    const ws = randomUUID();
    const pid = randomUUID();
    const res = await fetch(`${url}/v1/workspaces/${ws}/pages/${pid}/duplicate`, {
      method: 'POST',
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: 'invalid_token' } });
    expect(
      (await call(randomUUID(), 'POST', `/v1/workspaces/${ws}/pages/${pid}/duplicate`)).json,
    ).toEqual({
      error: { code: 'page_not_found', message: 'Page not found' },
    });
  });
});

describe('duplicate planner and body parsing', () => {
  it('parses optional includeChildren strictly', () => {
    expect(parseDuplicatePageBody({})).toEqual({ includeChildren: true });
    expect(parseDuplicatePageBody({ includeChildren: false })).toEqual({ includeChildren: false });
    for (const bad of [
      undefined,
      null,
      [],
      'x',
      { includeChildren: 'false' },
      { includeChildren: null },
    ]) {
      expect(() => parseDuplicatePageBody(bad)).toThrowError(
        expect.objectContaining({ code: 'invalid_body' }),
      );
    }
  });

  it('never follows self or ancestor cycles and counts pages once', () => {
    const kids = new Map<string, readonly string[]>([
      ['a', ['b', 'a', 'b']],
      ['b', ['c', 'a']],
      ['c', ['b', 'a', 'd']],
      ['d', ['d']],
    ]);
    expect(
      planPageCopy({
        rootId: 'a',
        includeChildren: true,
        childrenByParent: kids,
        visibleIds: new Set(['a', 'b', 'c', 'd']),
      }),
    ).toEqual({ sourcePageIds: ['a', 'b', 'c', 'd'], skippedUnreadable: 0 });
    expect(
      planPageCopy({
        rootId: 'a',
        includeChildren: false,
        childrenByParent: kids,
        visibleIds: new Set(['a', 'b']),
      }),
    ).toEqual({ sourcePageIds: ['a'], skippedUnreadable: 0 });
  });

  it('prunes unreadable children and allows 500 but refuses 501 source pages', () => {
    const kids = new Map<string, readonly string[]>([
      ['r', ['h', 'ok']],
      ['h', ['below']],
      ['ok', ['leaf']],
    ]);
    expect(
      planPageCopy({
        rootId: 'r',
        includeChildren: true,
        childrenByParent: kids,
        visibleIds: new Set(['r', 'ok', 'below']),
      }),
    ).toEqual({ sourcePageIds: ['r', 'ok'], skippedUnreadable: 2 });
    const big = (n: number) => {
      const children = Array.from({ length: n }, (_, i) => `p${i}`);
      return planPageCopy({
        rootId: 'r',
        includeChildren: true,
        childrenByParent: new Map([['r', children]]),
        visibleIds: new Set(['r', ...children]),
      });
    };
    expect(big(MAX_DUPLICATE_PAGES - 1).sourcePageIds).toHaveLength(500);
    expect(() => big(MAX_DUPLICATE_PAGES)).toThrowError(
      expect.objectContaining({
        code: 'duplicate_limit_exceeded',
        message: DUPLICATE_LIMIT_MESSAGE,
      }),
    );
  });
});

describe('content copy failure isolation and pagination', () => {
  async function seedFailureTree() {
    const owner = randomUUID();
    const member = randomUUID();
    const ws = randomUUID();
    const store = createInMemoryWorkspacePageStore({
      workspaces: [{ id: ws, name: 'W', slug: `s-${ws}`, memberIds: [owner, member] }],
    });
    const realUpdates = createInMemoryPageUpdatesStore();
    const root = await store.createPage(owner, ws, { title: 'Root' });
    const badWrite = await store.createPage(owner, ws, { title: 'BadWrite', parentId: root.id });
    const badRead = await store.createPage(owner, ws, { title: 'BadRead', parentId: root.id });
    const good = await store.createPage(owner, ws, { title: 'Good', parentId: root.id });
    const hidden = await store.createPage(owner, ws, { title: 'Hidden', parentId: root.id });
    for (const pid of [root.id, badWrite.id, badRead.id, good.id]) {
      await realUpdates.append(owner, ws, pid, Buffer.from(`${pid}-u1`));
      await realUpdates.append(owner, ws, pid, Buffer.from(`${pid}-u2`));
    }
    return { owner, member, ws, store, realUpdates, root, badRead, hidden };
  }

  it('leaves failed pages with no content, adds them to skipped with unreadable skips, and pages big logs', async () => {
    const s = await seedFailureTree();
    await s.store.putPageGrant?.(s.owner, s.ws, s.root.id, s.member, 'read');
    await s.store.putPageGrant?.(s.owner, s.ws, s.hidden.id, s.member, 'none');
    const base = s.realUpdates;
    const failing: PageUpdatesStore = {
      replay: (uid, ws, pid, after, limit) => {
        if (pid === s.badRead.id) throw new Error('source replay failed');
        return base.replay(uid, ws, pid, after, limit);
      },
      append: (uid, ws, pid, buf) => base.append(uid, ws, pid, buf),
      appendAll: async (uid, ws, pid, bufs) => {
        const all = await s.store.listPages(s.owner, ws);
        if (all.find((p) => p.id === pid)?.title === 'BadWrite')
          throw new Error('target write failed');
        await base.appendAll?.(uid, ws, pid, bufs);
      },
    };
    const { call } = await serveInMemory(s.store, failing);
    const res = await call(s.member, 'POST', `/v1/workspaces/${s.ws}/pages/${s.root.id}/duplicate`);
    expect(res.status).toBe(201);
    const body = res.json as PageDto & { copiedPageIds: string[]; skipped: number };
    expect([body.copiedPageIds.length, body['skipped']]).toEqual([4, 3]);
    const kids = (await s.store.listPages(s.owner, s.ws)).filter((p) => p.parentId === body.id);
    for (const k of kids) {
      const replayed = await base.replay(s.owner, s.ws, k.id, '0', 10);
      expect(replayed.updates, k.title).toHaveLength(k.title === 'Good' ? 2 : 0);
    }
    expect((await base.replay(s.owner, s.ws, body.id, '0', 10)).updates).toHaveLength(2);

    // Custom store without appendAll is refused before page rows are created; never uses append.
    let appendCalls = 0;
    const noBatch: PageUpdatesStore = {
      replay: (uid, ws, pid, after, limit) => base.replay(uid, ws, pid, after, limit),
      append: async (uid, ws, pid, buf) => {
        appendCalls += 1;
        return base.append(uid, ws, pid, buf);
      },
    };
    const beforeNoBatch = (await s.store.listPages(s.owner, s.ws)).length;
    const { call: call2 } = await serveInMemory(s.store, noBatch);
    const res2 = await call2(
      s.owner,
      'POST',
      `/v1/workspaces/${s.ws}/pages/${s.root.id}/duplicate`,
    );
    expect(res2.status).toBe(501);
    expect(res2.json).toEqual({
      error: {
        code: 'duplicate_store_unsupported',
        message: DUPLICATE_STORE_UNSUPPORTED_MESSAGE,
      },
    });
    expect((await s.store.listPages(s.owner, s.ws)).length).toBe(beforeNoBatch);
    await expect(
      copyDuplicatedPageContents(
        s.owner,
        s.ws,
        [
          {
            sourceId: s.root.id,
            page: {
              id: randomUUID(),
              title: 'X',
              parentId: null,
              kind: 'page',
              icon: null,
              cover: null,
            },
          },
        ],
        noBatch,
      ),
    ).rejects.toMatchObject({ code: 'duplicate_store_unsupported' });
    expect(appendCalls).toBe(0);

    // 505 updates cross the 500-row replay page size when copyDuplicatedPageContents reads them.
    const up2 = createInMemoryPageUpdatesStore();
    const bufs = Array.from({ length: 505 }, (_, i) => Buffer.from(`u${i}`));
    const bigSrc = randomUUID();
    const bigDst = randomUUID();
    await up2.appendAll?.(s.owner, s.ws, bigSrc, bufs);
    const failedCount = await copyDuplicatedPageContents(
      s.owner,
      s.ws,
      [
        {
          sourceId: bigSrc,
          page: { id: bigDst, title: 'Big', parentId: null, kind: 'page', icon: null, cover: null },
        },
      ],
      up2,
    );
    expect(failedCount).toBe(0);
    const copiedBig = await up2.replay(s.owner, s.ws, bigDst, '0', 1000);
    expect(copiedBig.updates.map((u) => u.update)).toEqual(bufs.map((b) => b.toString('base64')));
  });

  it('appendAll on the in-memory updates store is atomic on invalid bytes', async () => {
    const up = createInMemoryPageUpdatesStore();
    const [uid, ws, pid] = [randomUUID(), randomUUID(), randomUUID()];
    await expect(
      up.appendAll?.(uid, ws, pid, [Buffer.from('a'), Buffer.alloc(0)]),
    ).rejects.toThrow();
    expect((await up.replay(uid, ws, pid, '0', 10)).updates).toEqual([]);
    await up.appendAll?.(uid, ws, pid, [Buffer.from('a'), Buffer.from('b')]);
    expect((await up.replay(uid, ws, pid, '0', 10)).updates.map((u) => u.seq)).toEqual(['1', '2']);
  });
});

type FakePage = {
  workspace_id: string;
  id: string;
  title: string;
  parent_id: string | null;
  kind: string;
  icon: string | null;
  cover: string | null;
  created_at: string;
  trash_root_id: string | null;
};
type FakeGrant = { workspace_id: string; page_id: string; user_id: string; level: string };
const SET_WS_SQL = "SELECT set_config('app.workspace_id', $1, true)";

function fakePgPool(initial: {
  members: [string, string][];
  pages: FakePage[];
  grants?: FakeGrant[];
}) {
  let state = {
    pages: initial.pages.map((p) => ({ ...p })),
    ancestors: [] as {
      workspace_id: string;
      page_id: string;
      ancestor_id: string;
      depth: number;
    }[],
    docUpdates: [] as { workspace_id: string; page_id: string; seq: bigint; update: Buffer }[],
  };
  let snapshot: typeof state | null = null;
  const grants = initial.grants ?? [];
  const members = new Set(initial.members.map(([w, u]) => `${w}:${u}`));
  const clone = () => ({
    pages: state.pages.map((p) => ({ ...p })),
    ancestors: state.ancestors.map((a) => ({ ...a })),
    docUpdates: state.docUpdates.map((d) => ({ ...d, update: Buffer.from(d.update) })),
  });
  const events: { sql: string; params: readonly unknown[] }[] = [];
  const control: string[] = [];
  let failInsertAt = -1;
  let insertCount = 0;
  let failUpdateNth: { pageId: string; nth: number } | null = null;
  const updateInsertsInTx = new Map<string, number>();
  const pageOut = (p: FakePage) => ({
    id: p.id,
    title: p.title,
    parent_id: p.parent_id,
    kind: p.kind,
    icon: p.icon,
    cover: p.cover,
  });

  const runSql = (sql: string, params: readonly unknown[]): unknown[] => {
    const [ws, a, b] = [String(params[0] ?? ''), String(params[1] ?? ''), String(params[2] ?? '')];
    const live = () =>
      state.pages
        .filter((p) => p.workspace_id === ws && p.trash_root_id === null)
        .sort((x, y) => x.created_at.localeCompare(y.created_at) || x.id.localeCompare(y.id));
    const ownGrant = (pid: string, uid: string) =>
      grants.find((g) => g.page_id === pid && g.user_id === uid)?.level ?? null;
    if (sql === MEMBERSHIP_SQL) return members.has(`${ws}:${a}`) ? [{}] : [];
    if (sql === LOCK_WORKSPACE_SQL) return [{ id: ws }];
    if (sql === ALL_PAGES_SQL) return live().map(pageOut);
    if (sql === PAGES_WITH_LEVELS_SQL)
      return live().map((p) => ({ ...pageOut(p), level: ownGrant(p.id, a) }));
    if (sql === PAGE_ID_SQL) return live().some((p) => p.id === a) ? [{ id: a }] : [];
    if (sql === CHAIN_GRANTS_CTE_SQL) {
      const out: { page_id: string; depth: number; level: string | null; database_level: null }[] =
        [];
      let cur: string | null = a;
      const seen = new Set<string>();
      while (cur !== null && !seen.has(cur)) {
        seen.add(cur);
        const page = state.pages.find((p) => p.workspace_id === ws && p.id === cur);
        if (!page) break;
        out.push({
          page_id: page.id,
          depth: out.length,
          level: ownGrant(page.id, b),
          database_level: null,
        });
        cur = page.parent_id;
      }
      return out;
    }
    if (sql === INSERT_DUPLICATED_PAGE_SQL) {
      insertCount += 1;
      if (insertCount === failInsertAt) throw new Error('injected page insert failure');
      const row: FakePage = {
        workspace_id: ws,
        id: a,
        title: b,
        parent_id: params[3] === null ? null : String(params[3]),
        kind: 'page',
        icon: params[4] === null ? null : String(params[4]),
        cover: params[5] === null ? null : String(params[5]),
        created_at: String(params[6]),
        trash_root_id: null,
      };
      state.pages.push(row);
      return [pageOut(row)];
    }
    if (sql === INSERT_ANCESTOR_SQL) {
      state.ancestors.push({
        workspace_id: ws,
        page_id: a,
        ancestor_id: b,
        depth: Number(params[3]),
      });
      return [];
    }
    if (sql === INSERT_PAGE_UPDATE_SQL) {
      const nth = (updateInsertsInTx.get(a) ?? 0) + 1;
      updateInsertsInTx.set(a, nth);
      if (failUpdateNth !== null && a === failUpdateNth.pageId && nth === failUpdateNth.nth) {
        throw new Error('injected nth update insert failure');
      }
      const rows = state.docUpdates.filter((d) => d.workspace_id === ws && d.page_id === a);
      const seq = (rows.at(-1)?.seq ?? 0n) + 1n;
      state.docUpdates.push({
        workspace_id: ws,
        page_id: a,
        seq,
        update: Buffer.from(params[2] as Buffer),
      });
      return [{ seq: seq.toString(), created_at: new Date() }];
    }
    if (sql === SELECT_PAGE_UPDATES_SQL) {
      const after = BigInt(String(params[2]));
      const limit = Number(params[3]);
      const all = state.docUpdates
        .filter((d) => d.workspace_id === ws && d.page_id === a && d.seq > after)
        .sort((x, y) => (x.seq < y.seq ? -1 : 1));
      return all.slice(0, limit).map((d) => ({
        seq: d.seq.toString(),
        update: d.update,
        created_at: new Date(),
        has_next: all.length > limit,
      }));
    }
    return [];
  };

  const client = {
    async query(sql: string, params: readonly unknown[] = []) {
      events.push({ sql, params });
      if (sql === 'BEGIN') {
        snapshot = clone();
        updateInsertsInTx.clear();
        control.push('BEGIN');
        return { rows: [] };
      }
      if (sql === 'COMMIT') {
        snapshot = null;
        updateInsertsInTx.clear();
        control.push('COMMIT');
        return { rows: [] };
      }
      if (sql === 'ROLLBACK') {
        if (snapshot !== null) state = snapshot;
        snapshot = null;
        updateInsertsInTx.clear();
        control.push('ROLLBACK');
        return { rows: [] };
      }
      if (sql === SET_WS_SQL) {
        control.push('SET');
        return { rows: [] };
      }
      return { rows: runSql(sql, params) };
    },
    release() {},
  };
  const pool = {
    connect: async () => client,
    query: async () => {
      throw new Error('no pool.query');
    },
    end: async () => undefined,
  } as unknown as Pool;
  return {
    pool,
    state: () => state,
    addPage: (p: FakePage) => state.pages.push(p),
    events,
    control,
    setFailInsertAt: (n: number) => {
      failInsertAt = n;
    },
    setFailUpdateNth: (pageId: string | null, nth = 2) => {
      failUpdateNth = pageId === null ? null : { pageId, nth };
    },
  };
}

describe('Postgres duplicate stores on a fake transactional pool', () => {
  const ids = Array.from({ length: 8 }, () => randomUUID());
  const [WS, UID, ROOT, KID, HIDDEN, TRASHED, N1, N2] = ids as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const basePages: FakePage[] = [
    {
      workspace_id: WS,
      id: ROOT,
      title: 'Root',
      parent_id: null,
      kind: 'page',
      icon: '🚀',
      cover: 'https://example.com/r.png',
      created_at: '2026-01-01T00:00:00.000Z',
      trash_root_id: null,
    },
    {
      workspace_id: WS,
      id: KID,
      title: 'Kid',
      parent_id: ROOT,
      kind: 'page',
      icon: null,
      cover: null,
      created_at: '2026-01-02T00:00:00.000Z',
      trash_root_id: null,
    },
    {
      workspace_id: WS,
      id: HIDDEN,
      title: 'Hidden',
      parent_id: ROOT,
      kind: 'page',
      icon: null,
      cover: null,
      created_at: '2026-01-03T00:00:00.000Z',
      trash_root_id: null,
    },
    {
      workspace_id: WS,
      id: TRASHED,
      title: 'Gone',
      parent_id: null,
      kind: 'page',
      icon: null,
      cover: null,
      created_at: '2026-01-04T00:00:00.000Z',
      trash_root_id: TRASHED,
    },
  ];
  const noneOnHidden: FakeGrant[] = [
    { workspace_id: WS, page_id: HIDDEN, user_id: UID, level: 'none' },
  ];

  it('creates all page rows and closure in one transaction, and rolls back everything on failure', async () => {
    const fake = fakePgPool({ members: [[WS, UID]], pages: basePages, grants: noneOnHidden });
    const pageStore = createPostgresWorkspacePageStore({
      pool: fake.pool,
      adminPool: fake.pool,
      createId: (() => {
        let i = 0;
        return () => [N1, N2, randomUUID()][i++] ?? randomUUID();
      })(),
    });
    const batch = await pageStore.createPageCopies?.(UID, WS, ROOT, { includeChildren: true });
    expect(batch?.['skippedUnreadable']).toBe(1);
    expect(batch?.copies.map((c) => c.page.title)).toEqual(['Root', 'Kid']);
    expect(batch?.copies[1]?.page.parentId).toBe(N1);
    expect(fake.control).toEqual(['BEGIN', 'SET', 'COMMIT']);
    const seq = fake.events.map((e) => e.sql);
    expect(seq.indexOf('BEGIN')).toBeLessThan(seq.indexOf(INSERT_DUPLICATED_PAGE_SQL));
    expect(seq.lastIndexOf(INSERT_ANCESTOR_SQL)).toBeLessThan(seq.indexOf('COMMIT'));
    expect(fake.state().ancestors.length).toBe(1);

    const failing = fakePgPool({ members: [[WS, UID]], pages: basePages });
    failing.setFailInsertAt(2);
    const failStore = createPostgresWorkspacePageStore({
      pool: failing.pool,
      adminPool: failing.pool,
    });
    await expect(
      failStore.createPageCopies?.(UID, WS, ROOT, { includeChildren: true }),
    ).rejects.toThrow('injected');
    expect(failing.state().pages).toHaveLength(basePages.length);
    expect(failing.state().ancestors).toEqual([]);
    expect(failing.control.at(-1)).toBe('ROLLBACK');

    const missing = await failStore
      .createPageCopies?.(UID, WS, randomUUID(), { includeChildren: true })
      .catch((e: unknown) => e);
    const trashed = await failStore
      .createPageCopies?.(UID, WS, TRASHED, { includeChildren: true })
      .catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(NotNoteError);
    expect([(trashed as NotNoteError).code, (trashed as NotNoteError).message]).toEqual([
      (missing as NotNoteError).code,
      (missing as NotNoteError).message,
    ]);
  });

  it('appendAll writes single-row inserts without seq in one transaction and rolls back on failure', async () => {
    const fake = fakePgPool({ members: [[WS, UID]], pages: basePages });
    const updates = createPostgresPageUpdatesStore({ pool: fake.pool });
    const other = randomUUID();
    fake.addPage({ ...basePages[0]!, id: other });
    await updates.appendAll?.(UID, WS, other, [Buffer.from('u1'), Buffer.from('u2')]);
    expect(fake.state().docUpdates).toHaveLength(2);
    for (const e of fake.events.filter((ev) => ev.sql === INSERT_PAGE_UPDATE_SQL)) {
      expect(
        e.sql.startsWith('INSERT INTO doc_updates (workspace_id, page_id, update) VALUES'),
      ).toBe(true);
      expect(e.params).toHaveLength(3);
    }
    const beforeFailedBatch = fake.state().docUpdates.map((d) => ({ ...d }));
    fake.setFailUpdateNth(other, 2);
    await expect(
      updates.appendAll?.(UID, WS, other, [Buffer.from('u3'), Buffer.from('u4')]),
    ).rejects.toThrow('injected');
    const sqls = fake.events.map((e) => e.sql);
    const lastBegin = sqls.lastIndexOf('BEGIN');
    expect(
      fake.events.slice(lastBegin).filter((e) => e.sql === INSERT_PAGE_UPDATE_SQL),
      'first update inserted, second update failed',
    ).toHaveLength(2);
    expect(fake.control.at(-1)).toBe('ROLLBACK');
    expect(fake.state().docUpdates).toEqual(beforeFailedBatch);
    expect(fake.state().docUpdates, 'failed batch rolled back first update too').toHaveLength(2);
  });

  it('HTTP duplicate with real Postgres stores rolls back a child when its 2nd update fails', async () => {
    const kid2Id = randomUUID();
    const kid2: FakePage = {
      ...basePages[1]!,
      id: kid2Id,
      title: 'Kid2',
      created_at: '2026-01-05T00:00:00.000Z',
    };
    const fake = fakePgPool({
      members: [[WS, UID]],
      pages: [...basePages, kid2],
      grants: noneOnHidden,
    });
    const pgUpdates = createPostgresPageUpdatesStore({ pool: fake.pool });
    const sourceTexts = new Map<string, string[]>([
      [ROOT, ['r1', 'r2']],
      [KID, ['k1', 'k2', 'k3']],
      [kid2Id, ['g1', 'g2']],
    ]);
    for (const [pid, texts] of sourceTexts) {
      await pgUpdates.appendAll?.(
        UID,
        WS,
        pid,
        texts.map((t) => Buffer.from(t)),
      );
    }
    const sourceUpdatesBefore = fake
      .state()
      .docUpdates.map((d) => ({ page_id: d.page_id, seq: d.seq, update: Buffer.from(d.update) }));

    const plannedIds = [randomUUID(), randomUUID(), randomUUID()];
    let nextIdIndex = 0;
    const pgStore = createPostgresWorkspacePageStore({
      pool: fake.pool,
      adminPool: fake.pool,
      createId: () => plannedIds[nextIdIndex++] ?? randomUUID(),
    });
    const [rootCopyId, kidCopyId, kid2CopyId] = plannedIds as [string, string, string];
    fake.setFailUpdateNth(kidCopyId, 2);

    const { call } = await serveInMemory(pgStore, pgUpdates);
    const res = await call(UID, 'POST', `/v1/workspaces/${WS}/pages/${ROOT}/duplicate`);
    expect(res.status).toBe(201);
    const body = res.json as PageDto & { copiedPageIds: string[]; skipped: number };
    expect(body.copiedPageIds).toEqual(plannedIds);
    expect(body['skipped'], 'one content failure plus one unreadable child').toBe(2);

    const kidInserts = fake.events.filter(
      (e) => e.sql === INSERT_PAGE_UPDATE_SQL && e.params[1] === kidCopyId,
    );
    expect(kidInserts, 'first update ran, second update threw').toHaveLength(2);
    expect(fake.control).toContain('ROLLBACK');
    expect(fake.state().docUpdates.filter((d) => d.page_id === kidCopyId)).toEqual([]);
    const replay = async (pid: string) =>
      (await pgUpdates.replay(UID, WS, pid, '0', 10)).updates.map((u) => u.update);
    expect(await replay(rootCopyId)).toEqual(
      ['r1', 'r2'].map((t) => Buffer.from(t).toString('base64')),
    );
    expect(await replay(kidCopyId)).toEqual([]);
    expect(await replay(kid2CopyId)).toEqual([
      Buffer.from('g1').toString('base64'),
      Buffer.from('g2').toString('base64'),
    ]);
    expect(
      fake
        .state()
        .docUpdates.filter((d) => sourceUpdatesBefore.some((s) => s.page_id === d.page_id)),
      'original source updates still present',
    ).toHaveLength(7);
    const originalsNow = fake
      .state()
      .docUpdates.filter((d) => sourceUpdatesBefore.some((s) => s.page_id === d.page_id))
      .map((d) => ({ page_id: d.page_id, seq: d.seq, update: d.update }));
    expect(originalsNow).toEqual(sourceUpdatesBefore);
  });
});
