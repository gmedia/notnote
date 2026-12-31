import { NotNoteError } from '@notnote/shared';
import {
  INSERT_UPDATE_BASE64_MESSAGE,
  MAX_PAGE_UPDATE_BYTES,
  MAX_PAGE_UPDATE_LIMIT,
  MAX_REPLAY_UPDATE_BYTES,
  assertPageUpdateIds,
  type PageAccessChecker,
  type PageUpdatesStore,
} from './page-updates.js';

export interface InMemoryPageUpdatesStoreOptions {
  readonly now?: () => Date;
  readonly checkPageAccess?: PageAccessChecker;
}

type MemoryEntry = {
  readonly seq: bigint;
  readonly bytes: Buffer;
  readonly createdAt: string;
};

const AFTER_SEQ_PATTERN = /^[0-9]+$/;

function assertUpdateBuffer(update: Buffer): void {
  if (!Buffer.isBuffer(update) || update.length < 1 || update.length > MAX_PAGE_UPDATE_BYTES) {
    throw new NotNoteError('invalid_body', INSERT_UPDATE_BASE64_MESSAGE);
  }
}

export function createInMemoryPageUpdatesStore(
  options: InMemoryPageUpdatesStoreOptions = {},
): PageUpdatesStore {
  const now = options.now ?? (() => new Date());
  const checkPageAccess: PageAccessChecker = options.checkPageAccess ?? (async () => undefined);
  const logs = new Map<string, Map<string, MemoryEntry[]>>();

  return {
    async append(userId, workspaceId, pageId, update) {
      const ids = assertPageUpdateIds(workspaceId, pageId);
      assertUpdateBuffer(update);
      await checkPageAccess(userId, ids.workspaceId, ids.pageId, 'append');

      let byPage = logs.get(ids.workspaceId);
      if (byPage === undefined) {
        byPage = new Map<string, MemoryEntry[]>();
        logs.set(ids.workspaceId, byPage);
      }
      let list = byPage.get(ids.pageId);
      if (list === undefined) {
        list = [];
        byPage.set(ids.pageId, list);
      }
      const last = list[list.length - 1];
      const nextSeq = (last === undefined ? 0n : last.seq) + 1n;
      const entry: MemoryEntry = {
        seq: nextSeq,
        bytes: Buffer.from(update),
        createdAt: now().toISOString(),
      };
      list.push(entry);
      return { seq: nextSeq.toString(), createdAt: entry.createdAt };
    },

    async replay(userId, workspaceId, pageId, afterSeq, limit) {
      const ids = assertPageUpdateIds(workspaceId, pageId);
      if (!AFTER_SEQ_PATTERN.test(afterSeq)) {
        throw new NotNoteError('invalid_query', 'afterSeq must be a non-negative decimal integer');
      }
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_UPDATE_LIMIT) {
        throw new NotNoteError('invalid_query', 'limit must be an integer from 1 to 2000');
      }
      await checkPageAccess(userId, ids.workspaceId, ids.pageId, 'replay');

      const cursor = BigInt(afterSeq);
      const list = logs.get(ids.workspaceId)?.get(ids.pageId) ?? [];
      const following = list.filter((entry) => entry.seq > cursor);
      let bytes = 0;
      const cut = following.findIndex((entry, index) => {
        bytes += entry.bytes.length;
        return index >= limit || (index > 0 && bytes > MAX_REPLAY_UPDATE_BYTES);
      });
      const items = (cut === -1 ? following : following.slice(0, cut)).map((entry) => ({
        seq: entry.seq.toString(),
        update: entry.bytes.toString('base64'),
        createdAt: entry.createdAt,
      }));
      const lastItem = items.at(-1);
      const nextAfterSeq = lastItem === undefined ? afterSeq : lastItem.seq;
      if (lastItem === undefined) return { updates: items, nextAfterSeq };
      return { updates: items, nextAfterSeq, hasMore: cut !== -1 };
    },

    async appendAll(userId, workspaceId, pageId, updates) {
      const ids = assertPageUpdateIds(workspaceId, pageId);
      for (const update of updates) assertUpdateBuffer(update);
      await checkPageAccess(userId, ids.workspaceId, ids.pageId, 'append');
      if (updates.length === 0) return;

      let byPage = logs.get(ids.workspaceId);
      if (byPage === undefined) {
        byPage = new Map<string, MemoryEntry[]>();
        logs.set(ids.workspaceId, byPage);
      }
      let list = byPage.get(ids.pageId);
      if (list === undefined) {
        list = [];
        byPage.set(ids.pageId, list);
      }
      let nextSeq = list.at(-1)?.seq ?? 0n;
      const entries: MemoryEntry[] = updates.map((update) => {
        nextSeq += 1n;
        return { seq: nextSeq, bytes: Buffer.from(update), createdAt: now().toISOString() };
      });
      list.push(...entries);
    },
  };
}
