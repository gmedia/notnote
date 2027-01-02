import type { Pool, PoolClient } from 'pg';
import * as Y from 'yjs';
import { describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import {
  CHAIN_GRANTS_CTE_SQL,
  INSERT_DOC_UPDATE_SQL,
  MEMBERSHIP_SQL,
  PAGE_SQL,
  SELECT_DOC_UPDATES_SQL,
  createPostgresAuthorize,
  createPostgresLoadPageUpdates,
  createPostgresPersistUpdate,
} from '../src/postgres-ports';
import { createRoomRegistry, enqueueRoomTask } from '../src/room';
import { HONEST, brokenUpdate, honestUpdates, textOf } from './broken-updates';

const WS = '11111111-1111-4111-8111-111111111111';
const PAGE = '22222222-2222-4222-8222-222222222222';
const PARENT = '33333333-3333-4333-8333-333333333333';
const USER = 'fb197f7b-e3bd-8f8a-a050-9efd778686b4';
const SET_CONFIG_SQL = "SELECT set_config('app.workspace_id', $1, true)";

interface RecordedQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly workspaceId: string | null;
}

interface FakeDb {
  readonly pool: Pool;
  readonly queries: RecordedQuery[];
  readonly state: {
    committed: number;
    rolledBack: number;
    released: number;
    domainWithoutGuc: number;
  };
}

function makeFakePool(
  handler: (sql: string, params: readonly unknown[]) => { readonly rows: unknown[] },
): FakeDb {
  const queries: RecordedQuery[] = [];
  const state = { committed: 0, rolledBack: 0, released: 0, domainWithoutGuc: 0 };
  let currentWorkspace: string | null = null;
  const client = {
    async query(sql: string, params: readonly unknown[] = []) {
      queries.push({ sql, params, workspaceId: currentWorkspace });
      if (sql === 'BEGIN') {
        currentWorkspace = null;
        return { rows: [] };
      }
      if (sql === SET_CONFIG_SQL) {
        currentWorkspace = String(params[0]);
        return { rows: [{ set_config: currentWorkspace }] };
      }
      if (sql === 'COMMIT') {
        state.committed += 1;
        currentWorkspace = null;
        return { rows: [] };
      }
      if (sql === 'ROLLBACK') {
        state.rolledBack += 1;
        currentWorkspace = null;
        return { rows: [] };
      }
      if (currentWorkspace === null) {
        state.domainWithoutGuc += 1;
      }
      return handler(sql, params);
    },
    release() {
      state.released += 1;
    },
  };
  const pool = { connect: async () => client as unknown as PoolClient } as unknown as Pool;
  return { pool, queries, state };
}

function domainQueries(db: FakeDb): readonly RecordedQuery[] {
  return db.queries.filter(
    (entry) =>
      entry.sql !== 'BEGIN' &&
      entry.sql !== SET_CONFIG_SQL &&
      entry.sql !== 'COMMIT' &&
      entry.sql !== 'ROLLBACK',
  );
}

function info() {
  return { workspaceId: WS, pageId: PAGE, userId: USER, subject: 'alice' };
}

