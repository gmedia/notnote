import { getEventListeners } from 'node:events';
import { NotNoteError } from '@notnote/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, NotNoteHttpError, type SdkOptions, type SdkRequestInit } from '../src/index';

const BASE_URL = 'https://notnote.example';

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
