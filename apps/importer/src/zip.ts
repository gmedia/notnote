import { isUtf8 } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { crc32, inflateRawSync } from 'node:zlib';
import { NotNoteError } from '@notnote/shared';

const END_RECORD_SIGNATURE = 0x06054b50;
const END_RECORD_SIZE = 22;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_LOCATOR_SIZE = 20;
const LIST_ENTRY_SIGNATURE = 0x02014b50;
const LIST_ENTRY_SIZE = 46;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const LOCAL_HEADER_SIZE = 30;
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;
const MAX_SIZE = 2 ** 31 - 1;

const ENCRYPTED_FLAG = 1;
const STORED = 0;
const DEFLATED = 8;
const MIN_CHUNK_SIZE = 64;
const DAMAGED_DATA_CODES: ReadonlySet<unknown> = new Set([
  'Z_DATA_ERROR',
  'Z_BUF_ERROR',
  'ERR_BUFFER_TOO_LARGE',
]);

const PART_NAME = /^[^/]*-Part-(\d+)\.zip$/i;
const ABSOLUTE_NAME = /^(?:[a-z]:)?\//i;
const FOLDER_NAME_END = /\/$/;

export const PIECE_SIZE = 64 * 1024;

export interface ExportFile {
  readonly name: string;
  readonly readText: () => string;
  readonly readSize: () => number;
  readonly readPieces: () => Iterable<Buffer>;
}

interface Archive {
  readonly path: string;
  readonly part: string | undefined;
  readonly bytes: Buffer;
}

interface Entry {
  readonly archive: Archive;
  readonly name: string;
  readonly isEncrypted: boolean;
  readonly method: number;
  readonly checksum: number;
  readonly packedSize: number;
  readonly size: number;
  readonly headerStart: number;
}

export function openZip(path: string, size: number): ExportFile[] {
  if (size > MAX_SIZE) {
    throw unsupported(path, 'it is 2 GiB or larger');
  }

  const files = new Map<string, Entry>();
  addFiles(files, { path, part: undefined, bytes: readFileSync(path) });

  const parts = [...files.values()]
    .filter(({ name }) => PART_NAME.test(name))
    .sort((a, b) => partNumber(a) - partNumber(b));
  const expandedSize = parts
    .filter(({ method }) => method !== STORED)
    .reduce((total, part) => total + part.size, 0);
  if (expandedSize > MAX_SIZE) {
    throw unsupported(path, 'its compressed parts expand to 2 GiB or more');
  }

  for (const { name } of parts) {
    files.delete(name);
  }
  for (const part of parts) {
    addFiles(files, { path, part: part.name, bytes: readContent(part) });
  }

  return [...files.values()]
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .map((entry) => ({
      name: entry.name,
      readText: () => readContent(entry).toString('utf8'),
      readSize: () => entry.size,
      readPieces: () => slices(readContent(entry)),
    }));
}

function* slices(content: Buffer): Generator<Buffer> {
  for (let start = 0; start < content.length; start += PIECE_SIZE) {
    yield content.subarray(start, start + PIECE_SIZE);
  }
}

function partNumber({ name }: Entry): number {
  return Number(PART_NAME.exec(name)?.[1]);
}

function addFiles(files: Map<string, Entry>, archive: Archive): void {
  for (const entry of listEntries(archive)) {
    if (!FOLDER_NAME_END.test(entry.name)) {
      files.set(entry.name, entry);
    }
  }
}

function listEntries(archive: Archive): Entry[] {
  const { path, part, bytes } = archive;
  const end = findEndRecord(bytes);
  if (end === -1) {
    throw damaged(path, part);
  }
  if (hasZip64EndRecord(bytes, end)) {
    throw unsupported(path, `${part ?? 'it'} uses ZIP64`);
  }

  const isSplit = bytes.readUInt32LE(end + 4) !== 0;
  const listSize = bytes.readUInt32LE(end + 12);
  let position = bytes.readUInt32LE(end + 16);
  if (isSplit || position + listSize !== end) {
    throw damaged(path, part);
  }

  const entryStarts: number[] = [];
  for (let count = bytes.readUInt16LE(end + 10); count > 0; count -= 1) {
    if (position + LIST_ENTRY_SIZE > end || bytes.readUInt32LE(position) !== LIST_ENTRY_SIGNATURE) {
      throw damaged(path, part);
    }
    entryStarts.push(position);
    position +=
      LIST_ENTRY_SIZE +
      bytes.readUInt16LE(position + 28) +
      bytes.readUInt16LE(position + 30) +
      bytes.readUInt16LE(position + 32);
  }
  if (position !== end) {
    throw damaged(path, part);
  }

  return entryStarts.map((start) => readEntry(archive, start));
}

