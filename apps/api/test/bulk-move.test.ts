import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_BULK_MOVE_PAGES,
  executeBulkMove,
  parseBulkMoveBody,
  planBulkMove,
} from '../src/bulk-move';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import {
  ALL_PAGES_SQL,
  LOCK_WORKSPACE_SQL,
  MEMBERSHIP_SQL,
  PAGES_WITH_LEVELS_SQL,
  PAGE_TREE_SQL,
  createPostgresWorkspacePageStore,
} from '../src/postgres-store';
import type { WorkspacePageStore } from '../src/repository';
import { createApiServer } from '../src/server';
import { bulkMoveHttpCases, type BulkMoveCaseEnv, type BulkMoveCaseReply } from './bulk-move-cases';

const SET_WS_SQL = "SELECT set_config('app.workspace_id', $1, true)";
const servers: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function serveStore(store: WorkspacePageStore) {
  const server = createApiServer({ store });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return async (
    user: string | null,
    method: string,
    path: string,
    body?: unknown,
    rawBody?: string,
  ): Promise<BulkMoveCaseReply> => {
    const payload =
      rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body);
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(user === null ? {} : { authorization: `Bearer stub:${user}` }),
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(payload === undefined ? {} : { body: payload }),
    });
    const text = await res.text();
    return {
      status: res.status,
      json: text === '' ? null : (JSON.parse(text) as unknown),
      allow: res.headers.get('allow'),
    };
  };
}

function memoryEnv(): { base: Omit<BulkMoveCaseEnv, 'call'>; store: WorkspacePageStore } {
  const userPool = Array.from({ length: 200 }, () => randomUUID());
  let next = 0;
  const store = createInMemoryWorkspacePageStore({ knownUserIds: userPool });
  return {
    store,
    base: {
      freshUser: () => userPool[next++]!,
      createWorkspace: async (memberIds) => {
        const owner = memberIds[0]!;
        const slug = `bm-${randomUUID().slice(0, 8)}`;
        const created = await store.createWorkspace(owner, { name: 'BM', slug });
        for (const uid of memberIds.slice(1))
          await store.addWorkspaceMember!(owner, created.id, { userId: uid });
        return created.id;
      },
      createPage: (userId, ws, input) => store.createPage(userId, ws, input),
      trash: async (userId, pageId) => store.trashPage!(userId, pageId),
      grant: async (actorId, ws, pageId, targetId, level) =>
        store.putPageGrant!(actorId, ws, pageId, targetId, level).then(() => undefined),
      listPages: (userId, ws) => store.listPages(userId, ws),
    },
  };
}

interface SnapRow {
  id: string;
  ws: string;
  title: string;
  parent_id: string | null;
  icon: string | null;
  cover: string | null;
  trashed: boolean;
}

const toPgRow = (r: SnapRow) => ({
  id: r.id,
  title: r.title,
  parent_id: r.parent_id,
  kind: 'page',
  icon: r.icon,
  cover: r.cover,
});

/**
 * Real `postgres-store` `bulkMovePages` (snapshot tx, planner, runner) against a tiny in-memory RLS
 * transaction pool. `updatePage` delegates to a real in-memory store model so `pnpm test` needs no
 * database; real Postgres `updatePage` SQL/closure parity is proven in `workspace-pages.integration.ts`.
 */
