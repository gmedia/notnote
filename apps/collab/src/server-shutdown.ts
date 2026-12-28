import type { Server as HttpServer } from 'node:http';
import WebSocket from 'ws';
import type { WebSocketServer } from 'ws';
import type { RoomRegistry } from './room.js';
import { CLOSE_GOING_AWAY, closeSocket } from './server-io.js';

const FORCE_CLOSE_AFTER_MS = 750;
const SHUTDOWN_DRAIN_TIMEOUT_MS = 1500;

interface ShutdownDeps {
  readonly httpServer: HttpServer;
  readonly wss: WebSocketServer;
  readonly sockets: ReadonlySet<WebSocket>;
  readonly rooms: RoomRegistry;
  readonly stopTimers: () => void;
  readonly closePool: () => Promise<void>;
}

export async function shutdownCollabServer(deps: ShutdownDeps): Promise<void> {
  deps.stopTimers();
  const sockets = new Set<WebSocket>([...deps.sockets, ...deps.wss.clients]);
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
      deps.httpServer.closeAllConnections();
    } catch {
      // HTTP server is already closed.
    }
  }, FORCE_CLOSE_AFTER_MS);

  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const drained = Promise.allSettled(deps.rooms.tails()).then(() => undefined);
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
    deps.rooms.closeAll();
    await deps.closePool();
  }
}
