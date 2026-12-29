import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import WebSocket from 'ws';
import type { RawData } from 'ws';

export const CLOSE_GOING_AWAY = 1001;
export const CLOSE_INTERNAL_ERROR = 1011;
export const CLOSE_INVALID_FRAME = 4400;
export const CLOSE_FORBIDDEN = 4403;
export const CLOSE_TOO_MANY_SOCKETS = 4429;
/** Access could not be checked (database error or timeout). 4403 means that access was denied. */
export const CLOSE_ACCESS_UNVERIFIED = 4503;
/** Edits of this client were not saved. */
export const CLOSE_PERSIST_FAILED = 4511;

const OWNED_POOL_END_TIMEOUT_MS = 1000;
const DB_CONNECTION_TIMEOUT_MS = 5000;
const DB_STATEMENT_TIMEOUT_MS = 5000;
const DB_QUERY_TIMEOUT_MS = 6000;

export interface ServerPool {
  readonly pool: Pool;
  close(): Promise<void>;
}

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

export function closeSocket(socket: WebSocket, code: number): void {
  if (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING) {
    return;
  }
  try {
    socket.close(code);
    // A paused socket would never read the answer to the close frame.
    if (socket.isPaused) {
      socket.resume();
    }
  } catch {
    try {
      socket.terminate();
    } catch {
      // Socket is already unusable.
    }
  }
}

export function failSocket(
  ctx: { readonly socket: WebSocket; terminal: boolean },
  code: number,
): void {
  ctx.terminal = true;
  closeSocket(ctx.socket, code);
}

export function sendOpenSocket(socket: WebSocket, data: Uint8Array, onSent?: () => void): boolean {
  if (socket.readyState !== WebSocket.OPEN) {
    return false;
  }
  try {
    socket.send(data, onSent);
    return true;
  } catch {
    return false;
  }
}

export function listenHttp(server: HttpServer, port: number, host: string): Promise<void> {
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

export function handleHttpRequest(request: IncomingMessage, response: ServerResponse): void {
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

export function conciseErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message !== '') {
    return error.message.replace(/\s+/g, ' ').slice(0, 200);
  }
  return 'unexpected error';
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

export function createServerPool(options: {
  readonly appPool?: Pool;
  readonly databaseUrl?: string;
}): ServerPool {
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

  return {
    pool,
    async close(): Promise<void> {
      if (ownsPool) {
        await closeOwnedPool(pool, checkedOutClients);
      }
    },
  };
}
