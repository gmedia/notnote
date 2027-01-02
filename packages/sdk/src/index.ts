import { NotNoteError } from '@notnote/shared';
import {
  CALL_RULES,
  isRecord,
  type CallInit,
  type ExchangeRequest,
  type SendRequest,
} from './api-call.js';
import { createCommentsApi, type CommentsApi } from './comments.js';
import { createDatabasesApi, type DatabasesApi } from './databases.js';
import { createFavoritesApi, type FavoritesApi } from './favorites.js';
import { createFilesApi, type FilesApi } from './files.js';
import { createGroupsApi, type GroupsApi } from './groups.js';
import { createInboxApi, type InboxApi } from './inbox.js';
import { createMembersApi, type MembersApi } from './members.js';
import { createPagesApi, type PagesApi } from './pages.js';
import { createRowsApi, type RowsApi } from './rows.js';
import { createSearchApi, type SearchApi } from './search.js';
import { createViewsApi, type ViewsApi } from './views.js';
import { createWorkspacesApi, type WorkspacesApi } from './workspaces.js';

export type {
  SdkReadOptions,
  SdkWriteOptions,
  WorkspaceReadOptions,
  WorkspaceWriteOptions,
} from './api-call.js';
export { commentText, isKnownCommentPart, THREAD_STATES } from './comments.js';
export type {
  Comment,
  CommentAnchor,
  CommentNames,
  CommentPart,
  CommentPartInput,
  CommentPerson,
  CommentsApi,
  CommentThread,
  CreateThreadInput,
  KnownCommentPart,
  MentionCommentPart,
  TextCommentPart,
  ThreadList,
  ThreadListOptions,
  ThreadState,
  ThreadWithComments,
  UnknownCommentPart,
} from './comments.js';
export { isKnownInboxEntry, NOTIFICATION_KINDS } from './inbox.js';
export type {
  InboxApi,
  InboxEntry,
  InboxList,
  InboxListOptions,
  InboxPage,
  InboxUnreadCount,
  KnownInboxEntry,
  NotificationKind,
  UnknownInboxEntry,
} from './inbox.js';
export type {
  CreateDatabaseInput,
  Database,
  DatabaseList,
  DatabasePropertyList,
  DatabasesApi,
  DuplicateDatabaseOptions,
  DuplicateDatabaseResult,
} from './databases.js';
export type { FavoriteList, FavoritesApi } from './favorites.js';
export { ACCESS_LEVELS } from './grants.js';
export type {
  AccessLevel,
  DatabaseGrant,
  DatabaseGrantList,
  DatabaseGroupGrant,
  PageGrant,
  PageGrantList,
  PageGroupGrant,
} from './grants.js';
export type { GroupMember, GroupsApi, WorkspaceGroup, WorkspaceGroupList } from './groups.js';
export type { DownloadedFile, FilesApi, PageFile, UploadFileInput } from './files.js';
export type {
  AddedWorkspaceMember,
  MembersApi,
  WorkspaceMember,
  WorkspaceMemberList,
} from './members.js';
export { PAGE_KINDS } from './pages.js';
export type {
  BulkMovePagesInput,
  BulkMovePagesResult,
  CreatePageInput,
  DuplicatePageOptions,
  DuplicatePageResult,
  EmptyTrashResult,
  Page,
  PageBreadcrumbs,
  PageChanges,
  PageKind,
  PagesApi,
  TrashedPage,
  TrashedPageList,
} from './pages.js';
export {
  DATABASE_PROPERTY_TYPES,
  isKnownProperty,
  NUMBER_FORMATS,
  OPTION_COLORS,
  RELATION_LIMITS,
  ROLLUP_FUNCTIONS,
} from './property-config.js';
export type {
  DatabaseProperty,
  DatabasePropertyChange,
  DatabasePropertyInput,
  DatabasePropertyType,
  EmptyPropertyConfig,
  FormulaConfig,
  KnownDatabaseProperty,
  NumberConfig,
  NumberFormat,
  OptionColor,
  OptionRename,
  OptionsConfig,
  OptionsConfigChange,
  PropertyConfigByType,
  PropertyOption,
  RelationConfig,
  RelationLimit,
  RollupConfig,
  RollupFunction,
  UnknownDatabaseProperty,
} from './property-config.js';
export { ROW_FILTER_OPS, ROW_SORT_ORDERS, VIEW_LAYOUT_TYPES } from './row-query.js';
export type {
  BoardViewLayout,
  PageQuery,
  RowCountQuery,
  RowFilter,
  RowFilterOp,
  RowFilterValue,
  RowSort,
  RowSortOrder,
  RowsConfigPageQuery,
  RowsConfigQuery,
  RowsPageQuery,
  RowsQuery,
  UngroupedViewLayout,
  ViewConfig,
  ViewLayout,
  ViewLayoutType,
} from './row-query.js';
export { readRowValue } from './row-values.js';
export type {
  FormulaValue,
  LinkedRow,
  NewRowValues,
  RelationValue,
  RollupValue,
  RowChanges,
  RowValue,
  RowValueByType,
  RowValueOf,
  RowValues,
  WritableRowValue,
} from './row-values.js';
export type {
  CsvExportResult,
  CsvImportFailure,
  CsvImportResult,
  DatabaseRow,
  DuplicateRowMethod,
  DuplicateRowsCreated,
  DuplicateRowsFailure,
  DuplicateRowsOptions,
  DuplicateRowsResult,
  ExportCsvOptions,
  ImportCsvOptions,
  RowCount,
  RowList,
  RowsApi,
  RowsPage,
  RowUpdate,
  WorkspaceDuplicateRowsOptions,
} from './rows.js';
export type { SearchApi, SearchPage, SearchResult } from './search.js';
export type { DatabaseView, DatabaseViewList, ViewInput, ViewsApi } from './views.js';
export type { CreateWorkspaceInput, Workspace, WorkspacesApi } from './workspaces.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const RETRIED_STATUSES: readonly number[] = [429, 500, 502, 503, 504];
const FIRST_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 8_000;
const SENDABLE_HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

