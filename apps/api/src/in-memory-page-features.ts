import { atLeast, type AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import { emptyTrashSequence, type TrashSnapshot } from './empty-trash.js';
import {
  notInTrash,
  parseFavoriteOrderBody,
  reorderFavorites,
  rowPageNotTrashable,
} from './page-features.js';
import { isParentHidden, pageChainFromParents, type GrantsByPageId } from './page-grants.js';
import {
  isUuid,
  type PageDto,
  type PageKind,
  type TrashedPageDto,
  type WorkspacePageStore,
} from './repository.js';
import { collectSubtreeIds } from './tree.js';

export interface MemoryPage {
  readonly id: string;
  readonly workspaceId: string;
  title: string;
  parentId: string | null;
  readonly kind: PageKind;
  readonly createdAt: string;
  icon: string | null;
  cover: string | null;
  /** The same mark as `pages.trash_root_id`: null outside the trash. */
  trashRootId: string | null;
  /** Set only on the page that was put in the trash itself. */
  trashed: { readonly at: string; readonly by: string } | null;
  /** Derived plain text for content search; never part of `PageDto`. */
  searchText: string;
}

/** The only definition of "not in the trash" for this store, like `livePageSql` for Postgres. */
export function isLivePage(page: MemoryPage): boolean {
  return page.trashRootId === null;
}

export function toPageDto(page: MemoryPage): PageDto {
  const { id, title, parentId, kind, icon, cover } = page;
  return { id, title, parentId, kind, icon, cover };
}

/** What the store shares with the features. `pages` also holds the pages in the trash. */
export interface MemoryPageContext {
  readonly pages: Map<string, MemoryPage>;
  readonly now: () => Date;
  isMember(userId: string, workspaceId: string): boolean;
  /** Throws for an invalid workspace ID and for a user who is not a member. */
  listVisiblePages(userId: string, workspaceId: string): Promise<readonly PageDto[]>;
  grantsFor(workspaceId: string, userId: string): GrantsByPageId;
  /** Parents of all pages of the workspace, also of those in the trash. */
  parentsWithTrash(workspaceId: string): ReadonlyMap<string, string | null>;
  pageLevel(
    workspaceId: string,
    parents: ReadonlyMap<string, string | null>,
    pageId: string,
    userId: string,
  ): AccessLevel;
  removePage(pageId: string): void;
}

const notFound = (): NotNoteError => new NotNoteError('page_not_found', 'Page not found');

function requirePageId(pageId: string): string {
  if (!isUuid(pageId)) throw new NotNoteError('invalid_page_id', 'Page ID must be a valid UUID');
  return pageId.toLowerCase();
}

export function createInMemoryPageTrash(
  context: MemoryPageContext,
): Required<
  Pick<
    WorkspacePageStore,
    'trashPage' | 'restorePage' | 'deleteTrashedPage' | 'listTrash' | 'emptyTrash'
  >
> {
  const { pages } = context;
  const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

  function find(userId: string, pageId: string): { page: MemoryPage; level: AccessLevel } {
    const page = pages.get(requirePageId(pageId));
    if (page === undefined || !context.isMember(userId, page.workspaceId)) throw notFound();
    const parents = context.parentsWithTrash(page.workspaceId);
    return { page, level: context.pageLevel(page.workspaceId, parents, page.id, userId) };
  }
  /** The parent is in the trash, so a restore would put the page at the root. */
  function restoresToRoot({ parentId }: MemoryPage): boolean {
    const parent = parentId === null ? undefined : pages.get(parentId);
    return parent !== undefined && !isLivePage(parent);
  }
  function requireLiveManage(page: MemoryPage, level: AccessLevel): void {
    if (!isLivePage(page) || level === 'none') throw notFound();
    if (!atLeast(level, 'manage')) throw new NotNoteError('forbidden', 'Forbidden');
  }
  /** The same answers as in Postgres: see `requireEntryManage` there. */
  function requireEntry(userId: string, pageId: string): MemoryPage {
    const { page, level } = find(userId, pageId);
    if (page.trashRootId !== page.id) {
      requireLiveManage(page, level);
      throw notInTrash();
    }
    if (!atLeast(level, 'manage')) throw notFound();
    return page;
  }

  return {
    async trashPage(userId, pageId) {
      const { page, level } = find(userId, pageId);
      requireLiveManage(page, level);
      if (page.kind === 'database_row') throw rowPageNotTrashable();
      // Postgres also needs `edit` on the databases of the rows. This store knows no databases.
      for (const id of collectSubtreeIds(context.parentsWithTrash(page.workspaceId), page.id)) {
        const below = pages.get(id);
        if (below !== undefined && isLivePage(below)) below.trashRootId = page.id;
      }
      page.trashed = { at: context.now().toISOString(), by: userId };
    },

    async restorePage(userId, pageId) {
      const page = requireEntry(userId, pageId);
      for (const hidden of pages.values())
        if (hidden.trashRootId === page.id) hidden.trashRootId = null;
      page.trashed = null;
      // At the root the caller keeps `manage`: from a grant of their own, or as every member.
      if (restoresToRoot(page)) page.parentId = null;
      const chain = pageChainFromParents(context.parentsWithTrash(page.workspaceId), page.id);
      const hidden = isParentHidden(
        context.grantsFor(page.workspaceId, userId),
        chain,
        userId.toLowerCase(),
      );
      return hidden ? { ...toPageDto(page), parentId: null } : toPageDto(page);
    },

    async deleteTrashedPage(userId, pageId) {
      const page = requireEntry(userId, pageId);
      const parents = context.parentsWithTrash(page.workspaceId);
      const ids = collectSubtreeIds(parents, page.id);
      // Grants on databases do not exist in this store, so only the pages count.
      for (const id of ids)
        if (!atLeast(context.pageLevel(page.workspaceId, parents, id, userId), 'manage'))
          throw new NotNoteError('forbidden', 'Forbidden');
      for (const id of ids) context.removePage(id);
    },

    async emptyTrash(userId, workspaceId) {
      if (!isUuid(workspaceId))
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      const ws = workspaceId.toLowerCase();
      if (!context.isMember(userId, ws))
        throw new NotNoteError('workspace_not_found', 'Workspace not found');
      const readTrash = (): TrashSnapshot => {
        const parentsById = context.parentsWithTrash(ws);
        const entryIds = [...pages.values()]
          .filter((page) => page.workspaceId === ws && page.trashRootId === page.id)
          .map(({ id, trashed }) => ({ id, at: trashed?.at ?? '' }))
          .sort((a, b) => compare(b.at, a.at) || compare(a.id, b.id))
          .map(({ id }) => id);
        const deletableIds = entryIds.filter((id) =>
          atLeast(context.pageLevel(ws, parentsById, id, userId), 'manage'),
        );
        return { entryIds, deletableIds, parentsById };
      };
      // The callback has no await between checks and removals, so each subtree is atomic here.
      return emptyTrashSequence(readTrash, (pid) => {
        const current = pages.get(pid);
        if (current === undefined || current.workspaceId !== ws || current.trashRootId !== pid)
          return { status: 'gone', deletedEntries: 0 };
        const nowParents = context.parentsWithTrash(ws);
        if (!atLeast(context.pageLevel(ws, nowParents, pid, userId), 'manage'))
          return { status: 'skipped', deletedEntries: 0 };
        const ids = collectSubtreeIds(nowParents, pid);
        for (const id of ids) {
          const below = pages.get(id);
          if (below === undefined || below.trashRootId === null)
            return { status: 'gone', deletedEntries: 0 };
          if (!atLeast(context.pageLevel(ws, nowParents, id, userId), 'manage'))
            return { status: 'skipped', deletedEntries: 0 };
        }
        const deletedEntries = ids.filter((id) => pages.get(id)?.trashRootId === id).length;
        for (const id of ids) context.removePage(id);
        return { status: 'deleted', deletedEntries };
      });
    },

    async listTrash(userId, workspaceId) {
      const visible = new Set(
        (await context.listVisiblePages(userId, workspaceId)).map(({ id }) => id),
      );
      const ws = workspaceId.toLowerCase();
      const parents = context.parentsWithTrash(ws);
      const list: TrashedPageDto[] = [];
      for (const page of pages.values()) {
        const { id, workspaceId: owner, title, icon, parentId, trashed } = page;
        if (trashed === null || owner !== ws) continue;
        if (!atLeast(context.pageLevel(ws, parents, id, userId), 'manage')) continue;
        list.push({
          id,
          title,
          icon,
          trashedAt: trashed.at,
          trashedBy: { userId: trashed.by, displayName: trashed.by },
          parentId: parentId !== null && visible.has(parentId) ? parentId : null,
          restoresToRoot: restoresToRoot(page),
        });
      }
      return list.sort((a, b) => compare(b.trashedAt, a.trashedAt) || compare(a.id, b.id));
    },
  };
}

export interface MemoryFavorites extends Required<
  Pick<WorkspacePageStore, 'listFavorites' | 'addFavorite' | 'removeFavorite' | 'reorderFavorites'>
> {
  /** Stands in for the foreign key that removes the favorites of a deleted page. */
  forgetPage(pageId: string): void;
}

export function createInMemoryPageFavorites(
  listVisiblePages: MemoryPageContext['listVisiblePages'],
): MemoryFavorites {
  /** Page IDs in order, by workspace and user, also of pages that are hidden at the moment. */
  const favorites = new Map<string, string[]>();
  const keyOf = (workspaceId: string, userId: string): string =>
    `${workspaceId}:${userId}`.toLowerCase();

  async function load(userId: string, workspaceId: string) {
    const visible = await listVisiblePages(userId, workspaceId);
    const key = keyOf(workspaceId, userId);
    return {
      key,
      stored: favorites.get(key) ?? [],
      visible: new Map(visible.map((page) => [page.id, page])),
    };
  }
  const shown = (order: readonly string[], visible: ReadonlyMap<string, PageDto>): PageDto[] =>
    order.flatMap((id) => visible.get(id) ?? []);

  return {
    async listFavorites(userId, workspaceId) {
      const { stored, visible } = await load(userId, workspaceId);
      return shown(stored, visible);
    },
    async addFavorite(userId, workspaceId, pageId) {
      const pid = requirePageId(pageId);
      const { key, stored, visible } = await load(userId, workspaceId);
      if (!visible.has(pid)) throw notFound();
      if (!stored.includes(pid)) favorites.set(key, [...stored, pid]);
    },
    async removeFavorite(userId, workspaceId, pageId) {
      const pid = requirePageId(pageId);
      const { key, stored } = await load(userId, workspaceId);
      favorites.set(
        key,
        stored.filter((id) => id !== pid),
      );
    },
    async reorderFavorites(userId, workspaceId, body) {
      const wanted = parseFavoriteOrderBody(body);
      const { key, stored, visible } = await load(userId, workspaceId);
      const order = reorderFavorites(stored, new Set(visible.keys()), wanted);
      favorites.set(key, order);
      return shown(order, visible);
    },
    forgetPage(pageId) {
      for (const [key, ids] of favorites)
        favorites.set(
          key,
          ids.filter((id) => id !== pageId),
        );
    },
  };
}
