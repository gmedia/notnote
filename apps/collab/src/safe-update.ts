import * as Y from 'yjs';

/**
 * A document for updates of other people. Collecting a deleted type walks through its content, and
 * valid updates can shape that content so that Yjs throws there. This happens in the clean-up of a
 * transaction, so the document would stop sending events for good. Deleted types stay in memory
 * instead; deleted text is still collected.
 */
export function createDoc(): Y.Doc {
  return new Y.Doc({ gcFilter: (item) => !(item.content instanceof Y.ContentType) });
}

/** Clocks count the edits of one client in one session, so no honest client gets near this. */
const MAX_CLOCK = 2 ** 32;

/**
 * Refuses updates that Yjs never writes but accepts. A struct without content, or a clock near the
 * limit of exact integers, breaks the clean-up at the end of a transaction: the document then stops
 * sending events for good, without an error, or throws on every later update.
 */
export function isReadable(update: Uint8Array): boolean {
  try {
    const { structs, ds } = Y.decodeUpdate(update);
    return (
      structs.every(({ id, length }) => length > 0 && id.clock + length <= MAX_CLOCK) &&
      [...ds.clients.values()].every((deleted) =>
        deleted.every(({ clock, len }) => clock + len <= MAX_CLOCK),
      )
    );
  } catch {
    return false;
  }
}

/**
 * Applies one update and reports whether the document accepted it.
 *
 * Yjs parks an update that depends on missing changes and retries it when a later update arrives.
 * If the parked one is broken, the retry throws although the later update is fine. Yjs drops the
 * parked data in that case, so a second attempt succeeds for a good update and fails for a bad one.
 * Without parked data the error has another cause, and a second attempt would only hide it.
 */
export function tryApplyUpdate(doc: Y.Doc, update: Uint8Array, origin?: unknown): boolean {
  if (!isReadable(update)) return false;
  const attempts = doc.store.pendingStructs === null ? 1 : 2;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      Y.applyUpdate(doc, update, origin);
      return true;
    } catch {
      // The last attempt decides.
    }
  }
  return false;
}

/**
 * Applies stored updates in order and returns how many are unreadable. Stored updates cannot be
 * deleted, so one bad row must not make a page unopenable. The second pass restores good updates
 * that Yjs dropped together with a broken parked one; applying an update twice changes nothing.
 *
 * It stops after every update, because a page can hold rows that take seconds to apply together.
 */
export function* replaySteps(
  doc: Y.Doc,
  updates: readonly Uint8Array[],
  origin?: unknown,
): Generator<void, number, void> {
  const readable: Uint8Array[] = [];
  let failed = false;
  for (const update of updates) {
    if (isReadable(update)) {
      readable.push(update);
      try {
        Y.applyUpdate(doc, update, origin);
      } catch {
        failed = true;
      }
    }
    yield;
  }
  let unreadable = updates.length - readable.length;
  if (!failed) return unreadable;
  for (const update of readable) {
    if (!tryApplyUpdate(doc, update, origin)) unreadable += 1;
    yield;
  }
  return unreadable;
}

/** `replaySteps` without stops. */
export function replayUpdates(
  doc: Y.Doc,
  updates: readonly Uint8Array[],
  origin?: unknown,
): number {
  const steps = replaySteps(doc, updates, origin);
  let step = steps.next();
  while (step.done !== true) step = steps.next();
  return step.value;
}

/**
 * Encodes the document without parked updates. `Y.encodeStateAsUpdate` includes them, and cutting
 * them to the receiver's state can turn a parked update into one that always throws, together with
 * the good changes in the same message. The parked updates stay in the stored log.
 */
export function encodeVisibleState(doc: Y.Doc, vector?: Uint8Array): Uint8Array {
  const { pendingStructs, pendingDs } = doc.store;
  doc.store.pendingStructs = null;
  doc.store.pendingDs = null;
  try {
    return Y.encodeStateAsUpdate(doc, vector);
  } finally {
    doc.store.pendingStructs = pendingStructs;
    doc.store.pendingDs = pendingDs;
  }
}