export interface SdkOptions {
  readonly baseUrl: string;
  readonly token?: string;
  /** Limit for the whole request: all attempts and the waits between them. 30 seconds by default. */
  readonly timeoutMs?: number;
  /**
   * How often a failed read is repeated within `timeoutMs`. 0 by default. A read is a GET or HEAD
   * without a body, and also `rows.query`, `rows.queryAll` and `rows.count`.
   */
  readonly maxRetries?: number;
  readonly fetchImpl?: typeof fetch;
}

export type SdkQueryValue = string | number | boolean | null | undefined;
export type SdkQueryParams =
  Readonly<Record<string, SdkQueryValue | readonly SdkQueryValue[]>> | URLSearchParams;

export interface SdkRequestInit extends RequestInit {
  readonly json?: unknown;
  readonly query?: SdkQueryParams | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxRetries?: number | undefined;
}

export interface HealthResponse {
  readonly status: 'ok';
  readonly service: string;
  readonly version: string;
}

export interface HealthOptions {
  readonly signal?: AbortSignal | null;
  readonly timeoutMs?: number | undefined;
  readonly maxRetries?: number | undefined;
}

export interface NotNoteClient {
  readonly baseUrl: string;
  request<T>(path: string, init?: SdkRequestInit): Promise<T>;
  health(options?: HealthOptions): Promise<HealthResponse>;
  readonly workspaces: WorkspacesApi;
  readonly members: MembersApi;
  readonly groups: GroupsApi;
  readonly pages: PagesApi;
  readonly favorites: FavoritesApi;
  readonly search: SearchApi;
  readonly databases: DatabasesApi;
  readonly rows: RowsApi;
  readonly views: ViewsApi;
  readonly comments: CommentsApi;
  readonly inbox: InboxApi;
  readonly files: FilesApi;
}

export class NotNoteHttpError extends NotNoteError {
  declare readonly cause: Response;
  readonly status: number;
  /** Position of the item that failed, when `rows.updateMany` or `rows.deleteMany` failed at one. */
  declare readonly index?: number;

  constructor(response: Response, index?: number) {
    const item = index === undefined ? '' : ` at the item with index ${index}`;
    super('http_error', `Request failed with status ${response.status}${item}`, {
      cause: response,
    });
    this.name = 'NotNoteHttpError';
    this.status = response.status;
    if (index !== undefined) {
      this.index = index;
    }
  }
}

interface Answer {
  readonly response: Response;
  readonly body: string | undefined;
  readonly bytes: Uint8Array | undefined;
}

