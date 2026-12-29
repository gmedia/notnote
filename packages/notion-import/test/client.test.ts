import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import { DEFAULT_MAX_PAGES, createNotionClient } from '../src/index';
import type { NotionClient } from '../src/index';

const TOKEN = 'test-notion-token-0123456789abcdef';
const LEAK_TOKEN = 'ntn_leak_probe_9f8e7d6c5b4a3c2d1e';

interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string | undefined;
}

function jsonResponse(
  status: number,
  payload: unknown,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...(headers ?? {}) },
  });
}

function textResponse(status: number, body: string, headers?: Record<string, string>): Response {
  return new Response(body, { status, headers: headers ?? {} });
}

function fakeFetch(
  respond: (
    url: string,
    init: RequestInit | undefined,
    index: number,
  ) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : undefined;
    const method = init?.method ?? 'GET';
    const index = calls.length;
    calls.push({ url, method, headers, body });
    return respond(url, init, index);
  };
  return { fetchImpl: fetchImpl as typeof fetch, calls };
}

function fakeClock(start = 0): {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  sleeps: number[];
} {
  let clock = start;
  const sleeps: number[] = [];
  return {
    now: () => clock,
    sleep: (ms: number) => {
      sleeps.push(ms);
      clock += ms;
      return Promise.resolve();
    },
    sleeps,
  };
}

function elementAt<T>(items: readonly T[], index: number): T {
  const value = items[index];
  if (value === undefined) {
    throw new Error('Expected array element at index ' + String(index));
  }
  return value;
}

function expectSlidingWindow(times: readonly number[]): void {
  expect(times.length).toBeGreaterThan(0);
  for (let i = 0; i < times.length; i += 1) {
    const t = elementAt(times, i);
    if (i >= 3) {
      expect(t - elementAt(times, i - 3)).toBeGreaterThanOrEqual(1000);
    }
    const inWindow = times.filter((value) => value >= t && value < t + 1000).length;
    expect(inWindow).toBeLessThanOrEqual(3);
  }
}

async function catchError(promise: Promise<unknown>): Promise<NotNoteError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(NotNoteError);
    return error as NotNoteError;
  }
  throw new Error('Expected promise to reject with NotNoteError');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createNotionClient factory, validation, URLs and headers', () => {
  it('is exported from package root with DEFAULT_MAX_PAGES and five methods', () => {
    expect(Number.isInteger(DEFAULT_MAX_PAGES)).toBe(true);
    expect(DEFAULT_MAX_PAGES).toBeGreaterThan(0);
    const client = createNotionClient({ token: TOKEN });
    const methodNames: Array<keyof NotionClient> = [
      'listBlockChildren',
      'retrieveDatabase',
      'queryDatabase',
      'retrievePage',
      'listUsers',
    ];
    for (const name of methodNames) {
      expect(typeof client[name]).toBe('function');
    }
  });

  it('constructs without fetchImpl, sleep or now and makes no request', () => {
    const client = createNotionClient({ token: TOKEN });
    expect(client).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(client, 'token')).toBe(false);
  });

  it('throws invalid_token synchronously for bad tokens without echoing token', () => {
    for (const badToken of ['', '   ', 'bad\ntoken-secret-value']) {
      let caught: unknown;
      try {
        createNotionClient({
          token: badToken,
          fetchImpl: fakeFetch(() => jsonResponse(200, {})).fetchImpl,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(NotNoteError);
      const err = caught as NotNoteError;
      expect(err.code).toBe('invalid_token');
      expect(err.message).not.toContain(badToken.trim() || 'nonexistent');
    }
  });

  it('rejects invalid method arguments before fetching', async () => {
    const { fetchImpl, calls } = fakeFetch(() =>
      jsonResponse(200, { results: [], has_more: false }),
    );
    const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });
    expect((await catchError(client.listBlockChildren('  '))).code).toBe('invalid_id');
    expect((await catchError(client.retrieveDatabase(''))).code).toBe('invalid_id');
    expect((await catchError(client.retrievePage(''))).code).toBe('invalid_id');
    expect((await catchError(client.queryDatabase(''))).code).toBe('invalid_id');
    expect((await catchError(client.listBlockChildren('b1', { pageSize: 0 }))).code).toBe(
      'invalid_page_size',
    );
    expect((await catchError(client.listBlockChildren('b1', { pageSize: 101 }))).code).toBe(
      'invalid_page_size',
    );
    expect((await catchError(client.listBlockChildren('b1', { pageSize: 2.5 }))).code).toBe(
      'invalid_page_size',
    );
    expect((await catchError(client.listUsers({ maxPages: 0 }))).code).toBe('invalid_max_pages');
    expect(
      (await catchError(client.listUsers({ startCursor: 123 as unknown as string }))).code,
    ).toBe('invalid_cursor');
    expect(calls).toHaveLength(0);
  });

  it('sends exact endpoints, methods, headers, query params and URL-encoded ids', async () => {
    const { fetchImpl, calls } = fakeFetch(() => {
      return jsonResponse(200, { object: 'page', results: [], has_more: false });
    });
    const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });

    await client.listBlockChildren('blk /?&=', { pageSize: 25, startCursor: 'cur +/=' });
    expect(calls).toHaveLength(1);
    const listCall = elementAt(calls, 0);
    expect(listCall.method).toBe('GET');
    const listUrl = new URL(listCall.url);
    expect(listUrl.origin + listUrl.pathname).toBe(
      'https://api.notion.com/v1/blocks/' + encodeURIComponent('blk /?&=') + '/children',
    );
    expect(listUrl.searchParams.get('start_cursor')).toBe('cur +/=');
    expect(listUrl.searchParams.get('page_size')).toBe('25');
    expect(listCall.headers.get('authorization')).toBe('Bearer ' + TOKEN);
    expect(listCall.headers.get('notion-version')).toBe('2022-06-28');
    expect(listCall.headers.get('accept')).toBe('application/json');
    expect(listCall.body).toBeUndefined();

    await client.retrieveDatabase('db 1');
    await client.retrievePage('page/2');
    await client.listUsers();
    await client.queryDatabase('db 3', { filter: { property: 'Name' } });

    expect(elementAt(calls, 1).url).toBe(
      'https://api.notion.com/v1/databases/' + encodeURIComponent('db 1'),
    );
    expect(elementAt(calls, 1).method).toBe('GET');
    expect(elementAt(calls, 2).url).toBe(
      'https://api.notion.com/v1/pages/' + encodeURIComponent('page/2'),
    );
    expect(elementAt(calls, 3).url).toBe('https://api.notion.com/v1/users');
    expect(new URL(elementAt(calls, 3).url).search).toBe('');

    const queryCall = elementAt(calls, 4);
    expect(queryCall.url).toBe(
      'https://api.notion.com/v1/databases/' + encodeURIComponent('db 3') + '/query',
    );
    expect(queryCall.method).toBe('POST');
    expect(queryCall.headers.get('content-type')).toBe('application/json');
    expect(queryCall.headers.get('authorization')).toBe('Bearer ' + TOKEN);
    expect(queryCall.headers.get('notion-version')).toBe('2022-06-28');
  });
});

