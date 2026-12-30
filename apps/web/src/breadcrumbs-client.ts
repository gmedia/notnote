import { ApiClientError, isValidStubSubject } from './api.js';
import type { PageKind } from './types.js';

export interface BreadcrumbItem {
  readonly id: string;
  readonly title: string;
  readonly parentId: string | null;
  readonly kind: PageKind;
  /** Taken from the page list, which has it; the breadcrumbs answer is not read for it. */
  readonly icon?: string | null;
}

export interface BreadcrumbsClientOptions {
  readonly workspaceId: string;
  readonly subject: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface BreadcrumbsClient {
  listBreadcrumbs(pageId: string): Promise<readonly BreadcrumbItem[]>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPageKind(value: unknown): value is PageKind {
  return value === 'page' || value === 'database_row';
}

function parseBreadcrumbItem(value: unknown): BreadcrumbItem | null {
  if (!isRecord(value)) return null;
  const id = value['id'];
  const title = value['title'];
  const parentId = value['parentId'];
  const kind = value['kind'];
  if (typeof id !== 'string' || typeof title !== 'string') return null;
  if (parentId !== null && typeof parentId !== 'string') return null;
  if (!isPageKind(kind)) return null;
  return { id, title, parentId, kind };
}

function parseBreadcrumbsResponse(value: unknown): readonly BreadcrumbItem[] | null {
  if (!isRecord(value)) return null;
  const ancestors = value['ancestors'];
  if (!Array.isArray(ancestors)) return null;
  const parsed: BreadcrumbItem[] = [];
  for (const item of ancestors) {
    const breadcrumb = parseBreadcrumbItem(item);
    if (breadcrumb === null) return null;
    parsed.push(breadcrumb);
  }
  return parsed;
}

async function parseErrorMessage(res: Response): Promise<{ message: string; code: string | null }> {
  let text: string;
  try {
    text = await res.text();
  } catch {
    return {
      message: `Request failed with status ${res.status} and the error details could not be read`,
      code: null,
    };
  }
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

export function createBreadcrumbsClient(options: BreadcrumbsClientOptions): BreadcrumbsClient {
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
  const workspaceId = options.workspaceId;

  return {
    async listBreadcrumbs(pageId: string): Promise<readonly BreadcrumbItem[]> {
      const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/pages/${encodeURIComponent(pageId)}/breadcrumbs`;
      let res: Response;
      try {
        res = await fetchImpl(`${base}${path}`, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            authorization: `Bearer stub:${subject}`,
          },
        });
      } catch {
        throw new ApiClientError('Could not reach the API', 0, 'network_error');
      }
      if (!res.ok) {
        const failure = await parseErrorMessage(res);
        throw new ApiClientError(failure.message, res.status, failure.code);
      }
      let text: string;
      try {
        text = await res.text();
      } catch {
        throw new ApiClientError('Lost the connection to the API', 0, 'network_error');
      }
      let data: unknown;
      try {
        data = JSON.parse(text) as unknown;
      } catch {
        throw new Error('Invalid breadcrumbs response');
      }
      const ancestors = parseBreadcrumbsResponse(data);
      if (ancestors === null) {
        throw new Error('Invalid breadcrumbs response');
      }
      return ancestors;
    },
  };
}
