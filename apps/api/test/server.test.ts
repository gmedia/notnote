import { EventEmitter, once } from 'node:events';
import { connect as connectSocket, Server, type Socket } from 'node:net';
import { NotNoteError } from '@notnote/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { health } from '../src/index';
import { formatHostAndPort, readSettings, runServer, type Environment } from '../src/server';

const HEALTH_BODY = JSON.stringify(health());
const HALF_REQUEST = 'GET /v1/health HTTP/1.1\r\nHost: api.test\r\n';
const LONG_LIMIT_MS = 60_000;
const SHORT_LIMIT_MS = 200;
const PROMPT_MS = 2_000;

class TextOutput {
  text = '';

  write(text: string): void {
    this.text += text;
  }
}

function launch(env: Environment, stopLimitMs?: number) {
  const signals = new EventEmitter();
  const stdout = new TextOutput();
  const stderr = new TextOutput();
  const exitCode = runServer({
    env,
    signals,
    stdout,
    stderr,
    ...(stopLimitMs === undefined ? {} : { stopLimitMs }),
  });
  return { signals, stdout, stderr, exitCode };
}

const cleanups: (() => Promise<unknown> | void)[] = [];

async function start(env: Environment = {}, stopLimitMs?: number) {
  const launched = launch({ API_PORT: '0', ...env }, stopLimitMs);
  cleanups.push(() => {
    launched.signals.emit('SIGTERM');
    return launched.exitCode;
  });

  await vi.waitFor(() => expect(launched.stdout.text).toContain('\n'), { interval: 5 });
  const match = /^Listening on (http:\/\/127\.0\.0\.1:([1-9][0-9]*))\n$/.exec(launched.stdout.text);
  if (!match?.[1]) {
    throw new Error(`Unexpected start line: ${launched.stdout.text}`);
  }
  return { ...launched, url: match[1], port: Number(match[2]) };
}

async function openConnection(port: number) {
  const socket: Socket = connectSocket(port, '127.0.0.1');
  cleanups.push(() => void socket.destroy());
  const connection = { socket, received: '', isClosed: false };
  const closed = new Promise<void>((resolve) => {
    socket.on('close', () => {
      connection.isClosed = true;
      resolve();
    });
  });
  socket.setEncoding('latin1');
  socket.on('data', (chunk) => {
    connection.received += String(chunk);
  });
  await once(socket, 'connect');
  socket.on('error', () => undefined);
  return Object.assign(connection, { closed });
}

async function expectHealthy(url: string): Promise<void> {
  const response = await fetch(`${url}/v1/health`);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(HEALTH_BODY);
}

async function millisecondsUntil(promise: Promise<unknown>): Promise<number> {
  const startedAt = performance.now();
  await promise;
  return performance.now() - startedAt;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

describe('GET /v1/health', () => {
  it.each(['/v1/health', '/v1/health?', '/v1/health?probe=1&next=/a?b'])(
    'answers %s with the health payload',
    async (path) => {
      const { url } = await start();
      const response = await fetch(`${url}${path}`);

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('content-length')).toBe(String(Buffer.byteLength(HEALTH_BODY)));
      expect(await response.text()).toBe(HEALTH_BODY);
    },
  );

  it('answers HEAD with the same status and headers and no body', async () => {
    const { url, port } = await start();
    const get = await fetch(`${url}/v1/health`);
    await get.text();
    const head = await fetch(`${url}/v1/health`, { method: 'HEAD' });

    expect(head.status).toBe(get.status);
    for (const name of ['content-type', 'cache-control', 'content-length']) {
      expect(head.headers.get(name)).toBe(get.headers.get(name));
      expect(head.headers.get(name)).not.toBeNull();
    }

    const raw = await openConnection(port);
    raw.socket.write('HEAD /v1/health HTTP/1.1\r\nHost: api.test\r\nConnection: close\r\n\r\n');
    await raw.closed;
    expect(raw.received).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
    expect(raw.received.endsWith('\r\n\r\n')).toBe(true);
  });
});

