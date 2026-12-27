import { NotNoteError } from '@notnote/shared';
import type { AccessLevel } from './index.js';
import { resolveChainAccess } from './chain.js';
import type { ChainGrants } from './chain.js';

export const ACL_INVALIDATE_CHANNEL = 'acl:invalidate';
export const ACL_DECISION_TTL_DEFAULT_MS = 2_000;
export const ACL_DECISION_TTL_MAX_MS = 3_000;
export const ACL_VERSION_HINT_TTL_DEFAULT_MS = 1_000;
export const ACL_VERSION_HINT_TTL_MAX_MS = 1_000;
export const ACL_LOAD_MAX_RETRIES = 2;

export interface AclInvalidationMessage {
  readonly workspaceId: string;
  readonly aclVersion: number;
  readonly resourceIds?: readonly string[];
  readonly occurredAt: string;
}

export interface AclDecisionKey {
  readonly workspaceId: string;
  readonly aclVersion: number;
  readonly subjectId: string;
  readonly resourceId: string;
}

export interface AclSubjectResource {
  readonly workspaceId: string;
  readonly subjectId: string;
  readonly resourceId: string;
}

export interface AclDecisionCacheOptions {
  readonly ttlMs?: number;
  readonly now?: () => number;
}

export interface AclGrantSnapshot {
  readonly chain: ChainGrants;
  readonly workspaceDefault?: AccessLevel;
}

export interface AclDecisionStore {
  readonly readWorkspaceAclVersion: (workspaceId: string) => Promise<number> | number;
  readonly readAclGrants: (
    workspaceId: string,
    subjectId: string,
    resourceId: string,
  ) => Promise<AclGrantSnapshot> | AclGrantSnapshot;
}

export interface AclDecisionLookup {
  (key: AclDecisionKey): AccessLevel | undefined;
  (workspaceId: string, aclVersion: number): ReadonlyMap<string, AccessLevel>;
}

export interface AclDecisionCache {
  readonly get: AclDecisionLookup;
  readonly set: (key: AclDecisionKey, level: AccessLevel) => boolean;
  readonly applyInvalidation: (message: AclInvalidationMessage) => boolean;
  readonly observeVersion: (workspaceId: string, aclVersion: number) => boolean;
  readonly knownAclVersion: (workspaceId: string) => number | undefined;
  readonly resolve: (subject: AclSubjectResource, store: AclDecisionStore) => Promise<AccessLevel>;
  readonly clear: () => void;
}

export interface AclVersionHintCacheOptions {
  readonly ttlMs?: number;
  readonly now?: () => number;
}

export interface AclVersionHintCache {
  readonly get: (workspaceId: string) => number | undefined;
  readonly set: (workspaceId: string, aclVersion: number) => void;
  readonly clear: () => void;
}

export interface AclDecisionEntry {
  readonly key: AclDecisionKey;
  readonly level: AccessLevel;
  readonly storedAt: number;
  readonly expiresAt: number;
}

interface HintEntry {
  readonly version: number;
  readonly expiresAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isValidVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
}

function assertWorkspaceId(value: unknown): asserts value is string {
  if (!isNonEmptyString(value)) {
    throw new NotNoteError('invalid_workspace_id', 'workspaceId must be a non-empty string');
  }
}

function assertKeyString(value: unknown): asserts value is string {
  if (!isNonEmptyString(value)) {
    throw new NotNoteError('invalid_acl_key', 'ACL key identifiers must be non-empty strings');
  }
}

function assertVersion(value: unknown): asserts value is number {
  if (!isValidVersion(value)) {
    throw new NotNoteError('invalid_acl_version', 'aclVersion must be a non-negative safe integer');
  }
}

function validateDecisionKey(key: AclDecisionKey): void {
  if (!isRecord(key)) {
    throw new NotNoteError('invalid_acl_key', 'ACL decision key must be an object');
  }
  assertWorkspaceId(key.workspaceId);
  assertKeyString(key.subjectId);
  assertKeyString(key.resourceId);
  assertVersion(key.aclVersion);
}