export function createClient(options: SdkOptions): NotNoteClient {
  const {
    token,
    timeoutMs: defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
    maxRetries: defaultMaxRetries = 0,
  } = options;
  const baseUrl = options.baseUrl.replace(/\/+$/, '');

  assertBaseUrl(baseUrl);
  if (token && !isSendableToken(token)) {
    throw new NotNoteError('invalid_token', 'token cannot be sent as a header value');
  }
  if (
    !Number.isInteger(defaultTimeoutMs) ||
    defaultTimeoutMs < 1 ||
    defaultTimeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new NotNoteError(
      'invalid_timeout',
      `timeoutMs must be a whole number from 1 to ${MAX_TIMEOUT_MS}`,
    );
  }
  if (!Number.isInteger(defaultMaxRetries) || defaultMaxRetries < 0) {
    throw new NotNoteError('invalid_max_retries', 'maxRetries must be a whole number from 0');
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const exchange: ExchangeRequest = async (path, init) => {
    const callerSignal = init.signal;
    if (callerSignal?.aborted) {
      throw callerSignal.reason;
    }

    const {
      json,
      query,
      timeoutMs: overrideTimeoutMs,
      maxRetries: overrideMaxRetries,
      responseType,
      [CALL_RULES]: rules,
      ...fetchInit
    } = { ...init };
    if (json !== undefined) {
      if (fetchInit.body !== undefined && fetchInit.body !== null) {
        throw new NotNoteError('invalid_body', 'json and body cannot be used together');
      }
      fetchInit.body = encodeJson(json);
    }
    if (
      overrideTimeoutMs !== undefined &&
      (!Number.isInteger(overrideTimeoutMs) ||
        overrideTimeoutMs < 1 ||
        overrideTimeoutMs > MAX_TIMEOUT_MS)
    ) {
      throw new NotNoteError(
        'invalid_timeout',
        `timeoutMs must be a whole number from 1 to ${MAX_TIMEOUT_MS}`,
      );
    }
    if (
      overrideMaxRetries !== undefined &&
      (!Number.isInteger(overrideMaxRetries) || overrideMaxRetries < 0)
    ) {
      throw new NotNoteError('invalid_max_retries', 'maxRetries must be a whole number from 0');
    }

    const timeoutMs = overrideTimeoutMs !== undefined ? overrideTimeoutMs : defaultTimeoutMs;
    const maxRetries = overrideMaxRetries !== undefined ? overrideMaxRetries : defaultMaxRetries;
    const url = appendQuery(`${baseUrl}${path.startsWith('/') ? '' : '/'}${path}`, query);
    const controller = new AbortController();
    const { signal } = controller;
    const onCallerAbort = () => controller.abort(callerSignal?.reason);
    const onTimeout = () => {
      controller.abort(
        new NotNoteError('timeout', `Request did not finish within ${timeoutMs} ms`),
      );
    };
    const retries = isRepeatable(init) ? maxRetries : 0;
    const deadline = retries > 0 ? performance.now() + timeoutMs : 0;
    const timer = setTimeout(onTimeout, timeoutMs);

    let answer: Answer;
    try {
      let send: () => Promise<Response>;
      try {
        callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

        const headers = new Headers(init.headers);
        headers.set(
          'accept',
          responseType === 'bytes' ? 'application/octet-stream' : 'application/json',
        );
        if (token) {
          headers.set('authorization', `Bearer ${token}`);
        }
        if (json !== undefined && !headers.has('content-type')) {
          headers.set('content-type', 'application/json');
        }

        send = () => fetchImpl(url, { ...fetchInit, headers: new Headers(headers), signal });
      } catch (error) {
        throw failureOf(error, signal);
      }

      for (let retry = 1; ; retry += 1) {
        try {
          answer = await attempt(
            send,
            signal,
            init.method,
            rules?.itemErrors,
            responseType === 'bytes',
          );
          break;
        } catch (error) {
          if (signal.aborted) {
            throw signal.reason;
          }
          if (retry > retries || !isRetried(error)) {
            throw error;
          }
          const delayMs = retryDelayMs(retry, error);
          if (performance.now() + delayMs >= deadline) {
            throw error;
          }
          if (error instanceof NotNoteHttpError) {
            void discardBody(error.cause);
          }

          await wait(delayMs, signal);
          if (performance.now() >= deadline) {
            onTimeout();
          }
          signal.throwIfAborted();
        }
      }
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }

    const { response, body, bytes } = answer;
    if (responseType === 'bytes') {
      return {
        status: response.status,
        value: bytes ?? new Uint8Array(0),
        headers: response.headers,
      };
    }
    if (body === undefined) {
      return { status: response.status, value: undefined };
    }

    try {
      return { status: response.status, value: JSON.parse(body) };
    } catch (error) {
      throw new NotNoteError(
        'invalid_response',
        `Response with status ${response.status} is not valid JSON`,
        { cause: error },
      );
    }
  };

  const send: SendRequest = (path, init) => client.request<unknown>(path, init);

  const client: NotNoteClient = {
    baseUrl,
    async request<T>(path: string, init: SdkRequestInit = {}): Promise<T> {
      const { value } = await exchange(path, init);
      return value as T;
    },
    async health(options?: HealthOptions): Promise<HealthResponse> {
      return client.request<HealthResponse>('/v1/health', options);
    },
    workspaces: createWorkspacesApi(send),
    members: createMembersApi(send, exchange),
    groups: createGroupsApi(send),
    pages: createPagesApi(send),
    favorites: createFavoritesApi(send),
    search: createSearchApi(send),
    databases: createDatabasesApi(send),
    rows: createRowsApi(send, exchange),
    views: createViewsApi(send),
    comments: createCommentsApi(send),
    inbox: createInboxApi(send),
    files: createFilesApi(send, exchange),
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

function appendQuery(url: string, query: SdkQueryParams | undefined): string {
  if (query === undefined) {
    return url;
  }
  const search = new URLSearchParams();
  if (query instanceof URLSearchParams) {
    query.forEach((value, key) => search.append(key, value));
  } else {
    for (const [key, value] of Object.entries(query)) {
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item !== null && item !== undefined) {
            search.append(key, String(item));
          }
        }
      } else if (value !== null && value !== undefined) {
        search.append(key, String(value));
      }
    }
  }
  const queryString = search.toString();
  if (queryString === '') {
    return url;
  }
  const hashIndex = url.indexOf('#');
  const beforeHash = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const hash = hashIndex === -1 ? '' : url.slice(hashIndex);
  const separator =
    beforeHash.endsWith('?') || beforeHash.endsWith('&')
      ? ''
      : beforeHash.includes('?')
        ? '&'
        : '?';
  return `${beforeHash}${separator}${queryString}${hash}`;
}

