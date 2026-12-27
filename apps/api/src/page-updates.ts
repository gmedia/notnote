import { NotNoteError } from '@notnote/shared';
import { isUuid } from './repository.js';

export const MAX_PAGE_UPDATE_BYTES = 1_048_576;
export const MAX_PAGE_UPDATE_BASE64_CHARS = 4 * Math.ceil(MAX_PAGE_UPDATE_BYTES / 3);
export const MAX_UPDATE_JSON_BODY_BYTES = 4 * 1024 * 1024;
export const DEFAULT_PAGE_UPDATE_LIMIT = 500;
export const MAX_PAGE_UPDATE_LIMIT = 2_000;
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
}

export interface PageUpdatesStore {
  append(
    userId: string,
    workspaceId: string,
    pageId: string,
    update: Buffer,
  ): Promise<AppendUpdateResult>;
  replay(
    userId: string,
    workspaceId: string,
    pageId: string,
    afterSeq: string,
    limit: number,
  ): Promise<ReplayUpdatesResult>;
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
