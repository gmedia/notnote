import { NotNoteError } from '@notnote/shared';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const SENDABLE_HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

export interface SdkOptions {
  readonly baseUrl: string;
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface SdkRequestInit extends RequestInit {
  readonly json?: unknown;
}

export interface HealthResponse {
  readonly status: 'ok';
  readonly service: string;
  readonly version: string;
}

export interface HealthOptions {
  readonly signal?: AbortSignal | null;
}

export interface NotNoteClient {
  readonly baseUrl: string;
  request<T>(path: string, init?: SdkRequestInit): Promise<T>;
  health(options?: HealthOptions): Promise<HealthResponse>;
}

export class NotNoteHttpError extends NotNoteError {
  declare readonly cause: Response;
  readonly status: number;

  constructor(response: Response) {
    super('http_error', `Request failed with status ${response.status}`, { cause: response });
    this.name = 'NotNoteHttpError';
    this.status = response.status;
  }
}

export function createClient(options: SdkOptions): NotNoteClient {
  const { token, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const baseUrl = options.baseUrl.replace(/\/+$/, '');

  assertBaseUrl(baseUrl);
  if (token && !isSendableToken(token)) {
    throw new NotNoteError('invalid_token', 'token cannot be sent as a header value');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new NotNoteError(
      'invalid_timeout',
      `timeoutMs must be a whole number from 1 to ${MAX_TIMEOUT_MS}`,
    );
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const client: NotNoteClient = {
    baseUrl,
    async request<T>(path: string, init: SdkRequestInit = {}): Promise<T> {
      const callerSignal = init.signal;
      if (callerSignal?.aborted) {
        throw callerSignal.reason;
      }

      const { json, ...fetchInit } = { ...init };
      if (json !== undefined) {
        if (fetchInit.body !== undefined && fetchInit.body !== null) {
          throw new NotNoteError('invalid_body', 'json and body cannot be used together');
        }
        fetchInit.body = encodeJson(json);
      }

      const controller = new AbortController();
      const { signal } = controller;
      const onCallerAbort = () => controller.abort(callerSignal?.reason);
      const timer = setTimeout(() => {
        controller.abort(
          new NotNoteError('timeout', `Request did not finish within ${timeoutMs} ms`),
        );
      }, timeoutMs);

      let response: Response;
      let body: string | undefined;
      try {
        callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

        const headers = new Headers(init.headers);
        headers.set('accept', 'application/json');
        if (token) {
          headers.set('authorization', `Bearer ${token}`);
        }
        if (json !== undefined && !headers.has('content-type')) {
          headers.set('content-type', 'application/json');
        }

        const url = `${baseUrl}${path.startsWith('/') ? '' : '/'}${path}`;
        response = await fetchImpl(url, { ...fetchInit, headers, signal });
        signal.throwIfAborted();

        if (response.ok && !isBodyless(response, init.method)) {
          body = await response.text();
          signal.throwIfAborted();
        }
      } catch (error) {
        if (signal.aborted) {
          throw signal.reason;
        }
        throw new NotNoteError(
          'network_error',
          'Request could not be sent or the connection was lost',
          { cause: error },
        );
      } finally {
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', onCallerAbort);
      }

      if (!response.ok) {
        throw new NotNoteHttpError(response);
      }
      if (body === undefined) {
        return undefined as T;
      }

      try {
        return JSON.parse(body) as T;
      } catch (error) {
        throw new NotNoteError(
          'invalid_response',
          `Response with status ${response.status} is not valid JSON`,
          { cause: error },
        );
      }
    },
    async health(options?: HealthOptions): Promise<HealthResponse> {
      return client.request<HealthResponse>('/v1/health', options);
    },
  };

  return client;
}

function assertBaseUrl(baseUrl: string): void {
  if (!/^https?:\/\//.test(baseUrl)) {
    throw new NotNoteError('invalid_base_url', 'baseUrl must start with http:// or https://');
  }

  let url: URL;
  try {
    url = new URL(`${baseUrl}/`);
  } catch {
    throw new NotNoteError('invalid_base_url', 'baseUrl is not a valid URL');
  }

  if (url.username || url.password) {
    throw new NotNoteError(
      'invalid_base_url',
      'baseUrl must not contain a username or password; use the token option',
    );
  }
}

function isSendableToken(token: string): boolean {
  try {
    const headers = new Headers({ authorization: `Bearer ${token}` });
    return SENDABLE_HEADER_VALUE.test(headers.get('authorization') ?? '');
  } catch {
    return false;
  }
}

function encodeJson(value: unknown): string {
  const message = 'json cannot be encoded as JSON';

  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch (error) {
    throw new NotNoteError('invalid_body', message, { cause: error });
  }

  if (text === undefined) {
    throw new NotNoteError('invalid_body', message);
  }
  return text;
}

function isBodyless(response: Response, method = 'GET'): boolean {
  return response.status === 204 || response.status === 205 || method.toUpperCase() === 'HEAD';
}
