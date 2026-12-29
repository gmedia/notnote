import { getEventListeners } from 'node:events';
import { NotNoteError } from '@notnote/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, NotNoteHttpError, type SdkOptions, type SdkRequestInit } from '../src/index';

const BASE_URL = 'https://notnote.example';
const MAX_LARGE_RUN_MS = 6_000;
const MAX_SCALING_RATIO = 40;

interface Outcome {
  state: 'pending' | 'resolved' | 'rejected';
  value?: unknown;
}

function clientWith(options: Partial<SdkOptions>) {
  return createClient({ baseUrl: BASE_URL, ...options });
}

function clientAnswering(body: string | null, status: number) {
  return clientWith({ fetchImpl: async () => new Response(body, { status }) });
}

function observe(promise: Promise<unknown>): Outcome {
  const outcome: Outcome = { state: 'pending' };
  promise.then(
    (value) => Object.assign(outcome, { state: 'resolved', value }),
    (error: unknown) => Object.assign(outcome, { state: 'rejected', value: error }),
  );
  return outcome;
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  const outcome = observe(promise);
  await promise.catch(() => undefined);
  expect(outcome.state).toBe('rejected');
  return outcome.value;
}

function errorFrom(options: Partial<SdkOptions>): NotNoteError {
  try {
    clientWith(options);
  } catch (error) {
    if (error instanceof NotNoteError) {
      return error;
    }
    throw error;
  }
  throw new Error('createClient did not throw');
}

function onAbort(init: RequestInit | undefined, listener: (reason: unknown) => void): void {
  const signal = init?.signal;
  signal?.addEventListener('abort', () => listener(signal.reason));
}

const neverAnswers: typeof fetch = (_input, init) =>
  new Promise((_resolve, reject) => onAbort(init, reject));

const answersLate: typeof fetch = () =>
  new Promise((resolve) => setTimeout(() => resolve(new Response('{}')), 3_000));

function streams(status: number, finishAfterMs?: number): typeof fetch {
  return async (_input, init) => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        let open = true;
        controller.enqueue(encoder.encode('{"ok":'));
        onAbort(init, (reason) => {
          if (open) {
            open = false;
            controller.error(reason || new DOMException('Aborted', 'AbortError'));
          }
        });
        if (finishAfterMs !== undefined) {
          setTimeout(() => {
            if (open) {
              open = false;
              controller.enqueue(encoder.encode('false}'));
              controller.close();
            }
          }, finishAfterMs);
        }
      },
    });
    return new Response(body, { status });
  };
}

