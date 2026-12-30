import { NotNoteError } from '@notnote/shared';
import { comparableId } from './block-tree.js';

const BASE_URL = 'https://api.notion.com';
const NOTION_VERSION = '2022-06-28';
const WINDOW_MS = 1000;
const MAX_REQUESTS_PER_WINDOW = 3;
const MAX_ATTEMPTS = 5;
const RETRYABLE_CLIENT_STATUS = 429;
const SENDABLE_HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;
const RETRY_AFTER_SECONDS = /^\d+$/;
const REDACTION_MARKER = '[REDACTED]';
const FALLBACK_MARKER_CHARS = ['*', '#', '%', '&', '+', '~', '^', '=', '!', '?'];

export const DEFAULT_MAX_PAGES = 1000;

export interface NotionClientOptions {
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export interface NotionObject {
  readonly id?: string;
  readonly object?: string;
  readonly [key: string]: unknown;
}

export type NotionBlock = NotionObject;
export type NotionDatabase = NotionObject;
export type NotionPage = NotionObject;
export type NotionUser = NotionObject;

export interface NotionQueryBody {
  readonly filter?: unknown;
  readonly sorts?: unknown;
  readonly [key: string]: unknown;
}

export interface NotionListOptions {
  readonly pageSize?: number;
  readonly startCursor?: string;
  readonly maxPages?: number;
}

/** Has the code `http_error`. */
export class NotionHttpError extends NotNoteError {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super('http_error', message);
  }
}

export interface NotionClient {
  readonly listBlockChildren: (
    blockId: string,
    options?: NotionListOptions,
  ) => Promise<NotionBlock[]>;
  readonly retrieveDatabase: (databaseId: string) => Promise<NotionDatabase>;
  readonly queryDatabase: (
    databaseId: string,
    body?: NotionQueryBody,
    options?: NotionListOptions,
  ) => Promise<NotionObject[]>;
  readonly retrievePage: (pageId: string) => Promise<NotionPage>;
  readonly listUsers: (options?: NotionListOptions) => Promise<NotionUser[]>;
  /**
   * Lists every page and database that is shared with the integration. An object that Notion
   * returns again while the result changes keeps its first place and ID and gets the newest content.
   */
  readonly search: (options?: NotionListOptions) => Promise<NotionObject[]>;
}

interface ValidatedListOptions {
  readonly pageSize: number | undefined;
  readonly startCursor: string | undefined;
  readonly maxPages: number;
}

interface ListPage {
  readonly items: NotionObject[];
  readonly hasMore: boolean;
  readonly nextCursor: string | undefined;
}