function validateSubject(subject: AclSubjectResource): void {
  if (!isRecord(subject)) {
    throw new NotNoteError('invalid_acl_key', 'ACL subject must be an object');
  }
  assertWorkspaceId(subject.workspaceId);
  assertKeyString(subject.subjectId);
  assertKeyString(subject.resourceId);
}

function mapKeyOf(key: AclDecisionKey): string {
  return JSON.stringify([key.workspaceId, key.aclVersion, key.subjectId, key.resourceId]);
}

export function parseAclInvalidationMessage(raw: unknown): AclInvalidationMessage {
  if (!isRecord(raw)) {
    throw new NotNoteError('invalid_acl_message', 'Invalid ACL invalidation message');
  }
  const { workspaceId, aclVersion, resourceIds, occurredAt } = raw;
  if (
    !isNonEmptyString(workspaceId) ||
    !isValidVersion(aclVersion) ||
    typeof occurredAt !== 'string' ||
    (resourceIds !== undefined && !isStringArray(resourceIds))
  ) {
    throw new NotNoteError('invalid_acl_message', 'Invalid ACL invalidation message');
  }
  if (resourceIds !== undefined) {
    return { workspaceId, aclVersion, resourceIds: [...resourceIds], occurredAt };
  }
  return { workspaceId, aclVersion, occurredAt };
}

/**
 * In-memory, workspace-versioned ACL decision cache with bounded TTL on an injected monotonic clock.
 * Non-finite clock readings refuse to store or serve entries (fail closed) without throwing.
 */