describe('sdk client', () => {
  it('normalizes a trailing slash', () => {
    expect(createClient({ baseUrl: 'https://notnote.example/' }).baseUrl).toBe(
      'https://notnote.example',
    );
  });

  it('rejects a relative base url', () => {
    expect(() => createClient({ baseUrl: '/api' })).toThrow(/http/);
  });

  it('attaches the bearer token', async () => {
    let authorization: string | null = null;
    const client = createClient({
      baseUrl: 'https://notnote.example',
      token: 'test-token',
      fetchImpl: async (_input, init) => {
        authorization = new Headers(init?.headers).get('authorization');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    await expect(client.request('/v1/health')).resolves.toEqual({ ok: true });
    expect(authorization).toBe('Bearer test-token');
  });
});

describe('sdk options', () => {
  it.each([
    ['a line break inside', 'test\ntoken'],
    ['a control character', 'test\x01token'],
    ['a delete character', 'test\x7ftoken'],
    ['a character above 255', 'test…token'],
  ])('refuses a token with %s without quoting it', (_name, token) => {
    const error = errorFrom({ token });

    expect(error.code).toBe('invalid_token');
    expect('cause' in error).toBe(false);
    expect(error.message).not.toContain(token);
  });

  it('keeps accepting a token with a trailing line break', async () => {
    let authorization: string | null = null;
    const client = clientWith({
      token: 'test-token\n',
      fetchImpl: async (_input, init) => {
        authorization = new Headers(init?.headers).get('authorization');
        return new Response('{}');
      },
    });

    await client.request('/v1/health');
    expect(authorization).toBe('Bearer test-token');
  });

  it.each([
    ['a bad port', 'https://notnote.example:99999'],
    ['a trailing space', 'https://notnote.example '],
    ['a username', 'https://test-user@notnote.example'],
    ['a username and password', 'https://test-user:test-password@notnote.example'],
  ])('refuses a base url with %s without quoting it', (_name, baseUrl) => {
    const error = errorFrom({ baseUrl });

    expect(error.code).toBe('invalid_base_url');
    expect('cause' in error).toBe(false);
    expect(error.message).not.toMatch(/notnote\.example|test-user|test-password/);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, null])(
    'refuses %s as timeoutMs',
    (timeoutMs) => {
      const error = errorFrom({ timeoutMs: timeoutMs as number });

      expect(error.code).toBe('invalid_timeout');
      expect('cause' in error).toBe(false);
    },
  );

  it.each([1, 2_147_483_647])('accepts %s as timeoutMs', (timeoutMs) => {
    expect(() => clientWith({ timeoutMs })).not.toThrow();
  });
});

describe('sdk request url', () => {
  async function requestedUrl(path: string): Promise<string> {
    let url = '';
    const client = clientWith({
      fetchImpl: async (input) => {
        url = String(input);
        return new Response('{}');
      },
    });
    await client.request(path);
    return url;
  }

  it('adds a missing leading slash', async () => {
    expect(await requestedUrl('/v1/health')).toBe('https://notnote.example/v1/health');
    expect(await requestedUrl('v1/health')).toBe('https://notnote.example/v1/health');
  });

  it('keeps a path that looks like a host on the configured host', async () => {
    expect(new URL(await requestedUrl('@evil.example/x')).host).toBe('notnote.example');
  });
});

describe('sdk responses', () => {
  it.each([
    [204, 'GET'],
    [205, 'POST'],
    [200, 'HEAD'],
    [200, 'head'],
  ])('resolves a %s to %s with undefined', async (status, method) => {
    const client = clientAnswering(null, status);

    await expect(client.request<void>('/v1/pages', { method })).resolves.toBeUndefined();
  });

  it.each([
    ['an empty 200', 200, null],
    ['an empty 202', 202, null],
    ['an HTML page', 200, '<!doctype html><title>Sign in</title>'],
  ])('rejects %s as invalid_response', async (_name, status, body) => {
    const error = await rejectionOf(clientAnswering(body, status).request('/v1/pages'));

    expect(error).toBeInstanceOf(NotNoteError);
    expect(error).toMatchObject({ code: 'invalid_response' });
    expect(error).toHaveProperty('cause', expect.any(SyntaxError));
  });

  it('treats a JSON null as data', async () => {
    await expect(clientAnswering('null', 200).request('/v1/pages')).resolves.toBeNull();
  });

  it.each([404, 500])('rejects a %s with its status and response', async (status) => {
    const response = new Response('{"reason":"test"}', { status });
    const client = clientWith({ fetchImpl: async () => response });
    const error = await rejectionOf(client.request('/v1/pages'));

    if (!(error instanceof NotNoteHttpError)) {
      throw error;
    }
    expect(error).toBeInstanceOf(NotNoteError);
    expect(error.name).toBe('NotNoteHttpError');
    expect(error.code).toBe('http_error');
    expect(error.status).toBe(status);
    expect(error.cause).toBe(response);
    expect(error.cause.bodyUsed).toBe(false);
  });
});

describe('sdk network errors', () => {
  it('wraps a request that cannot be sent', async () => {
    const failure = new TypeError('fetch failed');
    const client = clientWith({ fetchImpl: () => Promise.reject(failure) });
    const error = await rejectionOf(client.request('/v1/pages'));

    expect(error).toBeInstanceOf(NotNoteError);
    expect(error).toMatchObject({ code: 'network_error' });
    expect(error).toHaveProperty('cause', failure);
  });

  it('wraps a request that cannot be built', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}'));
    const client = clientWith({ fetchImpl });
    const error = await rejectionOf(
      client.request('/v1/pages', { headers: { 'x-test': 'line\nbreak' } }),
    );

    expect(error).toBeInstanceOf(NotNoteError);
    expect(error).toMatchObject({ code: 'network_error' });
    expect(error).toHaveProperty('cause', expect.any(TypeError));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('wraps a connection that drops while the body is read', async () => {
    const failure = new TypeError('terminated');
    const body = new ReadableStream({ start: (controller) => controller.error(failure) });
    const client = clientWith({ fetchImpl: async () => new Response(body) });
    const error = await rejectionOf(client.request('/v1/pages'));

    expect(error).toBeInstanceOf(NotNoteError);
    expect(error).toMatchObject({ code: 'network_error' });
    expect((error as NotNoteError).cause).toBe(failure);
  });
});

describe('sdk time limit and cancelling', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['no response comes', neverAnswers],
    ['the body stalls', streams(200)],
    ['a fetchImpl that ignores the signal answers late', answersLate],
  ])('rejects with timeout when %s', async (_name, fetchImpl) => {
    const outcome = observe(clientWith({ fetchImpl, timeoutMs: 1_000 }).request('/v1/pages'));
    await vi.advanceTimersByTimeAsync(3_000);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toBeInstanceOf(NotNoteError);
    expect(outcome.value).toMatchObject({ code: 'timeout' });
    expect(outcome.value).not.toHaveProperty('cause');
  });

  it('waits 30 seconds by default', async () => {
    const outcome = observe(clientWith({ fetchImpl: neverAnswers }).request('/v1/pages'));

    await vi.advanceTimersByTimeAsync(29_999);
    expect(outcome.state).toBe('pending');

    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toMatchObject({ code: 'timeout' });
  });

  it('leaves an error body readable after the limit has passed', async () => {
    const client = clientWith({ fetchImpl: streams(500, 5_000), timeoutMs: 1_000 });
    const error = await rejectionOf(client.request('/v1/pages'));
    await vi.advanceTimersByTimeAsync(5_000);

    if (!(error instanceof NotNoteHttpError)) {
      throw error;
    }
    expect(error.status).toBe(500);
    await expect(error.cause.text()).resolves.toBe('{"ok":false}');
  });

  it('leaves an error body readable after a later caller abort', async () => {
    const caller = new AbortController();
    const client = clientWith({ fetchImpl: streams(500, 5_000) });
    const error = await rejectionOf(client.request('/v1/pages', { signal: caller.signal }));
    caller.abort(new Error('too late'));
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(((error as NotNoteError).cause as Response).text()).resolves.toBe('{"ok":false}');
  });

  it('does not send a request that is already cancelled', async () => {
    const reason = new Error('cancelled by the caller');
    const fetchImpl = vi.fn(neverAnswers);
    const signal = AbortSignal.abort(reason);
    const outcome = observe(clientWith({ fetchImpl }).request('/v1/pages', { signal }));
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome).toEqual({ state: 'rejected', value: reason });
    expect(outcome.value).toBe(reason);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['before the response', neverAnswers],
    ['while the body is read', streams(200)],
  ])("rejects with the caller's own reason %s", async (_name, fetchImpl) => {
    const reason = new Error('cancelled by the caller');
    const caller = new AbortController();
    const outcome = observe(
      clientWith({ fetchImpl }).request('/v1/pages', { signal: caller.signal }),
    );
    await vi.advanceTimersByTimeAsync(10);
    caller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toBe(reason);
  });

  it('keeps a null reason while the body is read', async () => {
    const caller = new AbortController();
    const outcome = observe(
      clientWith({ fetchImpl: streams(200) }).request('/v1/pages', { signal: caller.signal }),
    );
    await vi.advanceTimersByTimeAsync(10);
    caller.abort(null);
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome).toEqual({ state: 'rejected', value: null });
  });

  it('reports the limit when the caller aborts after it', async () => {
    const caller = new AbortController();
    const client = clientWith({ fetchImpl: answersLate, timeoutMs: 1_000 });
    const outcome = observe(client.request('/v1/pages', { signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(2_000);
    caller.abort(new Error('too late'));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toMatchObject({ code: 'timeout' });
  });

  it("reports the caller's reason when the limit passes after it", async () => {
    const reason = new Error('cancelled by the caller');
    const caller = new AbortController();
    const client = clientWith({ fetchImpl: answersLate, timeoutMs: 1_000 });
    const outcome = observe(client.request('/v1/pages', { signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(500);
    caller.abort(reason);
    await vi.advanceTimersByTimeAsync(2_500);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toBe(reason);
  });

  it.each([
    ['success', async () => new Response('{}')],
    ['an error response', async () => new Response('{}', { status: 500 })],
    ['a failed connection', () => Promise.reject(new TypeError('fetch failed'))],
  ])('leaves no timer or listener behind after %s', async (_name, fetchImpl) => {
    const { signal } = new AbortController();
    const outcome = observe(clientWith({ fetchImpl }).request('/v1/pages', { signal }));
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.state).not.toBe('pending');
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

async function sentInit(init: SdkRequestInit): Promise<RequestInit> {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}'));
  await clientWith({ fetchImpl }).request('/v1/pages', init);
  const sent = fetchImpl.mock.calls[0]?.[1];
  if (!sent) {
    throw new Error('fetchImpl did not receive an init object');
  }
  return sent;
}

async function sentRequest(init: SdkRequestInit): Promise<Request> {
  return new Request(`${BASE_URL}/v1/pages`, await sentInit(init));
}

async function refusalOf(init: SdkRequestInit): Promise<NotNoteError> {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}'));
  const error = await rejectionOf(clientWith({ fetchImpl }).request('/v1/pages', init));

  expect(fetchImpl).not.toHaveBeenCalled();
  if (!(error instanceof NotNoteError)) {
    throw error;
  }
  return error;
}

function circularValue(): object {
  const value: Record<string, unknown> = {};
  value['privateLoop'] = value;
  return value;
}

describe('sdk json bodies', () => {
  it('sends a value as JSON', async () => {
    const json = { title: 'Test', parentId: null, tags: ['a', 'b'], skipped: undefined };
    const request = await sentRequest({ method: 'POST', json });

    expect(request.method).toBe('POST');
    expect(request.headers.get('content-type')).toBe('application/json');
    await expect(request.text()).resolves.toBe('{"title":"Test","parentId":null,"tags":["a","b"]}');
  });

  it.each(['content-type', 'Content-Type', 'CONTENT-TYPE'])(
    "keeps the caller's own type set as %s",
    async (name) => {
      const request = await sentRequest({
        method: 'PATCH',
        headers: { [name]: 'application/merge-patch+json' },
        json: { title: null },
      });

      expect(request.headers.get('content-type')).toBe('application/merge-patch+json');
      await expect(request.text()).resolves.toBe('{"title":null}');
    },
  );

  it.each([
    [null, 'null'],
    [false, 'false'],
    [0, '0'],
    ['', '""'],
    [{}, '{}'],
  ])('sends %j as JSON', async (json, text) => {
    const sent = await sentInit({ method: 'POST', json });

    expect(sent.body).toBe(text);
    expect(new Headers(sent.headers).get('content-type')).toBe('application/json');
  });

  it('treats undefined as no json', async () => {
    const sent = await sentInit({ method: 'POST', json: undefined });

    expect(sent).not.toHaveProperty('body');
    expect(new Headers(sent.headers).has('content-type')).toBe(false);
  });

  it.each([null, undefined])('accepts json next to a body that is %s', async (body) => {
    const sent = await sentInit({ method: 'POST', body, json: { ok: true } } as SdkRequestInit);

    expect(sent.body).toBe('{"ok":true}');
  });

  it.each([
    ['a string', 'text'],
    ['an empty string', ''],
    ['a form', new URLSearchParams({ a: '1' })],
  ])('refuses json together with %s as body', async (_name, body) => {
    const error = await refusalOf({ method: 'POST', body, json: { ok: true } });

    expect(error.code).toBe('invalid_body');
    expect(error).not.toHaveProperty('cause');
  });

  it.each([
    ['a BigInt', { count: 987654321n }],
    ['a circular object', circularValue()],
  ])('refuses %s and keeps the original error as the cause', async (_name, json) => {
    const error = await refusalOf({ method: 'POST', json });

    expect(error.code).toBe('invalid_body');
    expect(error.cause).toBeInstanceOf(TypeError);
    expect(error.message).not.toContain((error.cause as TypeError).message);
    expect(error.message).not.toMatch(/987654321|privateLoop/);
  });

  it('refuses a value whose toJSON throws without quoting the error', async () => {
    const failure = new Error('private text');
    const json = {
      toJSON() {
        throw failure;
      },
    };
    const error = await refusalOf({ method: 'POST', json });

    expect(error.code).toBe('invalid_body');
    expect(error.cause).toBe(failure);
    expect(error.message).not.toContain('private text');
  });

  it.each([
    ['a function', function privateFunction() {}],
    ['a symbol', Symbol('privateSymbol')],
    ['a value whose toJSON returns undefined', { toJSON: () => undefined }],
  ])('refuses %s without a cause', async (_name, json) => {
    const error = await refusalOf({ method: 'POST', json });

    expect(error.code).toBe('invalid_body');
    expect(error).not.toHaveProperty('cause');
    expect(error.message).not.toMatch(/private/);
  });

  it("rejects with the caller's own reason when a cancelled request cannot be encoded", async () => {
    const reason = new Error('cancelled by the caller');
    const fetchImpl = vi.fn(neverAnswers);
    const error = await rejectionOf(
      clientWith({ fetchImpl }).request('/v1/pages', {
        method: 'POST',
        json: 1n,
        signal: AbortSignal.abort(reason),
      }),
    );

    expect(error).toBe(reason);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['a value that cannot be encoded', { json: 1n }],
    ['json together with a body', { json: {}, body: 'text' }],
  ])('leaves no timer or listener behind after refusing %s', async (_name, init) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { signal } = new AbortController();
      const error = await refusalOf({ method: 'POST', signal, ...init });

      expect(error.code).toBe('invalid_body');
      expect(getEventListeners(signal, 'abort')).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([{ ok: true }, undefined])('keeps the json key %j away from fetchImpl', async (json) => {
    expect(await sentInit({ method: 'POST', json })).not.toHaveProperty('json');
  });

  it.each([
    ['a plain object', { 'x-test': 'kept' }],
    ['a Headers object', new Headers({ 'x-test': 'kept' })],
  ])("does not change the caller's init with headers in %s", async (_name, headers) => {
    const json = { ok: true };
    const init = { method: 'POST', headers, json };
    const sent = await sentInit(init);

    expect(sent.body).toBe('{"ok":true}');
    expect(new Headers(sent.headers).get('x-test')).toBe('kept');
    expect(Object.keys(init)).toEqual(['method', 'headers', 'json']);
    expect(init.headers).toBe(headers);
    expect(init.json).toBe(json);
    expect([...new Headers(headers)]).toEqual([['x-test', 'kept']]);
  });
});

describe('sdk requests without json', () => {
  it.each([
    ['a string', 'text', 'text/plain;charset=UTF-8'],
    ['a form', new URLSearchParams({ a: '1' }), 'application/x-www-form-urlencoded;charset=UTF-8'],
  ])('leaves the type of %s body to the platform', async (_name, body, type) => {
    const request = await sentRequest({ method: 'POST', body });

    expect(request.headers.get('content-type')).toBe(type);
    await expect(request.text()).resolves.toBe(String(body));
  });

  it('accepts a Request as init', async () => {
    const init = new Request(BASE_URL, { method: 'POST', headers: { 'x-test': 'kept' } });
    const sent = await sentInit(init);

    expect(new Headers(sent.headers).get('x-test')).toBe('kept');
    expect(sent).not.toHaveProperty('body');
  });
});

const HEALTH_PAYLOAD = { status: 'ok', service: 'notnote-api', version: 'v1' } as const;

describe('sdk health request', () => {
  it('sends one GET to /v1/health with no auth, body, or content type', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(HEALTH_PAYLOAD)));
    const client = clientWith({ fetchImpl });

    await expect(client.health()).resolves.toEqual(HEALTH_PAYLOAD);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [input, init] = fetchImpl.mock.calls[0] ?? [];
    if (!init) {
      throw new Error('fetchImpl did not receive an init object');
    }
    expect(String(input)).toBe(`${BASE_URL}/v1/health`);
    expect(init).not.toHaveProperty('method');
    expect(init).not.toHaveProperty('body');
    const request = new Request(String(input), init);
    expect(request.method).toBe('GET');
    expect(request.headers.get('accept')).toBe('application/json');
    expect(request.headers.has('authorization')).toBe(false);
    expect(request.headers.has('content-type')).toBe(false);
    expect(request.body).toBeNull();
  });

  it('attaches the bearer token to health when configured', async () => {
    let authorization: string | null = null;
    let accept: string | null = null;
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      const headers = new Headers(init?.headers);
      authorization = headers.get('authorization');
      accept = headers.get('accept');
      return new Response(JSON.stringify(HEALTH_PAYLOAD));
    });
    const client = clientWith({ token: 'test-token', fetchImpl });

    await expect(client.health()).resolves.toEqual(HEALTH_PAYLOAD);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(authorization).toBe('Bearer test-token');
    expect(accept).toBe('application/json');
  });
});

describe('sdk health signals and timeout', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects a pre-aborted health call without calling fetchImpl', async () => {
    const reason = new Error('cancelled by the caller');
    const fetchImpl = vi.fn(neverAnswers);
    const client = clientWith({ fetchImpl });
    const error = await rejectionOf(client.health({ signal: AbortSignal.abort(reason) }));

    expect(error).toBe(reason);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['before the response', neverAnswers],
    ['while the body is read', streams(200)],
  ])("rejects health with the caller's own reason %s", async (_name, fetchImpl) => {
    const reason = new Error('cancelled by the caller');
    const caller = new AbortController();
    const outcome = observe(clientWith({ fetchImpl }).health({ signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(10);
    caller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toBe(reason);
  });

  it('rejects health with timeout when the request does not finish', async () => {
    const outcome = observe(clientWith({ fetchImpl: neverAnswers, timeoutMs: 1_000 }).health());
    await vi.advanceTimersByTimeAsync(3_000);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toBeInstanceOf(NotNoteError);
    expect(outcome.value).toMatchObject({ code: 'timeout' });
    expect(outcome.value).not.toHaveProperty('cause');
  });

  it('resolves health with a null signal', async () => {
    const client = clientAnswering(JSON.stringify(HEALTH_PAYLOAD), 200);

    await expect(client.health({ signal: null })).resolves.toEqual(HEALTH_PAYLOAD);
  });
});

describe('sdk health errors', () => {
  it.each([404, 500])('rejects health %s with an unread response', async (status) => {
    const response = new Response('{"reason":"test"}', { status });
    const client = clientWith({ fetchImpl: async () => response });
    const error = await rejectionOf(client.health());

    if (!(error instanceof NotNoteHttpError)) {
      throw error;
    }
    expect(error).toBeInstanceOf(NotNoteError);
    expect(error.name).toBe('NotNoteHttpError');
    expect(error.code).toBe('http_error');
    expect(error.status).toBe(status);
    expect(error.cause).toBe(response);
    expect(error.cause.bodyUsed).toBe(false);
  });

  it('rejects health with invalid_response for invalid JSON', async () => {
    const error = await rejectionOf(clientAnswering('not json', 200).health());

    expect(error).toBeInstanceOf(NotNoteError);
    expect(error).toMatchObject({ code: 'invalid_response' });
    expect(error).toHaveProperty('cause', expect.any(SyntaxError));
  });

  it('rejects health with network_error when fetch fails', async () => {
    const failure = new TypeError('fetch failed');
    const client = clientWith({ fetchImpl: () => Promise.reject(failure) });
    const error = await rejectionOf(client.health());

    expect(error).toBeInstanceOf(NotNoteError);
    expect(error).toMatchObject({ code: 'network_error' });
    expect(error).toHaveProperty('cause', failure);
  });
});

describe('sdk health client method', () => {
  it('works when destructured and leaves baseUrl and request unchanged', async () => {
    const requested: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      requested.push(String(input));
      return new Response(JSON.stringify(HEALTH_PAYLOAD), { status: 200 });
    });
    const client = clientWith({ fetchImpl });
    const baseUrl = client.baseUrl;
    const request = client.request;

    const { health } = client;
    await expect(health()).resolves.toEqual(HEALTH_PAYLOAD);

    expect(client.baseUrl).toBe(baseUrl);
    expect(client.request).toBe(request);
    await expect(client.request('/v1/pages')).resolves.toEqual(HEALTH_PAYLOAD);
    expect(requested).toEqual([`${BASE_URL}/v1/health`, `${BASE_URL}/v1/pages`]);
  });
});

