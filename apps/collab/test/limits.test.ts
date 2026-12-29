import { NotNoteError } from '@notnote/shared';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MSG_STATE_VECTOR,
  MSG_SYNC_UPDATE,
  createCollabServer,
  encodeFrame,
  rawDataToUint8Array,
} from '../src/index';
import type { CollabServerHandle, CollabServerOptions, JoinInfo } from '../src/index';
import { RESYNC_ANSWER_MS } from '../src/frame-handler';
import { MAX_PARKED_BYTES } from '../src/parked-data';
import { createRevalidationManager } from '../src/revalidation';
import { textOf } from './broken-updates';
import { collabUrl, connectTestClient } from './helpers';
import type { TestClient } from './helpers';

const WS_A = '11111111-1111-4111-8111-111111111111';
const PAGE_A = '22222222-2222-4222-8222-222222222222';
const MIB = 1024 * 1024;
const EMPTY_VECTOR = Uint8Array.from([MSG_STATE_VECTOR, 0]);

interface RawPeer {
  readonly socket: WebSocket;
  readonly frames: Uint8Array[];
  readonly closed: Promise<number>;
}

interface Gate {
  readonly opened: Promise<void>;
  open(): void;
}

// Large updates take long on a busy machine. Only a failing test waits this long.
vi.setConfig({ testTimeout: 60_000 });
const eventually = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 20_000 });

const servers: CollabServerHandle[] = [];
const sockets: WebSocket[] = [];
const testClients: TestClient[] = [];

function createGate(): Gate {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
}

/** Server with an in-memory store, a manual clock and manual access checks. */
async function startServer(overrides: Partial<CollabServerOptions> = {}) {
  const rows: Uint8Array[] = [];
  const ticks: (() => void)[] = [];
  const time = { now: 0 };
  const server = await createCollabServer({
    port: 0,
    authorize: async () => undefined,
    persistUpdate: async (_workspaceId, _pageId, update) => {
      rows.push(update);
    },
    loadPageUpdates: async () => [...rows],
    now: () => time.now,
    scheduleRevalidation: (fn) => {
      ticks.push(fn);
      return () => undefined;
    },
    ...overrides,
  });
  servers.push(server);
  const tickAt = (now: number): void => {
    time.now = now;
    for (const tick of ticks) tick();
  };
  return { server, port: server.port, rows, ticks, time, tickAt };
}

async function join(port: number, subject: string, pageId = PAGE_A): Promise<RawPeer> {
  const socket = new WebSocket(collabUrl(port, { port, workspaceId: WS_A, pageId, subject }));
  sockets.push(socket);
  const frames: Uint8Array[] = [];
  socket.on('message', (data) => frames.push(rawDataToUint8Array(data)));
  socket.on('error', () => undefined);
  const closed = new Promise<number>((resolve) => socket.on('close', resolve));
  await new Promise<void>((resolve) => socket.on('open', () => resolve()));
  return { socket, frames, closed };
}

function joinEditor(port: number, subject: string, doc = new Y.Doc()): TestClient {
  const client = connectTestClient({ port, workspaceId: WS_A, pageId: PAGE_A, subject, doc });
  testClients.push(client);
  return client;
}

/** Joins and waits until the first sync is answered. */
async function joinSynced(port: number, subject: string, pageId = PAGE_A): Promise<RawPeer> {
  const peer = await join(port, subject, pageId);
  peer.socket.send(EMPTY_VECTOR);
  await eventually(() => expect(peer.frames.length).toBeGreaterThanOrEqual(2));
  return peer;
}

