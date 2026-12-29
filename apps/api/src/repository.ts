import type { AccessLevel } from '@notnote/permissions';
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Lengths of new values in UTF-16 code units. Longer values that are already stored stay valid. */
export const MAX_PAGE_TITLE_LENGTH = 500;
const MAX_WORKSPACE_NAME_LENGTH = 200;
const MAX_WORKSPACE_SLUG_LENGTH = 100;
export const INVALID_TITLE_MESSAGE = `title must be a string of at most ${MAX_PAGE_TITLE_LENGTH} characters without NUL characters`;
export const INVALID_WORKSPACE_MESSAGE = `name and slug must be non-blank strings without NUL, name at most ${MAX_WORKSPACE_NAME_LENGTH} and slug at most ${MAX_WORKSPACE_SLUG_LENGTH} characters`;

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
}

export interface CreateWorkspaceInput {
  readonly name: string;
  readonly slug: string;
}

export interface CreatePageInput {
  readonly title: string;
  readonly parentId?: string | null;
}

export interface UpdatePageInput {
  readonly title?: string;
  readonly parentId?: string | null;
}

export interface PageGrantDto {
  readonly pageId: string;
  readonly userId: string;
  readonly level: AccessLevel;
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

export interface WorkspacePageStore {
  listWorkspaces(userId: string): Promise<readonly WorkspaceDto[]>;
  createWorkspace(userId: string, input: CreateWorkspaceInput): Promise<WorkspaceDto>;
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
  updatePage(userId: string, pageId: string, patch: UpdatePageInput): Promise<PageDto>;
  deletePage(userId: string, pageId: string): Promise<void>;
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
  searchPages?(userId: string, workspaceId: string, query: string): Promise<readonly PageDto[]>;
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