describe('postgres RLS ports', () => {
  it('authorizes a member with inherited manage and runs all queries under workspace GUC', async () => {
    const db = makeFakePool((sql) => {
      if (sql === MEMBERSHIP_SQL) return { rows: [{ '?column?': 1 }] };
      if (sql === PAGE_SQL) return { rows: [{ id: PAGE }] };
      if (sql === CHAIN_GRANTS_CTE_SQL) {
        return {
          rows: [
            { page_id: PARENT, depth: 1, level: 'edit' },
            { page_id: PAGE, depth: 0, level: null },
          ],
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    await createPostgresAuthorize(db.pool)(info());
    expect(domainQueries(db).map((entry) => entry.sql)).toEqual([
      MEMBERSHIP_SQL,
      PAGE_SQL,
      CHAIN_GRANTS_CTE_SQL,
    ]);
    expect(domainQueries(db)[2]?.params).toEqual([WS, PAGE, USER]);
    expect(
      db.queries
        .filter((entry) => entry.sql !== SET_CONFIG_SQL && entry.sql !== 'BEGIN')
        .every((entry) => entry.workspaceId === WS || entry.sql === 'COMMIT'),
    ).toBe(true);
    expect(db.state).toMatchObject({
      committed: 1,
      rolledBack: 0,
      released: 1,
      domainWithoutGuc: 0,
    });
  });

  it.each([
    ['database none', null, 'none', null, false],
    ['database read', null, 'read', null, false],
    ['database edit', null, 'edit', null, true],
    ['database none under a manage parent', null, 'none', 'manage', false],
    ['database manage under a none parent', null, 'manage', 'none', false],
    ['own edit grant over database none', 'edit', 'none', null, true],
    ['own none grant over database manage', 'none', 'manage', null, false],
  ] as const)('joins a row page with %s', async (_name, own, database, parent, allowed) => {
    const db = makeFakePool((sql) => {
      if (sql === MEMBERSHIP_SQL) return { rows: [{ ok: 1 }] };
      if (sql === PAGE_SQL) return { rows: [{ id: PAGE }] };
      return {
        rows: [
          { page_id: PAGE, depth: 0, level: own, database_level: database },
          { page_id: PARENT, depth: 1, level: parent, database_level: null },
        ],
      };
    });
    const joined = createPostgresAuthorize(db.pool)(info()).then(
      () => true,
      () => false,
    );
    expect(await joined).toBe(allowed);
  });

  it('merges user and group grants for pages and the database of a row page', () => {
    expect(CHAIN_GRANTS_CTE_SQL).toContain(
      'COALESCE((SELECT ug.level FROM grants ug WHERE ug.workspace_id = $1 AND ug.page_id = pc.id AND ug.user_id = $3), (SELECT gg.level FROM grants gg JOIN group_members gm',
    );
    expect(CHAIN_GRANTS_CTE_SQL).toContain('gg.page_id = pc.id');
    expect(CHAIN_GRANTS_CTE_SQL).toContain('AS database_level');
    expect(CHAIN_GRANTS_CTE_SQL).toContain(
      'JOIN group_members gm ON gm.workspace_id = gg.workspace_id AND gm.group_id = gg.group_id AND gm.user_id = $3',
    );
    expect(CHAIN_GRANTS_CTE_SQL).toContain('gg.database_id = ds.database_id');
  });

  it('denies non-members, missing pages, explicit none, and read-only grants', async () => {
    const nonMember = makeFakePool(() => ({ rows: [] }));
    await expect(createPostgresAuthorize(nonMember.pool)(info())).rejects.toThrow();
    expect(domainQueries(nonMember)).toHaveLength(1);
    expect(nonMember.state.rolledBack).toBe(1);

    const missingPage = makeFakePool((sql) =>
      sql === MEMBERSHIP_SQL ? { rows: [{ ok: 1 }] } : { rows: [] },
    );
    await expect(createPostgresAuthorize(missingPage.pool)(info())).rejects.toThrow();
    expect(domainQueries(missingPage)).toHaveLength(2);

    for (const level of ['none', 'read', 'comment']) {
      const limited = makeFakePool((sql) => {
        if (sql === MEMBERSHIP_SQL) return { rows: [{ ok: 1 }] };
        if (sql === PAGE_SQL) return { rows: [{ id: PAGE }] };
        return {
          rows: [
            { page_id: PAGE, depth: 0, level },
            { page_id: PARENT, depth: 1, level: 'manage' },
          ],
        };
      });
      await expect(createPostgresAuthorize(limited.pool)(info())).rejects.toThrow();
    }
  });

  it('honors a nearer explicit edit grant under a parent none grant', async () => {
    const db = makeFakePool((sql) => {
      if (sql === MEMBERSHIP_SQL) return { rows: [{ ok: 1 }] };
      if (sql === PAGE_SQL) return { rows: [{ id: PAGE }] };
      return {
        rows: [
          { page_id: PARENT, depth: 1, level: 'none' },
          { page_id: PAGE, depth: 0, level: 'edit' },
        ],
      };
    });
    await createPostgresAuthorize(db.pool)(info());
    expect(db.state.committed).toBe(1);
  });

  it('persists one omit-seq row as Buffer in one RLS transaction and rolls back on failure', async () => {
    const db = makeFakePool(() => ({ rows: [] }));
    const update = new Uint8Array([7, 8, 9]);
    await createPostgresPersistUpdate(db.pool)(WS, PAGE, update);
    const sqls = domainQueries(db);
    expect(sqls).toHaveLength(1);
    expect(sqls[0]?.sql).toBe(INSERT_DOC_UPDATE_SQL);
    expect(sqls[0]?.sql).not.toContain('seq');
    expect(sqls[0]?.params[0]).toBe(WS);
    expect(sqls[0]?.params[1]).toBe(PAGE);
    expect(Buffer.isBuffer(sqls[0]?.params[2])).toBe(true);
    expect(Array.from(sqls[0]?.params[2] as Uint8Array)).toEqual([7, 8, 9]);
    expect(db.state).toMatchObject({ committed: 1, released: 1, domainWithoutGuc: 0 });

    const failing = makeFakePool(() => {
      throw new Error('insert failed');
    });
    await expect(createPostgresPersistUpdate(failing.pool)(WS, PAGE, update)).rejects.toThrow(
      'insert failed',
    );
    expect(failing.state.rolledBack).toBe(1);
  });

  it('loads doc_updates in ascending seq batches of 1000 from afterSeq 0', async () => {
    const firstBatch = Array.from({ length: 1000 }, (_, index) => ({
      seq: String(index + 1),
      update: Uint8Array.from([index % 251]),
    }));
    const secondBatch = [
      { seq: '1001', update: Buffer.from([250]) },
      { seq: '1002', update: Uint8Array.from([251]) },
    ];
    const db = makeFakePool((sql, params) => {
      expect(sql).toBe(SELECT_DOC_UPDATES_SQL);
      return { rows: params[2] === '0' ? firstBatch : secondBatch };
    });
    const updates = await createPostgresLoadPageUpdates(db.pool)(WS, PAGE);
    expect(updates).toHaveLength(1002);
    expect(updates[0]?.[0]).toBe(0);
    expect(updates[1000]?.[0]).toBe(250);
    expect(updates[1001]?.[0]).toBe(251);
    expect(updates[0] instanceof Uint8Array).toBe(true);
    const selects = domainQueries(db);
    expect(selects.map((entry) => entry.params[2])).toEqual(['0', '1000']);
    expect(db.state).toMatchObject({ committed: 1, released: 1, domainWithoutGuc: 0 });
  });
});

describe('room registry and serial queue', () => {
  it('shares one ready load across concurrent lookups and replays persisted updates in order', async () => {
    const source = new Y.Doc();
    const log: Uint8Array[] = [];
    source.on('update', (update: Uint8Array) => log.push(Uint8Array.from(update)));
    source.getText('content').insert(0, 'hello');
    source.getText('content').insert(5, ' world');
    source.destroy();

    let releaseLoad: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    const loadUpdates = vi.fn(async () => {
      await gate;
      return log;
    });
    const registry = createRoomRegistry();
    const first = registry.getOrCreate(WS, PAGE, loadUpdates);
    const second = registry.getOrCreate(WS, PAGE, loadUpdates);
    expect(first).toBe(second);
    expect(loadUpdates).toHaveBeenCalledTimes(1);
    releaseLoad?.();
    await first.ready;
    expect(first.doc.getText('content').toString()).toBe('hello world');
    registry.closeAll();
  });

  it.each([
    ['good rows', []],
    ['a row that needs the second pass', [brokenUpdate(HONEST, 5)]],
  ])('lets other work run while a page with many updates loads: %s', async (_name, broken) => {
    const [first, second] = honestUpdates();
    const rows = [first, ...broken, second, ...Array.from({ length: 100 }, () => second)];
    // Every look at the clock takes 10 ms, so a turn is due after a few rows.
    let time = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (time += 10));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let turns = 0;
    let loading = true;
    const watch = (): void => {
      turns += 1;
      if (loading) setImmediate(watch);
    };
    try {
      const room = createRoomRegistry().getOrCreate(WS, PAGE, async () => rows);
      watch();
      await room.ready;
      expect(turns).toBeGreaterThan(rows.length / 4);
      expect(textOf(room.doc)).toBe('helloabc');
      expect(errorSpy).toHaveBeenCalledTimes(broken.length);
    } finally {
      loading = false;
      errorSpy.mockRestore();
      clock.mockRestore();
    }
  });

  it('stops loading a page when its room is closed', async () => {
    const [first] = honestUpdates();
    let time = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (time += 10));
    try {
      const registry = createRoomRegistry();
      const room = registry.getOrCreate(WS, PAGE, async () =>
        Array.from({ length: 100 }, () => first),
      );
      await new Promise((resolve) => setImmediate(resolve));
      const before = time;
      registry.closeAll();
      await room.ready;
      expect(time - before).toBeLessThan(100);
    } finally {
      clock.mockRestore();
    }
  });

  it('runs queued tasks serially after ready and evicts empty rooms safely', async () => {
    const registry = createRoomRegistry();
    const loadUpdates = vi.fn(async () => []);
    const room = registry.getOrCreate(WS, PAGE, loadUpdates);
    await room.ready;
    const order: string[] = [];
    let unblock: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const firstTask = enqueueRoomTask(room, async () => {
      order.push('start');
      await gate;
      order.push('end');
    });
    const secondTask = enqueueRoomTask(room, () => {
      order.push('second');
    });
    await vi.waitFor(() => expect(order).toEqual(['start']));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(['start']);
    unblock?.();
    await Promise.all([firstTask, secondTask]);
    expect(order).toEqual(['start', 'end', 'second']);

    const fakeSocket = {} as unknown as WebSocket;
    room.clients.add(fakeSocket);
    registry.removeClient(room, fakeSocket);
    registry.removeClient(room, fakeSocket);
    await vi.waitFor(() => {
      expect(room.destroyed).toBe(true);
    });
    expect(registry.size()).toBe(0);
    const next = registry.getOrCreate(WS, PAGE, loadUpdates);
    expect(next).not.toBe(room);
    registry.remove(room);
    expect(registry.getOrCreate(WS, PAGE, loadUpdates)).toBe(next);
    registry.closeAll();
  });

  it('defers empty-room eviction until queued tasks drain and reuses live room for rejoins', async () => {
    const registry = createRoomRegistry();
    const loadUpdates = vi.fn(async () => []);
    const room = registry.getOrCreate(WS, PAGE, loadUpdates);
    await room.ready;

    const fakeSocket = {} as unknown as WebSocket;
    const rejoinSocket = {} as unknown as WebSocket;
    room.clients.add(fakeSocket);

    let releaseTask: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseTask = resolve;
    });
    let signalStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const order: string[] = [];
    const firstTask = enqueueRoomTask(room, async () => {
      order.push('persist-start');
      signalStarted?.();
      await gate;
      order.push('persist-commit');
    });
    const secondTask = enqueueRoomTask(room, () => {
      order.push('second');
    });
    await started;

    registry.removeClient(room, fakeSocket);
    expect(room.destroyed).toBe(false);
    expect(registry.size()).toBe(1);
    expect(registry.getOrCreate(WS, PAGE, loadUpdates)).toBe(room);
    expect(loadUpdates).toHaveBeenCalledTimes(1);

    registry.removeClient(room, rejoinSocket);
    expect(room.destroyed).toBe(false);

    room.clients.add(rejoinSocket);
    releaseTask?.();
    await Promise.all([firstTask, secondTask]);
    await vi.waitFor(() => {
      expect(order).toEqual(['persist-start', 'persist-commit', 'second']);
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(room.destroyed).toBe(false);
    expect(registry.size()).toBe(1);

    registry.removeClient(room, rejoinSocket);
    await vi.waitFor(() => {
      expect(room.destroyed).toBe(true);
    });
    expect(registry.size()).toBe(0);
    registry.closeAll();
  });

  it('builds a replacement room only after the previous room tail persisted its queued work', async () => {
    const committed: Uint8Array[] = [];
    const loadUpdates = vi.fn(async () => committed.map((update) => Uint8Array.from(update)));
    const source = new Y.Doc();
    const captured: Uint8Array[] = [];
    source.on('update', (update: Uint8Array) => {
      captured.push(Uint8Array.from(update));
    });
    source.getText('content').insert(0, 'durable');
    source.destroy();
    const update = captured[0];
    if (update === undefined) {
      throw new Error('Expected a captured update');
    }

    const registry = createRoomRegistry();
    const first = registry.getOrCreate(WS, PAGE, loadUpdates);
    await first.ready;
    const fakeSocket = {} as unknown as WebSocket;
    first.clients.add(fakeSocket);

    let releasePersist: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releasePersist = resolve;
    });
    const persistTask = enqueueRoomTask(first, async () => {
      await gate;
      committed.push(update);
    });
    registry.removeClient(first, fakeSocket);
    expect(first.destroyed).toBe(false);
    expect(registry.getOrCreate(WS, PAGE, loadUpdates)).toBe(first);
    expect(loadUpdates).toHaveBeenCalledTimes(1);

    releasePersist?.();
    await persistTask;
    await vi.waitFor(() => {
      expect(first.destroyed).toBe(true);
    });
    expect(registry.size()).toBe(0);

    const replacement = registry.getOrCreate(WS, PAGE, loadUpdates);
    expect(replacement).not.toBe(first);
    await replacement.ready;
    expect(loadUpdates).toHaveBeenCalledTimes(2);
    expect(replacement.doc.getText('content').toString()).toBe('durable');
    registry.closeAll();
  });
});

describe('pages in the trash', () => {
  it('are missing for the page check and denied in the access chain', async () => {
    expect(PAGE_SQL).toContain('pages.trash_root_id IS NULL');
    expect(CHAIN_GRANTS_CTE_SQL).toContain(
      'CASE WHEN pc.trash_root_id IS NULL THEN COALESCE((SELECT ug.level FROM grants ug WHERE ug.workspace_id = $1 AND ug.page_id = pc.id AND ug.user_id = $3)',
    );
    expect(CHAIN_GRANTS_CTE_SQL).toContain("ELSE 'none' END AS level");
    // The page check runs first, so a page that goes to the trash in between is still refused.
    const db = makeFakePool((sql) => {
      if (sql === MEMBERSHIP_SQL) return { rows: [{ ok: 1 }] };
      if (sql === PAGE_SQL) return { rows: [{ id: PAGE }] };
      return { rows: [{ page_id: PAGE, depth: 0, level: 'none' }] };
    });
    await expect(createPostgresAuthorize(db.pool)(info())).rejects.toMatchObject({
      code: 'forbidden',
    });
  });
});
