import type { WebSocket } from 'ws';
import * as Y from 'yjs';
import type { LoadPageUpdatesPort } from './postgres-ports.js';
import { createDoc, replayUpdates } from './safe-update.js';

export const ROOM_ORIGIN = 'notnote-collab-room-replay';

export interface Room {
  readonly key: string;
  readonly workspaceId: string;
  readonly pageId: string;
  readonly doc: Y.Doc;
  readonly clients: Set<WebSocket>;
  readonly ready: Promise<void>;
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
  const unreadable = replayUpdates(doc, updates, ROOM_ORIGIN);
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
