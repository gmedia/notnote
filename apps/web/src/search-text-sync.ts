import { contentSaveKey } from './content-save-outbox.js';
import type { ContentSaveTarget } from './content-save-outbox.js';
import { NamedTimers, scheduleTimeout } from './schedule.js';
import type { Schedule } from './schedule.js';
import type { SearchTextResult } from './search-text-client.js';

/** The text is sent this long after the last stored change. */
export const SEARCH_TEXT_IDLE_MS = 2_000;

/** The text that the server has accepted in this tab, by workspace, page and user. */
export type SentSearchTexts = Map<string, string>;

const sentInThisTab: SentSearchTexts = new Map();

export interface SearchTextSyncOptions {
  readonly target: ContentSaveTarget;
  /** The text of the page now, or null while it must not be sent, for example before it is saved. */
  readonly read: () => string | null;
  readonly send: (text: string, signal: AbortSignal) => Promise<SearchTextResult>;
  readonly sent?: SentSearchTexts;
  readonly schedule?: Schedule;
}

/**
 * Keeps the search text of one open page up to date on the server, one request at a time.
 *
 * The search is an extra: a failure is not reported and does not touch the saves of the page. It is
 * not repeated by itself either, because the next change or the next visit sends the text again.
 */
export class SearchTextSync {
  private readonly timers: NamedTimers<'send'>;
  private readonly sent: SentSearchTexts;
  private readonly key: string;
  private running: AbortController | null = null;
  /** The text was due again while a request was running. */
  private again = false;
  private stopped = false;

  constructor(private readonly options: SearchTextSyncOptions) {
    this.timers = new NamedTimers(options.schedule ?? scheduleTimeout);
    this.sent = options.sent ?? sentInThisTab;
    this.key = contentSaveKey(options.target);
  }

  /** The page was loaded, or a change of it was stored. */
  changed(): void {
    if (!this.stopped) this.timers.set('send', SEARCH_TEXT_IDLE_MS, () => void this.run());
  }

  /** The page was closed, or the user or workspace has changed. Nothing is sent from now on. */
  stop(): void {
    this.stopped = true;
    this.timers.clear('send');
    this.running?.abort();
  }

  private async run(): Promise<void> {
    if (this.running !== null) {
      this.again = true;
      return;
    }
    const controller = new AbortController();
    this.running = controller;
    try {
      const text = this.options.read();
      if (text === null || text === this.sent.get(this.key)) return;
      const result = await this.options.send(text, controller.signal);
      if (result === 'stored' && !controller.signal.aborted) this.sent.set(this.key, text);
    } catch (error) {
      if (!controller.signal.aborted)
        console.warn('The search text of the page was not sent', error);
    } finally {
      this.running = null;
      if (this.again && !this.stopped) {
        this.again = false;
        void this.run();
      }
    }
  }
}
