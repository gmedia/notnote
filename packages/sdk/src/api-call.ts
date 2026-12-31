import { NotNoteError } from '@notnote/shared';
import type { SdkRequestInit } from './index.js';

export interface SdkWriteOptions {
  readonly signal?: AbortSignal | null | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface SdkReadOptions extends SdkWriteOptions {
  readonly maxRetries?: number | undefined;
}

/** Read options that also carry the workspace ID of a workspace-scoped route. */
export interface WorkspaceReadOptions extends SdkReadOptions {
  readonly workspaceId: string;
}

/** Write options that also carry the workspace ID of a workspace-scoped route. */
export interface WorkspaceWriteOptions extends SdkWriteOptions {
  readonly workspaceId: string;
}

/** Key for what a typed method knows about its request. It is not an option of `request`. */
export const CALL_RULES = Symbol('call rules');

export interface CallRules {
  /** The request only reads, so it can be repeated although it has a body. */
  readonly onlyReads?: true;
  /** An error response can tell the index of the item that failed. */
  readonly itemErrors?: true;
}

export interface CallInit extends SdkRequestInit {
  readonly [CALL_RULES]?: CallRules;
  /** Read a successful body as raw bytes instead of JSON. Only for internal `exchange` callers. */
  readonly responseType?: 'bytes';
}

export type SendRequest = (path: string, init: CallInit) => Promise<unknown>;

export interface Exchange<T> {
  readonly status: number;
  readonly value: T;
  readonly headers?: Headers;
}

/** Like `SendRequest`, but also tells the status of the successful response. */
export type ExchangeRequest = (path: string, init: CallInit) => Promise<Exchange<unknown>>;

/** Checks a parsed response body and returns it with its type. */
export type ResponseGuard<T> = (value: unknown) => value is T;

interface ApiRead<T> {
  readonly name: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  /** Sent with `POST`, for a query that does not fit in the URL. */
  readonly json?: Readonly<Record<string, unknown>>;
  readonly accepts: ResponseGuard<T>;
}

interface ApiWrite<T> {
  readonly name: string;
  readonly method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly json?: Readonly<Record<string, unknown>>;
  readonly itemErrors?: true;
  readonly accepts: ResponseGuard<T>;
}

export async function read<T>(
  send: SendRequest,
  { name, path, query, json, accepts }: ApiRead<T>,
  options: SdkReadOptions = {},
): Promise<T> {
  const { signal = null, timeoutMs, maxRetries } = options;
  const init: CallInit = {
    signal,
    timeoutMs,
    maxRetries,
    query,
    ...(json !== undefined && { method: 'POST', json, [CALL_RULES]: { onlyReads: true } }),
  };
  return checked(name, accepts, signal, () => send(path, init));
}

/** Passes on only `signal` and `timeoutMs`, so that no option can make a change repeat. */
export async function write<T>(
  send: SendRequest,
  { name, method, path, json, itemErrors, accepts }: ApiWrite<T>,
  options: SdkWriteOptions = {},
): Promise<T> {
  const { signal = null, timeoutMs } = options;
  const init: CallInit = {
    method,
    signal,
    timeoutMs,
    json,
    ...(itemErrors && { [CALL_RULES]: { itemErrors } }),
  };
  return checked(name, accepts, signal, () => send(path, init));
}

export interface ApiByteWrite<T> {
  readonly name: string;
  readonly path: string;
  readonly body: Uint8Array;
  readonly headers?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string>>;
  readonly accepts: ResponseGuard<T>;
}

/** Sends raw bytes with `POST` and checks a JSON answer. Never repeatable, like `write`. */
export async function writeBytes<T>(
  send: SendRequest,
  { name, path, body, headers, query, accepts }: ApiByteWrite<T>,
  options: SdkWriteOptions = {},
): Promise<T> {
  const { signal = null, timeoutMs } = options;
  const init: CallInit = {
    method: 'POST',
    signal,
    timeoutMs,
    body,
    ...(headers !== undefined && { headers }),
    ...(query !== undefined && { query }),
  };
  return checked(name, accepts, signal, () => send(path, init));
}

/** Like `write`, for a change whose status has a meaning of its own. */
export async function writeWithStatus<T>(
  exchange: ExchangeRequest,
  call: ApiWrite<T>,
  options?: SdkWriteOptions,
): Promise<Exchange<T>> {
  let status = 0;
  const send: SendRequest = async (path, init) => {
    const answer = await exchange(path, init);
    status = answer.status;
    return answer.value;
  };
  const value = await write(send, call, options);
  return { status, value };
}

async function checked<T>(
  name: string,
  accepts: ResponseGuard<T>,
  signal: AbortSignal | null,
  send: () => Promise<unknown>,
): Promise<T> {
  let value: unknown;
  try {
    value = await send();
  } catch (error) {
    // The JSON parser quotes the response in its error, so that error is not kept as the cause.
    if (!signal?.aborted && error instanceof NotNoteError && error.code === 'invalid_response') {
      throw invalidResponse(name);
    }
    throw error;
  }

  if (!accepts(value)) {
    throw invalidResponse(name);
  }
  return value;
}

export function invalidResponse(name: string): NotNoteError {
  return new NotNoteError('invalid_response', `${name} received a response with an unknown shape`);
}

/** Returns the ID unchanged, or throws when it could change the path of a request. */
export function checkedId(field: string, id: string): string {
  if (typeof id !== 'string' || !/^[A-Za-z0-9-]+$/.test(id)) {
    throw new NotNoteError(
      'invalid_id',
      `${field} must be a non-empty string of letters, digits, and hyphens`,
    );
  }
  return id;
}

/** Encodes the name as one path segment, or throws when it cannot be one. */
export function propertyNameSegment(name: string): string {
  // URL parsers drop the segments `.` and `..`, also when they are percent-encoded.
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..') {
    throw invalidPropertyName();
  }
  try {
    return encodeURIComponent(name);
  } catch {
    throw invalidPropertyName();
  }
}

