import WebSocket from 'ws';
import * as Y from 'yjs';
import { MSG_STATE_VECTOR, MSG_SYNC_UPDATE, decodeFrame, encodeFrame } from './protocol.js';
import type { PersistUpdatePort } from './postgres-ports.js';
import type { Room } from './room.js';
import { createDoc, encodeVisibleState, isReadable, tryApplyUpdate } from './safe-update.js';
import {
  CLOSE_INTERNAL_ERROR,
  CLOSE_INVALID_FRAME,
  CLOSE_PERSIST_FAILED,
  failSocket,
  sendOpenSocket,
} from './server-io.js';

export interface FrameContext {
  readonly socket: WebSocket;
  readonly senderOrigin: symbol;
  terminal: boolean;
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

export async function handleRoomFrame(
  ctx: FrameContext,
  room: Room,
  bytes: Uint8Array,
  isBinary: boolean,
  persistUpdate: PersistUpdatePort,
): Promise<void> {
  if (ctx.terminal || room.destroyed) {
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
    let updateFrame: Uint8Array;
    let vectorFrame: Uint8Array;
    try {
      updateFrame = encodeFrame(MSG_SYNC_UPDATE, encodeVisibleState(room.doc, payload));
      vectorFrame = encodeFrame(MSG_STATE_VECTOR, Y.encodeStateVector(room.doc));
    } catch {
      failSocket(ctx, CLOSE_INVALID_FRAME);
      return;
    }
    const sentUpdate = sendOpenSocket(ctx.socket, updateFrame);
    const sentVector = sentUpdate && sendOpenSocket(ctx.socket, vectorFrame);
    if ((!sentUpdate || !sentVector) && ctx.socket.readyState === WebSocket.OPEN) {
      console.error('[collab] failed to send handshake sync frames');
      failSocket(ctx, CLOSE_INTERNAL_ERROR);
      try {
        ctx.socket.terminate();
      } catch {
        // Socket is already closed.
      }
    }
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

  try {
    await persistUpdate(room.workspaceId, room.pageId, payload);
  } catch {
    console.error('[collab] failed to persist document update');
    failSocket(ctx, CLOSE_PERSIST_FAILED);
    return;
  }
  if (room.destroyed) {
    return;
  }
  if (!tryApplyUpdate(room.doc, payload, ctx.senderOrigin)) {
    failSocket(ctx, CLOSE_INVALID_FRAME);
    return;
  }
  const broadcast = encodeFrame(MSG_SYNC_UPDATE, payload);
  for (const peer of room.clients) {
    if (peer !== ctx.socket && peer.readyState === WebSocket.OPEN) {
      if (!sendOpenSocket(peer, broadcast)) {
        try {
          peer.terminate();
        } catch {
          // Peer is already closing.
        }
      }
    }
  }
}
