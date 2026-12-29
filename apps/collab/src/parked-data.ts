import * as Y from 'yjs';
import { createDoc, tryApplyUpdate } from './safe-update.js';

/**
 * Yjs parks changes whose predecessors are missing. A connection delivers in order, so an honest
 * client parks at most a few keystrokes that overtake the first sync. Parked data is invisible in
 * the editor but is stored and sent to everyone who opens the page.
 */
export const MAX_PARKED_BYTES = 256 * 1024;

const sizes = new WeakMap<Uint8Array, number>();

/** Size in the format that is stored and sent. The parked format compresses repeated data. */
function storedBytes(parked: Uint8Array): number {
  let size = sizes.get(parked);
  if (size === undefined) {
    size = Y.convertUpdateFormatV2ToV1(parked).byteLength;
    sizes.set(parked, size);
  }
  return size;
}

function parkedBytes(doc: Y.Doc): number {
  const { pendingStructs, pendingDs } = doc.store;
  return (
    (pendingStructs === null ? 0 : storedBytes(pendingStructs.update)) +
    (pendingDs === null ? 0 : storedBytes(pendingDs))
  );
}

/**
 * Tells whether `update` would make the parked data of `doc` grow past the limit. A page can hold
 * more than the limit from before it existed; an update that only repeats that data is fine.
 */
export function parksTooMuch(doc: Y.Doc, update: Uint8Array): boolean {
  // The stand-in knows the same changes as `doc` but no content, so it parks exactly what `doc`
  // would park, without a copy of the page.
  const standIn = createDoc();
  try {
    if (parkedBytes(doc) + update.byteLength <= MAX_PARKED_BYTES) return false;
    for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(doc))) {
      if (clock > 0) standIn.store.clients.set(client, [new Y.GC(Y.createID(client, 0), clock)]);
    }
    if (!tryApplyUpdate(standIn, update)) return true;
    if (parkedBytes(standIn) === 0) return false;
    const { pendingStructs, pendingDs } = doc.store;
    if (pendingStructs !== null) Y.applyUpdateV2(standIn, pendingStructs.update);
    if (pendingDs !== null) Y.applyUpdateV2(standIn, pendingDs);
    const parked = parkedBytes(standIn);
    return parked > MAX_PARKED_BYTES && parked > parkedBytes(doc);
  } catch {
    // Broken parked data: the size is unknown, so the large update is refused.
    return true;
  } finally {
    standIn.destroy();
  }
}
