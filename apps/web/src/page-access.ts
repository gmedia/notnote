import { isAccessDenied } from './api.js';
import { withTimeout } from './page-content-sync.js';
import type { PageUpdatesClient } from './page-content-sync.js';
import { NamedTimers, scheduleTimeout } from './schedule.js';
import type { Schedule } from './schedule.js';

/**
 * Product spec 3.2 allows 10 s between a revocation and the page being gone. If one check gets no
 * answer, the next one ends after 4 s + 3 s + 1 s and its own duration.
 */
export const ACCESS_CHECK_INTERVAL_MS = 4_000;
export const ACCESS_CHECK_TIMEOUT_MS = 3_000;
/** Only after the first failure. A server that stays down is asked at the normal interval. */
export const ACCESS_RECHECK_MS = 1_000;

/** Greater than every stored update, so a check reads the permission but no content. */
const AFTER_ALL_UPDATES = '9223372036854775807';

export interface PageVisibility {
  isVisible(): boolean;
  subscribe(listener: () => void): () => void;
}

const documentVisibility: PageVisibility = {
  isVisible: () => document.visibilityState === 'visible',
  subscribe: (listener) => {
    document.addEventListener('visibilitychange', listener);
    return () => document.removeEventListener('visibilitychange', listener);
  },
};

export interface PageAccessOptions {
  readonly client: Pick<PageUpdatesClient, 'replay'>;
  /** The user can no longer read the page. Called once; the checks have stopped. */
  readonly onReadDenied: () => void;
  /** The user can no longer edit the page. Called at most once, before it is known if reading is. */
  readonly onEditDenied: () => void;
  readonly schedule?: Schedule;
  readonly visibility?: PageVisibility;
}

/** Follows what the user may do with the open page. Only a refusal by the API takes access away. */
export class PageAccess {
  private current: 'edit' | 'read' | 'none' = 'edit';
  private stopped = true;
  private checking = false;
  private checkAgain = false;
  private failures = 0;
  private unsubscribe: (() => void) | undefined;
  private readonly timers: NamedTimers<'check'>;
  private readonly visibility: PageVisibility;

  constructor(private readonly options: PageAccessOptions) {
    this.timers = new NamedTimers(options.schedule ?? scheduleTimeout);
    this.visibility = options.visibility ?? documentVisibility;
  }

  get level(): 'edit' | 'read' | 'none' {
    return this.current;
  }

  start(): void {
    this.stopped = false;
    this.unsubscribe = this.visibility.subscribe(() => {
      if (this.visibility.isVisible()) void this.checkNow();
      else this.timers.clear('check');
    });
    this.scheduleNext();
  }

  stop(): void {
    this.stopped = true;
    this.timers.clear('check');
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /** The server refused an edit. Reading may still be allowed, so that is checked at once. */
  editDenied(): void {
    if (this.stopped) return;
    if (this.current === 'edit') {
      this.current = 'read';
      this.options.onEditDenied();
    }
    void this.checkNow();
  }

  readDenied(): void {
    if (this.stopped) return;
    this.stop();
    this.current = 'none';
    this.options.onReadDenied();
  }

  async checkNow(): Promise<void> {
    if (this.stopped) return;
    if (this.checking) {
      // The running check may have started before the event that asks for this one.
      this.checkAgain = true;
      return;
    }
    this.checking = true;
    this.timers.clear('check');
    do {
      this.checkAgain = false;
      await this.runCheck();
    } while (this.checkAgain && !this.stopped);
    this.checking = false;
    this.scheduleNext();
  }

  private async runCheck(): Promise<void> {
    try {
      await withTimeout(ACCESS_CHECK_TIMEOUT_MS, (signal) =>
        this.options.client.replay(AFTER_ALL_UPDATES, 1, signal),
      );
      this.failures = 0;
    } catch (error) {
      if (isAccessDenied(error)) this.readDenied();
      // A lost network or a failing server says nothing about permissions.
      else this.failures += 1;
    }
  }

  private scheduleNext(): void {
    if (this.stopped || !this.visibility.isVisible()) return;
    const delayMs = this.failures === 1 ? ACCESS_RECHECK_MS : ACCESS_CHECK_INTERVAL_MS;
    this.timers.set('check', delayMs, () => void this.checkNow());
  }
}
