import { ApiClientError, isValidStubSubject, parseErrorMessage } from './api.js';

export const GRANT_LEVELS = ['none', 'read', 'comment', 'edit', 'manage'] as const;
export type GrantLevel = (typeof GRANT_LEVELS)[number];
export type AccessLevel = GrantLevel;

export function isGrantLevel(value: unknown): value is GrantLevel {
  return typeof value === 'string' && GRANT_LEVELS.some((level) => level === value);
}

export interface PageGrantItem {
  readonly pageId: string;
  readonly userId: string;
  readonly level: AccessLevel;
}

export function parsePageGrantItems(value: unknown): PageGrantItem[] {
  if (!isRecord(value) || !Array.isArray(value['grants'])) {
    throw new Error('Invalid page grants response');
  }
  const items: PageGrantItem[] = [];
  for (const entry of value['grants']) {
    if (!isRecord(entry)) throw new Error('Invalid page grant item');
    const pageId: unknown = entry['pageId'];
    const userId: unknown = entry['userId'];
    const level: unknown = entry['level'];
    if (typeof pageId !== 'string' || typeof userId !== 'string' || !isGrantLevel(level)) {
      throw new Error('Invalid page grant item');
    }
    items.push({ pageId, userId, level });
  }
  return items;
}

export interface PageGroupGrantItem {
  readonly pageId: string;
  readonly groupId: string;
  readonly level: AccessLevel;
}

export interface PageGrantList {
  readonly grants: PageGrantItem[];
  readonly groupGrants: PageGroupGrantItem[];
}

function parsePageGroupGrantItem(value: unknown, message: string): PageGroupGrantItem {
  if (!isRecord(value)) throw new Error(message);
  const pageId: unknown = value['pageId'];
  const groupId: unknown = value['groupId'];
  const level: unknown = value['level'];
  if (typeof pageId !== 'string' || typeof groupId !== 'string' || !isGrantLevel(level)) {
    throw new Error(message);
  }
  return { pageId, groupId, level };
}

/** An API from before groups sends no `groupGrants`. */
export function parsePageGrantList(value: unknown): PageGrantList {
  const message = 'Invalid page grants response';
  const grants = parsePageGrantItems(value);
  const groupGrants: unknown = isRecord(value) ? (value['groupGrants'] ?? []) : [];
  if (!Array.isArray(groupGrants)) throw new Error(message);
  return {
    grants,
    groupGrants: groupGrants.map((entry) => parsePageGroupGrantItem(entry, message)),
  };
}

export function grantsVisibleForScope(
  state: { key: string; items: readonly PageGrantItem[] } | null,
  currentScopeKey: string,
): readonly PageGrantItem[] {
  if (state === null || state.key !== currentScopeKey) return [];
  return state.items;
}

interface GrantClientOptions {
  readonly workspaceId: string;
  readonly subject: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

interface GrantClient {
  setPageGrant(
    pageId: string,
    userId: string,
    level: string,
  ): Promise<{ pageId: string; userId: string; level: GrantLevel }>;
  listPageGrants(pageId: string): Promise<readonly PageGrantItem[]>;
  deletePageGrant(pageId: string, targetUserId: string): Promise<void>;
  /** The grants of users and of groups, from one request. */
  listPageGrantData(pageId: string): Promise<PageGrantList>;
  setPageGroupGrant(pageId: string, groupId: string, level: string): Promise<PageGroupGrantItem>;
  deletePageGroupGrant(pageId: string, groupId: string): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createGrantClient(options: GrantClientOptions): GrantClient {
  const subject = options.subject;
  if (!isValidStubSubject(subject)) throw new Error('Invalid stub subject');
  const workspaceId = options.workspaceId;
  const rawBase = options.baseUrl ?? '';
  let baseEnd = rawBase.length;
  while (baseEnd > 0 && rawBase.charCodeAt(baseEnd - 1) === 47) {
    baseEnd -= 1;
  }
  const base = rawBase.slice(0, baseEnd);
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  const send = async (
    path: string,
    method: 'GET' | 'PUT' | 'DELETE',
    body?: { readonly level: GrantLevel },
  ): Promise<Response> => {
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer stub:${subject}`,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await fetchImpl(`${base}/v1/workspaces/${encodeURIComponent(workspaceId)}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new ApiClientError('Could not reach the API', 0, 'network_error');
    }
    if (!res.ok) {
      const failure = await parseErrorMessage(res);
      throw new ApiClientError(failure.message, res.status, failure.code);
    }
    return res;
  };

  const grantsPath = (pageId: string): string => `/pages/${encodeURIComponent(pageId)}/grants`;
  const groupGrantPath = (pageId: string, groupId: string): string =>
    `${grantsPath(pageId)}/group/${encodeURIComponent(groupId)}`;

  return {
    async setPageGrant(pageId, userId, level) {
      if (!isGrantLevel(level)) throw new Error('Invalid grant level');
      const path = `${grantsPath(pageId)}/${encodeURIComponent(userId)}`;
      const data: unknown = await (await send(path, 'PUT', { level })).json();
      if (!isRecord(data)) throw new Error('Invalid grant response');
      return {
        pageId: String(data.pageId),
        userId: String(data.userId),
        level: isGrantLevel(data.level) ? data.level : level,
      };
    },
    async listPageGrants(pageId) {
      const data: unknown = await (await send(grantsPath(pageId), 'GET')).json();
      return parsePageGrantItems(data);
    },
    async deletePageGrant(pageId, targetUserId) {
      await send(`${grantsPath(pageId)}/${encodeURIComponent(targetUserId)}`, 'DELETE');
    },
    async listPageGrantData(pageId) {
      const data: unknown = await (await send(grantsPath(pageId), 'GET')).json();
      return parsePageGrantList(data);
    },
    async setPageGroupGrant(pageId, groupId, level) {
      if (!isGrantLevel(level)) throw new Error('Invalid grant level');
      const res = await send(groupGrantPath(pageId, groupId), 'PUT', { level });
      const data: unknown = await res.json();
      return parsePageGroupGrantItem(data, 'Invalid group grant response');
    },
    async deletePageGroupGrant(pageId, groupId) {
      await send(groupGrantPath(pageId, groupId), 'DELETE');
    },
  };
}
