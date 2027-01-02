import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import {
  MAX_NOTION_PROXY_JSON_BODY_BYTES,
  MAX_NOTION_RESPONSE_BYTES,
  MAX_NOTION_TOKEN_LENGTH,
  NOTION_API_BASE_URL,
  NOTION_API_VERSION,
  NOTION_PROXY_TIMEOUT_MS,
  parseNotionProxyBody,
  parseNotionTokenHeader,
  proxyNotionRequest,
  validateNotionPath,
} from '../src/notion-proxy';
import { createApiServer, type ApiServerOptions } from '../src/server';

const WS = '11111111-1111-4111-8111-111111111111';
const OTHER_WS = '22222222-2222-4222-8222-222222222222';
const MISSING_WS = '99999999-9999-4999-8999-999999999999';
const ALICE_ID = resolveStubUserId('notion-proxy-alice');
const BOB_ID = resolveStubUserId('notion-proxy-bob');
const TOKEN = 'test-notion-token-0123456789abcdef';
const ORIGIN = 'https://app.example.test';

interface UpstreamCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string | undefined;
  readonly redirect: RequestRedirect | undefined;
  readonly credentials: RequestCredentials | undefined;
  readonly signal: AbortSignal | undefined;
}

function jsonResponse(
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function fakeFetch(respond: (call: UpstreamCall) => Response | Promise<Response>): {
  fetchImpl: typeof fetch;
  calls: UpstreamCall[];
} {
  const calls: UpstreamCall[] = [];
  const fetchImpl = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const call: UpstreamCall = {
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
      redirect: init?.redirect,
      credentials: init?.credentials,
      signal: init?.signal ?? undefined,
    };
    calls.push(call);
    return respond(call);
  };
  return { fetchImpl: fetchImpl as typeof fetch, calls };
}

function errorOf(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject');
}

function errorCode(json: unknown): string {
  return (json as { error?: { code?: string } } | undefined)?.error?.code ?? '';
}

function seededStore() {
  return createInMemoryWorkspacePageStore({
    workspaces: [
      { id: WS, name: 'Team', slug: 'notion-proxy-team', memberIds: [ALICE_ID] },
      { id: OTHER_WS, name: 'Other', slug: 'notion-proxy-other', memberIds: [BOB_ID] },
    ],
  });
}

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function startServer(options: ApiServerOptions = {}): Promise<string> {
  const server = createApiServer({ store: seededStore(), ...options });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
  return `http://127.0.0.1:${address.port}`;
}

interface CallOptions {
  readonly user?: string;
  readonly workspaceId?: string;
  readonly token?: string | null;
  readonly method?: string;
  readonly body?: unknown;
  readonly rawBody?: string;
  readonly headers?: Record<string, string>;
}

interface ProxyReply {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly json: unknown;
}

