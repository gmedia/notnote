import type { IncomingMessage } from 'node:http';
import WebSocket from 'ws';
import type { RawData } from 'ws';
import { createSocketIntake, enterRoomIntake, queueFrame } from './intake.js';
import type { SocketIntake } from './intake.js';
import type { LoadPageUpdatesPort, PersistUpdatePort } from './postgres-ports.js';
import { MAX_FRAME_BYTES, MSG_SYNC_UPDATE } from './protocol.js';
import type { DenialReason, RevalidationHandle, RevalidationManager } from './revalidation.js';
import { enqueueRoomTask } from './room.js';
import type { Room, RoomRegistry } from './room.js';
import { parseJoinParams } from './subject.js';
import type { JoinInfo } from './subject.js';
import {
  CLOSE_ACCESS_UNVERIFIED,
  CLOSE_FORBIDDEN,
  CLOSE_INTERNAL_ERROR,
  CLOSE_INVALID_FRAME,
  CLOSE_TOO_MANY_SOCKETS,
  closeSocket,
  conciseErrorMessage,
  failSocket,
  rawDataToUint8Array,
  sendOpenSocket,
} from './server-io.js';
import type { FrameContext, FramePorts } from './frame-handler.js';
import { handleRoomFrame } from './frame-handler.js';
import type { LivenessHandle, LivenessSocket } from './liveness.js';

/**
 * One socket per open page: about 20 tabs, plus the old sockets of reloaded tabs that wait for
 * their liveness timeout.
 */
export const MAX_USER_SOCKETS = 64;
/** What a client may leave unread besides one sync reply: four of the largest edits of its peers. */
export const MAX_UNREAD_BYTES = 4 * MAX_FRAME_BYTES;

interface SocketContext extends FrameContext {
  readonly intake: SocketIntake;
  room: Room | null;
  /** Set while the socket counts against the limit of this user. */
  userId: string | null;
  removed: boolean;
  closed: boolean;
  unsavedUpdates: number;
  revalidation: RevalidationHandle | null;
  liveness: LivenessHandle | null;
}

interface SessionManagerDeps {
  readonly rooms: RoomRegistry;
  readonly loadPageUpdates: LoadPageUpdatesPort;
  readonly persistUpdate: PersistUpdatePort;
  readonly revalidation: Pick<RevalidationManager, 'check' | 'start'>;
  readonly liveness: {
    track(socket: LivenessSocket, onTerminate?: () => void): LivenessHandle;
  };
  readonly isClosing: () => boolean;
  /** Milliseconds of a monotonic clock. */
  readonly now: () => number;
}

interface SessionManager {
  readonly sockets: ReadonlySet<WebSocket>;
  hasUnsavedUpdates(socket: WebSocket): boolean;
  handleSocket(socket: WebSocket, request: IncomingMessage): void;
}