function pgUnitEnv() {
  const userPool = Array.from({ length: 200 }, () => randomUUID());
  let next = 0;
  const mem = createInMemoryWorkspacePageStore({ knownUserIds: userPool });
  const rows: SnapRow[] = [];
  const members = new Map<string, Set<string>>();
  const grants = new Map<string, Map<string, Map<string, AccessLevel>>>();
  const stats = { poolDirectQuery: 0, adminQuery: 0, nonTxQuery: 0 };

  const txPool = {
    async connect() {
      let inTx = false;
      const query = async (sqlInput: unknown, paramsInput?: unknown) => {
        const sql = String(sqlInput);
        const p = Array.isArray(paramsInput) ? paramsInput : [];
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
          inTx = sql === 'BEGIN';
          return { rows: [] };
        }
        if (sql === SET_WS_SQL) return { rows: [] };
        if (!inTx) {
          stats.nonTxQuery += 1;
          throw new Error(`Query outside transaction: ${sql}`);
        }
        const ws = String(p[0] ?? '').toLowerCase();
        if (sql === MEMBERSHIP_SQL) {
          const ok = members.get(ws)?.has(String(p[1] ?? '').toLowerCase());
          return { rows: ok ? [{ ok: 1 }] : [] };
        }
        if (sql === LOCK_WORKSPACE_SQL) return { rows: [{ id: ws }] };
        const wsRows = rows.filter((r) => r.ws === ws);
        if (sql === PAGE_TREE_SQL)
          return { rows: wsRows.map(({ id, parent_id }) => ({ id, parent_id })) };
        const live = wsRows.filter((r) => !r.trashed).map(toPgRow);
        if (sql === ALL_PAGES_SQL) return { rows: live };
        if (sql === PAGES_WITH_LEVELS_SQL) {
          const uid = String(p[1] ?? '').toLowerCase();
          return {
            rows: live.map((r) => ({ ...r, level: grants.get(ws)?.get(r.id)?.get(uid) ?? null })),
          };
        }
        throw new Error(`Unexpected snapshot SQL: ${sql}`);
      };
      return { query, release: () => {} } as unknown as PoolClient;
    },
    async query() {
      stats.poolDirectQuery += 1;
      throw new Error('pool.query must not be used');
    },
  } as unknown as Pool;
  const adminPool = {
    async query() {
      stats.adminQuery += 1;
      throw new Error('adminPool must not be used by bulkMovePages');
    },
  } as unknown as Pool;

  const store = createPostgresWorkspacePageStore({ pool: txPool, adminPool });
  const updateSpy = vi.spyOn(store, 'updatePage').mockImplementation(async (uid, pid, patch) => {
    const res = await mem.updatePage(uid, pid, patch);
    const row = rows.find((r) => r.id === res.id);
    if (row !== undefined && patch.parentId !== undefined) row.parent_id = patch.parentId;
    return res;
  });

  const base: Omit<BulkMoveCaseEnv, 'call'> = {
    freshUser: () => userPool[next++]!,
    createWorkspace: async (memberIds) => {
      const owner = memberIds[0]!;
      const slug = `bm-${randomUUID().slice(0, 8)}`;
      const w = await mem.createWorkspace(owner, { name: 'BM', slug });
      for (const uid of memberIds.slice(1))
        await mem.addWorkspaceMember!(owner, w.id, { userId: uid });
      members.set(w.id, new Set(memberIds.map((m) => m.toLowerCase())));
      return w.id;
    },
    createPage: async (userId, ws, input) => {
      const p = await mem.createPage(userId, ws, input);
      rows.push({
        id: p.id,
        ws,
        title: p.title,
        parent_id: p.parentId,
        icon: p.icon,
        cover: p.cover,
        trashed: false,
      });
      return p;
    },
    trash: async (userId, pageId) => {
      await mem.trashPage!(userId, pageId);
      const target = rows.find((r) => r.id === pageId);
      if (target === undefined) throw new Error('missing row to trash');
      const ws = target.ws;
      const ids = [pageId];
      for (let i = 0; i < ids.length; i += 1)
        for (const r of rows)
          if (r.ws === ws && r.parent_id === ids[i] && !ids.includes(r.id)) ids.push(r.id);
      for (const r of rows) if (ids.includes(r.id)) r.trashed = true;
    },
    grant: async (actorId, ws, pageId, targetId, level) => {
      await mem.putPageGrant!(actorId, ws, pageId, targetId, level);
      if (!grants.has(ws)) grants.set(ws, new Map());
      const byPage = grants.get(ws)!;
      if (!byPage.has(pageId)) byPage.set(pageId, new Map());
      byPage.get(pageId)!.set(targetId.toLowerCase(), level);
    },
    listPages: (userId, ws) => store.listPages(userId, ws),
  };
  return { base, store, updateSpy, stats };
}