describe('listBlockChildren', () => {
  it('follows next_cursor across 3 pages with ordered accumulated items and params', async () => {
    const cursors: Array<string | null> = [];
    const { fetchImpl, calls } = fakeFetch((url) => {
      const parsed = new URL(url);
      cursors.push(parsed.searchParams.get('start_cursor'));
      const count = cursors.length;
      if (count === 1) {
        return jsonResponse(200, {
          results: [{ id: 'b1' }, { id: 'b2' }],
          has_more: true,
          next_cursor: 'cursor 2+/',
        });
      }
      if (count === 2) {
        return jsonResponse(200, {
          results: [{ id: 'b3' }],
          has_more: true,
          next_cursor: 'cursor=3',
        });
      }
      return jsonResponse(200, { results: [{ id: 'b4' }], has_more: false, next_cursor: null });
    });
    const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });
    const blocks = await client.listBlockChildren('block-1', { pageSize: 2 });

    expect(blocks).toEqual([{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }, { id: 'b4' }]);
    expect(calls).toHaveLength(3);
    expect(cursors).toEqual([null, 'cursor 2+/', 'cursor=3']);
    for (const call of calls) {
      expect(new URL(call.url).searchParams.get('page_size')).toBe('2');
    }
  });

  it('omits start_cursor and page_size when not provided and makes one request on single page', async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = fakeFetch(() =>
      jsonResponse(200, { results: [{ id: 'only' }], has_more: false }),
    );
    const client = createNotionClient({
      token: TOKEN,
      fetchImpl,
      sleep: clock.sleep,
      now: clock.now,
    });
    const blocks = await client.listBlockChildren('b1');
    expect(blocks).toEqual([{ id: 'only' }]);
    expect(calls).toHaveLength(1);
    expect(elementAt(calls, 0).url).toBe('https://api.notion.com/v1/blocks/b1/children');
    expect(clock.sleeps).toEqual([]);
  });

  it('enforces safety page cap with maxPages override on all paginated methods', async () => {
    for (const method of ['blocks', 'query', 'users'] as const) {
      const { fetchImpl, calls } = fakeFetch(() =>
        jsonResponse(200, { results: [{ id: 'x' }], has_more: true, next_cursor: 'same' }),
      );
      const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });
      const options = { maxPages: 5 };
      const err =
        method === 'blocks'
          ? await catchError(client.listBlockChildren('b1', options))
          : method === 'query'
            ? await catchError(client.queryDatabase('d1', {}, options))
            : await catchError(client.listUsers(options));
      expect(err.code).toBe('pagination_limit_exceeded');
      expect(err).toBeInstanceOf(NotNoteError);
      expect(calls).toHaveLength(5);
    }
  });

  it('terminates perpetual pagination at DEFAULT_MAX_PAGES by default', async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = fakeFetch(() =>
      jsonResponse(200, { results: [], has_more: true, next_cursor: 'again' }),
    );
    const client = createNotionClient({
      token: TOKEN,
      fetchImpl,
      sleep: clock.sleep,
      now: clock.now,
    });
    const err = await catchError(client.listUsers());
    expect(err.code).toBe('pagination_limit_exceeded');
    expect(calls).toHaveLength(DEFAULT_MAX_PAGES);
  });

  it('throws invalid_response on malformed list envelopes or items', async () => {
    const payloads: unknown[] = [
      { has_more: false },
      { results: 'nope', has_more: false },
      { results: [42], has_more: false },
      { results: [], has_more: true, next_cursor: null },
      { results: [], has_more: true },
      { results: [], has_more: true, next_cursor: '' },
      { results: [{ id: 'partial' }] },
      { results: [{ id: 'partial' }], has_more: undefined },
      { results: [], has_more: null },
      { results: [], has_more: 'false' },
      { results: [], has_more: 0 },
      { results: [], has_more: 1 },
    ];
    for (const payload of payloads) {
      const { fetchImpl, calls } = fakeFetch(() => jsonResponse(200, payload));
      const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });
      expect((await catchError(client.listBlockChildren('b1'))).code).toBe('invalid_response');
      expect((await catchError(client.queryDatabase('db1'))).code).toBe('invalid_response');
      expect((await catchError(client.listUsers())).code).toBe('invalid_response');
      expect(calls).toHaveLength(3);
    }
  });
});