function findEndRecord(bytes: Buffer): number {
  const last = bytes.length - END_RECORD_SIZE;
  for (let start = last; start >= Math.max(0, last - MAX_UINT16); start -= 1) {
    if (
      bytes.readUInt32LE(start) === END_RECORD_SIGNATURE &&
      start + bytes.readUInt16LE(start + 20) === last
    ) {
      return start;
    }
  }
  return -1;
}

function hasZip64EndRecord(bytes: Buffer, end: number): boolean {
  const locator = end - ZIP64_LOCATOR_SIZE;
  return (
    (locator >= 0 && bytes.readUInt32LE(locator) === ZIP64_LOCATOR_SIGNATURE) ||
    [4, 6, 8, 10].some((offset) => bytes.readUInt16LE(end + offset) === MAX_UINT16) ||
    [12, 16].some((offset) => bytes.readUInt32LE(end + offset) === MAX_UINT32)
  );
}

function readEntry(archive: Archive, start: number): Entry {
  const { path, part, bytes } = archive;
  const nameStart = start + LIST_ENTRY_SIZE;
  const nameBytes = bytes.subarray(nameStart, nameStart + bytes.readUInt16LE(start + 28));
  const name = nameBytes.toString('utf8');
  const problem = isUtf8(nameBytes) ? problemWithName(name) : 'is not valid UTF-8';
  if (problem !== undefined) {
    throw unsupported(path, `the name ${name} ${problem}`);
  }

  const packedSize = bytes.readUInt32LE(start + 20);
  const size = bytes.readUInt32LE(start + 24);
  const headerStart = bytes.readUInt32LE(start + 42);
  const disk = bytes.readUInt16LE(start + 34);
  if ([packedSize, size, headerStart].includes(MAX_UINT32) || disk === MAX_UINT16) {
    throw unsupported(path, `${part ?? 'it'} uses ZIP64`);
  }

  return {
    archive,
    name,
    isEncrypted: (bytes.readUInt16LE(start + 8) & ENCRYPTED_FLAG) !== 0,
    method: bytes.readUInt16LE(start + 10),
    checksum: bytes.readUInt32LE(start + 16),
    packedSize,
    size,
    headerStart,
  };
}

function problemWithName(name: string): string | undefined {
  if (name.includes('\\')) {
    return 'contains a backslash';
  }
  if (ABSOLUTE_NAME.test(name)) {
    return 'is an absolute path';
  }
  const segments = name.replace(FOLDER_NAME_END, '').split('/');
  return segments.some((segment) => ['', '.', '..'].includes(segment))
    ? 'has an empty, "." or ".." segment'
    : undefined;
}

function readContent(entry: Entry): Buffer {
  const { path, part, bytes } = entry.archive;
  const label = part === undefined ? entry.name : `${part}/${entry.name}`;
  if (entry.isEncrypted) {
    throw unsupported(path, `${label} is encrypted`);
  }
  if (entry.method !== STORED && entry.method !== DEFLATED) {
    throw unsupported(path, `${label} uses compression method ${entry.method}`);
  }

  const packed = packedBytes(bytes, entry);
  const content = entry.method === STORED ? packed : packed && inflate(packed, entry.size);
  if (content?.length !== entry.size || crc32(content) !== entry.checksum) {
    throw damaged(path, label);
  }
  return content;
}

function packedBytes(bytes: Buffer, { headerStart, packedSize }: Entry): Buffer | undefined {
  if (
    headerStart + LOCAL_HEADER_SIZE > bytes.length ||
    bytes.readUInt32LE(headerStart) !== LOCAL_HEADER_SIGNATURE
  ) {
    return undefined;
  }
  const start =
    headerStart +
    LOCAL_HEADER_SIZE +
    bytes.readUInt16LE(headerStart + 26) +
    bytes.readUInt16LE(headerStart + 28);
  return start + packedSize > bytes.length ? undefined : bytes.subarray(start, start + packedSize);
}

function inflate(packed: Buffer, size: number): Buffer | undefined {
  try {
    return inflateRawSync(packed, {
      chunkSize: Math.max(size + 1, MIN_CHUNK_SIZE),
      maxOutputLength: Math.max(size, 1),
    });
  } catch (error) {
    if (error instanceof Error && 'code' in error && DAMAGED_DATA_CODES.has(error.code)) {
      return undefined;
    }
    throw error;
  }
}

function damaged(path: string, entry: string | undefined): NotNoteError {
  const cause = entry === undefined ? '' : ` (${entry})`;
  return new NotNoteError(
    'export_damaged',
    `Cannot inspect ${path}: the file is incomplete or damaged${cause}, download it again`,
  );
}

function unsupported(path: string, reason: string): NotNoteError {
  return new NotNoteError(
    'export_unsupported',
    `Cannot inspect ${path}: ${reason}, unzip it and its parts into one folder and inspect that`,
  );
}
