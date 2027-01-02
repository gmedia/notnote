import type { PageAppearance, PageDto, TrashedPageDto, WorkspaceDto } from './types.js';

export interface WorkspacePageApi {
  listWorkspaces(): Promise<readonly WorkspaceDto[]>;
  createWorkspace(input: { readonly name: string; readonly slug: string }): Promise<WorkspaceDto>;
  listPages(workspaceId: string): Promise<readonly PageDto[]>;
  createPage(
    workspaceId: string,
    input: {
      readonly title: string;
      readonly parentId: string | null;
      readonly icon?: string | null;
      readonly cover?: string | null;
    },
  ): Promise<PageDto>;
  renamePage(pageId: string, title: string): Promise<PageDto>;
  movePage(pageId: string, parentId: string | null): Promise<PageDto>;
  renameWorkspace?(workspaceId: string, name: string): Promise<WorkspaceDto>;
  updatePageAppearance?(pageId: string, appearance: PageAppearance): Promise<PageDto>;
  trashPage?(pageId: string): Promise<void>;
  restorePage?(pageId: string): Promise<PageDto>;
  /** Only for a page in the trash. Everything inside it goes too. */
  deletePagePermanently?(pageId: string): Promise<void>;
  listTrash?(workspaceId: string): Promise<readonly TrashedPageDto[]>;
  listFavorites?(workspaceId: string): Promise<readonly PageDto[]>;
  addFavorite?(workspaceId: string, pageId: string): Promise<void>;
  removeFavorite?(workspaceId: string, pageId: string): Promise<void>;
  /** `pageIds` must be all visible favorites, each once. */
  orderFavorites?(workspaceId: string, pageIds: readonly string[]): Promise<readonly PageDto[]>;
}

export interface HttpApiClientOptions {
  readonly baseUrl?: string;
  readonly subject: string;
  readonly fetchImpl?: typeof fetch;
}

export interface ApiClientIssue {
  readonly position: number;
  readonly message: string;
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string | null;
  /** The position of the item that failed, when the API refused one item of a bulk request. */
  readonly index: number | null;
  /** Formula problems with their position in the expression. */
  readonly issues: readonly ApiClientIssue[];

  constructor(
    message: string,
    status: number,
    code: string | null,
    index: number | null = null,
    issues: readonly ApiClientIssue[] = [],
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.index = index;
    this.issues = issues;
  }
}

const REFUSAL_CODES: ReadonlySet<string | null> = new Set([
  'forbidden',
  'page_not_found',
  'workspace_not_found',
]);

/**
 * The API refused this user. It answers 404 where 403 would reveal a page. Without a code of the
 * API, a 403 or 404 can come from a reverse proxy and says nothing about permissions.
 */
export function isAccessDenied(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    (error.status === 403 || error.status === 404) &&
    REFUSAL_CODES.has(error.code)
  );
}

export function isValidStubSubject(subject: string): boolean {
  return (
    subject.length > 0 && !subject.startsWith('stub:') && /^[^\s\x00-\x1f\x7f]+$/.test(subject)
  );
}

