import type { PageDto, WorkspaceDto } from './types.js';

export interface WorkspacePageApi {
  listWorkspaces(): Promise<readonly WorkspaceDto[]>;
  createWorkspace(input: { readonly name: string; readonly slug: string }): Promise<WorkspaceDto>;
  listPages(workspaceId: string): Promise<readonly PageDto[]>;
  createPage(
    workspaceId: string,
    input: { readonly title: string; readonly parentId: string | null },
  ): Promise<PageDto>;
  renamePage(pageId: string, title: string): Promise<PageDto>;
  movePage(pageId: string, parentId: string | null): Promise<PageDto>;
  deletePage?(pageId: string): Promise<void>;
  renameWorkspace?(workspaceId: string, name: string): Promise<WorkspaceDto>;
}

export interface HttpApiClientOptions {
  readonly baseUrl?: string;
  readonly subject: string;
  readonly fetchImpl?: typeof fetch;
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string | null;
  /** The position of the item that failed, when the API refused one item of a bulk request. */
  readonly index: number | null;

  constructor(message: string, status: number, code: string | null, index: number | null = null) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.index = index;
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
    method: 'GET' | 'POST' | 'PATCH',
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

  const requestVoid = async (path: string, method: 'DELETE'): Promise<void> => {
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
      }),
    renamePage: (pageId, title) =>
      requestJson<PageDto>(`/v1/pages/${encodeURIComponent(pageId)}`, 'PATCH', { title }),
    movePage: (pageId, parentId) =>
      requestJson<PageDto>(`/v1/pages/${encodeURIComponent(pageId)}`, 'PATCH', { parentId }),
    deletePage: (pageId) => requestVoid(`/v1/pages/${encodeURIComponent(pageId)}`, 'DELETE'),
    renameWorkspace: (workspaceId, name) =>
      requestJson<WorkspaceDto>(`/v1/workspaces/${encodeURIComponent(workspaceId)}`, 'PATCH', {
        name,
      }),
  };
}
