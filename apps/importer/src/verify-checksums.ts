import { readFileSync, statSync } from 'node:fs';
import { NotNoteError } from '@notnote/shared';
import { listChecksums, type ExportedChecksum } from './checksums.js';
import { reading } from './inspect.js';

const JSON_NAME = /\.json$/i;
const BYTE_ORDER_MARK = /^\ufeff/;
const TEXT_LINE = /^(\\?)([0-9a-fA-F]{64})(?:  | \*)([^\t ].*)$/;
const JSON_SHA256 = /^[\da-f]{64}$/i;
const UNLISTABLE_PATH = /^-$|\p{Cc}/u;

export interface ChecksumMismatch {
  readonly problem: 'changed' | 'missing' | 'unlisted';
  readonly path: string;
  readonly expected: string | null;
  readonly actual: string | null;
}

export interface ChecksumVerification {
  readonly matched: number;
  readonly listed: number;
  readonly mismatches: readonly ChecksumMismatch[];
}

export function verifyChecksums(exportPath: string, listPath: string): ChecksumVerification {
  const actuals = listChecksums(exportPath, { asTextList: false });
  const entries = readChecksumList(listPath);
  return compareChecksumList(entries, actuals);
}

export function compareChecksumList(
  entries: readonly ExportedChecksum[],
  actuals: readonly ExportedChecksum[],
): ChecksumVerification {
  const actualByPath = new Map<string, string>(actuals.map(({ path, sha256 }) => [path, sha256]));
  const listedPaths = new Set<string>();
  const changed: ChecksumMismatch[] = [];
  const missing: ChecksumMismatch[] = [];
  let matched = 0;

  for (const { path, sha256 } of entries) {
    listedPaths.add(path);
    const actual = actualByPath.get(path);
    if (actual === undefined) {
      missing.push({ problem: 'missing', path, expected: sha256, actual: null });
    } else if (actual !== sha256) {
      changed.push({ problem: 'changed', path, expected: sha256, actual });
    } else {
      matched += 1;
    }
  }

  const unlisted: ChecksumMismatch[] = [];
  for (const { path, sha256 } of actuals) {
    if (!listedPaths.has(path)) {
      unlisted.push({ problem: 'unlisted', path, expected: null, actual: sha256 });
    }
  }

  changed.sort(byPath);
  missing.sort(byPath);
  unlisted.sort(byPath);
  return {
    matched,
    listed: entries.length,
    mismatches: [...changed, ...missing, ...unlisted],
  };
}

function readChecksumList(listPath: string): ExportedChecksum[] {
  const entries = isJsonListFile(listPath)
    ? readJsonEntries(listPath)
    : readTextEntries(reading(listPath, () => readFileSync(listPath, 'utf8')));
  if (
    entries === undefined ||
    entries.length === 0 ||
    new Set(entries.map(({ path }) => path)).size !== entries.length
  ) {
    throw invalidList(listPath);
  }
  return entries;
}

function invalidList(listPath: string): NotNoteError {
  return new NotNoteError(
    'unreadable',
    `Cannot read ${listPath}: it is not a checksums list, save one with checksums or checksums --json`,
  );
}

function isJsonListFile(listPath: string): boolean {
  if (!JSON_NAME.test(listPath)) {
    return false;
  }
  return reading(listPath, () => statSync(listPath, { throwIfNoEntry: false }))?.isFile() ?? false;
}

function readJsonEntries(listPath: string): ExportedChecksum[] | undefined {
  const value = parseJson(reading(listPath, () => readFileSync(listPath, 'utf8')));
  if (!isObject(value) || !Array.isArray(value.checksums)) {
    return undefined;
  }
  const items: unknown[] = value.checksums;
  const entries: ExportedChecksum[] = [];
  for (const item of items) {
    if (
      !isObject(item) ||
      typeof item.path !== 'string' ||
      item.path === '' ||
      typeof item.sha256 !== 'string' ||
      !JSON_SHA256.test(item.sha256)
    ) {
      return undefined;
    }
    entries.push({ path: item.path, sha256: item.sha256.toLowerCase() });
  }
  return entries;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text.replace(BYTE_ORDER_MARK, ''));
  } catch {
    return undefined;
  }
}

function readTextEntries(text: string): ExportedChecksum[] | undefined {
  const entries: ExportedChecksum[] = [];
  for (const piece of text.replace(BYTE_ORDER_MARK, '').split('\n')) {
    const line = piece.endsWith('\r') ? piece.slice(0, -1) : piece;
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const match = TEXT_LINE.exec(line);
    if (match === null) {
      return undefined;
    }
    const [, marker = '', sha256 = '', raw = ''] = match;
    const path = marker === '' ? raw : decodeEscapedPath(raw);
    if (path === undefined || UNLISTABLE_PATH.test(path)) {
      return undefined;
    }
    entries.push({ path, sha256: sha256.toLowerCase() });
  }
  return entries;
}

function decodeEscapedPath(raw: string): string | undefined {
  let path = '';
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw.charAt(index);
    if (char !== '\\') {
      path += char;
    } else if (raw.charAt(index + 1) !== '\\') {
      return undefined;
    } else {
      path += '\\';
      index += 1;
    }
  }
  return path;
}

function byPath(a: { readonly path: string }, b: { readonly path: string }): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}
