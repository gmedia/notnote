import { createHash } from 'node:crypto';

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SUBJECT_PATTERN = /^[^\s\x00-\x1f\x7f]{1,200}$/;

const NAMESPACE_UUID = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';
const SUBJECT_PREFIX = 'notnote:stub-user:';
const NAMESPACE_BYTES = Buffer.from(NAMESPACE_UUID.replaceAll('-', ''), 'hex');

export interface JoinInfo {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly userId: string;
  readonly subject: string;
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex = Buffer.from(bytes).toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

export function resolveStubUserId(subject: string): string {
  if (UUID_PATTERN.test(subject)) {
    return subject.toLowerCase();
  }
  const digest = createHash('sha256')
    .update(NAMESPACE_BYTES)
    .update(Buffer.from(`${SUBJECT_PREFIX}${subject}`, 'utf8'))
    .digest();
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  return bytesToUuid(bytes);
}

function singleParam(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? (values[0] ?? null) : null;
}

export function parseJoinParams(params: URLSearchParams): JoinInfo | null {
  const rawWorkspaceId = singleParam(params, 'workspaceId');
  const rawPageId = singleParam(params, 'pageId');
  const subject = singleParam(params, 'subject');
  if (
    rawWorkspaceId === null ||
    rawPageId === null ||
    subject === null ||
    !UUID_PATTERN.test(rawWorkspaceId) ||
    !UUID_PATTERN.test(rawPageId) ||
    !SUBJECT_PATTERN.test(subject)
  ) {
    return null;
  }
  return {
    workspaceId: rawWorkspaceId.toLowerCase(),
    pageId: rawPageId.toLowerCase(),
    userId: resolveStubUserId(subject),
    subject,
  };
}
