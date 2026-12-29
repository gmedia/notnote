import { createHash } from 'node:crypto';
import { NotNoteError } from '@notnote/shared';

const SHA256_HEX = /^[0-9a-f]{64}$/i;

export interface FileChecksum {
  readonly sha256: string;
  readonly byteLength: number;
}

export interface ExpectedFile {
  readonly key: string;
}

/** `sha256` and `byteLength` are the values recorded at download time. */
export interface RetrievedFile {
  readonly key: string;
  readonly data: Uint8Array;
  readonly sha256: string;
  readonly byteLength: number;
}

export interface FileLedger {
  readonly total: number;
  readonly verified: number;
  readonly missing: readonly string[];
  readonly corrupted: readonly string[];
  readonly unexpected: readonly string[];
  readonly fileRetrieval: number;
}

export function checksumFile(data: Uint8Array): FileChecksum {
  return {
    sha256: createHash('sha256').update(data).digest('hex'),
    byteLength: data.byteLength,
  };
}

function indexByKey<T extends { readonly key: string }>(
  files: readonly T[],
  field: string,
): Map<string, T> {
  const byKey = new Map<string, T>();
  for (const [index, file] of files.entries()) {
    if (file.key.trim() === '') {
      throw new NotNoteError('invalid_file_key', `${field}[${index}].key must not be blank`);
    }
    if (byKey.has(file.key)) {
      throw new NotNoteError(
        'duplicate_file_key',
        `${field}[${index}].key duplicates an earlier key`,
      );
    }
    byKey.set(file.key, file);
  }
  return byKey;
}

function assertRecordedChecksums(retrieved: readonly RetrievedFile[]): void {
  for (const [index, file] of retrieved.entries()) {
    if (!SHA256_HEX.test(file.sha256)) {
      throw new NotNoteError(
        'invalid_file_checksum',
        `retrieved[${index}].sha256 must be 64 hex characters`,
      );
    }
    if (!Number.isInteger(file.byteLength) || file.byteLength < 0) {
      throw new NotNoteError(
        'invalid_file_length',
        `retrieved[${index}].byteLength must be a non-negative integer`,
      );
    }
  }
}

function matchesRecord(file: RetrievedFile): boolean {
  if (file.byteLength !== file.data.byteLength) {
    return false;
  }
  return checksumFile(file.data).sha256 === file.sha256.toLowerCase();
}

/**
 * Compares expected files with retrieved ones and computes the product-spec §4.6 `fileRetrieval`
 * metric. Only files whose bytes match their recorded length and checksum count as verified.
 * Errors identify entries by index, because a key may be a signed URL.
 */
export function buildFileLedger(
  expected: readonly ExpectedFile[],
  retrieved: readonly RetrievedFile[],
): FileLedger {
  const expectedByKey = indexByKey(expected, 'expected');
  const retrievedByKey = indexByKey(retrieved, 'retrieved');
  assertRecordedChecksums(retrieved);

  const missing: string[] = [];
  const corrupted: string[] = [];
  let verified = 0;
  for (const key of expectedByKey.keys()) {
    const file = retrievedByKey.get(key);
    if (file === undefined) {
      missing.push(key);
    } else if (matchesRecord(file)) {
      verified += 1;
    } else {
      corrupted.push(key);
    }
  }

  const unexpected: string[] = [];
  for (const key of retrievedByKey.keys()) {
    if (!expectedByKey.has(key)) {
      unexpected.push(key);
    }
  }

  const total = expectedByKey.size;
  return {
    total,
    verified,
    missing: missing.sort(),
    corrupted: corrupted.sort(),
    unexpected: unexpected.sort(),
    fileRetrieval: total === 0 ? 1 : verified / total,
  };
}
