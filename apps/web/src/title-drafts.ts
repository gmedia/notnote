import { contentUnloadGuard } from './unload-guard.js';

export interface TitleDraft {
  readonly text: string;
  readonly status: 'editing' | 'saving' | 'failed';
  /** The stored title that the user started from, or the newer one that they were shown. */
  readonly base: string;
  /** A send failed, so the stored title may have changed since. */
  readonly hasFailed?: true;
  /** `base` is shown next to `text`, and only `replace` sends. */
  readonly conflict?: true;
  /** The page is no longer in the page list. */
  readonly isAway?: true;
}

/** A title that could not be saved and whose page is not on screen to say so. */
export interface KeptTitle {
  readonly key: string;
  readonly subject: string;
  readonly workspaceId: string;
  readonly text: string;
}

/** `storedTitle` means that nothing was sent, because the stored title is no longer `base`. */
export type TitleRenameResult = boolean | { readonly storedTitle: string };

/** With `base`, the title is sent only while that one, or the title itself, is still stored. */
export type TitleRename = (title: string, base?: string) => Promise<TitleRenameResult>;

export interface TitleScope {
  readonly subject: string;
  readonly workspaceId: string;
  readonly pageId: string;
}

export function titleDraftKey({ subject, workspaceId, pageId }: TitleScope): string {
  return JSON.stringify([subject, workspaceId, pageId]);
}

/**
 * Titles that the server has not confirmed. They live outside the title field, so that leaving a page
 * while a save runs or after it failed does not lose the text. Memory only: titles are page data.
 */
export class TitleDrafts {
  private readonly drafts = new Map<string, TitleDraft>();
  private readonly listeners = new Set<() => void>();
  private kept: readonly KeptTitle[] = [];

  constructor(private readonly onHeldChange: (held: boolean) => void = () => {}) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  get(key: string): TitleDraft | undefined {
    return this.drafts.get(key);
  }

  /** The same array until a draft changes. */
  readonly getKept = (): readonly KeptTitle[] => this.kept;

  edit(key: string, text: string, savedTitle: string): void {
    const previous = this.drafts.get(key);
    // While a save runs, going back to the old title is a change too. After a failure the title in
    // the list may be old, so the draft and what it started from stay until the user saw the stored one.
    const isKnown = !previous?.hasFailed || (previous.conflict && text === previous.base);
    if (text === savedTitle && previous?.status !== 'saving' && isKnown) {
      this.put(key, undefined);
      return;
    }
    this.put(key, {
      ...previous,
      text,
      // Stays failed while both titles are shown, so that it is kept if its page goes.
      status: previous?.conflict ? 'failed' : 'editing',
      base: previous?.base ?? savedTitle,
    });
  }

  async save(key: string, rename: TitleRename): Promise<void> {
    if (this.drafts.get(key)?.conflict) return;
    await this.replace(key, rename);
  }

  /** Like `save`, and also sends after the user was shown the stored title. */
  async replace(key: string, rename: TitleRename): Promise<void> {
    const draft = this.drafts.get(key);
    if (draft === undefined || draft.status === 'saving') return;
    const { conflict: _shown, ...sent } = draft;
    this.put(key, { ...sent, status: 'saving' });
    const result = await rename(sent.text, sent.hasFailed ? sent.base : undefined);
    const current = this.drafts.get(key);
    if (current === undefined) return;
    // A newer text stays for its own save.
    const isLatest = current.text === sent.text && current.status !== 'editing';
    if (result === true) {
      this.put(key, isLatest ? undefined : { ...current, base: sent.text });
    } else if (result === false) {
      const status = isLatest ? 'failed' : current.status;
      this.put(key, { ...current, status, hasFailed: true });
    } else {
      const base = result.storedTitle;
      this.put(key, { ...current, status: 'failed', base, hasFailed: true, conflict: true });
    }
  }

  discard(key: string): void {
    this.put(key, undefined);
  }

  /**
   * Drops what was only typed for pages of one workspace that are no longer listed. A title that was
   * sent and not confirmed is kept, and reported if it fails or has failed before.
   */
  retain(scope: Omit<TitleScope, 'pageId'>, pageIds: ReadonlySet<string>): void {
    for (const [key, draft] of [...this.drafts]) {
      const [subject, workspaceId, pageId] = JSON.parse(key) as [string, string, string];
      if (subject !== scope.subject || workspaceId !== scope.workspaceId) continue;
      const { isAway, ...held } = draft;
      if (pageIds.has(pageId)) {
        if (isAway) this.put(key, held);
      } else if (held.status === 'editing' && !held.hasFailed) this.put(key, undefined);
      else if (!isAway) {
        const status = held.status === 'editing' ? 'failed' : held.status;
        this.put(key, { ...held, status, isAway: true });
      }
    }
  }

  private put(key: string, draft: TitleDraft | undefined): void {
    if (draft === undefined && !this.drafts.has(key)) return;
    if (draft === undefined) this.drafts.delete(key);
    else this.drafts.set(key, draft);
    this.kept = [...this.drafts]
      .filter(([, { status, isAway }]) => status === 'failed' && isAway)
      .map(([id, { text }]) => {
        const [subject, workspaceId] = JSON.parse(id) as [string, string, string];
        return { key: id, subject, workspaceId, text };
      });
    this.onHeldChange(this.drafts.size > 0);
    for (const listener of [...this.listeners]) listener();
  }
}

export const titleDrafts: TitleDrafts = new TitleDrafts((held) =>
  contentUnloadGuard.setHeld(titleDrafts, held),
);
