export const MSG_STATE_VECTOR = 1 as const;
export const MSG_SYNC_UPDATE = 2 as const;
/** Limit for one frame from a client. Sync replies of the server can be larger. */
export const MAX_FRAME_BYTES = 2 * 1024 * 1024;

export interface Frame {
  readonly type: number;
  readonly payload: Uint8Array;
}

function isMessageType(type: number): boolean {
  return type === MSG_STATE_VECTOR || type === MSG_SYNC_UPDATE;
}

/** Encodes a frame that the server sends: a page may be larger than what one client may send. */
export function encodeOutgoingFrame(type: number, payload: Uint8Array): Uint8Array {
  if (!isMessageType(type)) {
    throw new Error(`Unsupported collab frame type: ${type}`);
  }
  if (!(payload instanceof Uint8Array)) {
    throw new Error('Collab frame payload must be a Uint8Array');
  }
  const frame = new Uint8Array(payload.byteLength + 1);
  frame[0] = type;
  frame.set(payload, 1);
  return frame;
}

export function encodeFrame(type: number, payload: Uint8Array): Uint8Array {
  if (payload.byteLength > MAX_FRAME_BYTES - 1) {
    throw new Error('Collab frame exceeds the maximum frame size');
  }
  return encodeOutgoingFrame(type, payload);
}

export function decodeFrame(data: Uint8Array | ArrayBuffer): Frame {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  if (!(bytes instanceof Uint8Array)) {
    throw new Error('Collab frame must be bytes');
  }
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_FRAME_BYTES) {
    throw new Error('Invalid collab frame length');
  }
  const type = bytes[0];
  if (type === undefined || !isMessageType(type)) {
    throw new Error('Unknown collab frame type');
  }
  return { type, payload: new Uint8Array(bytes.subarray(1)) };
}
