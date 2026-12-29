import * as Y from 'yjs';
import { encodeVisibleState, tryApplyUpdate } from './safe-update.js';

export const MSG_STATE_VECTOR = 1;
export const MSG_SYNC_UPDATE = 2;
export const REMOTE_ORIGIN: symbol = Symbol('notnote-collab-remote-origin');

const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const WS_OPEN = 1;
const WS_CLOSED = 3;

export interface WebSocketMessageEventLike {
  readonly data: unknown;
}

export type WebSocketEventListener = (event: Event) => void;
export type WebSocketMessageListener = (event: WebSocketMessageEventLike) => void;

export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'close' | 'error', listener: WebSocketEventListener): void;
  addEventListener(type: 'message', listener: WebSocketMessageListener): void;
  removeEventListener(type: 'open' | 'close' | 'error', listener: WebSocketEventListener): void;
  removeEventListener(type: 'message', listener: WebSocketMessageListener): void;
}

export type CollabStatus = 'connecting' | 'open' | 'closed' | 'error';

export interface CollabSessionOptions {
  readonly url: string;
  readonly doc: Y.Doc;
  readonly createSocket?: (url: string) => WebSocketLike;
  readonly onStatus?: (status: CollabStatus) => void;
}

function isMessageType(type: number): boolean {
  return type === MSG_STATE_VECTOR || type === MSG_SYNC_UPDATE;
}

export function encodeFrame(type: number, payload: Uint8Array): Uint8Array {
  if (!isMessageType(type)) {
    throw new Error(`Unsupported collab frame type: ${type}`);
  }
  if (!(payload instanceof Uint8Array)) {
    throw new Error('Collab frame payload must be a Uint8Array');
  }
  if (payload.byteLength + 1 > MAX_FRAME_BYTES) {
    throw new Error('Collab frame exceeds maximum byte length');
  }
  const frame = new Uint8Array(payload.byteLength + 1);
  frame[0] = type;
  frame.set(payload, 1);
  return frame;
}

export function decodeFrame(data: ArrayBuffer | Uint8Array): {
  readonly type: number;
  readonly payload: Uint8Array;
} {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  if (!(bytes instanceof Uint8Array)) {
    throw new Error('Collab frame must be bytes');
  }
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_FRAME_BYTES) {
    throw new Error('Invalid collab frame byte length');
  }
  const type = bytes[0];
  if (type === undefined || !isMessageType(type)) {
    throw new Error('Unknown collab frame type');
  }
  return { type, payload: bytes.slice(1) };
}

export function buildCollabUrl(
  baseUrl: string,
  params: { readonly workspaceId: string; readonly pageId: string; readonly subject: string },
): string {
  const base = baseUrl.trim();
  if (base === '') {
    throw new Error('Collab base URL must not be empty');
  }
  if (
    params.workspaceId.trim() === '' ||
    params.pageId.trim() === '' ||
    params.subject.trim() === ''
  ) {
    throw new Error('Collab workspaceId, pageId, and subject must not be empty');
  }
  return `${base}?workspaceId=${encodeURIComponent(params.workspaceId)}&pageId=${encodeURIComponent(params.pageId)}&subject=${encodeURIComponent(params.subject)}`;
}

export function resolveCollabBaseUrl(): string | undefined {
  const val: unknown = import.meta.env.VITE_COLLAB_URL;
  if (typeof val !== 'string' || val.trim() === '') return undefined;
  return val.trim();
}

function createBrowserSocket(url: string): WebSocketLike {
  return new WebSocket(url);
}

export class CollabSession {
  private readonly doc: Y.Doc;
  private readonly url: string;
  private readonly createSocket: (url: string) => WebSocketLike;
  private readonly onStatus: ((status: CollabStatus) => void) | undefined;
  private socket: WebSocketLike | null = null;
  private started = false;
  private closed = false;
  private listeningDoc = false;
  private flushStage: 'none' | 'vector' | 'settle' = 'none';
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly flushResolvers: Array<() => void> = [];

