import { createHash } from 'node:crypto';

export interface ManifestSourceItem {
  readonly key: string;
  readonly kind: string;
  readonly position: number;
  readonly content: unknown;
  readonly schema: unknown;
}

export interface ManifestHashEntry {
  readonly key: string;
  readonly kind: string;
  readonly position: number;
  readonly contentHash: string;
  readonly schemaHash: string;
}

export interface DeltaSyncPlan {
  readonly added: readonly ManifestHashEntry[];
  readonly changed: readonly ManifestHashEntry[];
  readonly moved: readonly ManifestHashEntry[];
  readonly unchanged: readonly ManifestHashEntry[];
  readonly removed: readonly ManifestHashEntry[];
}

function compareCodePointStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function compareManifestOrder(left: ManifestHashEntry, right: ManifestHashEntry): number {
  if (left.position !== right.position) {
    return left.position < right.position ? -1 : 1;
  }
  return compareCodePointStrings(left.key, right.key);
}

function stringifyPrimitive(value: string | number): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new Error('unserializable primitive in canonical JSON');
  }
  return serialized;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function serializeCanonical(value: unknown, seen: Set<object>): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'string') {
    return stringifyPrimitive(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('non-finite number in canonical JSON');
    }
    return Object.is(value, -0) ? '0' : stringifyPrimitive(value);
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new Error('cycle in canonical JSON');
    }
    seen.add(value);
    try {
      const items: readonly unknown[] = value;
      const elements: string[] = [];
      for (let index = 0; index < items.length; index += 1) {
        elements.push(serializeCanonical(items[index], seen));
      }
      return `[${elements.join(',')}]`;
    } finally {
      seen.delete(value);
    }
  }

  if (typeof value === 'object') {
    if (!isPlainRecord(value)) {
      throw new Error('non-plain object in canonical JSON');
    }
    if (seen.has(value)) {
      throw new Error('cycle in canonical JSON');
    }
    seen.add(value);
    try {
      const keys = Object.keys(value).filter((key) => value[key] !== undefined);
      keys.sort(compareCodePointStrings);
      const fields = keys.map(
        (key) => `${stringifyPrimitive(key)}:${serializeCanonical(value[key], seen)}`,
      );
      return `{${fields.join(',')}}`;
    } finally {
      seen.delete(value);
    }
  }

  throw new Error(`unsupported value in canonical JSON: ${typeof value}`);
}

/**
 * Serializes plain JSON data deterministically for hashing.
 *
 * Plain object keys (prototype `Object.prototype` or `null`) are sorted with a codepoint
 * `<`/`>` comparator and keys whose value is `undefined` are omitted (matching JSON object
 * semantics). Array order is preserved and significant; `undefined` array elements or
 * top-level values, non-finite numbers, `bigint`/`function`/`symbol` values, class instances,
 * `Map`/`Set`/`Date` instances, and circular references throw `Error`. Negative zero
 * serializes as `'0'`. Never mutates the input value.
 */
export function canonicalJson(value: unknown): string {
  return serializeCanonical(value, new Set<object>());
}

/** Returns the lowercase hex SHA-256 digest of `canonicalJson(value)` encoded as UTF-8. */
export function hashCanonical(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

/**
 * Validates a source item (`key` and `kind` non-blank strings, `position` a non-negative
 * integer) and hashes its `content` and `schema` independently. Returns a fresh object
 * with exactly the five `ManifestHashEntry` keys.
 */
export function hashManifestItem(item: ManifestSourceItem): ManifestHashEntry {
  if (typeof item.key !== 'string' || item.key.trim() === '') {
    throw new Error('manifest item key must be a non-empty string');
  }
  if (typeof item.kind !== 'string' || item.kind.trim() === '') {
    throw new Error('manifest item kind must be a non-empty string');
  }
  if (!Number.isInteger(item.position) || item.position < 0) {
    throw new Error('manifest item position must be a non-negative integer');
  }

  return {
    key: item.key,
    kind: item.kind,
    position: item.position,
    contentHash: hashCanonical(item.content),
    schemaHash: hashCanonical(item.schema),
  };
}

function indexManifestEntries(
  entries: readonly ManifestHashEntry[],
  label: string,
): Map<string, ManifestHashEntry> {
  const byKey = new Map<string, ManifestHashEntry>();
  for (const entry of entries) {
    if (typeof entry.key !== 'string' || entry.key.trim() === '') {
      throw new Error(`${label} entry key must be a non-empty string`);
    }
    if (typeof entry.kind !== 'string') {
      throw new Error(`${label} entry kind must be a string`);
    }
    if (!Number.isInteger(entry.position) || entry.position < 0) {
      throw new Error(`${label} entry position must be a non-negative integer`);
    }
    if (typeof entry.contentHash !== 'string' || typeof entry.schemaHash !== 'string') {
      throw new Error(`${label} entry hashes must be strings`);
    }
    if (byKey.has(entry.key)) {
      throw new Error(`${label} manifest contains duplicate key: ${entry.key}`);
    }
    byKey.set(entry.key, entry);
  }
  return byKey;
}

function copyHashEntry(entry: ManifestHashEntry): ManifestHashEntry {
  return {
    key: entry.key,
    kind: entry.kind,
    position: entry.position,
    contentHash: entry.contentHash,
    schemaHash: entry.schemaHash,
  };
}

/**
 * Computes a deterministic delta-sync plan from content hashes, schema hashes, `kind`,
 * and `position` — never from `last_edited_time` timestamps.
 *
 * Rejects blank keys, negative or non-integer positions, non-string hashes, and duplicate
 * keys within either input. Every `current` item is placed into exactly one of `added`,
 * `changed` (content, schema, or kind hash/value differs, even when also moved), `moved`
 * (same content/schema/kind, new position), or `unchanged`. `removed` holds previous
 * entries absent from `current`. All five buckets are fresh arrays of fresh entry copies
 * sorted by `(position asc, key codepoint asc)`, and inputs are never mutated.
 */
export function diffManifests(
  previous: readonly ManifestHashEntry[],
  current: readonly ManifestHashEntry[],
): DeltaSyncPlan {
  const prevByKey = indexManifestEntries(previous, 'previous');
  const currByKey = indexManifestEntries(current, 'current');

  const added: ManifestHashEntry[] = [];
  const changed: ManifestHashEntry[] = [];
  const moved: ManifestHashEntry[] = [];
  const unchanged: ManifestHashEntry[] = [];

  const orderedCurrent = [...currByKey.values()].sort(compareManifestOrder);
  for (const item of orderedCurrent) {
    const prior = prevByKey.get(item.key);
    if (prior === undefined) {
      added.push(copyHashEntry(item));
    } else if (
      item.contentHash !== prior.contentHash ||
      item.schemaHash !== prior.schemaHash ||
      item.kind !== prior.kind
    ) {
      changed.push(copyHashEntry(item));
    } else if (item.position !== prior.position) {
      moved.push(copyHashEntry(item));
    } else {
      unchanged.push(copyHashEntry(item));
    }
  }

  const removed = previous
    .filter((entry) => !currByKey.has(entry.key))
    .sort(compareManifestOrder)
    .map(copyHashEntry);

  return { added, changed, moved, unchanged, removed };
}
