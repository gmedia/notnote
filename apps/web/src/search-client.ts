import { ApiClientError, isValidStubSubject } from './api.js';
import type { SearchPageDto } from './types.js';

export interface HttpSearchClientOptions {
  readonly baseUrl?: string;
  readonly subject: string;
  readonly fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPageKind(value: unknown): value is 'page' | 'database_row' {
  return value === 'page' || value === 'database_row';
}

function parsePageDto(value: unknown): SearchPageDto | null {
  if (!isRecord(value)) return null;
  const id = value['id'];
  const title = value['title'];
  const parentId = value['parentId'];
  const kind = value['kind'];
  if (typeof id !== 'string' || typeof title !== 'string') return null;
  if (parentId !== null && typeof parentId !== 'string') return null;
  if (!isPageKind(kind)) return null;
  const icon = value['icon'];
  const snippet = value['snippet'];
  return {
    id,
    title,
    parentId,
    kind,
    ...(typeof icon === 'string' ? { icon } : {}),
    ...(typeof snippet === 'string' ? { snippet } : {}),
  };
}

function parseSearchResponse(value: unknown): readonly SearchPageDto[] | null {
  if (!isRecord(value)) return null;
  const pages = value['pages'];
  if (!Array.isArray(pages)) return null;
  const parsed: SearchPageDto[] = [];
  for (const item of pages) {
    const dto = parsePageDto(item);
    if (dto === null) return null;
    parsed.push(dto);
  }
  return parsed;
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

export function createHttpSearchClient(options: HttpSearchClientOptions): {
  searchPages(workspaceId: string, query: string): Promise<readonly SearchPageDto[]>;
} {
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

  return {
    async searchPages(workspaceId: string, query: string): Promise<readonly SearchPageDto[]> {
      const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/search?q=${encodeURIComponent(query)}`;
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
      const data: unknown = await res.json().catch(() => null);
      const pages = parseSearchResponse(data);
      if (pages === null) {
        throw new Error('Invalid search response');
      }
      return pages;
    },
  };
}
