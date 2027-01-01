import { mentionScopeKey } from './page-mentions.js';
import type { MentionAccessToken, MentionScope } from './page-mentions.js';
import type { PageDto } from './types.js';

export const MENTION_SEARCH_DELAY_MS = 200;

export type MentionSearchStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface MentionSearchState {
  readonly scopeKey: string;
  readonly query: string;
  readonly results: readonly PageDto[] | null;
  readonly status: MentionSearchStatus;
  readonly generation: number;
  readonly token: MentionAccessToken;
}

export interface MentionSearchSchedule {
  (run: () => void, delayMs: number): () => void;
}

const scheduleTimeout: MentionSearchSchedule = (run, delayMs) => {
  const timer = setTimeout(run, delayMs);
  return () => clearTimeout(timer);
};

export interface MentionSearchOptions {
  readonly searchPages: (workspaceId: string, query: string) => Promise<readonly PageDto[]>;
  readonly onChange?: (state: MentionSearchState) => void;
  readonly schedule?: MentionSearchSchedule;
}

const EMPTY_TOKEN: MentionAccessToken = { treeGeneration: 0, revision: 0 };

const IDLE: MentionSearchState = {
  scopeKey: '',
  query: '',
  results: null,
  status: 'idle',
  generation: 0,
  token: EMPTY_TOKEN,
};

/**
 * Searches the API for the text after a trigger. Requests wait 200 ms after the last change, and an
 * answer for another query, page, workspace, user, tree generation or access revision is dropped.
 */
export class MentionSearchController {
  private state: MentionSearchState = IDLE;
  private scopeKey = '';
  private generation = 0;
  private revision = 0;
  private token: MentionAccessToken = EMPTY_TOKEN;
  private requestId = 0;
  private cancelTimer: (() => void) | null = null;
  private disposed = false;
  private readonly schedule: MentionSearchSchedule;

  constructor(private readonly options: MentionSearchOptions) {
    this.schedule = options.schedule ?? scheduleTimeout;
  }

  getState(): MentionSearchState {
    return this.state;
  }

  update(scope: MentionScope, query: string, token: MentionAccessToken = EMPTY_TOKEN): void {
    if (this.disposed) return;
    const scopeKey = mentionScopeKey(scope);
    const generation = token.treeGeneration;
    const revision = token.revision;
    const scopeChanged = scopeKey !== this.scopeKey;
    const accessChanged = generation !== this.generation || revision !== this.revision;
    if (scopeChanged || accessChanged) {
      this.scopeKey = scopeKey;
      this.generation = generation;
      this.revision = revision;
      this.token = token;
      this.requestId += 1;
      this.clearTimer();
    }
    if (!scopeChanged && !accessChanged && query === this.state.query) return;
    this.requestId += 1;
    this.clearTimer();
    this.token = token;
    const trimmed = query.trim();
    if (trimmed === '') {
      this.setState({
        scopeKey,
        query,
        results: null,
        status: 'idle',
        generation,
        token,
      });
      return;
    }
    this.setState({
      scopeKey,
      query,
      results: null,
      status: 'loading',
      generation,
      token,
    });
    const requestId = this.requestId;
    const requestToken = token;
    this.cancelTimer = this.schedule(() => {
      this.cancelTimer = null;
      if (!this.isCurrent(requestId, scopeKey, requestToken)) return;
      void this.options.searchPages(scope.workspaceId, trimmed).then(
        (results) => {
          if (!this.isCurrent(requestId, scopeKey, requestToken)) return;
          this.setState({
            scopeKey,
            query,
            results,
            status: 'ready',
            generation: requestToken.treeGeneration,
            token: requestToken,
          });
        },
        () => {
          if (!this.isCurrent(requestId, scopeKey, requestToken)) return;
          this.setState({
            scopeKey,
            query,
            results: null,
            status: 'error',
            generation: requestToken.treeGeneration,
            token: requestToken,
          });
        },
      );
    }, MENTION_SEARCH_DELAY_MS);
  }

  private isCurrent(requestId: number, scopeKey: string, token: MentionAccessToken): boolean {
    return (
      !this.disposed &&
      requestId === this.requestId &&
      this.scopeKey === scopeKey &&
      this.generation === token.treeGeneration &&
      this.revision === token.revision
    );
  }

  cancel(): void {
    if (this.disposed) return;
    this.requestId += 1;
    this.clearTimer();
    if (this.state.query !== '' || this.state.results !== null || this.state.status !== 'idle') {
      this.setState({
        scopeKey: this.scopeKey,
        query: '',
        results: null,
        status: 'idle',
        generation: this.generation,
        token: this.token,
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.requestId += 1;
    this.clearTimer();
  }

  private clearTimer(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  private setState(next: MentionSearchState): void {
    this.state = next;
    this.options.onChange?.(next);
  }
}