describe('retrieveDatabase and retrievePage', () => {
  it('returns full objects unchanged and makes single calls even with has_more field', async () => {
    const dbPayload = {
      object: 'database',
      id: 'db-1',
      title: [{ plain_text: 'Tasks' }],
      has_more: true,
      extra_custom_field: { nested: [1, 2, 3] },
    };
    const pagePayload = {
      object: 'page',
      id: 'p-1',
      properties: { Name: { title: [] } },
      custom: 'kept',
    };
    const { fetchImpl, calls } = fakeFetch((url) =>
      url.includes('/databases/') ? jsonResponse(200, dbPayload) : jsonResponse(200, pagePayload),
    );
    const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });

    expect(await client.retrieveDatabase('db-1')).toEqual(dbPayload);
    expect(await client.retrievePage('p-1')).toEqual(pagePayload);
    expect(calls).toHaveLength(2);
  });

  it('throws invalid_response when single-object endpoints return non-objects', async () => {
    const { fetchImpl } = fakeFetch(() => jsonResponse(200, [1, 2, 3]));
    const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });
    expect((await catchError(client.retrieveDatabase('db'))).code).toBe('invalid_response');
    expect((await catchError(client.retrievePage('p'))).code).toBe('invalid_response');
  });
});

describe('queryDatabase', () => {
  it('paginates via POST body preserving filter and sorts without mutating caller body', async () => {
    const body = {
      filter: { property: 'Status', select: { equals: 'Todo' } },
      sorts: [{ property: 'Name', direction: 'ascending' }],
      page_size: 50,
      start_cursor: 'body-cursor',
    };
    const snapshot = JSON.parse(JSON.stringify(body)) as unknown;
    const seenBodies: Array<Record<string, unknown>> = [];
    const { fetchImpl, calls } = fakeFetch((_url, init) => {
      const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
        string,
        unknown
      >;
      seenBodies.push(parsed);
      if (seenBodies.length === 1) {
        return jsonResponse(200, { results: [{ id: 'r1' }], has_more: true, next_cursor: 'srv-2' });
      }
      return jsonResponse(200, { results: [{ id: 'r2' }], has_more: false });
    });
    const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });
    const rows = await client.queryDatabase('db-1', body);

    expect(rows).toEqual([{ id: 'r1' }, { id: 'r2' }]);
    expect(calls).toHaveLength(2);
    expect(seenBodies).toEqual([
      {
        filter: body.filter,
        sorts: body.sorts,
        page_size: 50,
        start_cursor: 'body-cursor',
      },
      {
        filter: body.filter,
        sorts: body.sorts,
        page_size: 50,
        start_cursor: 'srv-2',
      },
    ]);
    for (const call of calls) {
      expect(new URL(call.url).search).toBe('');
    }
    expect(body).toEqual(snapshot);
  });

  it('lets options.pageSize and options.startCursor override body values and sends {} by default', async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const { fetchImpl } = fakeFetch((_url, init) => {
      const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
        string,
        unknown
      >;
      seenBodies.push(parsed);
      if (seenBodies.length <= 2) {
        return jsonResponse(200, {
          results: [],
          has_more: seenBodies.length === 1,
          next_cursor: 'n2',
        });
      }
      return jsonResponse(200, { results: [], has_more: false });
    });
    const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });
    await client.queryDatabase(
      'db-1',
      { page_size: 10, start_cursor: 'from-body', filter: { a: 1 } },
      { pageSize: 75, startCursor: 'from-opt' },
    );
    expect(seenBodies[0]).toEqual({ page_size: 75, start_cursor: 'from-opt', filter: { a: 1 } });
    expect(seenBodies[1]).toEqual({ page_size: 75, start_cursor: 'n2', filter: { a: 1 } });

    await client.queryDatabase('db-1');
    expect(seenBodies[2]).toEqual({});
  });
});