export function createNotionClient(options: NotionClientOptions): NotionClient {
  const wireToken =
    typeof options.token === 'string' && options.token.trim().length > 0
      ? extractTransmittedToken(options.token)
      : null;
  if (wireToken === null || wireToken.length === 0) {
    throw new NotNoteError(
      'invalid_token',
      'token must be a non-empty string and a valid header value',
    );
  }

  const token = options.token;
  const secretVariants = Array.from(
    new Set(
      [token, wireToken, token.trim(), wireToken.trim()].filter((variant) => variant.length > 0),
    ),
  );
  const fallbackMarker = chooseFallbackMarker(secretVariants);
  const redactWith = (value: string, marker: string): string => {
    let result = value;
    for (const secret of secretVariants) {
      result = result.split(secret).join(marker);
    }
    return result;
  };
  const redact = (value: string): string => {
    const standard = redactWith(value, REDACTION_MARKER);
    if (secretVariants.every((secret) => !standard.includes(secret))) {
      return standard;
    }
    return redactWith(value, fallbackMarker);
  };

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const now = options.now ?? (() => Date.now());

  const window: number[] = [];
  let tail: Promise<void> = Promise.resolve();

  const runReservation = async (): Promise<void> => {
    for (;;) {
      const current = now();
      pruneWindow(current - WINDOW_MS);
      let delay = 0;
      if (window.length >= MAX_REQUESTS_PER_WINDOW) {
        const oldest = window[0];
        if (oldest !== undefined) {
          delay = Math.max(0, oldest + WINDOW_MS - current);
        }
      }
      if (delay > 0) {
        await sleep(delay);
        continue;
      }
      window.push(current);
      return;
    }
  };

  function pruneWindow(cutoff: number): void {
    while (window.length > 0) {
      const first = window[0];
      if (first === undefined || first > cutoff) {
        break;
      }
      window.shift();
    }
  }

  const scheduleTurn = (): Promise<void> => {
    const task = tail.then(runReservation, runReservation);
    tail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  };

  const httpError = (status: number, bodyText: string): NotNoteError => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      parsed = undefined;
    }
    const code = isRecord(parsed) && typeof parsed['code'] === 'string' ? parsed['code'] : '';
    const requestId =
      isRecord(parsed) && typeof parsed['request_id'] === 'string' ? parsed['request_id'] : '';
    const notionMessage =
      isRecord(parsed) && typeof parsed['message'] === 'string' ? parsed['message'] : '';

    let message = 'Notion request failed with HTTP ' + String(status);
    const safeCode = redact(code);
    const safeRequestId = redact(requestId);
    const safeMessage = redact(notionMessage);
    if (safeCode !== '') {
      message += ' (error code: ' + safeCode + ')';
    }
    if (safeRequestId !== '') {
      message += ' (request_id: ' + safeRequestId + ')';
    }
    if (safeMessage !== '') {
      message += ': ' + safeMessage;
    }
    return new NotionHttpError(status, redact(message));
  };

  const request = async (
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> => {
    const url = BASE_URL + path;
    const headers = new Headers({
      authorization: 'Bearer ' + token,
      'notion-version': NOTION_VERSION,
      accept: 'application/json',
    });
    let init: RequestInit;
    if (method === 'POST') {
      headers.set('content-type', 'application/json');
      init = { method, headers, body: JSON.stringify(body ?? {}) };
    } else {
      init = { method, headers };
    }

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      await scheduleTurn();
      let response: Response;
      try {
        response = await fetchImpl(url, { ...init, headers: new Headers(headers) });
      } catch {
        throw new NotNoteError('network_error', 'Notion API request failed or connection was lost');
      }

      if (response.ok) {
        let text: string;
        try {
          text = await response.text();
        } catch {
          throw new NotNoteError('network_error', 'Notion API response body could not be read');
        }
        try {
          return JSON.parse(text);
        } catch {
          throw new NotNoteError(
            'invalid_response',
            'Notion response with HTTP ' + String(response.status) + ' was not valid JSON',
          );
        }
      }

      const bodyText = await response.text().catch(() => '');
      if (!isRetryableStatus(response.status)) {
        throw httpError(response.status, bodyText);
      }
      if (attempt >= MAX_ATTEMPTS - 1) {
        throw httpError(response.status, bodyText);
      }
      await sleep(retryDelayMs(response.headers.get('retry-after'), attempt));
    }

    throw new NotNoteError('http_error', 'Notion request failed after retry attempts');
  };

  const fetchListPage = async (
    path: string,
    method: 'GET' | 'POST',
    body: Record<string, unknown> | undefined,
    cursor: string | undefined,
    pageSize: number | undefined,
  ): Promise<ListPage> => {
    let data: unknown;
    if (method === 'GET') {
      data = await request('GET', appendQuery(path, cursor, pageSize));
    } else {
      const payload: Record<string, unknown> = { ...(body ?? {}) };
      if (pageSize !== undefined) {
        payload['page_size'] = pageSize;
      }
      if (cursor !== undefined) {
        payload['start_cursor'] = cursor;
      } else {
        delete payload['start_cursor'];
      }
      data = await request('POST', path, payload);
    }
    return parseListPage(data);
  };

  const paginate = async (
    maxPages: number,
    fetchPage: (cursor: string | undefined) => Promise<ListPage>,
    initialCursor: string | undefined,
  ): Promise<NotionObject[]> => {
    const items: NotionObject[] = [];
    let cursor = initialCursor;
    let pages = 0;
    for (;;) {
      const page = await fetchPage(cursor);
      for (const item of page.items) {
        items.push(item);
      }
      pages += 1;
      if (!page.hasMore) {
        return items;
      }
      if (pages >= maxPages) {
        throw new NotNoteError(
          'pagination_limit_exceeded',
          'Pagination exceeded safety cap of ' + String(maxPages) + ' pages',
        );
      }
      if (page.nextCursor === undefined) {
        throw new NotNoteError(
          'invalid_response',
          'Notion list response has_more was true without next_cursor',
        );
      }
      cursor = page.nextCursor;
    }
  };

  return {
    async listBlockChildren(blockId: string, options?: NotionListOptions): Promise<NotionBlock[]> {
      assertValidId(blockId);
      const listOptions = validateListOptions(options);
      const path = '/v1/blocks/' + encodeURIComponent(blockId) + '/children';
      return paginate(
        listOptions.maxPages,
        (cursor) => fetchListPage(path, 'GET', undefined, cursor, listOptions.pageSize),
        listOptions.startCursor,
      );
    },
    async retrieveDatabase(databaseId: string): Promise<NotionDatabase> {
      assertValidId(databaseId);
      const data = await request('GET', '/v1/databases/' + encodeURIComponent(databaseId));
      if (!isRecord(data)) {
        throw new NotNoteError('invalid_response', 'Notion database response was not an object');
      }
      return data;
    },
    async queryDatabase(
      databaseId: string,
      body?: NotionQueryBody,
      options?: NotionListOptions,
    ): Promise<NotionObject[]> {
      assertValidId(databaseId);
      const listOptions = validateListOptions(options);
      const bodyCursor =
        body && typeof body.start_cursor === 'string' ? body.start_cursor : undefined;
      const initialCursor =
        listOptions.startCursor !== undefined ? listOptions.startCursor : bodyCursor;
      const effectivePageSize =
        listOptions.pageSize !== undefined
          ? listOptions.pageSize
          : body && typeof body.page_size === 'number'
            ? body.page_size
            : undefined;
      const path = '/v1/databases/' + encodeURIComponent(databaseId) + '/query';
      return paginate(
        listOptions.maxPages,
        (cursor) => fetchListPage(path, 'POST', body, cursor, effectivePageSize),
        initialCursor,
      );
    },
    async retrievePage(pageId: string): Promise<NotionPage> {
      assertValidId(pageId);
      const data = await request('GET', '/v1/pages/' + encodeURIComponent(pageId));
      if (!isRecord(data)) {
        throw new NotNoteError('invalid_response', 'Notion page response was not an object');
      }
      return data;
    },
    async listUsers(options?: NotionListOptions): Promise<NotionUser[]> {
      const listOptions = validateListOptions(options);
      return paginate(
        listOptions.maxPages,
        (cursor) => fetchListPage('/v1/users', 'GET', undefined, cursor, listOptions.pageSize),
        listOptions.startCursor,
      );
    },
    async search(options?: NotionListOptions): Promise<NotionObject[]> {
      const listOptions = validateListOptions(options);
      const objects = await paginate(
        listOptions.maxPages,
        (cursor) => fetchListPage('/v1/search', 'POST', undefined, cursor, listOptions.pageSize),
        listOptions.startCursor,
      );
      return withoutRepeatedIds(objects);
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function extractTransmittedToken(token: string): string | null {
  try {
    const headers = new Headers({ authorization: 'Bearer ' + token });
    const authorization = headers.get('authorization') ?? '';
    if (!SENDABLE_HEADER_VALUE.test(authorization) || !authorization.startsWith('Bearer ')) {
      return null;
    }
    return authorization.slice('Bearer '.length);
  } catch {
    return null;
  }
}

function chooseFallbackMarker(secrets: readonly string[]): string {
  for (const candidate of FALLBACK_MARKER_CHARS) {
    if (secrets.every((secret) => !secret.includes(candidate))) {
      return candidate;
    }
  }
  for (let codePoint = 1; codePoint <= 0x10ffff; codePoint += 1) {
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
      continue;
    }
    const candidate = String.fromCodePoint(codePoint);
    if (secrets.every((secret) => !secret.includes(candidate))) {
      return candidate;
    }
  }
  return '\u2588';
}

function assertValidId(id: string): void {
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new NotNoteError('invalid_id', 'Notion resource id must be a non-empty string');
  }
}

