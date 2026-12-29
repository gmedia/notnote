import { describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  CollabSession,
  MSG_STATE_VECTOR,
  MSG_SYNC_UPDATE,
  REMOTE_ORIGIN,
  buildCollabUrl,
  decodeFrame,
  encodeFrame,
} from '../src/collab-client.js';
import type {
  CollabStatus,
  WebSocketEventListener,
  WebSocketLike,
  WebSocketMessageListener,
} from '../src/collab-client.js';

type AnyListener = (event: never) => void;

class FakeSocket implements WebSocketLike {
  binaryType = 'blob';
  readyState = 0;
  peer: FakeSocket | null = null;
  readonly sentFrames: Uint8Array[] = [];
  private readonly listeners = new Map<string, Set<AnyListener>>();

  connect(): void {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    this.dispatch('open', new Event('open'));
  }

  send(data: Uint8Array): void {
    if (this.readyState !== 1) throw new Error('Fake socket is not open');
    const copy = new Uint8Array(data);
    this.sentFrames.push(copy);
    const peer = this.peer;
    if (peer === null) return;
    queueMicrotask(() => {
      if (peer.readyState === 1) {
        const incoming = new Uint8Array(copy);
        peer.deliver({ data: incoming.buffer });
      }
    });
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatch('close', new Event('close'));
    const peer = this.peer;
    if (peer !== null && peer.readyState !== 3) {
      peer.readyState = 3;
      peer.dispatch('close', new Event('close'));
    }
  }

  deliver(event: { readonly data: unknown }): void {
    this.dispatch('message', event);
  }

  addEventListener(type: 'open' | 'close' | 'error', listener: WebSocketEventListener): void;
  addEventListener(type: 'message', listener: WebSocketMessageListener): void;
  addEventListener(
    type: string,
    listener: WebSocketEventListener | WebSocketMessageListener,
  ): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set<AnyListener>();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: 'open' | 'close' | 'error', listener: WebSocketEventListener): void;
  removeEventListener(type: 'message', listener: WebSocketMessageListener): void;
  removeEventListener(
    type: string,
    listener: WebSocketEventListener | WebSocketMessageListener,
  ): void {
    this.listeners.get(type)?.delete(listener);
  }

  get listenerCount(): number {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }

  private dispatch(type: string, event: Event | { readonly data: unknown }): void {
    const set = this.listeners.get(type);
    if (set === undefined) return;
    for (const listener of [...set]) {
      listener(event as never);
    }
  }
}

function linkSockets(a: FakeSocket, b: FakeSocket): void {
  a.peer = b;
  b.peer = a;
}

function tick(ms = 10): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeSession(doc: Y.Doc, socket: FakeSocket, statuses?: CollabStatus[]): CollabSession {
  return new CollabSession({
    url: 'ws://example.test/collab',
    doc,
    createSocket: () => socket,
    ...(statuses === undefined ? {} : { onStatus: (s) => statuses.push(s) }),
  });
}

describe('collab frame codec', () => {
  test('round-trips frames from Uint8Array and ArrayBuffer', () => {
    const payload = Uint8Array.from([10, 20, 30, 40]);
    const vectorFrame = encodeFrame(MSG_STATE_VECTOR, payload);
    expect(vectorFrame[0]).toBe(MSG_STATE_VECTOR);
    const decoded = decodeFrame(vectorFrame);
    expect(decoded.type).toBe(MSG_STATE_VECTOR);
    expect(Array.from(decoded.payload)).toEqual([10, 20, 30, 40]);

    const fromBuffer = decodeFrame(Uint8Array.from(encodeFrame(MSG_SYNC_UPDATE, payload)).buffer);
    expect(fromBuffer.type).toBe(MSG_SYNC_UPDATE);
    expect(Array.from(fromBuffer.payload)).toEqual([10, 20, 30, 40]);
    expect(decodeFrame(encodeFrame(MSG_SYNC_UPDATE, new Uint8Array(0))).payload.byteLength).toBe(0);
  });

  test('rejects empty frames, unknown type bytes, and oversized frames to send', () => {
    expect(() => decodeFrame(new Uint8Array(0))).toThrow(Error);
    expect(() => decodeFrame(Uint8Array.from([9, 1, 2]))).toThrow(Error);
    expect(() => encodeFrame(9, Uint8Array.from([1]))).toThrow(Error);
    expect(() => encodeFrame(7, Uint8Array.from([1]))).toThrow(Error);
    expect(() => encodeFrame(MSG_SYNC_UPDATE, new Uint8Array(2 * 1024 * 1024))).toThrow(Error);
  });

  test('accepts received frames above the limit for sent frames', () => {
    const large = new Uint8Array(2 * 1024 * 1024 + 1);
    large[0] = MSG_SYNC_UPDATE;
    expect(decodeFrame(large).payload.byteLength).toBe(2 * 1024 * 1024);
  });
});

