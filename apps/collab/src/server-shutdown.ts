import type { Server as HttpServer } from 'node:http';
import WebSocket from 'ws';
import type { WebSocketServer } from 'ws';
import type { RoomRegistry } from './room.js';
import { CLOSE_GOING_AWAY, CLOSE_PERSIST_FAILED, closeSocket } from './server-io.js';

/** How long clients may take to answer the close frame. */
const FORCE_CLOSE_AFTER_MS = 750;
/**
 * How long queued edits may still be saved. `docker stop` kills the process 10 s after SIGTERM;
 * this limit, the close handshakes and the pool (1 s) must fit in that with a wide margin, and a
 * database that hangs must not hold up a restart.
 */
export const SHUTDOWN_DRAIN_TIMEOUT_MS = 1500;

interface ShutdownDeps {
  readonly httpServer: HttpServer;
  readonly wss: WebSocketServer;
  readonly sockets: ReadonlySet<WebSocket>;
  readonly rooms: RoomRegistry;
  readonly hasUnsavedUpdates: (socket: WebSocket) => boolean;
  readonly stopLiveness: () => void;
  readonly stopRevalidation: () => void;
  readonly closePool: () => Promise<void>;
}

export async function shutdownCollabServer(deps: ShutdownDeps): Promise<void> {
  deps.stopLiveness();
  const sockets = new Set<WebSocket>([...deps.sockets, ...deps.wss.clients]);
  const draining: WebSocket[] = [];
  for (const socket of sockets) {
    if (socket.readyState === WebSocket.OPEN) {
      if (deps.hasUnsavedUpdates(socket)) {
        draining.push(socket);
      } else {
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
      deps.httpServer.close(() => resolve());
      deps.httpServer.closeIdleConnections();
    } catch {
      resolve();
    }
  });
  const wsClosed = new Promise<void>((resolve) => {
    try {
      deps.wss.close(() => resolve());
    } catch {
      resolve();
    }
  });
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const drained = Promise.allSettled(deps.rooms.tails()).then(() => undefined);
    const drainTimeout = new Promise<void>((resolve) => {
      drainTimer = setTimeout(resolve, SHUTDOWN_DRAIN_TIMEOUT_MS);
    });
    await Promise.race([drained, drainTimeout]);
    for (const socket of draining) {
      const unsaved = deps.hasUnsavedUpdates(socket);
      closeSocket(socket, unsaved ? CLOSE_PERSIST_FAILED : CLOSE_GOING_AWAY);
    }
    forceTimer = setTimeout(() => {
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
        deps.httpServer.closeAllConnections();
      } catch {
        // HTTP server is already closed.
      }
    }, FORCE_CLOSE_AFTER_MS);
    await Promise.all([httpClosed, wsClosed]);
  } finally {
    if (drainTimer !== undefined) {
      clearTimeout(drainTimer);
    }
    if (forceTimer !== undefined) {
      clearTimeout(forceTimer);
    }
    // Queued edits are still access-checked while they drain.
    deps.stopRevalidation();
    deps.rooms.closeAll();
    await deps.closePool();
  }
}
