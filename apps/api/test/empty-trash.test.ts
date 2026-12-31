import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  emptyTrashSequence,
  planTrashEmpty,
  topTrashEntryIds,
  type TrashEmptyStepOutcome,
  type TrashSnapshot,
} from '../src/empty-trash';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import {
  EMPTY_TRASH_DELETE_SUBTREE_SQL,
  LIST_TRASH_SQL,
  LOCK_SUBTREE_ROWS_SQL,
  SUBTREE_GRANTS_SQL,
  TRASH_ENTRY_CHAIN_SQL,
} from '../src/postgres-page-trash';
import { LOCK_WORKSPACE_SQL, MEMBERSHIP_SQL, PAGE_TREE_SQL } from '../src/postgres-page-access';
import { createPostgresWorkspacePageStore } from '../src/postgres-store';
import type { WorkspacePageStore } from '../src/repository';
import { createApiServer } from '../src/server';
import { runEmptyTrashCases } from './empty-trash-cases';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function serve(store: WorkspacePageStore, onError?: (error: unknown) => void) {
  const server = createApiServer({ store, ...(onError === undefined ? {} : { onError }) });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const request = async (user: string | null, method: string, path: string, raw?: string) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(user === null ? {} : { authorization: `Bearer stub:${user}` }),
        ...(raw === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(raw === undefined ? {} : { body: raw }),
    });
    const text = await response.text();
    const json: unknown = text === '' ? null : JSON.parse(text);
    return { status: response.status, allow: response.headers.get('allow'), json };
  };
  return { baseUrl, request };
}

const errCode = (json: unknown) => (json as { error: { code: string } }).error.code;
const caught = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error & { code: string },
  );
/** A trash of `[id, parent]` entries, newest first, that `leave` changes while it is emptied. */
function trashOf(
  entries: readonly (readonly [id: string, parent: string | null])[],
  denied: readonly string[] = [],
) {
  let left = [...entries];
  const read = (): TrashSnapshot => ({
    entryIds: left.map(([id]) => id),
    deletableIds: left.map(([id]) => id).filter((id) => !denied.includes(id)),
    parentsById: new Map(left),
  });
  const leave = (...ids: readonly string[]): void => {
    left = left
      .filter(([id]) => !ids.includes(id))
      .map(([id, parent]) => [id, parent !== null && ids.includes(parent) ? null : parent]);
  };
  return { read, leave };
}
const throwing = (reason: unknown) => (): never => {
  throw reason;
};

