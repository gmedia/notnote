import { NotNoteError } from '@notnote/shared';

export const NOTION_API_BASE_URL = 'https://api.notion.com';
export const NOTION_API_VERSION = '2022-06-28';
export const MAX_NOTION_TOKEN_LENGTH = 512;
export const MAX_NOTION_PROXY_JSON_BODY_BYTES = 64 * 1024;
export const MAX_NOTION_RESPONSE_BYTES = 5 * 1024 * 1024;
export const NOTION_PROXY_TIMEOUT_MS = 20_000;
export const NOTION_PROXY_METHODS = ['GET', 'POST', 'PATCH'] as const;

export type NotionProxyMethod = (typeof NOTION_PROXY_METHODS)[number];

const MAX_NOTION_PATH_LENGTH = 1024;
/** Printable ASCII without space, double quote, backslash or control characters. */
const NOTION_TOKEN_PATTERN = /^[\x21\x23-\x5b\x5d-\x7e]+$/;
const NOTION_PATH_PATTERN =
  /^\/v1\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*(?:\?[A-Za-z0-9._~=&+-]+)?$/;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const DEFAULT_REDACTION_MARKER = '[REDACTED]';
/** Shorter tokens are left alone: replacing them would rewrite unrelated text. */
const MIN_REDACTION_TOKEN_LENGTH = 8;

const INVALID_TOKEN_MESSAGE =
  'x-notion-token must be 1 to 512 printable ASCII characters without spaces, quotes, backslashes or control characters';
const INVALID_PATH_MESSAGE =
  'path must be a /v1/ Notion API path without dot segments, double slashes, percent-encoding, credentials, fragments or control characters';
const INVALID_METHOD_MESSAGE = 'method must be GET, POST or PATCH';
const INVALID_BODY_MESSAGE = 'body must be a JSON object and is only allowed with POST or PATCH';
const UNSERIALIZABLE_BODY_MESSAGE = 'body could not be serialized as JSON';
const UNKNOWN_FIELD_MESSAGE = 'Request body contains an unknown field';
const UNREACHABLE_MESSAGE = 'Notion API request failed or the connection was lost';
const TIMEOUT_MESSAGE = 'Notion API request timed out';
const RESPONSE_TOO_LARGE_MESSAGE = 'Notion API response exceeds the 5 MiB limit';
const REDIRECT_MESSAGE = 'Notion API redirect was refused';
const UNEXPECTED_ORIGIN_MESSAGE = 'Notion API response came from an unexpected origin';
const RESPONSE_READ_MESSAGE = 'Notion API response body could not be read';

export interface NotionProxyRequestBody {
  readonly method: NotionProxyMethod;
  readonly path: string;
  readonly body?: Record<string, unknown>;
}

export interface NotionProxyRequestOptions {
  readonly token: string;
  readonly method: NotionProxyMethod;
  readonly path: string;
  readonly body?: Record<string, unknown>;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface NotionProxyResponse {
  readonly status: number;
  readonly body: unknown;
  readonly retryAfter?: string;
}

export function parseNotionTokenHeader(lines: readonly string[] | undefined): string {
  if (lines === undefined || lines.length !== 1) {
    throw new NotNoteError('invalid_notion_token', INVALID_TOKEN_MESSAGE);
  }
  return validateNotionToken(lines[0]);
}

export function validateNotionPath(path: unknown): string {
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_NOTION_PATH_LENGTH) {
    throw new NotNoteError('invalid_notion_path', INVALID_PATH_MESSAGE);
  }
  const pathname = path.split('?', 1)[0];
  if (
    pathname === undefined ||
    !path.startsWith('/v1/') ||
    path.includes('..') ||
    path.includes('//') ||
    path.includes('@') ||
    path.includes('#') ||
    path.includes('\\') ||
    path.includes('%') ||
    /[\x00-\x1f\x7f]/.test(path) ||
    pathname.split('/').some((segment) => segment === '.' || segment === '..') ||
    !NOTION_PATH_PATTERN.test(path)
  ) {
    throw new NotNoteError('invalid_notion_path', INVALID_PATH_MESSAGE);
  }
  return path;
}

