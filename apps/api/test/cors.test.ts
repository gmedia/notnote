import { EventEmitter, once } from 'node:events';
import { request, Server, type IncomingMessage } from 'node:http';
import { connect as connectSocket, type Socket } from 'node:net';
import { NotNoteError } from '@notnote/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { health } from '../src/index';
import {
  createApiServer,
  readSettings,
  runServer,
  type ApiServerOptions,
  type Environment,
} from '../src/server';

const HEALTH_BODY = JSON.stringify(health());
const HTTP_ORIGIN = 'http://localhost:3000';
const HTTPS_ORIGIN = 'https://app.example.com:8443';
const ORIGINS = [HTTP_ORIGIN, HTTPS_ORIGIN] as const;
const CORS_MESSAGE =
  'API_CORS_ORIGIN must be an http or https origin with no path, query, fragment, or credentials';
const PORT_MESSAGE = 'API_PORT must be a whole number from 0 to 65535';

const INVALID_ORIGINS = [
  '*',
  'null',
  'localhost:3000',
  'ftp://localhost:3000',
  'http://user:pass@localhost:3000',
  'http://localhost:99999',
  'file:///tmp',
  `${HTTP_ORIGIN}/app`,
  `${HTTP_ORIGIN}?q=1`,
  `${HTTP_ORIGIN}#top`,
  `${HTTP_ORIGIN},https://other.example`,
  ` ${HTTP_ORIGIN}`,
  `${HTTP_ORIGIN} `,
  `\t${HTTP_ORIGIN}`,
  'http://local\nhost:3000',
];

const INITIAL_SIGINT_LISTENERS = process.listenerCount('SIGINT');
const INITIAL_SIGTERM_LISTENERS = process.listenerCount('SIGTERM');

interface CapturedOutput {
  text: string;
  write(text: string): void;
}

function makeOutput(): CapturedOutput {
  return {
    text: '',
    write(text: string) {
      this.text += text;
    },
  };
}

interface HttpResult {
  status: number;
  headers: IncomingMessage['headers'];
  body: string;
}

function send(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

const cleanups: (() => Promise<unknown> | void)[] = [];
const signalEmitters: EventEmitter[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  for (const emitter of signalEmitters.splice(0)) {
    expect(emitter.eventNames()).toEqual([]);
  }
  expect(process.listenerCount('SIGINT')).toBe(INITIAL_SIGINT_LISTENERS);
  expect(process.listenerCount('SIGTERM')).toBe(INITIAL_SIGTERM_LISTENERS);
});

async function startFactory(options?: ApiServerOptions) {
  const server = options === undefined ? createApiServer() : createApiServer(options);
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected TCP address');
  }
  return { server, port: address.port };
}

function launchRun(env: Environment) {
  const signals = new EventEmitter();
  signalEmitters.push(signals);
  const stdout = makeOutput();
  const stderr = makeOutput();
  const exitCode = runServer({ env, signals, stdout, stderr });
  cleanups.push(async () => {
    signals.emit('SIGTERM');
    await exitCode;
  });
  return { signals, stdout, stderr, exitCode };
}

async function startRun(extraEnv: Environment = {}) {
  const launched = launchRun({ API_PORT: '0', ...extraEnv });
  await vi.waitFor(() => expect(launched.stdout.text).toContain('\n'), {
    interval: 5,
    timeout: 2_000,
  });
  const match = /^Listening on http:\/\/127\.0\.0\.1:([1-9][0-9]*)\n$/.exec(launched.stdout.text);
  if (!match?.[1]) {
    throw new Error(`Unexpected start line: ${launched.stdout.text}`);
  }
  return { ...launched, port: Number(match[1]) };
}

async function rawHead(port: number, origin: string): Promise<string> {
  const socket: Socket = connectSocket(port, '127.0.0.1');
  cleanups.push(() => void socket.destroy());
  const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
  let received = '';
  socket.setEncoding('latin1');
  socket.on('data', (chunk) => {
    received += String(chunk);
  });
  await once(socket, 'connect');
  socket.on('error', () => undefined);
  socket.write(
    `HEAD /v1/health HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: ${origin}\r\nConnection: close\r\n\r\n`,
  );
  await closed;
  return received;
}

