import type { AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import type { CommentStore } from './comments.js';

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Lengths of new values in UTF-16 code units. Longer values that are already stored stay valid. */
export const MAX_PAGE_TITLE_LENGTH = 500;
const MAX_WORKSPACE_NAME_LENGTH = 200;
const MAX_WORKSPACE_SLUG_LENGTH = 100;
export const INVALID_TITLE_MESSAGE = `title must be a string of at most ${MAX_PAGE_TITLE_LENGTH} characters without NUL characters`;
export const INVALID_WORKSPACE_MESSAGE = `name and slug must be non-blank strings without NUL, name at most ${MAX_WORKSPACE_NAME_LENGTH} and slug at most ${MAX_WORKSPACE_SLUG_LENGTH} characters`;

export const EMPTY_PAGE_PATCH_MESSAGE =
  'At least one of title, parentId, icon, or cover is required';

export type PageKind = 'page' | 'database_row';

export interface WorkspaceDto {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly createdAt: string;
}

export interface PageDto {
  readonly id: string;
  readonly title: string;
  readonly parentId: string | null;
  readonly kind: PageKind;
  /** One emoji. */
  readonly icon: string | null;
  /** An http or https URL. Load it only with `<img referrerpolicy="no-referrer">`. */
  readonly cover: string | null;
}

export interface SearchPageDto extends PageDto {
  /**
   * Present only when the title did not match and the stored page text did. At most 160 characters,
   * with `…` where the stored text was cut.
   */
  readonly snippet?: string;
}

export interface TrashedPageDto {
  readonly id: string;
  readonly title: string;
  readonly icon: string | null;
  readonly trashedAt: string;
  /** `displayName` is null for a user who is no longer a member. */
  readonly trashedBy: { readonly userId: string; readonly displayName: string | null } | null;
  /** Null when a restore goes to the root or the caller may not know the parent. */
  readonly parentId: string | null;
  /**
   * A restore now would move the page to the root, because its parent is in the trash too. It would
   * then have the access of a root page. False for a page that was at the root before, and for a
   * parent that is only hidden from the caller.
   */
  readonly restoresToRoot: boolean;
}

export interface EmptyTrashResult {
  readonly deleted: number;
  readonly skipped: number;
}

export interface BulkMovePagesInput {
  readonly pageIds: readonly string[];
  readonly parentId: string | null;
}

export interface BulkMovePagesResult {
  readonly moved: readonly string[];
  readonly skipped: number;
}

export interface CreateWorkspaceInput {
  readonly name: string;
  readonly slug: string;
}

export interface CreatePageInput {
  readonly title: string;
  readonly parentId?: string | null;
  readonly icon?: string | null;
  readonly cover?: string | null;
}

export interface UpdatePageInput {
  readonly title?: string;
  readonly parentId?: string | null;
  readonly icon?: string | null;
  readonly cover?: string | null;
}

export interface UpdatePageOptions {
  /**
   * Called once before a successful return with whether this `updatePage` changed `parentId`,
   * decided atomically inside the update under its lock. Lets `bulkMovePages` tell a concurrent
   * same-parent no-op (whose `updatePage` still resolves) apart from a real move.
   */
  readonly onParentChanged?: (parentChanged: boolean) => void;
}

export interface DuplicatePageOptions {
  readonly includeChildren: boolean;
}

/** One page row created for a duplicate, paired with the source page it was copied from. */
export interface PageCopyEntry {
  readonly sourceId: string;
  readonly page: PageDto;
}

/** The page rows of one duplicate, root copy first, created in a single batch before content. */
export interface PageCopyBatch {
  readonly copies: readonly PageCopyEntry[];
  readonly skippedUnreadable: number;
}

export interface DuplicatePageResult extends PageDto {
  readonly copiedPageIds: readonly string[];
  readonly skipped: number;
}

export interface PageGrantDto {
  readonly pageId: string;
  readonly userId: string;
  readonly level: AccessLevel;
}
export interface PageGroupGrantDto {
  readonly pageId: string;
  readonly groupId: string;
  readonly level: AccessLevel;
}
export interface GroupMemberDto {
  readonly userId: string;
  readonly displayName: string;
}
export interface WorkspaceGroupDto {
  readonly id: string;
  readonly name: string;
  readonly members: readonly GroupMemberDto[];
}

/**
 * Database-side hooks of the in-memory stores: database grants can restrict a member from managing
 * groups, and deleting a group drops its database group grants.
 */
export interface InMemoryDatabaseGroupHooks {
  isRestricted(workspaceId: string, userId: string): boolean;
  forgetGroup(workspaceId: string, groupId: string): void;
}

/** Synchronous group membership lookup that the in-memory stores share. */
export interface InMemoryGroupDirectory {
  groupIdsForUser(workspaceId: string, userId: string): readonly string[];
  hasGroup(workspaceId: string, groupId: string): boolean;
  /** Set by the in-memory server wiring, so group mutations see its database grants. */
  setDatabaseGroupHooks?(hooks: InMemoryDatabaseGroupHooks): void;
}
export interface WorkspaceMemberDto {
  readonly userId: string;
  readonly displayName: string;
  readonly createdAt: string;
}

export interface AddWorkspaceMemberResult {
  readonly member: WorkspaceMemberDto;
  readonly added: boolean;
}

export interface ProvisionOidcUserInput {
  readonly userId: string;
  readonly oidcSubject: string;
  readonly displayName: string;
  readonly email: string | null;
}

export interface UserProfile {
  readonly userId: string;
  readonly displayName: string;
  readonly email: string | null;
}

export interface WorkspacePageStore {
  /** Set only by the in-memory store, so the in-memory database store shares its group members. */
  readonly groupDirectory?: InMemoryGroupDirectory;
  listWorkspaces(userId: string): Promise<readonly WorkspaceDto[]>;
  createWorkspace(userId: string, input: CreateWorkspaceInput): Promise<WorkspaceDto>;
  /** Creates or refreshes an OIDC user row and returns the stored profile. */
  provisionOidcUser?(input: ProvisionOidcUserInput): Promise<UserProfile>;
  getUserProfile?(userId: string): Promise<UserProfile | null>;
  getWorkspace?(userId: string, workspaceId: string): Promise<WorkspaceDto>;
  renameWorkspace?(userId: string, workspaceId: string, body: unknown): Promise<WorkspaceDto>;
  listWorkspaceMembers?(
    userId: string,
    workspaceId: string,
  ): Promise<readonly WorkspaceMemberDto[]>;
  addWorkspaceMember?(
    userId: string,
    workspaceId: string,
    body: unknown,
  ): Promise<AddWorkspaceMemberResult>;
  listPages(userId: string, workspaceId: string): Promise<readonly PageDto[]>;
  listPageBreadcrumbs?(
    userId: string,
    workspaceId: string,
    pageId: string,
  ): Promise<readonly PageDto[]>;
  createPage(userId: string, workspaceId: string, input: CreatePageInput): Promise<PageDto>;
  /**
   * Creates the page rows of a duplicate of a live page in one atomic batch, without content,
   * grants, favorites or comments. Refusals match creating a page at the original's parent; a page
   * in the trash or unreadable by the caller answers like a missing page. Nothing is written when
   * the copy would exceed the per-call page limit. Content is copied via `PageUpdatesStore`.
   */
  createPageCopies?(
    userId: string,
    workspaceId: string,
    pageId: string,
    options: DuplicatePageOptions,
  ): Promise<PageCopyBatch>;
  updatePage(
    userId: string,
    pageId: string,
    patch: UpdatePageInput,
    options?: UpdatePageOptions,
  ): Promise<PageDto>;
  /**
   * Moves each listed page that the caller may move under `parentId` (or to the root when null).
   * `moved` lists only pages this call changed to `parentId`, in deduplicated request order; every
   * other unique listed ID is counted once in `skipped`, including pages already at `parentId` (also
   * when an overlapping call moved them there between snapshot and this call's update), so repeating
   * the same call gives `moved: []`. Target `parentId` that is missing gives `invalid_parent` and a
   * live `parentId` outside the caller's readable pages gives `forbidden`; a trashed `parentId` skips
   * every page instead of failing.
   */
  bulkMovePages?(
    userId: string,
    workspaceId: string,
    input: BulkMovePagesInput,
  ): Promise<BulkMovePagesResult>;
  /** Deletes a page without children that is not in the trash. */
  deletePage(userId: string, pageId: string): Promise<void>;
  trashPage?(userId: string, pageId: string): Promise<void>;
  restorePage?(userId: string, pageId: string): Promise<PageDto>;
  /** Deletes a page in the trash with everything below it, for good. */
  deleteTrashedPage?(userId: string, pageId: string): Promise<void>;
  listTrash?(userId: string, workspaceId: string): Promise<readonly TrashedPageDto[]>;
  /**
   * Permanently deletes every top entry of the caller's trash that the caller may delete
   * permanently, with its subtree (each top entry one atomic deletion). Every trash entry is
   * counted once: in `deleted` when removed (also nested entries removed with an ancestor), or in
   * `skipped` when left in the trash because it cannot be deleted permanently. Never reports IDs.
   */
  emptyTrash?(userId: string, workspaceId: string): Promise<EmptyTrashResult>;
  listFavorites?(userId: string, workspaceId: string): Promise<readonly PageDto[]>;
  addFavorite?(userId: string, workspaceId: string, pageId: string): Promise<void>;
  removeFavorite?(userId: string, workspaceId: string, pageId: string): Promise<void>;
  reorderFavorites?(
    userId: string,
    workspaceId: string,
    body: unknown,
  ): Promise<readonly PageDto[]>;
  pageAccessLevel?(userId: string, workspaceId: string, pageId: string): Promise<AccessLevel>;
  putPageGrant?(
    userId: string,
    workspaceId: string,
    pageId: string,
    targetUserId: string,
    level: AccessLevel,
  ): Promise<PageGrantDto>;
  listPageGrants?(
    userId: string,
    workspaceId: string,
    pageId: string,
  ): Promise<readonly PageGrantDto[]>;
  deletePageGrant?(
    userId: string,
    workspaceId: string,
    pageId: string,
    targetUserId: string,
  ): Promise<void>;
  listGroups?(userId: string, workspaceId: string): Promise<readonly WorkspaceGroupDto[]>;
  createGroup?(userId: string, workspaceId: string, body: unknown): Promise<WorkspaceGroupDto>;
  renameGroup?(
    userId: string,
    workspaceId: string,
    groupId: string,
    body: unknown,
  ): Promise<WorkspaceGroupDto>;
  deleteGroup?(userId: string, workspaceId: string, groupId: string): Promise<void>;
  addGroupMember?(
    userId: string,
    workspaceId: string,
    groupId: string,
    targetUserId: string,
  ): Promise<void>;
  removeGroupMember?(
    userId: string,
    workspaceId: string,
    groupId: string,
    targetUserId: string,
  ): Promise<void>;
  putPageGroupGrant?(
    userId: string,
    workspaceId: string,
    pageId: string,
    groupId: string,
    level: AccessLevel,
  ): Promise<PageGroupGrantDto>;
  listPageGroupGrants?(
    userId: string,
    workspaceId: string,
    pageId: string,
  ): Promise<readonly PageGroupGrantDto[]>;
  deletePageGroupGrant?(
    userId: string,
    workspaceId: string,
    pageId: string,
    groupId: string,
  ): Promise<void>;
  searchPages?(
    userId: string,
    workspaceId: string,
    query: string,
  ): Promise<readonly SearchPageDto[]>;
  /**
   * Stores the plain text of a live page for content search. Needs `edit` on the page, with the
   * same refusals as appending page content. `text` is at most 100,000 UTF-16 code units; `""`
   * clears the content match. Does not change `updated_at`, because this text is derived data.
   */
  setPageSearchText?(
    userId: string,
    workspaceId: string,
    pageId: string,
    text: string,
  ): Promise<void>;
  /** Threads on pages, and the inbox of each member. */
  readonly comments?: CommentStore;
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

/** A title that may already be stored; only new titles are limited in length. */
export function isStoredTitle(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\u0000');
}

export function isValidTitle(value: unknown): value is string {
  return isStoredTitle(value) && value.length <= MAX_PAGE_TITLE_LENGTH;
}

export function isValidWorkspaceField(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\u0000');
}

export function isValidWorkspaceInput(input: {
  readonly name?: unknown;
  readonly slug?: unknown;
}): input is CreateWorkspaceInput {
  return (
    isValidWorkspaceField(input.name) &&
    input.name.length <= MAX_WORKSPACE_NAME_LENGTH &&
    isValidWorkspaceField(input.slug) &&
    input.slug.length <= MAX_WORKSPACE_SLUG_LENGTH
  );
}

export const MAX_GROUP_NAME_LENGTH = 100;
export const INVALID_GROUP_NAME_MESSAGE =
  'name must be a string of 1 to 100 characters after trimming, without control characters';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validates the body of a group create or rename and returns the trimmed name. */
export function validateGroupName(body: unknown): string {
  if (!isPlainRecord(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'name')) {
    throw new NotNoteError('invalid_body', 'Body must be an object with only name');
  }
  const raw = body['name'];
  if (typeof raw !== 'string') {
    throw new NotNoteError('invalid_body', INVALID_GROUP_NAME_MESSAGE);
  }
  const name = raw.trim();
  if (
    name.length < 1 ||
    name.length > MAX_GROUP_NAME_LENGTH ||
    /[\u0000-\u001f\u007f-\u009f]/.test(name)
  ) {
    throw new NotNoteError('invalid_body', INVALID_GROUP_NAME_MESSAGE);
  }
  return name;
}

export function sortByCreatedThenId<T extends { readonly createdAt: string; readonly id: string }>(
  items: readonly T[],
): T[] {
  return [...items].sort((a, b) => {
    if (a.createdAt !== b.createdAt) {
      return a.createdAt < b.createdAt ? -1 : 1;
    }
    if (a.id === b.id) {
      return 0;
    }
    return a.id < b.id ? -1 : 1;
  });
}
