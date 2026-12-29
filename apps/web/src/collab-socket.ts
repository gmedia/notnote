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

export interface SocketHandlers {
  readonly onOpen: () => void;
  readonly onFrame: (bytes: Uint8Array) => void;
  readonly onClose: (code: number | undefined) => void;
  readonly onError: () => void;
  /** A message that cannot be a frame of this protocol. */
  readonly onInvalidMessage: () => void;
}

export function createBrowserSocket(url: string): WebSocketLike {
  return new WebSocket(url);
}

function closeCodeOf(event: Event): number | undefined {
  return 'code' in event && typeof event.code === 'number' ? event.code : undefined;
}

/** One WebSocket. After `dispose()` no handler runs any more, not even for a late message. */
export class SocketLink {
  private disposed = false;

  constructor(
    private readonly socket: WebSocketLike,
    private readonly handlers: SocketHandlers,
  ) {
    socket.binaryType = 'arraybuffer';
    socket.addEventListener('open', this.handleOpen);
    socket.addEventListener('close', this.handleClose);
    socket.addEventListener('error', this.handleError);
    socket.addEventListener('message', this.handleMessage);
  }

  get isOpen(): boolean {
    return !this.disposed && this.socket.readyState === WS_OPEN;
  }

  send(frame: Uint8Array): void {
    this.socket.send(frame);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.socket.removeEventListener('open', this.handleOpen);
    this.socket.removeEventListener('close', this.handleClose);
    this.socket.removeEventListener('error', this.handleError);
    this.socket.removeEventListener('message', this.handleMessage);
    if (this.socket.readyState === WS_CLOSED) return;
    try {
      this.socket.close(1000);
    } catch {
      // The socket is already closing.
    }
  }

  private readonly handleOpen = (): void => {
    if (this.isOpen) this.handlers.onOpen();
  };

  private readonly handleClose = (event: Event): void => {
    this.handlers.onClose(closeCodeOf(event));
  };

  private readonly handleError = (): void => {
    this.handlers.onError();
  };

  private readonly handleMessage = ({ data }: WebSocketMessageEventLike): void => {
    if (data instanceof ArrayBuffer) {
      this.handlers.onFrame(new Uint8Array(data));
    } else if (ArrayBuffer.isView(data)) {
      this.handlers.onFrame(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
      void this.readBlob(data);
    } else {
      this.handlers.onInvalidMessage();
    }
  };

  private async readBlob(blob: Blob): Promise<void> {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await blob.arrayBuffer());
    } catch {
      if (!this.disposed) this.handlers.onInvalidMessage();
      return;
    }
    if (!this.disposed) this.handlers.onFrame(bytes);
  }
}
