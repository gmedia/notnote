import { NotNoteError } from '@notnote/shared';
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
  type WorkspaceReadOptions,
  type WorkspaceWriteOptions,
} from './api-call.js';
import {
  readPageGrants,
  removePageGroupGrant,
  writePageGroupGrant,
  type AccessLevel,
  type PageGrantList,
  type PageGroupGrant,
} from './grants.js';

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

export interface DuplicatePageOptions extends WorkspaceWriteOptions {
  /** Also copy readable child pages. `true` by default on the API. */
  readonly includeChildren?: boolean | undefined;
}

/** The root page copy plus the IDs of all created copies (root first) and the number skipped. */
export interface DuplicatePageResult extends Page {
  readonly copiedPageIds: readonly string[];
  /** Count of unreadable child roots and of copies whose content failed to copy. */
  readonly skipped: number;
}

export interface BulkMovePagesInput extends WorkspaceWriteOptions {
  /** From 1 to 100 page IDs. The API deduplicates and lowercases them. */
  readonly pageIds: readonly string[];
  /** New parent page ID, or `null` to move to the root of the workspace. */
  readonly parentId: string | null;
}

export interface BulkMovePagesResult {
  /** Only the IDs of pages this call moved to `parentId`, in deduplicated request order. */
  readonly moved: readonly string[];
  /** Number of other unique requested IDs (including pages already at `parentId`). */
  readonly skipped: number;
}

export interface EmptyTrashResult {
  /** Number of trash entries actually removed. */
  readonly deleted: number;
  /** Number of trash entries left in the trash after the call. */
  readonly skipped: number;
}

