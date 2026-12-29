import { createServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { WebSocketServer } from 'ws';
import {
  createPostgresAuthorize,
  createPostgresLoadPageUpdates,
  createPostgresPersistUpdate,
} from './postgres-ports.js';
import type { AuthorizePort, LoadPageUpdatesPort, PersistUpdatePort } from './postgres-ports.js';
import { createRevalidationManager, parseRevalidateInterval } from './revalidation.js';
import type { ScheduleRevalidation } from './revalidation.js';
import { parseLivenessInterval, createLivenessManager } from './liveness.js';
import type { ScheduleLiveness } from './liveness.js';
import { MAX_FRAME_BYTES } from './protocol.js';
import { createRoomRegistry } from './room.js';
import {
  conciseErrorMessage,
  createServerPool,
  handleHttpRequest,
  listenHttp,
} from './server-io.js';
import { createSessionManager } from './server-session.js';
import { shutdownCollabServer } from './server-shutdown.js';
import type { JoinInfo } from './subject.js';

export type { JoinInfo } from './subject.js';
export { rawDataToUint8Array } from './server-io.js';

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
  readonly livenessIntervalMs?: number;
  readonly scheduleLiveness?: ScheduleLiveness;
  readonly now?: () => number;
}

export interface CollabServerHandle {
  readonly port: number;
  close(): Promise<void>;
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

export async function createCollabServer(
  options: CollabServerOptions,
): Promise<CollabServerHandle> {
  const revalidateIntervalMs = parseRevalidateInterval(options.revalidateIntervalMs);
  const livenessIntervalMs = parseLivenessInterval(options.livenessIntervalMs);
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new Error('Collab port must be an integer from 0 to 65535');
  }
  const envHost = process.env['COLLAB_HOST'];
  const host = options.host ?? (envHost !== undefined && envHost !== '' ? envHost : '127.0.0.1');
  if (host === '') {
    throw new Error('Collab host must not be empty');
  }

  const serverPool = createServerPool(options);
  const pool = serverPool.pool;
  const authorize = options.authorize ?? createPostgresAuthorize(pool);
  const persistUpdate: PersistUpdatePort =
    options.persistUpdate ?? createPostgresPersistUpdate(pool);
  const loadPageUpdates: LoadPageUpdatesPort =
    options.loadPageUpdates ?? createPostgresLoadPageUpdates(pool);
  const now = options.now ?? (() => performance.now());
  const revalidation = createRevalidationManager({
    authorize,
    intervalMs: revalidateIntervalMs,
    ...(options.scheduleRevalidation !== undefined
      ? { scheduleRevalidation: options.scheduleRevalidation }
      : {}),
    now,
  });
  const liveness = createLivenessManager({
    intervalMs: livenessIntervalMs,
    ...(options.scheduleLiveness !== undefined
      ? { scheduleLiveness: options.scheduleLiveness }
      : {}),
  });

  const rooms = createRoomRegistry();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  const httpServer = createServer(handleHttpRequest);
  let closing = false;
  let closePromise: Promise<void> | null = null;
  const sessions = createSessionManager({
    rooms,
    loadPageUpdates,
    persistUpdate,
    revalidation,
    liveness,
    isClosing: () => closing,
    now,
  });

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
        sessions.handleSocket(socket, request);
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
    revalidation.stopAll();
    liveness.stopAll();
    httpServer.close(() => undefined);
    wss.close(() => undefined);
    await serverPool.close();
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
    wss.close(() => undefined);
    await serverPool.close();
    throw new Error('Collab HTTP server did not bind a TCP port');
  }

  const shutdown = async (): Promise<void> => {
    closing = true;
    await shutdownCollabServer({
      httpServer,
      wss,
      sockets: sessions.sockets,
      rooms,
      hasUnsavedUpdates: sessions.hasUnsavedUpdates,
      stopLiveness: () => liveness.stopAll(),
      stopRevalidation: () => revalidation.stopAll(),
      closePool: () => serverPool.close(),
    });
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
