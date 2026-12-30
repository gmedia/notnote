import { NotNoteError } from '@notnote/shared';
import {
  checkedId,
  isEmpty,
  isRecord,
  read,
  write,
  type SdkReadOptions,
  type SdkWriteOptions,
  type SendRequest,
} from './api-call.js';
import { isPageList, type Page } from './pages.js';

export interface FavoriteList {
  /** In the order of the caller, without pages that are hidden from the caller or in the trash. */
  readonly favorites: readonly Page[];
}

/** The favorites of the caller. Each member has their own in each workspace. */
export interface FavoritesApi {
  readonly list: (workspaceId: string, options?: SdkReadOptions) => Promise<FavoriteList>;
  /** Adds the page at the end. A page that is a favorite already keeps its place. */
  readonly add: (workspaceId: string, pageId: string, options?: SdkWriteOptions) => Promise<void>;
  /** Also succeeds when the page is not a favorite. */
  readonly remove: (
    workspaceId: string,
    pageId: string,
    options?: SdkWriteOptions,
  ) => Promise<void>;
  /** Takes the IDs of all favorites that `list` returns, each once, in their new order. */
  readonly reorder: (
    workspaceId: string,
    pageIds: readonly string[],
    options?: SdkWriteOptions,
  ) => Promise<FavoriteList>;
}

export function createFavoritesApi(send: SendRequest): FavoritesApi {
  return {
    async list(workspaceId, options) {
      return read(
        send,
        { name: 'favorites.list', path: favoritesPath(workspaceId), accepts: isFavoriteList },
        options,
      );
    },
    async add(workspaceId, pageId, options) {
      return write(
        send,
        {
          name: 'favorites.add',
          method: 'PUT',
          path: favoritePath(workspaceId, pageId),
          accepts: isEmpty,
        },
        options,
      );
    },
    async remove(workspaceId, pageId, options) {
      return write(
        send,
        {
          name: 'favorites.remove',
          method: 'DELETE',
          path: favoritePath(workspaceId, pageId),
          accepts: isEmpty,
        },
        options,
      );
    },
    async reorder(workspaceId, pageIds, options) {
      if (!Array.isArray(pageIds)) {
        throw new NotNoteError('invalid_input', 'pageIds must be a list');
      }
      return write(
        send,
        {
          name: 'favorites.reorder',
          method: 'PUT',
          path: `${favoritesPath(workspaceId)}-order`,
          json: {
            pageIds: pageIds.map((id, index) => checkedId(`pageId with index ${index}`, id)),
          },
          accepts: isFavoriteList,
        },
        options,
      );
    },
  };
}

function favoritesPath(workspaceId: string): string {
  return `/v1/workspaces/${checkedId('workspaceId', workspaceId)}/favorites`;
}

function favoritePath(workspaceId: string, pageId: string): string {
  return `${favoritesPath(workspaceId)}/${checkedId('pageId', pageId)}`;
}

function isFavoriteList(value: unknown): value is FavoriteList {
  return isRecord(value) && isPageList(value['favorites']);
}
