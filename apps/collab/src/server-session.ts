import type { IncomingMessage } from 'node:http';
import WebSocket from 'ws';
import type { RawData } from 'ws';
import type { AuthorizePort, LoadPageUpdatesPort, PersistUpdatePort } from './postgres-ports.js';
import { isEditAuthorized } from './revalidation.js';
import type { RevalidationHandle } from './revalidation.js';
import { enqueueRoomTask } from './room.js';
import type { Room, RoomRegistry } from './room.js';
import { parseJoinParams } from './subject.js';
import type { JoinInfo } from './subject.js';
import {
  CLOSE_FORBIDDEN,
  CLOSE_INTERNAL_ERROR,
  CLOSE_INVALID_FRAME,
  closeSocket,
  conciseErrorMessage,
  failSocket,
  rawDataToUint8Array,
} from './server-io.js';
import type { FrameContext } from './frame-handler.js';
import { handleRoomFrame } from './frame-handler.js';
import type { LivenessHandle, LivenessSocket } from './liveness.js';

interface SocketContext extends FrameContext {
  room: Room | null;
  removed: boolean;
  revalidation: RevalidationHandle | null;
  liveness: LivenessHandle | null;
}

interface SessionManagerDeps {
  readonly rooms: RoomRegistry;
  readonly authorize: AuthorizePort | ((info: JoinInfo) => Promise<unknown>);
  readonly loadPageUpdates: LoadPageUpdatesPort;
  readonly persistUpdate: PersistUpdatePort;
  readonly revalidation: {
    start(
      identity: { readonly workspaceId: string; readonly pageId: string; readonly subject: string },
      onDenied: () => void,
    ): RevalidationHandle;
  };
  readonly liveness: {
    track(socket: LivenessSocket, onTerminate?: () => void): LivenessHandle;
  };
  readonly isClosing: () => boolean;
}

interface SessionManager {
  readonly sockets: ReadonlySet<WebSocket>;
  handleSocket(socket: WebSocket, request: IncomingMessage): void;
}

export function createSessionManager(deps: SessionManagerDeps): SessionManager {
  const { rooms, authorize, loadPageUpdates, persistUpdate, revalidation, liveness, isClosing } =
    deps;
  const allSockets = new Set<WebSocket>();

  const removeSocket = (ctx: SocketContext): void => {
    ctx.removed = true;
    ctx.revalidation?.stop();
    ctx.revalidation = null;
    ctx.liveness?.stop();
    ctx.liveness = null;
    allSockets.delete(ctx.socket);
    if (ctx.room !== null) {
      const room = ctx.room;
      ctx.room = null;
      rooms.removeClient(room, ctx.socket);
    }
  };

  const joinClient = async (ctx: SocketContext, info: JoinInfo): Promise<Room | null> => {
    try {
      if (!isEditAuthorized(await authorize(info))) {
        closeSocket(ctx.socket, CLOSE_FORBIDDEN);
        return null;
      }
    } catch {
      closeSocket(ctx.socket, CLOSE_FORBIDDEN);
      return null;
    }
    if (ctx.removed || isClosing() || ctx.socket.readyState !== WebSocket.OPEN) {
      return null;
    }
    const room = rooms.getOrCreate(info.workspaceId, info.pageId, loadPageUpdates);
    ctx.room = room;
    room.clients.add(ctx.socket);
    try {
      await room.ready;
    } catch (error) {
      console.error(`[collab] failed to load room updates: ${conciseErrorMessage(error)}`);
      removeSocket(ctx);
      closeSocket(ctx.socket, CLOSE_INTERNAL_ERROR);
      return null;
    }
    if (ctx.removed || isClosing() || ctx.socket.readyState !== WebSocket.OPEN || room.destroyed) {
      removeSocket(ctx);
      return null;
    }
    ctx.revalidation = revalidation.start(
      { workspaceId: info.workspaceId, pageId: info.pageId, subject: info.subject },
      () => {
        removeSocket(ctx);
        failSocket(ctx, CLOSE_FORBIDDEN);
      },
    );
    return room;
  };

  const handleSocket = (socket: WebSocket, request: IncomingMessage): void => {
    socket.binaryType = 'arraybuffer';
    allSockets.add(socket);
    const ctx: SocketContext = {
      socket,
      senderOrigin: Symbol('collab-sender'),
      room: null,
      removed: false,
      terminal: false,
      revalidation: null,
      liveness: null,
    };
    let joinPromise: Promise<Room | null> | undefined;

    socket.on('error', () => {
      removeSocket(ctx);
      try {
        socket.terminate();
      } catch {
        // Socket is already closed.
      }
    });
    socket.on('close', () => {
      removeSocket(ctx);
    });
    socket.on('message', (data: RawData, isBinary: boolean) => {
      const pendingJoin = joinPromise;
      if (pendingJoin === undefined) {
        return;
      }
      let bytes: Uint8Array;
      try {
        bytes = rawDataToUint8Array(data);
      } catch {
        failSocket(ctx, CLOSE_INVALID_FRAME);
        return;
      }
      void pendingJoin
        .then((room) => {
          if (room === null || isClosing() || ctx.terminal) {
            return undefined;
          }
          return enqueueRoomTask(room, () =>
            handleRoomFrame(ctx, room, bytes, isBinary, persistUpdate),
          );
        })
        .catch(() => {
          console.error('[collab] failed to process collaboration frame');
          failSocket(ctx, CLOSE_INTERNAL_ERROR);
        });
    });

    // Track liveness from connection establishment so pre-join sockets cannot leak either.
    ctx.liveness = liveness.track(socket, () => {
      removeSocket(ctx);
    });

    let info: JoinInfo | null = null;
    try {
      info = parseJoinParams(new URL(request.url ?? '/', 'http://localhost').searchParams);
    } catch {
      info = null;
    }
    if (info === null) {
      closeSocket(socket, CLOSE_INVALID_FRAME);
      return;
    }
    joinPromise = joinClient(ctx, info);
    void joinPromise.catch(() => {
      removeSocket(ctx);
      closeSocket(socket, CLOSE_INTERNAL_ERROR);
    });
  };

  return {
    sockets: allSockets,
    handleSocket,
  };
}