export function createAclDecisionCache(options: AclDecisionCacheOptions = {}): AclDecisionCache {
  const ttlMs = options.ttlMs ?? ACL_DECISION_TTL_DEFAULT_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > ACL_DECISION_TTL_MAX_MS) {
    throw new NotNoteError('invalid_ttl', 'ACL decision TTL must be finite in (0, 3000] ms');
  }
  const now = options.now ?? (() => performance.now());
  const entries = new Map<string, AclDecisionEntry>();
  const knownByWorkspace = new Map<string, number>();

  function advanceKnown(workspaceId: string, version: number): boolean {
    const current = knownByWorkspace.get(workspaceId);
    if (current !== undefined && version <= current) {
      return false;
    }
    knownByWorkspace.set(workspaceId, version);
    for (const [mapKey, entry] of entries) {
      if (entry.key.workspaceId === workspaceId && entry.key.aclVersion < version) {
        entries.delete(mapKey);
      }
    }
    return true;
  }

  function get(key: AclDecisionKey): AccessLevel | undefined;
  function get(workspaceId: string, aclVersion: number): ReadonlyMap<string, AccessLevel>;
  function get(
    keyOrWorkspace: AclDecisionKey | string,
    aclVersion?: number,
  ): AccessLevel | undefined | ReadonlyMap<string, AccessLevel> {
    if (typeof keyOrWorkspace === 'string') {
      assertWorkspaceId(keyOrWorkspace);
      assertVersion(aclVersion);
      const decisions = new Map<string, AccessLevel>();
      const known = knownByWorkspace.get(keyOrWorkspace);
      if (known === undefined || aclVersion !== known) {
        return decisions;
      }
      const t = now();
      if (!Number.isFinite(t)) {
        return decisions;
      }
      for (const [mapKey, entry] of entries) {
        if (entry.key.workspaceId !== keyOrWorkspace || entry.key.aclVersion !== aclVersion) {
          continue;
        }
        if (t < entry.expiresAt) {
          decisions.set(JSON.stringify([entry.key.subjectId, entry.key.resourceId]), entry.level);
        } else {
          entries.delete(mapKey);
        }
      }
      return decisions;
    }

    validateDecisionKey(keyOrWorkspace);
    const known = knownByWorkspace.get(keyOrWorkspace.workspaceId);
    if (known === undefined || keyOrWorkspace.aclVersion !== known) {
      return undefined;
    }
    const mapKey = mapKeyOf(keyOrWorkspace);
    const entry = entries.get(mapKey);
    if (entry === undefined) {
      return undefined;
    }
    const t = now();
    if (Number.isFinite(t) && t < entry.expiresAt) {
      return entry.level;
    }
    entries.delete(mapKey);
    return undefined;
  }

  function set(key: AclDecisionKey, level: AccessLevel): boolean {
    validateDecisionKey(key);
    if (typeof level !== 'string') {
      throw new NotNoteError('invalid_acl_key', 'ACL decision level must be a string');
    }
    const known = knownByWorkspace.get(key.workspaceId);
    if (known !== undefined && key.aclVersion < known) {
      return false;
    }
    const t = now();
    if (!Number.isFinite(t)) {
      return false;
    }
    advanceKnown(key.workspaceId, key.aclVersion);
    if (knownByWorkspace.get(key.workspaceId) !== key.aclVersion) {
      return false;
    }
    entries.set(mapKeyOf(key), {
      key: {
        workspaceId: key.workspaceId,
        aclVersion: key.aclVersion,
        subjectId: key.subjectId,
        resourceId: key.resourceId,
      },
      level,
      storedAt: t,
      expiresAt: t + ttlMs,
    });
    return true;
  }

  async function resolve(
    subject: AclSubjectResource,
    store: AclDecisionStore,
  ): Promise<AccessLevel> {
    validateSubject(subject);
    const workspaceId = subject.workspaceId;

    async function readVersionChecked(): Promise<number> {
      let value: number;
      try {
        value = await store.readWorkspaceAclVersion(workspaceId);
      } catch (error) {
        throw new NotNoteError('acl_store_read_failed', 'ACL version read failed', {
          cause: error,
        });
      }
      if (!isValidVersion(value)) {
        throw new NotNoteError('acl_store_read_failed', 'Invalid workspace ACL version from store');
      }
      return value;
    }

    async function readSnapshotChecked(): Promise<AclGrantSnapshot> {
      let snapshot: AclGrantSnapshot;
      try {
        snapshot = await store.readAclGrants(workspaceId, subject.subjectId, subject.resourceId);
      } catch (error) {
        throw new NotNoteError('acl_store_read_failed', 'ACL grant read failed', { cause: error });
      }
      if (!isRecord(snapshot) || !Array.isArray(snapshot.chain)) {
        throw new NotNoteError('acl_store_read_failed', 'Invalid ACL grant snapshot from store');
      }
      return snapshot;
    }

    const hitVersion = knownByWorkspace.get(workspaceId);
    if (hitVersion !== undefined) {
      const hit = get({
        workspaceId,
        aclVersion: hitVersion,
        subjectId: subject.subjectId,
        resourceId: subject.resourceId,
      });
      if (hit !== undefined && knownByWorkspace.get(workspaceId) === hitVersion) {
        return hit;
      }
    }

    for (let attempt = 0; attempt <= ACL_LOAD_MAX_RETRIES; attempt += 1) {
      const vBefore = await readVersionChecked();
      const snapshot = await readSnapshotChecked();
      const vAfter = await readVersionChecked();
      const candidate = resolveChainAccess(snapshot.chain, snapshot.workspaceDefault);

      if (vBefore !== vAfter) {
        continue;
      }
      const currentKnown = knownByWorkspace.get(workspaceId);
      if (currentKnown !== undefined && vBefore < currentKnown) {
        continue;
      }
      const storedAt = now();
      if (!Number.isFinite(storedAt)) {
        continue;
      }
      advanceKnown(workspaceId, vBefore);
      if (knownByWorkspace.get(workspaceId) !== vBefore) {
        continue;
      }
      const key: AclDecisionKey = {
        workspaceId,
        aclVersion: vBefore,
        subjectId: subject.subjectId,
        resourceId: subject.resourceId,
      };
      const mapKey = mapKeyOf(key);
      entries.set(mapKey, { key, level: candidate, storedAt, expiresAt: storedAt + ttlMs });
      if (knownByWorkspace.get(workspaceId) !== vBefore) {
        entries.delete(mapKey);
        continue;
      }
      return candidate;
    }

    throw new NotNoteError(
      'acl_version_unstable',
      'ACL version did not remain consistent across loads',
    );
  }

  return {
    get,
    set,
    applyInvalidation: (message: AclInvalidationMessage): boolean => {
      const valid = parseAclInvalidationMessage(message);
      return advanceKnown(valid.workspaceId, valid.aclVersion);
    },
    observeVersion: (workspaceId: string, aclVersion: number): boolean => {
      assertWorkspaceId(workspaceId);
      assertVersion(aclVersion);
      return advanceKnown(workspaceId, aclVersion);
    },
    knownAclVersion: (workspaceId: string): number | undefined => {
      assertWorkspaceId(workspaceId);
      return knownByWorkspace.get(workspaceId);
    },
    resolve,
    clear: (): void => {
      entries.clear();
      knownByWorkspace.clear();
    },
  };
}

