import { Server as NetServer } from 'node:net';
import { NotNoteError } from '@notnote/shared';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { parseRevalidateInterval, resolveStubUserId } from '../src/index';
import { createRevalidationManager } from '../src/revalidation';
import { createCollabServer, startCollabServer } from '../src/server';
import type { CollabServerHandle, CollabServerOptions, JoinInfo } from '../src/server';
import { connectTestClient, createFakeAppPool } from './helpers';
import type { TestClient, TestClientOptions } from './helpers';

const WS_A = '11111111-1111-4111-8111-111111111111';
const PAGE_A = '22222222-2222-4222-8222-222222222222';
const ALICE_ID = 'fb197f7b-e3bd-8f8a-a050-9efd778686b4';
const CLOSE_FORBIDDEN = 4403;
const CLOSE_ACCESS_UNVERIFIED = 4503;

interface ScheduledEntry {
  readonly fn: () => void;
  readonly intervalMs: number;
  active: boolean;
  disposeCalls: number;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason: unknown): void;
}

const servers: CollabServerHandle[] = [];
const clients: TestClient[] = [];

function createFakeScheduler() {
  const entries: ScheduledEntry[] = [];
  let activeCount = 0;
  const scheduleRevalidation = vi.fn((fn: () => void, intervalMs: number) => {
    const entry: ScheduledEntry = { fn, intervalMs, active: true, disposeCalls: 0 };
    entries.push(entry);
    activeCount += 1;
    return () => {
      entry.disposeCalls += 1;
      if (entry.active) {
        entry.active = false;
        activeCount -= 1;
      }
    };
  });
  return { entries, scheduleRevalidation, activeCount: () => activeCount };
}

