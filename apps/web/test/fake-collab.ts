import * as Y from 'yjs';
import {
  CollabSession,
  MSG_STATE_VECTOR,
  MSG_SYNC_UPDATE,
  decodeFrame,
} from '../src/collab-client.js';
import type { CollabStatus, WebSocketLike } from '../src/collab-client.js';
import type { Schedule } from '../src/schedule.js';

/** Time that moves only when a test says so. */
export class FakeClock {
  now = 0;
  readonly delays: number[] = [];
  private readonly waiting = new Set<{ readonly at: number; readonly run: () => void }>();

  readonly schedule: Schedule = (run, delayMs) => {
    const entry = { at: this.now + delayMs, run };
    this.waiting.add(entry);
    this.delays.push(delayMs);
    return () => void this.waiting.delete(entry);
  };

  get waitingCount(): number {
    return this.waiting.size;
  }

  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const next = [...this.waiting].sort((a, b) => a.at - b.at)[0];
      if (next === undefined || next.at > end) break;
      this.waiting.delete(next);
      this.now = next.at;
      next.run();
    }
    this.now = end;
  }
}

type Listener = (event: never) => void;

export class FakeSocket implements WebSocketLike {
  binaryType = 'blob';
  readyState = 0;
  readonly sent: Uint8Array[] = [];
  onSent: ((frame: Uint8Array) => void) | undefined;
  private readonly listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: Listener): void {
    const known = this.listeners.get(type) ?? new Set();
    this.listeners.set(type, known.add(listener));
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: Uint8Array): void {
    if (this.readyState !== 1) throw new Error('Fake socket is not open');
    this.sent.push(data.slice());
    this.onSent?.(data.slice());
  }

  close(): void {
    this.readyState = 3;
  }

  accept(): void {
    this.readyState = 1;
    this.dispatch('open', new Event('open'));
  }

  closeFromServer(code?: number): void {
    this.readyState = 3;
    this.dispatch('close', Object.assign(new Event('close'), code === undefined ? {} : { code }));
  }

  fail(): void {
    this.readyState = 3;
    this.dispatch('error', new Event('error'));
  }

  receive(frame: Uint8Array): void {
    this.dispatch('message', { data: frame });
  }

  sentOfType(type: number): number {
    return this.sent.filter((frame) => frame[0] === type).length;
  }

  private dispatch(type: string, event: Event | { readonly data: unknown }): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event as never);
  }
}

/** Without the size limit of `encodeFrame`, like the frames of the real server. */
export function serverFrame(type: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(payload.byteLength + 1);
  frame[0] = type;
  frame.set(payload, 1);
  return frame;
}

export function textOf(doc: Y.Doc): string {
  return doc.getText('content').toString();
}

/** One editor document, the sockets its session opened, and a server document that answers. */
export class CollabWorld {
  readonly clock = new FakeClock();
  readonly doc = new Y.Doc();
  readonly serverDoc = new Y.Doc();
  readonly sockets: FakeSocket[] = [];
  readonly statuses: CollabStatus[] = [];
  denials = 0;
  /** With a limit, frames of the client reach the server one after another at this speed. */
  uplinkBytesPerMs = Infinity;
  random = 1;
  readonly session = new CollabSession({
    url: 'ws://example.test/collab',
    doc: this.doc,
    createSocket: () => {
      const socket = new FakeSocket();
      this.sockets.push(socket);
      return socket;
    },
    onStatus: (status) => this.statuses.push(status),
    onAccessDenied: () => {
      this.denials += 1;
    },
    schedule: this.clock.schedule,
    random: () => this.random,
  });

  get socket(): FakeSocket {
    const socket = this.sockets.at(-1);
    if (socket === undefined) throw new Error('No socket was opened');
    return socket;
  }

  get status(): CollabStatus | undefined {
    return this.statuses.at(-1);
  }

  type(text: string): void {
    this.doc.getText('content').insert(this.doc.getText('content').length, text);
  }

  /** Opens the newest socket and answers every frame until `muteServer()`. */
  acceptSession(): void {
    const socket = this.socket;
    const answer = (bytes: Uint8Array): void => {
      const { type, payload } = decodeFrame(bytes);
      if (type === MSG_SYNC_UPDATE) {
        Y.applyUpdate(this.serverDoc, payload);
        return;
      }
      const missing = Y.encodeStateAsUpdate(this.serverDoc, payload);
      socket.receive(serverFrame(MSG_SYNC_UPDATE, missing));
      socket.receive(serverFrame(MSG_STATE_VECTOR, Y.encodeStateVector(this.serverDoc)));
    };
    let lineFreeAt = 0;
    const onSent = (bytes: Uint8Array): void => {
      if (this.uplinkBytesPerMs === Infinity) {
        answer(bytes);
        return;
      }
      const startsAt = Math.max(lineFreeAt, this.clock.now);
      lineFreeAt = startsAt + bytes.byteLength / this.uplinkBytesPerMs;
      this.clock.schedule(() => {
        // What is still on its way when the line dies never arrives.
        if (socket.onSent === onSent && socket.readyState === 1) answer(bytes);
      }, lineFreeAt - this.clock.now);
    };
    socket.onSent = onSent;
    socket.accept();
  }

  muteServer(): void {
    this.socket.onSent = undefined;
  }

  /** Milliseconds until the next socket is opened. */
  timeToReconnect(limitMs: number): number {
    const opened = this.sockets.length;
    const start = this.clock.now;
    while (this.sockets.length === opened) {
      if (this.clock.now - start >= limitMs) throw new Error('No new connection');
      this.clock.advance(100);
    }
    return this.clock.now - start;
  }

  destroy(): void {
    this.session.close();
    this.doc.destroy();
    this.serverDoc.destroy();
  }
}
