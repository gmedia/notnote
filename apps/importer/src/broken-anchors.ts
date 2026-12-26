import { isUtf8 } from 'node:buffer';
import { readFileSync, statSync } from 'node:fs';
import { crc32, inflateRawSync } from 'node:zlib';
import { NotNoteError } from '@notnote/shared';
import {
  findPages,
  htmlExportFromFiles,
  openHtmlExport,
  reading,
  resolveLink,
  type HtmlExport,
} from './inspect.js';
import { scanAnchors, type AnchorScan } from './links.js';
import type { ExportFile } from './zip.js';

const HTML_NAME = /\.html$/i;
const TOP_FRAGMENT = /^top$/i;
const NON_LOCAL_BEFORE_HASH = /^(?:\/\/|[a-z][a-z\d+.-]*:)/i;
const TEXT_FRAGMENT_PREFIX = ':~:text=';
const PERCENT = 0x25;
const ZIP_NAME = /\.zip$/i;
const ZIP_END_SIGNATURE = 0x06054b50;
const ZIP_END_SIZE = 22;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_LOCATOR_SIZE = 20;
const ZIP_LIST_SIGNATURE = 0x02014b50;
const ZIP_LIST_SIZE = 46;
const ZIP_LOCAL_SIGNATURE = 0x04034b50;
const ZIP_LOCAL_SIZE = 30;
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;
const MAX_ZIP_SIZE = 2 ** 31 - 1;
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
const FOLDER_NAME_END = /\/$/;
const ABSOLUTE_NAME = /^(?:[a-z]:)?\//i;

const decoder = new TextDecoder();

export interface BrokenAnchor {
  readonly page: string;
  readonly target: string;
  readonly fragment: string;
}

export interface BrokenAnchors {
  readonly pages: number;
  readonly links: number;
  readonly broken: readonly BrokenAnchor[];
}

interface Candidate {
  readonly target: string;
  readonly fragment: string;
}

interface ZipSource {
  readonly path: string;
  readonly part: string | undefined;
  readonly bytes: Buffer;
}

interface ZipItem {
  readonly source: ZipSource;
  readonly name: string;
  readonly isEncrypted: boolean;
  readonly method: number;
  readonly checksum: number;
  readonly packedSize: number;
  readonly size: number;
  readonly headerStart: number;
}

export function listBrokenAnchors(path: string): BrokenAnchors {
  const opened = openAnchorsExport(path);
  const sources = findPages(opened.counted);
  const htmlFilesByNfc = new Map<string, ExportFile>();
  for (const file of opened.exported) {
    if (HTML_NAME.test(file.name)) {
      htmlFilesByNfc.set(file.name.normalize('NFC'), file);
    }
  }
  const htmlNames = new Set(htmlFilesByNfc.keys());
  const scanCache = new Map<string, AnchorScan>();

  const perPage: Array<{ page: string; candidates: Candidate[] }> = [];
  let links = 0;

  for (const { file } of sources) {
    const page = file.name.normalize('NFC');
    const html = reading(file.name, file.readText);
    const scan = scanAnchors(html);
    scanCache.set(page, scan);

    const seen = new Map<string, Set<string>>();
    const candidates: Candidate[] = [];
    for (const href of scan.hrefs) {
      const hashIndex = href.indexOf('#');
      if (hashIndex === -1) {
        continue;
      }
      const beforeHash = href.slice(0, hashIndex);
      const rawFragment = href.slice(hashIndex + 1);
      if (
        NON_LOCAL_BEFORE_HASH.test(beforeHash) ||
        rawFragment === '' ||
        rawFragment.startsWith(TEXT_FRAGMENT_PREFIX)
      ) {
        continue;
      }

      const target =
        beforeHash === '' || beforeHash.startsWith('?')
          ? page
          : resolveLink(file.name, beforeHash, htmlNames);
      if (!htmlFilesByNfc.has(target)) {
        continue;
      }

      const fragment = decodeFragment(rawFragment);
      let fragments = seen.get(target);
      if (fragments === undefined) {
        fragments = new Set<string>();
        seen.set(target, fragments);
      }
      if (fragments.has(fragment)) {
        continue;
      }
      fragments.add(fragment);
      candidates.push({ target, fragment });
    }

    links += candidates.length;
    perPage.push({ page, candidates });
  }

  const broken: BrokenAnchor[] = [];
  for (const { page, candidates } of perPage) {
    for (const { target, fragment } of candidates) {
      if (TOP_FRAGMENT.test(fragment)) {
        continue;
      }
      const scan = targetScan(target, htmlFilesByNfc, scanCache);
      if (scan.ids.has(fragment) || scan.anchorNames.has(fragment)) {
        continue;
      }
      broken.push({ page, target, fragment });
    }
  }
  broken.sort(byPageTargetFragment);

  return { pages: sources.length, links, broken };
}