function expectK(result: HttpResult, method: 'GET' | 'HEAD'): void {
  expect(result.status).toBe(200);
  expect(result.headers['content-type']).toBe('application/json');
  expect(result.headers['cache-control']).toBe('no-store');
  expect(result.headers['content-length']).toBe(String(Buffer.byteLength(HEALTH_BODY)));
  expect(result.body).toBe(method === 'HEAD' ? '' : HEALTH_BODY);
}

function expectCorsHeaders(result: HttpResult, a: string, matched: boolean): void {
  expect(result.headers['vary']).toBe('Origin');
  if (matched) {
    expect(result.headers['access-control-allow-origin']).toBe(a);
  } else {
    expect(result.headers['access-control-allow-origin']).toBeUndefined();
  }
  expect(result.headers['access-control-allow-credentials']).toBeUndefined();
  expect(result.headers['access-control-expose-headers']).toBeUndefined();
  if (result.status !== 204) {
    expect(result.headers['access-control-allow-methods']).toBeUndefined();
    expect(result.headers['access-control-allow-headers']).toBeUndefined();
  }
  expect(result.headers['access-control-max-age']).toBeUndefined();
}

function expect405(result: HttpResult): void {
  expect(result.status).toBe(405);
  expect(result.headers['allow']).toBe('GET, HEAD');
  expect(result.body).toBe('');
}

function captureError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('settings', () => {
  it('omits corsOrigin when unset or empty and normalizes valid API_CORS_ORIGIN values', () => {
    expect(readSettings({})).toStrictEqual({ host: '127.0.0.1', port: 4000 });
    expect(readSettings({ API_CORS_ORIGIN: '' })).toStrictEqual({
      host: '127.0.0.1',
      port: 4000,
    });

    const validCases = [
      ['http://localhost:3000', 'http://localhost:3000'],
      ['http://localhost:3000/', 'http://localhost:3000'],
      ['HTTP://LOCALHOST:3000', 'http://localhost:3000'],
      ['https://app.example.com:443', 'https://app.example.com'],
      ['https://app.example.com:8443', 'https://app.example.com:8443'],
      ['http://[::1]:3000', 'http://[::1]:3000'],
    ] as const;

    for (const [input, expected] of validCases) {
      expect(readSettings({ API_CORS_ORIGIN: input })).toStrictEqual({
        host: '127.0.0.1',
        port: 4000,
        corsOrigin: expected,
      });
    }
  });

  it.each(INVALID_ORIGINS)(
    'throws invalid_cors_origin for %j and lets invalid_port win',
    (value) => {
      const error = captureError(() => readSettings({ API_CORS_ORIGIN: value }));
      expect(error).toBeInstanceOf(NotNoteError);
      expect(error).toMatchObject({ code: 'invalid_cors_origin', message: CORS_MESSAGE });

      const portError = captureError(() =>
        readSettings({ API_PORT: 'abc', API_CORS_ORIGIN: value }),
      );
      expect(portError).toBeInstanceOf(NotNoteError);
      expect(portError).toMatchObject({ code: 'invalid_port', message: PORT_MESSAGE });
    },
  );

  it.each(INVALID_ORIGINS)(
    'runServer exits 1 with exact stderr and no listen or signal listeners for %j',
    async (value) => {
      const listen = vi.spyOn(Server.prototype, 'listen');
      const { signals, stdout, stderr, exitCode } = launchRun({
        API_PORT: '0',
        API_CORS_ORIGIN: value,
      });

      await vi.waitFor(() => expect(stderr.text).toBe(`${CORS_MESSAGE}\n`), {
        timeout: 500,
        interval: 10,
      });
      expect(await exitCode).toBe(1);
      expect(stdout.text).toBe('');
      expect(listen).not.toHaveBeenCalled();
      expect(signals.eventNames()).toEqual([]);
    },
  );
});