describe('bulk move pure helpers', () => {
  it('exports limit 100 and parses exact body into lowercase deduped IDs', () => {
    expect(MAX_BULK_MOVE_PAGES).toBe(100);
    const a = randomUUID();
    const b = randomUUID();
    expect(
      parseBulkMoveBody({ pageIds: [a.toUpperCase(), a, b], parentId: a.toUpperCase() }),
    ).toEqual({
      pageIds: [a, b],
      parentId: a,
    });
    expect(parseBulkMoveBody({ pageIds: [a], parentId: null })).toEqual({
      pageIds: [a],
      parentId: null,
    });
    for (const bad of [null, [], { pageIds: [a] }, { pageIds: [] }])
      expect(() => parseBulkMoveBody(bad)).toThrowError(NotNoteError);
  });

  it('plans target kinds and static candidate skips deterministically', () => {
    const all = new Map<string, string | null>([
      ['p', null],
      ['t', null],
      ['tr', null],
      ['kid', 'p'],
    ]);
    const live = new Map<string, string | null>([
      ['p', null],
      ['t', null],
      ['kid', 'p'],
    ]);
    const readable = new Set(['p', 't', 'kid']);
    expect(planBulkMove(['t', 'p', 'kid'], 't', all, live, readable)).toEqual({
      kind: 'move',
      candidates: ['p', 'kid'],
      skipped: 1,
    });
    expect(planBulkMove(['t', 'p', 'kid'], null, all, live, readable)).toEqual({
      kind: 'move',
      candidates: ['kid'],
      skipped: 2,
    });
    expect(planBulkMove(['p'], 'missing', all, live, readable)).toEqual({ kind: 'invalidParent' });
    expect(planBulkMove(['p'], 'tr', all, live, readable)).toEqual({ kind: 'skipAll' });
    expect(planBulkMove(['p'], 't', all, live, new Set(['p']))).toEqual({
      kind: 'forbiddenParent',
    });
  });

  it('counts only expected domain refusals and never swallows other errors', async () => {
    const plan = { kind: 'move' as const, candidates: ['a', 'b', 'c'], skipped: 1 };
    const res = await executeBulkMove(plan, 4, async (id) => {
      if (id === 'a') throw new NotNoteError('forbidden', 'Forbidden');
      return { ok: true };
    });
    expect(res).toEqual({ moved: ['b', 'c'], skipped: 2 });
    await expect(
      executeBulkMove(plan, 4, async () => {
        throw new Error('connection lost');
      }),
    ).rejects.toThrow('connection lost');
    await expect(
      executeBulkMove(plan, 4, async () => {
        throw new NotNoteError('internal_error', 'unexpected');
      }),
    ).rejects.toThrow('unexpected');
  });

  it('counts resolved move no-ops (false) as skipped while true, void and objects count as moved', async () => {
    const plan = { kind: 'move' as const, candidates: ['a', 'b', 'c', 'd'], skipped: 1 };
    const seen: string[] = [];
    const res = await executeBulkMove(plan, 5, async (id) => {
      seen.push(id);
      if (id === 'b' || id === 'd') return false;
      if (id === 'c') return undefined;
      return true;
    });
    expect(res).toEqual({ moved: ['a', 'c'], skipped: 3 });
    expect(seen).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('in-memory store bulk move over HTTP', () => {
  for (const [name, run] of bulkMoveHttpCases) {
    it(name, async () => {
      const { base, store } = memoryEnv();
      const call = await serveStore(store);
      await run({ ...base, call });
    });
  }
});

describe('Postgres store bulkMovePages orchestration over HTTP (unit, no DB)', () => {
  for (const [name, run] of bulkMoveHttpCases) {
    it(name, async () => {
      const { base, store, stats } = pgUnitEnv();
      const call = await serveStore(store);
      await run({ ...base, call });
      expect(stats).toEqual({ poolDirectQuery: 0, adminQuery: 0, nonTxQuery: 0 });
    });
  }

  it('delegates each moved page to updatePage with only parentId and propagates non-domain failures', async () => {
    const { base, store, updateSpy, stats } = pgUnitEnv();
    const owner = base.freshUser();
    const ws = await base.createWorkspace([owner]);
    const dest = await base.createPage(owner, ws, { title: 'D', icon: '⭐' });
    const a = await base.createPage(owner, ws, { title: 'A' });
    const b = await base.createPage(owner, ws, { title: 'B' });

    const res = await store.bulkMovePages!(owner, ws, {
      pageIds: [a.id, a.id, b.id],
      parentId: dest.id,
    });
    expect(res).toEqual({ moved: [a.id, b.id], skipped: 0 });
    expect(updateSpy.mock.calls.map(([u, id, patch]) => [u, id, patch])).toEqual([
      [owner, a.id, { parentId: dest.id }],
      [owner, b.id, { parentId: dest.id }],
    ]);
    expect(updateSpy).toHaveBeenCalledTimes(2);
    for (const args of updateSpy.mock.calls) {
      expect(typeof args[3]?.onParentChanged).toBe('function');
    }
    expect(stats).toEqual({ poolDirectQuery: 0, adminQuery: 0, nonTxQuery: 0 });

    updateSpy.mockRejectedValueOnce(new Error('disk full'));
    await expect(
      store.bulkMovePages!(owner, ws, { pageIds: [b.id], parentId: null }),
    ).rejects.toThrow('disk full');
  });

  it('counts a candidate whose updatePage atomically reports parentChanged false in skipped', async () => {
    const { base, store, updateSpy } = pgUnitEnv();
    const owner = base.freshUser();
    const ws = await base.createWorkspace([owner]);
    const dest = await base.createPage(owner, ws, { title: 'D' });
    const a = await base.createPage(owner, ws, { title: 'A' });
    const b = await base.createPage(owner, ws, { title: 'B' });

    updateSpy.mockImplementation(async (_uid, _pid, _patch, options) => {
      options?.onParentChanged?.(_pid === b.id);
      return { ...a, id: _pid, parentId: dest.id };
    });

    const res = await store.bulkMovePages!(owner, ws, {
      pageIds: [a.id, b.id],
      parentId: dest.id,
    });
    expect(res).toEqual({ moved: [b.id], skipped: 1 });
  });
});

describe('updatePage onParentChanged atomic outcome', () => {
  it('in-memory updatePage reports parent change true then false and never on refusal', async () => {
    const { store } = memoryEnv();
    const owner = randomUUID();
    const stranger = randomUUID();
    const ws = (
      await store.createWorkspace(owner, { name: 'W', slug: `w-${randomUUID().slice(0, 8)}` })
    ).id;
    const dest = await store.createPage(owner, ws, { title: 'D' });
    const p = await store.createPage(owner, ws, { title: 'P' });

    const seen: boolean[] = [];
    const onParentChanged = (changed: boolean) => {
      seen.push(changed);
    };
    const first = await store.updatePage(owner, p.id, { parentId: dest.id }, { onParentChanged });
    const second = await store.updatePage(owner, p.id, { parentId: dest.id }, { onParentChanged });
    expect(first.parentId).toBe(dest.id);
    expect(second.parentId).toBe(dest.id);
    expect(Object.keys(second).sort()).toEqual(Object.keys(first).sort());
    await expect(
      store.updatePage(stranger, p.id, { parentId: null }, { onParentChanged }),
    ).rejects.toThrowError(NotNoteError);
    expect(seen).toEqual([true, false]);
  });

  it('coordinated overlapping identical calls both snapshot old parent yet report each moved once', async () => {
    const { store } = memoryEnv();
    const owner = randomUUID();
    const ws = (
      await store.createWorkspace(owner, { name: 'W', slug: `w-${randomUUID().slice(0, 8)}` })
    ).id;
    const dest = await store.createPage(owner, ws, { title: 'D' });
    const a = await store.createPage(owner, ws, { title: 'A' });
    const b = await store.createPage(owner, ws, { title: 'B' });
    const ids = [a.id, b.id];

    const originalUpdate = store.updatePage;
    let firstPageArrivals = 0;
    let totalCalls = 0;
    let bothSawRootBeforeUpdates = true;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    let tail: Promise<void> = Promise.resolve();
    const serial = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = tail.then(fn, fn);
      tail = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };

    store.updatePage = async (uid, pid, patch, options) => {
      totalCalls += 1;
      if (pid === a.id) {
        firstPageArrivals += 1;
        const current = await store.listPages(owner, ws);
        if (current.some((p) => ids.includes(p.id) && p.parentId !== null)) {
          bothSawRootBeforeUpdates = false;
        }
        if (firstPageArrivals === 2) releaseBarrier();
        await barrier;
      }
      return serial(() => originalUpdate.call(store, uid, pid, patch, options));
    };

    let r1: Awaited<ReturnType<NonNullable<WorkspacePageStore['bulkMovePages']>>>;
    let r2: typeof r1;
    try {
      [r1, r2] = await Promise.all([
        store.bulkMovePages!(owner, ws, { pageIds: ids, parentId: dest.id }),
        store.bulkMovePages!(owner, ws, { pageIds: ids, parentId: dest.id }),
      ]);
    } finally {
      store.updatePage = originalUpdate;
    }

    expect(firstPageArrivals).toBe(2);
    expect(totalCalls).toBe(4);
    expect(bothSawRootBeforeUpdates).toBe(true);
    for (const r of [r1, r2]) {
      expect(r.moved.length + r['skipped']).toBe(ids.length);
    }
    expect([...r1.moved, ...r2.moved].sort()).toEqual([...ids].sort());
  });
});

describe('bulk move route without optional store method', () => {
  it('returns 404 workspace_not_found when custom store lacks bulkMovePages', async () => {
    const { store } = memoryEnv();
    const { bulkMovePages: _omit, ...rest } = store;
    const call = await serveStore(rest);
    const owner = randomUUID();
    const ws = await store.createWorkspace(owner, {
      name: 'W',
      slug: `w-${randomUUID().slice(0, 8)}`,
    });
    const r = await call(owner, 'POST', `/v1/workspaces/${ws.id}/pages/bulk-move`, {
      pageIds: [randomUUID()],
      parentId: null,
    });
    expect(r.status).toBe(404);
  });
});