export function formatRequestError(error: unknown): string {
  return error instanceof ApiClientError ? error.message : 'Request failed';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function parseErrorMessage(
  res: Response,
): Promise<{ readonly message: string; readonly code: string | null }> {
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
  // The API sends this one code without a message, as { "error": "forbidden" }.
  const isForbidden = isRecord(parsed) && parsed['error'] === 'forbidden';
  return {
    message: `Request failed with status ${res.status}`,
    code: isForbidden ? 'forbidden' : null,
  };
}

export function createHttpApiClient(options: HttpApiClientOptions): WorkspacePageApi {
  const subject = options.subject;
  if (!isValidStubSubject(subject)) {
    throw new Error('Invalid stub subject');
  }
  const rawBase = options.baseUrl ?? '';
  let baseEnd = rawBase.length;
  while (baseEnd > 0 && rawBase.charCodeAt(baseEnd - 1) === 47) {
    baseEnd -= 1;
  }
  const base = rawBase.slice(0, baseEnd);
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  const requestJson = async <T>(
    path: string,
    method: 'GET' | 'POST' | 'PATCH' | 'PUT',
    body?: unknown,
  ): Promise<T> => {
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer stub:${subject}`,
    };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new ApiClientError('Could not reach the API', 0, 'network_error');
    }
    if (!res.ok) {
      const failure = await parseErrorMessage(res);
      throw new ApiClientError(failure.message, res.status, failure.code);
    }
    const data: unknown = await res.json();
    return data as T;
  };

  const requestVoid = async (path: string, method: 'DELETE' | 'POST' | 'PUT'): Promise<void> => {
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer stub:${subject}`,
    };
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, { method, headers });
    } catch {
      throw new ApiClientError('Could not reach the API', 0, 'network_error');
    }
    if (!res.ok) {
      const failure = await parseErrorMessage(res);
      throw new ApiClientError(failure.message, res.status, failure.code);
    }
  };

  const workspacePath = (workspaceId: string): string =>
    `/v1/workspaces/${encodeURIComponent(workspaceId)}`;
  const pagePath = (pageId: string): string => `/v1/pages/${encodeURIComponent(pageId)}`;
  const favoritePath = (workspaceId: string, pageId: string): string =>
    `${workspacePath(workspaceId)}/favorites/${encodeURIComponent(pageId)}`;

  return {
    listWorkspaces: () => requestJson<readonly WorkspaceDto[]>('/v1/workspaces', 'GET'),
    createWorkspace: (input) =>
      requestJson<WorkspaceDto>('/v1/workspaces', 'POST', { name: input.name, slug: input.slug }),
    listPages: (workspaceId) =>
      requestJson<readonly PageDto[]>(
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/pages`,
        'GET',
      ),
    createPage: (workspaceId, input) =>
      requestJson<PageDto>(`/v1/workspaces/${encodeURIComponent(workspaceId)}/pages`, 'POST', {
        title: input.title,
        parentId: input.parentId,
        ...(input.icon === undefined ? {} : { icon: input.icon }),
        ...(input.cover === undefined ? {} : { cover: input.cover }),
      }),
    renamePage: (pageId, title) =>
      requestJson<PageDto>(`/v1/pages/${encodeURIComponent(pageId)}`, 'PATCH', { title }),
    movePage: (pageId, parentId) =>
      requestJson<PageDto>(`/v1/pages/${encodeURIComponent(pageId)}`, 'PATCH', { parentId }),
    renameWorkspace: (workspaceId, name) =>
      requestJson<WorkspaceDto>(`/v1/workspaces/${encodeURIComponent(workspaceId)}`, 'PATCH', {
        name,
      }),
    updatePageAppearance: (pageId, appearance) =>
      requestJson<PageDto>(pagePath(pageId), 'PATCH', appearance),
    trashPage: (pageId) => requestVoid(`${pagePath(pageId)}/trash`, 'POST'),
    restorePage: (pageId) => requestJson<PageDto>(`${pagePath(pageId)}/restore`, 'POST'),
    deletePagePermanently: (pageId) => requestVoid(`${pagePath(pageId)}?permanent=true`, 'DELETE'),
    listTrash: async (workspaceId) =>
      (
        await requestJson<{ readonly pages: readonly TrashedPageDto[] }>(
          `${workspacePath(workspaceId)}/trash`,
          'GET',
        )
      ).pages,
    listFavorites: async (workspaceId) =>
      (
        await requestJson<{ readonly favorites: readonly PageDto[] }>(
          `${workspacePath(workspaceId)}/favorites`,
          'GET',
        )
      ).favorites,
    addFavorite: (workspaceId, pageId) => requestVoid(favoritePath(workspaceId, pageId), 'PUT'),
    removeFavorite: (workspaceId, pageId) =>
      requestVoid(favoritePath(workspaceId, pageId), 'DELETE'),
    orderFavorites: async (workspaceId, pageIds) =>
      (
        await requestJson<{ readonly favorites: readonly PageDto[] }>(
          `${workspacePath(workspaceId)}/favorites-order`,
          'PUT',
          { pageIds },
        )
      ).favorites,
  };
}
