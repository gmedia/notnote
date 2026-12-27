import { randomUUID } from 'node:crypto';
import { NotNoteError } from '@notnote/shared';
import {
  isUuid,
  isValidTitle,
  isValidWorkspaceField,
  sortByCreatedThenId,
  type CreatePageInput,
  type CreateWorkspaceInput,
  type PageDto,
  type PageKind,
  type UpdatePageInput,
  type WorkspaceDto,
  type WorkspacePageStore,
} from './repository.js';
import { wouldCreateCycle } from './tree.js';

export interface InMemoryWorkspaceSeed {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly memberIds: readonly string[];
}

export interface InMemoryStoreOptions {
  readonly now?: () => Date;
  readonly createId?: () => string;
  readonly workspaces?: readonly InMemoryWorkspaceSeed[];
}

interface MemoryWorkspace {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly createdAt: string;
  readonly members: Set<string>;
}

interface MemoryPage {
  readonly id: string;
  readonly workspaceId: string;
  title: string;
  parentId: string | null;
  readonly kind: PageKind;
  readonly createdAt: string;
}

function toWorkspaceDto(workspace: MemoryWorkspace): WorkspaceDto {
  return {
    id: workspace.id,
    name: workspace.name,
    slug: workspace.slug,
    createdAt: workspace.createdAt,
  };
}

function toPageDto(page: MemoryPage): PageDto {
  return {
    id: page.id,
    title: page.title,
    parentId: page.parentId,
    kind: page.kind,
  };
}

function normalizePageParent(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (!isUuid(value)) {
    throw new NotNoteError('invalid_body', 'parentId must be a UUID or null');
  }
  return value.toLowerCase();
}