describe('listUsers', () => {
  it('paginates users via GET query params', async () => {
    const { fetchImpl, calls } = fakeFetch((url) => {
      const cursor = new URL(url).searchParams.get('start_cursor');
      if (cursor === null) {
        return jsonResponse(200, {
          results: [{ id: 'u1', object: 'user' }],
          has_more: true,
          next_cursor: 'u-cur',
        });
      }
      return jsonResponse(200, {
        results: [{ id: 'u2', object: 'user' }],
        has_more: false,
      });
    });
    const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });
    const users = await client.listUsers({ pageSize: 10 });
    expect(users).toEqual([
      { id: 'u1', object: 'user' },
      { id: 'u2', object: 'user' },
    ]);
    expect(calls).toHaveLength(2);
    expect(elementAt(calls, 0).url).toBe('https://api.notion.com/v1/users?page_size=10');
    expect(new URL(elementAt(calls, 1).url).searchParams.get('start_cursor')).toBe('u-cur');
  });
});

describe('search', () => {
  it('sends POST /v1/search and pages with page_size and start_cursor in the body', async () => {
    const { fetchImpl, calls } = fakeFetch((_url, _init, index) =>
      index === 0
        ? jsonResponse(200, {
            results: [{ object: 'page', id: 'p1' }],
            has_more: true,
            next_cursor: 's-2',
          })
        : jsonResponse(200, { results: [{ object: 'database', id: 'd1' }], has_more: false }),
    );
    const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });

    expect(await client.search({ pageSize: 100, startCursor: 's-1' })).toEqual([
      { object: 'page', id: 'p1' },
      { object: 'database', id: 'd1' },
    ]);
    expect(calls.map(({ url, method }) => ({ url, method }))).toEqual([
      { url: 'https://api.notion.com/v1/search', method: 'POST' },
      { url: 'https://api.notion.com/v1/search', method: 'POST' },
    ]);
    expect(calls.map((call) => JSON.parse(call.body ?? '') as unknown)).toEqual([
      { page_size: 100, start_cursor: 's-1' },
      { page_size: 100, start_cursor: 's-2' },
    ]);
    expect(elementAt(calls, 0).headers.get('authorization')).toBe('Bearer ' + TOKEN);
    expect(elementAt(calls, 0).headers.get('notion-version')).toBe('2022-06-28');
  });

  it('sends an empty body without options', async () => {
    const { fetchImpl, calls } = fakeFetch(() =>
      jsonResponse(200, { results: [], has_more: false }),
    );
    const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });
    expect(await client.search()).toEqual([]);
    expect(calls.map((call) => call.body)).toEqual(['{}']);
  });

  it('returns a repeated object once, in its first place with the newest content', async () => {
    const { fetchImpl } = fakeFetch((_url, _init, index) =>
      index === 0
        ? jsonResponse(200, {
            results: [{ id: 'p1', url: 'old' }, { id: 'p2' }, { object: 'page' }],
            has_more: true,
            next_cursor: 'next',
          })
        : jsonResponse(200, {
            results: [{ id: 'p1', url: 'new' }, { id: 'p3' }, { object: 'page' }],
            has_more: false,
          }),
    );
    const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });
    expect(await client.search()).toEqual([
      { id: 'p1', url: 'new' },
      { id: 'p2' },
      { object: 'page' },
      { id: 'p3' },
      { object: 'page' },
    ]);
  });

  it('recognizes a repeated ID without dashes or in another case and keeps its first form', async () => {
    const id = '0a1b2c3d-0000-4000-8000-00000000abcd';
    const compact = id.replaceAll('-', '');
    const { fetchImpl } = fakeFetch(() =>
      jsonResponse(200, {
        results: [{ id, url: 'old' }, { id: compact }, { id: compact.toUpperCase(), url: 'new' }],
        has_more: false,
      }),
    );
    const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });
    expect(await client.search()).toEqual([{ id, url: 'new' }]);
  });

  it('checks the options before fetching', async () => {
    const { fetchImpl, calls } = fakeFetch(() =>
      jsonResponse(200, { results: [], has_more: false }),
    );
    const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });
    expect((await catchError(client.search({ pageSize: 101 }))).code).toBe('invalid_page_size');
    expect((await catchError(client.search({ maxPages: 0 }))).code).toBe('invalid_max_pages');
    expect((await catchError(client.search({ startCursor: 1 as unknown as string }))).code).toBe(
      'invalid_cursor',
    );
    expect(calls).toHaveLength(0);
  });

  it('rejects malformed answers and stops at the page cap', async () => {
    for (const payload of [
      { has_more: false },
      { results: [42], has_more: false },
      { results: [] },
      { results: [], has_more: true, next_cursor: null },
    ]) {
      const { fetchImpl } = fakeFetch(() => jsonResponse(200, payload));
      const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });
      expect((await catchError(client.search())).code).toBe('invalid_response');
    }

    const { fetchImpl, calls } = fakeFetch(() =>
      jsonResponse(200, { results: [{ id: 'x' }], has_more: true, next_cursor: 'same' }),
    );
    const client = createNotionClient({ token: TOKEN, fetchImpl, sleep: async () => {} });
    expect((await catchError(client.search({ maxPages: 4 }))).code).toBe(
      'pagination_limit_exceeded',
    );
    expect(calls).toHaveLength(4);
  });

  it('retries like the other methods and stays within the rate limit', async () => {
    const clock = fakeClock();
    const times: number[] = [];
    const { fetchImpl } = fakeFetch((_url, _init, index) => {
      times.push(clock.now());
      if (index === 0) {
        return jsonResponse(429, { code: 'rate_limited' }, { 'retry-after': '2' });
      }
      return jsonResponse(200, {
        results: [{ id: 'p' + String(index) }],
        has_more: index < 7,
        next_cursor: 'c' + String(index),
      });
    });
    const client = createNotionClient({
      token: TOKEN,
      fetchImpl,
      sleep: clock.sleep,
      now: clock.now,
    });
    expect(await client.search()).toHaveLength(7);
    expect(times).toEqual([0, 2000, 2000, 2000, 3000, 3000, 3000, 4000]);
    expectSlidingWindow(times);
  });
});

