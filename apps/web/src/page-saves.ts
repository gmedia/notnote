import * as Y from 'yjs';
import { ContentChanges, MAX_UPDATE_BYTES, StoredState } from './content-changes.js';
import { sendContentSave } from './content-save-outbox.js';
import type {
  ContentSaveOutbox,
  ContentSaveTarget,
  PendingContentSaveInput,
} from './content-save-outbox.js';
import {
  CONTENT_LOAD_ORIGIN,
  decodeBase64,
  encodeStateUpdate,
  loadPageContent,
  loadPageContentAtOnce,
} from './page-content-sync.js';
import type { PageUpdatesClient, ReplayPage } from './page-content-sync.js';

export interface PageSavesOptions {
  readonly doc: Y.Doc;
  readonly target: ContentSaveTarget;
  readonly client: PageUpdatesClient;
  readonly outbox: ContentSaveOutbox;
  readonly maxUpdateBytes?: number;
}

/** The saves of one open editor, and what they and the loaded log prove about the server. */
export class PageSaves {
  readonly stored = new StoredState();
  /** Unconfirmed saves whose content the document contains, with the revision of the editor. */
  private readonly revisions = new Map<PendingContentSaveInput, number>();

  private hasRestored = false;

  constructor(private readonly options: PageSavesOptions) {}

  /** Shows the content of queued saves at once. `mark` returns the revision of the editor for each. */
  restoreQueued(mark: (input: PendingContentSaveInput) => number): boolean {
    const { doc, target, outbox } = this.options;
    for (const input of outbox.getPending(target)) {
      Y.applyUpdate(doc, decodeBase64(input.encoded), CONTENT_LOAD_ORIGIN);
      this.revisions.set(input, mark(input));
      this.hasRestored = true;
    }
    return this.hasRestored;
  }

  /**
   * Reads the log of the page. The document may be edited meanwhile only after `restoreQueued` has
   * returned true: the log is then read into a document of its own, which proves what is stored.
   */
  async load(fetchPage: (afterSeq: string, limit: number) => Promise<ReplayPage>): Promise<void> {
    const { doc } = this.options;
    if (this.hasRestored) {
      await loadPageContentAtOnce(doc, fetchPage, undefined, (vector) => this.stored.add(vector));
      return;
    }
    await loadPageContent(doc, fetchPage);
    this.stored.add(Y.encodeStateVector(doc));
  }

  capture(revision: number): PendingContentSaveInput {
    const { doc, target, client, outbox, maxUpdateBytes = MAX_UPDATE_BYTES } = this.options;
    const input: PendingContentSaveInput = {
      ...target,
      client,
      encoded: encodeStateUpdate(doc),
      changes: new ContentChanges(doc, this.stored.vector, maxUpdateBytes),
      replaces: outbox.getPending(target).filter((older) => this.revisions.has(older)),
    };
    this.revisions.set(input, revision);
    return input;
  }

  revisionOf(input: PendingContentSaveInput): number | undefined {
    return this.revisions.get(input);
  }

  confirm(input: PendingContentSaveInput): void {
    this.revisions.delete(input);
    if (input.changes !== undefined) this.stored.add(input.changes.vector);
  }

  /** Sends a save without the outbox. */
  async send(input: PendingContentSaveInput): Promise<void> {
    await sendContentSave(input, this.options.client.append);
    this.confirm(input);
    this.options.outbox.settleReplaced(input);
  }
}
