import type { Pool } from 'pg';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_FRAME_BYTES,
  MSG_STATE_VECTOR,
  MSG_SYNC_UPDATE,
  createCollabServer,
  encodeFrame,
  rawDataToUint8Array,
  resolveStubUserId,
  startCollabServer,
} from '../src/index';
import type { CollabServerHandle, CollabServerOptions, JoinInfo } from '../src/index';
import {
  INSERT_DOC_UPDATE_SQL,
  MEMBERSHIP_SQL,
  SELECT_DOC_UPDATES_SQL,
} from '../src/postgres-ports';
import {
  HONEST,
  brokenUpdate,
  emptyStructUpdate,
  honestUpdates,
  hugeDeleteSetUpdate,
  hugeStructUpdate,
  isAlive,
  overlappingUpdate,
  textOf,
  uncollectableUpdates,
} from './broken-updates';
import { createDoc } from '../src/safe-update';
import {
  connectTestClient,
  createFakeAppPool,
  startFakePostgresServer,
  type FakeDocUpdateRow,
  type FakePoolSeed,
  type TestClient,
  type TestClientOptions,
} from './helpers';

const WS_A = '11111111-1111-4111-8111-111111111111';
const WS_B = '44444444-4444-4444-8444-444444444444';
const PAGE_A = '22222222-2222-4222-8222-222222222222';
const PAGE_B = '33333333-3333-4333-8333-333333333333';
const PAGE_PARENT = '55555555-5555-4555-8555-555555555555';
const ALICE_ID = 'fb197f7b-e3bd-8f8a-a050-9efd778686b4';
const BOB_ID = '9e777c17-80a7-8b22-adae-a4354792f031';

const servers: CollabServerHandle[] = [];
const clients: TestClient[] = [];
const rawSockets: WebSocket[] = [];

function memoryStore() {
  const rows = new Map<string, Uint8Array[]>();
  const authorize = vi.fn(async (_info: JoinInfo) => undefined);
  const persistUpdate = vi.fn(async (workspaceId: string, pageId: string, update: Uint8Array) => {
    const key = `${workspaceId}:${pageId}`;
    const list = rows.get(key) ?? [];
    list.push(Uint8Array.from(update));
    rows.set(key, list);
  });
  const loadPageUpdates = vi.fn(async (workspaceId: string, pageId: string) =>
    (rows.get(`${workspaceId}:${pageId}`) ?? []).map((update) => Uint8Array.from(update)),
  );
  return { rows, authorize, persistUpdate, loadPageUpdates };
}

async function startTracked(options: CollabServerOptions): Promise<CollabServerHandle> {
  const handle = await createCollabServer(options);
  servers.push(handle);
  return handle;
}

function makeClient(port: number, overrides: Partial<TestClientOptions> = {}): TestClient {
  const client = connectTestClient({
    port,
    workspaceId: WS_A,
    pageId: PAGE_A,
    subject: 'alice',
    ...overrides,
  });
  clients.push(client);
  return client;
}

async function waitForInitialSync(group: readonly TestClient[]): Promise<void> {
  await vi.waitFor(
    () => {
      for (const client of group) {
        expect(client.socket.readyState).toBe(WebSocket.OPEN);
        expect(client.receivedFrames).toContain(MSG_STATE_VECTOR);
        expect(client.receivedFrames).toContain(MSG_SYNC_UPDATE);
        expect(client.sentType2Count).toBeGreaterThanOrEqual(1);
      }
    },
    { timeout: 5000 },
  );
}

async function openRaw(port: number, query: string): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/collab?${query}`);
  rawSockets.push(socket);
  socket.binaryType = 'arraybuffer';
  socket.on('error', () => undefined);
  socket.on('message', () => undefined);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return socket;
}

afterEach(async () => {
  for (const socket of rawSockets) {
    if (socket.readyState !== WebSocket.CLOSED) {
      socket.terminate();
    }
  }
  rawSockets.length = 0;
  await Promise.allSettled(clients.map((client) => client.close()));
  await Promise.allSettled(servers.map((server) => server.close()));
  clients.length = 0;
  servers.length = 0;
  vi.restoreAllMocks();
});

describe('collab HTTP and lifecycle contract', () => {
  it('serves unauthenticated GET /health JSON and 404 for other HTTP paths', async () => {
    const server = await startTracked({ port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get('content-type')).toBe('application/json');
    expect(await health.text()).toBe('{"ok":true}');
    expect((await fetch(`${base}/other`)).status).toBe(404);
    expect((await fetch(`${base}/health`, { method: 'POST' })).status).toBe(404);
  });

  it('destroys WebSocket upgrades outside /collab', async () => {
    const server = await startTracked({ port: 0 });
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/other`);
    rawSockets.push(socket);
    socket.on('error', () => undefined);
    const code = await new Promise<number>((resolve) => socket.on('close', resolve));
    expect(code).toBe(1006);
  });

  it('converts RawData variants to independent byte views', () => {
    const source = Buffer.from([9, 9, 1, 2, 3, 9]);
    const view = rawDataToUint8Array(source.subarray(2, 5));
    source[2] = 99;
    expect(Array.from(view)).toEqual([1, 2, 3]);
    expect(Array.from(rawDataToUint8Array([Buffer.from([4]), Buffer.from([5, 6])]))).toEqual([
      4, 5, 6,
    ]);
    expect(Array.from(rawDataToUint8Array(Uint8Array.from([7, 8]).buffer))).toEqual([7, 8]);
  });

  it('startCollabServer wrapper binds port 0 and rejects invalid programmatic ports', async () => {
    const handle = await startCollabServer({
      port: 0,
      authorize: async () => undefined,
      persistUpdate: async () => undefined,
      loadPageUpdates: async () => [],
    });
    try {
      expect(handle.port).toBeGreaterThan(0);
      for (const port of [-1, 1.5, 65536]) {
        await expect(createCollabServer({ port })).rejects.toThrow();
      }
      await expect(createCollabServer({ port: 0, host: '' })).rejects.toThrow();
    } finally {
      await handle.close();
    }
  });

  it('close is idempotent, closes idle clients with 1001, and never ends caller pool', async () => {
    const fake = createFakeAppPool();
    const server = await startTracked({
      port: 0,
      appPool: fake.pool,
      authorize: async () => undefined,
      persistUpdate: async () => undefined,
      loadPageUpdates: async () => [],
    });
    const socket = await openRaw(
      server.port,
      new URLSearchParams({ workspaceId: WS_A, pageId: PAGE_A, subject: 'alice' }).toString(),
    );
    const closed = new Promise<number>((resolve) => socket.on('close', resolve));
    const startedAt = Date.now();
    const first = server.close();
    expect(server.close()).toBe(first);
    await first;
    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(await closed).toBe(1001);
    await server.close();
    expect(fake.end).not.toHaveBeenCalled();
    expect(fake.domainSql).toEqual([]);
  });

  it('close resolves while authorize is still pending and never joins the room later', async () => {
    let releaseAuth: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseAuth = resolve;
    });
    const loadPageUpdates = vi.fn(async () => []);
    const server = await startTracked({
      port: 0,
      authorize: async () => gate,
      persistUpdate: async () => undefined,
      loadPageUpdates,
    });
    const socket = await openRaw(
      server.port,
      new URLSearchParams({ workspaceId: WS_A, pageId: PAGE_A, subject: 'alice' }).toString(),
    );
    const closed = new Promise<number>((resolve) => socket.on('close', resolve));
    await server.close();
    expect(await closed).toBe(1001);
    releaseAuth?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(loadPageUpdates).not.toHaveBeenCalled();
  });
});