function deferred<T>(): Deferred<T> {
  let resolve: Deferred<T>['resolve'] = () => undefined;
  let reject: Deferred<T>['reject'] = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function modeAuthorize(mode: Map<string, string>): Mock<(info: JoinInfo) => Promise<unknown>> {
  return vi.fn(async (info: JoinInfo): Promise<unknown> => {
    const current = mode.get(info.subject) ?? 'allow';
    if (current === 'forbidden') {
      throw new NotNoteError('forbidden', 'Edit access required');
    }
    if (current === 'other-notnote-error') {
      throw new NotNoteError('unavailable', 'temporary backend issue');
    }
    if (current === 'boom') {
      throw new Error('db timeout');
    }
    if (current === 'false') {
      return false;
    }
    if (current === 'read' || current === 'edit') {
      return current;
    }
    return undefined;
  });
}

function requiredEntry(entry: ScheduledEntry | undefined): ScheduledEntry {
  if (entry === undefined) {
    throw new Error('Expected scheduled revalidation entry');
  }
  return entry;
}

async function flush(ms = 25): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function runTick(entry: ScheduledEntry | undefined): Promise<void> {
  requiredEntry(entry).fn();
  await flush();
}

async function withTimeout<T>(promise: Promise<T>, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Operation timed out')), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function memoryPorts() {
  const rows: Uint8Array[] = [];
  const persistUpdate = vi.fn(async (_workspaceId: string, _pageId: string, update: Uint8Array) => {
    rows.push(Uint8Array.from(update));
  });
  const loadPageUpdates = vi.fn(async () => rows.map((update) => Uint8Array.from(update)));
  return { persistUpdate, loadPageUpdates };
}

async function startServer(options: CollabServerOptions): Promise<CollabServerHandle> {
  const handle = await createCollabServer(options);
  servers.push(handle);
  return handle;
}

function makeClient(
  port: number,
  subject: string,
  overrides: Partial<TestClientOptions> = {},
): TestClient {
  const client = connectTestClient({
    port,
    workspaceId: WS_A,
    pageId: PAGE_A,
    subject,
    ...overrides,
  });
  clients.push(client);
  return client;
}

async function cleanup(): Promise<void> {
  for (const client of clients.splice(0)) {
    await client.close();
    if (!client.doc.isDestroyed) {
      client.doc.destroy();
    }
  }
  for (const server of servers.splice(0)) {
    await withTimeout(server.close(), 5000);
  }
  vi.restoreAllMocks();
}

afterEach(async () => {
  await cleanup();
});

describe('revalidateIntervalMs validation and scheduling options', () => {
  it('parseRevalidateInterval enforces integer 1500..3000 and defaults to 2000', () => {
    expect(parseRevalidateInterval(undefined)).toBe(2000);
    expect(parseRevalidateInterval(1500)).toBe(1500);
    expect(parseRevalidateInterval(2500)).toBe(2500);
    expect(parseRevalidateInterval(3000)).toBe(3000);
    for (const value of [0, 1000, 3001, 2000.5, Number.NaN]) {
      expect(() => parseRevalidateInterval(value)).toThrow(Error);
    }
  });

  it.each([0, 1000, 3001, 2000.5, Number.NaN])(
    'rejects revalidateIntervalMs=%s on factory start before binding any port',
    async (revalidateIntervalMs) => {
      const listenSpy = vi.spyOn(NetServer.prototype, 'listen');
      const scheduleRevalidation = vi.fn(() => () => undefined);
      try {
        const fakePool = createFakeAppPool();
        const options: CollabServerOptions = {
          port: 0,
          appPool: fakePool.pool,
          authorize: async () => undefined,
          persistUpdate: async () => undefined,
          loadPageUpdates: async () => [],
          revalidateIntervalMs,
          scheduleRevalidation,
        };
        await expect(createCollabServer(options)).rejects.toThrow(Error);
        await expect(startCollabServer(options)).rejects.toThrow(Error);
        expect(listenSpy).not.toHaveBeenCalled();
        expect(scheduleRevalidation).not.toHaveBeenCalled();
        expect(fakePool.end).not.toHaveBeenCalled();
      } finally {
        listenSpy.mockRestore();
      }
    },
  );

  it('passes default 2000 and custom/boundary intervals to scheduleRevalidation', async () => {
    const cases: readonly { readonly input?: number; readonly expected: number }[] = [
      { expected: 2000 },
      { input: 2500, expected: 2500 },
      { input: 1500, expected: 1500 },
      { input: 3000, expected: 3000 },
    ];
    for (const testCase of cases) {
      const scheduler = createFakeScheduler();
      const ports = memoryPorts();
      const server = await startServer({
        port: 0,
        appPool: createFakeAppPool().pool,
        authorize: async () => undefined,
        persistUpdate: ports.persistUpdate,
        loadPageUpdates: ports.loadPageUpdates,
        scheduleRevalidation: scheduler.scheduleRevalidation,
        ...(testCase.input !== undefined ? { revalidateIntervalMs: testCase.input } : {}),
      });
      try {
        const client = makeClient(server.port, `user-${testCase.expected}`);
        await withTimeout(client.opened);
        await vi.waitFor(() => expect(scheduler.entries).toHaveLength(1));
        expect(requiredEntry(scheduler.entries[0]).intervalMs).toBe(testCase.expected);
        await server.close();
        expect(requiredEntry(scheduler.entries[0]).disposeCalls).toBe(1);
        expect(scheduler.activeCount()).toBe(0);
      } finally {
        await server.close();
      }
    }
  });

  it('never schedules revalidation when join authorization fails', async () => {
    const scheduler = createFakeScheduler();
    const ports = memoryPorts();
    const server = await startServer({
      port: 0,
      appPool: createFakeAppPool().pool,
      authorize: async () => {
        throw new Error('join denied');
      },
      persistUpdate: ports.persistUpdate,
      loadPageUpdates: ports.loadPageUpdates,
      scheduleRevalidation: scheduler.scheduleRevalidation,
    });
    try {
      const client = makeClient(server.port, 'alice');
      expect(await withTimeout(client.closed)).toBe(CLOSE_ACCESS_UNVERIFIED);
      await flush();
      expect(scheduler.scheduleRevalidation).not.toHaveBeenCalled();
      expect(scheduler.activeCount()).toBe(0);
    } finally {
      await server.close();
    }
  });

  it('runs default real interval ticks to revoke with 4403 when scheduleRevalidation is omitted', async () => {
    const mode = new Map<string, string>();
    const authorize = modeAuthorize(mode);
    const ports = memoryPorts();
    const server = await startServer({
      port: 0,
      appPool: createFakeAppPool().pool,
      authorize,
      persistUpdate: ports.persistUpdate,
      loadPageUpdates: ports.loadPageUpdates,
    });
    try {
      const startedAt = Date.now();
      const client = makeClient(server.port, 'alice');
      await vi.waitFor(() => expect(client.receivedFrames.length).toBeGreaterThanOrEqual(2));
      expect(client.socket.readyState).toBe(WebSocket.OPEN);
      expect(authorize).toHaveBeenCalledTimes(1);

      mode.set('alice', 'false');
      expect(await withTimeout(client.closed, 5000)).toBe(CLOSE_FORBIDDEN);
      const elapsed = Date.now() - startedAt;
      expect(elapsed).toBeGreaterThanOrEqual(1800);
      expect(elapsed).toBeLessThan(5000);
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(client.socket.readyState).toBe(WebSocket.CLOSED);
      await server.close();
    } finally {
      await server.close();
    }
  }, 10_000);

  it('denies join with 4403 before room load or timer scheduling for non-edit verdicts', async () => {
    for (const verdict of [false, 'read', 'comment', 'none'] as const) {
      const scheduler = createFakeScheduler();
      const ports = memoryPorts();
      const authorize = vi.fn(async (info: JoinInfo): Promise<unknown> => {
        return info.subject === 'mallory' ? verdict : 'edit';
      });
      const server = await startServer({
        port: 0,
        appPool: createFakeAppPool().pool,
        authorize,
        persistUpdate: ports.persistUpdate,
        loadPageUpdates: ports.loadPageUpdates,
        scheduleRevalidation: scheduler.scheduleRevalidation,
      });
      try {
        const denied = makeClient(server.port, 'mallory');
        expect(await withTimeout(denied.closed)).toBe(CLOSE_FORBIDDEN);
        await flush();
        expect(authorize).toHaveBeenCalledTimes(1);
        expect(denied.receivedFrames).toEqual([]);
        expect(denied.errors).toEqual([]);
        expect(ports.loadPageUpdates).not.toHaveBeenCalled();
        expect(ports.persistUpdate).not.toHaveBeenCalled();
        expect(scheduler.scheduleRevalidation).not.toHaveBeenCalled();
        expect(scheduler.activeCount()).toBe(0);

        const allowed = makeClient(server.port, 'bob');
        await withTimeout(allowed.opened);
        await vi.waitFor(() => expect(scheduler.entries).toHaveLength(1));
        expect(allowed.socket.readyState).toBe(WebSocket.OPEN);
        expect(ports.loadPageUpdates).toHaveBeenCalledTimes(1);
        await runTick(scheduler.entries[0]);
        expect(allowed.socket.readyState).toBe(WebSocket.OPEN);
        expect(denied.socket.readyState).toBe(WebSocket.CLOSED);
      } finally {
        await server.close();
      }
    }
  });

  it('drops frames sent during pending join when join verdict resolves denial', async () => {
    const gate = deferred<unknown>();
    const authorize = vi.fn(async (info: JoinInfo): Promise<unknown> => {
      if (info.subject === 'slow-deny') {
        return gate.promise;
      }
      return 'edit';
    });
    const scheduler = createFakeScheduler();
    const ports = memoryPorts();
    const server = await startServer({
      port: 0,
      appPool: createFakeAppPool().pool,
      authorize,
      persistUpdate: ports.persistUpdate,
      loadPageUpdates: ports.loadPageUpdates,
      scheduleRevalidation: scheduler.scheduleRevalidation,
    });
    try {
      const peer = makeClient(server.port, 'peer');
      await withTimeout(peer.opened);
      await vi.waitFor(() => expect(scheduler.entries).toHaveLength(1));
      await vi.waitFor(() => expect(peer.receivedFrames.length).toBeGreaterThanOrEqual(2));
      const persistCallsBefore = ports.persistUpdate.mock.calls.length;

      const denied = makeClient(server.port, 'slow-deny');
      await withTimeout(denied.opened);
      denied.doc.getText('content').insert(0, 'unauthorized-edit');
      gate.resolve(false);

      expect(await withTimeout(denied.closed)).toBe(CLOSE_FORBIDDEN);
      await flush(40);
      expect(peer.doc.getText('content').toString()).toBe('');
      expect(denied.receivedFrames).toEqual([]);
      expect(denied.errors).toEqual([]);
      expect(ports.persistUpdate).toHaveBeenCalledTimes(persistCallsBefore);
      expect(ports.loadPageUpdates).toHaveBeenCalledTimes(1);
      expect(scheduler.entries).toHaveLength(1);
      expect(peer.socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      await server.close();
    }
  });

  it('admits join for undefined, true, edit, and manage verdicts', async () => {
    const verdicts = new Map<string, unknown>([
      ['user-undefined', undefined],
      ['user-true', true],
      ['user-edit', 'edit'],
      ['user-manage', 'manage'],
    ]);
    const authorize = vi.fn(async (info: JoinInfo): Promise<unknown> => verdicts.get(info.subject));
    const scheduler = createFakeScheduler();
    const ports = memoryPorts();
    const server = await startServer({
      port: 0,
      appPool: createFakeAppPool().pool,
      authorize,
      persistUpdate: ports.persistUpdate,
      loadPageUpdates: ports.loadPageUpdates,
      scheduleRevalidation: scheduler.scheduleRevalidation,
    });
    try {
      const joined: TestClient[] = [];
      for (const subject of verdicts.keys()) {
        joined.push(makeClient(server.port, subject));
      }
      await vi.waitFor(() => expect(scheduler.entries).toHaveLength(joined.length));
      await vi.waitFor(() => {
        for (const client of joined) {
          expect(client.socket.readyState).toBe(WebSocket.OPEN);
        }
      });
      await server.close();
      for (const client of joined) {
        expect(await withTimeout(client.closed)).toBe(1001);
      }
      expect(scheduler.activeCount()).toBe(0);
    } finally {
      await server.close();
    }
  });
});

describe('live revalidation authorization outcomes', () => {
  it('re-checks join identity on each tick and closes only revoked socket A with 4403', async () => {
    const mode = new Map<string, string>();
    const authorize = modeAuthorize(mode);
    const scheduler = createFakeScheduler();
    const ports = memoryPorts();
    const server = await startServer({
      port: 0,
      appPool: createFakeAppPool().pool,
      authorize,
      persistUpdate: ports.persistUpdate,
      loadPageUpdates: ports.loadPageUpdates,
      scheduleRevalidation: scheduler.scheduleRevalidation,
    });
    try {
      const a = makeClient(server.port, 'alice');
      await vi.waitFor(() => {
        expect(scheduler.entries).toHaveLength(1);
        expect(authorize).toHaveBeenCalledTimes(1);
      });
      await vi.waitFor(() => expect(a.socket.readyState).toBe(WebSocket.OPEN));
      await runTick(scheduler.entries[0]);
      await runTick(scheduler.entries[0]);
      expect(authorize.mock.calls.filter(([info]) => info.subject === 'alice')).toHaveLength(3);
      expect(a.socket.readyState).toBe(WebSocket.OPEN);
      expect(authorize).toHaveBeenLastCalledWith({
        workspaceId: WS_A,
        pageId: PAGE_A,
        userId: ALICE_ID,
        subject: 'alice',
      });
      expect(resolveStubUserId('alice')).toBe(ALICE_ID);

      const b = makeClient(server.port, 'bob');
      await vi.waitFor(() => expect(scheduler.entries).toHaveLength(2));
      a.doc.getText('content').insert(0, 'from-A;');
      await vi.waitFor(() => expect(b.doc.getText('content').toString()).toContain('from-A;'));
      expect(ports.loadPageUpdates).toHaveBeenCalledTimes(1);

      mode.set('alice', 'false');
      await runTick(scheduler.entries[0]);
      expect(await withTimeout(a.closed)).toBe(CLOSE_FORBIDDEN);
      expect(a.socket.readyState).toBe(WebSocket.CLOSED);
      expect(requiredEntry(scheduler.entries[0]).disposeCalls).toBe(1);
      expect(scheduler.activeCount()).toBe(1);
      expect(b.socket.readyState).toBe(WebSocket.OPEN);

      b.doc.getText('content').insert(b.doc.getText('content').length, 'from-B;');
      const c = makeClient(server.port, 'carol');
      await vi.waitFor(() => {
        const text = c.doc.getText('content').toString();
        expect(text).toContain('from-A;');
        expect(text).toContain('from-B;');
      });
      expect(ports.loadPageUpdates).toHaveBeenCalledTimes(1);
      const bobCallsBefore = authorize.mock.calls.filter(([info]) => info.subject === 'bob').length;
      await runTick(scheduler.entries[1]);
      expect(authorize.mock.calls.filter(([info]) => info.subject === 'bob').length).toBe(
        bobCallsBefore + 1,
      );
      expect(b.socket.readyState).toBe(WebSocket.OPEN);
      expect(c.socket.readyState).toBe(WebSocket.OPEN);
      await a.close();
      expect(requiredEntry(scheduler.entries[0]).disposeCalls).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('counts a returned edit/manage access level as authorized on revalidation', async () => {
    const mode = new Map<string, string>([['alice', 'edit']]);
    const authorize = modeAuthorize(mode);
    const scheduler = createFakeScheduler();
    const ports = memoryPorts();
    const server = await startServer({
      port: 0,
      appPool: createFakeAppPool().pool,
      authorize,
      persistUpdate: ports.persistUpdate,
      loadPageUpdates: ports.loadPageUpdates,
      scheduleRevalidation: scheduler.scheduleRevalidation,
    });
    try {
      const a = makeClient(server.port, 'alice');
      await vi.waitFor(() => expect(scheduler.entries).toHaveLength(1));
      await vi.waitFor(() => expect(a.socket.readyState).toBe(WebSocket.OPEN));
      await runTick(scheduler.entries[0]);
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(a.socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      await server.close();
    }
  });

  it.each(['read', 'forbidden'])(
    'closes socket with 4403 when revalidation denies with %s and stops timer once',
    async (denialMode) => {
      const mode = new Map<string, string>();
      const authorize = modeAuthorize(mode);
      const scheduler = createFakeScheduler();
      const ports = memoryPorts();
      const server = await startServer({
        port: 0,
        appPool: createFakeAppPool().pool,
        authorize,
        persistUpdate: ports.persistUpdate,
        loadPageUpdates: ports.loadPageUpdates,
        scheduleRevalidation: scheduler.scheduleRevalidation,
      });
      try {
        const client = makeClient(server.port, 'mallory');
        await vi.waitFor(() => expect(scheduler.entries).toHaveLength(1));
        const capturedTick = requiredEntry(scheduler.entries[0]).fn;
        mode.set('mallory', denialMode);
        capturedTick();
        expect(await withTimeout(client.closed)).toBe(CLOSE_FORBIDDEN);
        await flush();
        expect(requiredEntry(scheduler.entries[0]).disposeCalls).toBe(1);
        expect(scheduler.activeCount()).toBe(0);
        const callsAfterClose = authorize.mock.calls.length;
        capturedTick();
        await flush();
        expect(authorize.mock.calls.length).toBe(callsAfterClose);
      } finally {
        await server.close();
      }
    },
  );
});

describe('transient revalidation error tolerance and staleness bound', () => {
  it('keeps socket open on 1500ms transient failure and closes 4503 once 4500ms stale', async () => {
    let clock = 1_000_000;
    const mode = new Map<string, string>();
    const authorize = modeAuthorize(mode);
    const scheduler = createFakeScheduler();
    const ports = memoryPorts();
    const server = await startServer({
      port: 0,
      appPool: createFakeAppPool().pool,
      authorize,
      persistUpdate: ports.persistUpdate,
      loadPageUpdates: ports.loadPageUpdates,
      scheduleRevalidation: scheduler.scheduleRevalidation,
      now: () => clock,
    });
    try {
      const client = makeClient(server.port, 'alice');
      await vi.waitFor(() => expect(scheduler.entries).toHaveLength(1));
      await vi.waitFor(() => expect(client.socket.readyState).toBe(WebSocket.OPEN));
      mode.set('alice', 'boom');
      clock = 1_001_500;
      await runTick(scheduler.entries[0]);
      expect(client.socket.readyState).toBe(WebSocket.OPEN);
      expect(authorize).toHaveBeenCalledTimes(2);
      clock = 1_004_500;
      await runTick(scheduler.entries[0]);
      expect(await withTimeout(client.closed)).toBe(CLOSE_ACCESS_UNVERIFIED);
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(scheduler.activeCount()).toBe(0);
      expect(requiredEntry(scheduler.entries[0]).disposeCalls).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('closes 4503 before starting a slow second check once stale at 3000ms interval', async () => {
    let clock = 500_000;
    const slowSecond = deferred<unknown>();
    void slowSecond.promise.catch(() => undefined);
    let aliceCalls = 0;
    const authorize = vi.fn(async (info: JoinInfo): Promise<unknown> => {
      if (info.subject !== 'alice') {
        return undefined;
      }
      aliceCalls += 1;
      if (aliceCalls === 1) {
        return undefined;
      }
      if (aliceCalls === 2) {
        throw new Error('db timeout');
      }
      return slowSecond.promise;
    });
    const scheduler = createFakeScheduler();
    const ports = memoryPorts();
    const server = await startServer({
      port: 0,
      appPool: createFakeAppPool().pool,
      authorize,
      persistUpdate: ports.persistUpdate,
      loadPageUpdates: ports.loadPageUpdates,
      revalidateIntervalMs: 3000,
      scheduleRevalidation: scheduler.scheduleRevalidation,
      now: () => clock,
    });
    try {
      const a = makeClient(server.port, 'alice');
      await vi.waitFor(() => expect(scheduler.entries).toHaveLength(1));
      const b = makeClient(server.port, 'bob');
      await vi.waitFor(() => expect(scheduler.entries).toHaveLength(2));
      await vi.waitFor(() => {
        expect(a.socket.readyState).toBe(WebSocket.OPEN);
        expect(b.socket.readyState).toBe(WebSocket.OPEN);
      });
      expect(requiredEntry(scheduler.entries[0]).intervalMs).toBe(3000);

      clock = 503_000;
      await runTick(scheduler.entries[0]);
      await runTick(scheduler.entries[1]);
      expect(a.socket.readyState).toBe(WebSocket.OPEN);
      expect(b.socket.readyState).toBe(WebSocket.OPEN);
      expect(aliceCalls).toBe(2);
      expect(scheduler.activeCount()).toBe(2);

      clock = 506_000;
      requiredEntry(scheduler.entries[0]).fn();
      expect(await withTimeout(a.closed, 1000)).toBe(CLOSE_ACCESS_UNVERIFIED);
      expect(aliceCalls).toBe(2);
      expect(a.socket.readyState).toBe(WebSocket.CLOSED);
      expect(requiredEntry(scheduler.entries[0]).disposeCalls).toBe(1);
      expect(scheduler.activeCount()).toBe(1);
      expect(b.socket.readyState).toBe(WebSocket.OPEN);

      slowSecond.reject(new Error('late db timeout'));
      await flush(30);
      expect(requiredEntry(scheduler.entries[0]).disposeCalls).toBe(1);
      expect(b.socket.readyState).toBe(WebSocket.OPEN);
      expect(b.errors).toEqual([]);
      await runTick(scheduler.entries[1]);
      expect(b.socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      await server.close();
    }
  });

  it('closes 4503 when a check started within budget settles transiently after 4000ms staleness', async () => {
    let clock = 10_000;
    const slowGate = deferred<unknown>();
    let aliceCalls = 0;
    const authorize = vi.fn(async (info: JoinInfo): Promise<unknown> => {
      if (info.subject !== 'alice') {
        return undefined;
      }
      aliceCalls += 1;
      if (aliceCalls === 1) {
        return undefined;
      }
      return slowGate.promise;
    });
    const scheduler = createFakeScheduler();
    const ports = memoryPorts();
    const server = await startServer({
      port: 0,
      appPool: createFakeAppPool().pool,
      authorize,
      persistUpdate: ports.persistUpdate,
      loadPageUpdates: ports.loadPageUpdates,
      scheduleRevalidation: scheduler.scheduleRevalidation,
      now: () => clock,
    });
    try {
      const client = makeClient(server.port, 'alice');
      await vi.waitFor(() => expect(scheduler.entries).toHaveLength(1));
      await vi.waitFor(() => expect(client.socket.readyState).toBe(WebSocket.OPEN));
      const entry = requiredEntry(scheduler.entries[0]);

      clock = 13_000;
      entry.fn();
      entry.fn();
      await flush(10);
      expect(aliceCalls).toBe(2);
      expect(client.socket.readyState).toBe(WebSocket.OPEN);

      clock = 14_500;
      slowGate.reject(new Error('db timeout'));
      expect(await withTimeout(client.closed, 1000)).toBe(CLOSE_ACCESS_UNVERIFIED);
      expect(aliceCalls).toBe(2);
      expect(entry.disposeCalls).toBe(1);
      expect(scheduler.activeCount()).toBe(0);
    } finally {
      await server.close();
    }
  });

  it('resets lastAuthorizedAt on recovery and treats non-forbidden errors and 4000ms edge as open', async () => {
    let clock = 50_000;
    const mode = new Map<string, string>();
    const authorize = modeAuthorize(mode);
    const scheduler = createFakeScheduler();
    const ports = memoryPorts();
    const server = await startServer({
      port: 0,
      appPool: createFakeAppPool().pool,
      authorize,
      persistUpdate: ports.persistUpdate,
      loadPageUpdates: ports.loadPageUpdates,
      scheduleRevalidation: scheduler.scheduleRevalidation,
      now: () => clock,
    });
    try {
      const client = makeClient(server.port, 'alice');
      await vi.waitFor(() => expect(scheduler.entries).toHaveLength(1));
      await vi.waitFor(() => expect(client.socket.readyState).toBe(WebSocket.OPEN));
      mode.set('alice', 'boom');
      clock = 51_500;
      await runTick(scheduler.entries[0]);
      expect(client.socket.readyState).toBe(WebSocket.OPEN);

      mode.set('alice', 'allow');
      clock = 52_000;
      await runTick(scheduler.entries[0]);
      expect(client.socket.readyState).toBe(WebSocket.OPEN);

      mode.set('alice', 'boom');
      clock = 55_900;
      await runTick(scheduler.entries[0]);
      expect(client.socket.readyState).toBe(WebSocket.OPEN);

      mode.set('alice', 'other-notnote-error');
      clock = 56_000;
      await runTick(scheduler.entries[0]);
      expect(client.socket.readyState).toBe(WebSocket.OPEN);

      mode.set('alice', 'boom');
      clock = 56_001;
      await runTick(scheduler.entries[0]);
      expect(await withTimeout(client.closed)).toBe(CLOSE_ACCESS_UNVERIFIED);
    } finally {
      await server.close();
    }
  });
});

describe('revalidation teardown, serialization, and stale-async safety', () => {
  it('disposes once on client close and server close and ignores manual ticks afterwards', async () => {
    const authorize = modeAuthorize(new Map());
    const scheduler = createFakeScheduler();
    const ports = memoryPorts();
    const server = await startServer({
      port: 0,
      appPool: createFakeAppPool().pool,
      authorize,
      persistUpdate: ports.persistUpdate,
      loadPageUpdates: ports.loadPageUpdates,
      scheduleRevalidation: scheduler.scheduleRevalidation,
    });
    try {
      // One after the other, so that the first entry belongs to alice.
      const a = makeClient(server.port, 'alice');
      await vi.waitFor(() => expect(scheduler.entries).toHaveLength(1));
      const b = makeClient(server.port, 'bob');
      await vi.waitFor(() => expect(scheduler.entries).toHaveLength(2));
      await vi.waitFor(() => {
        expect(a.socket.readyState).toBe(WebSocket.OPEN);
        expect(b.socket.readyState).toBe(WebSocket.OPEN);
      });
      const tickA = requiredEntry(scheduler.entries[0]).fn;
      const tickB = requiredEntry(scheduler.entries[1]).fn;
      await a.close();
      expect(b.socket.readyState).toBe(WebSocket.OPEN);
      // The server can notice the close a little later than the client.
      await vi.waitFor(() => expect(requiredEntry(scheduler.entries[0]).disposeCalls).toBe(1));
      expect(scheduler.activeCount()).toBe(1);
      const aliceCallsAfterClose = authorize.mock.calls.filter(
        ([info]) => info.subject === 'alice',
      ).length;
      tickA();
      await flush();
      expect(authorize.mock.calls.filter(([info]) => info.subject === 'alice').length).toBe(
        aliceCallsAfterClose,
      );

      const startedAt = Date.now();
      await withTimeout(server.close(), 5000);
      expect(Date.now() - startedAt).toBeLessThan(5000);
      expect(await withTimeout(b.closed)).toBe(1001);
      expect(scheduler.activeCount()).toBe(0);
      expect(requiredEntry(scheduler.entries[0]).disposeCalls).toBe(1);
      expect(requiredEntry(scheduler.entries[1]).disposeCalls).toBe(1);
      const callsAfterServerClose = authorize.mock.calls.length;
      tickA();
      tickB();
      tickA();
      await flush(40);
      expect(authorize.mock.calls.length).toBe(callsAfterServerClose);
      expect(requiredEntry(scheduler.entries[1]).disposeCalls).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('skips overlapping ticks while in-flight and ignores results settling after close', async () => {
    const mode = new Map<string, string>();
    const baseAuthorize = modeAuthorize(mode);
    const gateA = deferred<unknown>();
    const gateB = deferred<unknown>();
    const gateD = deferred<unknown>();
    const gates = new Map<string, Deferred<unknown>>();
    const authorize = vi.fn(async (info: JoinInfo): Promise<unknown> => {
      const gate = gates.get(info.subject);
      if (gate !== undefined) {
        return gate.promise;
      }
      return baseAuthorize(info);
    });
    const scheduler = createFakeScheduler();
    const ports = memoryPorts();
    const server = await startServer({
      port: 0,
      appPool: createFakeAppPool().pool,
      authorize,
      persistUpdate: ports.persistUpdate,
      loadPageUpdates: ports.loadPageUpdates,
      scheduleRevalidation: scheduler.scheduleRevalidation,
    });
    try {
      const a = makeClient(server.port, 'alice');
      await vi.waitFor(() => expect(scheduler.entries).toHaveLength(1));
      const aliceEntry = requiredEntry(scheduler.entries[0]);
      const b = makeClient(server.port, 'bob');
      await vi.waitFor(() => expect(scheduler.entries).toHaveLength(2));
      const bobEntry = requiredEntry(scheduler.entries[1]);
      await vi.waitFor(() => {
        expect(a.socket.readyState).toBe(WebSocket.OPEN);
        expect(b.socket.readyState).toBe(WebSocket.OPEN);
      });

      const initialAliceCalls = authorize.mock.calls.filter(
        ([info]) => info.subject === 'alice',
      ).length;
      gates.set('alice', gateA);
      aliceEntry.fn();
      aliceEntry.fn();
      await flush();
      aliceEntry.fn();
      expect(authorize.mock.calls.filter(([info]) => info.subject === 'alice').length).toBe(
        initialAliceCalls + 1,
      );

      await a.close();
      expect(scheduler.activeCount()).toBe(1);
      aliceEntry.fn();
      gateA.reject(new NotNoteError('forbidden', 'late revocation'));
      await flush(30);
      expect(authorize.mock.calls.filter(([info]) => info.subject === 'alice').length).toBe(
        initialAliceCalls + 1,
      );
      expect(b.socket.readyState).toBe(WebSocket.OPEN);

      gates.delete('alice');
      const d = makeClient(server.port, 'dave');
      await vi.waitFor(() => expect(scheduler.entries).toHaveLength(3));
      await vi.waitFor(() => expect(d.socket.readyState).toBe(WebSocket.OPEN));
      const daveEntry = requiredEntry(scheduler.entries[2]);
      gates.set('bob', gateB);
      bobEntry.fn();
      gates.set('dave', gateD);
      daveEntry.fn();
      await flush();
      expect(d.socket.readyState).toBe(WebSocket.OPEN);

      const startedAt = Date.now();
      await withTimeout(server.close(), 5000);
      expect(Date.now() - startedAt).toBeLessThan(5000);
      expect(scheduler.activeCount()).toBe(0);
      expect(await withTimeout(b.closed)).toBe(1001);
      expect(await withTimeout(d.closed)).toBe(1001);

      gateB.resolve(false);
      gateD.reject(new NotNoteError('forbidden', 'revoked after shutdown'));
      await flush(30);
      for (const entry of scheduler.entries) {
        expect(entry.disposeCalls).toBe(1);
      }
      expect(b.errors).toEqual([]);
      expect(d.errors).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it.each(['resolve-denial', 'reject-forbidden', 'reject-stale-transient'] as const)(
    'manager ignores late %s settling after stop without calling onDenied',
    async (settleMode) => {
      let clock = 10_000;
      const gate = deferred<unknown>();
      const authorize = vi.fn(() => gate.promise);
      const scheduler = createFakeScheduler();
      const onDenied = vi.fn();
      const manager = createRevalidationManager({
        authorize,
        intervalMs: 2000,
        scheduleRevalidation: scheduler.scheduleRevalidation,
        now: () => clock,
      });
      const handle = manager.start(
        { workspaceId: WS_A, pageId: PAGE_A, subject: 'alice' },
        onDenied,
      );
      const entry = requiredEntry(scheduler.entries[0]);
      entry.fn();
      expect(authorize).toHaveBeenCalledTimes(1);

      handle.stop();
      if (settleMode === 'resolve-denial') {
        gate.resolve(false);
      } else if (settleMode === 'reject-forbidden') {
        gate.reject(new NotNoteError('forbidden', 'late denial'));
      } else {
        clock = 20_000;
        gate.reject(new Error('late db timeout'));
      }
      await flush(30);

      expect(onDenied).not.toHaveBeenCalled();
      expect(entry.disposeCalls).toBe(1);
      expect(scheduler.activeCount()).toBe(0);
      entry.fn();
      await flush(10);
      expect(authorize).toHaveBeenCalledTimes(1);
    },
  );
});
