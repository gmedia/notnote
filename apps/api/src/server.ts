import { createServer, type Server } from 'node:http';
import { isIPv6 } from 'node:net';
import { NotNoteError } from '@notnote/shared';
import { health } from './health.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = '4000';
const MAX_PORT = 65_535;
const HEALTH_PATH = '/v1/health';
const STOP_SIGNALS = ['SIGINT', 'SIGTERM'] as const;
const STOP_LIMIT_MS = 5_000;

export type Environment = Readonly<Record<string, string | undefined>>;

export type StopSignal = (typeof STOP_SIGNALS)[number];

export interface ServerSettings {
  readonly host: string;
  readonly port: number;
}

export interface SignalSource {
  on(signal: StopSignal, listener: () => void): unknown;
  off(signal: StopSignal, listener: () => void): unknown;
}

export interface Output {
  write(text: string): unknown;
}

export interface RunServerOptions {
  readonly env: Environment;
  readonly signals: SignalSource;
  readonly stdout: Output;
  readonly stderr: Output;
  readonly stopLimitMs?: number;
}

export function readSettings(env: Environment): ServerSettings {
  const host = env['API_HOST'] || DEFAULT_HOST;
  const portText = env['API_PORT'] || DEFAULT_PORT;
  const port = Number(portText);

  if (!/^[0-9]+$/.test(portText) || port > MAX_PORT) {
    throw new NotNoteError('invalid_port', `API_PORT must be a whole number from 0 to ${MAX_PORT}`);
  }

  return { host, port };
}

export function createApiServer(): Server {
  const server = createServer((request, response) => {
    if (!server.listening) {
      response.setHeader('connection', 'close');
    }

    if (request.url?.split('?', 1)[0] !== HEALTH_PATH) {
      response.statusCode = 404;
      response.end();
      return;
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.statusCode = 405;
      response.setHeader('allow', 'GET, HEAD');
      response.end();
      return;
    }

    const body = JSON.stringify(health());
    response.setHeader('content-type', 'application/json');
    response.setHeader('cache-control', 'no-store');
    response.setHeader('content-length', Buffer.byteLength(body));
    response.end(body);
  });

  return server;
}

export function formatHostAndPort(host: string, port: number): string {
  return isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;
}

export async function runServer(options: RunServerOptions): Promise<number> {
  const { env, signals, stdout, stderr, stopLimitMs = STOP_LIMIT_MS } = options;

  let settings: ServerSettings;
  try {
    settings = readSettings(env);
  } catch (error) {
    if (!(error instanceof NotNoteError)) {
      throw error;
    }
    stderr.write(`${error.message}\n`);
    return 1;
  }

  const server = createApiServer();
  try {
    await listen(server, settings);
  } catch (error) {
    if (!hasErrorCode(error)) {
      throw error;
    }
    const target = formatHostAndPort(settings.host, settings.port);
    stderr.write(`Cannot listen on ${target}: ${error.code}\n`);
    return 1;
  }

  const stopped = stopOnSignal(server, signals, stopLimitMs);
  stdout.write(`Listening on http://${boundHostAndPort(server)}\n`);
  await stopped;
  return 0;
}

function listen(server: Server, settings: ServerSettings): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: settings.host, port: settings.port }, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function stopOnSignal(server: Server, signals: SignalSource, limitMs: number): Promise<void> {
  return new Promise((resolve) => {
    const stop = () => {
      for (const signal of STOP_SIGNALS) {
        signals.off(signal, stop);
      }
      const timer = setTimeout(() => server.closeAllConnections(), limitMs);
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    };

    for (const signal of STOP_SIGNALS) {
      signals.on(signal, stop);
    }
  });
}

function boundHostAndPort(server: Server): string {
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new NotNoteError('unexpected_address', 'Server is not bound to a host and port');
  }
  return formatHostAndPort(address.address, address.port);
}

function hasErrorCode(error: unknown): error is Error & { readonly code: string } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string';
}