describe('other requests', () => {
  it.each([
    ['GET', '/'],
    ['GET', '/v1/health/'],
    ['GET', '//'],
    ['GET', '/v1/unknown'],
    ['GET', '/?next=/v1/health'],
    ['HEAD', '/v1/unknown'],
    ['POST', '/v1/unknown'],
  ])('answers %s %s with an empty 404 and keeps running', async (method, path) => {
    const { url } = await start();
    const response = await fetch(`${url}${path}`, { method });

    expect(response.status).toBe(404);
    expect(await response.text()).toBe('');
    await expectHealthy(url);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])(
    'answers %s /v1/health with an empty 405 and keeps running',
    async (method) => {
      const { url } = await start();
      const response = await fetch(`${url}/v1/health`, {
        method,
        ...(method === 'OPTIONS' ? {} : { body: '{"status":"down"}' }),
      });

      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('GET, HEAD');
      expect(await response.text()).toBe('');
      await expectHealthy(url);
    },
  );
});

describe('settings', () => {
  it.each([
    ['not set', {}, { host: '127.0.0.1', port: 4000 }],
    ['empty', { API_HOST: '', API_PORT: '' }, { host: '127.0.0.1', port: 4000 }],
    ['replaced', { API_HOST: '0.0.0.0', API_PORT: '8080' }, { host: '0.0.0.0', port: 8080 }],
    ['at the lowest port', { API_PORT: '0' }, { host: '127.0.0.1', port: 0 }],
    ['at the highest port', { API_PORT: '65535' }, { host: '127.0.0.1', port: 65535 }],
  ])('reads variables that are %s', (_case, env, expected) => {
    expect(readSettings(env)).toEqual(expected);
  });

  it('listens on 127.0.0.1 only when API_HOST is empty, and prints the port it was given', async () => {
    const { url, port, stderr } = await start({ API_HOST: '', API_PORT: '0' });

    expect(port).toBeGreaterThan(0);
    expect(stderr.text).toBe('');
    await expectHealthy(url);
  });

  it('puts brackets around an IPv6 address', () => {
    expect(formatHostAndPort('::1', 4000)).toBe('[::1]:4000');
    expect(formatHostAndPort('127.0.0.1', 4000)).toBe('127.0.0.1:4000');
  });

  it.each(['abc', '-1', '1.5', '4e3', '0x10', '65536', ' 4000', '4000\n'])(
    'refuses API_PORT %j without listening',
    async (value) => {
      const listen = vi.spyOn(Server.prototype, 'listen');
      const { signals, stdout, stderr, exitCode } = launch({ API_PORT: value });

      expect(await exitCode).toBe(1);
      expect(stderr.text).toBe('API_PORT must be a whole number from 0 to 65535\n');
      expect(stdout.text).toBe('');
      expect(listen).not.toHaveBeenCalled();
      expect(signals.eventNames()).toEqual([]);
    },
  );

  it('reports a refused port with the code invalid_port', () => {
    let refusal: unknown;
    try {
      readSettings({ API_PORT: 'abc' });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(NotNoteError);
    expect(refusal).toMatchObject({ code: 'invalid_port' });
  });

  it('reports a port that is already in use', async () => {
    const { url, port } = await start();
    const { signals, stdout, stderr, exitCode } = launch({ API_PORT: String(port) });

    expect(await exitCode).toBe(1);
    expect(stderr.text).toBe(`Cannot listen on 127.0.0.1:${port}: EADDRINUSE\n`);
    expect(stdout.text).toBe('');
    expect(signals.eventNames()).toEqual([]);
    await expectHealthy(url);
  });
});

describe('stopping', () => {
  it.each(['SIGINT', 'SIGTERM'])('ends with exit code 0 on %s', async (signal) => {
    const { url, signals, stdout, stderr, exitCode } = await start({}, LONG_LIMIT_MS);
    await expectHealthy(url);
    signals.emit(signal);

    expect(await millisecondsUntil(exitCode)).toBeLessThan(PROMPT_MS);
    expect(await exitCode).toBe(0);
    expect(stdout.text).toBe(`Listening on ${url}\n`);
    expect(stderr.text).toBe('');
  });

  it('leaves no timer behind that would keep the process alive', async () => {
    const { signals, exitCode } = await start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    signals.emit('SIGTERM');
    expect(vi.getTimerCount()).toBe(1);

    expect(await exitCode).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('accepts no new connection after the signal', async () => {
    const { url, port, signals } = await start({}, LONG_LIMIT_MS);
    const silent = await openConnection(port);
    await expectHealthy(url);
    signals.emit('SIGTERM');

    await expect(openConnection(port)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(silent.isClosed).toBe(false);
  });

  it('is not delayed by an idle keep-alive connection', async () => {
    const { port, signals, exitCode } = await start({}, LONG_LIMIT_MS);
    const idle = await openConnection(port);
    idle.socket.write(`${HALF_REQUEST}\r\n`);
    await vi.waitFor(() => expect(idle.received).toContain(HEALTH_BODY), { interval: 5 });
    expect(idle.received.toLowerCase()).toContain('connection: keep-alive');
    expect(idle.isClosed).toBe(false);
    signals.emit('SIGTERM');

    expect(await millisecondsUntil(exitCode)).toBeLessThan(PROMPT_MS);
    expect(await exitCode).toBe(0);
  });

  it('answers a half-sent request that is completed after the signal, then ends promptly', async () => {
    const { url, port, signals, exitCode } = await start({}, LONG_LIMIT_MS);
    const late = await openConnection(port);
    late.socket.write(HALF_REQUEST);
    await expectHealthy(url);
    signals.emit('SIGTERM');
    await expect(openConnection(port)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    late.socket.write('\r\n');

    expect(await millisecondsUntil(exitCode)).toBeLessThan(PROMPT_MS);
    expect(await exitCode).toBe(0);
    await late.closed;
    expect(late.received).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
    expect(late.received.toLowerCase()).toContain('connection: close');
    expect(late.received.endsWith(HEALTH_BODY)).toBe(true);
  });

  it.each([
    ['a silent connection', ''],
    ['an unfinished request', HALF_REQUEST],
  ])('closes %s when the limit is reached', async (_case, sent) => {
    const { url, port, signals, exitCode } = await start({}, SHORT_LIMIT_MS);
    const stuck = await openConnection(port);
    stuck.socket.write(sent);
    await expectHealthy(url);
    signals.emit('SIGTERM');

    const elapsed = await millisecondsUntil(exitCode);
    expect(elapsed).toBeGreaterThan(SHORT_LIMIT_MS - 20);
    expect(elapsed).toBeLessThan(PROMPT_MS);
    expect(await exitCode).toBe(0);
    await stuck.closed;
    expect(stuck.received).toBe('');
  });

  it('waits five seconds by default', async () => {
    const { url, port, signals, exitCode } = await start();
    const silent = await openConnection(port);
    const late = await openConnection(port);
    late.socket.write(HALF_REQUEST);
    await expectHealthy(url);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    signals.emit('SIGTERM');

    await vi.advanceTimersByTimeAsync(4_999);
    late.socket.write('\r\n');
    await late.closed;
    expect(late.received).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
    expect(silent.isClosed).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await exitCode).toBe(0);
    await silent.closed;
  });

  it.each(['SIGINT', 'SIGTERM'])('leaves no signal handler behind after %s', async (signal) => {
    const { url, port, signals } = await start({}, LONG_LIMIT_MS);
    const silent = await openConnection(port);
    await expectHealthy(url);
    expect(signals.listenerCount('SIGINT')).toBe(1);
    expect(signals.listenerCount('SIGTERM')).toBe(1);
    signals.emit(signal);

    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
    expect(silent.isClosed).toBe(false);
  });
});