function validateListOptions(options?: NotionListOptions): ValidatedListOptions {
  const pageSize = options?.pageSize;
  if (pageSize !== undefined && (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100)) {
    throw new NotNoteError('invalid_page_size', 'pageSize must be an integer from 1 to 100');
  }
  const maxPages = options?.maxPages ?? DEFAULT_MAX_PAGES;
  if (!Number.isInteger(maxPages) || maxPages < 1) {
    throw new NotNoteError('invalid_max_pages', 'maxPages must be a positive integer');
  }
  const startCursor = options?.startCursor;
  if (startCursor !== undefined && typeof startCursor !== 'string') {
    throw new NotNoteError('invalid_cursor', 'startCursor must be a string');
  }
  return { pageSize, startCursor, maxPages };
}

function appendQuery(
  path: string,
  cursor: string | undefined,
  pageSize: number | undefined,
): string {
  const params = new URLSearchParams();
  if (cursor !== undefined) {
    params.set('start_cursor', cursor);
  }
  if (pageSize !== undefined) {
    params.set('page_size', String(pageSize));
  }
  const query = params.toString();
  return query === '' ? path : path + '?' + query;
}

function parseListPage(data: unknown): ListPage {
  if (!isRecord(data) || !isUnknownArray(data['results'])) {
    throw new NotNoteError(
      'invalid_response',
      'Notion list response did not contain a results array',
    );
  }
  const items: NotionObject[] = [];
  for (const item of data['results']) {
    if (!isRecord(item)) {
      throw new NotNoteError(
        'invalid_response',
        'Notion list response results contained a non-object item',
      );
    }
    items.push(item);
  }
  if (typeof data['has_more'] !== 'boolean') {
    throw new NotNoteError(
      'invalid_response',
      'Notion list response did not contain a boolean has_more field',
    );
  }
  const hasMore = data['has_more'];
  let nextCursor: string | undefined;
  if (hasMore) {
    const rawCursor = data['next_cursor'];
    if (typeof rawCursor === 'string' && rawCursor !== '') {
      nextCursor = rawCursor;
    }
  }
  return { items, hasMore, nextCursor };
}

function withoutRepeatedIds(objects: readonly NotionObject[]): NotionObject[] {
  const unique: NotionObject[] = [];
  const firstByKey = new Map<string, { readonly index: number; readonly id: string }>();
  for (const object of objects) {
    const { id } = object;
    if (typeof id !== 'string') {
      unique.push(object);
      continue;
    }
    const key = comparableId(id);
    const first = firstByKey.get(key);
    if (first === undefined) {
      firstByKey.set(key, { index: unique.length, id });
      unique.push(object);
    } else {
      unique[first.index] = { ...object, id: first.id };
    }
  }
  return unique;
}

function isRetryableStatus(status: number): boolean {
  return status === RETRYABLE_CLIENT_STATUS || (status >= 500 && status < 600);
}

function retryDelayMs(retryAfterHeader: string | null, attempt: number): number {
  const trimmed = retryAfterHeader?.trim() ?? '';
  if (RETRY_AFTER_SECONDS.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isSafeInteger(seconds) && seconds >= 0) {
      return seconds * 1000;
    }
  }
  return 2 ** attempt * 1000;
}
