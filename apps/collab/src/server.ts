import { createServer } from 'node:http';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import WebSocket, { WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import * as Y from 'yjs';
import { MSG_STATE_VECTOR, MSG_SYNC_UPDATE, decodeFrame, encodeFrame } from './protocol.js';
import {
  createPostgresAuthorize,
  createPostgresLoadPageUpdates,
  createPostgresPersistUpdate,
} from './postgres-ports.js';
import type { AuthorizePort, LoadPageUpdatesPort, PersistUpdatePort } from './postgres-ports.js';
import {
  createRevalidationManager,
  isEditAuthorized,
  parseRevalidateInterval,
} from './revalidation.js';
import type { RevalidationHandle, ScheduleRevalidation } from './revalidation.js';
import { createRoomRegistry, enqueueRoomTask } from './room.js';
import type { Room } from './room.js';
import { parseJoinParams } from './subject.js';
import type { JoinInfo } from './subject.js';

export type { JoinInfo } from './subject.js';

export interface CollabServerOptions {
  readonly host?: string;
  readonly port: number;
  readonly databaseUrl?: string;
  readonly appPool?: Pool;
  readonly authorize?: AuthorizePort | ((info: JoinInfo) => Promise<unknown>);
  readonly persistUpdate?: PersistUpdatePort;
  readonly loadPageUpdates?: LoadPageUpdatesPort;
  readonly revalidateIntervalMs?: number;
  readonly scheduleRevalidation?: ScheduleRevalidation;
  readonly now?: () => number;
}

export interface CollabServerHandle {
  readonly port: number;
  close(): Promise<void>;
}

interface SocketContext {
  readonly socket: WebSocket;
  readonly senderOrigin: symbol;
  room: Room | null;
  removed: boolean;
  terminal: boolean;
  revalidation: RevalidationHandle | null;
}

const CLOSE_GOING_AWAY = 1001;
const CLOSE_INTERNAL_ERROR = 1011;
const CLOSE_INVALID_FRAME = 4400;
const CLOSE_FORBIDDEN = 4403;
const CLOSE_PERSIST_FAILED = 4511;
const FORCE_CLOSE_AFTER_MS = 750;
const SHUTDOWN_DRAIN_TIMEOUT_MS = 1500;
const OWNED_POOL_END_TIMEOUT_MS = 1000;
const DB_CONNECTION_TIMEOUT_MS = 5000;
const DB_STATEMENT_TIMEOUT_MS = 5000;
const DB_QUERY_TIMEOUT_MS = 6000;

export function rawDataToUint8Array(data: RawData): Uint8Array {
  if (Array.isArray(data)) {
    return new Uint8Array(Buffer.concat(data));
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (Buffer.isBuffer(data) || ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  }
  throw new Error('Unsupported WebSocket frame payload');
}

function closeSocket(socket: WebSocket, code: number): void {
  if (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING) {
    return;
  }
  try {
    socket.close(code);
  } catch {
    try {
      socket.terminate();
    } catch {
      // Socket is already unusable.
    }
  }
}

function failSocket(ctx: SocketContext, code: number): void {
  ctx.terminal = true;
  closeSocket(ctx.socket, code);
}

function sendOpenSocket(socket: WebSocket, data: Uint8Array): boolean {
  if (socket.readyState !== WebSocket.OPEN) {
    return false;
  }
  try {
    socket.send(data);
    return true;
  } catch {
    return false;
  }
}

function listenHttp(server: HttpServer, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error);
    };
    server.once('error', onError);
    try {
      server.listen(port, host, () => {
        server.off('error', onError);
        resolve();
      });
    } catch (error) {
      server.off('error', onError);
      reject(error);
    }
  });
}

