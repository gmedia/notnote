import type { WebSocket } from 'ws';
import * as Y from 'yjs';
import { createRoomIntake } from './intake.js';
import type { RoomIntake } from './intake.js';
import type { LoadPageUpdatesPort } from './postgres-ports.js';
import { createDoc, replaySteps } from './safe-update.js';

export const ROOM_ORIGIN = 'notnote-collab-room-replay';

export interface Room {
  readonly key: string;
  readonly workspaceId: string;
  readonly pageId: string;
  readonly doc: Y.Doc;
  readonly clients: Set<WebSocket>;
  readonly ready: Promise<void>;
  readonly intake: RoomIntake;
  tail: Promise<void>;
  destroyed: boolean;
}

export interface RoomRegistry {
  getOrCreate(workspaceId: string, pageId: string, loadUpdates: LoadPageUpdatesPort): Room;
  removeClient(room: Room, socket: WebSocket): void;
  remove(room: Room): void;
  tails(): readonly Promise<void>[];
  closeAll(): void;
  size(): number;
}

export function destroyRoom(room: Room): void {
  if (room.destroyed) {
    return;
  }
  room.destroyed = true;
  room.doc.destroy();
}

/** How long a room load may keep the event loop before others get a turn. */
const LOAD_SLICE_MS = 20;

let lastTurn: Promise<void> = Promise.resolve();

/**
 * Waits for a turn of the event loop that no other room task or room load uses. Tasks that wait for nothing
 * would otherwise run back to back, and frames for many rooms could keep timers, access checks and
 * the users of other pages waiting for seconds.
 */
function ownTurn(): Promise<void> {
  lastTurn = lastTurn.then(
    () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
  );
  return lastTurn;
}

async function replayRoomUpdates(
  doc: Y.Doc,
  workspaceId: string,
  pageId: string,
  loadUpdates: LoadPageUpdatesPort,
): Promise<void> {
  const updates = await loadUpdates(workspaceId, pageId);
  if (doc.isDestroyed) {
    return;
  }
  const steps = replaySteps(doc, updates, ROOM_ORIGIN);
  let sliceStart = performance.now();
  let step = steps.next();
  while (step.done !== true) {
    if (performance.now() - sliceStart >= LOAD_SLICE_MS) {
      await ownTurn();
      if (doc.isDestroyed) {
        return;
      }
      sliceStart = performance.now();
    }
    step = steps.next();
  }
  const unreadable = step.value;
  if (unreadable > 0) {
    console.error(`[collab] skipped ${unreadable} unreadable updates of page ${pageId}`);
  }
}

export function createRoomRegistry(): RoomRegistry {
  const rooms = new Map<string, Room>();

  const removeRoom = (room: Room): void => {
    if (rooms.get(room.key) === room) {
      rooms.delete(room.key);
    }
    destroyRoom(room);
  };

  const scheduleEviction = (room: Room): void => {
    const observedTail = room.tail;
    void observedTail.then(() => {
      if (room.destroyed || rooms.get(room.key) !== room || room.clients.size > 0) {
        return;
      }
      if (room.tail !== observedTail) {
        scheduleEviction(room);
        return;
      }
      removeRoom(room);
    });
  };

  return {
    getOrCreate(workspaceId, pageId, loadUpdates) {
      const key = `${workspaceId}:${pageId}`;
      const existing = rooms.get(key);
      if (existing !== undefined && !existing.destroyed) {
        return existing;
      }
      const doc = createDoc();
      const room: Room = {
        key,
        workspaceId,
        pageId,
        doc,
        clients: new Set(),
        ready: replayRoomUpdates(doc, workspaceId, pageId, loadUpdates),
        intake: createRoomIntake(),
        tail: Promise.resolve(),
        destroyed: false,
      };
      rooms.set(key, room);
      void room.ready.catch(() => {
        removeRoom(room);
      });
      return room;
    },
    removeClient(room, socket) {
      room.clients.delete(socket);
      if (room.clients.size === 0 && rooms.get(room.key) === room && !room.destroyed) {
        scheduleEviction(room);
      }
    },
    remove(room) {
      removeRoom(room);
    },
    tails() {
      return Array.from(rooms.values(), (room) => room.tail);
    },
    closeAll() {
      for (const room of rooms.values()) {
        room.clients.clear();
        destroyRoom(room);
      }
      rooms.clear();
    },
    size() {
      return rooms.size;
    },
  };
}

export function enqueueRoomTask(room: Room, task: () => Promise<void> | void): Promise<void> {
  const run = room.tail.then(async () => {
    await room.ready;
    await ownTurn();
    if (room.destroyed) {
      return;
    }
    await task();
  });
  room.tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}