describe('collab WebSocket sync over injected ports', () => {
  it('authenticates normalized JoinInfo and converges two clients bidirectionally', async () => {
    const store = memoryStore();
    const server = await startTracked({
      port: 0,
      authorize: store.authorize,
      persistUpdate: store.persistUpdate,
      loadPageUpdates: store.loadPageUpdates,
    });
    const upper = WS_A.toUpperCase();
    const a = makeClient(server.port, {
      workspaceId: upper,
      pageId: PAGE_A.toUpperCase(),
      subject: 'alice',
    });
    const b = makeClient(server.port, { subject: 'bob' });
    await waitForInitialSync([a, b]);
    expect(store.authorize).toHaveBeenCalledWith({
      workspaceId: WS_A,
      pageId: PAGE_A,
      userId: ALICE_ID,
      subject: 'alice',
    });

    a.doc.getText('content').insert(0, 'from-A;');
    b.doc.getText('content').insert(0, 'from-B;');
    await vi.waitFor(
      () => {
        const left = a.doc.getText('content').toString();
        const right = b.doc.getText('content').toString();
        expect(left).toContain('from-A;');
        expect(left).toContain('from-B;');
        expect(right).toBe(left);
      },
      { timeout: 5000 },
    );
    expect(store.persistUpdate).toHaveBeenCalled();
  });

  it('converges a late-joining third client to full text and accepts its edits', async () => {
    const store = memoryStore();
    const server = await startTracked({
      port: 0,
      authorize: store.authorize,
      persistUpdate: store.persistUpdate,
      loadPageUpdates: store.loadPageUpdates,
    });
    const a = makeClient(server.port, { subject: 'alice' });
    const b = makeClient(server.port, { subject: 'bob' });
    await waitForInitialSync([a, b]);
    a.doc.getText('content').insert(0, 'shared body ');
    b.doc.getText('content').insert(0, 'second ');
    await vi.waitFor(() =>
      expect(b.doc.getText('content').toString()).toBe(a.doc.getText('content').toString()),
    );

    const expected = a.doc.getText('content').toString();
    const c = makeClient(server.port, { subject: 'carol' });
    await c.opened;
    await vi.waitFor(() => expect(c.doc.getText('content').toString()).toBe(expected), {
      timeout: 5000,
    });
    c.doc.getText('content').insert(expected.length, '+carol');
    await vi.waitFor(() => {
      expect(a.doc.getText('content').toString()).toBe(`${expected}+carol`);
      expect(b.doc.getText('content').toString()).toBe(`${expected}+carol`);
    });
  });

  it('round-trips fake ports through a fresh server and persists each client type 2 once', async () => {
    const store = memoryStore();
    const ports = {
      authorize: store.authorize,
      persistUpdate: store.persistUpdate,
      loadPageUpdates: store.loadPageUpdates,
    };
    const firstServer = await startTracked({ port: 0, ...ports });
    const a = makeClient(firstServer.port, { subject: 'alice' });
    const b = makeClient(firstServer.port, { subject: 'bob' });
    await waitForInitialSync([a, b]);
    a.doc.getText('content').insert(0, 'durable-');
    b.doc.getText('content').insert(0, 'body:');
    await vi.waitFor(
      () => {
        const text = a.doc.getText('content').toString();
        expect(text).toContain('durable-');
        expect(text).toContain('body:');
        expect(b.doc.getText('content').toString()).toBe(text);
      },
      { timeout: 5000 },
    );

    await vi.waitFor(() => {
      expect(store.persistUpdate).toHaveBeenCalledTimes(a.sentType2Count + b.sentType2Count);
    });
    const persistedCalls = store.persistUpdate.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(store.persistUpdate).toHaveBeenCalledTimes(persistedCalls);
    expect(persistedCalls).toBe(a.sentType2Count + b.sentType2Count);

    const expected = a.doc.getText('content').toString();
    await Promise.all([a.close(), b.close()]);
    await firstServer.close();

    const secondServer = await startTracked({ port: 0, ...ports });
    const fresh = makeClient(secondServer.port, { subject: 'fresh' });
    await vi.waitFor(() => expect(fresh.doc.getText('content').toString()).toBe(expected), {
      timeout: 5000,
    });
    expect(store.loadPageUpdates).toHaveBeenCalledWith(WS_A, PAGE_A);
    expect(store.authorize).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WS_A,
        pageId: PAGE_A,
        userId: resolveStubUserId('fresh'),
      }),
    );
  });

  it('never leaks update frames across different pageId or workspaceId rooms', async () => {
    const store = memoryStore();
    const server = await startTracked({
      port: 0,
      authorize: store.authorize,
      persistUpdate: store.persistUpdate,
      loadPageUpdates: store.loadPageUpdates,
    });
    const a1 = makeClient(server.port, { subject: 'one' });
    const a2 = makeClient(server.port, { subject: 'two' });
    const otherPage = makeClient(server.port, { pageId: PAGE_B, subject: 'other' });
    const otherWorkspace = makeClient(server.port, { workspaceId: WS_B, subject: 'tenant' });
    await waitForInitialSync([a1, a2, otherPage, otherWorkspace]);

    const otherPageType2 = otherPage.receivedType2Count;
    const otherWorkspaceType2 = otherWorkspace.receivedType2Count;
    a1.doc.getText('content').insert(0, 'room-alpha-1|');
    a2.doc.getText('content').insert(0, 'room-alpha-2|');
    await vi.waitFor(
      () => {
        for (const client of [a1, a2]) {
          const text = client.doc.getText('content').toString();
          expect(text).toContain('room-alpha-1|');
          expect(text).toContain('room-alpha-2|');
        }
        expect(a1.doc.getText('content').toString()).toBe(a2.doc.getText('content').toString());
      },
      { timeout: 5000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(otherPage.doc.getText('content').toString()).toBe('');
    expect(otherWorkspace.doc.getText('content').toString()).toBe('');
    expect(otherPage.receivedType2Count).toBe(otherPageType2);
    expect(otherWorkspace.receivedType2Count).toBe(otherWorkspaceType2);
  });

  it('closes injected authorize failures with 4503 and sends them zero room frames', async () => {
    const store = memoryStore();
    const authorize = vi.fn(async (info: JoinInfo) => {
      if (info.subject === 'mallory') {
        throw new Error('denied');
      }
    });
    const server = await startTracked({
      port: 0,
      authorize,
      persistUpdate: store.persistUpdate,
      loadPageUpdates: store.loadPageUpdates,
    });
    const good = makeClient(server.port, { subject: 'alice' });
    await waitForInitialSync([good]);
    const mallory = makeClient(server.port, { subject: 'mallory' });
    expect(await mallory.closed).toBe(4503);

    const peer = makeClient(server.port, { subject: 'bob' });
    await waitForInitialSync([peer]);
    good.doc.getText('content').insert(0, 'private-edit');
    await vi.waitFor(() =>
      expect(peer.doc.getText('content').toString()).toContain('private-edit'),
    );
    expect(mallory.receivedFrames).toEqual([]);
    expect(mallory.errors).toEqual([]);
  });

  it('persists before applying: failed persistence closes sender 4511 and skips apply/broadcast', async () => {
    const store = memoryStore();
    let failWrites = false;
    const persistUpdate = vi.fn(async (workspaceId: string, pageId: string, update: Uint8Array) => {
      if (failWrites) {
        throw new Error('simulated storage outage');
      }
      await store.persistUpdate(workspaceId, pageId, update);
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const server = await startTracked({
      port: 0,
      authorize: store.authorize,
      persistUpdate,
      loadPageUpdates: store.loadPageUpdates,
    });
    const a = makeClient(server.port, { subject: 'alice' });
    const b = makeClient(server.port, { subject: 'bob' });
    await waitForInitialSync([a, b]);
    a.doc.getText('content').insert(0, 'committed');
    await vi.waitFor(() => {
      expect(b.doc.getText('content').toString()).toBe('committed');
      expect(persistUpdate).toHaveBeenCalledTimes(a.sentType2Count + b.sentType2Count);
    });
    const baseline = b.doc.getText('content').toString();
    const baselineType2 = b.receivedType2Count;

    failWrites = true;
    a.doc.getText('content').insert(baseline.length, '-uncommitted');
    expect(await a.closed).toBe(4511);
    expect(errorSpy).toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(b.doc.getText('content').toString()).toBe(baseline);
    expect(b.receivedType2Count).toBe(baselineType2);
    expect(b.socket.readyState).toBe(WebSocket.OPEN);

    failWrites = false;
    const fresh = makeClient(server.port, { subject: 'fresh' });
    await vi.waitFor(() => expect(fresh.doc.getText('content').toString()).toBe(baseline), {
      timeout: 5000,
    });
  });

  it('drains in-flight and queued type 2 work after last-client close without stranding a joining peer', async () => {
    const committed: Uint8Array[] = [];
    let persistCalls = 0;
    let releaseFirstCommit: (() => void) | undefined;
    const firstCommitGate = new Promise<void>((resolve) => {
      releaseFirstCommit = resolve;
    });
    let signalFirstPersistStarted: (() => void) | undefined;
    const firstPersistStarted = new Promise<void>((resolve) => {
      signalFirstPersistStarted = resolve;
    });
    const persistUpdate = vi.fn(
      async (_workspaceId: string, _pageId: string, update: Uint8Array): Promise<void> => {
        persistCalls += 1;
        if (persistCalls === 1) {
          signalFirstPersistStarted?.();
          await firstCommitGate;
        }
        committed.push(Uint8Array.from(update));
      },
    );
    const loadPageUpdates = vi.fn(async () => committed.map((update) => Uint8Array.from(update)));
    const server = await startTracked({
      port: 0,
      authorize: async () => undefined,
      persistUpdate,
      loadPageUpdates,
    });

    const senderDoc = new Y.Doc();
    const sentUpdates: Uint8Array[] = [];
    senderDoc.on('update', (update: Uint8Array) => {
      sentUpdates.push(Uint8Array.from(update));
    });
    senderDoc.getText('content').insert(0, 'alpha');
    senderDoc.getText('content').insert(5, '-beta');
    senderDoc.destroy();
    const firstUpdate = sentUpdates[0];
    const secondUpdate = sentUpdates[1];
    if (firstUpdate === undefined || secondUpdate === undefined) {
      throw new Error('Expected two incremental sender updates');
    }

    const query = new URLSearchParams({
      workspaceId: WS_A,
      pageId: PAGE_A,
      subject: 'alice',
    }).toString();
    const senderSocket = await openRaw(server.port, query);
    senderSocket.send(encodeFrame(MSG_SYNC_UPDATE, firstUpdate));
    senderSocket.send(encodeFrame(MSG_SYNC_UPDATE, secondUpdate));
    await firstPersistStarted;
    expect(persistCalls).toBe(1);

    const senderClosed = new Promise<void>((resolve) => {
      senderSocket.once('close', () => resolve());
    });
    senderSocket.close(1000);
    await senderClosed;
    await new Promise((resolve) => setTimeout(resolve, 50));

    const peer = makeClient(server.port, { subject: 'bob' });
    await peer.opened;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(loadPageUpdates).toHaveBeenCalledTimes(1);
    expect(committed).toHaveLength(0);

    releaseFirstCommit?.();
    await vi.waitFor(
      () => {
        const replay = new Y.Doc();
        try {
          for (const update of committed) {
            Y.applyUpdate(replay, update);
          }
          expect(replay.getText('content').toString()).toBe('alpha-beta');
        } finally {
          replay.destroy();
        }
        expect(peer.doc.getText('content').toString()).toBe('alpha-beta');
      },
      { timeout: 5000 },
    );
    expect(peer.socket.readyState).toBe(WebSocket.OPEN);
    expect(peer.errors).toEqual([]);
  });

  it('skips queued dependent type 2 frames from a sender after its first insert fails with 4511', async () => {
    const committed: Uint8Array[] = [];
    const attemptedAfterReady: Uint8Array[] = [];
    let persistCalls = 0;
    let persistCompleted = 0;
    let trackSender = false;
    let signalFirstInsertStarted: (() => void) | undefined;
    const firstInsertStarted = new Promise<void>((resolve) => {
      signalFirstInsertStarted = resolve;
    });
    let releaseFirstInsert: (() => void) | undefined;
    const firstInsertGate = new Promise<void>((resolve) => {
      releaseFirstInsert = resolve;
    });
    const persistUpdate = vi.fn(
      async (_workspaceId: string, _pageId: string, update: Uint8Array): Promise<void> => {
        persistCalls += 1;
        if (trackSender) {
          attemptedAfterReady.push(Uint8Array.from(update));
          if (attemptedAfterReady.length === 1) {
            signalFirstInsertStarted?.();
            await firstInsertGate;
            throw new Error('simulated first insert failure');
          }
        }
        committed.push(Uint8Array.from(update));
        persistCompleted += 1;
      },
    );
    const loadPageUpdates = vi.fn(async () => committed.map((update) => Uint8Array.from(update)));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const server = await startTracked({
      port: 0,
      authorize: async () => undefined,
      persistUpdate,
      loadPageUpdates,
    });

    const senderDoc = new Y.Doc();
    const sentUpdates: Uint8Array[] = [];
    senderDoc.on('update', (update: Uint8Array) => {
      sentUpdates.push(Uint8Array.from(update));
    });
    senderDoc.getText('content').insert(0, 'alpha');
    senderDoc.getText('content').insert(5, '-beta');
    senderDoc.destroy();
    const firstUpdate = sentUpdates[0];
    const secondUpdate = sentUpdates[1];
    if (firstUpdate === undefined || secondUpdate === undefined) {
      throw new Error('Expected two incremental sender updates');
    }

    const peer = makeClient(server.port, { subject: 'bob' });
    await waitForInitialSync([peer]);
    await vi.waitFor(() => {
      expect(persistCalls).toBe(peer.sentType2Count);
      expect(persistCompleted).toBe(persistCalls);
    });
    const committedBaseline = committed.length;
    const peerBaselineType2 = peer.receivedType2Count;

    const query = new URLSearchParams({
      workspaceId: WS_A,
      pageId: PAGE_A,
      subject: 'alice',
    }).toString();
    const senderSocket = await openRaw(server.port, query);
    const senderClosed = new Promise<number>((resolve) => {
      senderSocket.once('close', resolve);
    });
    trackSender = true;
    senderSocket.send(encodeFrame(MSG_SYNC_UPDATE, firstUpdate));
    senderSocket.send(encodeFrame(MSG_SYNC_UPDATE, secondUpdate));
    await firstInsertStarted;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(attemptedAfterReady).toHaveLength(1);

    releaseFirstInsert?.();
    expect(await senderClosed).toBe(4511);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(attemptedAfterReady).toHaveLength(1);
    expect(Array.from(attemptedAfterReady[0] ?? [])).toEqual(Array.from(firstUpdate));
    expect(committed).toHaveLength(committedBaseline);
    trackSender = false;
    expect(errorSpy).toHaveBeenCalled();
    expect(peer.doc.getText('content').toString()).toBe('');
    expect(peer.receivedType2Count).toBe(peerBaselineType2);
    expect(peer.socket.readyState).toBe(WebSocket.OPEN);

    const fresh = makeClient(server.port, { subject: 'fresh' });
    await fresh.opened;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fresh.doc.getText('content').toString()).toBe('');
    expect(fresh.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('skips already-queued type 2 frames after a fatal invalid frame from the same socket', async () => {
    const committed: Uint8Array[] = [];
    let persistCalls = 0;
    let persistCompleted = 0;
    let gateFirstInsert = false;
    let signalFirstInsertStarted: (() => void) | undefined;
    const firstInsertStarted = new Promise<void>((resolve) => {
      signalFirstInsertStarted = resolve;
    });
    let releaseFirstInsert: (() => void) | undefined;
    const firstInsertGate = new Promise<void>((resolve) => {
      releaseFirstInsert = resolve;
    });
    const persistUpdate = vi.fn(
      async (_workspaceId: string, _pageId: string, update: Uint8Array): Promise<void> => {
        persistCalls += 1;
        if (gateFirstInsert) {
          gateFirstInsert = false;
          signalFirstInsertStarted?.();
          await firstInsertGate;
        }
        committed.push(Uint8Array.from(update));
        persistCompleted += 1;
      },
    );
    const loadPageUpdates = vi.fn(async () => committed.map((update) => Uint8Array.from(update)));
    const server = await startTracked({
      port: 0,
      authorize: async () => undefined,
      persistUpdate,
      loadPageUpdates,
    });

    const senderDoc = new Y.Doc();
    const sentUpdates: Uint8Array[] = [];
    senderDoc.on('update', (update: Uint8Array) => {
      sentUpdates.push(Uint8Array.from(update));
    });
    senderDoc.getText('content').insert(0, 'alpha');
    senderDoc.getText('content').insert(5, '-beta');
    senderDoc.destroy();
    const firstUpdate = sentUpdates[0];
    const secondUpdate = sentUpdates[1];
    if (firstUpdate === undefined || secondUpdate === undefined) {
      throw new Error('Expected two incremental sender updates');
    }

    const peer = makeClient(server.port, { subject: 'bob' });
    await waitForInitialSync([peer]);
    await vi.waitFor(() => {
      expect(persistCalls).toBe(peer.sentType2Count);
      expect(persistCompleted).toBe(persistCalls);
    });
    const committedBaseline = committed.length;

    const query = new URLSearchParams({
      workspaceId: WS_A,
      pageId: PAGE_A,
      subject: 'alice',
    }).toString();
    const senderSocket = await openRaw(server.port, query);
    const senderClosed = new Promise<number>((resolve) => {
      senderSocket.once('close', resolve);
    });
    gateFirstInsert = true;
    senderSocket.send(encodeFrame(MSG_SYNC_UPDATE, firstUpdate));
    senderSocket.send(encodeFrame(MSG_SYNC_UPDATE, Uint8Array.from([9, 1, 2])));
    senderSocket.send(encodeFrame(MSG_SYNC_UPDATE, secondUpdate));
    await firstInsertStarted;
    await new Promise((resolve) => setTimeout(resolve, 30));

    releaseFirstInsert?.();
    expect(await senderClosed).toBe(4400);
    await vi.waitFor(() => expect(peer.doc.getText('content').toString()).toBe('alpha'));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(committed).toHaveLength(committedBaseline + 1);
    expect(Array.from(committed[committedBaseline] ?? [])).toEqual(Array.from(firstUpdate));
    expect(peer.doc.getText('content').toString()).toBe('alpha');
    expect(peer.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('logs a concise server error and closes clients with 1011 when room load fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const server = await startTracked({
      port: 0,
      authorize: async () => undefined,
      persistUpdate: async () => undefined,
      loadPageUpdates: async () => {
        throw new Error('simulated doc_updates read failure');
      },
    });
    const client = makeClient(server.port, { subject: 'alice' });
    expect(await client.closed).toBe(1011);
    expect(client.receivedFrames).toEqual([]);
    expect(errorSpy).toHaveBeenCalled();
    const health = await fetch(`http://127.0.0.1:${server.port}/health`);
    expect(health.status).toBe(200);
  });

  it('opens a page whose stored updates include unreadable rows', async () => {
    const [first, second] = honestUpdates();
    const store = memoryStore();
    const rows = [first, brokenUpdate(HONEST, 5), Uint8Array.from([255, 255, 255]), second];
    store.rows.set(`${WS_A}:${PAGE_A}`, rows);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const server = await startTracked({ port: 0, ...store });
      const client = makeClient(server.port);
      await client.opened;
      await vi.waitFor(() => expect(textOf(client.doc)).toBe('helloabc'));
      expect(client.socket.readyState).toBe(WebSocket.OPEN);
      expect(errorSpy).toHaveBeenCalledWith(
        `[collab] skipped 2 unreadable updates of page ${PAGE_A}`,
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('closes only the sender of a broken update and can load the page again', async () => {
    const [first, second] = honestUpdates();
    const store = memoryStore();
    store.rows.set(`${WS_A}:${PAGE_A}`, [first]);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const server = await startTracked({ port: 0, ...store });
      const honest = makeClient(server.port);
      const sender = makeClient(server.port, { subject: 'mallory' });
      await Promise.all([honest.opened, sender.opened]);
      await vi.waitFor(() => expect(textOf(honest.doc)).toBe('hello'));
      sender.socket.send(encodeFrame(MSG_SYNC_UPDATE, brokenUpdate(HONEST, 5)));
      expect(await sender.closed).toBe(4400);
      honest.socket.send(encodeFrame(MSG_SYNC_UPDATE, second));

      const late = makeClient(server.port, { subject: 'bob' });
      await vi.waitFor(() => expect(textOf(late.doc)).toBe('helloabc'));
      expect(honest.socket.readyState).toBe(WebSocket.OPEN);

      const restarted = await startTracked({ port: 0, ...store });
      const fresh = makeClient(restarted.port, { subject: 'bob' });
      await vi.waitFor(() => expect(textOf(fresh.doc)).toBe('helloabc'));
    } finally {
      errorSpy.mockRestore();
    }
  });

  it.each([
    ['a struct without content', emptyStructUpdate(HONEST)],
    ['a struct with a huge clock', hugeStructUpdate(HONEST)],
    ['a delete set with a huge clock', hugeDeleteSetUpdate(HONEST)],
  ])('does not store or pass on %s', async (_name, broken) => {
    const [first] = honestUpdates();
    const store = memoryStore();
    store.rows.set(`${WS_A}:${PAGE_A}`, [first]);
    const server = await startTracked({ port: 0, ...store });
    const honest = makeClient(server.port);
    const sender = makeClient(server.port, { subject: 'mallory' });
    await vi.waitFor(() => expect(textOf(honest.doc)).toBe('hello'));
    await sender.opened;
    sender.socket.send(encodeFrame(MSG_SYNC_UPDATE, broken));
    expect(await sender.closed).toBe(4400);
    expect(store.rows.get(`${WS_A}:${PAGE_A}`)).not.toContainEqual(broken);
    honest.doc.getText('content').insert(5, '!');

    const late = makeClient(server.port, { subject: 'bob' });
    await vi.waitFor(() => expect(textOf(late.doc)).toBe('hello!'));
    for (const doc of [honest.doc, late.doc]) expect(isAlive(doc)).toBe(true);
  });

  it('keeps a page working after content that Yjs cannot collect is deleted', async () => {
    const [first] = honestUpdates();
    const store = memoryStore();
    store.rows.set(`${WS_A}:${PAGE_A}`, [first]);
    const server = await startTracked({ port: 0, ...store });
    const honest = makeClient(server.port, { doc: createDoc() });
    const sender = makeClient(server.port, { subject: 'mallory' });
    await vi.waitFor(() => expect(textOf(honest.doc)).toBe('hello'));
    await sender.opened;
    for (const update of uncollectableUpdates())
      sender.socket.send(encodeFrame(MSG_SYNC_UPDATE, update));
    await vi.waitFor(() => expect(honest.doc.share.has('t')).toBe(true));
    honest.doc.getText('content').insert(5, '!');

    const restarted = await startTracked({ port: 0, ...store });
    for (const { port } of [server, restarted]) {
      const late = makeClient(port, { subject: 'bob', doc: createDoc() });
      await vi.waitFor(() => expect(textOf(late.doc)).toBe('hello!'));
      expect(isAlive(late.doc)).toBe(true);
    }
    expect(sender.socket.readyState).toBe(WebSocket.OPEN);
    expect(isAlive(honest.doc)).toBe(true);
  });

  it('answers a client that loaded the same parked update', async () => {
    const [first] = honestUpdates();
    const store = memoryStore();
    store.rows.set(`${WS_A}:${PAGE_A}`, [first, overlappingUpdate(HONEST)]);
    const server = await startTracked({ port: 0, ...store });
    const doc = new Y.Doc();
    Y.applyUpdate(doc, first);
    Y.applyUpdate(doc, overlappingUpdate(HONEST));
    const client = makeClient(server.port, { doc });
    await vi.waitFor(() => expect(client.receivedFrames).toHaveLength(2));
    expect(client.errors).toEqual([]);
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('keeps an honest sender whose edit triggers a broken parked update', async () => {
    const [first, second] = honestUpdates();
    const store = memoryStore();
    store.rows.set(`${WS_A}:${PAGE_A}`, [first, brokenUpdate(HONEST, 8)]);
    const server = await startTracked({ port: 0, ...store });
    const honest = makeClient(server.port);
    const joined = honest.opened;
    await joined;
    await vi.waitFor(() => expect(textOf(honest.doc)).toBe('hello'));
    honest.socket.send(encodeFrame(MSG_SYNC_UPDATE, second));

    const late = makeClient(server.port, { subject: 'bob' });
    await vi.waitFor(() => expect(textOf(late.doc)).toBe('helloabc'));
    expect(honest.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('close drains in-flight and queued type 2 updates before closing so a fresh server reloads them', async () => {
    const committed: Uint8Array[] = [];
    let persistCalls = 0;
    let releaseFirstCommit: (() => void) | undefined;
    const firstCommitGate = new Promise<void>((resolve) => {
      releaseFirstCommit = resolve;
    });
    let signalFirstPersistStarted: (() => void) | undefined;
    const firstPersistStarted = new Promise<void>((resolve) => {
      signalFirstPersistStarted = resolve;
    });
    const persistUpdate = vi.fn(
      async (_workspaceId: string, _pageId: string, update: Uint8Array): Promise<void> => {
        persistCalls += 1;
        if (persistCalls === 1) {
          signalFirstPersistStarted?.();
          await firstCommitGate;
        }
        committed.push(Uint8Array.from(update));
      },
    );
    const loadPageUpdates = vi.fn(async () => committed.map((update) => Uint8Array.from(update)));
    const fake = createFakeAppPool();
    const server = await startTracked({
      port: 0,
      appPool: fake.pool,
      authorize: async () => undefined,
      persistUpdate,
      loadPageUpdates,
    });

    const senderDoc = new Y.Doc();
    const sentUpdates: Uint8Array[] = [];
    senderDoc.on('update', (update: Uint8Array) => {
      sentUpdates.push(Uint8Array.from(update));
    });
    senderDoc.getText('content').insert(0, 'alpha');
    senderDoc.getText('content').insert(5, '-beta');
    senderDoc.destroy();
    const firstUpdate = sentUpdates[0];
    const secondUpdate = sentUpdates[1];
    if (firstUpdate === undefined || secondUpdate === undefined) {
      throw new Error('Expected two incremental sender updates');
    }

    const query = new URLSearchParams({
      workspaceId: WS_A,
      pageId: PAGE_A,
      subject: 'alice',
    }).toString();
    const senderSocket = await openRaw(server.port, query);
    const senderClosed = new Promise<number>((resolve) => {
      senderSocket.once('close', resolve);
    });
    senderSocket.send(encodeFrame(MSG_SYNC_UPDATE, firstUpdate));
    senderSocket.send(encodeFrame(MSG_SYNC_UPDATE, secondUpdate));
    await firstPersistStarted;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(persistCalls).toBe(1);
    expect(committed).toHaveLength(0);

    const closing = server.close();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(committed).toHaveLength(0);
    releaseFirstCommit?.();

    await closing;
    expect(await senderClosed).toBe(1001);
    expect(persistCalls).toBe(2);
    expect(committed).toHaveLength(2);
    expect(fake.end).not.toHaveBeenCalled();

    const replay = new Y.Doc();
    try {
      for (const update of committed) {
        Y.applyUpdate(replay, update);
      }
      expect(replay.getText('content').toString()).toBe('alpha-beta');
    } finally {
      replay.destroy();
    }

    const secondServer = await startTracked({
      port: 0,
      authorize: async () => undefined,
      persistUpdate,
      loadPageUpdates,
    });
    const fresh = makeClient(secondServer.port, { subject: 'bob' });
    await vi.waitFor(() => expect(fresh.doc.getText('content').toString()).toBe('alpha-beta'), {
      timeout: 5000,
    });
    await secondServer.close();
  });

  it('close bounds room-tail draining so a hung persistence cannot block shutdown past a few seconds', async () => {
    let releasePersist: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releasePersist = resolve;
    });
    let signalPersistStarted: (() => void) | undefined;
    const persistStarted = new Promise<void>((resolve) => {
      signalPersistStarted = resolve;
    });
    const persistUpdate = vi.fn(async () => {
      signalPersistStarted?.();
      await gate;
    });
    const server = await startTracked({
      port: 0,
      authorize: async () => undefined,
      persistUpdate,
      loadPageUpdates: async () => [],
    });

    const source = new Y.Doc();
    let captured: Uint8Array | undefined;
    source.on('update', (update: Uint8Array) => {
      captured ??= Uint8Array.from(update);
    });
    source.getText('content').insert(0, 'stuck');
    source.destroy();
    if (captured === undefined) {
      throw new Error('Expected a captured update');
    }
    const firstUpdate: Uint8Array = captured;

    const query = new URLSearchParams({
      workspaceId: WS_A,
      pageId: PAGE_A,
      subject: 'alice',
    }).toString();
    const socket = await openRaw(server.port, query);
    const closed = new Promise<number>((resolve) => {
      socket.once('close', resolve);
    });
    socket.send(encodeFrame(MSG_SYNC_UPDATE, firstUpdate));
    await persistStarted;

    const startedAt = Date.now();
    await server.close();
    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(await closed).toBe(4511);
    expect(persistUpdate).toHaveBeenCalledTimes(1);

    releasePersist?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

  it('destroys test client Y.Doc instances idempotently on client close', async () => {
    const store = memoryStore();
    const server = await startTracked({
      port: 0,
      authorize: store.authorize,
      persistUpdate: store.persistUpdate,
      loadPageUpdates: store.loadPageUpdates,
    });
    const client = makeClient(server.port);
    await client.opened;
    expect(client.doc.isDestroyed).toBe(false);
    await client.close();
    expect(client.doc.isDestroyed).toBe(true);
    await client.close();
    expect(client.doc.isDestroyed).toBe(true);
  });
});

describe('owned pool bounded shutdown through default Postgres ports', () => {
  const gateTargets: readonly { readonly name: string; readonly gateSql: string }[] = [
    { name: 'authorize membership query', gateSql: MEMBERSHIP_SQL },
    { name: 'loadPageUpdates select query', gateSql: SELECT_DOC_UPDATES_SQL },
    { name: 'persistUpdate insert query', gateSql: INSERT_DOC_UPDATE_SQL },
  ];

  it.each(gateTargets)(
    'close() resolves within seconds with a hung default $name on an owned pool',
    async ({ gateSql }) => {
      const gatedSqls: string[] = [];
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const fakeDb = await startFakePostgresServer({
        shouldGate: (sql) => sql === gateSql,
        onGatedQuery: (sql) => {
          gatedSqls.push(sql);
        },
      });
      let server: CollabServerHandle | undefined;
      const senderDoc = new Y.Doc();
      let update: Uint8Array | undefined;
      senderDoc.on('update', (bytes: Uint8Array) => {
        update ??= Uint8Array.from(bytes);
      });
      senderDoc.getText('content').insert(0, 'owned-pool-hang');
      senderDoc.destroy();
      if (update === undefined) {
        await fakeDb.close();
        throw new Error('Expected a captured sender update');
      }
      const updateBytes: Uint8Array = update;

      try {
        server = await createCollabServer({
          port: 0,
          databaseUrl: fakeDb.url,
        });
        const query = new URLSearchParams({
          workspaceId: WS_A,
          pageId: PAGE_A,
          subject: 'alice',
        }).toString();
        const socket = await openRaw(server.port, query);
        const closed = new Promise<number>((resolve) => {
          socket.once('close', resolve);
        });
        if (gateSql === INSERT_DOC_UPDATE_SQL) {
          socket.send(encodeFrame(MSG_SYNC_UPDATE, updateBytes));
        }
        await vi.waitFor(
          () => {
            expect(gatedSqls.length).toBeGreaterThan(0);
            expect(fakeDb.socketCount()).toBeGreaterThan(0);
          },
          { timeout: 15_000 },
        );

        const startedAt = Date.now();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const outcome = await Promise.race([
            server.close().then(() => 'closed' as const),
            new Promise<'timeout'>((resolve) => {
              timer = setTimeout(() => resolve('timeout'), 3500);
            }),
          ]);
          expect(outcome).toBe('closed');
          expect(Date.now() - startedAt).toBeLessThan(3000);
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        }
        expect(await closed).toBe(gateSql === INSERT_DOC_UPDATE_SQL ? 4511 : 1001);
        await vi.waitFor(() => expect(fakeDb.socketCount()).toBe(0), { timeout: 2000 });
        await server.close();
      } finally {
        fakeDb.releaseGates();
        if (server !== undefined) {
          await server.close().catch(() => undefined);
        }
        await fakeDb.close();
      }
    },
  );
});

describe('collab close codes and malformed input resilience', () => {
  const validQuery = new URLSearchParams({
    workspaceId: WS_A,
    pageId: PAGE_A,
    subject: 'alice',
  }).toString();

  const invalidQueries: readonly { readonly name: string; readonly query: string }[] = [
    {
      name: 'non-UUID workspaceId',
      query: `workspaceId=not-uuid&pageId=${PAGE_A}&subject=alice`,
    },
    {
      name: 'non-UUID pageId',
      query: `workspaceId=${WS_A}&pageId=not-uuid&subject=alice`,
    },
    { name: 'missing subject', query: `workspaceId=${WS_A}&pageId=${PAGE_A}` },
    { name: 'empty subject', query: `${validQuery.split('&').slice(0, 2).join('&')}&subject=` },
    { name: 'subject with space', query: `workspaceId=${WS_A}&pageId=${PAGE_A}&subject=a%20b` },
    {
      name: 'subject over 200 characters',
      query: `workspaceId=${WS_A}&pageId=${PAGE_A}&subject=${'x'.repeat(201)}`,
    },
    { name: 'subject with NUL', query: `workspaceId=${WS_A}&pageId=${PAGE_A}&subject=a%00b` },
  ];

  it.each(invalidQueries)('closes invalid query params ($name) with 4400', async ({ query }) => {
    const server = await startTracked({ port: 0 });
    const client = makeClient(server.port, { rawQuery: query });
    expect(await client.closed).toBe(4400);
    expect(client.receivedFrames).toEqual([]);
  });

  const badFrames: readonly {
    readonly name: string;
    readonly bytes: Uint8Array;
    readonly code?: number;
  }[] = [
    { name: 'zero-length frame', bytes: new Uint8Array(0) },
    { name: 'unknown type byte', bytes: Uint8Array.from([9, 1, 2]) },
    { name: 'oversized frame', bytes: new Uint8Array(MAX_FRAME_BYTES + 1), code: 1009 },
    { name: 'malformed state vector', bytes: Uint8Array.from([MSG_STATE_VECTOR, 255, 255]) },
    { name: 'empty state vector payload', bytes: Uint8Array.from([MSG_STATE_VECTOR]) },
    { name: 'malformed sync update', bytes: Uint8Array.from([MSG_SYNC_UPDATE, 255, 255]) },
  ];

  it.each(badFrames)(
    'closes $name and keeps server and room healthy',
    async ({ bytes, code = 4400 }) => {
      const store = memoryStore();
      const server = await startTracked({
        port: 0,
        authorize: store.authorize,
        persistUpdate: store.persistUpdate,
        loadPageUpdates: store.loadPageUpdates,
      });
      const offender = await openRaw(server.port, validQuery);
      const closed = new Promise<number>((resolve) => offender.on('close', resolve));
      offender.send(bytes);
      expect(await closed).toBe(code);
      expect(store.persistUpdate).not.toHaveBeenCalled();

      const healthy = makeClient(server.port, { subject: 'survivor' });

      await healthy.opened;
      await waitForInitialSync([healthy]);
      const health = await fetch(`http://127.0.0.1:${server.port}/health`);
      expect(health.status).toBe(200);
    },
  );
});

describe('default RLS Postgres ports over WebSocket with fake appPool', () => {
  const membership = { workspaceId: WS_A, userId: ALICE_ID };

  const authCases: readonly {
    readonly name: string;
    readonly seed: FakePoolSeed;
    readonly allowed: boolean;
  }[] = [
    { name: 'non-member denied', seed: { memberships: [] }, allowed: false },
    { name: 'missing page denied', seed: { memberships: [membership], pages: [] }, allowed: false },
    {
      name: 'explicit none beats parent edit',
      seed: {
        memberships: [membership],
        pages: [
          { workspaceId: WS_A, id: PAGE_A, parentId: PAGE_PARENT },
          { workspaceId: WS_A, id: PAGE_PARENT, parentId: null },
        ],
        grants: [{ workspaceId: WS_A, pageId: PAGE_A, userId: ALICE_ID, level: 'none' }],
      },
      allowed: false,
    },
    {
      name: 'read grant denied edit access',
      seed: {
        memberships: [membership],
        pages: [{ workspaceId: WS_A, id: PAGE_A }],
        grants: [{ workspaceId: WS_A, pageId: PAGE_A, userId: ALICE_ID, level: 'read' }],
      },
      allowed: false,
    },
    {
      name: 'inherited edit allowed',
      seed: {
        memberships: [membership],
        pages: [
          { workspaceId: WS_A, id: PAGE_A, parentId: PAGE_PARENT },
          { workspaceId: WS_A, id: PAGE_PARENT, parentId: null },
        ],
        grants: [{ workspaceId: WS_A, pageId: PAGE_PARENT, userId: ALICE_ID, level: 'edit' }],
      },
      allowed: true,
    },
  ];

  it.each(authCases)('default Postgres authorize: $name', async ({ seed, allowed }) => {
    const fake = createFakeAppPool(seed);
    const server = await startTracked({ port: 0, appPool: fake.pool });
    const client = makeClient(server.port);
    if (allowed) {
      await client.opened;
      await waitForInitialSync([client]);
      expect(client.socket.readyState).toBe(WebSocket.OPEN);
    } else {
      expect(await client.closed).toBe(4403);
      expect(client.receivedFrames).toEqual([]);
    }
    expect(fake.state.domainWithoutGuc).toBe(0);
    await server.close();
    expect(fake.end).not.toHaveBeenCalled();
  });

  it('default ports persist single-row omit-seq updates and replay them from doc_updates with RLS', async () => {
    const sharedRows: FakeDocUpdateRow[] = [];
    const seed: FakePoolSeed = {
      memberships: [
        { workspaceId: WS_A, userId: ALICE_ID },
        { workspaceId: WS_A, userId: BOB_ID },
      ],
      pages: [{ workspaceId: WS_A, id: PAGE_A, parentId: null }],
      docUpdates: sharedRows,
    };
    const firstPool = createFakeAppPool(seed);
    const firstServer = await startTracked({ port: 0, appPool: firstPool.pool });
    const a = makeClient(firstServer.port, { subject: 'alice' });
    const b = makeClient(firstServer.port, { subject: 'bob' });
    await waitForInitialSync([a, b]);
    a.doc.getText('content').insert(0, 'sql-backed ');
    b.doc.getText('content').insert(0, 'Yjs ');

    await vi.waitFor(
      () => {
        const text = a.doc.getText('content').toString();
        expect(text).toContain('sql-backed ');
        expect(text).toContain('Yjs ');
        expect(b.doc.getText('content').toString()).toBe(text);
        expect(sharedRows.length).toBe(a.sentType2Count + b.sentType2Count);
      },
      { timeout: 5000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sharedRows.length).toBe(a.sentType2Count + b.sentType2Count);
    expect(firstPool.domainSql).toContain(INSERT_DOC_UPDATE_SQL);
    expect(firstPool.domainSql).toContain(SELECT_DOC_UPDATES_SQL);
    expect(firstPool.state.domainWithoutGuc).toBe(0);
    const expected = a.doc.getText('content').toString();
    await firstServer.close();
    expect(firstPool.end).not.toHaveBeenCalled();

    const secondPool = createFakeAppPool(seed);
    const secondServer = await startTracked({ port: 0, appPool: secondPool.pool });
    const fresh = makeClient(secondServer.port, { subject: 'alice' });
    await vi.waitFor(() => expect(fresh.doc.getText('content').toString()).toBe(expected), {
      timeout: 3000,
    });
    expect(secondPool.domainSql).toContain(SELECT_DOC_UPDATES_SQL);
    expect(secondPool.state.domainWithoutGuc).toBe(0);
    await secondServer.close();
    expect(secondPool.end).not.toHaveBeenCalled();
  });

  it('injected ports override all default DB ports instead of touching appPool', async () => {
    const fake = createFakeAppPool();
    const store = memoryStore();
    const server = await startTracked({
      port: 0,
      appPool: fake.pool,
      authorize: store.authorize,
      persistUpdate: store.persistUpdate,
      loadPageUpdates: store.loadPageUpdates,
    });
    const client = makeClient(server.port);
    await client.opened;
    await waitForInitialSync([client]);
    expect(store.authorize).toHaveBeenCalledTimes(1);
    expect(store.loadPageUpdates).toHaveBeenCalledTimes(1);
    expect(store.persistUpdate).toHaveBeenCalled();
    expect(fake.domainSql).toEqual([]);
    await server.close();
    expect(fake.end).not.toHaveBeenCalled();
  });

  it('caller-injected unused pool double is never queried or ended', async () => {
    const end = vi.fn();
    const connect = vi.fn();
    const externalPool = { end, connect } as unknown as Pool;
    const server = await startTracked({
      port: 0,
      appPool: externalPool,
      authorize: async () => undefined,
      persistUpdate: async () => undefined,
      loadPageUpdates: async () => [],
    });
    await server.close();
    expect(connect).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
  });
});
