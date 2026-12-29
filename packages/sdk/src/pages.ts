import {
  checkedId,
  isEmpty,
  isListOf,
  isRecord,
  read,
  write,
  type SdkReadOptions,
  type SdkWriteOptions,
  type SendRequest,
} from './api-call.js';

export const PAGE_KINDS = ['page', 'database_row'] as const;
export type PageKind = (typeof PAGE_KINDS)[number];

export interface Page {
  readonly id: string;
  readonly title: string;
  readonly parentId: string | null;
  readonly kind: PageKind;
}

export interface CreatePageInput {
  readonly title: string;
  /** Without a parent, or with `null`, the page is created at the root of the workspace. */
  readonly parentId?: string | null | undefined;
}

export interface PageBreadcrumbs {
  /** From the root to the direct parent. The page itself is not included. */
  readonly ancestors: readonly Page[];
}

export interface PagesApi {
  readonly list: (workspaceId: string, options?: SdkReadOptions) => Promise<readonly Page[]>;
  readonly create: (
    workspaceId: string,
    input: CreatePageInput,
    options?: SdkWriteOptions,
  ) => Promise<Page>;
  readonly rename: (pageId: string, title: string, options?: SdkWriteOptions) => Promise<Page>;
  /** `null` moves the page to the root of its workspace. */
  readonly move: (
    pageId: string,
    parentId: string | null,
    options?: SdkWriteOptions,
  ) => Promise<Page>;
  readonly delete: (pageId: string, options?: SdkWriteOptions) => Promise<void>;
  readonly breadcrumbs: (
    workspaceId: string,
    pageId: string,
    options?: SdkReadOptions,
  ) => Promise<PageBreadcrumbs>;
}

export function createPagesApi(send: SendRequest): PagesApi {
  return {
    async list(workspaceId, options) {
      return read(
        send,
        {
          name: 'pages.list',
          path: `/v1/workspaces/${checkedId('workspaceId', workspaceId)}/pages`,
          accepts: isPageList,
        },
        options,
      );
    },
    async create(workspaceId, { title, parentId }, options) {
      return write(
        send,
        {
          name: 'pages.create',
          method: 'POST',
          path: `/v1/workspaces/${checkedId('workspaceId', workspaceId)}/pages`,
          json: {
            title,
            ...(parentId === undefined ? {} : { parentId: checkedParentId(parentId) }),
          },
          accepts: isPage,
        },
        options,
      );
    },
    async rename(pageId, title, options) {
      return write(
        send,
        {
          name: 'pages.rename',
          method: 'PATCH',
          path: `/v1/pages/${checkedId('pageId', pageId)}`,
          json: { title },
          accepts: isPage,
        },
        options,
      );
    },
    async move(pageId, parentId, options) {
      return write(
        send,
        {
          name: 'pages.move',
          method: 'PATCH',
          path: `/v1/pages/${checkedId('pageId', pageId)}`,
          json: { parentId: checkedParentId(parentId) },
          accepts: isPage,
        },
        options,
      );
    },
    async delete(pageId, options) {
      return write(
        send,
        {
          name: 'pages.delete',
          method: 'DELETE',
          path: `/v1/pages/${checkedId('pageId', pageId)}`,
          accepts: isEmpty,
        },
        options,
      );
    },
    async breadcrumbs(workspaceId, pageId, options) {
      const workspace = checkedId('workspaceId', workspaceId);
      const page = checkedId('pageId', pageId);
      return read(
        send,
        {
          name: 'pages.breadcrumbs',
          path: `/v1/workspaces/${workspace}/pages/${page}/breadcrumbs`,
          accepts: isPageBreadcrumbs,
        },
        options,
      );
    },
  };
}

function checkedParentId(parentId: string | null): string | null {
  return parentId === null ? null : checkedId('parentId', parentId);
}

function isPage(value: unknown): value is Page {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['title'] === 'string' &&
    (value['parentId'] === null || typeof value['parentId'] === 'string') &&
    PAGE_KINDS.some((kind) => kind === value['kind'])
  );
}

export function isPageList(value: unknown): value is readonly Page[] {
  return isListOf(value, isPage);
}

function isPageBreadcrumbs(value: unknown): value is PageBreadcrumbs {
  return isRecord(value) && isPageList(value['ancestors']);
}
