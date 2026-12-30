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
  /** One emoji, or `null`. An older API does not send it. */
  readonly icon?: string | null;
  /**
   * An http or https URL, or `null`. An older API does not send it. Any editor can choose the host, so
   * load it only with `<img referrerpolicy="no-referrer">`, never through CSS or as HTML text.
   */
  readonly cover?: string | null;
}

export interface CreatePageInput {
  readonly title: string;
  /** Without a parent, or with `null`, the page is created at the root of the workspace. */
  readonly parentId?: string | null | undefined;
  /** One emoji. */
  readonly icon?: string | null | undefined;
  /** An absolute http or https URL. */
  readonly cover?: string | null | undefined;
}

/** Only the given fields change. The API refuses an update without any field. */
export interface PageChanges {
  readonly title?: string | undefined;
  /** `null` moves the page to the root of its workspace. */
  readonly parentId?: string | null | undefined;
  /** One emoji. `null` removes the icon. */
  readonly icon?: string | null | undefined;
  /** An absolute http or https URL. `null` removes the cover. */
  readonly cover?: string | null | undefined;
}

export interface TrashedPage {
  readonly id: string;
  readonly title: string;
  readonly icon: string | null;
  /** ISO timestamp of the time the page was moved to the trash. */
  readonly trashedAt: string;
  /** `null` when the user no longer exists. `displayName` is `null` for a former member. */
  readonly trashedBy: { readonly userId: string; readonly displayName: string | null } | null;
  /** `null` for a page of the root, and when the parent is in the trash or hidden from the caller. */
  readonly parentId: string | null;
  /**
   * `true` when a restore now would move the page to the root, because its parent is in the trash too.
   * The page would then have the access of a root page, so warn the user first.
   */
  readonly restoresToRoot: boolean;
}

export interface TrashedPageList {
  /** The pages that were moved to the trash themselves, newest first. */
  readonly pages: readonly TrashedPage[];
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
  /** Changes any of title, parent, icon and cover in one request. */
  readonly update: (
    pageId: string,
    changes: PageChanges,
    options?: SdkWriteOptions,
  ) => Promise<Page>;
  /**
   * Deletes a page at once and for good, without the trash. It works only for a page without child
   * pages that is not in the trash. Use `trash` for a deletion that `restore` can undo, and
   * `deletePermanently` for a page that is in the trash already.
   */
  readonly delete: (pageId: string, options?: SdkWriteOptions) => Promise<void>;
  /** Moves a page with everything below it to the trash. `restore` brings it back. */
  readonly trash: (pageId: string, options?: SdkWriteOptions) => Promise<void>;
  /**
   * Brings back a page with everything that `trash` hid with it. The page goes to the root when its
   * parent is in the trash too, see `restoresToRoot` of `TrashedPage`.
   */
  readonly restore: (pageId: string, options?: SdkWriteOptions) => Promise<Page>;
  /**
   * Deletes a page that is in the trash for good, with everything below it. It cannot be undone. The
   * API refuses it for a page outside the trash.
   */
  readonly deletePermanently: (pageId: string, options?: SdkWriteOptions) => Promise<void>;
  /** Lists only the pages in the trash that the caller can manage. */
  readonly listTrash: (workspaceId: string, options?: SdkReadOptions) => Promise<TrashedPageList>;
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
    async create(workspaceId, input, options) {
      return write(
        send,
        {
          name: 'pages.create',
          method: 'POST',
          path: `/v1/workspaces/${checkedId('workspaceId', workspaceId)}/pages`,
          json: pageBody(input),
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
    async update(pageId, changes, options) {
      return write(
        send,
        {
          name: 'pages.update',
          method: 'PATCH',
          path: `/v1/pages/${checkedId('pageId', pageId)}`,
          json: pageBody(changes),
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
    async trash(pageId, options) {
      return write(
        send,
        {
          name: 'pages.trash',
          method: 'POST',
          path: `/v1/pages/${checkedId('pageId', pageId)}/trash`,
          accepts: isEmpty,
        },
        options,
      );
    },
    async restore(pageId, options) {
      return write(
        send,
        {
          name: 'pages.restore',
          method: 'POST',
          path: `/v1/pages/${checkedId('pageId', pageId)}/restore`,
          accepts: isPage,
        },
        options,
      );
    },
    async deletePermanently(pageId, options) {
      return write(
        send,
        {
          name: 'pages.deletePermanently',
          method: 'DELETE',
          path: `/v1/pages/${checkedId('pageId', pageId)}?permanent=true`,
          accepts: isEmpty,
        },
        options,
      );
    },
    async listTrash(workspaceId, options) {
      return read(
        send,
        {
          name: 'pages.listTrash',
          path: `/v1/workspaces/${checkedId('workspaceId', workspaceId)}/trash`,
          accepts: isTrashedPageList,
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

/** Leaves out every field that is not given, because `null` has a meaning of its own. */
function pageBody({
  title,
  parentId,
  icon,
  cover,
}: PageChanges): Readonly<Record<string, unknown>> {
  return {
    ...(title !== undefined && { title }),
    ...(parentId !== undefined && { parentId: checkedParentId(parentId) }),
    ...(icon !== undefined && { icon }),
    ...(cover !== undefined && { cover }),
  };
}

function isTextOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isPage(value: unknown): value is Page {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['title'] === 'string' &&
    isTextOrNull(value['parentId']) &&
    PAGE_KINDS.some((kind) => kind === value['kind']) &&
    (value['icon'] === undefined || isTextOrNull(value['icon'])) &&
    (value['cover'] === undefined || isTextOrNull(value['cover']))
  );
}

export function isPageList(value: unknown): value is readonly Page[] {
  return isListOf(value, isPage);
}

function isPageBreadcrumbs(value: unknown): value is PageBreadcrumbs {
  return isRecord(value) && isPageList(value['ancestors']);
}

function isTrashedBy(value: unknown): value is TrashedPage['trashedBy'] {
  return (
    value === null ||
    (isRecord(value) && typeof value['userId'] === 'string' && isTextOrNull(value['displayName']))
  );
}

function isTrashedPage(value: unknown): value is TrashedPage {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['title'] === 'string' &&
    isTextOrNull(value['icon']) &&
    typeof value['trashedAt'] === 'string' &&
    isTrashedBy(value['trashedBy']) &&
    isTextOrNull(value['parentId']) &&
    typeof value['restoresToRoot'] === 'boolean'
  );
}

function isTrashedPageList(value: unknown): value is TrashedPageList {
  return isRecord(value) && isListOf(value['pages'], isTrashedPage);
}
