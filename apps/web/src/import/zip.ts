const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;

const EOCD_MIN_BYTES = 22;
const EOCD_MAX_COMMENT = 65_535;
const CENTRAL_MIN_BYTES = 46;
const LOCAL_MIN_BYTES = 30;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_STRONG_ENCRYPTED = 0x0040;
const ZIP16_MAX = 0xffff;
const ZIP32_MAX = 0xffffffff;

export const MAX_ZIP_ENTRIES = 20_000;
export const MAX_ZIP_ENTRY_BYTES = 20 * 1024 * 1024;
export const MAX_ZIP_TOTAL_BYTES = 100 * 1024 * 1024;

export interface ZipLimits {
  readonly maxEntries: number;
  readonly maxEntryBytes: number;
  readonly maxTotalBytes: number;
}

export interface ZipFileEntry {
  readonly path: string;
  readonly data: Uint8Array;
}

export class ZipFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipFormatError';
  }
}

const decoder = new TextDecoder();

function isSkippedZipPath(path: string): boolean {
  if (path === '' || path.endsWith('/')) return true;
  if (path.startsWith('__MACOSX/') || path.includes('/__MACOSX/')) return true;
  return path === '.DS_Store' || path.endsWith('/.DS_Store');
}

function mebibytes(bytes: number): string {
  return String(Math.round((bytes / (1024 * 1024)) * 10) / 10);
}

