import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import {
  CHAIN_GRANTS_CTE_SQL,
  DELETE_PAGE_GRANT_SQL,
  LIST_PAGE_GRANTS_SQL,
  LOCK_WORKSPACE_SQL,
  MEMBERSHIP_SQL,
  PAGE_ID_SQL,
  createPostgresWorkspacePageStore,
} from '../src/postgres-store';
import type { PageGrantDto, WorkspacePageStore } from '../src/repository';
import { runServer } from '../src/server';

const W_A = '11111111-1111-4111-8111-111111111111';
const W_B = '22222222-2222-4222-8222-222222222222';
const M = 'aaaaaaaa-0000-4000-8000-000000000001';
const A = 'dddddddd-0000-4000-8000-000000000004';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';
const X = 'eeeeeeee-0000-4000-8000-000000000005';

type GrantItem = { pageId: string; userId: string; level: string };

class Out {
  text = '';
  write(s: string): void {
    this.text += s;
  }
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startRunServer(store: WorkspacePageStore) {
  const signals = new EventEmitter();
  const stdout = new Out();
  const stderr = new Out();
  const exitP = runServer({
    env: { API_HOST: '127.0.0.1', API_PORT: '0' },
    signals,
    stdout,
    stderr,
    stopLimitMs: 2_000,
    store,
  });
  cleanups.push(async () => {
    if (signals.listenerCount('SIGTERM') > 0) {
      signals.emit('SIGTERM');
      expect(await exitP).toBe(0);
    }
  });
  let url = '';
  for (let i = 0; i < 200 && url === ''; i++) {
    const line = stdout.text.split('\n').find((l) => l.startsWith('Listening on http://'));
    url = line === undefined ? '' : line.slice('Listening on '.length).trim();
    if (url === '') await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (url === '') throw new Error(`runServer did not listen: ${stderr.text} ${stdout.text}`);
  return { url, signals, stderr };
}

async function api(
  ctx: { url: string },
  user: string | undefined,
  method: string,
  path: string,
  body?: unknown,
) {
  const headers: Record<string, string> = {};
  if (user !== undefined) headers['authorization'] = `Bearer stub:${user}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const payload =
    body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(`${ctx.url}${path}`, {
    method,
    headers,
    ...(payload === undefined ? {} : { body: payload }),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: () => JSON.parse(text) as unknown,
  };
}

const collectionPath = (ws: string, pid: string) => `/v1/workspaces/${ws}/pages/${pid}/grants`;
const itemPath = (ws: string, pid: string, uid: string) => `${collectionPath(ws, pid)}/${uid}`;
const codeOf = (r: { json: () => unknown }) => (r.json() as { error: { code: string } }).error.code;

async function listAsManager(ctx: { url: string }, ws: string, pid: string): Promise<GrantItem[]> {
  const r = await api(ctx, M, 'GET', collectionPath(ws, pid));
  expect(r.status, r.text).toBe(200);
  const body = r.json() as { grants: GrantItem[] };
  expect(Object.keys(body)).toEqual(['grants', 'groupGrants']);
  expect(Array.isArray(body.grants)).toBe(true);
  for (const item of body.grants) {
    expect(Object.keys(item).sort()).toEqual(['level', 'pageId', 'userId']);
    expect(item.pageId).toBe(pid);
  }
  const ids = body.grants.map((g) => g.userId);
  expect(ids).toEqual([...ids].sort());
  return body.grants;
}

async function seedFixture() {
  const store = createInMemoryWorkspacePageStore({
    workspaces: [
      { id: W_A, name: 'WA', slug: W_A, memberIds: [M, A, B, C] },
      { id: W_B, name: 'WB', slug: W_B, memberIds: [X] },
    ],
  });
  const ctx = await startRunServer(store);
  const parent = await store.createPage(M, W_A, { title: 'parent' });
  const page = await store.createPage(M, W_A, { title: 'page', parentId: parent.id });
  await store.putPageGrant?.(M, W_A, parent.id, C, 'read');
  expect(await store.pageAccessLevel?.(C, W_A, page.id)).toBe('read');
  return { ...ctx, store, pid: page.id, parentId: parent.id };
}

describe('page grant list and revoke (in-memory over runServer)', () => {
  it('covers the full list/revoke contract over HTTP', async () => {
    const fx = await seedFixture();
    const { store, pid } = fx;
    const ctx = { url: fx.url };

    const emptyBefore = await api(ctx, M, 'GET', collectionPath(W_A, pid));
    expect(emptyBefore.status).toBe(200);
    expect(emptyBefore.json()).toEqual({ grants: [], groupGrants: [] });

    const putA = await api(ctx, M, 'PUT', itemPath(W_A, pid, A), { level: 'read' });
    const putB = await api(ctx, M, 'PUT', itemPath(W_A, pid, B), { level: 'edit' });
    expect([putA.status, putB.status]).toEqual([200, 200]);
    expect(putA.json()).toEqual({ pageId: pid, userId: A, level: 'read' });
    expect(putB.json()).toEqual({ pageId: pid, userId: B, level: 'edit' });

    const initialList = await listAsManager(ctx, W_A, pid);
    expect(initialList).toEqual([
      { pageId: pid, userId: B, level: 'edit' },
      { pageId: pid, userId: A, level: 'read' },
    ]);
    expect(initialList.map((g) => g.userId)).toEqual([A, B].sort());

    const putC = await api(ctx, C, 'PUT', itemPath(W_A, pid, B), { level: 'none' });
    expect(putC.status).toBe(403);
    expect(putC.json()).toEqual({ error: 'forbidden' });
    const getC = await api(ctx, C, 'GET', collectionPath(W_A, pid));
    expect(getC.status).toBe(putC.status);
    expect(getC.text).not.toContain(A);
    const delC1 = await api(ctx, C, 'DELETE', itemPath(W_A, pid, A));
    const delC2 = await api(ctx, C, 'DELETE', itemPath(W_A, pid, B), { ignored: 'body' });
    expect(delC1.status).toBe(putC.status);
    expect(delC2.status).toBe(putC.status);
    expect(await listAsManager(ctx, W_A, pid)).toEqual(initialList);

    const putCross = await api(ctx, X, 'PUT', itemPath(W_A, pid, A), { level: 'edit' });
    const getCross = await api(ctx, X, 'GET', collectionPath(W_A, pid));
    const delCross = await api(ctx, X, 'DELETE', itemPath(W_A, pid, A));
    expect(getCross.status).toBe(putCross.status);
    expect(delCross.status).toBe(putCross.status);
    expect(await listAsManager(ctx, W_A, pid)).toEqual(initialList);

    const crossPagePut = await api(ctx, X, 'PUT', itemPath(W_B, pid, X), { level: 'edit' });
    expect(crossPagePut.status).toBe(404);
    expect((await api(ctx, X, 'GET', collectionPath(W_B, pid))).status).toBe(crossPagePut.status);
    expect((await api(ctx, X, 'DELETE', itemPath(W_B, pid, A))).status).toBe(crossPagePut.status);
    expect(await listAsManager(ctx, W_A, pid)).toEqual(initialList);

    const rawDel = await fetch(`${ctx.url}${itemPath(W_A, pid, A)}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer stub:${M}` },
    });
    expect(rawDel.status).toBe(204);
    expect(rawDel.headers.get('cache-control')).toBe('no-store');
    expect(await rawDel.text()).toBe('');
    const afterDelA = await listAsManager(ctx, W_A, pid);
    expect(afterDelA.map((g) => g.userId)).toEqual([B]);
    expect(afterDelA[0]).toEqual({ pageId: pid, userId: B, level: 'edit' });

    expect((await api(ctx, M, 'DELETE', itemPath(W_A, pid, A))).status).toBe(204);
    const randomTarget = await api(ctx, M, 'DELETE', itemPath(W_A, pid, randomUUID()));
    expect(randomTarget.status).toBe(204);
    expect(randomTarget.text).toBe('');

    const nonMemberTargetPut = await api(ctx, M, 'PUT', itemPath(W_A, pid, X), {
      level: 'read',
    });
    expect(nonMemberTargetPut.status).toBe(400);
    expect((await api(ctx, M, 'DELETE', itemPath(W_A, pid, X))).status).toBe(204);

    const nonePut = await api(ctx, M, 'PUT', itemPath(W_A, pid, A), { level: 'none' });
    expect(nonePut.status).toBe(200);
    expect(await store.pageAccessLevel?.(A, W_A, pid)).toBe('none');
    expect((await listAsManager(ctx, W_A, pid)).map((g) => g.userId)).toEqual([A, B].sort());
    expect(await listAsManager(ctx, W_A, pid)).toContainEqual({
      pageId: pid,
      userId: A,
      level: 'none',
    });
    expect((await api(ctx, M, 'DELETE', itemPath(W_A, pid, A))).status).toBe(204);
    expect(await store.pageAccessLevel?.(A, W_A, pid)).toBe('manage');
    expect((await listAsManager(ctx, W_A, pid)).map((g) => g.userId)).toEqual([B]);

    const badTarget = await api(ctx, M, 'DELETE', itemPath(W_A, pid, 'bad'));
    expect(badTarget.status).toBe(400);
    expect(codeOf(badTarget)).toBe('invalid_body');
    expect((await api(ctx, M, 'GET', `/v1/workspaces/${W_A}/pages/bad/grants`)).status).toBe(400);
    expect(codeOf(await api(ctx, M, 'GET', `/v1/workspaces/bad/pages/${pid}/grants`))).toBe(
      'invalid_workspace_id',
    );
    expect(codeOf(await api(ctx, M, 'DELETE', itemPath('bad', pid, A)))).toBe(
      'invalid_workspace_id',
    );
    expect(codeOf(await api(ctx, M, 'DELETE', itemPath(W_A, 'bad', A)))).toBe('invalid_page_id');

    const missingPage = randomUUID();
    const getMissing = await api(ctx, M, 'GET', collectionPath(W_A, missingPage));
    const delMissing = await api(ctx, M, 'DELETE', itemPath(W_A, missingPage, A));
    expect(getMissing.status).toBe(404);
    expect(codeOf(getMissing)).toBe('page_not_found');
    expect(delMissing.status).toBe(404);
    expect(codeOf(delMissing)).toBe('page_not_found');

    const noAuthGet = await api(ctx, undefined, 'GET', collectionPath(W_A, pid));
    const noAuthDel = await api(ctx, undefined, 'DELETE', itemPath(W_A, pid, B));
    expect([noAuthGet.status, noAuthDel.status]).toEqual([401, 401]);
    expect(codeOf(noAuthGet)).toBe('invalid_token');

    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const r = await api(ctx, M, method, collectionPath(W_A, pid), { level: 'read' });
      expect(r.status).toBe(405);
      expect(r.headers.get('allow')).toBe('GET');
    }
    for (const method of ['GET', 'PATCH', 'POST']) {
      const r = await api(
        ctx,
        M,
        method,
        itemPath(W_A, pid, B),
        method === 'GET' ? undefined : { level: 'read' },
      );
      expect(r.status).toBe(405);
      expect(r.headers.get('allow')).toBe('PUT, DELETE');
    }

    const putStillWorks = await api(ctx, M, 'PUT', itemPath(W_A, pid, A), { level: 'comment' });
    expect(putStillWorks.status).toBe(200);
    expect(putStillWorks.json()).toEqual({ pageId: pid, userId: A, level: 'comment' });
    expect((await api(ctx, M, 'PUT', itemPath(W_A, pid, A), { level: 'owner' })).status).toBe(400);
    expect((await api(ctx, M, 'PUT', itemPath(W_A, pid, A))).status).toBe(400);
    expect((await api(ctx, M, 'GET', collectionPath(W_A, pid))).json()).toEqual({
      grants: [
        { pageId: pid, userId: B, level: 'edit' },
        { pageId: pid, userId: A, level: 'comment' },
      ],
      groupGrants: [],
    });
    expect(fx.stderr.text).toBe('');
  });

  it('revokes seeded mixed-case userId grants listed under lowercase IDs', async () => {
    const pid = '33333333-3333-4333-8333-333333333333';
    const aMixed = 'DdDdDDdd-0000-4000-8000-000000000004';
    expect(aMixed.toLowerCase()).toBe(A);
    const store = createInMemoryWorkspacePageStore({
      workspaces: [{ id: W_A, name: 'WA', slug: W_A, memberIds: [M, A, B] }],
      pages: [{ id: pid, workspaceId: W_A, title: 'seeded-page', kind: 'page' }],
      grants: [
        { workspaceId: W_A, pageId: pid.toUpperCase(), userId: aMixed, level: 'none' },
        { workspaceId: W_A, pageId: pid.toUpperCase(), userId: B.toUpperCase(), level: 'read' },
      ],
    });
    const ctx = await startRunServer(store);
    const http = { url: ctx.url };

    expect(await store.pageAccessLevel?.(A, W_A, pid)).toBe('none');
    expect((await store.listPages(A, W_A)).map((p) => p.id)).toEqual([]);
    expect(await store.pageAccessLevel?.(B, W_A, pid)).toBe('read');

    const listed = await listAsManager(http, W_A, pid);
    expect(listed).toEqual([
      { pageId: pid, userId: B, level: 'read' },
      { pageId: pid, userId: A, level: 'none' },
    ]);

    const delA = await api(http, M, 'DELETE', itemPath(W_A, pid, A));
    expect(delA.status).toBe(204);
    expect(delA.text).toBe('');
    expect(await listAsManager(http, W_A, pid)).toEqual([
      { pageId: pid, userId: B, level: 'read' },
    ]);
    expect(await store.pageAccessLevel?.(A, W_A, pid)).toBe('manage');
    expect((await store.listPages(A, W_A)).map((p) => p.id)).toEqual([pid]);

    const delBUpper = await api(http, M, 'DELETE', itemPath(W_A, pid, B.toUpperCase()));
    expect(delBUpper.status).toBe(204);
    expect(await listAsManager(http, W_A, pid)).toEqual([]);
    expect(await store.pageAccessLevel?.(B, W_A, pid)).toBe('manage');
    expect(ctx.stderr.text).toBe('');
  });

  it('returns 404 page_not_found when optional store methods are absent without touching PUT', async () => {
    const inner = createInMemoryWorkspacePageStore({
      workspaces: [{ id: W_A, name: 'WA', slug: W_A, memberIds: [M, A, B] }],
    });
    const pid = (await inner.createPage(M, W_A, { title: 'p' })).id;
    const putPageGrant = inner.putPageGrant?.bind(inner);
    if (putPageGrant === undefined) throw new Error('expected putPageGrant');
    const partial: WorkspacePageStore = {
      listWorkspaces: inner.listWorkspaces.bind(inner),
      createWorkspace: inner.createWorkspace.bind(inner),
      listPages: inner.listPages.bind(inner),
      createPage: inner.createPage.bind(inner),
      updatePage: inner.updatePage.bind(inner),
      deletePage: inner.deletePage.bind(inner),
      putPageGrant,
    };
    const ctx = await startRunServer(partial);

    const listRes = await api(ctx, M, 'GET', collectionPath(W_A, pid));
    expect(listRes.status).toBe(404);
    expect(codeOf(listRes)).toBe('page_not_found');

    const delRes = await api(ctx, M, 'DELETE', itemPath(W_A, pid, A));
    expect(delRes.status).toBe(404);
    expect(codeOf(delRes)).toBe('page_not_found');

    const putRes = await api(ctx, M, 'PUT', itemPath(W_A, pid, A), { level: 'read' });
    expect(putRes.status).toBe(200);
  });
});

describe('Postgres store listPageGrants/deletePageGrant SQL and auth parity (fake pool)', () => {
  type StoredGrant = {
    workspace_id: string;
    page_id: string;
    user_id: string | null;
    group_id: string | null;
    level: string;
  };

  function wireStore() {
    const pages = new Map<string, string>();
    const members = new Map<string, Set<string>>();
    const grants: StoredGrant[] = [];
    const txSqls: string[] = [];
    const txLog: string[] = [];
    const paramsSeen: unknown[][] = [];
    let poolQueryCalls = 0;
    let adminQueryCalls = 0;
    let badRow = false;
    const groupId = randomUUID();

    const runSql = (sql: string, params: unknown[]) => {
      txLog.push(sql);
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (sql.startsWith('SELECT set_config')) return { rows: [] };
      txSqls.push(sql);
      paramsSeen.push(params);
      if (sql === MEMBERSHIP_SQL) {
        const set = members.get(String(params[0]));
        return { rows: set?.has(String(params[1])) ? [{ '?column?': 1 }] : [] };
      }
      if (sql === LOCK_WORKSPACE_SQL) return { rows: [{ id: params[0] }] };
      if (sql === PAGE_ID_SQL) {
        return pages.get(String(params[1])) === String(params[0])
          ? { rows: [{ id: params[1] }] }
          : { rows: [] };
      }
      if (sql === CHAIN_GRANTS_CTE_SQL) {
        const [ws, pid, uid] = params.map(String);
        if (pages.get(pid) !== ws) return { rows: [] };
        const found = grants.find(
          (g) => g.workspace_id === ws && g.page_id === pid && g.user_id === uid,
        );
        return { rows: [{ page_id: pid, depth: 0, level: found?.level ?? null }] };
      }
      if (sql === LIST_PAGE_GRANTS_SQL) {
        if (badRow) return { rows: [{ page_id: String(params[1]), user_id: 42, level: 'read' }] };
        const rows = grants
          .filter(
            (g) =>
              g.workspace_id === String(params[0]) &&
              g.page_id === String(params[1]) &&
              g.user_id !== null,
          )
          .sort((a, b) => {
            const au = String(a.user_id);
            const bu = String(b.user_id);
            return au < bu ? -1 : au > bu ? 1 : 0;
          })
          .map((g) => ({ page_id: g.page_id, user_id: g.user_id, level: g.level }));
        return { rows };
      }
      if (sql === DELETE_PAGE_GRANT_SQL) {
        const [ws, pid, uid] = params.map(String);
        const before = grants.length;
        for (let i = grants.length - 1; i >= 0; i--) {
          const g = grants[i];
          if (g !== undefined && g.workspace_id === ws && g.page_id === pid && g.user_id === uid) {
            grants.splice(i, 1);
          }
        }
        return { rows: [], rowCount: before - grants.length };
      }
      throw new Error(`unexpected SQL in fake pool: ${sql}`);
    };

    const client = {
      connection: { stream: { write: () => true } },
      query: async (sql: string, params: unknown[] = []) => runSql(sql, params),
      release: () => {},
    };
    const pool = {
      connect: async () => client,
      query: async () => {
        poolQueryCalls += 1;
        throw new Error('pool.query must not be used');
      },
    } as unknown as Pool;
    const adminPool = {
      query: async () => {
        adminQueryCalls += 1;
        throw new Error('adminPool must not be used');
      },
    } as unknown as Pool;

    members.set(W_A, new Set([M, A, B, C]));
    pages.set('33333333-3333-4333-8333-333333333333', W_A);
    const pid = '33333333-3333-4333-8333-333333333333';
    const putLevel = (uid: string, level: string) => {
      const existing = grants.find(
        (g) => g.workspace_id === W_A && g.page_id === pid && g.user_id === uid,
      );
      if (existing) existing.level = level;
      else grants.push({ workspace_id: W_A, page_id: pid, user_id: uid, group_id: null, level });
    };
    putLevel(A, 'read');
    putLevel(B, 'edit');
    putLevel(C, 'none');
    grants.push({
      workspace_id: W_A,
      page_id: pid,
      user_id: null,
      group_id: groupId,
      level: 'manage',
    });

    const store = createPostgresWorkspacePageStore({ pool, adminPool });
    return {
      store,
      pid,
      txSqls,
      txLog,
      paramsSeen,
      grants,
      putLevel,
      setBadRow: (v: boolean) => {
        badRow = v;
      },
      counts: () => ({ poolQueryCalls, adminQueryCalls }),
    };
  }

  it('runs exact bound SQL in withWorkspaceTransaction on RLS pool after putPageGrant auth chain', async () => {
    const w = wireStore();
    expect(LIST_PAGE_GRANTS_SQL).toBe(
      'SELECT page_id, user_id, level FROM grants WHERE workspace_id = $1 AND page_id = $2 AND user_id IS NOT NULL ORDER BY user_id ASC',
    );
    expect(DELETE_PAGE_GRANT_SQL).toBe(
      'DELETE FROM grants WHERE workspace_id = $1 AND page_id = $2 AND user_id = $3',
    );
    expect(w.store.listPageGrants).toBeDefined();
    expect(w.store.deletePageGrant).toBeDefined();
    if (!w.store.listPageGrants || !w.store.deletePageGrant) throw new Error('methods missing');

    const listed: readonly PageGrantDto[] = await w.store.listPageGrants(
      M.toUpperCase(),
      W_A.toUpperCase(),
      w.pid.toUpperCase(),
    );
    expect(listed).toEqual([
      { pageId: w.pid, userId: B, level: 'edit' },
      { pageId: w.pid, userId: C, level: 'none' },
      { pageId: w.pid, userId: A, level: 'read' },
    ]);
    expect(w.txSqls).toEqual([
      MEMBERSHIP_SQL,
      PAGE_ID_SQL,
      CHAIN_GRANTS_CTE_SQL,
      LIST_PAGE_GRANTS_SQL,
    ]);

    expect(w.txLog).toEqual([
      'BEGIN',
      expect.stringContaining('set_config'),
      ...[MEMBERSHIP_SQL, PAGE_ID_SQL, CHAIN_GRANTS_CTE_SQL, LIST_PAGE_GRANTS_SQL],
      'COMMIT',
    ]);
    expect(w.paramsSeen.at(-1)).toEqual([W_A, w.pid]);

    w.txSqls.length = 0;
    w.txLog.length = 0;
    await w.store.deletePageGrant(M, W_A, w.pid, A.toUpperCase());
    expect(w.txSqls).toEqual([
      MEMBERSHIP_SQL,
      LOCK_WORKSPACE_SQL,
      PAGE_ID_SQL,
      CHAIN_GRANTS_CTE_SQL,
      DELETE_PAGE_GRANT_SQL,
    ]);
    expect(w.paramsSeen.at(-1)).toEqual([W_A, w.pid, A]);
    for (const sql of w.txSqls) expect(sql).not.toContain(A);

    await w.store.deletePageGrant(M, W_A, w.pid, A);
    await w.store.deletePageGrant(M, W_A, w.pid, randomUUID());
    expect(w.grants.filter((g) => g.user_id === A)).toHaveLength(0);
    expect(w.grants.some((g) => g.group_id !== null)).toBe(true);
    expect(w.grants.find((g) => g.user_id === B)?.level).toBe('edit');
    expect(w.counts()).toEqual({ poolQueryCalls: 0, adminQueryCalls: 0 });
  });

  it('denies non-managers and non-members identically to putPageGrant with rollback and no DML', async () => {
    const w = wireStore();
    if (!w.store.listPageGrants || !w.store.deletePageGrant || !w.store.putPageGrant)
      throw new Error('methods missing');
    for (const caller of [C, X]) {
      await expect(w.store.putPageGrant(caller, W_A, w.pid, B, 'read')).rejects.toMatchObject({
        code: 'forbidden',
      });
      await expect(w.store.listPageGrants(caller, W_A, w.pid)).rejects.toMatchObject({
        code: 'forbidden',
      });
      w.txSqls.length = 0;
      w.txLog.length = 0;
      await expect(w.store.deletePageGrant(caller, W_A, w.pid, B)).rejects.toMatchObject({
        code: 'forbidden',
      });
      expect(w.txSqls).not.toContain(DELETE_PAGE_GRANT_SQL);
      expect(w.txLog.at(-1)).toBe('ROLLBACK');
      expect(w.txLog).not.toContain('COMMIT');
    }
    await expect(w.store.listPageGrants(M, W_A, randomUUID())).rejects.toMatchObject({
      code: 'page_not_found',
    });
    await expect(w.store.deletePageGrant(M, W_A, randomUUID(), A)).rejects.toMatchObject({
      code: 'page_not_found',
    });
    expect(w.grants.find((g) => g.user_id === B)?.level).toBe('edit');

    w.setBadRow(true);
    await expect(w.store.listPageGrants(M, W_A, w.pid)).rejects.toThrow();
    w.setBadRow(false);
  });

  it('applies identical requireUuid error codes as putPageGrant', async () => {
    const w = wireStore();
    if (!w.store.listPageGrants || !w.store.deletePageGrant) throw new Error('methods missing');
    await expect(w.store.listPageGrants('bad', W_A, w.pid)).rejects.toMatchObject({
      code: 'invalid_body',
    });
    await expect(w.store.listPageGrants(M, 'bad', w.pid)).rejects.toMatchObject({
      code: 'invalid_workspace_id',
    });
    await expect(w.store.listPageGrants(M, W_A, 'bad')).rejects.toMatchObject({
      code: 'invalid_page_id',
    });
    await expect(w.store.deletePageGrant('bad', W_A, w.pid, A)).rejects.toMatchObject({
      code: 'invalid_body',
    });
    await expect(w.store.deletePageGrant(M, W_A, w.pid, 'bad')).rejects.toMatchObject({
      code: 'invalid_body',
    });
  });
});
