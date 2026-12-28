import { createServer } from 'node:http';
import type { Server as HttpServer } from 'node:http';
import { Server as NetServer } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseLivenessInterval, trackLiveness } from '../src/index';
import type { LivenessSocket } from '../src/index';
import { createLivenessManager } from '../src/liveness';
import { createRevalidationManager } from '../src/revalidation';
import { createRoomRegistry } from '../src/room';
import { createSessionManager } from '../src/server-session';
import { createCollabServer, startCollabServer } from '../src/server';
import type { CollabServerHandle, CollabServerOptions, JoinInfo } from '../src/server';
import { connectTestClient, createFakeAppPool } from './helpers';
import type { TestClient, TestClientOptions } from './helpers';

const WS_A = '11111111-1111-4111-8111-111111111111';
const PAGE_A = '22222222-2222-4222-8222-222222222222';

type LivenessEvent = 'pong' | 'close';

interface FakeLivenessSocket extends LivenessSocket {
  readyState: number;
  pingCalls: number;
  terminateCalls: number;
  pingError: Error | null;
  terminateError: Error | null;
  offCalls(event: LivenessEvent): number;
  listenerCount(event: LivenessEvent): number;
  emit(event: LivenessEvent): void;
}

interface ScheduledEntry {
  readonly fn: () => void;
  readonly intervalMs: number;
  active: boolean;
  disposeCalls: number;
}

const servers: CollabServerHandle[] = [];
const httpServers: HttpServer[] = [];
const wssServers: WebSocketServer[] = [];
const clients: TestClient[] = [];
const rawClients: WebSocket[] = [];
const docCleanups: Array<() => void> = [];

function createFakeSocket(): FakeLivenessSocket {
  const listeners = new Map<LivenessEvent, Set<() => void>>([
    ['pong', new Set()],
    ['close', new Set()],
  ]);
  const offCounts = new Map<LivenessEvent, number>([
    ['pong', 0],
    ['close', 0],
  ]);
  const fake: FakeLivenessSocket = {
    readyState: WebSocket.OPEN,
    pingCalls: 0,
    terminateCalls: 0,
    pingError: null,
    terminateError: null,
    ping() {
      fake.pingCalls += 1;
      if (fake.pingError !== null) {
        throw fake.pingError;
      }
    },
    terminate() {
      fake.terminateCalls += 1;
      if (fake.terminateError !== null) {
        throw fake.terminateError;
      }
    },
    on(event: LivenessEvent, cb: () => void): void {
      listeners.get(event)?.add(cb);
    },
    off(event: LivenessEvent, cb: () => void): void {
      listeners.get(event)?.delete(cb);
      offCounts.set(event, (offCounts.get(event) ?? 0) + 1);
    },
    offCalls(event: LivenessEvent): number {
      return offCounts.get(event) ?? 0;
    },
    listenerCount(event: LivenessEvent): number {
      return listeners.get(event)?.size ?? 0;
    },
    emit(event: LivenessEvent): void {
      for (const cb of [...(listeners.get(event) ?? new Set<() => void>())]) {
        cb();
      }
    },
  };
  return fake;
}

