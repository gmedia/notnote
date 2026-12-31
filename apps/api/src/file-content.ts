import { createHash } from 'node:crypto';
import { IMAGE_HEAD_BYTES, IMAGE_TYPES, NotNoteError, detectImageType } from '@notnote/shared';
import type { ByteRange } from './s3-storage.js';

/** What the server found out about a file while it was uploaded. */
export interface FileContent {
  readonly type: string;
  readonly size: number;
  readonly sha256: string;
}

export const BINARY_TYPE = 'application/octet-stream';
const MAX_NAME_LENGTH = 200;
const FALLBACK_NAME = 'file';
/** Path separators, what Windows forbids, and characters that show another name than the real one. */
const UNSAFE_NAME_CHARACTERS = /[<>:"/\\|?*\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/gu;

/** Makes the name of a client safe to store, to show and to save. The end of a long name stays. */
export function cleanFileName(raw: string): string {
  const all = [...raw.normalize('NFC').replace(UNSAFE_NAME_CHARACTERS, '_')];
  // One regular expression for both ends would need quadratic time for many spaces in the middle.
  const isInner = (character: string): boolean => !/[\s.]/u.test(character);
  const characters = all.slice(Math.max(0, all.findIndex(isInner)), all.findLastIndex(isInner) + 1);
  if (characters.length === 0) return FALLBACK_NAME;
  const safe = characters.join('');
  if (characters.length <= MAX_NAME_LENGTH) return safe;
  const extension = /\.[\p{L}\p{N}]{1,16}$/u.exec(safe)?.[0] ?? '';
  const kept = MAX_NAME_LENGTH - [...extension].length;
  return characters.slice(0, kept).join('').trimEnd() + extension;
}

/** Reads the content while it passes by. `read` may be called when everything has passed. */
export function measureContent(body: AsyncIterable<Uint8Array>): {
  readonly stream: AsyncIterable<Uint8Array>;
  read(): FileContent;
} {
  const hash = createHash('sha256');
  let head = Buffer.alloc(0);
  let size = 0;
  async function* pass(): AsyncGenerator<Uint8Array, void, undefined> {
    try {
      for await (const chunk of body) {
        const missing = IMAGE_HEAD_BYTES - head.length;
        if (missing > 0) head = Buffer.concat([head, chunk.subarray(0, missing)]);
        hash.update(chunk);
        size += chunk.length;
        yield chunk;
      }
    } catch (error) {
      throw new NotNoteError('upload_aborted', 'The file did not arrive completely', {
        cause: error,
      });
    }
  }
  return {
    stream: pass(),
    read: () => ({ type: detectImageType(head) ?? BINARY_TYPE, size, sha256: hash.digest('hex') }),
  };
}

export function isImageType(type: string): boolean {
  return IMAGE_TYPES.some((image) => image === type);
}

export function contentDisposition(kind: 'inline' | 'attachment', name: string): string {
  const plain = name.replace(/[^\x20-\x7e]|["\\%]/gu, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${kind}; filename="${plain}"; filename*=UTF-8''${encoded}`;
}

/**
 * Reads a `Range` header (RFC 9110). Undefined means the whole file: for no header, for one that is
 * not understood and for several ranges, which a server may ignore. Null means that nothing is there.
 */
export function parseRange(header: string | undefined, size: number): ByteRange | undefined | null {
  const match = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(header ?? '');
  const [, first = '', last = ''] = match ?? [];
  if (first === '' && last === '') return undefined;
  if (first === '') {
    const length = Math.min(Number(last), size);
    return length === 0 ? null : { start: size - length, end: size - 1 };
  }
  const start = Number(first);
  const end = last === '' ? size - 1 : Math.min(Number(last), size - 1);
  if (last !== '' && Number(last) < start) return undefined;
  return start >= size ? null : { start, end };
}

/** Whether an `If-None-Match` header names this version. */
export function matchesEtag(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  return header
    .split(',')
    .map((value) => value.trim().replace(/^W\//, ''))
    .some((value) => value === etag || value === '*');
}