function openAnchorsExport(path: string): HtmlExport {
  if (!ZIP_NAME.test(path)) {
    return openHtmlExport(path);
  }
  const stats = reading(path, () => statSync(path, { throwIfNoEntry: false }));
  if (stats === undefined) {
    throw new NotNoteError('export_not_found', `Cannot inspect ${path}: it does not exist`);
  }
  if (!stats.isFile()) {
    return openHtmlExport(path);
  }
  if (stats.size > MAX_ZIP_SIZE) {
    throw zipUnsupported(path, 'it is 2 GiB or larger');
  }
  const bytes = reading(path, () => readFileSync(path));
  const files = readZipFiles(path, stats.size, bytes);
  return htmlExportFromFiles(path, files, false);
}

function readZipFiles(path: string, size: number, bytes: Buffer): ExportFile[] {
  if (size > MAX_ZIP_SIZE) {
    throw zipUnsupported(path, 'it is 2 GiB or larger');
  }
  const items = new Map<string, ZipItem>();
  addZipItems(items, { path, part: undefined, bytes });

  const parts = [...items.values()]
    .filter((item) => PART_NAME.test(item.name))
    .sort((a, b) => zipPartNumber(a) - zipPartNumber(b));
  const expandedSize = parts
    .filter((part) => part.method !== STORED)
    .reduce((total, part) => total + part.size, 0);
  if (expandedSize > MAX_ZIP_SIZE) {
    throw zipUnsupported(path, 'its compressed parts expand to 2 GiB or more');
  }

  for (const part of parts) {
    items.delete(part.name);
  }
  for (const part of parts) {
    addZipItems(items, { path, part: part.name, bytes: readZipContent(part) });
  }

  return [...items.values()]
    .sort((a, b) => compareText(zipItemExportName(a), zipItemExportName(b)))
    .map((item) => ({
      name: zipItemExportName(item),
      readText: () => readZipContent(item).toString('utf8'),
      readSize: () => item.size,
      readPieces: () => [readZipContent(item)],
    }));
}

function zipItemExportName(item: ZipItem): string {
  return item.source.part === undefined ? item.name : `${item.source.part}/${item.name}`;
}

function addZipItems(items: Map<string, ZipItem>, source: ZipSource): void {
  for (const item of listZipEntries(source)) {
    if (!FOLDER_NAME_END.test(item.name)) {
      items.set(zipItemExportName(item), item);
    }
  }
}

function listZipEntries(source: ZipSource): ZipItem[] {
  const { path, part, bytes } = source;
  const end = findZipEndRecord(bytes);
  if (end === -1) {
    throw zipDamaged(path, part);
  }
  if (hasZip64EndRecord(bytes, end)) {
    throw zipUnsupported(path, `${part ?? 'it'} uses ZIP64`);
  }

  const isSplit = bytes.readUInt32LE(end + 4) !== 0;
  const listSize = bytes.readUInt32LE(end + 12);
  let position = bytes.readUInt32LE(end + 16);
  if (isSplit || position + listSize !== end) {
    throw zipDamaged(path, part);
  }

  const starts: number[] = [];
  for (let count = bytes.readUInt16LE(end + 10); count > 0; count -= 1) {
    if (position + ZIP_LIST_SIZE > end || bytes.readUInt32LE(position) !== ZIP_LIST_SIGNATURE) {
      throw zipDamaged(path, part);
    }
    starts.push(position);
    position +=
      ZIP_LIST_SIZE +
      bytes.readUInt16LE(position + 28) +
      bytes.readUInt16LE(position + 30) +
      bytes.readUInt16LE(position + 32);
  }
  if (position !== end) {
    throw zipDamaged(path, part);
  }

  return starts.map((start) => readZipEntry(source, start));
}

