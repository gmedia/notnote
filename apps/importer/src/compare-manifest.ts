import { readFileSync, statSync } from 'node:fs';
import { NotNoteError } from '@notnote/shared';
import { reading } from './inspect.js';
import {
  readManifest,
  type ExportManifest,
  type ManifestDatabase,
  type ManifestPage,
} from './manifest.js';

const MANIFEST_NAME = /\.json$/i;
const BYTE_ORDER_MARK = /^\ufeff/;
const ID = /^[\da-f]{32}$/;
const SHA256 = /^[\da-f]{64}$/;

export interface ManifestChange {
  readonly change: 'added' | 'removed' | 'changed';
  readonly title: string;
  readonly previousTitle: string | null;
  readonly id: string;
}

export interface ManifestComparison {
  readonly pages: readonly ManifestChange[];
  readonly databases: readonly ManifestChange[];
  readonly unchanged: { readonly pages: number; readonly databases: number };
}

type ManifestEntry = ManifestPage | ManifestDatabase;

interface EntryComparison {
  readonly changes: readonly ManifestChange[];
  readonly unchanged: number;
}

export function compareManifests(oldPath: string, newPath: string): ManifestComparison {
  const oldManifest = readSide(oldPath);
  const newManifest = readSide(newPath);
  const pages = compareEntries(oldManifest.pages, newManifest.pages, haveSameHash);
  const databases = compareEntries(
    oldManifest.databases,
    newManifest.databases,
    (a, b) => haveSameHash(a, b) && a.title === b.title,
  );
  return {
    pages: pages.changes,
    databases: databases.changes,
    unchanged: { pages: pages.unchanged, databases: databases.unchanged },
  };
}

function readSide(path: string): ExportManifest {
  return isManifestFile(path) ? readManifestFile(path) : readManifest(path);
}

function isManifestFile(path: string): boolean {
  if (!MANIFEST_NAME.test(path)) {
    return false;
  }
  return reading(path, () => statSync(path, { throwIfNoEntry: false }))?.isFile() ?? false;
}

function readManifestFile(path: string): ExportManifest {
  const manifest = parseJson(reading(path, () => readFileSync(path, 'utf8')));
  if (isManifest(manifest)) {
    const pages = manifest.pages.toSorted(byId);
    const databases = manifest.databases.toSorted(byId);
    if (!hasRepeatedId(pages) && !hasRepeatedId(databases)) {
      return { pages, databases };
    }
  }
  throw new NotNoteError(
    'unreadable',
    `Cannot read ${path}: it is not a manifest, save one with manifest --json`,
  );
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text.replace(BYTE_ORDER_MARK, ''));
  } catch {
    return undefined;
  }
}

function isManifest(value: unknown): value is ExportManifest {
  return (
    typeof value === 'object' &&
    value !== null &&
    'pages' in value &&
    'databases' in value &&
    isEntryList(value.pages) &&
    isEntryList(value.databases)
  );
}

function isEntryList(value: unknown): value is readonly ManifestEntry[] {
  return Array.isArray(value) && value.every(isEntry);
}

function isEntry(value: unknown): value is ManifestEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    'title' in value &&
    'id' in value &&
    'sha256' in value &&
    typeof value.title === 'string' &&
    typeof value.id === 'string' &&
    typeof value.sha256 === 'string' &&
    ID.test(value.id) &&
    SHA256.test(value.sha256)
  );
}

function hasRepeatedId(sorted: readonly ManifestEntry[]): boolean {
  return sorted.some(({ id }, index) => id === sorted[index + 1]?.id);
}

function compareEntries(
  sortedOld: readonly ManifestEntry[],
  sortedNew: readonly ManifestEntry[],
  isUnchanged: (oldEntry: ManifestEntry, newEntry: ManifestEntry) => boolean,
): EntryComparison {
  const added: ManifestChange[] = [];
  const removed: ManifestChange[] = [];
  const changed: ManifestChange[] = [];
  let unchanged = 0;
  let position = 0;

  for (const newEntry of sortedNew) {
    const { title, id } = newEntry;
    let oldEntry = sortedOld[position];
    while (oldEntry !== undefined && oldEntry.id < id) {
      removed.push(removal(oldEntry));
      position += 1;
      oldEntry = sortedOld[position];
    }
    if (oldEntry?.id !== id) {
      added.push({ change: 'added', title, previousTitle: null, id });
      continue;
    }

    position += 1;
    if (isUnchanged(oldEntry, newEntry)) {
      unchanged += 1;
    } else {
      const previousTitle = oldEntry.title === title ? null : oldEntry.title;
      changed.push({ change: 'changed', title, previousTitle, id });
    }
  }

  const rest = sortedOld.slice(position).map(removal);
  return { changes: [...added, ...removed, ...rest, ...changed], unchanged };
}

function removal({ title, id }: ManifestEntry): ManifestChange {
  return { change: 'removed', title, previousTitle: null, id };
}

function haveSameHash(a: ManifestEntry, b: ManifestEntry): boolean {
  return a.sha256 === b.sha256;
}

function byId(a: ManifestEntry, b: ManifestEntry): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
