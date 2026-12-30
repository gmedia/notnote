import { contentSaveKey } from './content-save-outbox.js';
import type { ContentSaveOutbox, ContentSaveTarget } from './content-save-outbox.js';
import type { ContentSaveTracker } from './page-content-sync.js';
import { NamedTimers, scheduleTimeout } from './schedule.js';
import type { Schedule } from './schedule.js';

/** A save starts this long after the last edit. */
export const AUTOSAVE_IDLE_MS = 1_500;
/** While the user keeps typing, a save starts at least this often. */
export const AUTOSAVE_MAX_WAIT_MS = 10_000;

export interface AutosaveOptions {
  readonly target: ContentSaveTarget;
  readonly tracker: Pick<
    ContentSaveTracker<unknown>,
    'hasUnsavedEdits' | 'isSaving' | 'currentRevision' | 'markQueueSaved'
  >;
  readonly outbox: Pick<ContentSaveOutbox, 'getPending' | 'isFailed' | 'retry'>;
  /** False while the page must not be sent: it still loads, is read-only, or is offline. */
  readonly canSave: () => boolean;
  /** Null without live sync. Resolves to true once the server has stored every edit so far. */
  readonly confirmLive: () => Promise<boolean> | null;
  /** Sends the page over HTTP and hands a failure to the outbox. */
  readonly save: () => Promise<unknown>;
  /** Newer edits are not sent, because an older save still fails. */
  readonly onStuck: () => void;
  readonly schedule?: Schedule;
}

/** Decides when the edits of one open page are saved. It runs at most one save at a time. */
export class Autosave {
  private readonly timers: NamedTimers<'idle' | 'longest'>;
  private running = false;
  /** A save that was due while it could not start. `user`: the user asked for it. */
  private waiting: 'auto' | 'user' | null = null;
  private stopped = false;
  private stuck = false;

  constructor(private readonly options: AutosaveOptions) {
    this.timers = new NamedTimers(options.schedule ?? scheduleTimeout);
  }

  /** While true, the edits of the user are not on their way to the server. */
  get isStuck(): boolean {
    return this.stuck && this.hasPending(true);
  }

  edited(): void {
    if (this.stopped) return;
    const run = (): void => void this.run(false);
    this.timers.set('idle', AUTOSAVE_IDLE_MS, run);
    if (!this.timers.has('longest')) this.timers.set('longest', AUTOSAVE_MAX_WAIT_MS, run);
  }

  /** The user asked. This may repeat a request that no automatic attempt would repeat. */
  saveNow(): void {
    void this.run(true);
  }

  /** The page is about to be hidden, so there is no time to wait for a pause. */
  flush(): void {
    void this.run(false);
  }

  /** Something that may have held back a save has changed. */
  resume(): void {
    // The failed save has been dealt with, for example by the retry of the alert.
    if (this.stuck && !this.hasPending(true)) {
      this.stuck = false;
      this.waiting ??= 'auto';
    }
    const { waiting } = this;
    if (waiting === null || this.running) return;
    this.waiting = null;
    void this.run(waiting === 'user');
  }

  stop(): void {
    this.stopped = true;
    this.timers.clear('idle', 'longest');
  }

  private async run(byUser: boolean): Promise<void> {
    this.timers.clear('idle', 'longest');
    const { tracker, canSave } = this.options;
    if (this.stopped || !tracker.hasUnsavedEdits) return;
    if (this.running || tracker.isSaving || !canSave() || this.hasPending(false)) {
      this.waiting = byUser || this.waiting === 'user' ? 'user' : 'auto';
      return;
    }
    this.waiting = null;
    this.running = true;
    try {
      await this.attempt(byUser);
    } finally {
      this.running = false;
      this.resume();
    }
  }

  private async attempt(byUser: boolean): Promise<void> {
    const { tracker, target, outbox, canSave, confirmLive, save } = this.options;
    const revision = tracker.currentRevision;
    const confirmation = confirmLive();
    // Without live sync nothing is awaited here, so that a save can still start while leaving.
    if (confirmation !== null && (await confirmation)) {
      tracker.markQueueSaved(revision);
      return;
    }
    if (!byUser && this.hasPending(true)) {
      // Repeats only what the outbox may repeat by itself. Sending more on top of a save that
      // still fails would only add to the list of unsaved changes.
      await outbox.retry(contentSaveKey(target), false);
      if (this.hasPending(true)) {
        this.stuck = true;
        this.options.onStuck();
        return;
      }
    }
    if (this.stopped || !canSave() || !tracker.hasUnsavedEdits) return;
    this.stuck = false;
    await save();
  }

  /** Whether the outbox holds a save of this page that has failed, or one that has not yet. */
  private hasPending(failed: boolean): boolean {
    const { outbox, target } = this.options;
    return outbox.getPending(target).some((input) => outbox.isFailed(input) === failed);
  }
}
