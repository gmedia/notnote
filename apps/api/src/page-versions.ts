import { NotNoteError } from '@notnote/shared';
import { isUuid } from './repository.js';

export const MAX_PAGE_VERSION_SNAPSHOT_BYTES = 1_048_576;
export const MAX_PAGE_VERSION_BASE64_CHARS = 4 * Math.ceil(MAX_PAGE_VERSION_SNAPSHOT_BYTES / 3);
export const DEFAULT_PAGE_VERSION_LIMIT = 50;
export const MAX_PAGE_VERSION_LIMIT = 200;
export const INSERT_PAGE_VERSION_BASE64_MESSAGE =
  'snapshot must be valid standard base64 decoding to 1 to 1048576 bytes';

const LIMIT_MESSAGE = 'limit must be an integer from 1 to 200';
const STANDARD_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const UNSIGNED_INTEGER_PATTERN = /^[0-9]+$/;

export interface PageVersionDto {
  readonly id: string;
  readonly version: string;
  readonly createdAt: string;
  readonly createdBy: string | null;
  readonly byteSize: number;
}

export interface PageVersionSnapshotDto extends PageVersionDto {
  readonly snapshot: string;
}

export interface PageVersionList {
  readonly versions: readonly PageVersionDto[];
  readonly hasMore: boolean;
}

export interface CreatePageVersionResult {
  readonly version: PageVersionDto;
  readonly created: boolean;
}

export type PageVersionAccessAction = 'list' | 'get' | 'create';

export type PageVersionAccessChecker = (
  userId: string,
  workspaceId: string,
  pageId: string,
  action: PageVersionAccessAction,
) => Promise<void> | void;

export interface PageVersionsStore {
  list(
    userId: string,
    workspaceId: string,
    pageId: string,
    limit: number,
  ): Promise<PageVersionList>;
  get(
    userId: string,
    workspaceId: string,
    pageId: string,
    versionId: string,
  ): Promise<PageVersionSnapshotDto>;
  create(
    userId: string,
    workspaceId: string,
    pageId: string,
    snapshot: Buffer,
  ): Promise<CreatePageVersionResult>;
}

export function assertPageVersionIds(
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

export function assertPageVersionId(versionId: string): string {
  if (!isUuid(versionId)) {
    throw new NotNoteError('invalid_page_version_id', 'Page version ID must be a valid UUID');
  }
  return versionId.toLowerCase();
}

export function assertPageVersionLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_VERSION_LIMIT) {
    throw new NotNoteError('invalid_query', LIMIT_MESSAGE);
  }
}

export function assertPageVersionSnapshotBuffer(snapshot: Buffer): void {
  if (
    !Buffer.isBuffer(snapshot) ||
    snapshot.length < 1 ||
    snapshot.length > MAX_PAGE_VERSION_SNAPSHOT_BYTES
  ) {
    throw new NotNoteError('invalid_body', INSERT_PAGE_VERSION_BASE64_MESSAGE);
  }
}

export function decodePageVersionSnapshotBase64(value: unknown): Buffer {
  if (typeof value !== 'string') {
    throw new NotNoteError('invalid_body', INSERT_PAGE_VERSION_BASE64_MESSAGE);
  }
  if (value.length < 4 || value.length % 4 !== 0 || value.length > MAX_PAGE_VERSION_BASE64_CHARS) {
    throw new NotNoteError('invalid_body', INSERT_PAGE_VERSION_BASE64_MESSAGE);
  }
  if (!STANDARD_BASE64_PATTERN.test(value)) {
    throw new NotNoteError('invalid_body', INSERT_PAGE_VERSION_BASE64_MESSAGE);
  }
  const buffer = Buffer.from(value, 'base64');
  if (buffer.toString('base64') !== value) {
    throw new NotNoteError('invalid_body', INSERT_PAGE_VERSION_BASE64_MESSAGE);
  }
  if (buffer.length < 1 || buffer.length > MAX_PAGE_VERSION_SNAPSHOT_BYTES) {
    throw new NotNoteError('invalid_body', INSERT_PAGE_VERSION_BASE64_MESSAGE);
  }
  return buffer;
}

export function parsePageVersionLimit(raw: string | null): number {
  if (raw === null) {
    return DEFAULT_PAGE_VERSION_LIMIT;
  }
  if (!UNSIGNED_INTEGER_PATTERN.test(raw)) {
    throw new NotNoteError('invalid_query', LIMIT_MESSAGE);
  }
  const value = Number(raw);
  assertPageVersionLimit(value);
  return value;
}
