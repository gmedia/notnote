import { ApiClientError, isValidStubSubject, parseErrorMessage } from '../api.js';
import type { AddColumnType } from '../add-column-model.js';
import { createSearchTextClient } from '../search-text-client.js';
import type { SearchTextResult } from '../search-text-client.js';

export interface CreatedImportPage {
  readonly id: string;
}

export interface CreatedImportDatabase {
  readonly id: string;
  readonly dataSourceId: string;
}

export interface CreatedImportRow {
  readonly id: string;
  readonly pageId: string;
}

export interface NotionExportTarget {
  readonly createPage: (input: {
    readonly title: string;
    readonly parentId: string | null;
  }) => Promise<CreatedImportPage>;
  readonly createDatabase: (input: {
    readonly title: string;
    readonly properties: ReadonlyArray<{ readonly name: string; readonly type: AddColumnType }>;
    /** The page that contains the database. Missing at the top level. */
    readonly parentId?: string;
  }) => Promise<CreatedImportDatabase>;
  readonly addRow: (
    dataSourceId: string,
    values: Readonly<Record<string, unknown>>,
  ) => Promise<CreatedImportRow>;
  readonly appendPageUpdate: (pageId: string, encodedUpdate: string) => Promise<void>;
  readonly setSearchText: (pageId: string, text: string) => Promise<SearchTextResult>;
}

export interface HttpNotionExportTargetOptions {
  readonly workspaceId: string;
  readonly subject: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  /** `null` keeps page creation running after cancellation so a committed page is reported. */
  readonly createSignal?: AbortSignal | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * HTTP target for a Notion Markdown and CSV import.
 *
 * Routes and bodies match `apps/web`: pages at `/v1/workspaces/:id/pages`, databases at
 * `/databases`, rows at `/data-sources/:dataSourceId/rows` with `{ values }`, and page bodies at
 * `/pages/:pageId/updates` with `{ update }` (base64). Their text for the search goes to
 * `/pages/:pageId/search-text`.
 */
export function createHttpNotionExportTarget(
  options: HttpNotionExportTargetOptions,
): NotionExportTarget {
  const { subject, workspaceId, signal } = options;
  if (!isValidStubSubject(subject)) throw new Error('Invalid stub subject');
  const rawBase = options.baseUrl ?? '';
  const base = rawBase.replace(/\/+$/, '');
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const createSignal: AbortSignal | null =
    options.createSignal === undefined ? (signal ?? null) : options.createSignal;

  const searchText = createSearchTextClient({ workspaceId, subject, baseUrl: base, fetchImpl });
  const wsPath = `/v1/workspaces/${encodeURIComponent(workspaceId)}`;

  const post = async (
    path: string,
    body: unknown,
    requestSignal: AbortSignal | null = signal ?? null,
  ): Promise<unknown> => {
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer stub:${subject}`,
        },
        body: JSON.stringify(body),
        ...(requestSignal !== null ? { signal: requestSignal } : {}),
      });
    } catch (error) {
      if (requestSignal?.aborted === true) throw error;
      throw new ApiClientError('Could not reach the API', 0, 'network_error');
    }
    if (!res.ok) {
      const failure = await parseErrorMessage(res);
      throw new ApiClientError(failure.message, res.status, failure.code);
    }
    const text = await res.text();
    if (text === '') return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new ApiClientError('The API returned invalid JSON', res.status, 'invalid_response');
    }
  };

  return {
    createPage: async (input) => {
      const data = await post(
        `${wsPath}/pages`,
        {
          title: input.title,
          parentId: input.parentId,
        },
        createSignal,
      );
      const id = isRecord(data) ? nonEmptyString(data['id']) : null;
      if (id === null) {
        throw new ApiClientError('The API did not return a page ID', 201, 'invalid_response');
      }
      return { id };
    },
    createDatabase: async (input) => {
      const data = await post(`${wsPath}/databases`, {
        title: input.title,
        properties: input.properties.map(({ name, type }) => ({ name, type })),
        ...(input.parentId === undefined ? {} : { parentId: input.parentId }),
      });
      const id = isRecord(data) ? nonEmptyString(data['id']) : null;
      const dataSourceId = isRecord(data) ? nonEmptyString(data['dataSourceId']) : null;
      if (id === null || dataSourceId === null) {
        throw new ApiClientError('The API did not return a database ID', 201, 'invalid_response');
      }
      return { id, dataSourceId };
    },
    addRow: async (dataSourceId, values) => {
      const data = await post(`${wsPath}/data-sources/${encodeURIComponent(dataSourceId)}/rows`, {
        values,
      });
      const id = isRecord(data) ? nonEmptyString(data['id']) : null;
      const pageId = isRecord(data) ? nonEmptyString(data['pageId']) : null;
      if (id === null || pageId === null) {
        throw new ApiClientError('The API did not return a row page ID', 201, 'invalid_response');
      }
      return { id, pageId };
    },
    appendPageUpdate: async (pageId, encodedUpdate) => {
      await post(`${wsPath}/pages/${encodeURIComponent(pageId)}/updates`, {
        update: encodedUpdate,
      });
    },
    setSearchText: (pageId, text) => searchText.send(pageId, text, signal),
  };
}