describe('rate limiting (3 per 1-second sliding window)', () => {
  it('keeps 10 concurrent calls within 3 per simulated 1000 ms window', async () => {
    let clock = 50000;
    const sleeps: number[] = [];
    const times: number[] = [];
    const { fetchImpl } = fakeFetch(() => {
      times.push(clock);
      return jsonResponse(200, { id: 'p', object: 'page' });
    });
    const client = createNotionClient({
      token: TOKEN,
      fetchImpl,
      now: () => clock,
      sleep: (ms: number) => {
        sleeps.push(ms);
        clock += ms;
        return Promise.resolve();
      },
    });

    const results = await Promise.all(
      Array.from({ length: 10 }, (_unused, i) => client.retrievePage('page-' + String(i))),
    );
    expect(results).toHaveLength(10);
    expect(times).toEqual([50000, 50000, 50000, 51000, 51000, 51000, 52000, 52000, 52000, 53000]);
    expectSlidingWindow(times);
  });

  it('keeps sliding window valid under clock drift from request handling', async () => {
    let clock = 0;
    const times: number[] = [];
    const { fetchImpl } = fakeFetch(() => {
      times.push(clock);
      clock += 37;
      return jsonResponse(200, { results: [], has_more: false });
    });
    const client = createNotionClient({
      token: TOKEN,
      fetchImpl,
      now: () => clock,
      sleep: (ms: number) => {
        clock += ms;
        return Promise.resolve();
      },
    });
    await Promise.all(Array.from({ length: 12 }, () => client.listUsers()));
    expect(times).toHaveLength(12);
    expectSlidingWindow(times);
  });

  it('re-reads the clock after oversleeping and reserves at the actual dispatch time', async () => {
    let clock = 0;
    let overslept = false;
    const sleeps: number[] = [];
    const times: number[] = [];
    const { fetchImpl } = fakeFetch(() => {
      times.push(clock);
      return jsonResponse(200, { id: 'p', object: 'page' });
    });
    const client = createNotionClient({
      token: TOKEN,
      fetchImpl,
      now: () => clock,
      sleep: (ms: number) => {
        sleeps.push(ms);
        if (!overslept) {
          overslept = true;
          clock += ms + 1500;
        } else {
          clock += ms;
        }
        return Promise.resolve();
      },
    });

    await Promise.all(Array.from({ length: 10 }, () => client.retrievePage('p')));
    expect(times).toEqual([0, 0, 0, 2500, 2500, 2500, 3500, 3500, 3500, 4500]);
    expect(sleeps).toEqual([1000, 1000, 1000]);
    expectSlidingWindow(times);
  });

  it('waits again and re-checks now when the timer wakes early', async () => {
    let clock = 0;
    const times: number[] = [];
    const { fetchImpl } = fakeFetch(() => {
      times.push(clock);
      return jsonResponse(200, { id: 'p', object: 'page' });
    });
    const client = createNotionClient({
      token: TOKEN,
      fetchImpl,
      now: () => clock,
      sleep: (ms: number) => {
        clock += Math.min(ms, 400);
        return Promise.resolve();
      },
    });

    await Promise.all(Array.from({ length: 7 }, () => client.retrievePage('p')));
    expect(times).toEqual([0, 0, 0, 1000, 1000, 1000, 2000]);
    expectSlidingWindow(times);
  });

  it('shares the limiter across different methods, pages and retries', async () => {
    let clock = 10000;
    const times: number[] = [];
    const { fetchImpl } = fakeFetch((url) => {
      times.push(clock);
      if (url.includes('/children') && new URL(url).searchParams.get('start_cursor') === null) {
        return jsonResponse(200, { results: [{ id: 'b1' }], has_more: true, next_cursor: 'c2' });
      }
      if (url.includes('/children')) {
        return jsonResponse(200, { results: [{ id: 'b2' }], has_more: false });
      }
      return jsonResponse(200, { results: [{ id: 'u1' }], has_more: false });
    });
    const client = createNotionClient({
      token: TOKEN,
      fetchImpl,
      now: () => clock,
      sleep: (ms: number) => {
        clock += ms;
        return Promise.resolve();
      },
    });
    const [blocks, users] = await Promise.all([
      client.listBlockChildren('b', { pageSize: 1 }),
      client.listUsers(),
      client.listUsers(),
      client.listUsers(),
    ]);
    expect(blocks.map((b) => b['id'])).toEqual(['b1', 'b2']);
    expect(users).toHaveLength(1);
    expect(times).toHaveLength(5);
    expectSlidingWindow(times);
  });
});