describe('CollabSession', () => {
  test('converges two docs, does not echo remote or idle updates, and stops after close', async () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const socketA = new FakeSocket();
    const socketB = new FakeSocket();
    linkSockets(socketA, socketB);
    const statusesA: CollabStatus[] = [];
    const statusesB: CollabStatus[] = [];
    const sessionA = makeSession(docA, socketA, statusesA);
    const sessionB = makeSession(docB, socketB, statusesB);
    const onSpy = vi.spyOn(docA, 'on');
    const offSpy = vi.spyOn(docA, 'off');

    try {
      sessionA.start();
      sessionB.start();
      expect(socketA.binaryType).toBe('arraybuffer');
      expect(socketB.binaryType).toBe('arraybuffer');
      socketA.connect();
      socketB.connect();
      await tick(20);
      expect(statusesA).toContain('open');
      expect(statusesB).toContain('open');

      docA.getText('content').insert(0, 'from-A ');
      await tick(10);
      expect(docB.getText('content').toString()).toContain('from-A');

      docB.getText('content').insert(0, 'from-B ');
      await tick(10);
      for (const doc of [docA, docB]) {
        expect(doc.getText('content').toString()).toContain('from-A');
        expect(doc.getText('content').toString()).toContain('from-B');
      }

      Y.applyUpdate(docA, Y.encodeStateAsUpdate(new Y.Doc()), REMOTE_ORIGIN);
      await tick(30);
      const sentABefore = socketA.sentFrames.length;
      const sentBBefore = socketB.sentFrames.length;
      await tick(50);
      expect(socketA.sentFrames.length).toBe(sentABefore);
      expect(socketB.sentFrames.length).toBe(sentBBefore);

      sessionA.close();
      expect(() => sessionA.close()).not.toThrow();
      const updateSubscriptions = onSpy.mock.calls.filter(([event]) => event === 'update');
      expect(updateSubscriptions).toHaveLength(1);
      const registeredListener = updateSubscriptions[0]?.[1];
      expect(registeredListener).toBeTypeOf('function');
      const docOffUpdateCalls = offSpy.mock.calls.filter(([event]) => event === 'update');
      expect(docOffUpdateCalls).toHaveLength(1);
      expect(offSpy).toHaveBeenCalledWith('update', registeredListener);
      docA.getText('content').insert(0, 'after-close');
      await tick(20);
      expect(docB.getText('content').toString()).not.toContain('after-close');
      expect(docA.getText('content').toString()).toContain('after-close');
      expect(docA.isDestroyed).toBe(false);
      expect(socketA.listenerCount).toBe(0);
    } finally {
      sessionA.close();
      sessionB.close();
      onSpy.mockRestore();
      offSpy.mockRestore();
      docA.destroy();
      docB.destroy();
    }
  });

  test('emits zero frames synchronously when applying a remote update frame', async () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const socketA = new FakeSocket();
    const socketB = new FakeSocket();
    linkSockets(socketA, socketB);
    const sessionA = makeSession(docA, socketA);
    const sessionB = makeSession(docB, socketB);
    const remoteDoc = new Y.Doc();
    try {
      sessionA.start();
      sessionB.start();
      socketA.connect();
      socketB.connect();
      await tick(20);

      remoteDoc.getText('content').insert(0, 'single-remote-update');
      const inbound = encodeFrame(MSG_SYNC_UPDATE, Y.encodeStateAsUpdate(remoteDoc));
      const sentBefore = socketA.sentFrames.length;
      socketA.deliver({ data: Uint8Array.from(inbound).buffer });
      expect(socketA.sentFrames.length).toBe(sentBefore);
      await tick(20);
      expect(socketA.sentFrames.length).toBe(sentBefore);
      expect(docA.getText('content').toString()).toContain('single-remote-update');
    } finally {
      sessionA.close();
      sessionB.close();
      remoteDoc.destroy();
      docA.destroy();
      docB.destroy();
    }
  });

  test('does not send local updates while socket is not open', async () => {
    const doc = new Y.Doc();
    const socket = new FakeSocket();
    const session = makeSession(doc, socket);
    try {
      session.start();
      doc.getText('content').insert(0, 'early');
      expect(socket.sentFrames.length).toBe(0);
      socket.connect();
      await tick(10);
      doc.getText('content').insert(0, 'live');
      await tick(10);
      const updates = socket.sentFrames.filter((frame) => frame[0] === MSG_SYNC_UPDATE);
      expect(updates.length).toBeGreaterThan(0);
      session.close();
      expect(socket.readyState).toBe(3);
      expect(doc.isDestroyed).toBe(false);
    } finally {
      session.close();
      doc.destroy();
    }
  });

  test('handles state vector requests and applies updates from typed array and Blob data', async () => {
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'reply-body');
    const socket = new FakeSocket();
    const statuses: CollabStatus[] = [];
    const session = makeSession(doc, socket, statuses);
    const remoteDoc = new Y.Doc();
    try {
      session.start();
      socket.connect();
      await tick(10);
      const repliesBefore = socket.sentFrames.length;
      const vectorOnly = new Uint8Array(encodeFrame(MSG_STATE_VECTOR, Y.encodeStateVector(doc)));
      socket.deliver({ data: vectorOnly });
      await tick(10);
      expect(socket.sentFrames.length).toBeGreaterThan(repliesBefore);
      expect(statuses.at(-1)).toBe('open');

      remoteDoc.getText('content').insert(0, 'from-blob');
      const blobUpdate = encodeFrame(MSG_SYNC_UPDATE, Y.encodeStateAsUpdate(remoteDoc));
      socket.deliver({ data: new Blob([Uint8Array.from(blobUpdate)]) });
      await tick(10);
      expect(doc.getText('content').toString()).toContain('from-blob');
    } finally {
      session.close();
      remoteDoc.destroy();
      doc.destroy();
    }
  });

  test('reports error and closes cleanly on invalid frame type, bad vector, and bad update', async () => {
    const badBytes = Uint8Array.from([255, 255, 255, 255]);
    const cases: readonly Uint8Array[] = [
      Uint8Array.from([9, 1, 2]),
      encodeFrame(MSG_STATE_VECTOR, badBytes),
      encodeFrame(MSG_SYNC_UPDATE, badBytes),
    ];
    for (const bytes of cases) {
      const doc = new Y.Doc();
      const socket = new FakeSocket();
      const statuses: CollabStatus[] = [];
      const session = makeSession(doc, socket, statuses);
      try {
        session.start();
        socket.connect();
        await tick(5);
        expect(() => socket.deliver({ data: bytes })).not.toThrow();
        await tick(5);
        expect(statuses.at(-1)).toBe('error');
        expect(socket.readyState).toBe(3);
        expect(doc.isDestroyed).toBe(false);
        expect(() => session.close()).not.toThrow();
        expect(statuses.at(-1)).toBe('error');
      } finally {
        session.close();
        doc.destroy();
      }
    }
  });

  test('flush resolves after server vector reply and resolves cleanly on close', async () => {
    const doc = new Y.Doc();
    const serverDoc = new Y.Doc();
    const socket = new FakeSocket();
    const serverSocket = new FakeSocket();
    linkSockets(socket, serverSocket);
    const session = makeSession(doc, socket);
    const doc2 = new Y.Doc();
    const silentSocket = new FakeSocket();
    const session2 = makeSession(doc2, silentSocket);
    try {
      await session.flush();
      session.start();
      await session.flush();
      socket.connect();
      serverSocket.connect();
      await tick(10);

      serverSocket.addEventListener('message', (event) => {
        if (!(event.data instanceof ArrayBuffer)) return;
        const frame = decodeFrame(event.data);
        if (frame.type !== MSG_STATE_VECTOR) return;
        serverSocket.send(
          encodeFrame(MSG_SYNC_UPDATE, Y.encodeStateAsUpdate(serverDoc, frame.payload)),
        );
        serverSocket.send(encodeFrame(MSG_STATE_VECTOR, Y.encodeStateVector(serverDoc)));
      });

      const start = Date.now();
      await session.flush();
      expect(Date.now() - start).toBeLessThan(2_000);

      session2.start();
      silentSocket.connect();
      await tick(5);
      let flushedBeforeReply = false;
      const flushWait = session2.flush().then(() => {
        flushedBeforeReply = true;
      });
      await tick(30);
      expect(flushedBeforeReply).toBe(false);
      silentSocket.deliver({
        data: Uint8Array.from(encodeFrame(MSG_STATE_VECTOR, Y.encodeStateVector(doc2))).buffer,
      });
      await tick(150);
      expect(flushedBeforeReply).toBe(true);
      await flushWait;

      const pending = session2.flush();
      session2.close();
      await pending;
      expect(silentSocket.readyState).toBe(3);
    } finally {
      session.close();
      session2.close();
      doc.destroy();
      serverDoc.destroy();
      doc2.destroy();
    }
  });
});

describe('buildCollabUrl', () => {
  test('encodes query params and preserves the /collab path', () => {
    const url = buildCollabUrl('  ws://127.0.0.1:43177/collab  ', {
      workspaceId: 'ws-1',
      pageId: 'pg-1',
      subject: 'bob x@y',
    });
    expect(url).toBe(
      'ws://127.0.0.1:43177/collab?workspaceId=ws-1&pageId=pg-1&subject=bob%20x%40y',
    );
    expect(url).toContain('subject=bob%20x%40y');
  });

  test('throws on empty workspaceId or empty base URL', () => {
    expect(() =>
      buildCollabUrl('ws://127.0.0.1:43177/collab', {
        workspaceId: '',
        pageId: 'pg-1',
        subject: 'alice',
      }),
    ).toThrow(Error);
    expect(() =>
      buildCollabUrl('   ', { workspaceId: 'ws-1', pageId: 'pg-1', subject: 'alice' }),
    ).toThrow(Error);
  });
});