describe('sdk health response shape', () => {
  it('resolves JSON with extra fields as returned', async () => {
    const body = {
      status: 'ok',
      service: 'notnote-api',
      version: 'v1',
      extra: { nested: true },
      count: 2,
    };

    await expect(clientAnswering(JSON.stringify(body), 200).health()).resolves.toEqual(body);
  });

  it('resolves missing or non-ok fields as returned', async () => {
    const body = { status: 'degraded', service: 'notnote-api' };

    await expect(clientAnswering(JSON.stringify(body), 200).health()).resolves.toEqual(body);
  });
});

const RETRY_START = Date.UTC(2026, 11, 25, 8, 0, 0);

function replies(status: number, headers: Record<string, string> = {}): typeof fetch {
  return async () => new Response('{"reason":"test"}', { status, headers });
}

const succeeds: typeof fetch = async () => new Response('{"ok":true}');

const refusesConnection: typeof fetch = () => Promise.reject(new TypeError('fetch failed'));

const breaksOff: typeof fetch = async () =>
  new Response(
    new ReadableStream({ start: (controller) => controller.error(new TypeError('terminated')) }),
  );

const hangsUntilAborted: typeof fetch = (_input, init) =>
  new Promise((_resolve, reject) => {
    const signal = init?.signal;
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

function inTurn(first: typeof fetch, ...others: (typeof fetch)[]) {
  const all = [first, ...others];
  const times: number[] = [];
  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const answer = all[Math.min(times.length, all.length - 1)] ?? first;
    times.push(Date.now() - RETRY_START);
    return answer(input, init);
  });
  return { fetchImpl, times };
}

function useRetryClock(): void {
  beforeEach(() => {
    vi.useFakeTimers({
      now: RETRY_START,
      toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'],
    });
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });
}

describe('sdk maxRetries option', () => {
  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null, '3'])(
    'refuses %j as maxRetries',
    (maxRetries) => {
      const error = errorFrom({ maxRetries: maxRetries as number });

      expect(error.code).toBe('invalid_max_retries');
      expect('cause' in error).toBe(false);
    },
  );

  it.each([0, 3, 1_000_000])('guard: accepts %s as maxRetries', (maxRetries) => {
    expect(() => clientWith({ maxRetries })).not.toThrow();
  });
});

