import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import { NotionHttpError } from '@notnote/notion-import';
import { ApiClientError } from '../src/api.js';
import {
  createNotionProxyFetch,
  createNotionProxySource,
  describeNotionApiError,
  parseNotionPageIdOrUrl,
} from '../src/import/notion-api-source.js';

const PAGE = '0123456789abcdef0123456789abcdef';
const PAGE_DASHED = '01234567-89ab-cdef-0123-456789abcdef';
const OTHER = '11111111111111111111111111111111';
const TOKEN = 'secret_test_token_1234567890';

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface ProxyCall {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

interface ProxyRequest {
  readonly method: string;
  readonly path: string;
  readonly body?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordingProxy(handler: (request: ProxyRequest) => Response | Promise<Response>): {
  readonly fetchImpl: typeof fetch;
  readonly calls: ProxyCall[];
} {
  const calls: ProxyCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    let body: Record<string, unknown> = {};
    if (typeof init?.body === 'string') {
      const parsed: unknown = JSON.parse(init.body);
      if (isRecord(parsed)) body = parsed;
    }
    calls.push({ url: raw, method: init?.method, headers, body });
    const method = typeof body['method'] === 'string' ? body['method'] : 'GET';
    const path = typeof body['path'] === 'string' ? body['path'] : '';
    const inner = body['body'];
    return handler({
      method,
      path,
      ...(isRecord(inner) ? { body: inner } : {}),
    });
  };
  return { fetchImpl, calls };
}

describe('parseNotionPageIdOrUrl', () => {
  it('normalizes raw IDs with or without dashes and in any case', () => {
    expect(parseNotionPageIdOrUrl(PAGE)).toBe(PAGE_DASHED);
    expect(parseNotionPageIdOrUrl(PAGE.toUpperCase())).toBe(PAGE_DASHED);
    expect(parseNotionPageIdOrUrl(PAGE_DASHED)).toBe(PAGE_DASHED);
    expect(parseNotionPageIdOrUrl(`  ${PAGE}  `)).toBe(PAGE_DASHED);
  });

  it('reads the page ID from Notion links with a title and query', () => {
    expect(parseNotionPageIdOrUrl(`https://www.notion.so/Launch-plan-${PAGE}`)).toBe(PAGE_DASHED);
    expect(
      parseNotionPageIdOrUrl(`https://www.notion.so/team/Launch-plan-${PAGE}?v=${OTHER}&pvs=4`),
    ).toBe(PAGE_DASHED);
    expect(parseNotionPageIdOrUrl(`https://notion.so/${PAGE_DASHED}`)).toBe(PAGE_DASHED);
    expect(parseNotionPageIdOrUrl(`https://team.notion.site/Page-${PAGE}`)).toBe(PAGE_DASHED);
  });

  it('rejects invalid input with a clear message', () => {
    const invalid = [
      '',
      '   ',
      'not-a-page',
      PAGE.slice(0, 31),
      `${PAGE}0`,
      `https://example.com/Title-${PAGE}`,
      'https://www.notion.so/no-id-here',
      'https://www.notion.so/Title-zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
    ];
    for (const input of invalid) {
      expect(() => parseNotionPageIdOrUrl(input)).toThrow(
        /Notion page link or 32-character page ID/,
      );
    }
  });
});

describe('createNotionProxyFetch', () => {
  it('sends the proxy path, method, body and token header and maps retry-after', async () => {
    const proxy = recordingProxy(() =>
      json(200, { status: 200, body: { ok: true }, retryAfter: '7' }),
    );
    const proxyFetch = createNotionProxyFetch({
      workspaceId: 'ws one',
      subject: 'alice',
      token: TOKEN,
      fetchImpl: proxy.fetchImpl,
    });
    const response = await proxyFetch('https://api.notion.com/v1/search', {
      method: 'POST',
      headers: new Headers({ authorization: `Bearer ${TOKEN}` }),
      body: JSON.stringify({ page_size: 1 }),
    });

    expect(proxy.calls).toHaveLength(1);
    const call = proxy.calls[0];
    expect(call?.url).toBe('/v1/workspaces/ws%20one/notion-api');
    expect(call?.method).toBe('POST');
    expect(call?.headers.get('authorization')).toBe('Bearer stub:alice');
    expect(call?.headers.get('x-notion-token')).toBe(TOKEN);
    expect(call?.headers.get('content-type')).toBe('application/json');
    expect(call?.body).toEqual({ method: 'POST', path: '/v1/search', body: { page_size: 1 } });
    expect(call?.url).not.toContain(TOKEN);
    expect(JSON.stringify(call?.body)).not.toContain(TOKEN);
    expect(response.status).toBe(200);
    expect(response.headers.get('retry-after')).toBe('7');
    expect(await response.json()).toEqual({ ok: true });
  });

  it('keeps a GET query string and sends no body key', async () => {
    const proxy = recordingProxy(() => json(200, { status: 204, body: null }));
    const proxyFetch = createNotionProxyFetch({
      workspaceId: 'ws-1',
      subject: 'alice',
      token: TOKEN,
      fetchImpl: proxy.fetchImpl,
    });
    const response = await proxyFetch(
      'https://api.notion.com/v1/blocks/abc/children?start_cursor=cur&page_size=2',
      { method: 'GET' },
    );

    expect(proxy.calls[0]?.body).toEqual({
      method: 'GET',
      path: '/v1/blocks/abc/children?start_cursor=cur&page_size=2',
    });
    expect(Object.hasOwn(proxy.calls[0]?.body ?? {}, 'body')).toBe(false);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
  });

  it('passes a string upstream body through', async () => {
    const proxy = recordingProxy(() => json(200, { status: 200, body: 'plain text' }));
    const proxyFetch = createNotionProxyFetch({
      workspaceId: 'ws-1',
      subject: 'alice',
      token: TOKEN,
      fetchImpl: proxy.fetchImpl,
    });
    const response = await proxyFetch('https://api.notion.com/v1/users', { method: 'GET' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('plain text');
  });

  it('keeps a proxy error status and flattens its message for the Notion client', async () => {
    const proxy = recordingProxy(() =>
      json(502, {
        error: { code: 'notion_unreachable', message: 'Notion API request failed' },
      }),
    );
    const proxyFetch = createNotionProxyFetch({
      workspaceId: 'ws-1',
      subject: 'alice',
      token: TOKEN,
      fetchImpl: proxy.fetchImpl,
    });
    const response = await proxyFetch('https://api.notion.com/v1/search', { method: 'GET' });
    expect(response.status).toBe(502);
    const body: unknown = await response.json();
    expect(body).toEqual({
      object: 'error',
      code: 'notion_unreachable',
      message: 'Notion API request failed',
    });
    expect(JSON.stringify(body)).not.toContain(TOKEN);
  });

  it('throws when the NotNote API cannot be reached and rejects foreign URLs', async () => {
    const failing: typeof fetch = () => Promise.reject(new TypeError('offline'));
    const proxyFetch = createNotionProxyFetch({
      workspaceId: 'ws-1',
      subject: 'alice',
      token: TOKEN,
      fetchImpl: failing,
    });
    await expect(proxyFetch('https://api.notion.com/v1/search', { method: 'GET' })).rejects.toThrow(
      'offline',
    );

    const proxy = recordingProxy(() => json(200, { status: 200, body: {} }));
    const guarded = createNotionProxyFetch({
      workspaceId: 'ws-1',
      subject: 'alice',
      token: TOKEN,
      fetchImpl: proxy.fetchImpl,
    });
    await expect(guarded('https://example.com/v1/search', { method: 'GET' })).rejects.toThrow(
      'Unsupported Notion URL',
    );
    expect(proxy.calls).toHaveLength(0);
  });
});

describe('createNotionProxySource', () => {
  it('surfaces an upstream 401 message without leaking the token', async () => {
    const proxy = recordingProxy(() =>
      json(200, {
        status: 401,
        body: {
          object: 'error',
          status: 401,
          code: 'unauthorized',
          message: `API token is invalid. ${TOKEN}`,
        },
      }),
    );
    const source = createNotionProxySource({
      workspaceId: 'ws-1',
      subject: 'alice',
      token: TOKEN,
      fetchImpl: proxy.fetchImpl,
    });
    const failure: unknown = await source.search({ pageSize: 1, maxPages: 1 }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(NotionHttpError);
    const httpError = failure as NotionHttpError;
    expect(httpError.status).toBe(401);
    expect(httpError.message).toContain('API token is invalid.');
    expect(httpError.message).not.toContain(TOKEN);
    expect(proxy.calls[0]?.url).not.toContain(TOKEN);
    expect(JSON.stringify(proxy.calls[0]?.body)).not.toContain(TOKEN);
  });

  it('returns only the root page when a root page is given', async () => {
    const root = { object: 'page', id: PAGE, properties: {} };
    const other = { object: 'page', id: OTHER, properties: {} };
    const proxy = recordingProxy(({ method, path }) => {
      if (method === 'POST' && path === '/v1/search') {
        return json(200, {
          status: 200,
          body: { results: [other, root], has_more: false, next_cursor: null },
        });
      }
      return json(200, { status: 404, body: { code: 'object_not_found', message: path } });
    });
    const source = createNotionProxySource({
      workspaceId: 'ws-1',
      subject: 'alice',
      token: TOKEN,
      rootPageId: `https://www.notion.so/Launch-${PAGE}`,
      fetchImpl: proxy.fetchImpl,
    });
    const found = await source.search();
    expect(found).toEqual([root]);
    expect(proxy.calls.map((call) => call.body['path'])).toEqual(['/v1/search']);
  });

  it('falls back to the page endpoint when the root page is not in the first search answer', async () => {
    const root = { object: 'page', id: PAGE, properties: {} };
    const other = { object: 'page', id: OTHER, properties: {} };
    const proxy = recordingProxy(({ method, path }) => {
      if (method === 'POST' && path === '/v1/search') {
        return json(200, {
          status: 200,
          body: { results: [other], has_more: false, next_cursor: null },
        });
      }
      if (method === 'GET' && path === `/v1/pages/${PAGE_DASHED}`) {
        return json(200, { status: 200, body: root });
      }
      return json(200, { status: 404, body: { code: 'object_not_found', message: path } });
    });
    const source = createNotionProxySource({
      workspaceId: 'ws-1',
      subject: 'alice',
      token: TOKEN,
      rootPageId: PAGE,
      fetchImpl: proxy.fetchImpl,
    });
    const found = await source.search({ pageSize: 1, maxPages: 1 });
    expect(found).toEqual([root]);
    expect(proxy.calls.map((call) => call.body['path'])).toEqual([
      '/v1/search',
      `/v1/pages/${PAGE_DASHED}`,
    ]);
  });

  it('lists every shared object when no root page is given', async () => {
    const root = { object: 'page', id: PAGE, properties: {} };
    const other = { object: 'page', id: OTHER, properties: {} };
    const proxy = recordingProxy(() =>
      json(200, {
        status: 200,
        body: { results: [root, other], has_more: false, next_cursor: null },
      }),
    );
    const source = createNotionProxySource({
      workspaceId: 'ws-1',
      subject: 'alice',
      token: TOKEN,
      fetchImpl: proxy.fetchImpl,
    });
    expect(await source.search()).toEqual([root, other]);
  });

  it('turns a proxy 502 into target_unreachable after the client retries', async () => {
    const proxy = recordingProxy(() =>
      json(502, {
        error: { code: 'notion_unreachable', message: 'Notion API request failed' },
      }),
    );
    let clock = 0;
    const source = createNotionProxySource({
      workspaceId: 'ws-1',
      subject: 'alice',
      token: TOKEN,
      fetchImpl: proxy.fetchImpl,
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
      now: () => clock,
    });
    const failure: unknown = await source.search({ pageSize: 1, maxPages: 1 }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(NotNoteError);
    expect((failure as NotNoteError).code).toBe('target_unreachable');
    expect((failure as NotNoteError).message).toContain('notion_unreachable');
    expect(proxy.calls).toHaveLength(5);
  });

  it('turns a proxy 504 into timeout', async () => {
    const proxy = recordingProxy(() =>
      json(504, { error: { code: 'notion_timeout', message: 'Notion API request timed out' } }),
    );
    let clock = 0;
    const source = createNotionProxySource({
      workspaceId: 'ws-1',
      subject: 'alice',
      token: TOKEN,
      fetchImpl: proxy.fetchImpl,
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
      now: () => clock,
    });
    const failure: unknown = await source.search({ pageSize: 1, maxPages: 1 }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(NotNoteError);
    expect((failure as NotNoteError).code).toBe('timeout');
  });
});

describe('describeNotionApiError', () => {
  it('names invalid tokens, rate limits, permissions and network failures', () => {
    expect(
      describeNotionApiError(new ApiClientError('API token is invalid.', 401, 'unauthorized')),
    ).toBe('Invalid Notion token. Check the integration token and try again.');
    expect(
      describeNotionApiError(new ApiClientError('Too many requests', 429, 'rate_limited')),
    ).toBe('Notion rate limit reached. Wait a moment and try again.');
    expect(describeNotionApiError(new NotNoteError('unauthorized', 'Forbidden'))).toBe(
      'Not allowed to change this workspace. Check your access and try again.',
    );
    expect(describeNotionApiError(new NotNoteError('network_error', 'offline'))).toBe(
      'Could not reach the Notion proxy. Check the connection and try again.',
    );
    expect(describeNotionApiError(new NotNoteError('timeout', 'slow'))).toBe(
      'The Notion request timed out. Try again.',
    );
    expect(
      describeNotionApiError(
        new NotNoteError(
          'target_unreachable',
          'Notion API request failed or the connection was lost',
        ),
      ),
    ).toBe('Notion API request failed or the connection was lost');
  });

  it('reads the status from the cause of a stopped import', () => {
    const stopped = new NotNoteError('import_stopped', 'The import stopped at step "inventory"', {
      cause: new NotionHttpError(401, 'Notion request failed with HTTP 401'),
    });
    expect(describeNotionApiError(stopped)).toBe(
      'Invalid Notion token. Check the integration token and try again.',
    );
    expect(describeNotionApiError(new Error('Something broke'))).toBe('Something broke');
  });
});
