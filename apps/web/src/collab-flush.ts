import { NamedTimers } from './schedule.js';
import type { Schedule } from './schedule.js';

const TIMEOUT_MS = 3_000;
const SETTLE_MS = 100;

/** Lets callers wait until the server has answered, but never longer than the timeout. */
export class FlushWait {
  private readonly timers: NamedTimers<'timeout' | 'settle'>;
  private readonly resolvers: Array<() => void> = [];

  constructor(schedule: Schedule) {
    this.timers = new NamedTimers(schedule);
  }

  start(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.resolvers.push(resolve);
      if (this.resolvers.length > 1) return;
      this.timers.set('timeout', TIMEOUT_MS, () => this.finish());
    });
  }

  answered(): void {
    if (!this.timers.has('timeout')) return;
    this.timers.clear('timeout');
    this.timers.set('settle', SETTLE_MS, () => this.finish());
  }

  finish(): void {
    this.timers.clear('timeout', 'settle');
    for (const resolve of this.resolvers.splice(0)) resolve();
  }
}