async function callProxy(base: string, options: CallOptions = {}): Promise<ProxyReply> {
  const headers: Record<string, string> = {
    authorization: `Bearer stub:${options.user ?? 'notion-proxy-alice'}`,
    ...(options.headers ?? {}),
  };
  if (options.token !== null) {
    headers['x-notion-token'] = options.token ?? TOKEN;
  }
  let payload: string | undefined;
  if (options.rawBody !== undefined) {
    payload = options.rawBody;
  } else if (options.body !== undefined) {
    payload = JSON.stringify(options.body);
  }
  if (payload !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${base}/v1/workspaces/${options.workspaceId ?? WS}/notion-api`, {
    method: options.method ?? 'POST',
    headers,
    ...(payload === undefined ? {} : { body: payload }),
  });
  const text = await response.text();
  let json: unknown;
  if (text !== '') {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return { status: response.status, headers: response.headers, text, json };
}

const INVALID_TOKENS: readonly (readonly [string, readonly string[] | undefined])[] = [
  ['missing', undefined],
  ['empty list', []],
  ['empty token', ['']],
  ['space', ['bad token']],
  ['tab', ['bad\ttoken']],
  ['line feed', ['bad\ntoken']],
  ['carriage return', ['bad\rtoken']],
  ['control', ['bad\u0000token']],
  ['non-ascii', ['bad-t\u00f6ken']],
  ['quote', ['bad"token']],
  ['backslash', ['bad\\token']],
  ['too long', ['a'.repeat(MAX_NOTION_TOKEN_LENGTH + 1)]],
  ['duplicate lines', ['one', 'two']],
];

const INVALID_PATHS: readonly (readonly [string, unknown])[] = [
  ['empty', ''],
  ['not a string', 42],
  ['no leading slash', 'v1/users'],
  ['absolute url', 'https://evil.example/v1/users'],
  ['protocol relative', '//evil.example/v1/users'],
  ['dot segment', '/v1/../users'],
  ['dot segment inside', '/v1/pages/../users'],
  ['single dot segment', '/v1/./users'],
  ['double slash', '/v1//users'],
  ['at sign', '/v1/pages/a@b'],
  ['fragment', '/v1/pages/abc#frag'],
  ['backslash', '/v1/pages/a\\b'],
  ['encoded dots', '/v1/pages/%2e%2e/users'],
  ['encoded slash', '/v1/pages/a%2fb'],
  ['percent in query', '/v1/users?filter=a%20b'],
  ['control char', '/v1/pages/a\nb'],
  ['nul', '/v1/pages/a\u0000b'],
  ['other version', '/v2/users'],
  ['empty after version', '/v1/'],
  ['trailing slash', '/v1/users/'],
  ['empty query', '/v1/users?'],
  ['space in query', '/v1/users?filter=a b'],
  ['colon in query', '/v1/users?filter=a:b'],
  ['too long', '/v1/pages/' + 'a'.repeat(1024)],
];

describe('Notion proxy helpers', () => {
  it('uses the same Notion base URL and version as the Notion client', () => {
    expect(NOTION_API_BASE_URL).toBe('https://api.notion.com');
    expect(NOTION_API_VERSION).toBe('2022-06-28');
    expect(NOTION_PROXY_TIMEOUT_MS).toBe(20_000);
    expect(MAX_NOTION_PROXY_JSON_BODY_BYTES).toBe(64 * 1024);
    expect(MAX_NOTION_RESPONSE_BYTES).toBe(5 * 1024 * 1024);
  });

  it.each([
    ['prefixless', 'plain-token_123'],
    ['secret prefix', 'secret_abc123'],
    ['ntn prefix', 'ntn_abc123'],
    ['base64-like', 'abc+/=._~-'],
    ['max length', 'a'.repeat(MAX_NOTION_TOKEN_LENGTH)],
  ])('accepts a %s token', (_label, token) => {
    expect(parseNotionTokenHeader([token])).toBe(token);
  });

  it.each(INVALID_TOKENS)('rejects a %s token header', (_label, lines) => {
    expect(errorOf(() => parseNotionTokenHeader(lines))).toMatchObject({
      code: 'invalid_notion_token',
    });
  });

  it.each([
    '/v1/users',
    '/v1/pages/11111111-1111-4111-8111-111111111111',
    '/v1/blocks/11111111-1111-4111-8111-111111111111/children?page_size=100',
    '/v1/blocks/abc-def/children?page_size=100&start_cursor=11111111-1111-4111-8111-111111111111',
    '/v1/databases/abc/query',
    '/v1/search',
    '/v1/users?filter=bot&page_size=10',
  ])('accepts path %s', (path) => {
    expect(validateNotionPath(path)).toBe(path);
  });

  it.each(INVALID_PATHS)('rejects path %s', (_label, path) => {
    expect(errorOf(() => validateNotionPath(path))).toMatchObject({
      code: 'invalid_notion_path',
    });
  });

  it('parses a GET body without a payload', () => {
    expect(parseNotionProxyBody({ method: 'GET', path: '/v1/users' })).toEqual({
      method: 'GET',
      path: '/v1/users',
    });
  });

  it.each(['POST', 'PATCH'] as const)('parses a %s body with a JSON object', (method) => {
    expect(
      parseNotionProxyBody({ method, path: '/v1/databases/abc/query', body: { page_size: 10 } }),
    ).toEqual({ method, path: '/v1/databases/abc/query', body: { page_size: 10 } });
  });

  it.each([
    ['unknown field', { method: 'GET', path: '/v1/users', extra: true }, 'invalid_body'],
    ['missing method', { path: '/v1/users' }, 'invalid_notion_method'],
    ['lowercase method', { method: 'get', path: '/v1/users' }, 'invalid_notion_method'],
    ['DELETE method', { method: 'DELETE', path: '/v1/users' }, 'invalid_notion_method'],
    ['non-string method', { method: 42, path: '/v1/users' }, 'invalid_notion_method'],
    ['missing path', { method: 'GET' }, 'invalid_notion_path'],
    ['bad path', { method: 'GET', path: '/v2/users' }, 'invalid_notion_path'],
    ['body on GET', { method: 'GET', path: '/v1/users', body: {} }, 'invalid_body'],
    ['array body', { method: 'POST', path: '/v1/search', body: [] }, 'invalid_body'],
    ['null body', { method: 'POST', path: '/v1/search', body: null }, 'invalid_body'],
    ['string body', { method: 'POST', path: '/v1/search', body: 'x' }, 'invalid_body'],
  ])('rejects a body with %s', (_label, body, code) => {
    expect(errorOf(() => parseNotionProxyBody(body as Record<string, unknown>))).toMatchObject({
      code,
    });
  });
});

describe('proxyNotionRequest upstream request', () => {
  it('sends a GET without body or content type and never puts the token in the URL', async () => {
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, { results: [] }));
    const result = await proxyNotionRequest({
      token: TOKEN,
      method: 'GET',
      path: '/v1/blocks/abc/children?page_size=100',
      fetchImpl,
    });
    expect(result).toEqual({ status: 200, body: { results: [] } });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    if (call === undefined) throw new Error('Expected one upstream call');
    expect(call.url).toBe('https://api.notion.com/v1/blocks/abc/children?page_size=100');
    expect(call.url).not.toContain(TOKEN);
    expect(call.method).toBe('GET');
    expect(call.headers.get('authorization')).toBe('Bearer ' + TOKEN);
    expect(call.headers.get('notion-version')).toBe('2022-06-28');
    expect(call.headers.get('accept')).toBe('application/json');
    expect(call.headers.get('content-type')).toBeNull();
    expect(call.headers.get('cookie')).toBeNull();
    expect(call.headers.get('x-notion-token')).toBeNull();
    expect(call.body).toBeUndefined();
    expect(call.redirect).toBe('error');
    expect(call.credentials).toBe('omit');
    expect(call.signal).toBeInstanceOf(AbortSignal);
  });

  it.each(['POST', 'PATCH'] as const)('sends a %s JSON body with content type', async (method) => {
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, { ok: true }));
    await proxyNotionRequest({
      token: TOKEN,
      method,
      path: '/v1/databases/abc/query',
      body: { page_size: 50 },
      fetchImpl,
    });
    const call = calls[0];
    if (call === undefined) throw new Error('Expected one upstream call');
    expect(call.method).toBe(method);
    expect(call.headers.get('content-type')).toBe('application/json');
    expect(call.body).toBe('{"page_size":50}');
  });

  it.each(['POST', 'PATCH'] as const)(
    'sends an empty object for a %s without body',
    async (method) => {
      const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, {}));
      await proxyNotionRequest({ token: TOKEN, method, path: '/v1/search', fetchImpl });
      const call = calls[0];
      if (call === undefined) throw new Error('Expected one upstream call');
      expect(call.headers.get('content-type')).toBe('application/json');
      expect(call.body).toBe('{}');
    },
  );
});

describe('proxyNotionRequest upstream answers', () => {
  it.each([200, 401, 404, 429, 503])(
    'passes through upstream status %s as data',
    async (status) => {
      const payload = { object: 'error', status, message: 'from upstream' };
      const { fetchImpl } = fakeFetch(() => jsonResponse(status, payload));
      const result = await proxyNotionRequest({
        token: TOKEN,
        method: 'GET',
        path: '/v1/users',
        fetchImpl,
      });
      expect(result).toEqual({ status, body: payload });
    },
  );

  it('includes retryAfter only when upstream sent Retry-After', async () => {
    const withHeader = fakeFetch(() =>
      jsonResponse(429, { message: 'slow down' }, { 'retry-after': '7' }),
    );
    expect(
      await proxyNotionRequest({
        token: TOKEN,
        method: 'GET',
        path: '/v1/users',
        fetchImpl: withHeader.fetchImpl,
      }),
    ).toEqual({ status: 429, body: { message: 'slow down' }, retryAfter: '7' });

    const withoutHeader = fakeFetch(() => jsonResponse(429, { message: 'slow down' }));
    const result = await proxyNotionRequest({
      token: TOKEN,
      method: 'GET',
      path: '/v1/users',
      fetchImpl: withoutHeader.fetchImpl,
    });
    expect(result).toEqual({ status: 429, body: { message: 'slow down' } });
    expect(Object.hasOwn(result, 'retryAfter')).toBe(false);
  });

  it('returns non-JSON text as a string and an empty body as null', async () => {
    const text = fakeFetch(() => new Response('<html>bad gateway</html>', { status: 503 }));
    expect(
      await proxyNotionRequest({
        token: TOKEN,
        method: 'GET',
        path: '/v1/users',
        fetchImpl: text.fetchImpl,
      }),
    ).toEqual({ status: 503, body: '<html>bad gateway</html>' });

    const empty = fakeFetch(() => new Response(null, { status: 204 }));
    expect(
      await proxyNotionRequest({
        token: TOKEN,
        method: 'GET',
        path: '/v1/users',
        fetchImpl: empty.fetchImpl,
      }),
    ).toEqual({ status: 204, body: null });

    const jsonNull = fakeFetch(() => jsonResponse(200, null));
    expect(
      await proxyNotionRequest({
        token: TOKEN,
        method: 'GET',
        path: '/v1/users',
        fetchImpl: jsonNull.fetchImpl,
      }),
    ).toEqual({ status: 200, body: null });
  });
});

describe('proxyNotionRequest failures and safety', () => {
  it('maps a network error to notion_unreachable without echoing the error', async () => {
    const secret = 'ntn_network_probe_123456';
    const fetchImpl = (async () => {
      throw new Error('failed with ' + secret);
    }) as typeof fetch;
    const error = await rejectionOf(
      proxyNotionRequest({ token: secret, method: 'GET', path: '/v1/users', fetchImpl }),
    );
    expect(error).toMatchObject({ code: 'notion_unreachable' });
    expect((error as Error).message).not.toContain(secret);
  });

  it('maps a timeout to notion_timeout', async () => {
    const fetchImpl = ((_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal === undefined) {
          reject(new Error('missing signal'));
          return;
        }
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })) as typeof fetch;
    const error = await rejectionOf(
      proxyNotionRequest({
        token: TOKEN,
        method: 'GET',
        path: '/v1/users',
        fetchImpl,
        timeoutMs: 15,
      }),
    );
    expect(error).toMatchObject({ code: 'notion_timeout' });
  });

  it('times out even when fetchImpl ignores the abort signal', async () => {
    let rejectLater: ((error: Error) => void) | undefined;
    const fetchImpl = (() =>
      new Promise<Response>((_resolve, reject) => {
        rejectLater = reject;
      })) as typeof fetch;
    const error = await rejectionOf(
      proxyNotionRequest({
        token: TOKEN,
        method: 'GET',
        path: '/v1/users',
        fetchImpl,
        timeoutMs: 15,
      }),
    );
    expect(error).toMatchObject({ code: 'notion_timeout' });
    rejectLater?.(new Error('late failure'));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('times out while reading the upstream body', async () => {
    const fetchImpl = ((
      _input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
            once: true,
          });
        },
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    }) as typeof fetch;
    const error = await rejectionOf(
      proxyNotionRequest({
        token: TOKEN,
        method: 'GET',
        path: '/v1/users',
        fetchImpl,
        timeoutMs: 15,
      }),
    );
    expect(error).toMatchObject({ code: 'notion_timeout' });
  });

  it('maps an upstream body read failure to notion_unreachable', async () => {
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error('stream failed'));
          },
        }),
        { status: 200 },
      )) as typeof fetch;
    const error = await rejectionOf(
      proxyNotionRequest({ token: TOKEN, method: 'GET', path: '/v1/users', fetchImpl }),
    );
    expect(error).toMatchObject({ code: 'notion_unreachable' });
  });

  it('refuses redirects without following them', async () => {
    const { fetchImpl, calls } = fakeFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example/steal' },
        }),
    );
    const error = await rejectionOf(
      proxyNotionRequest({ token: TOKEN, method: 'GET', path: '/v1/users', fetchImpl }),
    );
    expect(error).toMatchObject({ code: 'notion_unreachable' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.redirect).toBe('error');
  });

  it('refuses an upstream response whose url is another origin', async () => {
    const { fetchImpl } = fakeFetch(() => {
      const response = jsonResponse(200, { leaked: 'upstream body' });
      Object.defineProperty(response, 'url', { value: 'https://evil.example/v1/users' });
      return response;
    });
    const error = await rejectionOf(
      proxyNotionRequest({ token: TOKEN, method: 'GET', path: '/v1/users', fetchImpl }),
    );
    expect(error).toMatchObject({ code: 'notion_unreachable' });
    expect((error as Error).message).not.toContain('upstream body');
  });

  it('accepts an upstream response whose url is the Notion origin', async () => {
    const { fetchImpl } = fakeFetch(() => {
      const response = jsonResponse(200, { ok: true });
      Object.defineProperty(response, 'url', { value: 'https://api.notion.com/v1/users' });
      return response;
    });
    const result = await proxyNotionRequest({
      token: TOKEN,
      method: 'GET',
      path: '/v1/users',
      fetchImpl,
    });
    expect(result).toEqual({ status: 200, body: { ok: true } });
  });

  it('refuses an upstream response marked as redirected', async () => {
    const { fetchImpl } = fakeFetch(() => {
      const response = jsonResponse(200, { leaked: 'upstream body' });
      Object.defineProperty(response, 'redirected', { value: true });
      return response;
    });
    const error = await rejectionOf(
      proxyNotionRequest({ token: TOKEN, method: 'GET', path: '/v1/users', fetchImpl }),
    );
    expect(error).toMatchObject({ code: 'notion_unreachable' });
    expect((error as Error).message).not.toContain('upstream body');
  });

  it('rejects an upstream body over the 5 MiB cap by streaming', async () => {
    const huge = 'x'.repeat(MAX_NOTION_RESPONSE_BYTES + 1);
    const { fetchImpl } = fakeFetch(() => new Response(huge, { status: 200 }));
    const error = await rejectionOf(
      proxyNotionRequest({ token: TOKEN, method: 'GET', path: '/v1/users', fetchImpl }),
    );
    expect(error).toMatchObject({ code: 'notion_response_too_large' });
  });

  it('rejects an upstream Content-Length over the 5 MiB cap', async () => {
    const { fetchImpl } = fakeFetch(
      () =>
        new Response('{}', {
          status: 200,
          headers: { 'content-length': String(MAX_NOTION_RESPONSE_BYTES + 1) },
        }),
    );
    const error = await rejectionOf(
      proxyNotionRequest({ token: TOKEN, method: 'GET', path: '/v1/users', fetchImpl }),
    );
    expect(error).toMatchObject({ code: 'notion_response_too_large' });
  });

  it('redacts the token from upstream JSON, text and Retry-After', async () => {
    const secret = 'ntn_echo_probe_9f8e7d6c5b4a3c2d1e';
    const echoed = fakeFetch(() =>
      jsonResponse(
        401,
        { message: 'bad token ' + secret, request_id: 'req-1' },
        {
          'retry-after': secret,
        },
      ),
    );
    const result = await proxyNotionRequest({
      token: secret,
      method: 'GET',
      path: '/v1/users',
      fetchImpl: echoed.fetchImpl,
    });
    expect(result).toEqual({
      status: 401,
      body: { message: 'bad token [REDACTED]', request_id: 'req-1' },
      retryAfter: '[REDACTED]',
    });
    expect(JSON.stringify(result)).not.toContain(secret);

    const plain = fakeFetch(() => new Response('saw ' + secret, { status: 500 }));
    const plainResult = await proxyNotionRequest({
      token: secret,
      method: 'GET',
      path: '/v1/users',
      fetchImpl: plain.fetchImpl,
    });
    expect(plainResult).toEqual({ status: 500, body: 'saw [REDACTED]' });
    expect(JSON.stringify(plainResult)).not.toContain(secret);
  });

  it('does not leave the token behind when it matches the default marker', async () => {
    const secret = '[REDACTED]';
    const { fetchImpl } = fakeFetch(() => jsonResponse(401, { message: 'echo ' + secret }));
    const result = await proxyNotionRequest({
      token: secret,
      method: 'GET',
      path: '/v1/users',
      fetchImpl,
    });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('does not rewrite unrelated strings when the token is short', async () => {
    const upstream = { id: 'abc-123', message: 'a cat sat', items: ['a', 'plain'] };
    const { fetchImpl } = fakeFetch(() => jsonResponse(200, upstream));
    const result = await proxyNotionRequest({
      token: 'a',
      method: 'GET',
      path: '/v1/users',
      fetchImpl,
    });
    expect(result).toEqual({ status: 200, body: upstream });
  });

  it('redacts a long token in nested JSON strings and keys without changing the shape', async () => {
    const secret = 'ntn_nested_probe_0123456789abcdef';
    const { fetchImpl } = fakeFetch(() =>
      jsonResponse(401, {
        message: 'rejected ' + secret,
        [secret]: ['before ' + secret, { [secret]: secret, count: 3 }],
        ok: true,
      }),
    );
    const result = await proxyNotionRequest({
      token: secret,
      method: 'GET',
      path: '/v1/users',
      fetchImpl,
    });
    expect(result).toEqual({
      status: 401,
      body: {
        message: 'rejected [REDACTED]',
        '[REDACTED]': ['before [REDACTED]', { '[REDACTED]': '[REDACTED]', count: 3 }],
        ok: true,
      },
    });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('keeps a JSON object body an object when a long numeric token matches a number', async () => {
    const secret = '12345678';
    const { fetchImpl } = fakeFetch(() =>
      jsonResponse(200, { count: 12345678, message: 'id ' + secret, ok: true }),
    );
    const result = await proxyNotionRequest({
      token: secret,
      method: 'GET',
      path: '/v1/users',
      fetchImpl,
    });
    expect(result).toEqual({
      status: 200,
      body: { count: '[REDACTED]', message: 'id [REDACTED]', ok: true },
    });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('never echoes the token in validation errors', async () => {
    const secret = 'ntn_validation_probe_1234567890';
    const cases: (() => Promise<unknown>)[] = [
      () =>
        proxyNotionRequest({
          token: secret,
          method: 'GET',
          path: '/v1/../users',
          fetchImpl: fakeFetch(() => jsonResponse(200, {})).fetchImpl,
        }),
      () =>
        proxyNotionRequest({
          token: secret,
          method: 'GET',
          path: 'https://evil.example/v1/users',
          fetchImpl: fakeFetch(() => jsonResponse(200, {})).fetchImpl,
        }),
      () =>
        proxyNotionRequest({
          token: secret + ' bad',
          method: 'GET',
          path: '/v1/users',
          fetchImpl: fakeFetch(() => jsonResponse(200, {})).fetchImpl,
        }),
    ];
    for (const run of cases) {
      const error = await rejectionOf(run());
      expect((error as Error).message).not.toContain(secret);
    }
  });
});

describe('POST /v1/workspaces/:workspaceId/notion-api', () => {
  it('forwards a member request and wraps the upstream answer', async () => {
    const upstream = { results: [{ id: 'page-1' }], has_more: false };
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, upstream));
    const base = await startServer({ notionFetch: fetchImpl });
    const reply = await callProxy(base, {
      headers: { cookie: 'session=secret', 'x-other': 'value' },
      body: { method: 'GET', path: '/v1/users?page_size=100' },
    });
    expect(reply.status).toBe(200);
    expect(reply.headers.get('content-type')).toBe('application/json');
    expect(reply.headers.get('cache-control')).toBe('no-store');
    expect(reply.json).toEqual({ status: 200, body: upstream });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    if (call === undefined) throw new Error('Expected one upstream call');
    expect(call.url).toBe('https://api.notion.com/v1/users?page_size=100');
    expect(call.method).toBe('GET');
    expect(call.headers.get('authorization')).toBe('Bearer ' + TOKEN);
    expect(call.headers.get('notion-version')).toBe('2022-06-28');
    expect(call.headers.get('accept')).toBe('application/json');
    expect(call.headers.get('content-type')).toBeNull();
    expect(call.headers.get('cookie')).toBeNull();
    expect(call.headers.get('x-other')).toBeNull();
    expect(call.headers.get('x-notion-token')).toBeNull();
    expect(call.body).toBeUndefined();
    expect(call.redirect).toBe('error');
    expect(call.credentials).toBe('omit');
  });

  it('refuses non-members with the workspace refusal and never calls Notion', async () => {
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, {}));
    const base = await startServer({ notionFetch: fetchImpl });
    const cases = [
      { user: 'notion-proxy-bob', workspaceId: WS },
      { user: 'notion-proxy-alice', workspaceId: OTHER_WS },
      { user: 'notion-proxy-alice', workspaceId: MISSING_WS },
    ];
    for (const item of cases) {
      const reply = await callProxy(base, {
        ...item,
        body: { method: 'GET', path: '/v1/users' },
      });
      expect(reply.status).toBe(404);
      expect(errorCode(reply.json)).toBe('workspace_not_found');
      expect(reply.text).not.toContain(TOKEN);
    }
    expect(calls).toHaveLength(0);
  });

  it('rejects a non-UUID workspace id', async () => {
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, {}));
    const base = await startServer({ notionFetch: fetchImpl });
    const reply = await callProxy(base, {
      workspaceId: 'not-a-uuid',
      body: { method: 'GET', path: '/v1/users' },
    });
    expect(reply.status).toBe(400);
    expect(errorCode(reply.json)).toBe('invalid_workspace_id');
    expect(calls).toHaveLength(0);
  });

  it('requires the workspace bearer stub token first', async () => {
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, {}));
    const base = await startServer({ notionFetch: fetchImpl });
    const response = await fetch(`${base}/v1/workspaces/${WS}/notion-api`, {
      method: 'POST',
      headers: { 'x-notion-token': TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'GET', path: '/v1/users' }),
    });
    expect(response.status).toBe(401);
    expect(errorCode(await response.json())).toBe('invalid_token');
    expect(calls).toHaveLength(0);
  });

  it('rejects other HTTP methods with 405 and Allow: POST', async () => {
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, {}));
    const base = await startServer({ notionFetch: fetchImpl });
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
      const reply = await callProxy(base, {
        method,
        ...(method === 'GET' ? {} : { body: { method: 'GET', path: '/v1/users' } }),
      });
      expect(reply.status, method).toBe(405);
      expect(reply.headers.get('allow')).toBe('POST');
      expect(errorCode(reply.json)).toBe('method_not_allowed');
    }
    expect(calls).toHaveLength(0);
  });

  it('rejects missing, malformed and oversized token headers without calling Notion', async () => {
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, {}));
    const base = await startServer({ notionFetch: fetchImpl });
    const cases: readonly (readonly [string, string | null])[] = [
      ['missing', null],
      ['empty', ''],
      ['space', 'bad token'],
      ['too long', 'a'.repeat(MAX_NOTION_TOKEN_LENGTH + 1)],
    ];
    for (const [label, token] of cases) {
      const reply = await callProxy(base, {
        token,
        body: { method: 'GET', path: '/v1/users' },
      });
      expect(reply.status, label).toBe(400);
      expect(errorCode(reply.json), label).toBe('invalid_notion_token');
      if (token !== null && token.length > 0) {
        expect(reply.text).not.toContain(token);
      }
    }
    expect(calls).toHaveLength(0);
  });

  it.each(['DELETE', 'PUT', 'get', 'GET '])('rejects upstream method %j', async (method) => {
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, {}));
    const base = await startServer({ notionFetch: fetchImpl });
    const reply = await callProxy(base, {
      body: { method, path: '/v1/users' },
    });
    expect(reply.status).toBe(400);
    expect(errorCode(reply.json)).toBe('invalid_notion_method');
    expect(calls).toHaveLength(0);
  });

  it('rejects a missing or non-string upstream method', async () => {
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, {}));
    const base = await startServer({ notionFetch: fetchImpl });
    for (const body of [{ path: '/v1/users' }, { method: 7, path: '/v1/users' }]) {
      const reply = await callProxy(base, { body });
      expect(reply.status).toBe(400);
      expect(errorCode(reply.json)).toBe('invalid_notion_method');
    }
    expect(calls).toHaveLength(0);
  });

  it.each(INVALID_PATHS)('rejects invalid upstream path %s', async (_label, path) => {
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, {}));
    const base = await startServer({ notionFetch: fetchImpl });
    const reply = await callProxy(base, {
      body: { method: 'GET', path },
    });
    expect(reply.status).toBe(400);
    expect(errorCode(reply.json)).toBe('invalid_notion_path');
    expect(calls).toHaveLength(0);
  });

  it('rejects a request body over 64 KiB', async () => {
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, {}));
    const base = await startServer({ notionFetch: fetchImpl });
    const reply = await callProxy(base, {
      body: {
        method: 'POST',
        path: '/v1/search',
        body: { pad: 'x'.repeat(MAX_NOTION_PROXY_JSON_BODY_BYTES) },
      },
    });
    expect(reply.status).toBe(413);
    expect(errorCode(reply.json)).toBe('payload_too_large');
    expect(reply.headers.get('connection')).toBe('close');
    expect(calls).toHaveLength(0);
  });

  it('accepts a request body below 64 KiB', async () => {
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, {}));
    const base = await startServer({ notionFetch: fetchImpl });
    const pad = 'x'.repeat(60_000);
    const reply = await callProxy(base, {
      body: { method: 'POST', path: '/v1/search', body: { pad } },
    });
    expect(reply.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toBe(JSON.stringify({ pad }));
  });

  it('rejects a deeply nested body under 64 KiB with 400 invalid_body', async () => {
    const depth = 10_000;
    const rawBody =
      '{"method":"POST","path":"/v1/search","body":' +
      '{"a":'.repeat(depth) +
      '1' +
      '}'.repeat(depth) +
      '}';
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, {}));
    const base = await startServer({ notionFetch: fetchImpl });
    const reply = await callProxy(base, { rawBody });
    expect(reply.status).toBe(400);
    expect(errorCode(reply.json)).toBe('invalid_body');
    expect(calls).toHaveLength(0);
  });

  it('rejects malformed and non-object JSON bodies', async () => {
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, {}));
    const base = await startServer({ notionFetch: fetchImpl });
    for (const [label, rawBody] of [
      ['malformed', '{"method":'],
      ['array', '[]'],
    ] as const) {
      const reply = await callProxy(base, { rawBody });
      expect(reply.status, label).toBe(400);
      expect(errorCode(reply.json), label).toBe('invalid_json');
    }
    const empty = await callProxy(base, {});
    expect(empty.status).toBe(400);
    expect(errorCode(empty.json)).toBe('invalid_json');
    expect(calls).toHaveLength(0);
  });

  it('rejects unknown body fields and a non-object upstream body', async () => {
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, {}));
    const base = await startServer({ notionFetch: fetchImpl });
    const cases = [
      { method: 'GET', path: '/v1/users', extra: 1 },
      { method: 'POST', path: '/v1/search', body: [] },
      { method: 'GET', path: '/v1/users', body: {} },
    ];
    for (const body of cases) {
      const reply = await callProxy(base, { body });
      expect(reply.status).toBe(400);
      expect(errorCode(reply.json)).toBe('invalid_body');
    }
    expect(calls).toHaveLength(0);
  });

  it.each(['POST', 'PATCH'] as const)(
    'forwards the JSON body and content type for %s',
    async (method) => {
      const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, { ok: true }));
      const base = await startServer({ notionFetch: fetchImpl });
      const reply = await callProxy(base, {
        body: { method, path: '/v1/databases/abc/query', body: { page_size: 25 } },
      });
      expect(reply.status).toBe(200);
      const call = calls[0];
      if (call === undefined) throw new Error('Expected one upstream call');
      expect(call.method).toBe(method);
      expect(call.headers.get('content-type')).toBe('application/json');
      expect(call.body).toBe('{"page_size":25}');
    },
  );

  it.each([200, 401, 404, 429, 503])(
    'returns upstream status %s inside a 200 envelope',
    async (status) => {
      const upstreamBody = { object: 'error', status, message: 'from notion' };
      const { fetchImpl } = fakeFetch(() =>
        jsonResponse(status, upstreamBody, status === 429 ? { 'retry-after': '3' } : {}),
      );
      const base = await startServer({ notionFetch: fetchImpl });
      const reply = await callProxy(base, { body: { method: 'GET', path: '/v1/users' } });
      expect(reply.status).toBe(200);
      expect(reply.json).toEqual({
        status,
        body: upstreamBody,
        ...(status === 429 ? { retryAfter: '3' } : {}),
      });
    },
  );

  it('answers 502 notion_unreachable when Notion cannot be reached', async () => {
    const secret = 'ntn_unreachable_probe_123456';
    const fetchImpl = (async () => {
      throw new Error('connect failed with ' + secret);
    }) as typeof fetch;
    const base = await startServer({ notionFetch: fetchImpl });
    const reply = await callProxy(base, {
      token: secret,
      body: { method: 'GET', path: '/v1/users' },
    });
    expect(reply.status).toBe(502);
    expect(errorCode(reply.json)).toBe('notion_unreachable');
    expect(reply.text).not.toContain(secret);
  });

  it('answers 504 notion_timeout when Notion does not answer', async () => {
    const fetchImpl = ((_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal === undefined) {
          reject(new Error('missing signal'));
          return;
        }
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })) as typeof fetch;
    const base = await startServer({ notionFetch: fetchImpl, notionTimeoutMs: 20 });
    const started = Date.now();
    const reply = await callProxy(base, { body: { method: 'GET', path: '/v1/users' } });
    expect(reply.status).toBe(504);
    expect(errorCode(reply.json)).toBe('notion_timeout');
    expect(reply.text).not.toContain(TOKEN);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('answers 502 notion_response_too_large when Notion sends more than 5 MiB', async () => {
    const { fetchImpl } = fakeFetch(
      () => new Response('x'.repeat(MAX_NOTION_RESPONSE_BYTES + 1), { status: 200 }),
    );
    const base = await startServer({ notionFetch: fetchImpl });
    const reply = await callProxy(base, { body: { method: 'GET', path: '/v1/users' } });
    expect(reply.status).toBe(502);
    expect(errorCode(reply.json)).toBe('notion_response_too_large');
  });

  it('never returns the token when the upstream echoes it', async () => {
    const secret = 'ntn_echo_route_probe_123456';
    const { fetchImpl } = fakeFetch(() =>
      jsonResponse(401, { message: 'bad ' + secret }, { 'retry-after': secret }),
    );
    const base = await startServer({ notionFetch: fetchImpl });
    const reply = await callProxy(base, {
      token: secret,
      body: { method: 'GET', path: '/v1/users' },
    });
    expect(reply.status).toBe(200);
    expect(reply.text).not.toContain(secret);
    expect(reply.json).toEqual({
      status: 401,
      body: { message: 'bad [REDACTED]' },
      retryAfter: '[REDACTED]',
    });
  });

  it('never includes the token in any proxy error answer', async () => {
    const secret = 'ntn_error_route_probe_123456';
    const { fetchImpl } = fakeFetch(() => jsonResponse(200, {}));
    const base = await startServer({ notionFetch: fetchImpl });
    const cases = [
      { method: 'GET', path: '/v1/../users' },
      { method: 'DELETE', path: '/v1/users' },
      { method: 'GET', path: '/v1/users', extra: true },
      { method: 'GET', path: 'https://evil.example/v1/users' },
    ];
    for (const body of cases) {
      const reply = await callProxy(base, { token: secret, body });
      expect(reply.status).toBeGreaterThanOrEqual(400);
      expect(reply.text).not.toContain(secret);
    }
  });

  it('allows x-notion-token in the CORS preflight of this route only', async () => {
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, {}));
    const base = await startServer({ notionFetch: fetchImpl, corsOrigin: ORIGIN });
    const preflight = await fetch(`${base}/v1/workspaces/${WS}/notion-api`, {
      method: 'OPTIONS',
      headers: {
        origin: ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type, x-notion-token',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(preflight.headers.get('access-control-allow-methods')).toBe('POST');
    expect(preflight.headers.get('access-control-allow-headers')).toBe(
      'authorization, content-type, x-notion-token',
    );
    await preflight.text();

    const other = await fetch(`${base}/v1/workspaces/${WS}/pages`, {
      method: 'OPTIONS',
      headers: { origin: ORIGIN, 'access-control-request-method': 'GET' },
    });
    expect(other.status).toBe(204);
    expect(other.headers.get('access-control-allow-headers')).toBe('authorization, content-type');
    await other.text();
    expect(calls).toHaveLength(0);
  });
});
