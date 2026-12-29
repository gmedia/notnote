import { ACCESS_LEVELS, atLeast } from '@notnote/permissions';
import type { AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import { resolveStubUserId } from './subject.js';
import type { JoinInfo } from './subject.js';

export type ScheduleRevalidation = (fn: () => void, intervalMs: number) => () => void;

/** `revoked`: access was denied. `unverified`: it could not be confirmed in time. */
export type DenialReason = 'revoked' | 'unverified';

export interface AccessCheck {
  readonly verdict: 'allowed' | DenialReason;
  /** The check proves access at this time, not at the time its result arrived. */
  readonly startedAt: number;
}

export interface RevalidationHandle {
  stop(): void;
  /** False after a denial. Denies access itself when the last proof of it is too old. */
  isCurrent(): boolean;
}

interface Identity {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
}

interface RevalidationManagerOptions {
  readonly authorize: (info: JoinInfo) => Promise<unknown>;
  readonly intervalMs: number;
  readonly scheduleRevalidation?: ScheduleRevalidation;
  /** Milliseconds of a monotonic clock. */
  readonly now?: () => number;
}

export interface RevalidationManager {
  /** Runs one access check, or joins the one that is running for the same user and page. */
  check(identity: Identity): Promise<AccessCheck>;
  /** Rechecks access until stopped. All sockets of one user on one page share the checks. */
  start(
    identity: Identity,
    onDenied: (reason: DenialReason) => void,
    authorizedAt?: number,
  ): RevalidationHandle;
  stopAll(): void;
}

interface AccessGroup {
  readonly members: Map<RevalidationHandle, (reason: DenialReason) => void>;
  lastAuthorizedAt: number;
  checking: boolean;
  disposeTimer: (() => void) | null;
}

const DEFAULT_REVALIDATE_INTERVAL_MS = 2000;
const MIN_REVALIDATE_INTERVAL_MS = 1500;
const MAX_REVALIDATE_INTERVAL_MS = 3000;
/**
 * Product spec 3.2 allows 10 s after the revoking commit. A tick finds a stale proof at most one
 * interval late, so access ends after 4 s + 3 s in the worst case.
 */
export const MAX_REVALIDATION_STALENESS_MS = 4000;

export function parseRevalidateInterval(value: number | undefined): number {
  const intervalMs = value ?? DEFAULT_REVALIDATE_INTERVAL_MS;
  if (
    !Number.isInteger(intervalMs) ||
    intervalMs < MIN_REVALIDATE_INTERVAL_MS ||
    intervalMs > MAX_REVALIDATE_INTERVAL_MS
  ) {
    throw new Error('revalidateIntervalMs must be an integer between 1500 and 3000');
  }
  return intervalMs;
}

const defaultScheduleRevalidation: ScheduleRevalidation = (fn, intervalMs) => {
  const timer = setInterval(fn, intervalMs);
  let cancelled = false;
  return () => {
    if (cancelled) {
      return;
    }
    cancelled = true;
    clearInterval(timer);
  };
};

function isAccessLevel(value: string): value is AccessLevel {
  return ACCESS_LEVELS.some((level) => level === value);
}

export function isEditAuthorized(result: unknown): boolean {
  if (result === undefined || result === true) {
    return true;
  }
  if (typeof result === 'string' && isAccessLevel(result)) {
    return atLeast(result, 'edit');
  }
  return false;
}

function isExplicitDenial(error: unknown): boolean {
  return error instanceof NotNoteError && error.code === 'forbidden';
}

export function createRevalidationManager(
  options: RevalidationManagerOptions,
): RevalidationManager {
  const authorize = options.authorize;
  const intervalMs = options.intervalMs;
  const schedule = options.scheduleRevalidation ?? defaultScheduleRevalidation;
  // The wall clock can jump back and would then keep a revoked socket open.
  const now = options.now ?? (() => performance.now());
  const groups = new Map<string, AccessGroup>();
  const running = new Map<string, { startedAt: number; result: Promise<AccessCheck> }>();

  const isStale = (since: number): boolean => now() - since > MAX_REVALIDATION_STALENESS_MS;

  const runCheck = async (info: JoinInfo, startedAt: number): Promise<AccessCheck> => {
    try {
      const allowed = isEditAuthorized(await authorize(info));
      return { verdict: allowed ? 'allowed' : 'revoked', startedAt };
    } catch (error) {
      return { verdict: isExplicitDenial(error) ? 'revoked' : 'unverified', startedAt };
    }
  };

  const keyOf = (info: JoinInfo): string => `${info.workspaceId}:${info.pageId}:${info.userId}`;

  const infoOf = (identity: Identity): JoinInfo => ({
    workspaceId: identity.workspaceId,
    pageId: identity.pageId,
    subject: identity.subject,
    userId: resolveStubUserId(identity.subject),
  });

  const check = (identity: Identity): Promise<AccessCheck> => {
    const info = infoOf(identity);
    const key = keyOf(info);
    const current = running.get(key);
    // The result of a check that hangs longer than this would be stale on arrival.
    if (current !== undefined && !isStale(current.startedAt)) {
      return current.result;
    }
    const startedAt = now();
    const result = runCheck(info, startedAt);
    const entry = { startedAt, result };
    running.set(key, entry);
    void result.then(() => {
      if (running.get(key) === entry) {
        running.delete(key);
      }
    });
    return result;
  };

  const closeGroup = (key: string, group: AccessGroup): void => {
    group.members.clear();
    if (groups.get(key) === group) {
      groups.delete(key);
    }
    group.disposeTimer?.();
    group.disposeTimer = null;
  };

  const denyGroup = (key: string, group: AccessGroup, reason: DenialReason): void => {
    const callbacks = [...group.members.values()];
    closeGroup(key, group);
    for (const onDenied of callbacks) {
      onDenied(reason);
    }
  };

  const runTick = async (key: string, group: AccessGroup, identity: Identity): Promise<void> => {
    // Before the in-flight test: a check that hangs must not keep access alive.
    if (isStale(group.lastAuthorizedAt)) {
      denyGroup(key, group, 'unverified');
      return;
    }
    if (group.checking) {
      return;
    }
    group.checking = true;
    const { verdict, startedAt } = await check(identity);
    group.checking = false;
    if (group.members.size === 0) {
      return;
    }
    if (verdict === 'revoked') {
      denyGroup(key, group, 'revoked');
      return;
    }
    if (verdict === 'allowed') {
      group.lastAuthorizedAt = Math.max(group.lastAuthorizedAt, startedAt);
    }
    if (isStale(group.lastAuthorizedAt)) {
      denyGroup(key, group, 'unverified');
    }
  };

  const openGroup = (key: string, identity: Identity, authorizedAt: number): AccessGroup => {
    const group: AccessGroup = {
      members: new Map(),
      lastAuthorizedAt: authorizedAt,
      checking: false,
      disposeTimer: null,
    };
    groups.set(key, group);
    group.disposeTimer = schedule(() => {
      if (group.members.size > 0) {
        void runTick(key, group, identity);
      }
    }, intervalMs);
    return group;
  };

  return {
    check,
    start(identity, onDenied, authorizedAt = now()) {
      const key = keyOf(infoOf(identity));
      const group = groups.get(key) ?? openGroup(key, identity, authorizedAt);
      group.lastAuthorizedAt = Math.max(group.lastAuthorizedAt, authorizedAt);
      const handle: RevalidationHandle = {
        stop() {
          if (group.members.delete(handle) && group.members.size === 0) {
            closeGroup(key, group);
          }
        },
        isCurrent() {
          if (group.members.has(handle) && isStale(group.lastAuthorizedAt)) {
            denyGroup(key, group, 'unverified');
          }
          return group.members.has(handle);
        },
      };
      group.members.set(handle, onDenied);
      return handle;
    },
    stopAll() {
      for (const [key, group] of [...groups]) {
        closeGroup(key, group);
      }
    },
  };
}
