import { createHash } from 'node:crypto';
import { UUID_PATTERN } from './repository.js';

export const URL_NAMESPACE_UUID = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';
const SUBJECT_NAME_PREFIX = 'notnote:stub-user:';

function uuidToBytes(uuid: string): Buffer {
  const compact = uuid.replaceAll('-', '');
  if (!/^[0-9a-f]{32}$/i.test(compact)) {
    throw new Error('Invalid namespace UUID');
  }
  return Buffer.from(compact, 'hex');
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

export function uuidV8(namespaceUuid: string, name: string): string {
  const namespaceBytes = uuidToBytes(namespaceUuid);
  const nameBytes = Buffer.from(name, 'utf8');
  const hash = createHash('sha256').update(namespaceBytes).update(nameBytes).digest();
  const bytes = Uint8Array.from(hash.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  return bytesToUuid(bytes);
}

export function resolveStubUserId(rawSubject: string): string {
  if (UUID_PATTERN.test(rawSubject)) {
    return rawSubject.toLowerCase();
  }
  return uuidV8(URL_NAMESPACE_UUID, `${SUBJECT_NAME_PREFIX}${rawSubject}`);
}

export function parseStubSubject(
  authorization: string | undefined,
  headerLineCount = 1,
): string | null {
  if (authorization === undefined || headerLineCount !== 1) {
    return null;
  }
  const match = /^([^\s]+) +([^\s]+)$/.exec(authorization);
  if (match === null) {
    return null;
  }
  const scheme = match[1];
  const credential = match[2];
  if (scheme === undefined || credential === undefined) {
    return null;
  }
  if (scheme.toLowerCase() !== 'bearer' || !credential.startsWith('stub:')) {
    return null;
  }
  const rawSubject = credential.slice(5);
  if (rawSubject.length === 0 || !/^[^\s\x00-\x1f\x7f]+$/.test(rawSubject)) {
    return null;
  }
  return rawSubject;
}