describe('CORS-on requests', () => {
  it.each(ORIGINS)('answers matched GET, query GET and HEAD for %s', async (a) => {
    const { port } = await startFactory({ corsOrigin: a });

    const get = await send(port, 'GET', '/v1/health', { origin: a });
    expectK(get, 'GET');
    expectCorsHeaders(get, a, true);

    const probe = await send(port, 'GET', '/v1/health?probe=1', { origin: a });
    expectK(probe, 'GET');
    expectCorsHeaders(probe, a, true);

    const head = await send(port, 'HEAD', '/v1/health', { origin: a });
    expectK(head, 'HEAD');
    expectCorsHeaders(head, a, true);

    const raw = await rawHead(port, a);
    expect(raw.startsWith('HTTP/1.1 200 OK\r\n')).toBe(true);
    expect(raw.endsWith('\r\n\r\n')).toBe(true);
  });

  it.each(ORIGINS)(
    'answers allowed GET and HEAD preflights with 204 and fixed headers for %s',
    async (a) => {
      const { port } = await startFactory({ corsOrigin: a });

      for (const path of ['/v1/health', '/v1/health?x=1']) {
        for (const requestMethod of ['GET', 'HEAD']) {
          for (const requestHeaders of [
            undefined,
            'authorization,content-type',
            'Authorization,Content-Type',
            'x-trace',
          ]) {
            const result = await send(port, 'OPTIONS', path, {
              origin: a,
              'access-control-request-method': requestMethod,
              ...(requestHeaders === undefined
                ? {}
                : { 'access-control-request-headers': requestHeaders }),
            });
            expect(result.status).toBe(204);
            expect(result.headers['content-length']).toBe('0');
            expect(result.body).toBe('');
            expect(result.headers['access-control-allow-methods']).toBe('GET, HEAD');
            expect(result.headers['access-control-allow-headers']).toBe(
              'authorization, content-type',
            );
            expect(result.headers['allow']).toBeUndefined();
            expectCorsHeaders(result, a, true);
          }
        }
      }
    },
  );

  it.each(ORIGINS)(
    'rejects disallowed preflight methods with 405 and non-health paths with 404 for %s',
    async (a) => {
      const { port } = await startFactory({ corsOrigin: a });

      for (const requestMethod of ['POST', 'DELETE', 'get', undefined]) {
        const result = await send(port, 'OPTIONS', '/v1/health', {
          origin: a,
          ...(requestMethod === undefined
            ? {}
            : { 'access-control-request-method': requestMethod }),
        });
        expect405(result);
        expectCorsHeaders(result, a, true);
      }

      for (const path of ['/', '/v1/health/', '//', '/v1/unknown']) {
        const result = await send(port, 'OPTIONS', path, {
          origin: a,
          'access-control-request-method': 'GET',
        });
        expect(result.status).toBe(404);
        expect(result.body).toBe('');
        expect(result.headers['allow']).toBeUndefined();
        expectCorsHeaders(result, a, true);
      }

      const healthy = await send(port, 'GET', '/v1/health');
      expectK(healthy, 'GET');
      expectCorsHeaders(healthy, a, false);
    },
  );

  it.each(ORIGINS)('handles unmatched and absent origins and plain POST for %s', async (a) => {
    const { port } = await startFactory({ corsOrigin: a });
    const nonMatching: (string | undefined)[] = [
      undefined,
      'null',
      'https://other.example',
      `${a}/`,
      a === HTTP_ORIGIN ? 'http://localhost:3001' : 'https://app.example.com:8444',
    ];

    for (const origin of nonMatching) {
      const originHeader = origin === undefined ? {} : { origin };

      const get = await send(port, 'GET', '/v1/health', originHeader);
      expectK(get, 'GET');
      expectCorsHeaders(get, a, false);

      const post = await send(port, 'POST', '/v1/health', originHeader);
      expect405(post);
      expectCorsHeaders(post, a, false);

      const preflight = await send(port, 'OPTIONS', '/v1/health', {
        ...originHeader,
        'access-control-request-method': 'GET',
      });
      expect405(preflight);
      expectCorsHeaders(preflight, a, false);

      const unknown = await send(port, 'GET', '/v1/unknown', originHeader);
      expect(unknown.status).toBe(404);
      expect(unknown.body).toBe('');
      expectCorsHeaders(unknown, a, false);
    }

    const postFromA = await send(port, 'POST', '/v1/health', { origin: a });
    expect405(postFromA);
    expectCorsHeaders(postFromA, a, true);
  });
});