export function parseNotionProxyBody(body: Record<string, unknown>): NotionProxyRequestBody {
  for (const key of Object.keys(body)) {
    if (key !== 'method' && key !== 'path' && key !== 'body') {
      throw new NotNoteError('invalid_body', UNKNOWN_FIELD_MESSAGE);
    }
  }
  const rawMethod = body['method'];
  if (typeof rawMethod !== 'string' || !isNotionProxyMethod(rawMethod)) {
    throw new NotNoteError('invalid_notion_method', INVALID_METHOD_MESSAGE);
  }
  if (!Object.hasOwn(body, 'path')) {
    throw new NotNoteError('invalid_notion_path', INVALID_PATH_MESSAGE);
  }
  const path = validateNotionPath(body['path']);
  if (!Object.hasOwn(body, 'body')) {
    return { method: rawMethod, path };
  }
  if (rawMethod === 'GET') {
    throw new NotNoteError('invalid_body', INVALID_BODY_MESSAGE);
  }
  const payload = body['body'];
  if (!isPlainRecord(payload)) {
    throw new NotNoteError('invalid_body', INVALID_BODY_MESSAGE);
  }
  return { method: rawMethod, path, body: payload };
}

export async function proxyNotionRequest(
  options: NotionProxyRequestOptions,
): Promise<NotionProxyResponse> {
  const token = validateNotionToken(options.token);
  const method = options.method;
  if (!isNotionProxyMethod(method)) {
    throw new NotNoteError('invalid_notion_method', INVALID_METHOD_MESSAGE);
  }
  const path = validateNotionPath(options.path);
  const payload: unknown = options.body;
  if (payload !== undefined && !isPlainRecord(payload)) {
    throw new NotNoteError('invalid_body', INVALID_BODY_MESSAGE);
  }
  if (payload !== undefined && method === 'GET') {
    throw new NotNoteError('invalid_body', INVALID_BODY_MESSAGE);
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? NOTION_PROXY_TIMEOUT_MS;
  const headers: Record<string, string> = {
    authorization: 'Bearer ' + token,
    'notion-version': NOTION_API_VERSION,
    accept: 'application/json',
  };
  let serializedBody: string | undefined;
  if (method === 'POST' || method === 'PATCH') {
    try {
      serializedBody = JSON.stringify(payload ?? {});
    } catch {
      throw new NotNoteError('invalid_body', UNSERIALIZABLE_BODY_MESSAGE);
    }
    headers['content-type'] = 'application/json';
  }
  const url = NOTION_API_BASE_URL + path;

  const { response, text } = await withTimeout(timeoutMs, async (signal) => {
    let upstream: Response;
    try {
      upstream = await fetchImpl(url, {
        method,
        headers,
        redirect: 'error',
        credentials: 'omit',
        signal,
        ...(serializedBody === undefined ? {} : { body: serializedBody }),
      });
    } catch (error) {
      throw mapFetchFailure(error, signal);
    }
    await assertUpstreamResponse(upstream);
    return { response: upstream, text: await readCappedText(upstream, signal) };
  });

  const parsedBody = parseResponseBody(text);
  const redactionApplies = token.length >= MIN_REDACTION_TOKEN_LENGTH;
  const marker = redactionMarkerFor(token);
  const body = redactionApplies ? redactParsedValue(parsedBody, token, marker) : parsedBody;
  const retryAfterHeader = response.headers.get('retry-after');
  const retryAfter =
    retryAfterHeader === null
      ? undefined
      : redactionApplies
        ? redactToken(retryAfterHeader, token, marker)
        : retryAfterHeader;
  return {
    status: response.status,
    body,
    ...(retryAfter === undefined ? {} : { retryAfter }),
  };
}

function validateNotionToken(token: unknown): string {
  if (
    typeof token !== 'string' ||
    token.length === 0 ||
    token.length > MAX_NOTION_TOKEN_LENGTH ||
    !NOTION_TOKEN_PATTERN.test(token)
  ) {
    throw new NotNoteError('invalid_notion_token', INVALID_TOKEN_MESSAGE);
  }
  return token;
}

function isNotionProxyMethod(value: string): value is NotionProxyMethod {
  return value === 'GET' || value === 'POST' || value === 'PATCH';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function withTimeout<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new NotNoteError('notion_timeout', TIMEOUT_MESSAGE);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function mapFetchFailure(error: unknown, signal: AbortSignal): NotNoteError {
  if (error instanceof NotNoteError) {
    return error;
  }
  if (signal.aborted) {
    return new NotNoteError('notion_timeout', TIMEOUT_MESSAGE);
  }
  return new NotNoteError('notion_unreachable', UNREACHABLE_MESSAGE);
}

async function assertUpstreamResponse(response: Response): Promise<void> {
  if (response.redirected || REDIRECT_STATUSES.has(response.status)) {
    await cancelBody(response);
    throw new NotNoteError('notion_unreachable', REDIRECT_MESSAGE);
  }
  if (response.url !== '') {
    let origin: string;
    try {
      origin = new URL(response.url).origin;
    } catch {
      await cancelBody(response);
      throw new NotNoteError('notion_unreachable', UNEXPECTED_ORIGIN_MESSAGE);
    }
    if (origin !== NOTION_API_BASE_URL) {
      await cancelBody(response);
      throw new NotNoteError('notion_unreachable', UNEXPECTED_ORIGIN_MESSAGE);
    }
  }
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The response is discarded; a cancel failure does not change the answer.
  }
}

async function readCappedText(response: Response, signal: AbortSignal): Promise<string> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const length = Number(contentLength);
    if (Number.isFinite(length) && length > MAX_NOTION_RESPONSE_BYTES) {
      await cancelBody(response);
      throw new NotNoteError('notion_response_too_large', RESPONSE_TOO_LARGE_MESSAGE);
    }
  }
  if (response.body === null) {
    return '';
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > MAX_NOTION_RESPONSE_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // The limit refusal is the answer; the stream is discarded.
        }
        throw new NotNoteError('notion_response_too_large', RESPONSE_TOO_LARGE_MESSAGE);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof NotNoteError) {
      throw error;
    }
    if (signal.aborted) {
      throw new NotNoteError('notion_timeout', TIMEOUT_MESSAGE);
    }
    throw new NotNoteError('notion_unreachable', RESPONSE_READ_MESSAGE);
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function redactionMarkerFor(token: string): string {
  if (!DEFAULT_REDACTION_MARKER.includes(token)) {
    return DEFAULT_REDACTION_MARKER;
  }
  for (let code = 0x21; code <= 0x7e; code += 1) {
    const character = String.fromCharCode(code);
    if (!token.includes(character)) {
      return character.repeat(8);
    }
  }
  return '\u2588\u2588\u2588\u2588';
}

