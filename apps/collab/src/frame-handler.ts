import WebSocket from 'ws';
import * as Y from 'yjs';
import { parksTooMuch } from './parked-data.js';
import { MSG_STATE_VECTOR, MSG_SYNC_UPDATE, decodeFrame, encodeOutgoingFrame } from './protocol.js';
import type { PersistUpdatePort } from './postgres-ports.js';
import { enqueueRoomTask } from './room.js';
import type { Room } from './room.js';
import { createDoc, encodeVisibleState, isReadable, tryApplyUpdate } from './safe-update.js';
import {
  CLOSE_INTERNAL_ERROR,
  CLOSE_INVALID_FRAME,
  CLOSE_PERSIST_FAILED,
  failSocket,
  sendOpenSocket,
} from './server-io.js';

/**
 * How long a client may take to answer a resync request. Frames that it sent before it saw the
 * request keep arriving meanwhile; its answer contains them.
 */
export const RESYNC_ANSWER_MS = 5000;

export interface FrameContext {
  readonly socket: WebSocket;
  readonly senderOrigin: symbol;
  terminal: boolean;
  /** Size of the sync reply that is still being sent, otherwise 0. */
  replyBytes: number;
  /** The newest state vector that arrived while a reply was being sent. */
  waitingVector: Uint8Array | null;
  resyncRequestedAt: number | null;
  /** An update was refused, and no later one was saved that the room could show. */
  updateRefused: boolean;
}

export interface FramePorts {
  /** Milliseconds of a monotonic clock. */
  readonly now: () => number;
  readonly persistUpdate: PersistUpdatePort;
  /** False when access was denied or not confirmed recently; the socket is then closed. */
  readonly isAuthorized: () => boolean;
  readonly deliver: (peer: WebSocket, frame: Uint8Array) => void;
}

function isDecodableUpdate(payload: Uint8Array): boolean {
  if (!isReadable(payload)) return false;
  const scratch = createDoc();
  try {
    Y.applyUpdate(scratch, payload);
    return true;
  } catch {
    return false;
  } finally {
    scratch.destroy();
  }
}

function sendSyncReply(ctx: FrameContext, room: Room, vector: Uint8Array, ports: FramePorts): void {
  // A reply can hold the whole document for a request of two bytes. Only one is on its way at a
  // time; a newer request replaces the waiting one because its reply covers both.
  if (ctx.replyBytes > 0) {
    ctx.waitingVector = vector;
    return;
  }
  let updateFrame: Uint8Array;
  let vectorFrame: Uint8Array;
  try {
    updateFrame = encodeOutgoingFrame(MSG_SYNC_UPDATE, encodeVisibleState(room.doc, vector));
    vectorFrame = encodeOutgoingFrame(MSG_STATE_VECTOR, Y.encodeStateVector(room.doc));
  } catch {
    failSocket(ctx, CLOSE_INVALID_FRAME);
    return;
  }
  const onSent = (): void => {
    ctx.replyBytes = 0;
    const next = ctx.waitingVector;
    ctx.waitingVector = null;
    if (next === null || ctx.terminal || ctx.socket.readyState !== WebSocket.OPEN) {
      return;
    }
    void enqueueRoomTask(room, () => {
      if (!ctx.terminal && ports.isAuthorized()) {
        sendSyncReply(ctx, room, next, ports);
      }
    }).catch(() => {
      console.error('[collab] failed to answer a state vector');
      failSocket(ctx, CLOSE_INTERNAL_ERROR);
    });
  };
  ctx.replyBytes = updateFrame.byteLength + vectorFrame.byteLength;
  const sent =
    sendOpenSocket(ctx.socket, updateFrame) && sendOpenSocket(ctx.socket, vectorFrame, onSent);
  if (!sent && ctx.socket.readyState === WebSocket.OPEN) {
    console.error('[collab] failed to send handshake sync frames');
    failSocket(ctx, CLOSE_INTERNAL_ERROR);
    try {
      ctx.socket.terminate();
    } catch {
      // Socket is already closed.
    }
  }
}

/**
 * An honest client gets here when it edits before the first sync is complete. Our state vector
 * makes it send everything the room lacks, so nothing is lost and nothing has to be parked. A
 * refusal after the time for that answer closes the connection, because the client would otherwise
 * believe it is in sync.
 */
function refuseParkedUpdate(ctx: FrameContext, room: Room, now: number): void {
  ctx.updateRefused = true;
  if (ctx.resyncRequestedAt !== null && now - ctx.resyncRequestedAt < RESYNC_ANSWER_MS) {
    return;
  }
  const vectorFrame = encodeOutgoingFrame(MSG_STATE_VECTOR, Y.encodeStateVector(room.doc));
  if (ctx.resyncRequestedAt !== null || !sendOpenSocket(ctx.socket, vectorFrame)) {
    failSocket(ctx, CLOSE_PERSIST_FAILED);
    return;
  }
  ctx.resyncRequestedAt = now;
}

export async function handleRoomFrame(
  ctx: FrameContext,
  room: Room,
  bytes: Uint8Array,
  isBinary: boolean,
  ports: FramePorts,
): Promise<void> {
  if (ctx.terminal || room.destroyed || !ports.isAuthorized()) {
    return;
  }
  if (!isBinary) {
    failSocket(ctx, CLOSE_INVALID_FRAME);
    return;
  }
  let frameType: number;
  let payload: Uint8Array;
  try {
    const frame = decodeFrame(bytes);
    frameType = frame.type;
    payload = frame.payload;
  } catch {
    failSocket(ctx, CLOSE_INVALID_FRAME);
    return;
  }

  if (frameType === MSG_STATE_VECTOR) {
    sendSyncReply(ctx, room, payload, ports);
    return;
  }

  if (frameType !== MSG_SYNC_UPDATE) {
    failSocket(ctx, CLOSE_INVALID_FRAME);
    return;
  }
  if (!isDecodableUpdate(payload)) {
    failSocket(ctx, CLOSE_INVALID_FRAME);
    return;
  }
  if (parksTooMuch(room.doc, payload)) {
    refuseParkedUpdate(ctx, room, ports.now());
    return;
  }

  try {
    await ports.persistUpdate(room.workspaceId, room.pageId, payload);
  } catch {
    console.error('[collab] failed to persist document update');
    failSocket(ctx, CLOSE_PERSIST_FAILED);
    return;
  }
  if (room.destroyed) {
    return;
  }
  const parkedBefore = room.doc.store.pendingStructs?.update;
  if (!tryApplyUpdate(room.doc, payload, ctx.senderOrigin)) {
    failSocket(ctx, CLOSE_INVALID_FRAME);
    return;
  }
  // The answer to a resync request parks nothing. A keystroke that was sent before it does.
  if (room.doc.store.pendingStructs?.update === parkedBefore) {
    ctx.updateRefused = false;
  }
  const broadcast = encodeOutgoingFrame(MSG_SYNC_UPDATE, payload);
  for (const peer of room.clients) {
    if (peer !== ctx.socket && peer.readyState === WebSocket.OPEN) {
      ports.deliver(peer, broadcast);
    }
  }
}