export function createInMemoryWorkspacePageStore(
  options: InMemoryStoreOptions = {},
): WorkspacePageStore {
  const now = options.now ?? (() => new Date());
  const createId = options.createId ?? randomUUID;
  const workspaces = new Map<string, MemoryWorkspace>();
  const pages = new Map<string, MemoryPage>();

  const slugsInUse = new Set<string>();

  for (const seed of options.workspaces ?? []) {
    if (!isUuid(seed.id)) {
      throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
    }
    if (!isValidWorkspaceField(seed.name) || !isValidWorkspaceField(seed.slug)) {
      throw new NotNoteError('invalid_body', 'Workspace name and slug must be non-blank strings');
    }
    if (slugsInUse.has(seed.slug)) {
      throw new NotNoteError('workspace_slug_conflict', 'Workspace slug already exists');
    }
    const id = seed.id.toLowerCase();
    const members = new Set<string>();
    for (const memberId of seed.memberIds) {
      members.add(memberId);
    }
    slugsInUse.add(seed.slug);
    workspaces.set(id, {
      id,
      name: seed.name,
      slug: seed.slug,
      createdAt: now().toISOString(),
      members,
    });
  }

  function requireMembership(userId: string, workspaceId: string): MemoryWorkspace {
    const workspace = workspaces.get(workspaceId);
    if (workspace === undefined || !workspace.members.has(userId)) {
      throw new NotNoteError('workspace_not_found', 'Workspace not found');
    }
    return workspace;
  }

  function workspaceParentMap(workspaceId: string): Map<string, string | null> {
    const map = new Map<string, string | null>();
    for (const page of pages.values()) {
      if (page.workspaceId === workspaceId) {
        map.set(page.id, page.parentId);
      }
    }
    return map;
  }

  return {
    async listWorkspaces(userId: string): Promise<readonly WorkspaceDto[]> {
      const list: WorkspaceDto[] = [];
      for (const workspace of workspaces.values()) {
        if (workspace.members.has(userId)) {
          list.push(toWorkspaceDto(workspace));
        }
      }
      return sortByCreatedThenId(list);
    },

    async createWorkspace(userId: string, input: CreateWorkspaceInput): Promise<WorkspaceDto> {
      if (typeof userId !== 'string' || userId.length === 0) {
        throw new NotNoteError('invalid_body', 'userId must be a non-empty string');
      }
      if (!isValidWorkspaceField(input?.name) || !isValidWorkspaceField(input?.slug)) {
        throw new NotNoteError('invalid_body', 'Workspace name and slug must be non-blank strings');
      }
      if (slugsInUse.has(input.slug)) {
        throw new NotNoteError('workspace_slug_conflict', 'Workspace slug already exists');
      }
      const id = createId().toLowerCase();
      if (!isUuid(id)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      const workspace: MemoryWorkspace = {
        id,
        name: input.name,
        slug: input.slug,
        createdAt: now().toISOString(),
        members: new Set([userId]),
      };
      workspaces.set(id, workspace);
      slugsInUse.add(input.slug);
      return toWorkspaceDto(workspace);
    },

    async listPages(userId: string, workspaceId: string): Promise<readonly PageDto[]> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      const normalizedWorkspaceId = workspaceId.toLowerCase();
      requireMembership(userId, normalizedWorkspaceId);
      const result: MemoryPage[] = [];
      for (const page of pages.values()) {
        if (page.workspaceId === normalizedWorkspaceId) {
          result.push(page);
        }
      }
      return sortByCreatedThenId(result).map(toPageDto);
    },

    async createPage(
      userId: string,
      workspaceId: string,
      input: CreatePageInput,
    ): Promise<PageDto> {
      if (!isUuid(workspaceId)) {
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      }
      const normalizedWorkspaceId = workspaceId.toLowerCase();
      requireMembership(userId, normalizedWorkspaceId);
      if (!isValidTitle(input?.title)) {
        throw new NotNoteError('invalid_body', 'title must be a string without NUL characters');
      }
      const parentId = normalizePageParent(input.parentId);
      const beforeMap = workspaceParentMap(normalizedWorkspaceId);
      if (parentId !== null && !beforeMap.has(parentId)) {
        throw new NotNoteError('invalid_parent', 'Parent page does not belong to this workspace');
      }
      const id = createId().toLowerCase();
      if (!isUuid(id)) {
        throw new NotNoteError('invalid_page_id', 'Page ID must be a valid UUID');
      }
      if (pages.has(id)) {
        throw new NotNoteError('invalid_body', 'Page ID collision');
      }
      const page: MemoryPage = {
        id,
        workspaceId: normalizedWorkspaceId,
        title: input.title,
        parentId,
        kind: 'page',
        createdAt: now().toISOString(),
      };
      pages.set(id, page);
      return toPageDto(page);
    },

    async updatePage(userId: string, pageId: string, patch: UpdatePageInput): Promise<PageDto> {
      if (!isUuid(pageId)) {
        throw new NotNoteError('invalid_page_id', 'Page ID must be a valid UUID');
      }
      const normalizedPageId = pageId.toLowerCase();
      const page = pages.get(normalizedPageId);
      if (page === undefined || !workspaces.get(page.workspaceId)?.members.has(userId)) {
        throw new NotNoteError('page_not_found', 'Page not found');
      }

      const hasTitle = Object.hasOwn(patch ?? {}, 'title') && patch.title !== undefined;
      const hasParent = Object.hasOwn(patch ?? {}, 'parentId') && patch.parentId !== undefined;
      if (!hasTitle && !hasParent) {
        throw new NotNoteError('invalid_body', 'At least one of title or parentId is required');
      }

      const nextTitle = hasTitle ? patch.title : page.title;
      if (!isValidTitle(nextTitle)) {
        throw new NotNoteError('invalid_body', 'title must be a string without NUL characters');
      }
      const nextParent = hasParent ? normalizePageParent(patch.parentId) : page.parentId;
      const beforeMap = workspaceParentMap(page.workspaceId);
      if (nextParent !== null && !beforeMap.has(nextParent)) {
        throw new NotNoteError('invalid_parent', 'Parent page does not belong to this workspace');
      }
      const afterMap = new Map(beforeMap);
      afterMap.set(normalizedPageId, nextParent);
      if (wouldCreateCycle(afterMap, normalizedPageId)) {
        throw new NotNoteError('page_cycle', 'Move would create a page cycle');
      }

      page.title = nextTitle;
      page.parentId = nextParent;
      return toPageDto(page);
    },

    async deletePage(userId: string, pageId: string): Promise<void> {
      if (!isUuid(pageId)) {
        throw new NotNoteError('invalid_page_id', 'Page ID must be a valid UUID');
      }
      const normalizedPageId = pageId.toLowerCase();
      const page = pages.get(normalizedPageId);
      if (page === undefined || !workspaces.get(page.workspaceId)?.members.has(userId)) {
        throw new NotNoteError('page_not_found', 'Page not found');
      }
      for (const candidate of pages.values()) {
        if (candidate.workspaceId === page.workspaceId && candidate.parentId === normalizedPageId) {
          throw new NotNoteError('page_has_children', 'Page has child pages');
        }
      }
      pages.delete(normalizedPageId);
    },
  };
}