describe('empty trash pure helpers', () => {
  it('keeps entries without ancestor candidates, via the real parent map and in order', () => {
    const parents = new Map<string, string | null>([
      ['a', null],
      ['m', 'a'],
      ['n', 'm'],
      ['s', 'p'],
      ['p', null],
    ]);
    expect(topTrashEntryIds(['n', 's', 'a'], parents)).toEqual(['s', 'a']);
    expect(topTrashEntryIds([], parents)).toEqual([]);
    const cycle = new Map<string, string | null>([
      ['x', 'y'],
      ['y', 'x'],
    ]);
    expect(topTrashEntryIds(['x'], cycle)).toEqual(['x']);
    expect(topTrashEntryIds(['x', 'y'], cycle)).toEqual([]);
  });

  it('partitions all trash entries into disjoint top groups and unattached entries', () => {
    const parents = new Map<string, string | null>([
      ['a', null],
      ['b', 'a'],
      ['pRoot', null],
      ['pSub', 'pRoot'],
      ['roKid', 'solo'],
      ['solo', null],
    ]);
    const plan = planTrashEmpty(
      ['b', 'pRoot', 'a', 'pSub', 'roKid', 'solo'],
      ['b', 'a', 'pSub', 'solo'],
      parents,
    );
    expect(plan.tops).toEqual(['a', 'pSub', 'solo']);
    expect(Object.fromEntries(plan.groups)).toEqual({
      a: ['b', 'a'],
      pSub: ['pSub'],
      solo: ['roKid', 'solo'],
    });
    expect(plan.unattached).toEqual(['pRoot']);

    const cycle = new Map<string, string | null>([
      ['x', 'y'],
      ['y', 'x'],
    ]);
    expect(planTrashEmpty(['x', 'y'], ['x', 'y'], cycle)).toEqual({
      tops: [],
      groups: new Map(),
      unattached: ['x', 'y'],
    });
  });

  it('counts every entry once as deleted or skipped and stops on the first unexpected failure', async () => {
    const removed: string[] = [];
    const trash = trashOf(
      [
        ['n1', 't1'],
        ['t1', null],
        ['t2', null],
        ['t3', null],
        ['t4', null],
        ['u1', null],
        ['u2', null],
      ],
      ['u1', 'u2'],
    );
    const ok = await emptyTrashSequence(trash.read, (id) => {
      if (id === 't2') return { status: 'skipped', deletedEntries: 0 };
      trash.leave(id, ...(id === 't1' ? ['n1'] : []));
      if (id === 't4') return { status: 'gone', deletedEntries: 0 };
      removed.push(id);
      return { status: 'deleted', deletedEntries: id === 't1' ? 2 : 1 };
    });
    expect([ok, removed]).toEqual([{ deleted: 3, skipped: 3 }, ['t1', 't3']]);

    const committed: string[] = [];
    const attempted: string[] = [];
    const failing = trashOf(
      [
        ['a', null],
        ['aN', 'a'],
        ['b', null],
        ['c', null],
        ['u', null],
      ],
      ['u'],
    );
    const failure = await caught(
      emptyTrashSequence(failing.read, (id) => {
        attempted.push(id);
        if (id === 'a') {
          committed.push(id);
          return { status: 'deleted', deletedEntries: 2 };
        }
        throw new Error('trigger exploded');
      }),
    );
    expect(failure).toMatchObject({
      code: 'trash_empty_failed',
      message: expect.stringContaining('trigger exploded'),
    });
    expect(failure?.message).toContain('2 deleted and 1 skipped');
    expect([attempted, committed]).toEqual([['a', 'b'], ['a']]);

    const one = trashOf([['x', null]]);
    const lost = await caught(
      emptyTrashSequence(one.read, throwing(new NotNoteError('workspace_not_found', 'Gone'))),
    );
    expect(lost?.code).toBe('workspace_not_found');
    expect(lost?.message).toContain('0 deleted and 0 skipped');
    expect(
      (await caught(emptyTrashSequence(one.read, throwing('plain cause'))))?.message,
    ).toContain('plain cause');
  });

  it('counts what is in the trash at the end when others change it between two steps', async () => {
    // `a` is restored before its turn: its nested entry `b` stays, so it is a top of its own now.
    const restored = trashOf([
      ['a', null],
      ['b', 'a'],
    ]);
    const steps: string[] = [];
    const afterRestore = await emptyTrashSequence(restored.read, (id) => {
      steps.push(id);
      restored.leave(id);
      return id === 'a'
        ? { status: 'gone', deletedEntries: 0 }
        : { status: 'deleted', deletedEntries: 1 };
    });
    expect([afterRestore, steps]).toEqual([{ deleted: 1, skipped: 0 }, ['a', 'b']]);

    // `n` and the denied `u` leave the trash while `t` is deleted: neither is deleted or skipped.
    const left = trashOf(
      [
        ['t', null],
        ['n', 't'],
        ['u', null],
      ],
      ['u'],
    );
    const afterLeaving = await emptyTrashSequence(left.read, () => {
      left.leave('t', 'n', 'u');
      return { status: 'deleted', deletedEntries: 1 };
    });
    expect(afterLeaving).toEqual({ deleted: 1, skipped: 0 });
  });

  it('tries an entry once and leaves entries that came later alone', async () => {
    const steps: string[] = [];
    let reads = 0;
    const result = await emptyTrashSequence(
      () => {
        reads += 1;
        const entryIds = reads === 1 ? ['x'] : ['x', `new${reads}`];
        return { entryIds, deletableIds: entryIds, parentsById: new Map() };
      },
      (id) => {
        steps.push(id);
        return { status: 'gone', deletedEntries: 0 };
      },
    );
    // `x` was put in the trash again after its turn, so it is still there.
    expect([result, steps, reads]).toEqual([{ deleted: 0, skipped: 1 }, ['x'], 2]);
  });

  it('uses tenant-filtered trash-only SQL returning entry flags for the bulk page delete', () => {
    expect(EMPTY_TRASH_DELETE_SUBTREE_SQL).toContain('workspace_id = $1');
    expect(EMPTY_TRASH_DELETE_SUBTREE_SQL).toContain('trash_root_id IS NOT NULL');
    expect(EMPTY_TRASH_DELETE_SUBTREE_SQL).not.toContain('trash_root_id IS NULL');
    expect(EMPTY_TRASH_DELETE_SUBTREE_SQL).toContain('$2::uuid[]');
    expect(EMPTY_TRASH_DELETE_SUBTREE_SQL).toContain('RETURNING (id = trash_root_id) AS entry');
  });
});

