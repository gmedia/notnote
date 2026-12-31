import { IMAGE_HEAD_BYTES, detectImageType } from '@notnote/shared';

export interface AttachmentAssetRef {
  readonly path: string;
  readonly bytes: Uint8Array | undefined;
}

export interface AttachmentIndex<T extends AttachmentAssetRef> {
  readonly byPath: ReadonlyMap<string, T>;
  readonly byBaseName: ReadonlyMap<string, readonly T[]>;
}

export type AttachmentResolution<T extends AttachmentAssetRef> =
  | { readonly kind: 'ready'; readonly asset: T }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly string[] }
  | { readonly kind: 'other' };

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const DRIVE = /^[a-z]:\//i;
const CONTROL_CHARACTER = /\p{Cc}/u;

const folderOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** Only byte signatures both the API and the page editor show as an image. SVG is a file. */
export function attachmentBlockType(bytes: Uint8Array): 'image' | 'file' {
  return detectImageType(bytes.subarray(0, IMAGE_HEAD_BYTES)) === null ? 'file' : 'image';
}

/** Indexes uploadable binary assets by exact ZIP path and by base name. */
export function createAttachmentIndex<T extends AttachmentAssetRef>(
  assets: readonly T[],
): AttachmentIndex<T> {
  const byPath = new Map<string, T>();
  const byBaseName = new Map<string, T[]>();
  for (const asset of assets) {
    if (asset.bytes === undefined) continue;
    byPath.set(asset.path, asset);
    const base = nameOf(asset.path);
    const list = byBaseName.get(base);
    if (list === undefined) byBaseName.set(base, [asset]);
    else list.push(asset);
  }
  return { byPath, byBaseName };
}

function decodeAddress(href: string): string | null {
  if (href === '' || href.charCodeAt(0) === 35 || href.charCodeAt(0) === 63) return null;
  if (SCHEME.test(href) || DRIVE.test(href) || href.startsWith('//')) return null;
  const hashAt = href.indexOf('#');
  const queryAt = href.indexOf('?');
  let end = href.length;
  if (hashAt >= 0) end = hashAt;
  if (queryAt >= 0 && queryAt < end) end = queryAt;
  const address = end === href.length ? href : href.slice(0, end);
  if (address === '') return null;
  let decoded = address;
  if (address.includes('%')) {
    try {
      decoded = decodeURIComponent(address);
    } catch {
      // A literal `%` that is not an escape belongs to the file name.
    }
  }
  const normalized = decoded.normalize('NFC');
  if (normalized.includes('\\') || CONTROL_CHARACTER.test(normalized)) return null;
  return normalized;
}

/** Normalizes `.` and `..` without escaping above the ZIP root; lookup is in an in-memory map only. */
function relativeZipPath(baseFolder: string, relative: string): string {
  const parts = baseFolder === '' ? [] : baseFolder.split('/');
  for (const part of relative.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join('/');
}

/**
 * Finds a binary entry of the ZIP for a Markdown image or link address: the referencing file's
 * folder, then the export root (decoded NFC paths compared case-sensitively), then a unique base name.
 */
export function resolveAttachment<T extends AttachmentAssetRef>(
  index: AttachmentIndex<T>,
  href: string,
  fromPath: string,
): AttachmentResolution<T> {
  const decoded = decodeAddress(href);
  if (decoded === null) return { kind: 'other' };

  const candidates = decoded.startsWith('/')
    ? [relativeZipPath('', decoded)]
    : [relativeZipPath(folderOf(fromPath), decoded), relativeZipPath('', decoded)];
  for (const candidate of new Set(candidates)) {
    const exact = index.byPath.get(candidate);
    if (exact !== undefined) return { kind: 'ready', asset: exact };
  }

  const matches = index.byBaseName.get(nameOf(decoded)) ?? [];
  if (matches.length === 0) return { kind: 'other' };
  const [only] = matches;
  if (matches.length === 1 && only !== undefined) return { kind: 'ready', asset: only };
  return { kind: 'ambiguous', candidates: matches.map(({ path }) => path) };
}
