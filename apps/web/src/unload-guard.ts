import type { ContentSaveOutbox } from './content-save-outbox.js';
import type { ContentSaveTracker } from './page-content-sync.js';

export type UnloadTarget = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

function onBeforeUnload(event: Event): void {
  event.preventDefault();
  (event as BeforeUnloadEvent).returnValue = true;
}

export class UnloadGuard {
  private readonly holders = new Set<object>();

  constructor(private readonly getTarget: () => UnloadTarget | undefined) {}

  get isActive(): boolean {
    return this.holders.size > 0;
  }

  setHeld(holder: object, held: boolean): void {
    const wasActive = this.isActive;
    if (held) this.holders.add(holder);
    else this.holders.delete(holder);
    if (wasActive === this.isActive) return;
    const target = this.getTarget();
    if (this.isActive) target?.addEventListener('beforeunload', onBeforeUnload);
    else target?.removeEventListener('beforeunload', onBeforeUnload);
  }

  syncTracker(
    tracker: Pick<ContentSaveTracker, 'isSaving' | 'hasUnsavedEdits'>,
    editorOpen: boolean,
  ): void {
    this.setHeld(tracker, tracker.isSaving || (editorOpen && tracker.hasUnsavedEdits));
  }

  watchOutbox(outbox: ContentSaveOutbox): () => void {
    const sync = (): void => this.setHeld(outbox, outbox.getPendingCount() > 0);
    const unsubscribe = outbox.subscribeEvents(sync);
    sync();
    return () => {
      unsubscribe();
      this.setHeld(outbox, false);
    };
  }
}

export const contentUnloadGuard = new UnloadGuard(() =>
  typeof window === 'undefined' ? undefined : window,
);