describe('empty trash over HTTP with the in-memory store', () => {
  it('tells the shared story on the in-memory store', async () => {
    const { request } = await serve(createInMemoryWorkspacePageStore());
    await runEmptyTrashCases(
      async (user, method, path, body) => {
        const r = await request(
          user,
          method,
          path,
          body === undefined ? undefined : JSON.stringify(body),
        );
        return { status: r.status, json: r.json };
      },
      { owner: randomUUID(), member: randomUUID(), outsider: randomUUID() },
      (actual, expected, label) => expect(actual, label).toEqual(expected),
    );
  });

  it('enforces auth, methods, body optionality and workspace UUID before the store', async () => {
    const baseStore = createInMemoryWorkspacePageStore();
    const ownerId = randomUUID();
    const ws = (
      await baseStore.createWorkspace(ownerId, { name: 'W', slug: 'w-' + ownerId.slice(0, 8) })
    ).id;
    const emptySpy = vi.fn(baseStore.emptyTrash);
    const { baseUrl, request } = await serve({ ...baseStore, emptyTrash: emptySpy });
    const path = `/v1/workspaces/${ws}/trash/empty`;

    const noAuth = await request(null, 'POST', path);
    expect([noAuth.status, errCode(noAuth.json)]).toEqual([401, 'invalid_token']);
    expect((await request('bad subject', 'POST', path)).status).toBe(401);
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
      const reply = await request('caller', method, path);
      expect([reply.status, reply.allow, errCode(reply.json)]).toEqual([
        405,
        'POST',
        'method_not_allowed',
      ]);
    }
    const badId = await request('caller', 'POST', '/v1/workspaces/nope/trash/empty');
    expect([badId.status, errCode(badId.json)]).toEqual([400, 'invalid_workspace_id']);
    expect(emptySpy).not.toHaveBeenCalled();

    const bare = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer stub:${ownerId}` },
    });
    expect([bare.status, bare.headers.get('cache-control')]).toEqual([200, 'no-store']);
    expect(await bare.json()).toEqual({ deleted: 0, skipped: 0 });
    expect((await request(ownerId, 'POST', path, '{}')).status).toBe(200);
    expect(emptySpy).toHaveBeenCalledTimes(2);

    const { emptyTrash: omitted, ...withoutMethod } = baseStore;
    void omitted;
    const { request: minimal } = await serve(withoutMethod);
    expect((await minimal('owner', 'POST', path)).status).toBe(404);
    expect((await minimal('owner', 'POST', '/v1/workspaces/bad/trash/empty')).status).toBe(400);
  });

  it('keeps finished deletions and returns a clear error message when a later deletion throws', async () => {
    const baseStore = createInMemoryWorkspacePageStore();
    const owner = randomUUID();
    const ws = (
      await baseStore.createWorkspace(owner, { name: 'W', slug: 's-' + owner.slice(0, 8) })
    ).id;
    const first = await baseStore.createPage(owner, ws, { title: 'First' });
    const second = await baseStore.createPage(owner, ws, { title: 'Second' });
    await baseStore.trashPage?.(owner, first.id);
    await baseStore.trashPage?.(owner, second.id);
    const onError = vi.fn();
    const both = trashOf([
      [first.id, null],
      [second.id, null],
    ]);
    const store: WorkspacePageStore = {
      ...baseStore,
      emptyTrash: (userId) =>
        emptyTrashSequence(both.read, async (id): Promise<TrashEmptyStepOutcome> => {
          if (id === second.id) throw new Error('forced store failure');
          await baseStore.deleteTrashedPage?.(userId, id);
          return { status: 'deleted', deletedEntries: 1 };
        }),
    };
    const reply = await (
      await serve(store, onError)
    ).request(owner, 'POST', `/v1/workspaces/${ws}/trash/empty`);
    expect(reply.status).toBe(500);
    expect(reply.json).toEqual({
      error: {
        code: 'trash_empty_failed',
        message: expect.stringContaining('forced store failure'),
      },
    });
    expect((reply.json as { error: { message: string } }).error.message).toContain('1 deleted');
    expect(onError).not.toHaveBeenCalled();
    expect((await baseStore.listTrash?.(owner, ws))?.map(({ id }) => id)).toEqual([second.id]);
    const restoreErr = await caught(Promise.resolve(baseStore.restorePage?.(owner, first.id)));
    expect(restoreErr?.code).toBe('page_not_found');
  });

  it('accepts an uppercase workspace UUID and drains an unsolicited body', async () => {
    const store = createInMemoryWorkspacePageStore();
    const owner = randomUUID();
    const ws = (
      await store.createWorkspace(owner, { name: 'Upper', slug: 'up-' + owner.slice(0, 8) })
    ).id;
    const first = await store.createPage(owner, ws, { title: 'First' });
    await store.createPage(owner, ws, { title: 'Child', parentId: first.id });
    const second = await store.createPage(owner, ws, { title: 'Second' });
    await store.trashPage?.(owner, first.id);
    await store.trashPage?.(owner, second.id);
    const path = `/v1/workspaces/${ws.toUpperCase()}/trash/empty`;
    const { request } = await serve(store);

    const withBody = await request(owner, 'POST', path, '{"ignored":true}');
    expect([withBody.status, withBody.json]).toEqual([200, { deleted: 2, skipped: 0 }]);
    expect(await store.listTrash?.(owner, ws)).toEqual([]);
    expect((await store.listPages(owner, ws)).map(({ id }) => id)).toEqual([]);

    const third = await store.createPage(owner, ws, { title: 'Third' });
    await store.trashPage?.(owner, third.id);
    const nullBody = await request(owner, 'POST', path, 'null');
    expect([nullBody.status, nullBody.json]).toEqual([200, { deleted: 1, skipped: 0 }]);
  });

  it('deletes a nested entry whose top is restored meanwhile, and counts no page that left', async () => {
    const store = createInMemoryWorkspacePageStore();
    const owner = randomUUID();
    const ws = (
      await store.createWorkspace(owner, { name: 'Meanwhile', slug: 'mw-' + owner.slice(0, 8) })
    ).id;
    const make = async (title: string, parentId: string | null = null) =>
      (await store.createPage(owner, ws, { title, parentId })).id;
    const trash = async (...ids: readonly string[]) => {
      for (const id of ids) await store.trashPage?.(owner, id);
    };
    const listed = async () => (await store.listTrash?.(owner, ws))?.map(({ id }) => id);

    // Two tops, so that whichever goes first the other is restored before its turn.
    const [a, c] = [await make('A'), await make('C')];
    const [b, d] = [await make('B', a), await make('D', c)];
    await trash(b, d, a, c);
    const emptying = store.emptyTrash?.(owner, ws);
    const restored: string[] = [];
    for (const id of [a, c])
      await store.restorePage?.(owner, id).then(
        () => restored.push(id),
        () => undefined,
      );
    expect(restored.length).toBeGreaterThan(0);
    expect(await emptying).toEqual({ deleted: 4 - restored.length, skipped: 0 });
    expect(await listed()).toEqual([]);
    expect((await store.listPages(owner, ws)).map(({ id }) => id).sort()).toEqual(restored.sort());
    expect(await store.emptyTrash?.(owner, ws)).toEqual({ deleted: 0, skipped: 0 });
  });

  it('counts each trashed subtree once across concurrent in-memory empty calls', async () => {
    const store = createInMemoryWorkspacePageStore();
    const owner = randomUUID();
    const ws = (
      await store.createWorkspace(owner, { name: 'Race', slug: 'ra-' + owner.slice(0, 8) })
    ).id;
    const ids = [];
    for (let index = 0; index < 4; index += 1) {
      const parent = await store.createPage(owner, ws, { title: `P${index}` });
      const nested = await store.createPage(owner, ws, {
        title: `N${index}`,
        parentId: parent.id,
      });
      await store.trashPage?.(owner, nested.id);
      await store.trashPage?.(owner, parent.id);
      ids.push(parent.id, nested.id);
    }
    expect(await store.listTrash?.(owner, ws)).toHaveLength(8);

    const [left, right] = await Promise.all([
      store.emptyTrash?.(owner, ws),
      store.emptyTrash?.(owner, ws),
    ]);
    const { deleted: leftDeleted = 0, skipped: leftSkipped = 0 } = left ?? {};
    const { deleted: rightDeleted = 0, skipped: rightSkipped = 0 } = right ?? {};
    expect({ deleted: leftDeleted + rightDeleted, skipped: leftSkipped }).toEqual({
      deleted: 8,
      skipped: 0,
    });
    expect(rightSkipped).toBe(0);
    expect(await store.listTrash?.(owner, ws)).toEqual([]);
    expect(await store.listPages(owner, ws)).toEqual([]);
    expect(await store.emptyTrash?.(owner, ws)).toEqual({ deleted: 0, skipped: 0 });
    for (const id of ids) {
      expect((await caught(Promise.resolve(store.restorePage?.(owner, id))))?.code).toBe(
        'page_not_found',
      );
    }
  });
});

type FakePage = {
  id: string;
  parent_id: string | null;
  trash_root_id: string | null;
  trashed_at: string;
};
type FakeCheckout = { sql: string[]; committed: boolean; rolledBack: boolean; released: number };

/** Transactional in-memory fake of the RLS pool for `emptyTrash`; opens no sockets. */
function fakeRlsPool(options: {
  readonly ws: string;
  readonly uid: string;
  readonly pages: readonly FakePage[];
  readonly grants?: ReadonlyMap<string, string>;
  readonly databaseGrants?: ReadonlyMap<string, string>;
  readonly failOnPageId?: string;
  /** Changes the committed pages before the transaction with this index starts. */
  readonly before?: ReadonlyMap<number, (pages: Map<string, FakePage>) => void>;
}) {
  const copy = (m: ReadonlyMap<string, FakePage>) => new Map([...m].map(([k, v]) => [k, { ...v }]));
  let committed = copy(new Map(options.pages.map((p) => [p.id, p])));
  const grants = options.grants ?? new Map<string, string>();
  const dbGrants = options.databaseGrants ?? new Map<string, string>();
  const checkouts: FakeCheckout[] = [];
  const state = { poolQueries: 0, member: true };
  const lvl = (page_id: string) => {
    const key = `${page_id}:${options.uid}`;
    return { level: grants.get(key) ?? null, database_level: dbGrants.get(key) ?? null };
  };
  const chainRows = (map: ReadonlyMap<string, FakePage>, startId: string) => {
    const out: ({ page_id: string; depth: number } & ReturnType<typeof lvl>)[] = [];
    let cur = map.get(startId);
    while (cur !== undefined && !out.some((r) => r.page_id === cur?.id)) {
      out.push({ page_id: cur.id, depth: out.length, ...lvl(cur.id) });
      cur = cur.parent_id === null ? undefined : map.get(cur.parent_id);
    }
    return out;
  };
  const pool = {
    query: async () => {
      state.poolQueries += 1;
      throw new Error('pool.query must not be used');
    },
    connect: async () => {
      const checkout: FakeCheckout = { sql: [], committed: false, rolledBack: false, released: 0 };
      options.before?.get(checkouts.length)?.(committed);
      checkouts.push(checkout);
      let working = copy(committed);
      const run = async (sql: string, params: readonly unknown[] = []) => {
        checkout.sql.push(sql);
        const rows = (r: unknown[] = []) => ({ rows: r });
        if (sql === 'BEGIN') {
          working = copy(committed);
          return rows();
        }
        if (sql === 'COMMIT') {
          committed = working;
          checkout.committed = true;
          return rows();
        }
        if (sql === 'ROLLBACK') {
          working = copy(committed);
          checkout.rolledBack = true;
          return rows();
        }
        if (sql.includes('set_config') || sql === LOCK_SUBTREE_ROWS_SQL) return rows();
        if (sql === MEMBERSHIP_SQL) return rows(state.member ? [{}] : []);
        if (sql === LOCK_WORKSPACE_SQL) return rows([{ id: options.ws }]);
        if (sql === TRASH_ENTRY_CHAIN_SQL) {
          const t = working.get(String(params[1]).toLowerCase());
          return rows(t !== undefined && t.trash_root_id === t.id ? chainRows(working, t.id) : []);
        }
        if (sql === LIST_TRASH_SQL) {
          const entries = [...working.values()].filter((p) => p.trash_root_id === p.id);
          entries.sort(
            (a, b) => b.trashed_at.localeCompare(a.trashed_at) || a.id.localeCompare(b.id),
          );
          return rows(
            entries.map((p) => ({
              id: p.id,
              title: 'T',
              icon: null,
              parent_id: p.parent_id,
              trashed_at: p.trashed_at,
              trashed_by: options.uid,
              display_name: 'T',
              page_chain: chainRows(working, p.id),
              restores_to_root: false,
            })),
          );
        }
        if (sql === PAGE_TREE_SQL)
          return rows([...working.values()].map((p) => ({ id: p.id, parent_id: p.parent_id })));
        if (sql === SUBTREE_GRANTS_SQL)
          return rows(
            (params[2] as readonly string[]).map((id) => ({
              page_id: id.toLowerCase(),
              ...lvl(id.toLowerCase()),
            })),
          );
        if (sql === EMPTY_TRASH_DELETE_SUBTREE_SQL) {
          const ids = (params[1] as readonly string[]).map((id) => id.toLowerCase());
          if (options.failOnPageId !== undefined && ids.includes(options.failOnPageId))
            throw new Error('forced trigger abort');
          const removed: { entry: boolean }[] = [];
          for (const id of ids) {
            const page = working.get(id);
            if (page !== undefined && page.trash_root_id !== null) {
              removed.push({ entry: page.trash_root_id === page.id });
              working.delete(id);
            }
          }
          return rows(removed);
        }
        throw new Error('Unexpected SQL in fake pool: ' + sql);
      };
      return { query: run, release: () => void (checkout.released += 1) };
    },
  };
  return {
    pool: pool as unknown as Pool,
    checkouts,
    state,
    remainingIds: () => [...committed.keys()].sort(),
  };
}

describe('empty trash on the Postgres store over a fake RLS pool', () => {
  const ws = randomUUID();
  const uid = randomUUID();
  const pg = (id: string, parent: string | null, root: string | null, sec = '01'): FakePage => ({
    id,
    parent_id: parent,
    trash_root_id: root,
    trashed_at: `2026-01-01T00:00:${sec}.000Z`,
  });

  it('locks workspace then rows, skips restricted subtrees whole and counts entries once', async () => {
    const fake = fakeRlsPool({
      ws,
      uid,
      pages: [
        pg('a1', null, 'a1', '03'),
        pg('a2', 'a1', 'a1'),
        pg('b1', 'a2', 'b1', '05'),
        pg('s1', null, 's1', '04'),
        pg('s2', 's1', 's1'),
        pg('k1', null, 'k1', '02'),
        pg('live', null, null),
      ],
      grants: new Map([[`s2:${uid}`, 'edit']]),
    });
    const adminUsed = vi.fn(() => {
      throw new Error('adminPool must not be used');
    });
    const store = createPostgresWorkspacePageStore({
      pool: fake.pool,
      adminPool: { query: adminUsed, connect: adminUsed } as unknown as Pool,
    });
    expect(await store.emptyTrash?.(uid, ws)).toEqual({ deleted: 3, skipped: 1 });
    expect(fake.remainingIds()).toEqual(['live', 's1', 's2']);
    expect(fake.checkouts.length).toBe(5);
    for (const c of fake.checkouts)
      expect([c.released, c.committed, c.rolledBack, c.sql[0]]).toEqual([1, true, false, 'BEGIN']);
    // The first and the last transaction read the trash, also under the workspace lock.
    for (const c of [fake.checkouts[0], fake.checkouts[4]]) {
      const lockAt = c?.sql.indexOf(LOCK_WORKSPACE_SQL) ?? -1;
      expect(lockAt).toBeGreaterThan(0);
      expect(c?.sql.indexOf(LIST_TRASH_SQL)).toBeGreaterThan(lockAt);
      expect(c?.sql).not.toContain(EMPTY_TRASH_DELETE_SUBTREE_SQL);
    }
    for (const c of fake.checkouts.slice(1, -1)) {
      const sql = c.sql;
      const wsLock = sql.indexOf(LOCK_WORKSPACE_SQL);
      const chain = sql.indexOf(TRASH_ENTRY_CHAIN_SQL);
      const grantsAt = sql.indexOf(SUBTREE_GRANTS_SQL);
      expect(chain > wsLock && wsLock > sql.indexOf(MEMBERSHIP_SQL)).toBe(true);
      if (grantsAt !== -1) {
        expect(grantsAt).toBeGreaterThan(chain);
        const rowsLock = sql.indexOf(LOCK_SUBTREE_ROWS_SQL);
        if (rowsLock !== -1) {
          expect(rowsLock).toBeGreaterThan(grantsAt);
          expect(sql.indexOf(EMPTY_TRASH_DELETE_SUBTREE_SQL)).toBeGreaterThan(rowsLock);
        } else expect(sql).not.toContain(EMPTY_TRASH_DELETE_SUBTREE_SQL);
      }
    }
    expect([fake.state.poolQueries, adminUsed.mock.calls.length]).toEqual([0, 0]);
  });

  it('counts the entries still in the trash after a concurrent restore, delete or grant', async () => {
    const revive = (page: FakePage | undefined) => {
      if (page !== undefined) page.trash_root_id = null;
    };
    const seed = [pg('a', null, 'a', '02'), pg('b', 'a', 'b', '01'), pg('u', null, 'u')];
    const run = async (change: (pages: Map<string, FakePage>) => void) => {
      const fake = fakeRlsPool({
        ws,
        uid,
        pages: seed,
        grants: new Map([[`u:${uid}`, 'read']]),
        before: new Map([[1, change]]),
      });
      const store = createPostgresWorkspacePageStore({ pool: fake.pool, adminPool: fake.pool });
      const first = await store.emptyTrash?.(uid, ws);
      return [first, fake.remainingIds(), await store.emptyTrash?.(uid, ws)];
    };
    const nothing = { deleted: 0, skipped: 1 };
    // The top is restored: its nested entry is deleted on its own and not forgotten.
    expect(await run((pages) => revive(pages.get('a')))).toEqual([
      { deleted: 1, skipped: 1 },
      ['a', 'u'],
      nothing,
    ]);
    // The nested entry is restored to the root: it is not in the trash, so it is not skipped either.
    expect(
      await run((pages) => {
        pages.set('b', pg('b', null, null));
      }),
    ).toEqual([{ deleted: 1, skipped: 1 }, ['b', 'u'], nothing]);
    // Somebody else deletes the entry that the caller may not delete.
    expect(await run((pages) => void pages.delete('u'))).toEqual([
      { deleted: 2, skipped: 0 },
      [],
      { deleted: 0, skipped: 0 },
    ]);
  });

  it('rolls back only the failing subtree and keeps committed tops when a DELETE fails', async () => {
    const fake = fakeRlsPool({
      ws,
      uid,
      pages: [
        pg('t1', null, 't1', '03'),
        pg('t1c', 't1', 't1'),
        pg('t1b', 't1', 't1b', '03'),
        pg('t2', null, 't2', '02'),
        pg('t2c', 't2', 't2'),
        pg('t3', null, 't3', '01'),
      ],
      failOnPageId: 't2c',
    });
    const store = createPostgresWorkspacePageStore({ pool: fake.pool, adminPool: fake.pool });
    const error = (await store.emptyTrash?.(uid, ws).catch((e: unknown) => e)) as NotNoteError;
    expect([error.code, error instanceof NotNoteError]).toEqual(['trash_empty_failed', true]);
    expect(error.message).toContain('forced trigger abort');
    expect(error.message).toContain('2 deleted and 0 skipped');
    expect(fake.remainingIds()).toEqual(['t2', 't2c', 't3']);
    expect(fake.checkouts.map((c) => [c.committed, c.rolledBack])).toEqual([
      [true, false],
      [true, false],
      [false, true],
    ]);
  });

  it('skips on row database edit limits and checks membership and UUID', async () => {
    const seed = [
      pg('f1', null, 'f1', '02'),
      pg('row1', 'f1', 'f1', '02'),
      pg('f2', null, 'f2'),
      pg('row2', 'f2', 'f2'),
    ];
    const fake = fakeRlsPool({
      ws,
      uid,
      pages: seed,
      grants: new Map([
        [`row1:${uid}`, 'manage'],
        [`row2:${uid}`, 'manage'],
      ]),
      databaseGrants: new Map([
        [`row1:${uid}`, 'read'],
        [`row2:${uid}`, 'edit'],
      ]),
    });
    const store = createPostgresWorkspacePageStore({ pool: fake.pool, adminPool: fake.pool });
    expect(await store.emptyTrash?.(uid, ws)).toEqual({ deleted: 1, skipped: 1 });
    expect(fake.remainingIds()).toEqual(['f1', 'row1']);
    await expect(store.emptyTrash?.(uid, 'bad-id')).rejects.toMatchObject({
      code: 'invalid_workspace_id',
    });
    const nonMember = fakeRlsPool({ ws, uid, pages: seed });
    nonMember.state.member = false;
    const store2 = createPostgresWorkspacePageStore({
      pool: nonMember.pool,
      adminPool: nonMember.pool,
    });
    await expect(store2.emptyTrash?.(uid, ws)).rejects.toMatchObject({
      code: 'workspace_not_found',
    });
    expect(nonMember.remainingIds()).toEqual(['f1', 'f2', 'row1', 'row2']);
  });

  it('counts entries lacking manage in skipped without deleting or reporting them', async () => {
    const fake = fakeRlsPool({
      ws,
      uid,
      pages: [
        pg('ro', null, 'ro', '04'),
        pg('ed', null, 'ed', '03'),
        pg('no', null, 'no', '02'),
        pg('ok', null, 'ok', '01'),
        pg('okk', 'ok', 'ok'),
      ],
      grants: new Map([
        [`ro:${uid}`, 'read'],
        [`ed:${uid}`, 'edit'],
        [`no:${uid}`, 'none'],
      ]),
    });
    const store = createPostgresWorkspacePageStore({ pool: fake.pool, adminPool: fake.pool });
    expect(await store.emptyTrash?.(uid, ws)).toEqual({ deleted: 1, skipped: 3 });
    expect(fake.remainingIds()).toEqual(['ed', 'no', 'ro']);
    expect(await store.emptyTrash?.(uid, ws)).toEqual({ deleted: 0, skipped: 3 });
    expect(fake.remainingIds()).toEqual(['ed', 'no', 'ro']);
  });
});
