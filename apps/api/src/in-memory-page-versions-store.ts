import { createHash, randomUUID } from 'node:crypto';
import { NotNoteError } from '@notnote/shared';
import {
  assertPageVersionId,
  assertPageVersionIds,
  assertPageVersionLimit,
  assertPageVersionSnapshotBuffer,
  type PageVersionAccessChecker,
  type PageVersionDto,
  type PageVersionList,
  type PageVersionSnapshotDto,
  type PageVersionsStore,
} from './page-versions.js';

export interface InMemoryPageVersionsStoreOptions {
  readonly now?: () => Date;
  readonly checkPageAccess?: PageVersionAccessChecker;
  readonly createId?: () => string;
}

interface MemoryVersion {
  readonly id: string;
  readonly version: bigint;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly createdBy: string;
  readonly createdAt: string;
}

function toDto(entry: MemoryVersion): PageVersionDto {
  return {
    id: entry.id,
    version: entry.version.toString(),
    createdAt: entry.createdAt,
    createdBy: entry.createdBy.toLowerCase(),
    byteSize: entry.bytes.length,
  };
}

export function createInMemoryPageVersionsStore(
  options: InMemoryPageVersionsStoreOptions = {},
): PageVersionsStore {
  const now = options.now ?? (() => new Date());
  const createId = options.createId ?? randomUUID;
  const checkPageAccess: PageVersionAccessChecker =
    options.checkPageAccess ?? (async () => undefined);
  const versions = new Map<string, Map<string, MemoryVersion[]>>();

  return {
    async list(userId, workspaceId, pageId, limit): Promise<PageVersionList> {
      const ids = assertPageVersionIds(workspaceId, pageId);
      assertPageVersionLimit(limit);
      await checkPageAccess(userId, ids.workspaceId, ids.pageId, 'list');
      const entries = versions.get(ids.workspaceId)?.get(ids.pageId) ?? [];
      const newestFirst = [...entries].reverse();
      return {
        versions: newestFirst.slice(0, limit).map(toDto),
        hasMore: newestFirst.length > limit,
      };
    },

    async get(userId, workspaceId, pageId, versionId): Promise<PageVersionSnapshotDto> {
      const ids = assertPageVersionIds(workspaceId, pageId);
      const normalizedVersionId = assertPageVersionId(versionId);
      await checkPageAccess(userId, ids.workspaceId, ids.pageId, 'get');
      const entry = (versions.get(ids.workspaceId)?.get(ids.pageId) ?? []).find(
        (each) => each.id === normalizedVersionId,
      );
      if (entry === undefined) {
        throw new NotNoteError('page_version_not_found', 'Page version not found');
      }
      return { ...toDto(entry), snapshot: entry.bytes.toString('base64') };
    },

    async create(userId, workspaceId, pageId, snapshot) {
      const ids = assertPageVersionIds(workspaceId, pageId);
      assertPageVersionSnapshotBuffer(snapshot);
      await checkPageAccess(userId, ids.workspaceId, ids.pageId, 'create');
      const sha256 = createHash('sha256').update(snapshot).digest('hex');
      let byPage = versions.get(ids.workspaceId);
      if (byPage === undefined) {
        byPage = new Map<string, MemoryVersion[]>();
        versions.set(ids.workspaceId, byPage);
      }
      let list = byPage.get(ids.pageId);
      if (list === undefined) {
        list = [];
        byPage.set(ids.pageId, list);
      }
      const latest = list[list.length - 1];
      if (latest !== undefined && latest.sha256 === sha256) {
        return { version: toDto(latest), created: false };
      }
      const entry: MemoryVersion = {
        id: createId().toLowerCase(),
        version: (latest?.version ?? 0n) + 1n,
        bytes: Buffer.from(snapshot),
        sha256,
        createdBy: userId,
        createdAt: now().toISOString(),
      };
      list.push(entry);
      return { version: toDto(entry), created: true };
    },
  };
}