function invalidPropertyName(): NotNoteError {
  return new NotNoteError(
    'invalid_property_name',
    'name must be a non-empty string of valid Unicode other than "." and ".."',
  );
}

export function dataSourcePath(workspaceId: string, dataSourceId: string): string {
  const workspace = checkedId('workspaceId', workspaceId);
  return `/v1/workspaces/${workspace}/data-sources/${checkedId('dataSourceId', dataSourceId)}`;
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isListOf<T>(value: unknown, accepts: ResponseGuard<T>): value is readonly T[] {
  return Array.isArray(value) && value.every(accepts);
}

export function isEmpty(value: unknown): value is void {
  return value === undefined;
}

export function limitParam(
  limit: number | undefined,
  max: number,
): Readonly<Record<string, string>> {
  if (limit === undefined) return {};
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw new NotNoteError('invalid_query', `limit must be a whole number from 1 to ${max}`);
  }
  return { limit: String(limit) };
}

export function cursorParam(cursor: string | undefined): Readonly<Record<string, string>> {
  if (cursor === undefined) return {};
  if (typeof cursor !== 'string' || cursor === '') {
    throw new NotNoteError('invalid_query', 'cursor must be a non-empty string');
  }
  return { cursor };
}

/**
 * Loads cursor pages with `load(cursor)` until an answer has `nextCursor: null` or names a cursor that
 * was already followed, so a repeated cursor never causes a request loop.
 */
export async function* readCursorPages<P extends { readonly nextCursor: string | null }>(
  firstCursor: string | undefined,
  load: (cursor: string | undefined) => Promise<P>,
  signal?: AbortSignal | null | undefined,
): AsyncGenerator<P, void, undefined> {
  const seen = new Set<string>();
  let cursor = firstCursor;
  for (;;) {
    if (cursor !== undefined) {
      if (seen.has(cursor)) return;
      seen.add(cursor);
    }
    signal?.throwIfAborted();
    const page = await load(cursor);
    yield page;
    if (page.nextCursor === null) return;
    cursor = page.nextCursor;
  }
}
