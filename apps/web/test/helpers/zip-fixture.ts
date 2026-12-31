import { deflateRawSync } from 'node:zlib';

export interface ZipFixtureEntry {
  readonly path: string;
  readonly data: string | Uint8Array;
  readonly method?: 0 | 8;
  readonly flags?: number;
  readonly localFlags?: number;
  readonly localExtra?: Uint8Array;
  readonly centralExtra?: Uint8Array;
}

export interface ZipFixtureOptions {
  readonly diskNumber?: number;
  readonly cdDisk?: number;
  readonly diskStart?: number;
  readonly comment?: string;
  readonly prependZip64Locator?: boolean;
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(input: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of input) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Builds a real local-header + central-directory + EOCD zip in memory for tests. */
export function buildZip(
  entries: readonly ZipFixtureEntry[],
  options: ZipFixtureOptions = {},
): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8');
    const raw =
      typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : Buffer.from(entry.data);
    const method = entry.method ?? 8;
    const compressed = method === 0 ? raw : deflateRawSync(raw);
    const crc = crc32(raw);
    const flags = entry.flags ?? 0;
    const localFlags = entry.localFlags ?? flags;
    const localExtra = Buffer.from(entry.localExtra ?? new Uint8Array(0));
    const centralExtra = Buffer.from(entry.centralExtra ?? new Uint8Array(0));

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(localFlags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.byteLength, 18);
    local.writeUInt32LE(raw.byteLength, 22);
    local.writeUInt16LE(name.byteLength, 26);
    local.writeUInt16LE(localExtra.byteLength, 28);
    locals.push(local, name, localExtra, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.byteLength, 20);
    central.writeUInt32LE(raw.byteLength, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt16LE(centralExtra.byteLength, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(options.diskStart ?? 0, 34);
    central.writeUInt32LE(localOffset, 42);
    centrals.push(central, name, centralExtra);

    localOffset += 30 + name.byteLength + localExtra.byteLength + compressed.byteLength;
  }

  const localPart = Buffer.concat(locals);
  const centralPart = Buffer.concat(centrals);
  const locator = Buffer.alloc(options.prependZip64Locator ? 20 : 0);
  if (locator.byteLength === 20) {
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeUInt32LE(1, 16);
  }
  const comment = Buffer.from(options.comment ?? '', 'utf8');
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(options.diskNumber ?? 0, 4);
  eocd.writeUInt16LE(options.cdDisk ?? 0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralPart.byteLength, 12);
  eocd.writeUInt32LE(localPart.byteLength, 16);
  eocd.writeUInt16LE(comment.byteLength, 20);

  return Uint8Array.from(Buffer.concat([localPart, centralPart, locator, eocd, comment]));
}