describe('sdk retried failures', () => {
  useRetryClock();

  it.each([
    ['a 503 without the option', replies(503), {}, 'http_error'],
    ['a network error without the option', refusesConnection, {}, 'network_error'],
    ['a 503 with maxRetries 0', replies(503), { maxRetries: 0 }, 'http_error'],
  ])('guard: sends one request after %s', async (_name, reply, options, code) => {
    const { fetchImpl } = inTurn(reply);
    const outcome = observe(clientWith({ fetchImpl, ...options }).request('/v1/pages'));
    await vi.advanceTimersByTimeAsync(30_000);

    expect(outcome.value).toMatchObject({ code });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a 429', replies(429)],
    ['a 500', replies(500)],
    ['a 502', replies(502)],
    ['a 503', replies(503)],
    ['a 504', replies(504)],
    ['a refused connection', refusesConnection],
    ['a body that breaks off', breaksOff],
  ])('repeats a read after %s', async (_name, reply) => {
    const { fetchImpl, times } = inTurn(reply, succeeds);
    const outcome = observe(clientWith({ fetchImpl, maxRetries: 1 }).request('/v1/pages'));
    await vi.advanceTimersByTimeAsync(30_000);

    expect(outcome).toEqual({ state: 'resolved', value: { ok: true } });
    expect(times).toEqual([0, 500]);
  });

  it.each([
    ['a 400', replies(400), 'http_error'],
    ['a 404', replies(404), 'http_error'],
    ['a 408', replies(408), 'http_error'],
    ['a 501', replies(501), 'http_error'],
    ['a timeout', hangsUntilAborted, 'timeout'],
    ['invalid JSON', async () => new Response('not json'), 'invalid_response'],
  ])('guard: does not repeat a read after %s', async (_name, reply, code) => {
    const { fetchImpl } = inTurn(reply);
    const outcome = observe(clientWith({ fetchImpl, maxRetries: 3 }).request('/v1/pages'));
    await vi.advanceTimersByTimeAsync(30_000);

    expect(outcome.value).toMatchObject({ code });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('sdk retried requests', () => {
  useRetryClock();

  it.each([
    [{}, { ok: true }],
    [{ method: 'GET' }, { ok: true }],
    [{ method: 'get' }, { ok: true }],
    [{ method: 'GET', body: null, json: undefined }, { ok: true }],
    [{ method: 'HEAD' }, undefined],
    [{ method: 'head' }, undefined],
  ])('repeats %j', async (init, value) => {
    const { fetchImpl } = inTurn(replies(503), succeeds);
    const outcome = observe(clientWith({ fetchImpl, maxRetries: 3 }).request('/v1/pages', init));
    await vi.advanceTimersByTimeAsync(30_000);

    expect(outcome).toEqual({ state: 'resolved', value });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('repeats health', async () => {
    const { fetchImpl } = inTurn(refusesConnection, async () => Response.json(HEALTH_PAYLOAD));
    const outcome = observe(clientWith({ fetchImpl, maxRetries: 3 }).health());
    await vi.advanceTimersByTimeAsync(30_000);

    expect(outcome).toEqual({ state: 'resolved', value: HEALTH_PAYLOAD });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['POST', { method: 'POST' }],
    ['post', { method: 'post' }],
    ['PUT', { method: 'PUT' }],
    ['PATCH', { method: 'PATCH' }],
    ['DELETE', { method: 'DELETE' }],
    ['a GET with a body', { method: 'GET', body: 'text' }],
    ['a GET with an empty body', { body: '' }],
    ['a GET with json', { json: { ok: true } }],
    ['a GET with a json null', { json: null }],
    ['a POST Request as init', new Request(BASE_URL, { method: 'POST' })],
  ])('guard: sends %s once', async (_name, init) => {
    const { fetchImpl } = inTurn(replies(503));
    const outcome = observe(clientWith({ fetchImpl, maxRetries: 3 }).request('/v1/pages', init));
    await vi.advanceTimersByTimeAsync(30_000);

    expect(outcome.value).toMatchObject({ code: 'http_error' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('guard: rejects a null method with network_error after one request', async () => {
    const { fetchImpl } = inTurn(succeeds);
    const init = { method: null } as unknown as SdkRequestInit;
    const outcome = observe(clientWith({ fetchImpl, maxRetries: 3 }).request('/v1/pages', init));
    await vi.advanceTimersByTimeAsync(30_000);

    expect(outcome.value).toMatchObject({ code: 'network_error' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('sends the same url, method, and headers every time', async () => {
    const sent: unknown[] = [];
    const callerHeaders: Record<string, string> = { 'x-test': 'kept' };
    const fetchImpl: typeof fetch = async (input, init) => {
      const headers = init?.headers as Headers;
      sent.push([String(input), init?.method, Object.fromEntries(headers)]);
      headers.set('x-trace', String(sent.length));
      headers.delete('authorization');
      callerHeaders['x-test'] = 'changed';
      return new Response(null, { status: 503 });
    };
    const client = clientWith({ fetchImpl, token: 'test-token', maxRetries: 2 });
    const outcome = observe(client.request('v1/pages', { method: 'get', headers: callerHeaders }));
    await vi.advanceTimersByTimeAsync(30_000);

    const headers = {
      accept: 'application/json',
      authorization: 'Bearer test-token',
      'x-test': 'kept',
    };
    const expected = [`${BASE_URL}/v1/pages`, 'get', headers];
    expect(outcome.state).toBe('rejected');
    expect(sent).toEqual([expected, expected, expected]);
  });

  it('guard: rejects headers that cannot be built at once', async () => {
    const { fetchImpl } = inTurn(succeeds);
    const outcome = observe(
      clientWith({ fetchImpl, maxRetries: 3 }).request('/v1/pages', {
        headers: { 'x-test': 'line\nbreak' },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.value).toMatchObject({ code: 'network_error' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('sdk retry waits', () => {
  useRetryClock();

  async function attemptTimes(reply: typeof fetch, options: Partial<SdkOptions>) {
    const { fetchImpl, times } = inTurn(reply);
    const outcome = observe(clientWith({ fetchImpl, ...options }).request('/v1/pages'));
    await vi.advanceTimersByTimeAsync(options.timeoutMs ?? 30_000);
    expect(outcome.state).toBe('rejected');
    return times;
  }

  it('doubles the wait before every retry', async () => {
    expect(await attemptTimes(replies(503), { maxRetries: 3 })).toEqual([0, 500, 1_500, 3_500]);
  });

  it('shortens every wait by its own random part', async () => {
    vi.mocked(Math.random).mockReturnValueOnce(0.4).mockReturnValueOnce(0.8);

    expect(await attemptTimes(refusesConnection, { maxRetries: 3 })).toEqual([
      0, 450, 1_250, 3_250,
    ]);
  });

  it('never waits longer than 8 seconds by itself', async () => {
    const times = await attemptTimes(replies(503), { maxRetries: 7, timeoutMs: 60_000 });

    expect(times).toEqual([0, 500, 1_500, 3_500, 7_500, 15_500, 23_500, 31_500]);
  });

  it.each([429, 500, 502, 503, 504])(
    'waits as long as Retry-After asks on a %s',
    async (status) => {
      vi.mocked(Math.random).mockReturnValue(0.4);

      expect(
        await attemptTimes(replies(status, { 'retry-after': '2' }), { maxRetries: 2 }),
      ).toEqual([0, 2_000, 4_000]);
    },
  );

  it.each([
    ['UTC', 'Fri, 25 Dec 2026 08:00:03 GMT'],
    ['UTC', 'Friday, 25-Dec-26 08:00:03 GMT'],
    ['UTC', 'Fri Dec 25 08:00:03 2026'],
    ['Asia/Jakarta', 'Fri Dec 25 08:00:03 2026'],
    ['America/New_York', 'Fri Dec 25 08:00:03 2026'],
  ])('in %s waits until the Retry-After date %s', async (zone, date) => {
    vi.stubEnv('TZ', zone);
    expect(new Date().getTimezoneOffset() === 0).toBe(zone === 'UTC');

    expect(await attemptTimes(replies(503, { 'retry-after': date }), { maxRetries: 1 })).toEqual([
      0, 3_000,
    ]);
  });

  it.each([
    '0',
    '-1',
    '1.5',
    '3000.5',
    'soon',
    'soon 2099',
    '5, 10',
    'Mon nonsense',
    'Fri, 25 Dec 2026 07:59:00 GMT',
  ])('keeps the backoff for Retry-After: %s', async (value) => {
    expect(await attemptTimes(replies(503, { 'retry-after': value }), { maxRetries: 1 })).toEqual([
      0, 500,
    ]);
  });

  it('keeps the backoff when Retry-After is shorter', async () => {
    const reply = replies(503, { 'retry-after': '1' });

    expect(await attemptTimes(reply, { maxRetries: 3 })).toEqual([0, 1_000, 2_000, 4_000]);
  });
});

describe('sdk retries and the time limit', () => {
  useRetryClock();

  it.each(['120', '9'.repeat(400), 'Fri, 25 Dec 2026 08:02:00 GMT'])(
    'rejects at once when Retry-After: %s does not fit',
    async (value) => {
      const last = new Response('{"reason":"last"}', {
        status: 429,
        headers: { 'retry-after': value },
      });
      const { fetchImpl, times } = inTurn(replies(503), async () => last);
      const outcome = observe(clientWith({ fetchImpl, maxRetries: 3 }).request('/v1/pages'));
      await vi.advanceTimersByTimeAsync(500);

      expect(outcome.state).toBe('rejected');
      expect(outcome.value).toMatchObject({ code: 'http_error', status: 429 });
      expect((outcome.value as NotNoteHttpError).cause).toBe(last);
      await expect(last.text()).resolves.toBe('{"reason":"last"}');
      expect(times).toEqual([0, 500]);
    },
  );

  it('sends one request for a long Retry-After, and two when the limit allows it', async () => {
    const reply = replies(429, { 'retry-after': '120' });
    const short = inTurn(reply);
    const long = inTurn(reply, succeeds);
    const shortOutcome = observe(
      clientWith({ fetchImpl: short.fetchImpl, maxRetries: 3 }).request('/v1/pages'),
    );
    const longOutcome = observe(
      clientWith({ fetchImpl: long.fetchImpl, maxRetries: 3, timeoutMs: 120_001 }).request(
        '/v1/pages',
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(shortOutcome.value).toMatchObject({ code: 'http_error', status: 429 });

    await vi.advanceTimersByTimeAsync(120_000);
    expect(short.times).toEqual([0]);
    expect(longOutcome).toEqual({ state: 'resolved', value: { ok: true } });
    expect(long.times).toEqual([0, 120_000]);
  });

  it.each([
    [1_500, [0, 500]],
    [1_501, [0, 500, 1_500]],
  ])('with a limit of %s ms sends requests at %j', async (timeoutMs, expected) => {
    const { fetchImpl, times } = inTurn(replies(503));
    const outcome = observe(
      clientWith({ fetchImpl, maxRetries: 3, timeoutMs }).request('/v1/pages'),
    );
    await vi.advanceTimersByTimeAsync(expected.at(-1) ?? 0);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toMatchObject({ code: 'http_error', status: 503 });
    expect(times).toEqual(expected);
  });

  it('stops an attempt that is still running at the limit', async () => {
    const { fetchImpl, times } = inTurn(replies(503), hangsUntilAborted);
    const client = clientWith({ fetchImpl, maxRetries: 3, timeoutMs: 1_000 });
    const outcome = observe(client.request('/v1/pages'));

    await vi.advanceTimersByTimeAsync(999);
    expect(outcome.state).toBe('pending');

    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toMatchObject({ code: 'timeout' });
    expect(times).toEqual([0, 500]);
  });

  it('sends nothing more when a late timer ends the wait after the limit', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    const { fetchImpl } = inTurn(replies(503));
    const outcome = observe(clientWith({ fetchImpl, maxRetries: 3 }).request('/v1/pages'));
    await vi.advanceTimersByTimeAsync(499);
    expect(outcome.state).toBe('pending');

    now.mockReturnValue(30_000);
    await vi.advanceTimersByTimeAsync(1);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toMatchObject({ code: 'timeout' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('sdk retries and cancelling', () => {
  useRetryClock();

  it.each([
    ['a reason', new Error('cancelled by the caller')],
    ['null', null],
  ])('ends a wait at once when the caller aborts with %s', async (_name, reason) => {
    const caller = new AbortController();
    const { fetchImpl } = inTurn(replies(503));
    const client = clientWith({ fetchImpl, maxRetries: 3 });
    const outcome = observe(client.request('/v1/pages', { signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(100);
    expect(outcome.state).toBe('pending');

    caller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does not repeat a request whose abort reason looks like a lost connection', async () => {
    const reason = new NotNoteError('network_error', 'cancelled by the caller');
    const caller = new AbortController();
    const { fetchImpl } = inTurn(replies(503), hangsUntilAborted);
    const client = clientWith({ fetchImpl, maxRetries: 3 });
    const outcome = observe(client.request('/v1/pages', { signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(600);
    caller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toBe(reason);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['success', [replies(503), succeeds], 500, 2],
    ['the last error', [replies(503)], 1_500, 3],
    ['an abort during a wait', [replies(503)], 700, 2],
    ['the limit', [replies(503), hangsUntilAborted], 5_000, 2],
    ['a wait that does not fit', [replies(503), replies(503, { 'retry-after': '9' })], 500, 2],
  ] as [string, [typeof fetch, ...(typeof fetch)[]], number, number][])(
    'leaves no timer or listener behind after %s',
    async (name, answers, afterMs, calls) => {
      const caller = new AbortController();
      const { fetchImpl } = inTurn(...answers);
      const client = clientWith({ fetchImpl, maxRetries: 2, timeoutMs: 5_000 });
      const outcome = observe(client.request('/v1/pages', { signal: caller.signal }));
      await vi.advanceTimersByTimeAsync(afterMs);
      if (name === 'an abort during a wait') {
        caller.abort();
        await vi.advanceTimersByTimeAsync(0);
      }

      expect(outcome.state).not.toBe('pending');
      expect(fetchImpl).toHaveBeenCalledTimes(calls);
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
      const internal = fetchImpl.mock.calls[0]?.[1]?.signal as AbortSignal;
      expect(getEventListeners(internal, 'abort')).toHaveLength(0);
    },
  );
});

describe('sdk responses before a retry', () => {
  useRetryClock();

  function cancellable(cancel: () => void | Promise<void>): Response {
    const text = new TextEncoder().encode('{"reason":"test"}');
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(text);
          controller.close();
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    return new Response(body, { status: 503 });
  }

  it('cancels every response but the last, which stays unread', async () => {
    const cancelled: number[] = [];
    const responses = [1, 2, 3].map((number) =>
      cancellable(() => {
        cancelled.push(number);
      }),
    );
    let calls = 0;
    const fetchImpl: typeof fetch = async () => responses[calls++] ?? Response.error();
    const outcome = observe(clientWith({ fetchImpl, maxRetries: 2 }).request('/v1/pages'));
    await vi.advanceTimersByTimeAsync(0);
    expect(cancelled).toEqual([1]);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(cancelled).toEqual([1, 2]);
    expect(calls).toBe(3);
    const { cause } = outcome.value as NotNoteHttpError;
    expect(cause).toBe(responses[2]);
    expect(cause.bodyUsed).toBe(false);
    await expect(cause.text()).resolves.toBe('{"reason":"test"}');
  });

  it.each([
    ['cannot be cancelled', () => cancellable(() => Promise.reject(new Error('cancel failed')))],
    ['is never done cancelling', () => cancellable(() => new Promise<void>(() => undefined))],
    ['does not exist', () => new Response(null, { status: 503 })],
    [
      'is locked',
      () => {
        const response = cancellable(() => undefined);
        response.body?.getReader();
        return response;
      },
    ],
  ])('retries on time when the body %s', async (_name, response) => {
    const { fetchImpl, times } = inTurn(async () => response(), succeeds);
    const outcome = observe(clientWith({ fetchImpl, maxRetries: 1 }).request('/v1/pages'));
    await vi.advanceTimersByTimeAsync(500);

    expect(outcome).toEqual({ state: 'resolved', value: { ok: true } });
    expect(times).toEqual([0, 500]);
  });

  it("throws the last attempt's error when the failures differ", async () => {
    const failure = new TypeError('fetch failed');
    const { fetchImpl } = inTurn(replies(503), () => Promise.reject(failure));
    const outcome = observe(clientWith({ fetchImpl, maxRetries: 1 }).request('/v1/pages'));
    await vi.advanceTimersByTimeAsync(30_000);

    expect(outcome.value).toMatchObject({ code: 'network_error' });
    expect((outcome.value as NotNoteError).cause).toBe(failure);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

type QueryInput = NonNullable<SdkRequestInit['query']>;

async function requestedQueryUrl(path: string, query?: QueryInput): Promise<string> {
  let url = '';
  const client = clientWith({
    fetchImpl: async (input: string | URL | Request) => {
      url = String(input);
      return new Response('{}');
    },
  });
  await client.request(path, { query });
  return url;
}

describe('sdk request query parameters', () => {
  const exRows: [string, string, QueryInput, string][] = [
    [
      'scalars',
      '/v1/pages',
      { page_size: 2, active: false, label: '' },
      '/v1/pages?page_size=2&active=false&label=',
    ],
    [
      'omit-nullish',
      '/v1/blocks/abc/children',
      { start_cursor: null, page_size: 10 },
      '/v1/blocks/abc/children?page_size=10',
    ],
    [
      'array-repeat',
      '/v1/search',
      { filter_properties: ['title', 'Status', null], page_size: 5 },
      '/v1/search?filter_properties=title&filter_properties=Status&page_size=5',
    ],
    [
      'usp-repeat',
      '/v1/search',
      new URLSearchParams([
        ['tag', 'a'],
        ['tag', 'a'],
        ['page_size', '2'],
      ]),
      '/v1/search?tag=a&tag=a&page_size=2',
    ],
    [
      'merge-existing',
      '/v1/pages?tag=old&q=a%20b',
      { tag: 'new', page_size: 5 },
      '/v1/pages?tag=old&q=a%20b&tag=new&page_size=5',
    ],
    [
      'before-hash',
      '/v1/pages?x=1#section',
      { q: 'a b&c=d' },
      '/v1/pages?x=1&q=a+b%26c%3Dd#section',
    ],
    ['hash-question', '/v1/pages#frag?notquery=1', { a: '1' }, '/v1/pages?a=1#frag?notquery=1'],
    [
      'encoding',
      '/v1/pages',
      { cursor: 'ab+cd==', q: 'café ☕', raw: 'a%2Fb' },
      '/v1/pages?cursor=ab%2Bcd%3D%3D&q=caf%C3%A9+%E2%98%95&raw=a%252Fb',
    ],
  ];

  it.each(exRows)('encodes EX row %s', async (_name, path, query, suffix) => {
    expect(await requestedQueryUrl(path, query)).toBe(BASE_URL + suffix);
  });

  it('keeps host on host-lookalike while appending query', async () => {
    const url = await requestedQueryUrl('//evil.example/x', { a: '1' });
    expect(url).toBe(BASE_URL + '//evil.example/x?a=1');
    expect(new URL(url).host).toBe('notnote.example');
  });

  it('handles non-finite numbers and negative zero with String, and empty strings', async () => {
    await expect(requestedQueryUrl('/v1/pages', { a: NaN, b: Infinity, n: -0 })).resolves.toBe(
      BASE_URL + '/v1/pages?a=NaN&b=Infinity&n=0',
    );
    await expect(requestedQueryUrl('/v1/pages', { x: undefined, y: null, z: '' })).resolves.toBe(
      BASE_URL + '/v1/pages?z=',
    );
  });

  it('appends non-nullish array items in order and keeps URLSearchParams repeats', async () => {
    await expect(
      requestedQueryUrl('/v1/pages', { k: ['', 0, false, null, undefined, 'x'] }),
    ).resolves.toBe(BASE_URL + '/v1/pages?k=&k=0&k=false&k=x');
    await expect(
      requestedQueryUrl(
        '/v1/pages',
        new URLSearchParams([
          ['', ''],
          ['empty', ''],
        ]),
      ),
    ).resolves.toBe(BASE_URL + '/v1/pages?=&empty=');
    await expect(
      requestedQueryUrl(
        '/v1/pages',
        new URLSearchParams([
          ['tag', 'a'],
          ['tag', 'b'],
        ]),
      ),
    ).resolves.toBe(BASE_URL + '/v1/pages?tag=a&tag=b');
  });

  it('splices with the right separator after trailing ? or & and on bare paths', async () => {
    await expect(requestedQueryUrl('/v1/pages?', { a: '1' })).resolves.toBe(
      BASE_URL + '/v1/pages?a=1',
    );
    await expect(requestedQueryUrl('/v1/pages?x=1&', { a: '1' })).resolves.toBe(
      BASE_URL + '/v1/pages?x=1&a=1',
    );
    await expect(requestedQueryUrl('v1/pages#f', { a: '1' })).resolves.toBe(
      BASE_URL + '/v1/pages?a=1#f',
    );
  });

  it('keeps query out of fetchImpl init and builds a Request from the init', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}'));
    const client = clientWith({ fetchImpl });
    await client.request('/v1/pages', { query: { a: '1' } });

    const call = fetchImpl.mock.calls[0];
    if (!call) {
      throw new Error('fetchImpl was not called');
    }
    const init = call[1];
    expect(init).toBeDefined();
    expect(init).not.toHaveProperty('query');
    expect(String(call[0])).toBe(BASE_URL + '/v1/pages?a=1');
    const req = new Request(BASE_URL + '/v1/pages', init);
    expect(req.url).toBe(BASE_URL + '/v1/pages');
  });

  it('sends the same full URL twice on a retried GET with query', async () => {
    vi.useFakeTimers({
      now: RETRY_START,
      toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'],
    });
    try {
      const urls: string[] = [];
      const fetchImpl = vi.fn<typeof fetch>(async (input) => {
        urls.push(String(input));
        if (urls.length === 1) {
          return new Response('{"retry":true}', { status: 503 });
        }
        return new Response('{"ok":true}', { status: 200 });
      });
      const client = clientWith({ fetchImpl, maxRetries: 1 });
      const pending = client.request<{ ok: boolean }>('/v1/pages', {
        query: { start_cursor: 'c 1', page_size: 2 },
      });
      const assertion = expect(pending).resolves.toEqual({ ok: true });
      await vi.advanceTimersByTimeAsync(1_000);
      await assertion;

      const expected = BASE_URL + '/v1/pages?start_cursor=c+1&page_size=2';
      expect(urls).toEqual([expected, expected]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps 50,000-key query inputs exact and within the scaling budget', async () => {
    const recordOf = (size: number): QueryInput =>
      Object.fromEntries(Array.from({ length: size }, (_, i) => [`k${i}`, 'v']));
    const searchParamsOf = (size: number): QueryInput =>
      new URLSearchParams(Array.from({ length: size }, (): [string, string] => ['k', 'v']));
    const arrayOf = (size: number): QueryInput => ({ k: new Array<string>(size).fill('v') });

    const expectDistinctKeys = (url: string, size: number): void => {
      expect(new URL(url).searchParams.size).toBe(size);
      expect(url.startsWith(BASE_URL + '/v1/pages?k0=v')).toBe(true);
    };
    const expectRepeatedKey = (url: string, size: number): void => {
      expect(new URL(url).searchParams.getAll('k')).toHaveLength(size);
    };

    const fixtures = [
      { inputOf: recordOf, expectExact: expectDistinctKeys, repeats: 8 },
      { inputOf: searchParamsOf, expectExact: expectRepeatedKey, repeats: 24 },
      { inputOf: arrayOf, expectExact: expectRepeatedKey, repeats: 24 },
    ];

    for (const { inputOf, expectExact, repeats } of fixtures) {
      const bestOfThree = async (size: number): Promise<{ wallMs: number; cpuMs: number }> => {
        const query = inputOf(size);
        const timedRun = async (): Promise<{ wallMs: number; cpuMs: number }> => {
          let url = '';
          const wallStarted = performance.now();
          const cpuStarted = process.threadCpuUsage();
          for (let repeat = 0; repeat < repeats; repeat += 1) {
            url = await requestedQueryUrl('/v1/pages', query);
          }
          const cpu = process.threadCpuUsage(cpuStarted);
          const wallMs = performance.now() - wallStarted;
          expectExact(url, size);
          return { wallMs, cpuMs: (cpu.user + cpu.system) / 1_000 };
        };
        await timedRun();
        const runs = [await timedRun(), await timedRun(), await timedRun()];
        return {
          wallMs: Math.min(...runs.map((run) => run.wallMs)),
          cpuMs: Math.min(...runs.map((run) => run.cpuMs)),
        };
      };

      const small = await bestOfThree(5_000);
      const large = await bestOfThree(50_000);

      expect(large.wallMs).toBeLessThan(MAX_LARGE_RUN_MS);
      expect(large.cpuMs / small.cpuMs).toBeLessThan(MAX_SCALING_RATIO);
    }
  }, 60_000);

  it('guard: EX all-nullish and empty object return the original string unchanged', async () => {
    await expect(
      requestedQueryUrl('/v1/pages?q=a%20b#top', { start_cursor: null, items: [] }),
    ).resolves.toBe(BASE_URL + '/v1/pages?q=a%20b#top');
    await expect(requestedQueryUrl('/v1/pages?x=1', {})).resolves.toBe(BASE_URL + '/v1/pages?x=1');
    await expect(requestedQueryUrl('/v1/pages', new URLSearchParams())).resolves.toBe(
      BASE_URL + '/v1/pages',
    );
  });

  it('guard: omitted query and query undefined give exact URL', async () => {
    const urls: string[] = [];
    const client = clientWith({
      fetchImpl: async (input: string | URL | Request) => {
        urls.push(String(input));
        return new Response('{}');
      },
    });
    await client.request('/v1/pages');
    await client.request('/v1/pages', { query: undefined });
    expect(urls).toEqual(['https://notnote.example/v1/pages', 'https://notnote.example/v1/pages']);
  });

  it('guard: existing path keys are never overwritten or deleted by nullish query', async () => {
    await expect(requestedQueryUrl('/v1/pages?tag=old', { tag: null })).resolves.toBe(
      BASE_URL + '/v1/pages?tag=old',
    );
  });

  it('guard: throwing query getter rejects with exact value, no fetch, zero timers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const failure = { custom: 'getter failure' };
      const { signal } = new AbortController();
      const init: SdkRequestInit = {
        signal,
        get query(): QueryInput {
          throw failure;
        },
      };
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}'));
      const client = clientWith({ fetchImpl });
      const err = await rejectionOf(client.request('/v1/pages', init));
      expect(err).toBe(failure);
      expect(err).not.toMatchObject({ code: 'network_error' });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('guard: pre-aborted signal rejects with reason before reading query getter', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let read = false;
      const reason = new Error('stop now');
      const init: SdkRequestInit = {
        signal: AbortSignal.abort(reason),
        get query(): QueryInput {
          read = true;
          throw new Error('must not run');
        },
      };
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}'));
      const client = clientWith({ fetchImpl });
      const err = await rejectionOf(client.request('/v1/pages', init));
      expect(err).toBe(reason);
      expect(read).toBe(false);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('guard: secret query values never appear in timeout, network_error, or 400 messages', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let eTimeout: unknown;
    try {
      const pending = rejectionOf(
        clientWith({ fetchImpl: neverAnswers, timeoutMs: 1_000 }).request('/v1/pages', {
          query: { c: 'SECRET-cursor-9f8e' },
        }),
      );
      await vi.advanceTimersByTimeAsync(1_000);
      eTimeout = await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(eTimeout).toMatchObject({ code: 'timeout' });
    if (eTimeout instanceof Error) {
      expect(eTimeout.message).not.toContain('SECRET');
    }

    const eNetwork = await rejectionOf(
      clientWith({
        fetchImpl: () => Promise.reject(new TypeError('SECRET-cursor-9f8e')),
      }).request('/v1/pages', { query: { c: 'SECRET-cursor-9f8e' } }),
    );
    expect(eNetwork).toMatchObject({ code: 'network_error' });
    if (eNetwork instanceof Error) {
      expect(eNetwork.message).not.toContain('SECRET');
    }

    const eHttp = await rejectionOf(
      clientWith({
        fetchImpl: async () => new Response('SECRET-cursor-9f8e', { status: 400 }),
      }).request('/v1/pages', { query: { c: 'SECRET-cursor-9f8e' } }),
    );
    expect(eHttp).toBeInstanceOf(NotNoteHttpError);
    expect(eHttp).toMatchObject({ code: 'http_error', status: 400 });
    if (eHttp instanceof Error) {
      expect(eHttp.message).not.toContain('SECRET');
    }
  });

  it('guard: POST with json or body plus query is not retried', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const inits: SdkRequestInit[] = [
        { method: 'POST', json: { a: 1 }, query: { q: '1' } },
        { method: 'POST', body: 'x', query: { q: '1' } },
      ];
      for (const init of inits) {
        const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}', { status: 503 }));
        const client = clientWith({ maxRetries: 3, fetchImpl });
        const err = await rejectionOf(client.request('/v1/pages', init));
        expect(err).toMatchObject({ code: 'http_error', status: 503 });
        expect(fetchImpl).toHaveBeenCalledTimes(1);
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('guard: health, invalid_body, invalid_response, and Request init URL/method guards hold', async () => {
    const urls: string[] = [];
    const healthFetch: typeof fetch = async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ status: 'ok', service: 'notnote-api', version: 'v1' }));
    };
    const health = await clientWith({ fetchImpl: healthFetch }).health();
    expect(health).toEqual({ status: 'ok', service: 'notnote-api', version: 'v1' });
    expect(urls).toEqual([BASE_URL + '/v1/health']);

    const bodyFetch = vi.fn<typeof fetch>(async () => new Response('{}'));
    const invalidBody = await rejectionOf(
      clientWith({ fetchImpl: bodyFetch }).request('/v1/pages', {
        method: 'POST',
        json: { a: 1 },
        body: 'x',
        query: { q: '1' },
      }),
    );
    expect(invalidBody).toMatchObject({ code: 'invalid_body' });
    expect(bodyFetch).not.toHaveBeenCalled();

    const invalidResponse = await rejectionOf(
      clientWith({ fetchImpl: async () => new Response('not json') }).request('/v1/pages', {
        query: { q: '1' },
      }),
    );
    expect(invalidResponse).toMatchObject({ code: 'invalid_response' });

    let sentUrl = '';
    let sentInit: RequestInit | undefined;
    const requestInitFetch: typeof fetch = async (input, init) => {
      sentUrl = String(input);
      sentInit = init;
      return new Response('{}');
    };
    const requestInit = new Request(BASE_URL + '/elsewhere?x=9', {
      method: 'POST',
      headers: { 'x-keep': '1' },
    });
    await clientWith({ fetchImpl: requestInitFetch }).request('/v1/pages', requestInit);
    expect(sentUrl).toBe(BASE_URL + '/v1/pages');
    expect(sentInit).not.toHaveProperty('method');
    expect(new Request(BASE_URL + '/v1/pages', sentInit).method).toBe('GET');
    expect(new Headers(sentInit?.headers).get('x-keep')).toBe('1');
  });
});

const TIMEOUT_MESSAGE = (ms: number) => `Request did not finish within ${ms} ms`;
const TIMEOUT_RANGE_MESSAGE = 'timeoutMs must be a whole number from 1 to 2147483647';
const MAX_RETRIES_RANGE_MESSAGE = 'maxRetries must be a whole number from 0';

async function expectRejectsWith(
  promise: Promise<unknown>,
  code: string,
  message: string,
): Promise<void> {
  const error = await rejectionOf(promise);
  expect(error).toBeInstanceOf(NotNoteError);
  expect(error).toMatchObject({ code, message });
  expect('cause' in (error as object)).toBe(false);
}

function expectCleanOverrideInit(init: RequestInit | undefined): void {
  expect(init).toBeDefined();
  expect(init).not.toHaveProperty('timeoutMs');
  expect(init).not.toHaveProperty('maxRetries');
}

function expectNoCallerListeners(signal: AbortSignal): void {
  expect(getEventListeners(signal, 'abort')).toHaveLength(0);
}

describe('per-call override fields and fetch init', () => {
  useRetryClock();

  it('strips request override fields from fetch init while keeping method, body, and headers', async () => {
    let sentInput: unknown;
    let sentInit: RequestInit | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      sentInput = input;
      sentInit = init;
      return new Response('{"ok":true}');
    });
    const init: SdkRequestInit = {
      method: 'POST',
      body: 'payload',
      headers: { 'x-call': 'override' },
      timeoutMs: 2_000,
      maxRetries: 3,
    };
    const client = clientWith({ fetchImpl });

    await expect(client.request('/v1/pages', init)).resolves.toEqual({ ok: true });

    expect(sentInput).toBe(`${BASE_URL}/v1/pages`);
    expectCleanOverrideInit(sentInit);
    const built = new Request(String(sentInput), sentInit);
    expect(built.method).toBe('POST');
    expect(built.headers.get('x-call')).toBe('override');
    expect(built.headers.get('accept')).toBe('application/json');
    await expect(built.text()).resolves.toBe('payload');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('strips health override fields from fetch init and sends a plain GET', async () => {
    let sentInput: unknown;
    let sentInit: RequestInit | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      sentInput = input;
      sentInit = init;
      return new Response(JSON.stringify(HEALTH_PAYLOAD));
    });
    const client = clientWith({ fetchImpl });

    await expect(client.health({ timeoutMs: 2_000, maxRetries: 3 })).resolves.toEqual(
      HEALTH_PAYLOAD,
    );

    expect(sentInput).toBe(`${BASE_URL}/v1/health`);
    expectCleanOverrideInit(sentInit);
    expect(sentInit).not.toHaveProperty('method');
    expect(sentInit).not.toHaveProperty('body');
    expect(sentInit).not.toHaveProperty('content-type');
    expect(new Headers(sentInit?.headers).has('content-type')).toBe(false);
    const built = new Request(String(sentInput), sentInit);
    expect(built.method).toBe('GET');
    expect(built.body).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['omitted overrides', {}],
    ['undefined timeoutMs', { timeoutMs: undefined }],
    ['undefined maxRetries', { maxRetries: undefined }],
    ['both undefined', { timeoutMs: undefined, maxRetries: undefined }],
  ])('guard: keeps client URL, retry count, and timeout for %s', async (_name, overrides) => {
    const retry = inTurn(replies(503), succeeds);
    const urls: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>((input, init) => {
      urls.push(String(input));
      return retry.fetchImpl(input, init);
    });
    const retryClient = clientWith({ maxRetries: 1, fetchImpl });
    const retryOutcome = observe(retryClient.request('/v1/pages', overrides));
    await vi.advanceTimersByTimeAsync(500);
    expect(retryOutcome).toEqual({ state: 'resolved', value: { ok: true } });
    expect(retry.times).toEqual([0, 500]);
    expect(urls).toEqual([`${BASE_URL}/v1/pages`, `${BASE_URL}/v1/pages`]);

    const hangRun = inTurn(hangsUntilAborted);
    const timeoutClient = clientWith({ timeoutMs: 123, fetchImpl: hangRun.fetchImpl });
    const timeoutOutcome = observe(timeoutClient.request('/v1/pages', overrides));
    await vi.advanceTimersByTimeAsync(122);
    expect(timeoutOutcome.state).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(timeoutOutcome.state).toBe('rejected');
    expect(timeoutOutcome.value).toMatchObject({
      code: 'timeout',
      message: TIMEOUT_MESSAGE(123),
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('per-call maxRetries override', () => {
  useRetryClock();

  it('raises a client maxRetries of 0 to 2 for one call and cleans up', async () => {
    const { fetchImpl, times } = inTurn(replies(503), replies(503), succeeds);
    const caller = new AbortController();
    const client = clientWith({ maxRetries: 0, fetchImpl });
    const outcome = observe(client.request('/v1/pages', { maxRetries: 2, signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(1_500);

    expect(outcome).toEqual({ state: 'resolved', value: { ok: true } });
    expect(times).toEqual([0, 500, 1_500]);
    expect(vi.getTimerCount()).toBe(0);
    expectNoCallerListeners(caller.signal);
  });

  it('lowers a client maxRetries of 3 to 0 for one call and cleans up', async () => {
    const { fetchImpl, times } = inTurn(replies(503));
    const caller = new AbortController();
    const client = clientWith({ maxRetries: 3, fetchImpl });
    const outcome = observe(client.request('/v1/pages', { maxRetries: 0, signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toMatchObject({ code: 'http_error', status: 503 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(times).toEqual([0]);
    expect(vi.getTimerCount()).toBe(0);
    expectNoCallerListeners(caller.signal);
  });

  it('lowers a client maxRetries of 3 to 1 for one call and cleans up', async () => {
    const { fetchImpl, times } = inTurn(replies(503));
    const caller = new AbortController();
    const client = clientWith({ maxRetries: 3, fetchImpl });
    const outcome = observe(client.request('/v1/pages', { maxRetries: 1, signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(500);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toMatchObject({ code: 'http_error', status: 503 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(times).toEqual([0, 500]);
    expect(vi.getTimerCount()).toBe(0);
    expectNoCallerListeners(caller.signal);
  });

  it('never makes POST, DELETE, or bodied GET repeatable and never leaks maxRetries', async () => {
    const inits: SdkRequestInit[] = [
      { method: 'POST', json: { a: 1 }, maxRetries: 5 },
      { method: 'POST', body: 'x', maxRetries: 5 },
      { method: 'DELETE', maxRetries: 5 },
      { method: 'GET', body: 'x', maxRetries: 5 },
    ];
    for (const init of inits) {
      const fetchImpl = vi.fn<typeof fetch>(async (_input, callInit) => {
        expectCleanOverrideInit(callInit);
        return new Response('{}', { status: 503 });
      });
      const client = clientWith({ fetchImpl });
      const error = await rejectionOf(client.request('/v1/pages', init));
      expect(error).toMatchObject({ code: 'http_error', status: 503 });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('does not retry timeouts, 400, or 404 with call maxRetries 5 and keeps client timeout', async () => {
    const hangRun = inTurn(hangsUntilAborted);
    const timeoutClient = clientWith({ timeoutMs: 100, fetchImpl: hangRun.fetchImpl });
    const timeoutOutcome = observe(timeoutClient.request('/v1/pages', { maxRetries: 5 }));
    await vi.advanceTimersByTimeAsync(100);
    expect(timeoutOutcome.state).toBe('rejected');
    expect(timeoutOutcome.value).toMatchObject({
      code: 'timeout',
      message: TIMEOUT_MESSAGE(100),
    });
    expect(hangRun.fetchImpl).toHaveBeenCalledTimes(1);
    expectCleanOverrideInit(hangRun.fetchImpl.mock.calls[0]?.[1]);
    expect(vi.getTimerCount()).toBe(0);

    for (const status of [400, 404]) {
      const run = inTurn(replies(status));
      const client = clientWith({ maxRetries: 4, fetchImpl: run.fetchImpl });
      const outcome = observe(client.request('/v1/pages', { maxRetries: 5 }));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(outcome.value).toMatchObject({ code: 'http_error', status });
      expect(run.fetchImpl).toHaveBeenCalledTimes(1);
      expectCleanOverrideInit(run.fetchImpl.mock.calls[0]?.[1]);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('keeps Retry-After and backoff policy with call maxRetries 2 and random 0.4', async () => {
    vi.mocked(Math.random).mockReturnValue(0.4);
    const { fetchImpl, times } = inTurn(replies(503, { 'retry-after': '2' }));
    const client = clientWith({ maxRetries: 0, timeoutMs: 30_000, fetchImpl });
    const outcome = observe(client.request('/v1/pages', { maxRetries: 2 }));
    await vi.advanceTimersByTimeAsync(4_000);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toMatchObject({ code: 'http_error', status: 503 });
    expect(times).toEqual([0, 2_000, 4_000]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['429', replies(429)],
    ['500', replies(500)],
    ['502', replies(502)],
    ['503', replies(503)],
    ['504', replies(504)],
    ['a refused connection', refusesConnection],
  ])('guard: retries %s once to 200 with maxRetries 1', async (_name, reply) => {
    const { fetchImpl, times } = inTurn(reply, succeeds);
    const outcome = observe(
      clientWith({ maxRetries: 1, fetchImpl }).request('/v1/pages', { maxRetries: 1 }),
    );
    await vi.advanceTimersByTimeAsync(500);

    expect(outcome).toEqual({ state: 'resolved', value: { ok: true } });
    expect(times).toEqual([0, 500]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('per-call timeoutMs override bounds whole request', () => {
  useRetryClock();

  it('bounds retries to 2000 ms with call timeoutMs 2000 and maxRetries 5', async () => {
    const { fetchImpl, times } = inTurn(replies(503));
    const caller = new AbortController();
    const client = clientWith({ timeoutMs: 30_000, fetchImpl });
    const outcome = observe(
      client.request('/v1/pages', { timeoutMs: 2_000, maxRetries: 5, signal: caller.signal }),
    );
    await vi.advanceTimersByTimeAsync(1_500);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toMatchObject({ code: 'http_error', status: 503 });
    expect(times).toEqual([0, 500, 1_500]);
    expect(vi.getTimerCount()).toBe(0);
    expectNoCallerListeners(caller.signal);
  });

  it('bounds retries to 600 ms with call timeoutMs 600 and maxRetries 5', async () => {
    const { fetchImpl, times } = inTurn(replies(503));
    const caller = new AbortController();
    const client = clientWith({ timeoutMs: 30_000, fetchImpl });
    const outcome = observe(
      client.request('/v1/pages', { timeoutMs: 600, maxRetries: 5, signal: caller.signal }),
    );
    await vi.advanceTimersByTimeAsync(500);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toMatchObject({ code: 'http_error', status: 503 });
    expect(times).toEqual([0, 500]);
    expect(vi.getTimerCount()).toBe(0);
    expectNoCallerListeners(caller.signal);
  });

  it('extends a client timeout of 100 ms to call timeoutMs 30000 on hang', async () => {
    const { fetchImpl, times } = inTurn(hangsUntilAborted);
    const caller = new AbortController();
    const client = clientWith({ timeoutMs: 100, fetchImpl });
    const outcome = observe(
      client.request('/v1/pages', { timeoutMs: 30_000, signal: caller.signal }),
    );

    await vi.advanceTimersByTimeAsync(100);
    expect(outcome.state).toBe('pending');
    await vi.advanceTimersByTimeAsync(29_000);
    expect(outcome.state).toBe('pending');
    await vi.advanceTimersByTimeAsync(900);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toBeInstanceOf(NotNoteError);
    expect(outcome.value).toMatchObject({
      code: 'timeout',
      message: TIMEOUT_MESSAGE(30_000),
    });
    expect('cause' in (outcome.value as object)).toBe(false);
    expect(times).toEqual([0]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expectNoCallerListeners(caller.signal);
  });

  it('shortens a client timeout of 30000 ms to call timeoutMs 50 on hang', async () => {
    const { fetchImpl } = inTurn(hangsUntilAborted);
    const caller = new AbortController();
    const client = clientWith({ timeoutMs: 30_000, fetchImpl });
    const outcome = observe(client.request('/v1/pages', { timeoutMs: 50, signal: caller.signal }));

    await vi.advanceTimersByTimeAsync(49);
    expect(outcome.state).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toBeInstanceOf(NotNoteError);
    expect(outcome.value).toMatchObject({
      code: 'timeout',
      message: TIMEOUT_MESSAGE(50),
    });
    expect('cause' in (outcome.value as object)).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expectNoCallerListeners(caller.signal);
  });
});

describe('per-call timeoutMs validation', () => {
  useRetryClock();

  it('accepts 1 and 2147483647 as call timeoutMs bounds', async () => {
    const shortHang = inTurn(hangsUntilAborted);
    const shortClient = clientWith({ timeoutMs: 30_000, fetchImpl: shortHang.fetchImpl });
    const shortOutcome = observe(shortClient.request('/v1/pages', { timeoutMs: 1 }));
    await vi.advanceTimersByTimeAsync(1);
    expect(shortOutcome.value).toMatchObject({
      code: 'timeout',
      message: TIMEOUT_MESSAGE(1),
    });
    expect(shortHang.fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    const longHang = inTurn(hangsUntilAborted);
    const longClient = clientWith({ timeoutMs: 50, fetchImpl: longHang.fetchImpl });
    const longOutcome = observe(longClient.request('/v1/pages', { timeoutMs: 2_147_483_647 }));
    await vi.advanceTimersByTimeAsync(50);
    expect(longOutcome.state).toBe('pending');
    await vi.advanceTimersByTimeAsync(2_147_483_647 - 50);
    expect(longOutcome.value).toMatchObject({
      code: 'timeout',
      message: TIMEOUT_MESSAGE(2_147_483_647),
    });
    expect('cause' in (longOutcome.value as object)).toBe(false);
    expect(longHang.fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, null, '3'])(
    'rejects %s as call timeoutMs with zero side effects',
    async (value) => {
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}'));
      const caller = new AbortController();
      const client = clientWith({ fetchImpl });

      await expectRejectsWith(
        client.request('/v1/pages', {
          timeoutMs: value as unknown as number,
          signal: caller.signal,
        }),
        'invalid_timeout',
        TIMEOUT_RANGE_MESSAGE,
      );
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expectNoCallerListeners(caller.signal);
    },
  );

  it('guard: createClient still throws synchronously on invalid timeoutMs and accepts bounds', () => {
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, null]) {
      expect(() => clientWith({ timeoutMs: value as number })).toThrow(NotNoteError);
    }
    expect(() => clientWith({ timeoutMs: 1 })).not.toThrow();
    expect(() => clientWith({ timeoutMs: 2_147_483_647 })).not.toThrow();
  });
});

describe('per-call maxRetries validation', () => {
  useRetryClock();

  it.each([
    {
      label: '0 over client 3',
      clientMaxRetries: 3,
      callMaxRetries: 0,
      advanceMs: 0,
      expectedTimes: [0],
      resolves: false,
    },
    {
      label: '3 over client 0',
      clientMaxRetries: 0,
      callMaxRetries: 3,
      advanceMs: 3_500,
      expectedTimes: [0, 500, 1_500, 3_500],
      resolves: false,
    },
    {
      label: '1000000 over client 0',
      clientMaxRetries: 0,
      callMaxRetries: 1_000_000,
      advanceMs: 15_500,
      expectedTimes: [0, 500, 1_500, 3_500, 7_500, 15_500],
      resolves: true,
    },
  ])('accepts maxRetries $label', async (testCase) => {
    const sequence = testCase.resolves
      ? inTurn(replies(503), replies(503), replies(503), replies(503), replies(503), succeeds)
      : inTurn(replies(503));
    const client = clientWith({
      maxRetries: testCase.clientMaxRetries,
      fetchImpl: sequence.fetchImpl,
    });
    const outcome = observe(client.request('/v1/pages', { maxRetries: testCase.callMaxRetries }));
    await vi.advanceTimersByTimeAsync(testCase.advanceMs);

    if (testCase.resolves) {
      expect(outcome).toEqual({ state: 'resolved', value: { ok: true } });
    } else {
      expect(outcome.state).toBe('rejected');
      expect(outcome.value).toMatchObject({ code: 'http_error', status: 503 });
    }
    expect(sequence.times).toEqual(testCase.expectedTimes);
    expect(sequence.fetchImpl).toHaveBeenCalledTimes(testCase.expectedTimes.length);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null, '3'])(
    'rejects %s as call maxRetries with zero side effects',
    async (value) => {
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}'));
      const caller = new AbortController();
      const client = clientWith({ fetchImpl });

      await expectRejectsWith(
        client.request('/v1/pages', {
          maxRetries: value as unknown as number,
          signal: caller.signal,
        }),
        'invalid_max_retries',
        MAX_RETRIES_RANGE_MESSAGE,
      );
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expectNoCallerListeners(caller.signal);
    },
  );

  it('guard: createClient still throws synchronously on invalid maxRetries', () => {
    for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null]) {
      expect(() => clientWith({ maxRetries: value as number })).toThrow(NotNoteError);
    }
  });

  it('guard: json and body conflict rejects invalid_body before timeoutMs override validation', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('{}'));
    const caller = new AbortController();
    const client = clientWith({ fetchImpl });

    await expectRejectsWith(
      client.request('/v1/pages', {
        method: 'POST',
        json: {},
        body: 'x',
        timeoutMs: 0,
        signal: caller.signal,
      }),
      'invalid_body',
      'json and body cannot be used together',
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expectNoCallerListeners(caller.signal);
  });
});

describe('per-call override getter and signal order', () => {
  useRetryClock();

  it('rejects pre-aborted request before override getters and keeps override working later', async () => {
    const reason = new Error('cancelled before overrides');
    const fetchImpl = vi.fn(hangsUntilAborted);
    const client = clientWith({ fetchImpl });
    let read = false;
    const init: SdkRequestInit = {
      signal: AbortSignal.abort(reason),
      get timeoutMs(): number {
        read = true;
        throw new Error('timeoutMs getter ran');
      },
      get maxRetries(): number {
        read = true;
        throw new Error('maxRetries getter ran');
      },
    };

    await expect(rejectionOf(client.request('/v1/pages', init))).resolves.toBe(reason);
    expect(read).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    const outcome = observe(client.request('/v1/pages', { timeoutMs: 50 }));
    await vi.advanceTimersByTimeAsync(50);
    expect(outcome.value).toMatchObject({ code: 'timeout', message: TIMEOUT_MESSAGE(50) });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects pre-aborted health before override getters and keeps override working later', async () => {
    const reason = new Error('cancelled health before overrides');
    const fetchImpl = vi.fn(hangsUntilAborted);
    const client = clientWith({ fetchImpl });
    let read = false;
    const options = {
      signal: AbortSignal.abort(reason),
      get timeoutMs(): number {
        read = true;
        throw new Error('timeoutMs getter ran');
      },
      get maxRetries(): number {
        read = true;
        throw new Error('maxRetries getter ran');
      },
    };

    await expect(rejectionOf(client.health(options))).resolves.toBe(reason);
    expect(read).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    const outcome = observe(client.health({ timeoutMs: 50 }));
    await vi.advanceTimersByTimeAsync(50);
    expect(outcome.value).toMatchObject({ code: 'timeout', message: TIMEOUT_MESSAGE(50) });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['request timeoutMs', 'request maxRetries', 'health timeoutMs', 'health maxRetries'])(
    'propagates throwing %s getter unchanged without side effects and keeps defaults for later calls',
    async (which) => {
      const failure = new Error(`getter failure for ${which}`);
      const caller = new AbortController();
      let hangNext = false;
      const fetchImpl = vi.fn<typeof fetch>((input, init) => {
        if (hangNext || String(input).endsWith('/hang')) {
          return hangsUntilAborted(input, init);
        }
        return new Response('{"ok":true}');
      });
      const client = clientWith({ maxRetries: 0, timeoutMs: 30_000, fetchImpl });
      const [kind, field] = which.split(' ') as ['request' | 'health', 'timeoutMs' | 'maxRetries'];
      const options = {
        signal: caller.signal,
        get [field](): number {
          throw failure;
        },
      };
      const call =
        kind === 'request' ? client.request('/v1/pages', options) : client.health(options);

      await expect(rejectionOf(call)).resolves.toBe(failure);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expectNoCallerListeners(caller.signal);

      if (kind === 'request') {
        await expect(client.request('/v1/pages')).resolves.toEqual({ ok: true });
        const override = observe(client.request('/hang', { timeoutMs: 50 }));
        await vi.advanceTimersByTimeAsync(50);
        expect(override.value).toMatchObject({
          code: 'timeout',
          message: TIMEOUT_MESSAGE(50),
        });
      } else {
        await expect(client.health()).resolves.toEqual({ ok: true });
        hangNext = true;
        const override = observe(client.health({ timeoutMs: 50 }));
        await vi.advanceTimersByTimeAsync(50);
        expect(override.value).toMatchObject({
          code: 'timeout',
          message: TIMEOUT_MESSAGE(50),
        });
      }
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
      expectNoCallerListeners(caller.signal);
    },
  );
});

describe('per-call health overrides', () => {
  useRetryClock();

  it('retries health with call maxRetries 2 and timeoutMs 5000 and cleans up', async () => {
    const inits: (RequestInit | undefined)[] = [];
    const urls: string[] = [];
    const times: number[] = [];
    const fetchImpl = vi.fn<typeof fetch>((input, init) => {
      times.push(Date.now() - RETRY_START);
      inits.push(init);
      urls.push(String(input));
      if (inits.length < 3) {
        return new Response('{"reason":"test"}', { status: 503 });
      }
      return new Response(JSON.stringify(HEALTH_PAYLOAD));
    });
    const caller = new AbortController();
    const client = clientWith({ maxRetries: 0, fetchImpl });
    const outcome = observe(
      client.health({ maxRetries: 2, timeoutMs: 5_000, signal: caller.signal }),
    );
    await vi.advanceTimersByTimeAsync(1_500);

    expect(outcome).toEqual({ state: 'resolved', value: HEALTH_PAYLOAD });
    expect(times).toEqual([0, 500, 1_500]);
    expect(urls).toEqual([
      `${BASE_URL}/v1/health`,
      `${BASE_URL}/v1/health`,
      `${BASE_URL}/v1/health`,
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    for (const init of inits) {
      expectCleanOverrideInit(init);
      expect(init).not.toHaveProperty('method');
      expect(init).not.toHaveProperty('body');
      expect(init).not.toHaveProperty('content-type');
      expect(new Headers(init?.headers).has('content-type')).toBe(false);
    }
    expect(vi.getTimerCount()).toBe(0);
    expectNoCallerListeners(caller.signal);
  });

  it('bounds health timeout with call timeoutMs 50 on client 30000 and cleans up', async () => {
    const { fetchImpl, times } = inTurn(hangsUntilAborted);
    const caller = new AbortController();
    const client = clientWith({ timeoutMs: 30_000, fetchImpl });
    const outcome = observe(client.health({ timeoutMs: 50, signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(50);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toMatchObject({ code: 'timeout', message: TIMEOUT_MESSAGE(50) });
    expect('cause' in (outcome.value as object)).toBe(false);
    expect(times).toEqual([0]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expectNoCallerListeners(caller.signal);
  });

  it('lowers health client maxRetries 3 to call maxRetries 0 on 503 and cleans up', async () => {
    const { fetchImpl, times } = inTurn(replies(503));
    const caller = new AbortController();
    const client = clientWith({ maxRetries: 3, fetchImpl });
    const outcome = observe(client.health({ maxRetries: 0, signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.state).toBe('rejected');
    expect(outcome.value).toMatchObject({ code: 'http_error', status: 503 });
    expect(times).toEqual([0]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expectCleanOverrideInit(fetchImpl.mock.calls[0]?.[1]);
    expect(vi.getTimerCount()).toBe(0);
    expectNoCallerListeners(caller.signal);
  });

  it.each([
    ['timeoutMs', { timeoutMs: 0 }, 'invalid_timeout', TIMEOUT_RANGE_MESSAGE],
    ['maxRetries', { maxRetries: -1 }, 'invalid_max_retries', MAX_RETRIES_RANGE_MESSAGE],
  ] as const)('rejects health invalid %s with Z and N', async (_key, overrides, code, message) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(HEALTH_PAYLOAD)));
    const caller = new AbortController();
    const client = clientWith({ fetchImpl });

    await expectRejectsWith(client.health({ ...overrides, signal: caller.signal }), code, message);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expectNoCallerListeners(caller.signal);
  });

  it('guard: health() and health({ signal }) keep URL, headers, retry, and abort behavior', async () => {
    const healthOk = async () => new Response(JSON.stringify(HEALTH_PAYLOAD));
    const retry = inTurn(replies(503), healthOk);
    const plainClient = clientWith({ maxRetries: 1, fetchImpl: retry.fetchImpl });
    const retryOutcome = observe(plainClient.health());
    await vi.advanceTimersByTimeAsync(500);
    expect(retryOutcome).toEqual({ state: 'resolved', value: HEALTH_PAYLOAD });
    expect(retry.times).toEqual([0, 500]);
    const urls = retry.fetchImpl.mock.calls.map(([input]) => String(input));
    expect(urls).toEqual([`${BASE_URL}/v1/health`, `${BASE_URL}/v1/health`]);
    const firstInit = retry.fetchImpl.mock.calls[0]?.[1];
    expect(firstInit).not.toHaveProperty('method');
    expect(firstInit).not.toHaveProperty('body');
    expect(new Headers(firstInit?.headers).get('accept')).toBe('application/json');
    expect(vi.getTimerCount()).toBe(0);

    const reason = new Error('caller stopped health');
    const signalFetch = vi.fn<typeof fetch>(hangsUntilAborted);
    const signalClient = clientWith({ fetchImpl: signalFetch });
    const preAborted = await rejectionOf(
      signalClient.health({ signal: AbortSignal.abort(reason) }),
    );
    expect(preAborted).toBe(reason);
    expect(signalFetch).not.toHaveBeenCalled();

    const controller = new AbortController();
    const liveOutcome = observe(signalClient.health({ signal: controller.signal }));
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(liveOutcome.state).toBe('rejected');
    expect(liveOutcome.value).toBe(reason);
    expect(signalFetch).toHaveBeenCalledTimes(1);
    expect(String(signalFetch.mock.calls[0]?.[0])).toBe(`${BASE_URL}/v1/health`);
    expectNoCallerListeners(controller.signal);
    expect(vi.getTimerCount()).toBe(0);
  });
});
