import * as Y from 'yjs';
import { encodeBase64 } from './page-content-sync.js';
import { encodeVisibleState } from './safe-update.js';
import { splitUpdate } from './split-update.js';

/** The API refuses a larger update. */
export const MAX_UPDATE_BYTES = 1_048_576;
/** Until the last part is stored, everyone who opens the page loads the others without a use. */
export const MAX_UPDATE_PARTS = 16;

export const TOO_LARGE_MESSAGE =
  'This change is too large to save. Your text is kept in this tab only: copy it, or remove a part of it and save again.';

export class ContentTooLargeError extends Error {
  constructor() {
    super(TOO_LARGE_MESSAGE);
    this.name = 'ContentTooLargeError';
  }
}

/**
 * What the server certainly has. Invariant: the stored log contains every change of each client
 * below the clock in `vector`. Only two things prove that and may raise it: reading the log, and a
 * confirmed save, because a save holds everything between an earlier `vector` and its own.
 *
 * The state of the document proves nothing. It also holds edits whose save failed or got no answer,
 * text restored from the outbox, and changes from live sync. All of these are sent again until a
 * save with them is confirmed: sending twice is harmless, but a gap would lose text. A vector does
 * not show deletions, so every save holds all of them. Rows are never removed from the log, so the
 * clocks never go down, and a proof from one editor also holds for the next one.
 */
export class StoredState {
  private readonly clocks = new Map<number, number>();

  get vector(): Uint8Array {
    return Y.encodeStateVector(this.clocks);
  }

  add(proven: Uint8Array): void {
    for (const [client, clock] of Y.decodeStateVector(proven)) {
      this.clocks.set(client, Math.max(clock, this.clocks.get(client) ?? 0));
    }
  }
}

/** The changes that the server may lack at one moment, ready to be sent. */
export class ContentChanges {
  /** Everything below this vector is stored once `send` has succeeded. */
  readonly vector: Uint8Array;
  private readonly parts: readonly Uint8Array[] | null;
  private stored = 0;

  constructor(doc: Y.Doc, storedVector: Uint8Array, maxUpdateBytes = MAX_UPDATE_BYTES) {
    this.vector = Y.encodeStateVector(doc);
    const missing = encodeVisibleState(doc, storedVector);
    this.parts = splitUpdate(missing, maxUpdateBytes, MAX_UPDATE_PARTS);
  }

  /** After a failure, the next call continues with the part that failed. */
  async send(append: (encoded: string) => Promise<unknown>): Promise<void> {
    if (this.parts === null) throw new ContentTooLargeError();
    for (const part of this.parts.slice(this.stored)) {
      await append(encodeBase64(part));
      this.stored += 1;
    }
  }
}