  constructor(options: CollabSessionOptions) {
    this.url = options.url;
    this.doc = options.doc;
    this.createSocket = options.createSocket ?? createBrowserSocket;
    this.onStatus = options.onStatus;
  }

  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.emitStatus('connecting');
    let socket: WebSocketLike;
    try {
      socket = this.createSocket(this.url);
      socket.binaryType = 'arraybuffer';
    } catch {
      this.failSession();
      return;
    }
    this.socket = socket;
    socket.addEventListener('open', this.handleOpen);
    socket.addEventListener('close', this.handleClose);
    socket.addEventListener('error', this.handleError);
    socket.addEventListener('message', this.handleMessage);
    if (this.closed) return;
    this.doc.on('update', this.onDocUpdate);
    this.listeningDoc = true;
  }

  flush(): Promise<void> {
    const socket = this.socket;
    if (this.closed || socket === null || socket.readyState !== WS_OPEN) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.flushResolvers.push(resolve);
      if (this.flushStage !== 'none') return;
      this.flushStage = 'vector';
      this.flushTimer = setTimeout(() => this.finishFlush(), 3_000);
      try {
        socket.send(encodeFrame(MSG_STATE_VECTOR, Y.encodeStateVector(this.doc)));
      } catch {
        this.finishFlush();
        this.failSession();
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.finishFlush();
    this.detach();
    this.closeSocket();
    this.emitStatus('closed');
  }

  private readonly handleOpen = (): void => {
    const socket = this.socket;
    if (this.closed || socket === null) return;
    try {
      if (socket.readyState !== WS_OPEN) return;
      socket.send(encodeFrame(MSG_STATE_VECTOR, Y.encodeStateVector(this.doc)));
    } catch {
      this.failSession();
      return;
    }
    this.emitStatus('open');
  };

  private readonly handleClose = (): void => {
    if (this.closed) return;
    this.closed = true;
    this.finishFlush();
    this.detach();
    this.emitStatus('closed');
  };

  private readonly handleError = (): void => {
    this.failSession();
  };

  private readonly handleMessage = (event: WebSocketMessageEventLike): void => {
    if (this.closed) return;
    const data = event.data;
    if (data instanceof ArrayBuffer) {
      this.processBytes(new Uint8Array(data));
      return;
    }
    if (ArrayBuffer.isView(data)) {
      this.processBytes(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      return;
    }
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      void data.arrayBuffer().then(
        (buffer) => {
          if (!this.closed) this.processBytes(new Uint8Array(buffer));
        },
        () => {
          if (!this.closed) this.failSession();
        },
      );
      return;
    }
    this.failSession();
  };

  private processBytes(bytes: Uint8Array): void {
    if (this.closed) return;
    let frame: { readonly type: number; readonly payload: Uint8Array };
    try {
      frame = decodeFrame(bytes);
    } catch {
      this.failSession();
      return;
    }
    try {
      if (frame.type === MSG_STATE_VECTOR) {
        const socket = this.socket;
        if (socket !== null && socket.readyState === WS_OPEN) {
          socket.send(encodeFrame(MSG_SYNC_UPDATE, encodeVisibleState(this.doc, frame.payload)));
        }
        if (this.flushStage === 'vector') {
          this.flushStage = 'settle';
          if (this.flushTimer !== undefined) clearTimeout(this.flushTimer);
          this.flushTimer = setTimeout(() => {
            this.flushTimer = undefined;
            this.finishFlush();
          }, 100);
        }
        return;
      }
      if (!tryApplyUpdate(this.doc, frame.payload, REMOTE_ORIGIN)) this.failSession();
    } catch {
      this.failSession();
    }
  }

  private readonly onDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (this.closed || origin === REMOTE_ORIGIN) return;
    const socket = this.socket;
    if (socket === null || socket.readyState !== WS_OPEN) return;
    try {
      socket.send(encodeFrame(MSG_SYNC_UPDATE, update));
    } catch {
      this.failSession();
    }
  };

  private failSession(): void {
    if (this.closed) return;
    this.closed = true;
    this.finishFlush();
    this.detach();
    this.closeSocket();
    this.emitStatus('error');
  }

  private finishFlush(): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.flushStage = 'none';
    const resolvers = this.flushResolvers.splice(0);
    for (const resolve of resolvers) resolve();
  }

  private detach(): void {
    if (this.listeningDoc) {
      this.doc.off('update', this.onDocUpdate);
      this.listeningDoc = false;
    }
    const socket = this.socket;
    if (socket !== null) {
      socket.removeEventListener('open', this.handleOpen);
      socket.removeEventListener('close', this.handleClose);
      socket.removeEventListener('error', this.handleError);
      socket.removeEventListener('message', this.handleMessage);
    }
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = null;
    if (socket === null || socket.readyState === WS_CLOSED) return;
    try {
      socket.close(1000);
    } catch {
      try {
        socket.close();
      } catch {
        // Socket is already closing or closed.
      }
    }
  }

  private emitStatus(status: CollabStatus): void {
    this.onStatus?.(status);
  }
}