describe('factory and runServer parity', () => {
  it('matches CORS-off and CORS-on factories with runServer on port 0', async () => {
    const corsOnEnv = { API_CORS_ORIGIN: HTTP_ORIGIN };
    const runOff = await startRun();
    const runOffDuplicate = await startRun();
    const runOn = await startRun(corsOnEnv);

    const factoryDefault = await startFactory();
    const factoryEmpty = await startFactory({});
    const options: ApiServerOptions = { corsOrigin: HTTP_ORIGIN };
    const factoryCors = await startFactory(options);

    const cases: {
      method: string;
      path: string;
      headers: Record<string, string>;
    }[] = [
      {
        method: 'OPTIONS',
        path: '/v1/health',
        headers: { origin: HTTP_ORIGIN, 'access-control-request-method': 'GET' },
      },
      { method: 'GET', path: '/v1/health', headers: { origin: HTTP_ORIGIN } },
      { method: 'GET', path: '/v1/health', headers: { origin: 'https://other.example' } },
      { method: 'GET', path: '/v1/health', headers: {} },
    ];

    const pairs = [
      { factoryPort: factoryDefault.port, runPort: runOff.port, corsOn: false },
      { factoryPort: factoryEmpty.port, runPort: runOffDuplicate.port, corsOn: false },
      { factoryPort: factoryCors.port, runPort: runOn.port, corsOn: true },
    ];

    for (const pair of pairs) {
      for (const c of cases) {
        const fromFactory = await send(pair.factoryPort, c.method, c.path, c.headers);
        const fromRun = await send(pair.runPort, c.method, c.path, c.headers);
        expect(fromFactory.status).toBe(fromRun.status);
        expect(fromFactory.body).toBe(fromRun.body);
        for (const name of [
          'content-type',
          'cache-control',
          'content-length',
          'allow',
          'vary',
          'access-control-allow-origin',
          'access-control-allow-methods',
          'access-control-allow-headers',
        ]) {
          expect(fromFactory.headers[name]).toEqual(fromRun.headers[name]);
        }
      }
    }

    const preflight = await send(factoryCors.port, 'OPTIONS', '/v1/health', {
      origin: HTTP_ORIGIN,
      'access-control-request-method': 'GET',
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-methods']).toBe('GET, HEAD');

    const matchedGet = await send(runOn.port, 'GET', '/v1/health', { origin: HTTP_ORIGIN });
    expect(matchedGet.headers['access-control-allow-origin']).toBe(HTTP_ORIGIN);
  });
});

describe('Guard', () => {
  it.each([
    { label: 'unset', env: {}, signal: 'SIGTERM' as const },
    { label: 'empty', env: { API_CORS_ORIGIN: '' }, signal: 'SIGTERM' as const },
    { label: 'unset SIGINT', env: {}, signal: 'SIGINT' as const },
    { label: 'empty SIGINT', env: { API_CORS_ORIGIN: '' }, signal: 'SIGINT' as const },
  ])(
    'keeps CORS off under runServer when $label and exits 0 on signal',
    async ({ env, signal }) => {
      const { port, signals, stderr, exitCode } = await startRun(env);
      const origins = [{}, { origin: HTTP_ORIGIN }, { origin: 'https://other.example' }];
      const methodHeaders = [
        {},
        { 'access-control-request-method': 'GET' },
        { 'access-control-request-method': 'POST' },
      ];

      for (const originHeader of origins) {
        const get = await send(port, 'GET', '/v1/health', originHeader);
        expectK(get, 'GET');
        const head = await send(port, 'HEAD', '/v1/health', originHeader);
        expectK(head, 'HEAD');
        const unknown = await send(port, 'GET', '/v1/unknown', originHeader);
        expect(unknown.status).toBe(404);
        expect(unknown.body).toBe('');
        const post = await send(port, 'POST', '/v1/health', originHeader);
        expect405(post);

        for (const methodHeader of methodHeaders) {
          for (const result of [
            await send(port, 'GET', '/v1/health', { ...originHeader, ...methodHeader }),
            await send(port, 'OPTIONS', '/v1/health', { ...originHeader, ...methodHeader }),
          ]) {
            expect(result.headers['vary']).toBeUndefined();
            for (const key of Object.keys(result.headers)) {
              expect(key.startsWith('access-control-')).toBe(false);
            }
          }
        }

        expect(head.headers['vary']).toBeUndefined();
        for (const result of [get, head, unknown, post]) {
          for (const key of Object.keys(result.headers)) {
            expect(key.startsWith('access-control-')).toBe(false);
          }
        }
        expect(unknown.headers['vary']).toBeUndefined();
        expect(post.headers['vary']).toBeUndefined();
      }

      signals.emit(signal);
      expect(await exitCode).toBe(0);
      expect(signals.eventNames()).toEqual([]);
      expect(stderr.text).toBe('');
    },
  );
});
