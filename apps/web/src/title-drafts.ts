import { contentUnloadGuard } from './unload-guard.js';

export interface TitleDraft {
  readonly text: string;
  readonly status: 'editing' | 'saving' | 'failed';
}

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

  constructor(private readonly onHeldChange: (held: boolean) => void = () => {}) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  get(key: string): TitleDraft | undefined {
    return this.drafts.get(key);
  }

  edit(key: string, text: string, savedTitle: string): void {
    // While a save runs, going back to the old title is a change too.
    const isUnchanged = text === savedTitle && this.drafts.get(key)?.status !== 'saving';
    this.put(key, isUnchanged ? undefined : { text, status: 'editing' });
  }

  async save(key: string, rename: (title: string) => Promise<boolean>): Promise<void> {
    const draft = this.drafts.get(key);
    if (draft === undefined || draft.status === 'saving') return;
    this.put(key, { text: draft.text, status: 'saving' });
    const isSaved = await rename(draft.text);
    const current = this.drafts.get(key);
    // A newer text stays for its own save.
    if (current?.text !== draft.text || current.status !== 'saving') return;
    this.put(key, isSaved ? undefined : { text: draft.text, status: 'failed' });
  }

  discard(key: string): void {
    this.put(key, undefined);
  }

  /** Drops the drafts of pages of one workspace that the user can no longer open. */
  retain(scope: Omit<TitleScope, 'pageId'>, pageIds: ReadonlySet<string>): void {
    for (const key of [...this.drafts.keys()]) {
      const [subject, workspaceId, pageId] = JSON.parse(key) as [string, string, string];
      if (subject !== scope.subject || workspaceId !== scope.workspaceId) continue;
      if (!pageIds.has(pageId)) this.put(key, undefined);
    }
  }

  private put(key: string, draft: TitleDraft | undefined): void {
    if (draft === undefined && !this.drafts.has(key)) return;
    if (draft === undefined) this.drafts.delete(key);
    else this.drafts.set(key, draft);
    this.onHeldChange(this.drafts.size > 0);
    for (const listener of [...this.listeners]) listener();
  }
}

export const titleDrafts: TitleDrafts = new TitleDrafts((held) =>
  contentUnloadGuard.setHeld(titleDrafts, held),
);