export function createSessionManager(deps: SessionManagerDeps): SessionManager {
  const { rooms, loadPageUpdates, persistUpdate, revalidation, liveness, isClosing, now } = deps;
  const allSockets = new Set<WebSocket>();
  const contexts = new WeakMap<WebSocket, SocketContext>();
  const userSockets = new Map<string, number>();

  // Frames outlive their socket. Until the last one is done the room stays loaded, access is
  // rechecked and the user's slot is taken.
  const releaseWhenDone = (ctx: SocketContext): void => {
    if (ctx.intake.queuedBytes > 0) {
      return;
    }
    if (ctx.removed) {
      ctx.revalidation?.stop();
      ctx.revalidation = null;
      if (ctx.room !== null) {
        const room = ctx.room;
        ctx.room = null;
        room.intake.sockets.delete(ctx.intake);
        rooms.removeClient(room, ctx.socket);
      }
    }
    if (ctx.closed && ctx.userId !== null) {
      const others = (userSockets.get(ctx.userId) ?? 1) - 1;
      if (others > 0) {
        userSockets.set(ctx.userId, others);
      } else {
        userSockets.delete(ctx.userId);
      }
      ctx.userId = null;
    }
  };

  const removeSocket = (ctx: SocketContext): void => {
    ctx.removed = true;
    ctx.liveness?.stop();
    ctx.liveness = null;
    allSockets.delete(ctx.socket);
    releaseWhenDone(ctx);
  };

  const trackLiveness = (ctx: SocketContext): void => {
    ctx.liveness = liveness.track(ctx.socket, () => {
      removeSocket(ctx);
    });
  };

  const setPaused = (ctx: SocketContext, paused: boolean): void => {
    if (ctx.removed || ctx.terminal || ctx.socket.readyState !== WebSocket.OPEN) {
      return;
    }
    if (paused) {
      ctx.socket.pause();
      // A paused socket does not read pongs, so liveness would kill a healthy client.
      ctx.liveness?.stop();
      ctx.liveness = null;
      return;
    }
    ctx.socket.resume();
    if (!isClosing()) {
      trackLiveness(ctx);
    }
  };

  const terminate = (ctx: SocketContext): void => {
    ctx.terminal = true;
    try {
      ctx.socket.terminate();
    } catch {
      // Socket is already closed.
    }
  };

  const denyAccess = (ctx: SocketContext, reason: DenialReason): void => {
    removeSocket(ctx);
    // A close frame would wait behind room data that the client has not read yet.
    if (ctx.socket.bufferedAmount > 0) {
      terminate(ctx);
      return;
    }
    failSocket(ctx, reason === 'revoked' ? CLOSE_FORBIDDEN : CLOSE_ACCESS_UNVERIFIED);
  };

  const isAuthorized = (ctx: SocketContext): boolean => ctx.revalidation?.isCurrent() ?? false;

  const terminateSlowReader = (ctx: SocketContext): boolean => {
    if (ctx.socket.bufferedAmount - ctx.replyBytes <= MAX_UNREAD_BYTES) {
      return false;
    }
    terminate(ctx);
    return true;
  };

  const deliver = (peer: WebSocket, frame: Uint8Array): void => {
    const ctx = contexts.get(peer);
    if (ctx === undefined || !isAuthorized(ctx) || terminateSlowReader(ctx)) {
      return;
    }
    if (!sendOpenSocket(peer, frame)) {
      terminate(ctx);
    }
  };

  /** A tab that closed right after typing still joins, so that its edits are saved. */
  const mayJoin = (ctx: SocketContext): boolean =>
    !isClosing() &&
    !ctx.terminal &&
    (ctx.socket.readyState === WebSocket.OPEN || ctx.unsavedUpdates > 0);

  const joinClient = async (ctx: SocketContext, info: JoinInfo): Promise<Room | null> => {
    const access = await revalidation.check(info);
    if (access.verdict !== 'allowed') {
      denyAccess(ctx, access.verdict);
      return null;
    }
    if (!mayJoin(ctx)) {
      return null;
    }
    // Starts before the room load, which can take longer than a permission may go unchecked.
    ctx.revalidation = revalidation.start(
      info,
      (reason) => {
        denyAccess(ctx, reason);
      },
      access.startedAt,
    );
    const room = rooms.getOrCreate(info.workspaceId, info.pageId, loadPageUpdates);
    ctx.room = room;
    room.clients.add(ctx.socket);
    enterRoomIntake(ctx.intake, room.intake);
    try {
      await room.ready;
    } catch (error) {
      console.error(`[collab] failed to load room updates: ${conciseErrorMessage(error)}`);
      removeSocket(ctx);
      closeSocket(ctx.socket, CLOSE_INTERNAL_ERROR);
      return null;
    }
    if (!mayJoin(ctx) || room.destroyed) {
      removeSocket(ctx);
      return null;
    }
    return room;
  };

  const handleSocket = (socket: WebSocket, request: IncomingMessage): void => {
    socket.binaryType = 'arraybuffer';
    allSockets.add(socket);
    const ctx: SocketContext = {
      socket,
      senderOrigin: Symbol('collab-sender'),
      intake: createSocketIntake((paused) => {
        setPaused(ctx, paused);
      }),
      room: null,
      userId: null,
      removed: false,
      closed: false,
      terminal: false,
      unsavedUpdates: 0,
      replyBytes: 0,
      waitingVector: null,
      resyncRequestedAt: null,
      updateRefused: false,
      revalidation: null,
      liveness: null,
    };
    contexts.set(socket, ctx);
    const framePorts: FramePorts = {
      now,
      persistUpdate,
      isAuthorized: () => isAuthorized(ctx),
      deliver,
    };
    let joinPromise: Promise<Room | null> | undefined;

    socket.on('error', () => {
      removeSocket(ctx);
      // After a protocol error, such as a message that is too large, ws is already sending the
      // close code that tells the client why.
      if (socket.readyState === WebSocket.CLOSING) {
        return;
      }
      terminate(ctx);
    });
    socket.on('close', () => {
      ctx.closed = true;
      removeSocket(ctx);
    });
    // ws answers pings by itself, and a client that reads nothing can send them without end.
    socket.on('ping', () => {
      terminateSlowReader(ctx);
    });
    socket.on('message', (data: RawData, isBinary: boolean) => {
      const pendingJoin = joinPromise;
      if (pendingJoin === undefined || ctx.removed || ctx.terminal) {
        return;
      }
      let bytes: Uint8Array;
      try {
        bytes = rawDataToUint8Array(data);
      } catch {
        failSocket(ctx, CLOSE_INVALID_FRAME);
        return;
      }
      const release = queueFrame(ctx.intake, bytes.byteLength);
      const isUpdate = bytes[0] === MSG_SYNC_UPDATE;
      if (isUpdate) {
        ctx.unsavedUpdates += 1;
      }
      void pendingJoin
        .then((room) => {
          // During shutdown the update stays counted as unsaved, so the client is told.
          if (room === null || isClosing() || ctx.terminal) {
            return undefined;
          }
          return enqueueRoomTask(room, async () => {
            await handleRoomFrame(ctx, room, bytes, isBinary, framePorts);
            if (isUpdate) {
              ctx.unsavedUpdates -= 1;
            }
          });
        })
        .catch(() => {
          console.error('[collab] failed to process collaboration frame');
          failSocket(ctx, CLOSE_INTERNAL_ERROR);
        })
        .finally(() => {
          release();
          releaseWhenDone(ctx);
        });
    });

    // Track liveness from connection establishment so pre-join sockets cannot leak either.
    trackLiveness(ctx);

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
    const openSockets = userSockets.get(info.userId) ?? 0;
    if (openSockets >= MAX_USER_SOCKETS) {
      failSocket(ctx, CLOSE_TOO_MANY_SOCKETS);
      return;
    }
    userSockets.set(info.userId, openSockets + 1);
    ctx.userId = info.userId;
    joinPromise = joinClient(ctx, info);
    void joinPromise.catch(() => {
      removeSocket(ctx);
      closeSocket(socket, CLOSE_INTERNAL_ERROR);
    });
  };

  return {
    sockets: allSockets,
    hasUnsavedUpdates: (socket) => {
      const ctx = contexts.get(socket);
      // A paused socket can hold edits that nobody has read yet.
      return (
        ctx !== undefined && (ctx.unsavedUpdates > 0 || ctx.updateRefused || ctx.intake.paused)
      );
    },
    handleSocket,
  };
}