describe('retries, backoff and Retry-After', () => {
  it('retries 500 responses with exponential backoff sleeps [1000, 2000]', async () => {
    const clock = fakeClock();
    let count = 0;
    const { fetchImpl } = fakeFetch(() => {
      count += 1;
      if (count < 3) {
        return jsonResponse(500, { code: 'internal_server_error', message: 'boom' });
      }
      return jsonResponse(200, { id: 'p1', object: 'page' });
    });
    const client = createNotionClient({
      token: TOKEN,
      fetchImpl,
      sleep: clock.sleep,
      now: clock.now,
    });
    expect(await client.retrievePage('p1')).toEqual({ id: 'p1', object: 'page' });
    expect(count).toBe(3);
    expect(clock.sleeps).toEqual([1000, 2000]);
  });

  it('backs off [1000, 2000, 4000, 8000] before succeeding on attempt 5', async () => {
    const clock = fakeClock();
    const statuses = [503, 503, 503, 503, 200];
    const { fetchImpl, calls } = fakeFetch(() => {
      const status = elementAt(statuses, calls.length - 1);
      return jsonResponse(status, status === 200 ? { id: 'p1' } : { code: 'unavailable' });
    });
    const client = createNotionClient({
      token: TOKEN,
      fetchImpl,
      sleep: clock.sleep,
      now: clock.now,
    });
    expect(await client.retrievePage('p1')).toEqual({ id: 'p1' });
    expect(calls).toHaveLength(5);
    expect(clock.sleeps).toEqual([1000, 2000, 4000, 8000]);
  });

  it('respects Retry-After integer seconds including 0 and whitespace', async () => {
    for (const [header, expectedMs] of [
      ['5', 5000],
      ['2', 2000],
      [' 3 ', 3000],
      ['0', 0],
    ] as const) {
      const clock = fakeClock();
      let count = 0;
      const { fetchImpl } = fakeFetch(() => {
        count += 1;
        if (count === 1) {
          return jsonResponse(429, { code: 'rate_limited' }, { 'retry-after': header });
        }
        return jsonResponse(200, { id: 'p1' });
      });
      const client = createNotionClient({
        token: TOKEN,
        fetchImpl,
        sleep: clock.sleep,
        now: clock.now,
      });
      await client.retrievePage('p1');
      expect(count).toBe(2);
      expect(clock.sleeps).toEqual([expectedMs]);
    }
  });

  it('falls back to 2^attempt seconds for invalid Retry-After values', async () => {
    for (const header of ['abc', '-1', '2.5', '']) {
      const clock = fakeClock();
      let count = 0;
      const { fetchImpl } = fakeFetch(() => {
        count += 1;
        if (count === 1) {
          return jsonResponse(429, {}, { 'retry-after': header });
        }
        return jsonResponse(200, { id: 'p1' });
      });
      const client = createNotionClient({
        token: TOKEN,
        fetchImpl,
        sleep: clock.sleep,
        now: clock.now,
      });
      await client.retrievePage('p1');
      expect(count).toBe(2);
      expect(clock.sleeps).toEqual([1000]);
    }
  });

  it('stops after exactly 5 attempts on persistent 429 and 5xx with stable http_error code', async () => {
    for (const status of [429, 500, 502, 503, 504, 529]) {
      for (const headers of [{}, { 'retry-after': '1' }]) {
        const clock = fakeClock();
        const { fetchImpl, calls } = fakeFetch(() =>
          jsonResponse(
            status,
            {
              code: status === 429 ? 'rate_limited' : 'internal_server_error',
              request_id: 'req-exhaust-1',
              message: 'Notion said no',
            },
            headers,
          ),
        );
        const client = createNotionClient({
          token: TOKEN,
          fetchImpl,
          sleep: clock.sleep,
          now: clock.now,
        });
        const err = await catchError(client.retrievePage('p1'));
        expect(err).toBeInstanceOf(NotNoteError);
        expect(err.name).toBe('NotNoteError');
        expect(err.code).toBe('http_error');
        expect(err.message).toContain(String(status));
        expect(err.message).toContain(status === 429 ? 'rate_limited' : 'internal_server_error');
        expect(err.message).toContain('req-exhaust-1');
        expect(calls).toHaveLength(5);
      }
    }
  });

  it('does not retry non-retryable statuses and includes Notion code/request_id', async () => {
    for (const status of [400, 401, 403, 404, 409]) {
      const clock = fakeClock();
      const { fetchImpl, calls } = fakeFetch(() =>
        jsonResponse(status, {
          code: 'validation_error',
          request_id: 'req-nonretry',
          message: 'bad input',
        }),
      );
      const client = createNotionClient({
        token: TOKEN,
        fetchImpl,
        sleep: clock.sleep,
        now: clock.now,
      });
      const err = await catchError(client.retrievePage('p1'));
      expect(err.code).toBe('http_error');
      expect(err.message).toContain('validation_error');
      expect(err.message).toContain('req-nonretry');
      expect(err.message).toContain('bad input');
      expect(calls).toHaveLength(1);
      expect(clock.sleeps).toEqual([]);
    }
  });

  it('handles non-JSON error bodies and invalid JSON on 2xx with stable NotNoteError codes', async () => {
    const plain = fakeFetch(() => textResponse(502, 'upstream exploded ' + TOKEN));
    const plainClient = createNotionClient({
      token: TOKEN,
      fetchImpl: plain.fetchImpl,
      sleep: async () => {},
    });
    const httpErr = await catchError(plainClient.retrievePage('p1'));
    expect(httpErr.code).toBe('http_error');
    expect(httpErr.message).not.toContain(TOKEN);

    const badJson = fakeFetch(() => textResponse(200, 'not-json-secret-' + TOKEN));
    const badJsonClient = createNotionClient({
      token: TOKEN,
      fetchImpl: badJson.fetchImpl,
      sleep: async () => {},
    });
    const jsonErr = await catchError(badJsonClient.retrievePage('p1'));
    expect(jsonErr.code).toBe('invalid_response');
    expect(jsonErr.message).not.toContain(TOKEN);
    expect(badJson.calls).toHaveLength(1);
  });

  it('wraps fetch rejection and body read failure in network_error without retry or token leak', async () => {
    const rejecting = fakeFetch(() => {
      throw new Error('socket hangup involving ' + TOKEN);
    });
    const client = createNotionClient({
      token: TOKEN,
      fetchImpl: rejecting.fetchImpl,
      sleep: async () => {},
    });
    const err = await catchError(client.retrievePage('p1'));
    expect(err.code).toBe('network_error');
    expect(err.message).not.toContain(TOKEN);
    expect(String(err)).not.toContain(TOKEN);
    expect(String(err.stack)).not.toContain(TOKEN);
    expect(rejecting.calls).toHaveLength(1);

    const streamFail = fakeFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              throw new Error('stream ' + TOKEN);
            },
          }),
          { status: 200 },
        ),
    );
    const streamClient = createNotionClient({
      token: TOKEN,
      fetchImpl: streamFail.fetchImpl,
      sleep: async () => {},
    });
    const streamErr = await catchError(streamClient.retrievePage('p1'));
    expect(streamErr.code).toBe('network_error');
    expect(streamErr.message).not.toContain(TOKEN);
  });
});

