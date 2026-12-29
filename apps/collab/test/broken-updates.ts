import * as Y from 'yjs';

const varUint = (value: number): number[] =>
  value > 127 ? [(value & 127) | 128, ...varUint(Math.floor(value / 128))] : [value];

/** One insert by `client` at `clock` that refers to a change of the same client that never existed. */
export function brokenUpdate(client: number, clock: number): Uint8Array {
  const id = varUint(client);
  return Uint8Array.from([1, 1, ...id, clock, 0x84, ...id, ...varUint(1000), 1, 120, 0]);
}

export const textOf = (doc: Y.Doc): string => doc.getText('content').toString();

/** Two updates by one honest author: `hello`, then `abc` after it. */
export function honestUpdates(): readonly [first: Uint8Array, second: Uint8Array] {
  const doc = new Y.Doc();
  doc.clientID = HONEST;
  doc.getText('content').insert(0, 'hello');
  const first = Y.encodeStateAsUpdate(doc);
  const vector = Y.encodeStateVector(doc);
  doc.getText('content').insert(5, 'abc');
  return [first, Y.encodeStateAsUpdate(doc, vector)];
}
export const HONEST = 777;

/** One deletion of zero characters that refers to the first character of `client`. */
export function emptyStructUpdate(client: number): Uint8Array {
  return Uint8Array.from([1, 1, 9, 0, 0x81, ...varUint(client), 0, 0, 0]);
}

/**
 * Two inserts by `client` from clock 3. The first overlaps existing text and has a missing parent;
 * cut to the state of a client that knows the text, the second always throws.
 */
export function overlappingUpdate(client: number): Uint8Array {
  const id = varUint(client);
  return Uint8Array.from([1, 2, ...id, 3, 4, 0, 5, 8, 2, 122, 122, 0x84, ...id, 8, 1, 113, 0]);
}

/** 2^53 - 1, the last exact integer. */
const HUGE = [255, 255, 255, 255, 255, 255, 255, 15];

/** One deletion of 2^53 - 1 characters by `client` at clock 5, right after `hello`. */
export function hugeStructUpdate(client: number): Uint8Array {
  const id = varUint(client);
  return Uint8Array.from([1, 1, ...id, 5, 0x81, ...id, 4, ...HUGE, 0]);
}

/** Two delete ranges of `client` near 2^53. Yjs parks them and then throws on every update. */
export function hugeDeleteSetUpdate(client: number): Uint8Array {
  return Uint8Array.from([0, 1, ...varUint(client), 2, ...HUGE, 1, 7, 1]);
}

/** Two valid updates. The second deletes a type whose content Yjs cannot collect. */
export function uncollectableUpdates(): readonly [first: Uint8Array, second: Uint8Array] {
  return [
    Uint8Array.from([1, 3, 9, 0, 7, 1, 1, 109, 1, 4, 1, 1, 116, 1, 97, 136, 9, 1, 1, 126, 0]),
    Uint8Array.from([1, 1, 9, 2, 40, 0, 9, 0, 1, 107, 2, 126, 126, 1, 9, 1, 0, 1]),
  ];
}

/** Whether the document still ends its transactions, so that events and observers work. */
export function isAlive(doc: Y.Doc): boolean {
  let ended = false;
  doc.once('afterAllTransactions', () => {
    ended = true;
  });
  doc.transact(() => undefined);
  return ended;
}
