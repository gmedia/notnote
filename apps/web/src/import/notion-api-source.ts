import { NotNoteError } from '@notnote/shared';
import { createNotionClient, DEFAULT_MAX_PAGES, NotionHttpError } from '@notnote/notion-import';
import type { ImportSource, NotionListOptions, NotionObject } from '@notnote/notion-import';
import { isValidStubSubject } from '../api.js';

export const NOTION_API_ORIGIN = 'https://api.notion.com';

const COMPACT_ID = /^[0-9a-f]{32}$/i;
const DASHED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_AT_PATH_END =
  /(?:^|[/-])([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const INVALID_PAGE_MESSAGE = 'That is not a Notion page link or 32-character page ID.';
const EMPTY_PAGE_MESSAGE = 'Enter a Notion page link or 32-character page ID.';
const STOPPING_STATUSES = [401, 403, 429, 503, 504];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function dashedId(id: string): string {
  const compact = id.replaceAll('-', '').toLowerCase();
  return [
    compact.slice(0, 8),
    compact.slice(8, 12),
    compact.slice(12, 16),
    compact.slice(16, 20),
    compact.slice(20),
  ].join('-');
}

function comparableId(id: string): string {
  return id.replaceAll('-', '').toLowerCase();
}

/**
 * Reads a raw 32-character page ID (with or without dashes) or a Notion page link.
 *
 * A link can carry a title before the ID and a query such as `?v=...` after it. The result is the
 * dashed lowercase UUID that the Notion API accepts.
 */
export function parseNotionPageIdOrUrl(input: string): string {
  const value = input.trim();
  if (value === '') throw new Error(EMPTY_PAGE_MESSAGE);
  if (COMPACT_ID.test(value) || DASHED_ID.test(value)) return dashedId(value);

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(INVALID_PAGE_MESSAGE);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(INVALID_PAGE_MESSAGE);
  }
  const host = url.hostname.toLowerCase();
  const isNotionHost =
    host === 'notion.so' ||
    host.endsWith('.notion.so') ||
    host === 'notion.site' ||
    host.endsWith('.notion.site');
  if (!isNotionHost) throw new Error(INVALID_PAGE_MESSAGE);
  const path = url.pathname.replace(/\/+$/, '');
  const match = ID_AT_PATH_END.exec(path);
  if (match?.[1] === undefined) throw new Error(INVALID_PAGE_MESSAGE);
  return dashedId(match[1]);
}

export interface NotionProxyFetchOptions {
  readonly workspaceId: string;
  readonly subject: string;
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
  readonly baseUrl?: string;
  readonly signal?: AbortSignal;
}

interface ProxyEnvelope {
  readonly status: number;
  readonly body: unknown;
  readonly retryAfter?: string;
}

function readEnvelope(value: unknown): ProxyEnvelope | null {
  if (!isRecord(value)) return null;
  const status = value['status'];
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 200 || status > 599) {
    return null;
  }
  const retryAfter = value['retryAfter'];
  if (retryAfter !== undefined && typeof retryAfter !== 'string') return null;
  const body = value['body'];
  return {
    status,
    body: body === undefined ? null : body,
    ...(retryAfter === undefined ? {} : { retryAfter }),
  };
}

function errorResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ object: 'error', code, message }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function upstreamResponse(envelope: ProxyEnvelope): Response {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (envelope.retryAfter !== undefined) headers.set('retry-after', envelope.retryAfter);
  const allowsBody = envelope.status !== 204 && envelope.status !== 205 && envelope.status !== 304;
  let body: string | null = null;
  if (allowsBody && envelope.body !== null) {
    body = typeof envelope.body === 'string' ? envelope.body : JSON.stringify(envelope.body);
  }
  return new Response(body, { status: envelope.status, headers });
}

/**
 * Flattens the API's `{ error: { code, message } }` envelope to the top-level `code` and `message`
 * that the Notion client reads in its own HTTP error path.
 */