/**
 * Returns unexpired entries for exactly `aclVersion` from a snapshot of cache entries.
 * The returned map is keyed by the full `[workspaceId, aclVersion, subjectId, resourceId]` JSON tuple.
 */
export function getCurrentAclDecisions(
  aclVersion: number,
  entries: Iterable<AclDecisionEntry>,
  options: Pick<AclDecisionCacheOptions, 'now'> = {},
): Map<string, AccessLevel> {
  assertVersion(aclVersion);
  const result = new Map<string, AccessLevel>();
  const now = options.now ?? (() => performance.now());
  const t = now();
  if (!Number.isFinite(t)) {
    return result;
  }
  for (const entry of entries) {
    validateDecisionKey(entry.key);
    if (entry.key.aclVersion === aclVersion && t < entry.expiresAt) {
      result.set(mapKeyOf(entry.key), entry.level);
    }
  }
  return result;
}

/**
 * Optional workspace `acl_version` hint cache (ADR-016 line 96). Independent of decision caches:
 * callers that skip hints entirely (zero hint TTL on store reads) satisfy the same staleness bound.
 * Per-workspace high-water marks survive TTL expiry; `clear()` resets both hints and high-water marks.
 */
export function createAclVersionHintCache(
  options: AclVersionHintCacheOptions = {},
): AclVersionHintCache {
  const ttlMs = options.ttlMs ?? ACL_VERSION_HINT_TTL_DEFAULT_MS;
  if (!Number.isFinite(ttlMs) || ttlMs < 0 || ttlMs > ACL_VERSION_HINT_TTL_MAX_MS) {
    throw new NotNoteError('invalid_ttl', 'ACL version hint TTL must be finite in [0, 1000] ms');
  }
  const now = options.now ?? (() => performance.now());
  const hints = new Map<string, HintEntry>();
  const highWaterByWorkspace = new Map<string, number>();

  return {
    get: (workspaceId: string): number | undefined => {
      assertWorkspaceId(workspaceId);
      const entry = hints.get(workspaceId);
      if (entry === undefined) {
        return undefined;
      }
      const t = now();
      if (Number.isFinite(t) && t < entry.expiresAt) {
        return entry.version;
      }
      hints.delete(workspaceId);
      return undefined;
    },
    set: (workspaceId: string, aclVersion: number): void => {
      assertWorkspaceId(workspaceId);
      assertVersion(aclVersion);
      const t = now();
      if (!Number.isFinite(t)) {
        return;
      }
      const highWater = highWaterByWorkspace.get(workspaceId);
      if (highWater !== undefined && highWater > aclVersion) {
        return;
      }
      highWaterByWorkspace.set(workspaceId, aclVersion);
      hints.set(workspaceId, { version: aclVersion, expiresAt: t + ttlMs });
    },
    clear: (): void => {
      hints.clear();
      highWaterByWorkspace.clear();
    },
  };
}
