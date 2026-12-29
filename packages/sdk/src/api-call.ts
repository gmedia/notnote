import { NotNoteError } from '@notnote/shared';
import type { SdkRequestInit } from './index.js';

export interface SdkWriteOptions {
  readonly signal?: AbortSignal | null | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface SdkReadOptions extends SdkWriteOptions {
  readonly maxRetries?: number | undefined;
}

export type SendRequest = (path: string, init: SdkRequestInit) => Promise<unknown>;

/** Checks a parsed response body and returns it with its type. */
export type ResponseGuard<T> = (value: unknown) => value is T;

interface ApiRead<T> {
  readonly name: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly accepts: ResponseGuard<T>;
}

interface ApiWrite<T> {
  readonly name: string;
  readonly method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly json?: Readonly<Record<string, unknown>>;
  readonly accepts: ResponseGuard<T>;
}

export async function read<T>(
  send: SendRequest,
  { name, path, query, accepts }: ApiRead<T>,
  options: SdkReadOptions = {},
): Promise<T> {
  const { signal = null, timeoutMs, maxRetries } = options;
  const init = { signal, timeoutMs, maxRetries, query };
  return checked(name, accepts, signal, () => send(path, init));
}

/** Passes on only `signal` and `timeoutMs`, so that no option can make a change repeat. */
export async function write<T>(
  send: SendRequest,
  { name, method, path, json, accepts }: ApiWrite<T>,
  options: SdkWriteOptions = {},
): Promise<T> {
  const { signal = null, timeoutMs } = options;
  const init = { method, signal, timeoutMs, json };
  return checked(name, accepts, signal, () => send(path, init));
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

function invalidResponse(name: string): NotNoteError {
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