describe('bearer token secrecy and zero logging', () => {
  it('never leaks token into error fields when echoed in code, request_id, message or raw body', async () => {
    const leakedBodies = [
      jsonResponse(401, {
        code: LEAK_TOKEN,
        request_id: 'req-' + LEAK_TOKEN,
        message: 'Invalid token ' + LEAK_TOKEN + ' Bearer ' + LEAK_TOKEN,
      }),
      textResponse(403, 'forbidden: ' + LEAK_TOKEN),
    ];
    for (const response of leakedBodies) {
      const { fetchImpl } = fakeFetch(() => response);
      const client = createNotionClient({ token: LEAK_TOKEN, fetchImpl, sleep: async () => {} });
      const err = await catchError(client.retrievePage('p1'));
      const surfaces = [
        err.message,
        String(err),
        err.stack ?? '',
        JSON.stringify(err),
        Object.values(err).join(' '),
        Object.getOwnPropertyNames(err)
          .map((key) => String(Reflect.get(err, key)))
          .join(' '),
      ];
      for (const surface of surfaces) {
        expect(surface).not.toContain(LEAK_TOKEN);
      }
    }

    const retrying = fakeFetch(() =>
      jsonResponse(500, {
        code: 'server_error',
        request_id: LEAK_TOKEN,
        message: 'Echoing ' + LEAK_TOKEN,
      }),
    );
    const client = createNotionClient({
      token: LEAK_TOKEN,
      fetchImpl: retrying.fetchImpl,
      sleep: async () => {},
    });
    const err = await catchError(client.retrievePage('p1'));
    expect(err.message).toContain('[REDACTED]');
    expect(JSON.stringify(err)).not.toContain(LEAK_TOKEN);
    expect(err.stack ?? '').not.toContain(LEAK_TOKEN);
  });

  it('redacts the exact transmitted credential when header normalization trims token whitespace', async () => {
    const transmitted = LEAK_TOKEN;
    for (const suffix of [' ', '\t', ' \t']) {
      const paddedToken = transmitted + suffix;
      const authSeen: Array<string | null> = [];
      const { fetchImpl } = fakeFetch((_url, init) => {
        authSeen.push(new Headers(init?.headers).get('authorization'));
        return jsonResponse(401, {
          code: 'unauthorized_' + transmitted,
          request_id: 'req-' + transmitted,
          message: 'Rejected ' + transmitted + ' (raw ' + paddedToken + ')',
        });
      });
      const client = createNotionClient({
        token: paddedToken,
        fetchImpl,
        sleep: async () => {},
      });
      const err = await catchError(client.retrievePage('p1'));
      expect(authSeen).toEqual(['Bearer ' + transmitted]);
      expect(err.code).toBe('http_error');
      expect(err.message).toContain('[REDACTED]');
      for (const surface of [
        err.message,
        String(err),
        err.stack ?? '',
        JSON.stringify(err),
        Object.values(err).join(' '),
      ]) {
        expect(surface).not.toContain(transmitted);
      }
    }

    const clock = fakeClock();
    const paddedToken = transmitted + ' ';
    const retrying = fakeFetch(() => textResponse(500, 'plain echo ' + transmitted));
    const retryClient = createNotionClient({
      token: paddedToken,
      fetchImpl: retrying.fetchImpl,
      sleep: clock.sleep,
      now: clock.now,
    });
    const retryErr = await catchError(retryClient.retrievePage('p1'));
    expect(retrying.calls).toHaveLength(5);
    expect(retryErr.message).not.toContain(transmitted);
  });

  it('uses a replacement marker that never contains marker-substring tokens', async () => {
    for (const markerToken of ['REDACTED', '[REDACTED]', 'REDACT', 'ACTED']) {
      for (const status of [401, 500]) {
        const { fetchImpl, calls } = fakeFetch(() =>
          status === 401
            ? jsonResponse(401, {
                code: markerToken,
                request_id: markerToken + '_req',
                message: 'Credential ' + markerToken + ' echoed next to [REDACTED]',
              })
            : textResponse(500, 'plain upstream echo ' + markerToken),
        );
        const clock = fakeClock();
        const client = createNotionClient({
          token: markerToken,
          fetchImpl,
          sleep: clock.sleep,
          now: clock.now,
        });
        const err = await catchError(client.retrievePage('p1'));
        expect(err.code).toBe('http_error');
        expect(calls).toHaveLength(status === 401 ? 1 : 5);
        for (const surface of [
          err.message,
          String(err),
          err.stack ?? '',
          JSON.stringify(err),
          Object.values(err).join(' '),
        ]) {
          expect(surface).not.toContain(markerToken);
        }
      }
    }
  });

  it('redacts leading and surrounding whitespace tokens when server echoes trimmed credential', async () => {
    const trimmedCredential = LEAK_TOKEN;
    for (const paddedToken of [
      ' ' + trimmedCredential,
      ' \t' + trimmedCredential,
      '  ' + trimmedCredential + ' ',
      '\t' + trimmedCredential,
    ]) {
      const authSeen: Array<string | null> = [];
      const { fetchImpl, calls } = fakeFetch((_url, init) => {
        const auth = new Headers(init?.headers).get('authorization');
        authSeen.push(auth);
        const parsedCredential = (auth ?? '').slice('Bearer'.length).trim();
        return jsonResponse(401, {
          code: 'invalid_' + parsedCredential,
          request_id: 'req_' + parsedCredential,
          message: 'Rejected ' + parsedCredential + ' (' + paddedToken + ')',
        });
      });
      const client = createNotionClient({
        token: paddedToken,
        fetchImpl,
        sleep: async () => {},
      });
      const err = await catchError(client.retrievePage('p1'));
      expect(calls).toHaveLength(1);
      expect(authSeen[0]?.slice('Bearer'.length).trim()).toBe(trimmedCredential);
      for (const surface of [
        err.message,
        String(err),
        err.stack ?? '',
        JSON.stringify(err),
        Object.values(err).join(' '),
      ]) {
        expect(surface).not.toContain(trimmedCredential);
        expect(surface).not.toContain(paddedToken);
      }

      const exhausted = fakeFetch(() =>
        textResponse(500, 'upstream still sees ' + trimmedCredential),
      );
      const clock = fakeClock();
      const retryClient = createNotionClient({
        token: paddedToken,
        fetchImpl: exhausted.fetchImpl,
        sleep: clock.sleep,
        now: clock.now,
      });
      const retryErr = await catchError(retryClient.retrievePage('p1'));
      expect(exhausted.calls).toHaveLength(5);
      expect(retryErr.message).not.toContain(trimmedCredential);
      expect(String(retryErr)).not.toContain(trimmedCredential);
    }
  });

  it('never writes to console during success, retry or failure paths', async () => {
    const spies = [
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'info').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
    ];
    const clock = fakeClock();
    let calls = 0;
    const { fetchImpl } = fakeFetch((url) => {
      calls += 1;
      if (url.includes('/pages/fail')) {
        return jsonResponse(401, { code: 'unauthorized', message: TOKEN });
      }
      if (calls === 1) return jsonResponse(503, { code: 'unavailable' });
      if (url.includes('/users') || url.includes('/query') || url.includes('/children')) {
        return jsonResponse(200, { results: [{ id: 'x' }], has_more: false });
      }
      return jsonResponse(200, { id: 'ok' });
    });
    const client = createNotionClient({
      token: TOKEN,
      fetchImpl,
      sleep: clock.sleep,
      now: clock.now,
    });
    await client.retrievePage('p1');
    await client.listUsers();
    await client.queryDatabase('db');
    await client.listBlockChildren('b');
    await catchError(client.retrievePage('fail'));

    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });
});