function redactToken(text: string, token: string, marker: string): string {
  return text.split(token).join(marker);
}

function parseResponseBody(text: string): unknown {
  if (text === '') {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

type RedactFrame =
  | { readonly kind: 'array'; readonly source: unknown[]; readonly target: unknown[] }
  | {
      readonly kind: 'object';
      readonly source: Record<string, unknown>;
      readonly target: Record<string, unknown>;
    };

function redactParsedValue(root: unknown, token: string, marker: string): unknown {
  const pending: RedactFrame[] = [];
  const convert = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return redactToken(value, token, marker);
    }
    if (typeof value === 'number') {
      const serialized = String(value);
      return serialized.includes(token) ? redactToken(serialized, token, marker) : value;
    }
    if (Array.isArray(value)) {
      const target: unknown[] = [];
      pending.push({ kind: 'array', source: value, target });
      return target;
    }
    if (isPlainRecord(value)) {
      const target: Record<string, unknown> = {};
      pending.push({ kind: 'object', source: value, target });
      return target;
    }
    return value;
  };
  const redacted = convert(root);
  while (pending.length > 0) {
    const frame = pending.pop();
    if (frame === undefined) {
      continue;
    }
    if (frame.kind === 'array') {
      for (const entry of frame.source) {
        frame.target.push(convert(entry));
      }
      continue;
    }
    for (const [key, entry] of Object.entries(frame.source)) {
      Object.defineProperty(frame.target, redactToken(key, token, marker), {
        value: convert(entry),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return redacted;
}
