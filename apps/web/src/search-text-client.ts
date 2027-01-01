import { documentToText } from '@notnote/editor';
import { ApiClientError, isValidStubSubject, parseErrorMessage } from './api.js';
import { withTimeout } from './page-content-sync.js';

/** The most text the API stores for the search of a page, as `length` counts it. */
export const MAX_SEARCH_TEXT_LENGTH = 100_000;
/** A request without an answer would hold back every later text of the page, and an import. */
export const SEARCH_TEXT_TIMEOUT_MS = 15_000;

/** `refused`: the user cannot edit the page or it is gone. There is nothing to tell the user. */
export type SearchTextResult = 'stored' | 'refused';

export interface SearchTextClient {
  send(pageId: string, text: string, signal?: AbortSignal): Promise<SearchTextResult>;
}

export interface SearchTextClientOptions {
  readonly workspaceId: string;
  readonly subject: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

/**
 * The text by which the search finds a page. `documentToText` removes NUL and other control
 * characters, replaces lone surrogates, and cuts a long text only between whole characters, which
 * is what the API asks for.
 */
export function searchTextOf(document: unknown): string {
  return documentToText(document, { limit: MAX_SEARCH_TEXT_LENGTH }).text;
}

export function createSearchTextClient(options: SearchTextClientOptions): SearchTextClient {
  const { subject, workspaceId, timeoutMs = SEARCH_TEXT_TIMEOUT_MS } = options;
  if (!isValidStubSubject(subject)) throw new Error('Invalid stub subject');
  const base = (options.baseUrl ?? '').replace(/\/+$/, '');
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const pagesPath = `${base}/v1/workspaces/${encodeURIComponent(workspaceId)}/pages`;
  return {
    send: (pageId, text, signal) =>
      withTimeout(timeoutMs, async (expired) => {
        const res = await fetchImpl(`${pagesPath}/${encodeURIComponent(pageId)}/search-text`, {
          method: 'PUT',
          headers: {
            accept: 'application/json',
            authorization: `Bearer stub:${subject}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ text }),
          signal: signal === undefined ? expired : AbortSignal.any([signal, expired]),
        });
        if (res.ok) return 'stored';
        if (res.status === 403 || res.status === 404) return 'refused';
        const { message, code } = await parseErrorMessage(res);
        throw new ApiClientError(message, res.status, code);
      }),
  };
}