const MAX_BULK_MOVE_PAGES = 100;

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
  /**
   * Copies a page (and readable children when `includeChildren` is not `false`) into the same place
   * in the tree. `workspaceId` is required in `options`. Never repeated automatically.
   */
  readonly duplicate: (
    pageId: string,
    options: DuplicatePageOptions,
  ) => Promise<DuplicatePageResult>;
  /**
   * Moves 1 to 100 pages to `input.parentId` (or the root for `null`). `workspaceId` is required in
   * `input`. The body has only `pageIds` and `parentId`. Never repeated automatically.
   */
  readonly bulkMove: (input: BulkMovePagesInput) => Promise<BulkMovePagesResult>;
  /**
   * Stores the plain text of a page for content search. `text` is at most 100,000 characters; `""`
   * clears the content match. `workspaceId` is required in `options`. Never repeated automatically.
   */
  readonly setSearchText: (
    pageId: string,
    text: string,
    options: WorkspaceWriteOptions,
  ) => Promise<void>;
  /**
   * Permanently deletes trash entries the caller can delete, returning how many entries were
   * removed (`deleted`) and how many stayed (`skipped`). Cannot be undone and is never repeated.
   */
  readonly emptyTrash: (options: WorkspaceWriteOptions) => Promise<EmptyTrashResult>;
  /** Lists the user grants and group grants of a page. `workspaceId` is required in `options`. */
  readonly listGrants: (pageId: string, options: WorkspaceReadOptions) => Promise<PageGrantList>;
  /** Sets the grant of a group on a page. `workspaceId` is required in `options`. */
  readonly setGroupGrant: (
    pageId: string,
    groupId: string,
    level: AccessLevel,
    options: WorkspaceWriteOptions,
  ) => Promise<PageGroupGrant>;
  /** Removes the grant of a group from a page. `workspaceId` is required in `options`. */
  readonly removeGroupGrant: (
    pageId: string,
    groupId: string,
    options: WorkspaceWriteOptions,
  ) => Promise<void>;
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
    async duplicate(pageId, options) {
      if (typeof options !== 'object' || options === null) {
        throw new NotNoteError('invalid_input', 'options must be an object');
      }
      const { workspaceId, includeChildren, signal, timeoutMs } = options;
      if (includeChildren !== undefined && typeof includeChildren !== 'boolean') {
        throw new NotNoteError('invalid_input', 'includeChildren must be a boolean');
      }
      const workspace = checkedId('workspaceId', workspaceId);
      const page = checkedId('pageId', pageId);
      return write(
        send,
        {
          name: 'pages.duplicate',
          method: 'POST',
          path: `/v1/workspaces/${workspace}/pages/${page}/duplicate`,
          json: includeChildren === undefined ? {} : { includeChildren },
          accepts: isDuplicatePageResult,
        },
        { signal, timeoutMs },
      );
    },
    async bulkMove(input) {
      if (typeof input !== 'object' || input === null) {
        throw new NotNoteError('invalid_input', 'input must be an object');
      }
      const { pageIds, parentId, workspaceId, signal, timeoutMs } = input;
      if (!Array.isArray(pageIds) || pageIds.length < 1 || pageIds.length > MAX_BULK_MOVE_PAGES) {
        throw new NotNoteError(
          'invalid_input',
          `pageIds must be a list of 1 to ${MAX_BULK_MOVE_PAGES} IDs`,
        );
      }
      const ids = Array.from(pageIds, (id) => checkedId('pageId', id));
      const parent = parentId === null ? null : checkedId('parentId', parentId);
      const workspace = checkedId('workspaceId', workspaceId);
      return write(
        send,
        {
          name: 'pages.bulkMove',
          method: 'POST',
          path: `/v1/workspaces/${workspace}/pages/bulk-move`,
          json: { pageIds: ids, parentId: parent },
          accepts: isBulkMovePagesResult,
        },
        { signal, timeoutMs },
      );
    },
    async emptyTrash(options) {
      if (typeof options !== 'object' || options === null) {
        throw new NotNoteError('invalid_input', 'options must be an object');
      }
      const { workspaceId, signal, timeoutMs } = options;
      return write(
        send,
        {
          name: 'pages.emptyTrash',
          method: 'POST',
          path: `/v1/workspaces/${checkedId('workspaceId', workspaceId)}/trash/empty`,
          accepts: isEmptyTrashResult,
        },
        { signal, timeoutMs },
      );
    },
    async setSearchText(pageId, text, options) {
      if (typeof options !== 'object' || options === null) {
        throw new NotNoteError('invalid_input', 'options must be an object');
      }
      if (typeof text !== 'string') {
        throw new NotNoteError('invalid_input', 'text must be a string');
      }
      const { workspaceId, signal, timeoutMs } = options;
      const workspace = checkedId('workspaceId', workspaceId);
      const page = checkedId('pageId', pageId);
      return write(
        send,
        {
          name: 'pages.setSearchText',
          method: 'PUT',
          path: `/v1/workspaces/${workspace}/pages/${page}/search-text`,
          json: { text },
          accepts: isEmpty,
        },
        { signal, timeoutMs },
      );
    },
    async listGrants(pageId, options) {
      if (typeof options !== 'object' || options === null) {
        throw new NotNoteError('invalid_input', 'options must be an object');
      }
      return readPageGrants(send, pageId, options);
    },
    async setGroupGrant(pageId, groupId, level, options) {
      if (typeof options !== 'object' || options === null) {
        throw new NotNoteError('invalid_input', 'options must be an object');
      }
      return writePageGroupGrant(send, pageId, groupId, level, options);
    },
    async removeGroupGrant(pageId, groupId, options) {
      if (typeof options !== 'object' || options === null) {
        throw new NotNoteError('invalid_input', 'options must be an object');
      }
      return removePageGroupGrant(send, pageId, groupId, options);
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

export function isPage(value: unknown): value is Page {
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

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isStringList(value: unknown): value is readonly string[] {
  return isListOf(value, isString);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isDuplicatePageResult(value: unknown): value is DuplicatePageResult {
  return (
    isRecord(value) &&
    isPage(value) &&
    isStringList(value['copiedPageIds']) &&
    isCount(value['skipped'])
  );
}

function isBulkMovePagesResult(value: unknown): value is BulkMovePagesResult {
  return isRecord(value) && isStringList(value['moved']) && isCount(value['skipped']);
}

function isEmptyTrashResult(value: unknown): value is EmptyTrashResult {
  return isRecord(value) && isCount(value['deleted']) && isCount(value['skipped']);
}
