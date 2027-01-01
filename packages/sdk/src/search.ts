import { checkedId, isRecord, read, type SdkReadOptions, type SendRequest } from './api-call.js';
import { isPage, type Page } from './pages.js';

export interface SearchPage extends Page {
  /**
   * Present only when the title did not match and the page text did. At most 160 characters, with
   * `…` where the stored text was cut.
   */
  readonly snippet?: string;
}

export interface SearchResult {
  /** At most 50 pages whose title or stored page text contains the query. */
  readonly pages: readonly SearchPage[];
}

export type SearchApi = (
  workspaceId: string,
  query: string,
  options?: SdkReadOptions,
) => Promise<SearchResult>;

export function createSearchApi(send: SendRequest): SearchApi {
  return async (workspaceId, query, options) =>
    read(
      send,
      {
        name: 'search',
        path: `/v1/workspaces/${checkedId('workspaceId', workspaceId)}/search`,
        query: { q: query },
        accepts: isSearchResult,
      },
      options,
    );
}

function isSearchPage(value: unknown): value is SearchPage {
  if (!isRecord(value)) return false;
  const snippet = value['snippet'];
  return isPage(value) && (snippet === undefined || typeof snippet === 'string');
}

function isSearchResult(value: unknown): value is SearchResult {
  return isRecord(value) && Array.isArray(value['pages']) && value['pages'].every(isSearchPage);
}
