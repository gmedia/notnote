import type { AccessLevel } from '@notnote/permissions';
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

export function isValidTitle(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\u0000');
}

export function isValidWorkspaceField(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\u0000');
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
