import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { runCli } from '../src/cli';

const SIZES_FOLLOW_DATA = 0x8;
const VERSION = 20;
const FIRST_OF_JANUARY_1980 = 0x21;
const LOCAL_EXTRA = Buffer.from('555405000100000000', 'hex');
const LIST_EXTRA = Buffer.from('feca0000', 'hex');
const ENTRY_COMMENT = Buffer.from('made up');

export const END_RECORD_SIZE = 22;

export type Files = Readonly<Record<string, string>>;

export interface ZipEntry {
  readonly name: string | Buffer;
  readonly content?: string | Buffer;
  readonly stored?: boolean;
  readonly packed?: Buffer;
  readonly flags?: number;
  readonly method?: number;
  readonly checksum?: number;
  readonly packedSize?: number;
  readonly size?: number;
  readonly disk?: number;
  readonly headerStart?: number;
}

export function buildZip(entries: readonly ZipEntry[], comment = ''): Buffer {
  const data: Buffer[] = [];
  const list: Buffer[] = [];
  let position = 0;

  for (const entry of entries) {
    const name = toBuffer(entry.name);
    const content = toBuffer(entry.content ?? '');
    const packed = entry.packed ?? (entry.stored ? content : deflateRawSync(content));
    const method = entry.method ?? (entry.stored ? 0 : 8);
    const description = uint16(
      VERSION,
      (entry.flags ?? 0) | SIZES_FOLLOW_DATA,
      method,
      0,
      FIRST_OF_JANUARY_1980,
    );
    const sizes = uint32(
      entry.checksum ?? crc32(content),
      entry.packedSize ?? packed.length,
      entry.size ?? content.length,
    );

    const local = Buffer.concat([
      ...[uint32(0x04034b50), description, uint32(0, 0, 0)],
      ...[uint16(name.length, LOCAL_EXTRA.length), name, LOCAL_EXTRA],
      ...[packed, uint32(0x08074b50), sizes],
    ]);
    list.push(
      ...[uint32(0x02014b50), uint16(VERSION), description, sizes],
      ...[uint16(name.length, LIST_EXTRA.length, ENTRY_COMMENT.length)],
      ...[uint16(entry.disk ?? 0, 0)],
      ...[uint32(0, entry.headerStart ?? position), name, LIST_EXTRA, ENTRY_COMMENT],
    );
    data.push(local);
    position += local.length;
  }

  const listBytes = Buffer.concat(list);
  return Buffer.concat([
    ...[...data, listBytes],
    ...[uint32(0x06054b50), uint16(0, 0, entries.length, entries.length)],
    ...[uint32(listBytes.length, position), uint16(Buffer.byteLength(comment))],
    Buffer.from(comment),
  ]);
}

export function entriesOf(files: Files): ZipEntry[] {
  return Object.entries(files).map(([name, content]) => ({ name, content }));
}

export function inspectZip(bytes: Buffer, name = 'export.zip') {
  return inspectPath(name, (path) => writeFileSync(path, bytes));
}

export function inspectFolder(files: Files) {
  return inspectPath('export', (path) => {
    mkdirSync(path);
    for (const [name, content] of Object.entries(files)) {
      const file = join(path, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  });
}

export function inspectPath(name: string, prepare: (path: string) => void) {
  const parent = mkdtempSync(join(tmpdir(), 'notnote-zip-'));
  const path = join(parent, name);
  let stdout = '';
  let stderr = '';
  try {
    prepare(path);
    const exitCode = runCli(['inspect', path], {
      stdout: { write: (text) => (stdout += text) },
      stderr: { write: (text) => (stderr += text) },
    });
    return { exitCode, stdout, stderr: stderr.replaceAll(`${parent}/`, '') };
  } finally {
    rmSync(parent, { recursive: true });
  }
}

function toBuffer(content: string | Buffer): Buffer {
  return typeof content === 'string' ? Buffer.from(content) : content;
}

function uint16(...values: number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 2);
  values.forEach((value, index) => bytes.writeUInt16LE(value, index * 2));
  return bytes;
}

function uint32(...values: number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32LE(value, index * 4));
  return bytes;
}