function createFakeScheduler() {
  const entries: ScheduledEntry[] = [];
  let activeCount = 0;
  const schedule = vi.fn((fn: () => void, intervalMs: number) => {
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
  return { entries, schedule, activeCount: () => activeCount };
}

function requiredEntry(entry: ScheduledEntry | undefined): ScheduledEntry {
  if (entry === undefined) {
    throw new Error('Expected scheduled liveness entry');
  }
  return entry;
}

function memoryPorts() {
  const rows: Uint8Array[] = [];
  const persistUpdate = vi.fn(async (_workspaceId: string, _pageId: string, update: Uint8Array) => {
    rows.push(Uint8Array.from(update));
  });
  const loadPageUpdates = vi.fn(async () => rows.map((update) => Uint8Array.from(update)));
  return { persistUpdate, loadPageUpdates };
}

async function flush(ms = 25): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(promise: Promise<T>, ms = 5000): Promise<T> {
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

function httpPort(server: HttpServer): number {
  const addr = server.address();
  if (typeof addr !== 'object' || addr === null) {
    throw new Error('Expected TCP port on HTTP server');
  }
  return addr.port;
}

function serverSocketOf(wss: WebSocketServer): WebSocket {
  const first = wss.clients.values().next().value;
  if (!(first instanceof WebSocket)) {
    throw new Error('Expected one connected server WebSocket');
  }
  return first;
}

async function cleanup(): Promise<void> {
  for (const client of clients.splice(0)) {
    await client.close();
    if (!client.doc.isDestroyed) {
      client.doc.destroy();
    }
  }
  for (const socket of rawClients.splice(0)) {
    if (socket.readyState !== WebSocket.CLOSED) {
      socket.terminate();
    }
  }
  for (const server of servers.splice(0)) {
    await withTimeout(server.close(), 5000);
  }
  for (const wss of wssServers.splice(0)) {
    for (const socket of [...wss.clients]) {
      socket.terminate();
    }
    await withTimeout(new Promise<void>((resolve) => wss.close(() => resolve())), 5000);
  }
  for (const server of httpServers.splice(0)) {
    await withTimeout(new Promise<void>((resolve) => server.close(() => resolve())), 5000);
  }
  for (const dispose of docCleanups.splice(0)) {
    dispose();
  }
  vi.restoreAllMocks();
}

afterEach(async () => {
  await cleanup();
});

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

function makeRawClient(
  port: number,
  subject: string,
  options: { readonly autoPong?: boolean } = {},
): {
  readonly socket: WebSocket;
  readonly closed: Promise<number>;
  readonly closedCodes: number[];
} {
  const query = new URLSearchParams({ workspaceId: WS_A, pageId: PAGE_A, subject }).toString();
  const socket = new WebSocket(`ws://127.0.0.1:${port}/collab?${query}`, {
    ...(options.autoPong !== undefined ? { autoPong: options.autoPong } : {}),
  });
  rawClients.push(socket);
  socket.binaryType = 'arraybuffer';
  const closedCodes: number[] = [];
  socket.on('error', () => undefined);
  const closed = new Promise<number>((resolve) => {
    socket.on('close', (code: number) => {
      closedCodes.push(code);
      resolve(code);
    });
  });
  return { socket, closed, closedCodes };
}

function baseServerOptions(overrides: Partial<CollabServerOptions> = {}): CollabServerOptions {
  const ports = memoryPorts();
  return {
    port: 0,
    appPool: createFakeAppPool().pool,
    authorize: async () => undefined,
    persistUpdate: ports.persistUpdate,
    loadPageUpdates: ports.loadPageUpdates,
    ...overrides,
  };
}

describe('liveness interval validation and option defaults', () => {
  it('parseLivenessInterval defaults to 30000 and enforces integer 1000..300000', () => {
    expect(parseLivenessInterval(undefined)).toBe(30000);
    expect(parseLivenessInterval(1000)).toBe(1000);
    expect(parseLivenessInterval(30000)).toBe(30000);
    expect(parseLivenessInterval(300000)).toBe(300000);
    for (const value of [0, 500, 999, 1000.5, 300001, -10, Number.NaN, Infinity]) {
      expect(() => parseLivenessInterval(value)).toThrow(Error);
    }
  });

  it.each([0, 500, 1000.5, 300001, Number.NaN])(
    'rejects livenessIntervalMs=%s before binding a port or scheduling timers',
    async (livenessIntervalMs) => {
      const listenSpy = vi.spyOn(NetServer.prototype, 'listen');
      try {
        const scheduler = createFakeScheduler();
        const fakePool = createFakeAppPool();
        const options: CollabServerOptions = {
          ...baseServerOptions(),
          appPool: fakePool.pool,
          livenessIntervalMs,
          scheduleLiveness: scheduler.schedule,
        };
        await expect(createCollabServer(options)).rejects.toThrow(Error);
        await expect(startCollabServer(options)).rejects.toThrow(Error);
        expect(listenSpy).not.toHaveBeenCalled();
        expect(scheduler.schedule).not.toHaveBeenCalled();
        expect(scheduler.activeCount()).toBe(0);
        expect(fakePool.end).not.toHaveBeenCalled();
      } finally {
        listenSpy.mockRestore();
      }
    },
  );

  it('passes default 30000 and explicit intervals to scheduleLiveness from connection open', async () => {
    for (const testCase of [
      { expected: 30000 },
      { expected: 1000, input: 1000 },
      { expected: 300000, input: 300000 },
    ]) {
      const scheduler = createFakeScheduler();
      let releaseAuthorize: () => void = () => undefined;
      const authorizeGate = new Promise<void>((resolve) => {
        releaseAuthorize = resolve;
      });
      const loadPageUpdates = vi.fn(async () => []);
      try {
        const server = await startServer(
          baseServerOptions({
            authorize: async (): Promise<unknown> => {
              await authorizeGate;
              return undefined;
            },
            loadPageUpdates,
            ...(testCase.input !== undefined ? { livenessIntervalMs: testCase.input } : {}),
            scheduleLiveness: scheduler.schedule,
          }),
        );
        const client = makeRawClient(server.port, 'pre-join');
        await withTimeout(new Promise<void>((resolve) => client.socket.once('open', resolve)));
        // Pre-join half-open socket is already tracked before authorize resolves.
        await vi.waitFor(() => expect(scheduler.entries).toHaveLength(1));
        expect(requiredEntry(scheduler.entries[0]).intervalMs).toBe(testCase.expected);
        expect(scheduler.schedule).toHaveBeenCalledWith(expect.any(Function), testCase.expected);
        expect(loadPageUpdates).not.toHaveBeenCalled();
      } finally {
        releaseAuthorize();
        await flush();
      }
    }
  });
});

describe('liveness tick and disposer semantics on fake LivenessSocket', () => {
  it('runs ping, pong reset, terminate on missed pong, off cleanup, and stops after dispose', () => {
    const fake = createFakeSocket();
    const scheduler = createFakeScheduler();
    const onTerminate = vi.fn();
    const handle = trackLiveness(fake, {
      intervalMs: 30000,
      schedule: scheduler.schedule,
      onTerminate,
    });
    const entry = requiredEntry(scheduler.entries[0]);

    expect(fake.listenerCount('pong')).toBe(1);
    expect(fake.listenerCount('close')).toBe(1);
    expect(scheduler.activeCount()).toBe(1);

    // Tick 1: alive -> ping once, no terminate.
    entry.fn();
    expect(fake.pingCalls).toBe(1);
    expect(fake.terminateCalls).toBe(0);

    // Pong restores liveness -> tick 2 pings again instead of terminating.
    fake.emit('pong');
    entry.fn();
    expect(fake.pingCalls).toBe(2);
    expect(fake.terminateCalls).toBe(0);

    // Tick 3 without pong: terminate once and dispose listeners + timer.
    entry.fn();
    expect(fake.terminateCalls).toBe(1);
    expect(fake.pingCalls).toBe(2);
    expect(fake.offCalls('pong')).toBe(1);
    expect(fake.offCalls('close')).toBe(1);
    expect(fake.listenerCount('pong')).toBe(0);
    expect(fake.listenerCount('close')).toBe(0);
    expect(entry.disposeCalls).toBe(1);
    expect(scheduler.activeCount()).toBe(0);
    expect(onTerminate).toHaveBeenCalledTimes(1);

    // Simulated close after terminate and manual ticks must never ping/terminate again.
    fake.emit('close');
    entry.fn();
    handle.tick();
    handle.stop();
    expect(fake.pingCalls).toBe(2);
    expect(fake.terminateCalls).toBe(1);
    expect(fake.offCalls('pong')).toBe(1);
    expect(fake.offCalls('close')).toBe(1);
    expect(entry.disposeCalls).toBe(1);
  });

  it('skips non-OPEN readyState values without pinging, terminating, or throwing', () => {
    for (const state of [WebSocket.CONNECTING, WebSocket.CLOSING, WebSocket.CLOSED]) {
      const fake = createFakeSocket();
      const scheduler = createFakeScheduler();
      const handle = trackLiveness(fake, {
        intervalMs: 30000,
        schedule: scheduler.schedule,
      });
      fake.readyState = state;
      const entry = requiredEntry(scheduler.entries[0]);
      expect(() => {
        entry.fn();
        handle.tick();
      }).not.toThrow();
      expect(fake.pingCalls).toBe(0);
      expect(fake.terminateCalls).toBe(0);
      expect(scheduler.activeCount()).toBe(1);
      fake.emit('close');
      expect(scheduler.activeCount()).toBe(0);
      expect(entry.disposeCalls).toBe(1);
    }
  });

  it('catches ping() errors, terminates and disposes without throwing out of tick', () => {
    const fake = createFakeSocket();
    const scheduler = createFakeScheduler();
    const onError = vi.fn();
    const onTerminate = vi.fn();
    trackLiveness(fake, {
      intervalMs: 30000,
      schedule: scheduler.schedule,
      onError,
      onTerminate,
    });
    fake.pingError = new Error('write after destroy');
    const entry = requiredEntry(scheduler.entries[0]);
    expect(() => entry.fn()).not.toThrow();
    expect(fake.pingCalls).toBe(1);
    expect(fake.terminateCalls).toBe(1);
    expect(onTerminate).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('ping'));
    expect(scheduler.activeCount()).toBe(0);
    expect(fake.offCalls('pong')).toBe(1);
    expect(fake.offCalls('close')).toBe(1);
    entry.fn();
    expect(fake.pingCalls).toBe(1);
    expect(fake.terminateCalls).toBe(1);
  });

  it('catches terminate() errors, still disposes and notifies cleanup, and never throws', () => {
    const fake = createFakeSocket();
    const scheduler = createFakeScheduler();
    const onError = vi.fn();
    const onTerminate = vi.fn();
    trackLiveness(fake, {
      intervalMs: 30000,
      schedule: scheduler.schedule,
      onError,
      onTerminate,
    });
    fake.terminateError = new Error('terminate failed');
    const entry = requiredEntry(scheduler.entries[0]);
    entry.fn();
    expect(fake.pingCalls).toBe(1);
    expect(() => entry.fn()).not.toThrow();
    expect(fake.terminateCalls).toBe(1);
    expect(onTerminate).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('terminate'));
    expect(scheduler.activeCount()).toBe(0);
    entry.fn();
    expect(fake.terminateCalls).toBe(1);
  });

  it('disposes on socket close or handle.stop exactly once and manager stopAll tracks active handles', () => {
    const scheduler = createFakeScheduler();
    const manager = createLivenessManager({
      intervalMs: 30000,
      scheduleLiveness: scheduler.schedule,
    });
    const a = createFakeSocket();
    const b = createFakeSocket();
    const ha = manager.track(a);
    const hb = manager.track(b);
    expect(manager.size()).toBe(2);
    expect(scheduler.activeCount()).toBe(2);

    a.emit('close');
    expect(manager.size()).toBe(1);
    expect(scheduler.activeCount()).toBe(1);
    ha.stop();
    ha.stop();
    expect(a.offCalls('pong')).toBe(1);
    expect(a.offCalls('close')).toBe(1);
    expect(requiredEntry(scheduler.entries[0]).disposeCalls).toBe(1);

    manager.stopAll();
    hb.stop();
    expect(manager.size()).toBe(0);
    expect(scheduler.activeCount()).toBe(0);
    expect(requiredEntry(scheduler.entries[1]).disposeCalls).toBe(1);
    a.emit('pong');
    ha.tick();
    expect(a.pingCalls).toBe(0);
  });
});

async function startSessionHarness() {
  const rooms = createRoomRegistry();
  const ports = memoryPorts();
  const livenessScheduler = createFakeScheduler();
  const revalidationScheduler = createFakeScheduler();
  const liveness = createLivenessManager({
    intervalMs: 30000,
    scheduleLiveness: livenessScheduler.schedule,
  });
  const authorize = async (): Promise<unknown> => undefined;
  const revalidation = createRevalidationManager({
    authorize,
    intervalMs: 2000,
    scheduleRevalidation: revalidationScheduler.schedule,
  });
  const sessions = createSessionManager({
    rooms,
    authorize,
    loadPageUpdates: ports.loadPageUpdates,
    persistUpdate: ports.persistUpdate,
    revalidation,
    liveness,
    isClosing: () => false,
  });
  const wss = new WebSocketServer({ noServer: true });
  const httpServer = createServer();
  wssServers.push(wss);
  httpServers.push(httpServer);
  httpServer.on('upgrade', (request, rawSocket, head) => {
    wss.handleUpgrade(request, rawSocket, head, (socket) => {
      sessions.handleSocket(socket, request);
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  return {
    port: httpPort(httpServer),
    rooms,
    ports,
    liveness,
    revalidation,
    livenessScheduler,
    revalidationScheduler,
    sessions,
    wss,
    httpServer,
    async close(): Promise<void> {
      revalidation.stopAll();
      liveness.stopAll();
      rooms.closeAll();
    },
  };
}

describe('liveness over real loopback WebSockets', () => {
  it('healthy real ws client auto-pongs across ticks and keeps exchanging Yjs frames', async () => {
    const livenessScheduler = createFakeScheduler();
    const revalidationScheduler = createFakeScheduler();
    const ports = memoryPorts();
    let pingCountA = 0;
    let closeCountA = 0;
    try {
      const server = await startServer(
        baseServerOptions({
          persistUpdate: ports.persistUpdate,
          loadPageUpdates: ports.loadPageUpdates,
          scheduleLiveness: livenessScheduler.schedule,
          scheduleRevalidation: revalidationScheduler.schedule,
        }),
      );
      const a = makeClient(server.port, 'alice');
      const b = makeClient(server.port, 'bob');
      a.socket.on('ping', () => {
        pingCountA += 1;
      });
      a.socket.on('close', () => {
        closeCountA += 1;
      });
      await Promise.all([withTimeout(a.opened), withTimeout(b.opened)]);
      await vi.waitFor(() => expect(livenessScheduler.entries).toHaveLength(2));
      await vi.waitFor(() => {
        expect(a.receivedFrames.length).toBeGreaterThanOrEqual(2);
        expect(b.receivedFrames.length).toBeGreaterThanOrEqual(2);
      });

      const health = await fetch(`http://127.0.0.1:${server.port}/health`);
      expect(health.status).toBe(200);
      expect(await health.text()).toBe('{"ok":true}');
      expect((await fetch(`http://127.0.0.1:${server.port}/other`)).status).toBe(404);

      const persistCallsAfterSync = ports.persistUpdate.mock.calls.length;
      // Tick #1 sends pings; real ws clients answer pong automatically at protocol layer.
      for (const entry of livenessScheduler.entries) {
        entry.fn();
      }
      await vi.waitFor(() => expect(pingCountA).toBe(1));
      await flush(20);

      // Tick #2 pings again only if server 'pong' listener set isAlive back to true.
      for (const entry of livenessScheduler.entries) {
        entry.fn();
      }
      await vi.waitFor(() => expect(pingCountA).toBe(2));
      await flush(20);

      expect(a.socket.readyState).toBe(WebSocket.OPEN);
      expect(closeCountA).toBe(0);
      expect(a.errors).toEqual([]);

      a.doc.getText('content').insert(0, 'still-syncing');
      await vi.waitFor(() => expect(b.doc.getText('content').toString()).toBe('still-syncing'));
      expect(ports.persistUpdate).toHaveBeenCalledTimes(persistCallsAfterSync + 1);

      await server.close();
      expect(livenessScheduler.activeCount()).toBe(0);
      expect(revalidationScheduler.activeCount()).toBe(0);
      expect(closeCountA).toBe(1);
    } finally {
      await cleanup();
    }
  });

  it('terminates an unresponsive real peer, removes it from room clients, and closes room cleanly', async () => {
    const harness = await startSessionHarness();
    const {
      rooms,
      liveness,
      revalidation,
      livenessScheduler,
      revalidationScheduler,
      sessions,
      wss,
      ports,
    } = harness;
    try {
      const peer = makeRawClient(harness.port, 'dead-peer', { autoPong: false });
      let clientPings = 0;
      peer.socket.on('ping', () => {
        clientPings += 1;
      });
      await withTimeout(new Promise<void>((resolve) => peer.socket.once('open', resolve)));
      await vi.waitFor(() => {
        expect(rooms.size()).toBe(1);
        expect(revalidationScheduler.activeCount()).toBe(1);
      });
      const room = rooms.getOrCreate(WS_A, PAGE_A, ports.loadPageUpdates);
      expect(room.clients.size).toBe(1);
      expect(livenessScheduler.activeCount()).toBe(1);

      const serverSocket = serverSocketOf(wss);
      const serverCloseSpy = vi.fn();
      serverSocket.on('close', serverCloseSpy);

      requiredEntry(livenessScheduler.entries[0]).fn();
      await vi.waitFor(() => expect(clientPings).toBe(1));
      await flush(20);
      expect(room.clients.size).toBe(1);
      expect(peer.socket.readyState).toBe(WebSocket.OPEN);

      requiredEntry(livenessScheduler.entries[0]).fn();
      // Room removal is idempotent via removeSocket and runs without waiting for close frame.
      expect(room.clients.size).toBe(0);
      expect(sessions.sockets.size).toBe(0);

      expect(await withTimeout(peer.closed)).toBe(1006);
      await vi.waitFor(() => expect(serverCloseSpy).toHaveBeenCalledTimes(1));
      expect(wss.clients.size).toBe(0);
      expect(livenessScheduler.activeCount()).toBe(0);
      expect(liveness.size()).toBe(0);
      expect(revalidationScheduler.activeCount()).toBe(0);

      await room.tail;
      await vi.waitFor(() => expect(rooms.size()).toBe(0));
      expect(room.doc.isDestroyed).toBe(true);

      requiredEntry(livenessScheduler.entries[0]).fn();
      expect(clientPings).toBe(1);
    } finally {
      await harness.close();
      await cleanup();
    }
  });

  it('public server terminates a dead peer with autoPong disabled and cleans timers and ACL revalidation', async () => {
    const livenessScheduler = createFakeScheduler();
    const revalidationScheduler = createFakeScheduler();
    let pingCount = 0;
    try {
      const server = await startServer(
        baseServerOptions({
          scheduleLiveness: livenessScheduler.schedule,
          scheduleRevalidation: revalidationScheduler.schedule,
        }),
      );
      const peer = makeRawClient(server.port, 'silent-peer', { autoPong: false });
      peer.socket.on('ping', () => {
        pingCount += 1;
      });
      await withTimeout(new Promise<void>((resolve) => peer.socket.once('open', resolve)));
      await vi.waitFor(() => {
        expect(livenessScheduler.activeCount()).toBe(1);
        expect(revalidationScheduler.activeCount()).toBe(1);
      });

      requiredEntry(livenessScheduler.entries[0]).fn();
      await vi.waitFor(() => expect(pingCount).toBe(1));
      await flush(20);
      expect(peer.socket.readyState).toBe(WebSocket.OPEN);

      requiredEntry(livenessScheduler.entries[0]).fn();
      expect(await withTimeout(peer.closed)).toBe(1006);
      await vi.waitFor(() => {
        expect(livenessScheduler.activeCount()).toBe(0);
        expect(revalidationScheduler.activeCount()).toBe(0);
      });
    } finally {
      await cleanup();
    }
  });

  it('runs server socket error teardown to dispose liveness and room membership', async () => {
    const harness = await startSessionHarness();
    const { rooms, liveness, livenessScheduler, revalidationScheduler, sessions, wss, ports } =
      harness;
    try {
      const peer = makeRawClient(harness.port, 'error-peer');
      await withTimeout(new Promise<void>((resolve) => peer.socket.once('open', resolve)));
      await vi.waitFor(() => expect(revalidationScheduler.activeCount()).toBe(1));
      const room = rooms.getOrCreate(WS_A, PAGE_A, ports.loadPageUpdates);
      expect(room.clients.size).toBe(1);
      expect(livenessScheduler.activeCount()).toBe(1);

      const serverSocket = serverSocketOf(wss);
      serverSocket.emit('error', new Error('simulated transport failure'));

      expect(livenessScheduler.activeCount()).toBe(0);
      expect(liveness.size()).toBe(0);
      expect(revalidationScheduler.activeCount()).toBe(0);
      expect(room.clients.size).toBe(0);
      expect(sessions.sockets.size).toBe(0);
      expect(await withTimeout(peer.closed)).toBe(1006);
      for (const entry of livenessScheduler.entries) {
        entry.fn();
      }
      expect(livenessScheduler.activeCount()).toBe(0);
      await vi.waitFor(() => expect(rooms.size()).toBe(0));
    } finally {
      await harness.close();
      await cleanup();
    }
  });

  it('server close() disposes every liveness timer immediately and later ticks are inert', async () => {
    const livenessScheduler = createFakeScheduler();
    const revalidationScheduler = createFakeScheduler();
    let releaseAuthorize: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseAuthorize = resolve;
    });
    let pingCount = 0;
    try {
      const server = await startServer(
        baseServerOptions({
          authorize: async (info: JoinInfo): Promise<unknown> => {
            if (info.subject === 'pending') {
              await gate;
            }
            return undefined;
          },
          scheduleLiveness: livenessScheduler.schedule,
          scheduleRevalidation: revalidationScheduler.schedule,
        }),
      );
      const joined = makeClient(server.port, 'joined');
      const pending = makeRawClient(server.port, 'pending');
      void pending;
      await withTimeout(joined.opened);
      joined.socket.on('ping', () => {
        pingCount += 1;
      });
      await vi.waitFor(() => expect(livenessScheduler.activeCount()).toBe(2));

      const closePromise = server.close();
      // Timers are disposed synchronously at shutdown start, including pre-join sockets.
      expect(livenessScheduler.activeCount()).toBe(0);
      await withTimeout(closePromise);
      expect(await withTimeout(joined.closed)).toBe(1001);

      for (const entry of livenessScheduler.entries) {
        expect(entry.disposeCalls).toBe(1);
        entry.fn();
        entry.fn();
      }
      await flush(20);
      expect(pingCount).toBe(0);
      expect(livenessScheduler.activeCount()).toBe(0);
      expect(revalidationScheduler.activeCount()).toBe(0);
    } finally {
      releaseAuthorize();
      await flush();
      await cleanup();
    }
  });
});