function flattenProxyError(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return text;
  }
  if (!isRecord(parsed) || !isRecord(parsed['error'])) return text;
  const code = parsed['error']['code'];
  const message = parsed['error']['message'];
  if (typeof code !== 'string' && typeof message !== 'string') return text;
  return JSON.stringify({
    object: 'error',
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof message === 'string' && message !== '' ? { message } : {}),
  });
}

/**
 * Builds the fetch that the Notion client uses. It sends each Notion request through
 * `POST /v1/workspaces/:workspaceId/notion-api` with the stub subject and `x-notion-token`.
 *
 * A proxy answer with HTTP 200 becomes a response with Notion's status and body, so the client's
 * retry and error rules work as they do against Notion itself. A proxy-level error keeps its HTTP
 * status and its message, and a failure of the Notion API itself is thrown for `network_error`.
 */
export function createNotionProxyFetch(options: NotionProxyFetchOptions): typeof fetch {
  if (!isValidStubSubject(options.subject)) throw new Error('Invalid stub subject');
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const base = (options.baseUrl ?? '').replace(/\/+$/, '');
  const proxyUrl = `${base}/v1/workspaces/${encodeURIComponent(options.workspaceId)}/notion-api`;

  return async (input, init) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new Error('Unsupported Notion URL');
    }
    if (url.origin !== NOTION_API_ORIGIN || !url.pathname.startsWith('/v1/')) {
      throw new Error('Unsupported Notion URL');
    }
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST' && method !== 'PATCH') {
      throw new Error('Unsupported Notion method');
    }
    let body: Record<string, unknown> | undefined;
    const rawBody = init?.body;
    if (typeof rawBody === 'string' && rawBody.trim() !== '') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody) as unknown;
      } catch {
        throw new Error('Notion request body is not valid JSON');
      }
      if (!isRecord(parsed)) throw new Error('Notion request body must be a JSON object');
      body = parsed;
    } else if (rawBody !== undefined && rawBody !== null) {
      throw new Error('Unsupported Notion request body');
    }

    const res = await fetchImpl(proxyUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer stub:${options.subject}`,
        'x-notion-token': options.token,
      },
      body: JSON.stringify({
        method,
        path: url.pathname + url.search,
        ...(body === undefined ? {} : { body }),
      }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });

    if (res.status === 200) {
      let result: unknown;
      try {
        result = await res.json();
      } catch {
        return errorResponse(
          502,
          'invalid_response',
          'The Notion proxy returned an invalid answer',
        );
      }
      const envelope = readEnvelope(result);
      if (envelope === null) {
        return errorResponse(
          502,
          'invalid_response',
          'The Notion proxy returned an invalid answer',
        );
      }
      return upstreamResponse(envelope);
    }

    const text = await res.text().catch(() => '');
    const allowsBody = res.status !== 204 && res.status !== 205 && res.status !== 304;
    return new Response(allowsBody && text !== '' ? flattenProxyError(text) : null, {
      status: res.status,
      headers: {
        'content-type': res.headers.get('content-type') ?? 'application/json',
      },
    });
  };
}

export interface NotionProxySourceOptions {
  readonly workspaceId: string;
  readonly subject: string;
  readonly token: string;
  readonly rootPageId?: string;
  readonly maxPages?: number;
  readonly fetchImpl?: typeof fetch;
  readonly baseUrl?: string;
  readonly signal?: AbortSignal;
  /** Test seams for the Notion client's retry and rate-limit timing. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

function translateNotionError(error: unknown): unknown {
  if (error instanceof NotionHttpError) {
    if (error.status === 504) {
      return new NotNoteError('timeout', error.message, { cause: error });
    }
    if (error.status >= 500 && error.status !== 503) {
      return new NotNoteError('target_unreachable', error.message, { cause: error });
    }
  }
  return error;
}

function boundedSearchOptions(
  listOptions: NotionListOptions | undefined,
  cap: number,
): NotionListOptions {
  const requested = listOptions?.maxPages ?? cap;
  return { ...(listOptions ?? {}), maxPages: Math.min(requested, cap) };
}

/**
 * An `ImportSource` that reads Notion through the NotNote API proxy.
 *
 * With `rootPageId`, `search` returns only that page; its blocks are read with `listBlockChildren`.
 * Without it, `search` lists every object shared with the integration, up to `maxPages` pages.
 */
export function createNotionProxySource(options: NotionProxySourceOptions): ImportSource {
  const proxyFetch = createNotionProxyFetch({
    workspaceId: options.workspaceId,
    subject: options.subject,
    token: options.token,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const client = createNotionClient({
    token: options.token,
    fetchImpl: proxyFetch,
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const cap = options.maxPages ?? DEFAULT_MAX_PAGES;
  const rootPageId =
    options.rootPageId === undefined || options.rootPageId.trim() === ''
      ? null
      : parseNotionPageIdOrUrl(options.rootPageId);

  const call = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw translateNotionError(error);
    }
  };

  const findRoot = (objects: readonly NotionObject[], rootKey: string): NotionObject | null => {
    for (const object of objects) {
      if (
        object.object === 'page' &&
        typeof object.id === 'string' &&
        comparableId(object.id) === rootKey
      ) {
        return object;
      }
    }
    return null;
  };

  return {
    search: (listOptions) =>
      call(async () => {
        const searchOptions = boundedSearchOptions(listOptions, cap);
        if (rootPageId === null) return client.search(searchOptions);
        const found = await client.search(searchOptions);
        const root = findRoot(found, comparableId(rootPageId));
        if (root !== null) return [root];
        return [await client.retrievePage(rootPageId)];
      }),
    listBlockChildren: (blockId, listOptions) =>
      call(() => client.listBlockChildren(blockId, listOptions)),
    retrieveDatabase: (databaseId) => call(() => client.retrieveDatabase(databaseId)),
    queryDatabase: (databaseId, body, listOptions) =>
      call(() => client.queryDatabase(databaseId, body, listOptions)),
  };
}

function readStatus(error: Error): number | null {
  const value: unknown = Reflect.get(error, 'status');
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readCode(error: Error): string | null {
  const value: unknown = Reflect.get(error, 'code');
  return typeof value === 'string' && value !== '' ? value : null;
}

function errorChain(error: unknown): readonly Error[] {
  const chain: Error[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current instanceof Error && chain.length < 10 && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = current.cause;
  }
  return chain;
}

/** A short message for an import or connection failure, without the integration token. */
export function describeNotionApiError(error: unknown): string {
  const chain = errorChain(error);
  if (chain.length === 0) {
    return typeof error === 'string' && error !== '' ? error : 'The Notion request failed.';
  }
  const statusEntry = chain.find((entry) => readStatus(entry) !== null);
  const status = statusEntry === undefined ? null : readStatus(statusEntry);
  const codeEntry = chain.find((entry) => {
    const code = readCode(entry);
    return code !== null && code !== 'http_error' && code !== 'import_stopped';
  });
  const code = codeEntry === undefined ? null : readCode(codeEntry);
  const message = chain.find((entry) => entry.message !== '')?.message ?? '';

  if (status === 401 || code === 'invalid_token') {
    return 'Invalid Notion token. Check the integration token and try again.';
  }
  if (status === 429) {
    return 'Notion rate limit reached. Wait a moment and try again.';
  }
  if (status === 403 || code === 'unauthorized') {
    return 'Not allowed to change this workspace. Check your access and try again.';
  }
  if (code === 'network_error') {
    return 'Could not reach the Notion proxy. Check the connection and try again.';
  }
  if (code === 'timeout' || status === 504) {
    return 'The Notion request timed out. Try again.';
  }
  if (code === 'target_unreachable' || status === 502) {
    return (
      statusEntry?.message ??
      codeEntry?.message ??
      'The Notion proxy could not reach Notion. Try again.'
    );
  }
  if (STOPPING_STATUSES.includes(status ?? 0)) return message;
  return message !== '' ? message : 'The Notion request failed.';
}
