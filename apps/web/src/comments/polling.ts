import type { PageVisibility } from '../page-access.js';
import { NamedTimers, scheduleTimeout } from '../schedule.js';
import type { Schedule } from '../schedule.js';

export interface PollingOptions {
  /** Reads once. The signal ends with the polling. It must not reject. */
  readonly run: (signal: AbortSignal) => Promise<void>;
  readonly intervalMs: () => number;
  readonly schedule?: Schedule;
  readonly visibility?: PageVisibility;
}

/** A read that takes long is repeated less often: it may use about a tenth of the time. */
const REST_PER_READ = 9;

const documentVisibility: PageVisibility = {
  isVisible: () => document.visibilityState === 'visible',
  subscribe: (listener) => {
    document.addEventListener('visibilitychange', listener);
    return () => document.removeEventListener('visibilitychange', listener);
  },
};

/**
 * Asks again and again, one request at a time and only while the tab is visible. The API has no push
 * for comments, so this is how the work of others shows up.
 */
export class Polling {
  private readonly timers: NamedTimers<'next'>;
  private readonly visibility: PageVisibility;
  private controller = new AbortController();
  private running = false;
  private again = false;
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly options: PollingOptions) {
    this.timers = new NamedTimers(options.schedule ?? scheduleTimeout);
    this.visibility = options.visibility ?? documentVisibility;
  }

  start(): void {
    this.controller = new AbortController();
    this.unsubscribe = this.visibility.subscribe(() => {
      if (this.visibility.isVisible()) void this.now();
      else this.timers.clear('next');
    });
    void this.now();
  }

  stop(): void {
    this.controller.abort();
    this.timers.clear('next');
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /** Reads at once. While a read runs, another one follows it, because it may be older. */
  async now(): Promise<void> {
    const { signal } = this.controller;
    if (this.unsubscribe === undefined || signal.aborted) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    this.timers.clear('next');
    const startedAt = performance.now();
    do {
      this.again = false;
      await this.options.run(signal);
    } while (this.again && !signal.aborted);
    this.running = false;
    if (!signal.aborted && this.visibility.isVisible()) {
      const rest = (performance.now() - startedAt) * REST_PER_READ;
      this.timers.set('next', Math.max(this.options.intervalMs(), rest), () => void this.now());
    }
  }
}
