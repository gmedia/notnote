import { ApiClientError, isValidStubSubject } from './api.js';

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
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function parseErrorMessage(res: Response): Promise<{ message: string; code: string | null }> {
  const text = await res.text().catch(() => '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    parsed = undefined;
  }
  if (isRecord(parsed) && isRecord(parsed['error'])) {
    const errorBody = parsed['error'];
    const message = errorBody['message'];
    const code = errorBody['code'];
    return {
      message:
        typeof message === 'string' && message.length > 0
          ? message
          : `Request failed with status ${res.status}`,
      code: typeof code === 'string' ? code : null,
    };
  }
  return { message: `Request failed with status ${res.status}`, code: null };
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

  return {
    async setPageGrant(
      pageId: string,
      userId: string,
      level: string,
    ): Promise<{ pageId: string; userId: string; level: GrantLevel }> {
      if (!isGrantLevel(level)) throw new Error('Invalid grant level');
      const url = `${base}/v1/workspaces/${encodeURIComponent(workspaceId)}/pages/${encodeURIComponent(pageId)}/grants/${encodeURIComponent(userId)}`;
      const headers: Record<string, string> = {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer stub:${subject}`,
      };
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ level }),
        });
      } catch {
        throw new ApiClientError('Could not reach the API', 0, 'network_error');
      }
      if (!res.ok) {
        const failure = await parseErrorMessage(res);
        throw new ApiClientError(failure.message, res.status, failure.code);
      }
      const data: unknown = await res.json();
      if (!isRecord(data)) throw new Error('Invalid grant response');
      return {
        pageId: String(data.pageId),
        userId: String(data.userId),
        level: isGrantLevel(data.level) ? data.level : level,
      };
    },
    async listPageGrants(pageId: string): Promise<readonly PageGrantItem[]> {
      const url = `${base}/v1/workspaces/${encodeURIComponent(workspaceId)}/pages/${encodeURIComponent(pageId)}/grants`;
      const headers: Record<string, string> = {
        accept: 'application/json',
        authorization: `Bearer stub:${subject}`,
      };
      let res: Response;
      try {
        res = await fetchImpl(url, { method: 'GET', headers });
      } catch {
        throw new ApiClientError('Could not reach the API', 0, 'network_error');
      }
      if (!res.ok) {
        const failure = await parseErrorMessage(res);
        throw new ApiClientError(failure.message, res.status, failure.code);
      }
      const data: unknown = await res.json();
      return parsePageGrantItems(data);
    },
    async deletePageGrant(pageId: string, targetUserId: string): Promise<void> {
      const url = `${base}/v1/workspaces/${encodeURIComponent(workspaceId)}/pages/${encodeURIComponent(pageId)}/grants/${encodeURIComponent(targetUserId)}`;
      const headers: Record<string, string> = {
        accept: 'application/json',
        authorization: `Bearer stub:${subject}`,
      };
      let res: Response;
      try {
        res = await fetchImpl(url, { method: 'DELETE', headers });
      } catch {
        throw new ApiClientError('Could not reach the API', 0, 'network_error');
      }
      if (!res.ok) {
        const failure = await parseErrorMessage(res);
        throw new ApiClientError(failure.message, res.status, failure.code);
      }
    },
  };
}