function findZipEndRecord(bytes: Buffer): number {
  const last = bytes.length - ZIP_END_SIZE;
  for (let start = last; start >= Math.max(0, last - MAX_UINT16); start -= 1) {
    if (
      bytes.readUInt32LE(start) === ZIP_END_SIGNATURE &&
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

function readZipEntry(source: ZipSource, start: number): ZipItem {
  const { bytes } = source;
  const nameStart = start + ZIP_LIST_SIZE;
  const nameBytes = bytes.subarray(nameStart, nameStart + bytes.readUInt16LE(start + 28));
  const name = nameBytes.toString('utf8');
  const problem = isUtf8(nameBytes) ? zipNameProblem(name) : 'is not valid UTF-8';
  if (problem !== undefined) {
    throw zipUnsupported(source.path, `the name ${name} ${problem}`);
  }

  const packedSize = bytes.readUInt32LE(start + 20);
  const size = bytes.readUInt32LE(start + 24);
  const headerStart = bytes.readUInt32LE(start + 42);
  const disk = bytes.readUInt16LE(start + 34);
  if ([packedSize, size, headerStart].includes(MAX_UINT32) || disk === MAX_UINT16) {
    throw zipUnsupported(source.path, `${source.part ?? 'it'} uses ZIP64`);
  }

  return {
    source,
    name,
    isEncrypted: (bytes.readUInt16LE(start + 8) & ENCRYPTED_FLAG) !== 0,
    method: bytes.readUInt16LE(start + 10),
    checksum: bytes.readUInt32LE(start + 16),
    packedSize,
    size,
    headerStart,
  };
}

function zipNameProblem(name: string): string | undefined {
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

function zipPartNumber({ name }: ZipItem): number {
  return Number(PART_NAME.exec(name)?.[1]);
}

function readZipContent(item: ZipItem): Buffer {
  const { path, part, bytes } = item.source;
  const label = part === undefined ? item.name : `${part}/${item.name}`;
  if (item.isEncrypted) {
    throw zipUnsupported(path, `${label} is encrypted`);
  }
  if (item.method !== STORED && item.method !== DEFLATED) {
    throw zipUnsupported(path, `${label} uses compression method ${item.method}`);
  }

  const packed = zipPackedBytes(bytes, item);
  const content = item.method === STORED ? packed : packed && inflateZip(packed, item.size);
  if (content?.length !== item.size || crc32(content) !== item.checksum) {
    throw zipDamaged(path, label);
  }
  return content;
}

function zipPackedBytes(bytes: Buffer, item: ZipItem): Buffer | undefined {
  const { headerStart, packedSize } = item;
  if (
    headerStart + ZIP_LOCAL_SIZE > bytes.length ||
    bytes.readUInt32LE(headerStart) !== ZIP_LOCAL_SIGNATURE
  ) {
    return undefined;
  }
  const start =
    headerStart +
    ZIP_LOCAL_SIZE +
    bytes.readUInt16LE(headerStart + 26) +
    bytes.readUInt16LE(headerStart + 28);
  return start + packedSize > bytes.length ? undefined : bytes.subarray(start, start + packedSize);
}

function inflateZip(packed: Buffer, size: number): Buffer | undefined {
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

function zipDamaged(path: string, entry: string | undefined): NotNoteError {
  const cause = entry === undefined ? '' : ` (${entry})`;
  return new NotNoteError(
    'export_damaged',
    `Cannot inspect ${path}: the file is incomplete or damaged${cause}, download it again`,
  );
}

function zipUnsupported(path: string, reason: string): NotNoteError {
  return new NotNoteError(
    'export_unsupported',
    `Cannot inspect ${path}: ${reason}, unzip it and its parts into one folder and inspect that`,
  );
}

function targetScan(
  target: string,
  htmlFilesByNfc: ReadonlyMap<string, ExportFile>,
  scanCache: Map<string, AnchorScan>,
): AnchorScan {
  const cached = scanCache.get(target);
  if (cached !== undefined) {
    return cached;
  }
  const file = htmlFilesByNfc.get(target);
  if (file === undefined) {
    throw new Error(`Missing cached target: ${target}`);
  }
  const scan = scanAnchors(reading(file.name, file.readText));
  scanCache.set(target, scan);
  return scan;
}

function decodeFragment(rawFragment: string): string {
  if (!rawFragment.includes('%')) {
    return decoder.decode(Buffer.from(rawFragment, 'utf8'));
  }

  const bytes = Buffer.alloc(Buffer.byteLength(rawFragment, 'utf8'));
  let offset = 0;
  let position = 0;
  while (position < rawFragment.length) {
    if (rawFragment.charCodeAt(position) === PERCENT) {
      const high = hexValue(rawFragment.charCodeAt(position + 1));
      const low = hexValue(rawFragment.charCodeAt(position + 2));
      if (high !== -1 && low !== -1) {
        bytes[offset] = high * 16 + low;
        offset += 1;
        position += 3;
        continue;
      }
      bytes[offset] = PERCENT;
      offset += 1;
      position += 1;
      continue;
    }

    const nextPercent = rawFragment.indexOf('%', position + 1);
    const end = nextPercent === -1 ? rawFragment.length : nextPercent;
    offset += bytes.write(rawFragment.slice(position, end), offset, 'utf8');
    position = end;
  }

  return decoder.decode(bytes.subarray(0, offset));
}

function hexValue(code: number): number {
  if (code >= 48 && code <= 57) {
    return code - 48;
  }
  if (code >= 65 && code <= 70) {
    return code - 55;
  }
  if (code >= 97 && code <= 102) {
    return code - 87;
  }
  return -1;
}

function byPageTargetFragment(a: BrokenAnchor, b: BrokenAnchor): number {
  return (
    compareText(a.page, b.page) ||
    compareText(a.target, b.target) ||
    compareText(a.fragment, b.fragment)
  );
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