async function inflateRaw(data: Uint8Array<ArrayBuffer>, maxBytes: number): Promise<Uint8Array> {
  const source = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
  const stream = source.pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ZipFormatError(
          'The ZIP entry expands beyond the allowed uncompressed size limit',
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function findEocd(view: DataView, length: number): number {
  const first = Math.max(0, length - EOCD_MIN_BYTES - EOCD_MAX_COMMENT);
  for (let pos = length - EOCD_MIN_BYTES; pos >= first; pos -= 1) {
    if (view.getUint32(pos, true) !== EOCD_SIGNATURE) continue;
    const commentLength = view.getUint16(pos + 20, true);
    if (pos + EOCD_MIN_BYTES + commentLength <= length) return pos;
  }
  throw new ZipFormatError(
    'Not a ZIP file or the archive is damaged (end of central directory not found)',
  );
}

/**
 * Reads the files of a standard ZIP archive into memory.
 *
 * Only stored (0) and deflate (8) entries are supported. Directories, `__MACOSX` and `.DS_Store`
 * are skipped. Encrypted, multi-disk, ZIP64 or oversized archives are refused before anything is
 * decompressed, and again while a deflate stream is read so a forged header cannot expand without
 * a bound.
 */
export async function readZipEntries(
  bytes: Uint8Array,
  limits?: Partial<ZipLimits>,
): Promise<readonly ZipFileEntry[]> {
  const maxEntries = limits?.maxEntries ?? MAX_ZIP_ENTRIES;
  const maxEntryBytes = limits?.maxEntryBytes ?? MAX_ZIP_ENTRY_BYTES;
  const maxTotalBytes = limits?.maxTotalBytes ?? MAX_ZIP_TOTAL_BYTES;
  const entryMb = mebibytes(maxEntryBytes);
  const totalMb = mebibytes(maxTotalBytes);

  try {
    if (bytes.byteLength < EOCD_MIN_BYTES) {
      throw new ZipFormatError('Not a ZIP file (file is too small to be a ZIP archive)');
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const eocd = findEocd(view, bytes.byteLength);
    if (eocd >= 20 && view.getUint32(eocd - 20, true) === ZIP64_LOCATOR_SIGNATURE) {
      throw new ZipFormatError('ZIP64 archives are not supported');
    }

    const diskNumber = view.getUint16(eocd + 4, true);
    const cdDisk = view.getUint16(eocd + 6, true);
    const entriesOnDisk = view.getUint16(eocd + 8, true);
    const totalEntries = view.getUint16(eocd + 10, true);
    const cdSize = view.getUint32(eocd + 12, true);
    const cdOffset = view.getUint32(eocd + 16, true);

    if (
      entriesOnDisk === ZIP16_MAX ||
      totalEntries === ZIP16_MAX ||
      cdSize === ZIP32_MAX ||
      cdOffset === ZIP32_MAX
    ) {
      throw new ZipFormatError('ZIP64 archives are not supported');
    }
    if (diskNumber !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
      throw new ZipFormatError('Multi-disk ZIP archives are not supported');
    }
    if (totalEntries > maxEntries) {
      throw new ZipFormatError(
        `The ZIP archive has too many entries (at most ${maxEntries} allowed)`,
      );
    }
    if (cdOffset + cdSize > bytes.byteLength || cdOffset + cdSize > eocd) {
      throw new ZipFormatError('The ZIP archive is damaged (central directory is out of range)');
    }

    const entries: ZipFileEntry[] = [];
    let offset = cdOffset;
    let headerTotal = 0;
    let actualTotal = 0;

    for (let index = 0; index < totalEntries; index += 1) {
      if (offset + CENTRAL_MIN_BYTES > cdOffset + cdSize) {
        throw new ZipFormatError(
          'The ZIP archive is damaged (central directory entry is truncated)',
        );
      }
      if (view.getUint32(offset, true) !== CENTRAL_SIGNATURE) {
        throw new ZipFormatError(
          'The ZIP archive is damaged (invalid central directory signature)',
        );
      }
      const flags = view.getUint16(offset + 8, true);
      const method = view.getUint16(offset + 10, true);
      const compressedSize = view.getUint32(offset + 20, true);
      const uncompressedSize = view.getUint32(offset + 24, true);
      const nameLength = view.getUint16(offset + 28, true);
      const extraLength = view.getUint16(offset + 30, true);
      const commentLength = view.getUint16(offset + 32, true);
      const diskStart = view.getUint16(offset + 34, true);
      const localOffset = view.getUint32(offset + 42, true);
      const nextOffset = offset + CENTRAL_MIN_BYTES + nameLength + extraLength + commentLength;
      if (nextOffset > cdOffset + cdSize) {
        throw new ZipFormatError(
          'The ZIP archive is damaged (central directory entry is out of range)',
        );
      }

      const path = decoder
        .decode(bytes.subarray(offset + 46, offset + 46 + nameLength))
        .replaceAll('\\', '/');
      offset = nextOffset;

      if (diskStart !== 0) {
        throw new ZipFormatError('Multi-disk ZIP archives are not supported');
      }
      if (
        compressedSize === ZIP32_MAX ||
        uncompressedSize === ZIP32_MAX ||
        localOffset === ZIP32_MAX
      ) {
        throw new ZipFormatError('ZIP64 archives are not supported');
      }
      if ((flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTED)) !== 0) {
        throw new ZipFormatError(`Encrypted ZIP entries are not supported ("${path}")`);
      }
      if (isSkippedZipPath(path)) continue;

      headerTotal += uncompressedSize;
      if (uncompressedSize > maxEntryBytes) {
        throw new ZipFormatError(`ZIP entry "${path}" is larger than the ${entryMb} MB limit`);
      }
      if (headerTotal > maxTotalBytes) {
        throw new ZipFormatError(
          `The uncompressed ZIP archive is larger than the ${totalMb} MB limit`,
        );
      }
      if (method !== 0 && method !== 8) {
        throw new ZipFormatError(
          `ZIP entry "${path}" uses unsupported compression method ${method}`,
        );
      }

      if (localOffset + LOCAL_MIN_BYTES > bytes.byteLength) {
        throw new ZipFormatError(
          `The ZIP archive is damaged (local header of "${path}" is missing)`,
        );
      }
      if (view.getUint32(localOffset, true) !== LOCAL_SIGNATURE) {
        throw new ZipFormatError(`The ZIP archive is damaged (invalid local header of "${path}")`);
      }
      const localFlags = view.getUint16(localOffset + 6, true);
      if ((localFlags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTED)) !== 0) {
        throw new ZipFormatError(`Encrypted ZIP entries are not supported ("${path}")`);
      }
      const localNameLength = view.getUint16(localOffset + 26, true);
      const localExtraLength = view.getUint16(localOffset + 28, true);
      const dataStart = localOffset + LOCAL_MIN_BYTES + localNameLength + localExtraLength;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > bytes.byteLength || dataEnd < dataStart) {
        throw new ZipFormatError(`The ZIP archive is damaged (data of "${path}" is out of range)`);
      }

      const compressed = bytes.slice(dataStart, dataEnd);
      const remainingTotal = maxTotalBytes - actualTotal;
      const entryBudget = Math.min(maxEntryBytes, remainingTotal);
      const data =
        method === 0
          ? compressed
          : await inflateRaw(compressed, entryBudget).catch((error: unknown) => {
              if (error instanceof ZipFormatError) throw error;
              throw new ZipFormatError(
                `Could not decompress ZIP entry "${path}" (damaged deflate data)`,
              );
            });

      if (data.byteLength > maxEntryBytes || data.byteLength > remainingTotal) {
        throw new ZipFormatError(
          `ZIP entry "${path}" is larger than the allowed uncompressed size limit`,
        );
      }
      if (data.byteLength !== uncompressedSize) {
        throw new ZipFormatError(
          `The ZIP archive is damaged (uncompressed size of "${path}" does not match)`,
        );
      }
      actualTotal += data.byteLength;
      entries.push({ path, data });
    }

    return entries;
  } catch (error) {
    if (error instanceof ZipFormatError) throw error;
    throw new ZipFormatError('The ZIP archive is damaged and could not be read');
  }
}
