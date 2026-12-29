import * as Y from 'yjs';

export const MSG_STATE_VECTOR = 1;
export const MSG_SYNC_UPDATE = 2;

/** The server closes the connection with 1009 after a larger frame. Its own frames can be larger. */
export const MAX_SENT_FRAME_BYTES = 2 * 1024 * 1024;

export class FrameTooLargeError extends Error {
  constructor() {
    super('Collab frame exceeds maximum byte length');
    this.name = 'FrameTooLargeError';
  }
}

function isMessageType(type: number): boolean {
  return type === MSG_STATE_VECTOR || type === MSG_SYNC_UPDATE;
}

export function encodeFrame(type: number, payload: Uint8Array): Uint8Array {
  if (!isMessageType(type)) {
    throw new Error(`Unsupported collab frame type: ${type}`);
  }
  if (!(payload instanceof Uint8Array)) {
    throw new Error('Collab frame payload must be a Uint8Array');
  }
  if (payload.byteLength + 1 > MAX_SENT_FRAME_BYTES) {
    throw new FrameTooLargeError();
  }
  const frame = new Uint8Array(payload.byteLength + 1);
  frame[0] = type;
  frame.set(payload, 1);
  return frame;
}

export function decodeFrame(data: ArrayBuffer | Uint8Array): {
  readonly type: number;
  readonly payload: Uint8Array;
} {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  if (!(bytes instanceof Uint8Array)) {
    throw new Error('Collab frame must be bytes');
  }
  const type = bytes[0];
  if (type === undefined || !isMessageType(type)) {
    throw new Error('Empty collab frame or unknown frame type');
  }
  return { type, payload: bytes.slice(1) };
}

/** Compares state vectors. They show missing insertions, but not missing deletions. */
export function lacksChanges(theirVector: Uint8Array, ourVector: Uint8Array): boolean {
  const known = Y.decodeStateVector(theirVector);
  return [...Y.decodeStateVector(ourVector)].some(
    ([client, clock]) => clock > (known.get(client) ?? 0),
  );
}