/** Lets the time for a resync answer pass while access stays confirmed. */
async function passResyncTime({ tickAt }: { tickAt: (now: number) => void }): Promise<void> {
  for (const now of [2500, RESYNC_ANSWER_MS]) {
    tickAt(now);
    await wait(5);
  }
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Bytes the server leaves with the client, once it has stopped reading. */
async function unreadBytes(socket: WebSocket): Promise<number> {
  for (let previous = -1; previous !== socket.bufferedAmount;) {
    previous = socket.bufferedAmount;
    await wait(100);
  }
  return socket.bufferedAmount;
}

function updateOf(change: (doc: Y.Doc) => void, doc = new Y.Doc()): Uint8Array {
  const before = Y.encodeStateVector(doc);
  change(doc);
  return Y.encodeStateAsUpdate(doc, before);
}

const insert = (size: number, doc?: Y.Doc): Uint8Array =>
  updateOf((target) => target.getText('content').insert(0, 'x'.repeat(size)), doc);

/** An update whose predecessor is known only to its author. */
function orphanUpdate(size: number): Uint8Array {
  const doc = new Y.Doc();
  doc.getText('content').insert(0, 'a');
  return updateOf((target) => target.getText('content').insert(1, 'x'.repeat(size)), doc);
}

const sendUpdate = (peer: RawPeer, update: Uint8Array): void =>
  peer.socket.send(encodeFrame(MSG_SYNC_UPDATE, update));

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await Promise.all(testClients.splice(0).map((client) => client.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
  vi.restoreAllMocks();
});

describe('C2: access checks that hang or are slow', () => {
  it('closes a socket whose access check never answers', async () => {
    let hang = false;
    const { port, tickAt } = await startServer({
      authorize: async () => (hang ? new Promise(() => undefined) : undefined),
    });
    const peer = await joinSynced(port, 'alice');
    hang = true;
    tickAt(2000);
    tickAt(4000);
    expect(peer.socket.readyState).toBe(WebSocket.OPEN);
    tickAt(6000);
    expect(await peer.closed).toBe(4503);
  });

  it('does not finish sending a large page after access is revoked', async () => {
    let revoked = false;
    const { port, rows, tickAt } = await startServer({
      authorize: async () => (revoked ? 'none' : undefined),
    });
    for (let index = 0; index < 20; index += 1) rows.push(insert(MIB));
    const peer = await join(port, 'mallory');
    peer.socket.pause();
    // Client and server share the class: the first large message is the reply of the server.
    const send = vi.spyOn(WebSocket.prototype, 'send');
    const terminate = vi.spyOn(WebSocket.prototype, 'terminate');
    peer.socket.send(EMPTY_VECTOR);
    const isPage = (data: unknown): boolean => data instanceof Uint8Array && data.length > MIB;
    await eventually(() => expect(send.mock.calls.some(([data]) => isPage(data))).toBe(true));
    revoked = true;
    tickAt(2000);
    await eventually(() => expect(terminate).toHaveBeenCalledTimes(1));
    peer.socket.resume();
    expect(await peer.closed).toBe(1006);
    expect(peer.frames).toHaveLength(0);
  });

  it('counts a permission from the start of its check', async () => {
    let now = 0;
    const tick = { run: (): void => undefined };
    const gate = createGate();
    const onDenied = vi.fn();
    const manager = createRevalidationManager({
      authorize: () => gate.opened,
      intervalMs: 2000,
      now: () => now,
      scheduleRevalidation: (fn) => {
        tick.run = fn;
        return () => undefined;
      },
    });
    manager.start({ workspaceId: WS_A, pageId: PAGE_A, subject: 'alice' }, onDenied);
    now = 1000;
    tick.run();
    now = 3900;
    gate.open();
    await wait(5);
    now = 5001;
    tick.run();
    expect(onDenied).toHaveBeenCalledTimes(1);
  });

  it('uses a monotonic clock by default (C11)', () => {
    let monotonic = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
    vi.spyOn(Date, 'now').mockReturnValue(0);
    const tick = { run: (): void => undefined };
    const onDenied = vi.fn();
    const manager = createRevalidationManager({
      authorize: async () => undefined,
      intervalMs: 2000,
      scheduleRevalidation: (fn) => {
        tick.run = fn;
        return () => undefined;
      },
    });
    manager.start({ workspaceId: WS_A, pageId: PAGE_A, subject: 'alice' }, onDenied);
    monotonic = 4001;
    tick.run();
    expect(onDenied).toHaveBeenCalledTimes(1);
  });
});

describe('C3: queued frames after a disconnect', () => {
  async function queueAndDisconnect(authorize: (info: JoinInfo) => Promise<unknown>) {
    const gate = createGate();
    const persisted: Uint8Array[] = [];
    const context = await startServer({
      authorize,
      persistUpdate: async (_workspaceId, _pageId, update) => {
        persisted.push(update);
        if (persisted.length === 1) await gate.opened;
      },
      loadPageUpdates: async () => [],
    });
    const bob = await joinSynced(context.port, 'bob');
    const mallory = await joinSynced(context.port, 'mallory');
    for (let index = 0; index < 5; index += 1) sendUpdate(mallory, insert(1));
    await eventually(() => expect(persisted.length).toBe(1));
    mallory.socket.close(1000);
    await mallory.closed;
    return { ...context, bob, gate, persisted };
  }

  it('drops them once access is revoked', async () => {
    let revoked = false;
    const { bob, gate, persisted, tickAt } = await queueAndDisconnect(async (info) =>
      revoked && info.subject === 'mallory' ? 'none' : undefined,
    );
    const before = bob.frames.length;
    revoked = true;
    tickAt(2000);
    await wait(10);
    gate.open();
    await wait(50);
    expect(persisted.length).toBe(1);
    // The write that was already running when access ended is in the database, so peers get it.
    await eventually(() => expect(bob.frames.length - before).toBe(1));
  });

  it('drops them once access can no longer be confirmed', async () => {
    const { gate, persisted, time } = await queueAndDisconnect(async () => undefined);
    time.now = 4001;
    gate.open();
    await wait(50);
    expect(persisted.length).toBe(1);
  });

  it('saves them while access holds', async () => {
    const { gate, persisted, tickAt } = await queueAndDisconnect(async () => undefined);
    for (const now of [2000, 4000, 6000]) {
      tickAt(now);
      await wait(5);
    }
    gate.open();
    await eventually(() => expect(persisted.length).toBe(5));
  });
});

describe('edits of a tab that closes before its join is complete', () => {
  async function typeAndClose(options: { readonly slow: 'check' | 'load' }) {
    const gate = createGate();
    const access = { revoked: false };
    let calls = 0;
    const loadPageUpdates = vi.fn(async () => {
      if (options.slow === 'load') await gate.opened;
      return [insert(1)];
    });
    const context = await startServer({
      authorize: async () => {
        calls += 1;
        if (options.slow === 'check' && calls === 1) await gate.opened;
        return access.revoked ? 'none' : undefined;
      },
      loadPageUpdates,
    });
    const peer = await join(context.port, 'alice');
    for (let index = 0; index < 3; index += 1) sendUpdate(peer, insert(1));
    if (options.slow === 'load') await eventually(() => expect(loadPageUpdates).toHaveBeenCalled());
    peer.socket.close(1000);
    await peer.closed;
    await wait(20);
    return { ...context, gate, access };
  }

  it.each(['check', 'load'] as const)('saves them after a slow %s', async (slow) => {
    const { gate, rows, port } = await typeAndClose({ slow });
    expect(rows.length).toBe(0);
    gate.open();
    await eventually(() => expect(rows.length).toBe(3));
    // The place of the closed socket is free again and the page still works.
    const reader = await joinSynced(port, 'alice');
    expect(reader.socket.readyState).toBe(WebSocket.OPEN);
  });

  it.each(['check', 'load'] as const)(
    'drops them if access ends during a slow %s',
    async (slow) => {
      const { gate, rows, access, tickAt } = await typeAndClose({ slow });
      access.revoked = true;
      tickAt(2000);
      await wait(10);
      gate.open();
      await wait(50);
      expect(rows.length).toBe(0);
    },
  );

  it('drops them if access was not confirmed for too long', async () => {
    const { gate, rows, time } = await typeAndClose({ slow: 'load' });
    time.now = 4001;
    gate.open();
    await wait(50);
    expect(rows.length).toBe(0);
  });

  it('does not load the page for a tab that closed without typing', async () => {
    const gate = createGate();
    const loadPageUpdates = vi.fn(async () => []);
    const authorize = vi.fn(() => gate.opened);
    const { port } = await startServer({ authorize, loadPageUpdates });
    const peer = await join(port, 'alice');
    peer.socket.send(EMPTY_VECTOR);
    await eventually(() => expect(authorize).toHaveBeenCalled());
    peer.socket.close(1000);
    await peer.closed;
    await wait(20);
    gate.open();
    await wait(50);
    expect(loadPageUpdates).not.toHaveBeenCalled();
  });

  it('frees the places of the user once they are saved', async () => {
    const gate = createGate();
    const rows: Uint8Array[] = [];
    const { port } = await startServer({
      persistUpdate: async (_workspaceId, _pageId, update) => {
        rows.push(update);
      },
      loadPageUpdates: async () => {
        await gate.opened;
        return [];
      },
    });
    const peers = await Promise.all(Array.from({ length: 64 }, () => join(port, 'mallory')));
    for (const peer of peers) sendUpdate(peer, insert(1));
    await wait(50);
    for (const peer of peers) peer.socket.close(1000);
    await Promise.all(peers.map((peer) => peer.closed));
    expect(await (await join(port, 'mallory')).closed).toBe(4429);
    gate.open();
    await eventually(() => expect(rows.length).toBe(64));
    await joinSynced(port, 'mallory');
  });
});

describe('C4: memory', () => {
  // More than the buffers of the operating system can hold, so the rest stays with the client.
  const PASTE_COUNT = 24;
  // The same update each time: the bytes on the wire count here, not the work of Yjs.
  const paste = insert(MIB);

  it('stops reading a client that sends faster than its frames are saved', async () => {
    const gate = createGate();
    let saved = 0;
    const livenessTicks = new Set<() => void>();
    const { port } = await startServer({
      persistUpdate: async () => {
        await gate.opened;
        saved += 1;
      },
      scheduleLiveness: (fn) => {
        livenessTicks.add(fn);
        return () => livenessTicks.delete(fn);
      },
    });
    const peer = await joinSynced(port, 'alice');
    for (let index = 0; index < PASTE_COUNT; index += 1) sendUpdate(peer, paste);
    expect(await unreadBytes(peer.socket)).toBeGreaterThan(0);
    // The server does not read the pongs of a paused client and must not take it for dead.
    await eventually(() => expect(livenessTicks.size).toBe(0));
    for (let round = 0; round < 3; round += 1) for (const tick of livenessTicks) tick();
    gate.open();
    await eventually(() => expect(saved).toBe(PASTE_COUNT));
    expect(peer.socket.readyState).toBe(WebSocket.OPEN);
    expect(livenessTicks.size).toBe(1);
  });

  it('stops reading a client that is not authorized yet', async () => {
    const gate = createGate();
    const { port, rows } = await startServer({ authorize: () => gate.opened });
    const peer = await join(port, 'alice');
    for (let index = 0; index < PASTE_COUNT; index += 1) sendUpdate(peer, paste);
    expect(await unreadBytes(peer.socket)).toBeGreaterThan(0);
    gate.open();
    await eventually(() => expect(rows.length).toBe(PASTE_COUNT));
  });

  it('sends one full document at a time to a client that asks for many', async () => {
    const { port, rows } = await startServer();
    rows.push(insert(1.9 * MIB));
    const peer = await join(port, 'alice');
    peer.socket.pause();
    for (let index = 0; index < 60; index += 1) peer.socket.send(EMPTY_VECTOR);
    await wait(200);
    peer.socket.resume();
    await wait(300);
    const replies = () => peer.frames.filter((frame) => frame[0] === MSG_SYNC_UPDATE).length;
    await eventually(() => expect(replies()).toBeGreaterThanOrEqual(2));
    expect(replies()).toBeLessThan(20);
    expect(peer.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('terminates a client that does not read the edits of others', async () => {
    const { port, rows } = await startServer();
    const reader = await joinSynced(port, 'bob');
    const writer = await joinSynced(port, 'alice');
    reader.socket.pause();
    for (let index = 0; index < PASTE_COUNT; index += 1) sendUpdate(writer, paste);
    await eventually(() => expect(rows.length).toBe(PASTE_COUNT));
    reader.socket.resume();
    expect(await reader.closed).toBe(1006);
    expect(writer.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('keeps a slow client that is still loading a large page', async () => {
    const { port, rows } = await startServer();
    for (let index = 0; index < 20; index += 1) rows.push(insert(MIB));
    const slow = await join(port, 'bob');
    slow.socket.pause();
    slow.socket.send(EMPTY_VECTOR);
    const writer = await joinSynced(port, 'alice');
    for (let index = 0; index < 5; index += 1) sendUpdate(writer, insert(10));
    await eventually(() => expect(rows.length).toBe(25));
    slow.socket.resume();
    await eventually(() => expect(slow.frames).toHaveLength(7));
    expect(slow.socket.readyState).toBe(WebSocket.OPEN);
  });
});

describe('C5: large pages and parked data', () => {
  it('sends a page that is larger than the limit for incoming frames', async () => {
    const { port, rows } = await startServer();
    rows.push(insert(1.5 * MIB), insert(1.5 * MIB));
    const peer = await joinSynced(port, 'alice');
    const doc = new Y.Doc();
    Y.applyUpdate(doc, (peer.frames[0] ?? new Uint8Array()).subarray(1));
    expect(textOf(doc)).toHaveLength(3 * MIB);
    expect(peer.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('does not store large updates that can never be shown', async () => {
    const started = await startServer();
    const mallory = await joinSynced(started.port, 'mallory');
    sendUpdate(mallory, orphanUpdate(MIB));
    await eventually(() => expect(mallory.frames).toHaveLength(3));
    await passResyncTime(started);
    sendUpdate(mallory, orphanUpdate(MIB));
    expect(await mallory.closed).toBe(4511);
    expect(started.rows.length).toBe(0);
  });

  it('measures parked data in the size that is stored, not compressed', async () => {
    const { port, rows } = await startServer();
    const mallory = await joinSynced(port, 'mallory');
    const count = 200_000;
    // Garbage-collected items of length 1 from clock 1 on; Yjs parks 400 kB of them in a few bytes.
    const update = new Uint8Array(2 * count + 7);
    update.set([1, 0x80 | (count & 0x7f), 0x80 | ((count >> 7) & 0x7f), count >> 14, 5, 1]);
    for (let index = 0; index < count; index += 1) update[6 + 2 * index + 1] = 1;
    expect(Y.decodeUpdate(update).structs).toHaveLength(count);
    sendUpdate(mallory, update);
    await eventually(() => expect(mallory.frames).toHaveLength(3));
    expect(rows.length).toBe(0);
  });

  it('limits the sum of small parked updates', async () => {
    const started = await startServer();
    const mallory = await joinSynced(started.port, 'mallory');
    for (let index = 0; index < 10; index += 1) sendUpdate(mallory, orphanUpdate(100 * 1024));
    await eventually(() => expect(mallory.frames).toHaveLength(3));
    await passResyncTime(started);
    sendUpdate(mallory, orphanUpdate(100 * 1024));
    expect(await mallory.closed).toBe(4511);
    expect(started.rows.length).toBe(2);
  });

  it.each([
    ['one room', 1, 200],
    ['many rooms', 12, 20],
  ])('lets other work run between refused updates of %s', async (_name, rooms, frames) => {
    let calls = 0;
    let longestRun = 0;
    const { port, rows } = await startServer({
      now: () => {
        calls += 1;
        longestRun = Math.max(longestRun, calls);
        return 0;
      },
    });
    const peers: RawPeer[] = [];
    for (let index = 0; index < rooms; index += 1) {
      const pageId = PAGE_A.slice(0, -2) + String(index + 10);
      peers.push(await joinSynced(port, 'mallory', pageId));
    }
    for (const peer of peers) sendUpdate(peer, orphanUpdate(MAX_PARKED_BYTES - 1024));
    await eventually(() => expect(rows.length).toBe(rooms));
    await wait(20);
    let running = true;
    const watch = (): void => {
      calls = 0;
      if (running) setImmediate(watch);
    };
    longestRun = 0;
    watch();
    try {
      const answered = peers.map((peer) => peer.frames.length + 3);
      for (const peer of peers) {
        for (let index = 0; index < frames; index += 1) sendUpdate(peer, orphanUpdate(2048));
        peer.socket.send(EMPTY_VECTOR);
      }
      await eventually(() => expect(peers.map((peer) => peer.frames.length)).toEqual(answered));
    } finally {
      running = false;
    }
    // The clock is read a few times per frame.
    expect(longestRun).toBeLessThan(20);
  });

  it.each([
    ['large pastes', [], 300 * 1024],
    ['typing on a page with much parked data', [orphanUpdate(300 * 1024)], 1],
  ])('saves %s that arrive during the room load', async (_name, stored, size) => {
    const gate = createGate();
    const rows = [...stored];
    const { port } = await startServer({
      persistUpdate: async (_workspaceId, _pageId, update) => {
        rows.push(update);
      },
      loadPageUpdates: async () => {
        await gate.opened;
        return [...rows];
      },
    });
    const doc = new Y.Doc();
    const editor = joinEditor(port, 'alice', doc);
    // Typed before the connection is open, so it is not sent as an edit of its own.
    doc.getText('content').insert(0, 'a');
    await editor.opened;
    for (let index = 0; index < 3; index += 1) doc.getText('content').insert(1, 'x'.repeat(size));
    await wait(50);
    gate.open();
    await eventually(() => {
      const saved = new Y.Doc();
      for (const row of rows) Y.applyUpdate(saved, row);
      expect(textOf(saved)).toHaveLength(3 * size + 1);
    });
    expect(editor.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('keeps an honest client whose large paste arrives before its predecessor', async () => {
    const { port, rows } = await startServer();
    const doc = new Y.Doc();
    const editor = joinEditor(port, 'alice', doc);
    await eventually(() => expect(editor.receivedFrames).toHaveLength(2));
    // The room does not know this edit, as after a save through the API.
    Y.applyUpdate(
      doc,
      updateOf((other) => other.getText('content').insert(0, 'a')),
      editor.remoteOrigin,
    );
    doc.getText('content').insert(1, 'x'.repeat(MIB));
    await eventually(() => {
      const stored = new Y.Doc();
      for (const row of rows) Y.applyUpdate(stored, row);
      expect(textOf(stored)).toHaveLength(MIB + 1);
    });
    expect(editor.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('accepts small updates that arrive out of order', async () => {
    const { port, rows } = await startServer();
    const updates: Uint8Array[] = [];
    const doc = new Y.Doc();
    doc.on('update', (update: Uint8Array) => updates.push(update));
    for (let index = 0; index < 20; index += 1) doc.getText('content').insert(index, 'k');
    const peer = await joinSynced(port, 'alice');
    for (const update of updates.reverse()) sendUpdate(peer, update);
    await eventually(() => expect(rows.length).toBe(20));
    const reader = await joinSynced(port, 'bob');
    const seen = new Y.Doc();
    Y.applyUpdate(seen, (reader.frames[0] ?? new Uint8Array()).subarray(1));
    expect(textOf(seen)).toBe('k'.repeat(20));
  });

  it('keeps honest editors of a page that already has too much parked data', async () => {
    const { port, rows } = await startServer();
    rows.push(insert(5), orphanUpdate(600 * 1024), orphanUpdate(600 * 1024));
    // Like the web client, which loads the stored updates before it connects.
    const loaded = new Y.Doc();
    for (const row of rows) Y.applyUpdate(loaded, row);
    const editor = joinEditor(port, 'alice', loaded);
    await eventually(() => expect(editor.receivedFrames).toHaveLength(2));
    const before = editor.sentType2Count;
    editor.doc.getText('content').insert(0, 'typed');
    // A full state from an older client repeats the parked data.
    editor.socket.send(encodeFrame(MSG_SYNC_UPDATE, Y.encodeStateAsUpdate(editor.doc)));
    await eventually(() => expect(rows.length).toBeGreaterThanOrEqual(3 + before + 2));
    expect(editor.socket.readyState).toBe(WebSocket.OPEN);
  });
});

describe('C6: many sockets of one user', () => {
  it('refuses sockets above the limit and frees the place of a closed one', async () => {
    const { port } = await startServer();
    const peers = await Promise.all(Array.from({ length: 64 }, () => join(port, 'mallory')));
    expect(await (await join(port, 'mallory')).closed).toBe(4429);
    await joinSynced(port, 'alice');
    peers[0]?.socket.close(1000);
    await peers[0]?.closed;
    await joinSynced(port, 'mallory');
  });

  it('shares one access check among the sockets of a user on a page', async () => {
    const calls: string[] = [];
    let revoked = false;
    const { port, ticks, tickAt } = await startServer({
      authorize: async (info: JoinInfo) => {
        calls.push(info.subject);
        return revoked && info.subject === 'alice' ? 'none' : undefined;
      },
    });
    const alice = await Promise.all(Array.from({ length: 8 }, () => joinSynced(port, 'alice')));
    const bob = await joinSynced(port, 'bob');
    // Timers of their own would spread the checks of these sockets over the interval.
    expect(ticks).toHaveLength(2);
    calls.length = 0;
    tickAt(2000);
    await wait(10);
    expect(calls.sort()).toEqual(['alice', 'bob']);
    revoked = true;
    tickAt(4000);
    expect(await Promise.all(alice.map((peer) => peer.closed))).toEqual(Array(8).fill(4403));
    expect(bob.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('runs one check for sockets that join at the same time', async () => {
    const gate = createGate();
    const authorize = vi.fn(() => gate.opened);
    const { port } = await startServer({ authorize });
    const peers = await Promise.all(Array.from({ length: 20 }, () => join(port, 'alice')));
    expect(authorize).toHaveBeenCalledTimes(1);
    gate.open();
    peers[19]?.socket.send(EMPTY_VECTOR);
    await eventually(() => expect(peers[19]?.frames).toHaveLength(2));
  });

  it('tells a denial from a check that failed', async () => {
    const { port } = await startServer({
      authorize: async (info: JoinInfo) => {
        if (info.subject === 'mallory') throw new NotNoteError('forbidden', 'no access');
        throw new Error('timeout exceeded when trying to connect');
      },
    });
    expect(await (await join(port, 'mallory')).closed).toBe(4403);
    expect(await (await join(port, 'alice')).closed).toBe(4503);
  });
});

describe('C7: access during a slow room load', () => {
  async function joinDuringLoad(authorize: () => Promise<unknown>) {
    const gate = createGate();
    const loadPageUpdates = vi.fn(async () => {
      await gate.opened;
      return [insert(6)];
    });
    const context = await startServer({ authorize, loadPageUpdates });
    const peer = await join(context.port, 'mallory');
    peer.socket.send(EMPTY_VECTOR);
    await eventually(() => expect(loadPageUpdates).toHaveBeenCalled());
    return { ...context, gate, peer };
  }

  it('sends nothing when the permission is too old after the load', async () => {
    const { gate, peer, time } = await joinDuringLoad(async () => undefined);
    time.now = 12_000;
    gate.open();
    expect(await peer.closed).toBe(4503);
    expect(peer.frames).toHaveLength(0);
  });

  it('sends nothing when the check at the join took too long', async () => {
    const gate = createGate();
    const { port, time } = await startServer({
      authorize: () => gate.opened,
      loadPageUpdates: async () => [insert(6)],
    });
    const peer = await join(port, 'mallory');
    peer.socket.send(EMPTY_VECTOR);
    await wait(20);
    time.now = 5000;
    gate.open();
    expect(await peer.closed).toBe(4503);
    expect(peer.frames).toHaveLength(0);
  });

  it('closes a socket whose access is revoked during the load', async () => {
    let revoked = false;
    const { gate, peer, tickAt } = await joinDuringLoad(async () => (revoked ? 'none' : undefined));
    revoked = true;
    tickAt(2000);
    expect(await peer.closed).toBe(4403);
    gate.open();
    await wait(10);
    expect(peer.frames).toHaveLength(0);
  });

  it('serves a slow page while access is confirmed', async () => {
    const { gate, peer, tickAt } = await joinDuringLoad(async () => undefined);
    for (const now of [2000, 4000, 6000, 8000]) {
      tickAt(now);
      await wait(5);
    }
    gate.open();
    await eventually(() => expect(peer.frames).toHaveLength(2));
  });
});

describe('C8: shutdown with unsaved edits', () => {
  it('tells only the clients whose edits were not saved', async () => {
    const { server, port } = await startServer({
      persistUpdate: () => new Promise(() => undefined),
    });
    const writer = await joinSynced(port, 'alice');
    const idle = await joinSynced(port, 'bob');
    sendUpdate(writer, insert(1));
    sendUpdate(writer, insert(1));
    await wait(20);
    const startedAt = performance.now();
    const closing = server.close();
    expect(await idle.closed).toBe(1001);
    expect(performance.now() - startedAt).toBeLessThan(1000);
    expect(await writer.closed).toBe(4511);
    await closing;
  });

  it('reports edits that arrived before the join was complete', async () => {
    const gate = createGate();
    const { server, port } = await startServer({ authorize: () => gate.opened });
    const writer = await join(port, 'alice');
    sendUpdate(writer, insert(1));
    await wait(20);
    await server.close();
    expect(await writer.closed).toBe(4511);
  });

  it('reports edits that arrive while the queue is drained', async () => {
    const gate = createGate();
    const saved: Uint8Array[] = [];
    const { server, port } = await startServer({
      persistUpdate: async (_workspaceId, _pageId, update) => {
        await gate.opened;
        saved.push(update);
      },
    });
    const writer = await joinSynced(port, 'alice');
    sendUpdate(writer, insert(1));
    await wait(20);
    const closing = server.close();
    sendUpdate(writer, insert(1));
    await wait(20);
    gate.open();
    await closing;
    expect(await writer.closed).toBe(4511);
    expect(saved.length).toBe(1);
  });

  it('reports a refused update that was not sent again', async () => {
    const { server, port, rows } = await startServer();
    const writer = await joinSynced(port, 'alice');
    sendUpdate(writer, orphanUpdate(MIB));
    await eventually(() => expect(writer.frames).toHaveLength(3));
    // A keystroke that also waits for its predecessor does not mean that the paste is saved.
    sendUpdate(writer, orphanUpdate(1));
    await eventually(() => expect(rows.length).toBe(1));
    await wait(10);
    await server.close();
    expect(await writer.closed).toBe(4511);
  });

  it('reports edits that a paused socket has not delivered', async () => {
    const { server, port } = await startServer({
      persistUpdate: () => new Promise(() => undefined),
    });
    const writer = await joinSynced(port, 'alice');
    // Everyone joins first: nothing is answered once a save hangs.
    const others: RawPeer[] = [];
    for (const subject of ['bob', 'carol', 'dave']) others.push(await joinSynced(port, subject));
    for (const other of [...others, ...others]) sendUpdate(other, insert(1.9 * MIB));
    await wait(300);
    sendUpdate(writer, insert(1));
    await wait(20);
    await server.close();
    expect(await writer.closed).toBe(4511);
  });
});