function isBodyless(response: Response, method = 'GET'): boolean {
  return response.status === 204 || response.status === 205 || method.toUpperCase() === 'HEAD';
}

async function attempt(
  send: () => Promise<Response>,
  signal: AbortSignal,
  method: string | undefined,
  itemErrors = false,
  asBytes = false,
): Promise<Answer> {
  let response: Response;
  let body: string | undefined;
  let bytes: Uint8Array | undefined;
  let failedIndex: number | undefined;
  try {
    response = await send();
    signal.throwIfAborted();

    if (response.ok && !isBodyless(response, method)) {
      if (asBytes) {
        bytes = new Uint8Array(await response.arrayBuffer());
      } else {
        body = await response.text();
      }
      signal.throwIfAborted();
    }
    if (!response.ok && itemErrors) {
      failedIndex = await failedIndexOf(response);
      signal.throwIfAborted();
    }
  } catch (error) {
    throw failureOf(error, signal);
  }

  if (!response.ok) {
    throw new NotNoteHttpError(response, failedIndex);
  }
  return { response, body, bytes };
}

/** Reads a copy, so that the caller can still read the body of the response. */
async function failedIndexOf(response: Response): Promise<number | undefined> {
  let answer: unknown;
  try {
    answer = await response.clone().json();
  } catch {
    return undefined;
  }
  const error = isRecord(answer) ? answer['error'] : undefined;
  const index = isRecord(error) ? error['index'] : undefined;
  return typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 ? index : undefined;
}

function failureOf(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) {
    return signal.reason;
  }
  return new NotNoteError('network_error', 'Request could not be sent or the connection was lost', {
    cause: error,
  });
}

function isRepeatable({ method = 'GET', body, json, [CALL_RULES]: rules }: CallInit): boolean {
  if (rules?.onlyReads) {
    return true;
  }
  const isRead = typeof method === 'string' && /^(get|head)$/i.test(method);
  return isRead && (body === undefined || body === null) && json === undefined;
}

function isRetried(error: unknown): boolean {
  if (error instanceof NotNoteHttpError) {
    return RETRIED_STATUSES.includes(error.status);
  }
  return error instanceof NotNoteError && error.code === 'network_error';
}

function retryDelayMs(retry: number, error: unknown): number {
  const longest = Math.min(FIRST_RETRY_DELAY_MS * 2 ** (retry - 1), MAX_RETRY_DELAY_MS);
  const backoff = longest * (1 - Math.random() * 0.25);
  return error instanceof NotNoteHttpError ? Math.max(backoff, retryAfterMs(error.cause)) : backoff;
}

function retryAfterMs(response: Response): number {
  const value = response.headers.get('retry-after') ?? '';
  if (/^\d+$/.test(value)) {
    return Number(value) * 1_000;
  }
  if (!/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/.test(value)) {
    return 0;
  }
  const date = Date.parse(value.endsWith('GMT') ? value : `${value} GMT`);
  return Number.isNaN(date) ? 0 : date - Date.now();
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    return;
  }
}

function wait(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
