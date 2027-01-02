import { ApiClientError, isValidStubSubject, parseErrorMessage } from './api.js';
import { APPEND_TIMEOUT_MS, withTimeout } from './page-content-sync.js';

export interface PageVersionItem {
  readonly id: string;
  /** Counts up from `1` for each page. The API sends it as text. */
  readonly version: string;
  readonly createdAt: string;
  /** The ID of a user, or `null` when that user is gone. */
  readonly createdBy: string | null;
  readonly byteSize: number;
}

export interface PageVersionList {
  /** The newest first. */
  readonly versions: readonly PageVersionItem[];
  /** Whether there are older versions than these. */
  readonly hasMore: boolean;
}

export interface PageVersionSnapshot extends PageVersionItem {
  /** The state of the page as a Yjs update, in base64. */
  readonly snapshot: string;
}

export interface PageVersionsClientOptions {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface PageVersionsClient {
  list(limit?: number): Promise<PageVersionList>;
  get(versionId: string): Promise<PageVersionSnapshot>;
  /** `created` is `false` when the newest version has the same content already. */
  create(
    snapshotBase64: string,
  ): Promise<{ readonly version: PageVersionItem; readonly created: boolean }>;
}

export type CreatePageVersionsClient = (options: {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
}) => PageVersionsClient;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readItem(value: unknown): PageVersionItem | null {
  if (!isRecord(value)) return null;
  const { id, version, createdAt, createdBy, byteSize } = value;
  if (
    typeof id !== 'string' ||
    id === '' ||
    typeof version !== 'string' ||
    !/^[1-9]\d*$/.test(version) ||
    typeof createdAt !== 'string' ||
    Number.isNaN(Date.parse(createdAt)) ||
    (createdBy !== null && typeof createdBy !== 'string') ||
    typeof byteSize !== 'number' ||
    !Number.isSafeInteger(byteSize) ||
    byteSize < 0
  ) {
    return null;
  }
  return { id, version, createdAt, createdBy, byteSize };
}

function parseItem(value: unknown): PageVersionItem {
  const item = readItem(value);
  if (item === null) throw new Error('Invalid page version response');
  return item;
}

function parseSnapshot(value: unknown): PageVersionSnapshot {
  const item = parseItem(value);
  const snapshot = isRecord(value) ? value['snapshot'] : undefined;
  if (typeof snapshot !== 'string' || snapshot === '') {
    throw new Error('Invalid page version response');
  }
  return { ...item, snapshot };
}

function parseList(value: unknown): PageVersionList {
  const rows = isRecord(value) ? value['versions'] : undefined;
  const hasMore = isRecord(value) ? value['hasMore'] : undefined;
  if (!Array.isArray(rows) || typeof hasMore !== 'boolean') {
    throw new Error('Invalid page versions response');
  }
  const versions = rows.map((row) => {
    const item = readItem(row);
    if (item === null) throw new Error('Invalid page versions response');
    return item;
  });
  return { versions, hasMore };
}

export function createPageVersionsClient(options: PageVersionsClientOptions): PageVersionsClient {
  const { subject } = options;
  if (!isValidStubSubject(subject)) throw new Error('Invalid stub subject');
  const rawBase = options.baseUrl ?? '';
  let baseEnd = rawBase.length;
  while (baseEnd > 0 && rawBase.charCodeAt(baseEnd - 1) === 47) {
    baseEnd -= 1;
  }
  const versionsUrl = `${rawBase.slice(0, baseEnd)}/v1/workspaces/${encodeURIComponent(options.workspaceId)}/pages/${encodeURIComponent(options.pageId)}/versions`;
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  /** The time limit includes reading the answer, because a snapshot can be large. */
  const send = (
    path: string,
    body?: { readonly snapshot: string },
  ): Promise<{ readonly status: number; readonly data: unknown }> =>
    withTimeout(APPEND_TIMEOUT_MS, async (signal) => {
      const headers: Record<string, string> = {
        accept: 'application/json',
        authorization: `Bearer stub:${subject}`,
      };
      if (body !== undefined) headers['content-type'] = 'application/json';
      let res: Response;
      try {
        res = await fetchImpl(`${versionsUrl}${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers,
          signal,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch {
        throw new ApiClientError('Could not reach the API', 0, 'network_error');
      }
      if (!res.ok) {
        const failure = await parseErrorMessage(res);
        throw new ApiClientError(failure.message, res.status, failure.code);
      }
      // What is not JSON is refused by the parsers like every other malformed answer.
      const data: unknown = await res.json().catch(() => undefined);
      return { status: res.status, data };
    });

  return {
    async list(limit) {
      const query = limit === undefined ? '' : `?limit=${encodeURIComponent(limit)}`;
      return parseList((await send(query)).data);
    },
    async get(versionId) {
      return parseSnapshot((await send(`/${encodeURIComponent(versionId)}`)).data);
    },
    async create(snapshotBase64) {
      const { status, data } = await send('', { snapshot: snapshotBase64 });
      return { version: parseItem(data), created: status === 201 };
    },
  };
}
