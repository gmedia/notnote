import { checkedId, isRecord, read, type SdkReadOptions, type SendRequest } from './api-call.js';
import { isPageList, type Page } from './pages.js';

export interface SearchResult {
  /** At most 50 pages whose title contains the query. */
  readonly pages: readonly Page[];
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

function isSearchResult(value: unknown): value is SearchResult {
  return isRecord(value) && isPageList(value['pages']);
}