function handleHttpRequest(request: IncomingMessage, response: ServerResponse): void {
  let pathname = '';
  try {
    pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
  } catch {
    pathname = '';
  }
  if (request.method === 'GET' && pathname === '/health') {
    const body = JSON.stringify({ ok: true });
    response.statusCode = 200;
    response.setHeader('content-type', 'application/json');
    response.setHeader('content-length', Buffer.byteLength(body));
    response.end(body);
    return;
  }
  response.statusCode = 404;
  response.end();
}

function parseStandalonePort(raw: string): number {
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error('COLLAB_PORT must be an integer from 1 to 65535');
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('COLLAB_PORT must be an integer from 1 to 65535');
  }
  return port;
}

function cancelPoolClient(client: PoolClient): void {
  try {
    void client.end().catch(() => undefined);
  } catch {
    // Client connection is already closing.
  }
  try {
    client.connection.stream.destroy();
  } catch {
    // Client stream is already destroyed.
  }
}

async function closeOwnedPool(
  pool: Pool,
  checkedOutClients: ReadonlySet<PoolClient>,
): Promise<void> {
  const cancelAll = (): void => {
    for (const client of [...checkedOutClients]) {
      cancelPoolClient(client);
    }
  };
  cancelAll();
  let endTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ended = pool.end().then(
      () => 'ended' as const,
      () => {
        console.error('[collab] failed to close postgres pool');
        return 'ended' as const;
      },
    );
    const timedOut = new Promise<'timeout'>((resolve) => {
      endTimer = setTimeout(() => {
        cancelAll();
        resolve('timeout');
      }, OWNED_POOL_END_TIMEOUT_MS);
    });
    const outcome = await Promise.race([ended, timedOut]);
    if (outcome === 'timeout') {
      console.error('[collab] postgres pool close timed out after cancelling clients');
    }
  } finally {
    if (endTimer !== undefined) {
      clearTimeout(endTimer);
    }
  }
}

function conciseErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message !== '') {
    return error.message.replace(/\s+/g, ' ').slice(0, 200);
  }
  return 'unexpected error';
}

function isDecodableUpdate(payload: Uint8Array): boolean {
  const scratch = new Y.Doc();
  try {
    Y.applyUpdate(scratch, payload);
    return true;
  } catch {
    return false;
  } finally {
    scratch.destroy();
  }
}

