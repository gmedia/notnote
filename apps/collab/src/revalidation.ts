import { ACCESS_LEVELS, atLeast } from '@notnote/permissions';
import type { AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import { resolveStubUserId } from './subject.js';
import type { JoinInfo } from './subject.js';

export type ScheduleRevalidation = (fn: () => void, intervalMs: number) => () => void;

export interface RevalidationHandle {
  stop(): void;
}

interface RevalidationManagerOptions {
  readonly authorize: (info: JoinInfo) => Promise<unknown>;
  readonly intervalMs: number;
  readonly scheduleRevalidation?: ScheduleRevalidation;
  readonly now?: () => number;
}

interface RevalidationManager {
  start(
    identity: { readonly workspaceId: string; readonly pageId: string; readonly subject: string },
    onDenied: () => void,
  ): RevalidationHandle;
  stopAll(): void;
}

const DEFAULT_REVALIDATE_INTERVAL_MS = 2000;
const MIN_REVALIDATE_INTERVAL_MS = 1500;
const MAX_REVALIDATE_INTERVAL_MS = 3000;
const MAX_REVALIDATION_STALENESS_MS = 4000;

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
  const now = options.now ?? (() => Date.now());
  const active = new Set<RevalidationHandle>();

  return {
    start(identity, onDenied) {
      let stopped = false;
      let inFlight = false;
      let lastAuthorizedAt = now();
      let disposeTimer: (() => void) | null = null;

      const stop = (): void => {
        if (stopped) {
          return;
        }
        stopped = true;
        if (disposeTimer !== null) {
          disposeTimer();
          disposeTimer = null;
        }
        active.delete(handle);
      };

      const isStale = (): boolean => now() - lastAuthorizedAt > MAX_REVALIDATION_STALENESS_MS;

      const runTick = async (): Promise<void> => {
        try {
          if (isStale()) {
            stop();
            onDenied();
            return;
          }
          const result = await authorize({
            workspaceId: identity.workspaceId,
            pageId: identity.pageId,
            subject: identity.subject,
            userId: resolveStubUserId(identity.subject),
          });
          if (stopped) {
            return;
          }
          if (!isEditAuthorized(result)) {
            stop();
            onDenied();
            return;
          }
          lastAuthorizedAt = now();
        } catch (error) {
          if (stopped) {
            return;
          }
          if (isExplicitDenial(error) || isStale()) {
            stop();
            onDenied();
          }
        } finally {
          inFlight = false;
        }
      };

      const tick = (): void => {
        if (stopped || inFlight) {
          return;
        }
        inFlight = true;
        void runTick();
      };

      const handle: RevalidationHandle = { stop };
      active.add(handle);
      const timerDisposer = schedule(tick, intervalMs);
      if (stopped) {
        timerDisposer();
      } else {
        disposeTimer = timerDisposer;
      }
      return handle;
    },
    stopAll() {
      for (const handle of [...active]) {
        handle.stop();
      }
    },
  };
}
