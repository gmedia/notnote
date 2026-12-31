import { NotNoteError } from '@notnote/shared';
import { isUuid } from './repository.js';

export const MAX_PAGE_UPDATE_BYTES = 1_048_576;
export const MAX_PAGE_UPDATE_BASE64_CHARS = 4 * Math.ceil(MAX_PAGE_UPDATE_BYTES / 3);
export const MAX_UPDATE_JSON_BODY_BYTES = 4 * 1024 * 1024;
export const DEFAULT_PAGE_UPDATE_LIMIT = 500;
export const MAX_PAGE_UPDATE_LIMIT = 2_000;
/**
 * Update bytes in one reply, before base64. Without it, 2,000 rows of 1 MiB would be one string of
 * several GB, which fails or exhausts the memory of the process.
 */
export const MAX_REPLAY_UPDATE_BYTES = 8 * 1024 * 1024;
export const MAX_BIGINT_SEQ = BigInt('9223372036854775807');
export const INSERT_UPDATE_BASE64_MESSAGE =
  'update must be valid standard base64 decoding to 1 to 1048576 bytes';

const STANDARD_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const UNSIGNED_INTEGER_PATTERN = /^[0-9]+$/;

export interface PageUpdateItem {
  readonly seq: string;
  readonly update: string;
  readonly createdAt: string;
}

export interface AppendUpdateResult {
  readonly seq: string;
  readonly createdAt: string;
}

export interface ReplayUpdatesResult {
  readonly updates: readonly PageUpdateItem[];
  readonly nextAfterSeq: string;
  /** Whether stored rows follow the last one. Not set for an empty result. */
  readonly hasMore?: boolean;
}

export interface PageUpdatesStore {
  append(
    userId: string,
    workspaceId: string,
    pageId: string,
    update: Buffer,
  ): Promise<AppendUpdateResult>;
  /** Returns at least one row if there is one, and otherwise stops at MAX_REPLAY_UPDATE_BYTES. */
  replay(
    userId: string,
    workspaceId: string,
    pageId: string,
    afterSeq: string,
    limit: number,
  ): Promise<ReplayUpdatesResult>;
  /**
   * Appends all updates of one page atomically, with the same checks as `append`. A failure leaves
   * none of them stored, so page copies never leave partial content on a page. Optional on the
   * interface so simple fakes still typecheck, but required by page duplicate before any write.
   */
  appendAll?(
    userId: string,
    workspaceId: string,
    pageId: string,
    updates: readonly Buffer[],
  ): Promise<void>;
}

export type PageAccessChecker = (
  userId: string,
  workspaceId: string,
  pageId: string,
  action: 'append' | 'replay',
) => Promise<void> | void;

export function assertPageUpdateIds(
  workspaceId: string,
  pageId: string,
): { workspaceId: string; pageId: string } {
  if (!isUuid(workspaceId)) {
    throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
  }
  if (!isUuid(pageId)) {
    throw new NotNoteError('invalid_page_id', 'Page ID must be a valid UUID');
  }
  return { workspaceId: workspaceId.toLowerCase(), pageId: pageId.toLowerCase() };
}

export function decodePageUpdateBase64(value: unknown): Buffer {
  if (typeof value !== 'string') {
    throw new NotNoteError('invalid_body', INSERT_UPDATE_BASE64_MESSAGE);
  }
  if (value.length < 4 || value.length % 4 !== 0 || value.length > MAX_PAGE_UPDATE_BASE64_CHARS) {
    throw new NotNoteError('invalid_body', INSERT_UPDATE_BASE64_MESSAGE);
  }
  if (!STANDARD_BASE64_PATTERN.test(value)) {
    throw new NotNoteError('invalid_body', INSERT_UPDATE_BASE64_MESSAGE);
  }
  const buffer = Buffer.from(value, 'base64');
  if (buffer.toString('base64') !== value) {
    throw new NotNoteError('invalid_body', INSERT_UPDATE_BASE64_MESSAGE);
  }
  if (buffer.length < 1 || buffer.length > MAX_PAGE_UPDATE_BYTES) {
    throw new NotNoteError('invalid_body', INSERT_UPDATE_BASE64_MESSAGE);
  }
  return buffer;
}

export function parsePageUpdateAfterSeq(raw: string | null): string {
  if (raw === null) {
    return '0';
  }
  if (!UNSIGNED_INTEGER_PATTERN.test(raw)) {
    throw new NotNoteError('invalid_query', 'afterSeq must be a non-negative decimal integer');
  }
  const value = BigInt(raw);
  if (value > MAX_BIGINT_SEQ) {
    throw new NotNoteError('invalid_query', 'afterSeq exceeds the maximum bigint sequence');
  }
  return value.toString();
}

export function parsePageUpdateLimit(raw: string | null): number {
  if (raw === null) {
    return DEFAULT_PAGE_UPDATE_LIMIT;
  }
  if (!UNSIGNED_INTEGER_PATTERN.test(raw)) {
    throw new NotNoteError('invalid_query', 'limit must be an integer from 1 to 2000');
  }
  const value = Number(raw);
  if (value < 1 || value > MAX_PAGE_UPDATE_LIMIT) {
    throw new NotNoteError('invalid_query', 'limit must be an integer from 1 to 2000');
  }
  return value;
}

export function parsePageUpdatePartial(raw: string | null): boolean {
  if (raw === null) {
    return false;
  }
  if (raw !== 'true') {
    throw new NotNoteError('invalid_query', "partial must be 'true' when present");
  }
  return true;
}

/**
 * Clients without `partial` take a reply with fewer rows than `limit` for the end of the log. A tab
 * from before the byte budget would show such a reply as the whole page, so it gets an error.
 */
export function toReplayReply(
  replayed: ReplayUpdatesResult,
  limit: number,
  partial: boolean,
): ReplayUpdatesResult {
  const { updates, nextAfterSeq } = replayed;
  const isFull = updates.length >= limit;
  if (partial) {
    // A custom store may not report `hasMore`; a full reply then costs one more request.
    return { updates, nextAfterSeq, hasMore: replayed.hasMore ?? isFull };
  }
  if (replayed.hasMore === true && !isFull) {
    throw new NotNoteError(
      'payload_too_large',
      'The updates do not fit in one reply. Reload the app, or send partial=true and follow hasMore',
    );
  }
  return { updates, nextAfterSeq };
}