export async function createCollabServer(
  options: CollabServerOptions,
): Promise<CollabServerHandle> {
  const revalidateIntervalMs = parseRevalidateInterval(options.revalidateIntervalMs);
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new Error('Collab port must be an integer from 0 to 65535');
  }
  const envHost = process.env['COLLAB_HOST'];
  const host = options.host ?? (envHost !== undefined && envHost !== '' ? envHost : '127.0.0.1');
  if (host === '') {
    throw new Error('Collab host must not be empty');
  }

  const ownsPool = options.appPool === undefined;
  const databaseUrl = options.databaseUrl ?? process.env['DATABASE_URL'];
  const pool =
    options.appPool ??
    new Pool({
      ...(databaseUrl !== undefined && databaseUrl !== '' ? { connectionString: databaseUrl } : {}),
      connectionTimeoutMillis: DB_CONNECTION_TIMEOUT_MS,
      statement_timeout: DB_STATEMENT_TIMEOUT_MS,
      query_timeout: DB_QUERY_TIMEOUT_MS,
    });
  const checkedOutClients = new Set<PoolClient>();
  if (ownsPool) {
    pool.on('error', () => {
      console.error('[collab] postgres pool connection error');
    });
    pool.on('acquire', (client: PoolClient) => {
      checkedOutClients.add(client);
    });
    pool.on('release', (_error: unknown, client: PoolClient) => {
      checkedOutClients.delete(client);
    });
  }

  const authorize = options.authorize ?? createPostgresAuthorize(pool);
  const persistUpdate: PersistUpdatePort =
    options.persistUpdate ?? createPostgresPersistUpdate(pool);
  const loadPageUpdates: LoadPageUpdatesPort =
    options.loadPageUpdates ?? createPostgresLoadPageUpdates(pool);
  const revalidation = createRevalidationManager({
    authorize,
    intervalMs: revalidateIntervalMs,
    ...(options.scheduleRevalidation !== undefined
      ? { scheduleRevalidation: options.scheduleRevalidation }
      : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  const rooms = createRoomRegistry();
  const allSockets = new Set<WebSocket>();
  const wss = new WebSocketServer({ noServer: true });
  const httpServer = createServer(handleHttpRequest);
  let closing = false;
  let closePromise: Promise<void> | null = null;

  const removeSocket = (ctx: SocketContext): void => {
    ctx.removed = true;
    ctx.revalidation?.stop();
    ctx.revalidation = null;
    allSockets.delete(ctx.socket);
    if (ctx.room !== null) {
      const room = ctx.room;
      ctx.room = null;
      rooms.removeClient(room, ctx.socket);
    }
  };

  const handleFrame = async (
    ctx: SocketContext,
    room: Room,
    bytes: Uint8Array,
    isBinary: boolean,
  ): Promise<void> => {
    if (ctx.terminal || room.destroyed) {
      return;
    }
    if (!isBinary) {
      failSocket(ctx, CLOSE_INVALID_FRAME);
      return;
    }
    let frameType: number;
    let payload: Uint8Array;
    try {
      const frame = decodeFrame(bytes);
      frameType = frame.type;
      payload = frame.payload;
    } catch {
      failSocket(ctx, CLOSE_INVALID_FRAME);
      return;
    }

    if (frameType === MSG_STATE_VECTOR) {
      let updateFrame: Uint8Array;
      let vectorFrame: Uint8Array;
      try {
        updateFrame = encodeFrame(MSG_SYNC_UPDATE, Y.encodeStateAsUpdate(room.doc, payload));
        vectorFrame = encodeFrame(MSG_STATE_VECTOR, Y.encodeStateVector(room.doc));
      } catch {
        failSocket(ctx, CLOSE_INVALID_FRAME);
        return;
      }
      const sentUpdate = sendOpenSocket(ctx.socket, updateFrame);
      const sentVector = sentUpdate && sendOpenSocket(ctx.socket, vectorFrame);
      if ((!sentUpdate || !sentVector) && ctx.socket.readyState === WebSocket.OPEN) {
        console.error('[collab] failed to send handshake sync frames');
        failSocket(ctx, CLOSE_INTERNAL_ERROR);
        try {
          ctx.socket.terminate();
        } catch {
          // Socket is already closed.
        }
      }
      return;
    }

    if (frameType !== MSG_SYNC_UPDATE) {
      failSocket(ctx, CLOSE_INVALID_FRAME);
      return;
    }
    if (!isDecodableUpdate(payload)) {
      failSocket(ctx, CLOSE_INVALID_FRAME);
      return;
    }

    try {
      await persistUpdate(room.workspaceId, room.pageId, payload);
    } catch {
      console.error('[collab] failed to persist document update');
      failSocket(ctx, CLOSE_PERSIST_FAILED);
      return;
    }
    if (room.destroyed) {
      return;
    }
    try {
      Y.applyUpdate(room.doc, payload, ctx.senderOrigin);
    } catch {
      failSocket(ctx, CLOSE_INVALID_FRAME);
      return;
    }
    const broadcast = encodeFrame(MSG_SYNC_UPDATE, payload);
    for (const peer of room.clients) {
      if (peer !== ctx.socket && peer.readyState === WebSocket.OPEN) {
        if (!sendOpenSocket(peer, broadcast)) {
          try {
            peer.terminate();
          } catch {
            // Peer is already closing.
          }
        }
      }
    }
  };

  const joinClient = async (ctx: SocketContext, info: JoinInfo): Promise<Room | null> => {
    try {
      if (!isEditAuthorized(await authorize(info))) {
        closeSocket(ctx.socket, CLOSE_FORBIDDEN);
        return null;
      }
    } catch {
      closeSocket(ctx.socket, CLOSE_FORBIDDEN);
      return null;
    }
    if (ctx.removed || closing || ctx.socket.readyState !== WebSocket.OPEN) {
      return null;
    }
    const room = rooms.getOrCreate(info.workspaceId, info.pageId, loadPageUpdates);
    ctx.room = room;
    room.clients.add(ctx.socket);
    try {
      await room.ready;
    } catch (error) {
      console.error(`[collab] failed to load room updates: ${conciseErrorMessage(error)}`);
      removeSocket(ctx);
      closeSocket(ctx.socket, CLOSE_INTERNAL_ERROR);
      return null;
    }
    if (ctx.removed || closing || ctx.socket.readyState !== WebSocket.OPEN || room.destroyed) {
      removeSocket(ctx);
      return null;
    }
    ctx.revalidation = revalidation.start(
      { workspaceId: info.workspaceId, pageId: info.pageId, subject: info.subject },
      () => {
        removeSocket(ctx);
        failSocket(ctx, CLOSE_FORBIDDEN);
      },
    );
    return room;
  };

  const handleSocket = (socket: WebSocket, request: IncomingMessage): void => {
    socket.binaryType = 'arraybuffer';
    allSockets.add(socket);
    const ctx: SocketContext = {
      socket,
      senderOrigin: Symbol('collab-sender'),
      room: null,
      removed: false,
      terminal: false,
      revalidation: null,
    };
    let joinPromise: Promise<Room | null> | undefined;

    socket.on('error', () => {
      removeSocket(ctx);
      try {
        socket.terminate();
      } catch {
        // Socket is already closed.
      }
    });
    socket.on('close', () => {
      removeSocket(ctx);
    });
    socket.on('message', (data: RawData, isBinary: boolean) => {
      const pendingJoin = joinPromise;
      if (pendingJoin === undefined) {
        return;
      }
      let bytes: Uint8Array;
      try {
        bytes = rawDataToUint8Array(data);
      } catch {
        failSocket(ctx, CLOSE_INVALID_FRAME);
        return;
      }
      void pendingJoin
        .then((room) => {
          if (room === null || closing || ctx.terminal) {
            return undefined;
          }
          return enqueueRoomTask(room, () => handleFrame(ctx, room, bytes, isBinary));
        })
        .catch(() => {
          console.error('[collab] failed to process collaboration frame');
          failSocket(ctx, CLOSE_INTERNAL_ERROR);
        });
    });

    let info: JoinInfo | null = null;
    try {
      info = parseJoinParams(new URL(request.url ?? '/', 'http://localhost').searchParams);
    } catch {
      info = null;
    }
    if (info === null) {
      closeSocket(socket, CLOSE_INVALID_FRAME);
      return;
    }
    joinPromise = joinClient(ctx, info);
    void joinPromise.catch(() => {
      removeSocket(ctx);
      closeSocket(socket, CLOSE_INTERNAL_ERROR);
    });
  };

  httpServer.on('upgrade', (request, rawSocket: Duplex, head: Buffer) => {
    if (closing) {
      rawSocket.destroy();
      return;
    }
    let pathname: string | null = null;
    try {
      pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    } catch {
      pathname = null;
    }
    if (pathname !== '/collab') {
      rawSocket.destroy();
      return;
    }
    try {
      wss.handleUpgrade(request, rawSocket, head, (socket) => {
        handleSocket(socket, request);
      });
    } catch {
      rawSocket.destroy();
    }
  });

  wss.on('error', () => {
    if (!closing) {
      console.error('[collab] websocket server error');
    }
  });

  try {
    await listenHttp(httpServer, options.port, host);
  } catch (error) {
    closing = true;
    httpServer.close(() => undefined);
    wss.close(() => undefined);
    if (ownsPool) {
      await pool.end().catch(() => undefined);
    }
    throw error;
  }

  httpServer.on('error', () => {
    if (!closing) {
      console.error('[collab] http server error');
    }
  });

  const addr = httpServer.address();
  let boundPort: number | undefined;
  if (typeof addr === 'object' && addr !== null && 'port' in addr) {
    boundPort = addr.port;
  }
  if (boundPort === undefined) {
    httpServer.close(() => undefined);
    if (ownsPool) {
      await pool.end().catch(() => undefined);
    }
    throw new Error('Collab HTTP server did not bind a TCP port');
  }

  const shutdown = async (): Promise<void> => {
    closing = true;
    revalidation.stopAll();
    const sockets = new Set<WebSocket>([...allSockets, ...wss.clients]);
    for (const socket of sockets) {
      if (socket.readyState === WebSocket.OPEN) {
        try {
          socket.close(CLOSE_GOING_AWAY);
        } catch {
          closeSocket(socket, CLOSE_GOING_AWAY);
        }
      } else if (socket.readyState === WebSocket.CONNECTING) {
        try {
          socket.terminate();
        } catch {
          // Socket is already closed.
        }
      }
    }

    const httpClosed = new Promise<void>((resolve) => {
      try {
        httpServer.close(() => resolve());
        httpServer.closeIdleConnections();
      } catch {
        resolve();
      }
    });
    const wsClosed = new Promise<void>((resolve) => {
      try {
        wss.close(() => resolve());
      } catch {
        resolve();
      }
    });
    const forceTimer = setTimeout(() => {
      for (const socket of sockets) {
        if (socket.readyState !== WebSocket.CLOSED) {
          try {
            socket.terminate();
          } catch {
            // Socket is already closed.
          }
        }
      }
      try {
        httpServer.closeAllConnections();
      } catch {
        // HTTP server is already closed.
      }
    }, FORCE_CLOSE_AFTER_MS);

    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const drained = Promise.allSettled(rooms.tails()).then(() => undefined);
      const drainTimeout = new Promise<void>((resolve) => {
        drainTimer = setTimeout(resolve, SHUTDOWN_DRAIN_TIMEOUT_MS);
      });
      await Promise.race([drained, drainTimeout]);
      await Promise.all([httpClosed, wsClosed]);
    } finally {
      if (drainTimer !== undefined) {
        clearTimeout(drainTimer);
      }
      clearTimeout(forceTimer);
      rooms.closeAll();
      if (ownsPool) {
        await closeOwnedPool(pool, checkedOutClients);
      }
    }
  };

  return {
    port: boundPort,
    close(): Promise<void> {
      if (closePromise === null) {
        closePromise = shutdown();
      }
      return closePromise;
    },
  };
}

export function startCollabServer(options: CollabServerOptions): Promise<CollabServerHandle> {
  return createCollabServer(options);
}

export async function runStandalone(): Promise<void> {
  const envHost = process.env['COLLAB_HOST'];
  const host = envHost !== undefined && envHost !== '' ? envHost : '127.0.0.1';
  const port = parseStandalonePort(process.env['COLLAB_PORT'] ?? '43177');
  const databaseUrl = process.env['DATABASE_URL'];
  const handle = await createCollabServer({
    host,
    port,
    ...(databaseUrl === undefined ? {} : { databaseUrl }),
  });

  const stopped = new Promise<void>((resolve) => {
    let stopping = false;
    const onSignal = (): void => {
      if (stopping) {
        return;
      }
      stopping = true;
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      void handle.close().then(
        () => {
          process.exitCode = 0;
          resolve();
        },
        (error: unknown) => {
          console.error(`[collab] shutdown failed: ${conciseErrorMessage(error)}`);
          process.exitCode = 1;
          resolve();
        },
      );
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  });

  console.log(`[collab] server listening on port ${handle.port}`);
  await stopped;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runStandalone().catch((error: unknown) => {
    console.error(`[collab] server startup failed: ${conciseErrorMessage(error)}`);
    process.exitCode = 1;
  });
}
