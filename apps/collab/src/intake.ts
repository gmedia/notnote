import { MAX_FRAME_BYTES } from './protocol.js';

/** Promises and closures of one waiting frame; without it, millions of tiny frames count as nothing. */
const FRAME_OVERHEAD_BYTES = 1024;
/** One frame of the largest size may wait while another one is saved. */
export const MAX_SOCKET_QUEUED_BYTES = MAX_FRAME_BYTES;
/** Before authorization anyone can send; an honest client has only its state vector to say. */
export const MAX_UNAUTHORIZED_QUEUED_BYTES = 64 * 1024;
/** Four large pastes at once. Frames of a room are saved one by one, so more would only wait. */
export const MAX_ROOM_QUEUED_BYTES = 4 * MAX_FRAME_BYTES;

export interface RoomIntake {
  queuedBytes: number;
  full: boolean;
  readonly sockets: Set<SocketIntake>;
}

export interface SocketIntake {
  queuedBytes: number;
  paused: boolean;
  room: RoomIntake | null;
  readonly setPaused: (paused: boolean) => void;
}

export function createRoomIntake(): RoomIntake {
  return { queuedBytes: 0, full: false, sockets: new Set() };
}

export function createSocketIntake(setPaused: (paused: boolean) => void): SocketIntake {
  return { queuedBytes: 0, paused: false, room: null, setPaused };
}

// A paused reader resumes at half the limit, so it does not toggle on every frame.
function isOver(bytes: number, limit: number, wasOver: boolean): boolean {
  return wasOver ? bytes > limit / 2 : bytes >= limit;
}

function updateSocket(socket: SocketIntake): void {
  const limit = socket.room === null ? MAX_UNAUTHORIZED_QUEUED_BYTES : MAX_SOCKET_QUEUED_BYTES;
  const paused = socket.room?.full === true || isOver(socket.queuedBytes, limit, socket.paused);
  if (paused !== socket.paused) {
    socket.paused = paused;
    socket.setPaused(paused);
  }
}

function changeQueue(socket: SocketIntake, bytes: number): void {
  socket.queuedBytes += bytes;
  changeRoomQueue(socket, bytes);
}

function changeRoomQueue(socket: SocketIntake, bytes: number): void {
  const { room } = socket;
  if (room !== null) {
    room.queuedBytes += bytes;
    const full = isOver(room.queuedBytes, MAX_ROOM_QUEUED_BYTES, room.full);
    if (full !== room.full) {
      room.full = full;
      for (const member of room.sockets) updateSocket(member);
    }
  }
  updateSocket(socket);
}

/** Moves a socket from the limit for strangers to the limits of its room. */
export function enterRoomIntake(socket: SocketIntake, room: RoomIntake): void {
  socket.room = room;
  room.sockets.add(socket);
  changeRoomQueue(socket, socket.queuedBytes);
}

/** Counts one frame until the returned function is called, and pauses the socket at a limit. */
export function queueFrame(socket: SocketIntake, frameBytes: number): () => void {
  const bytes = frameBytes + FRAME_OVERHEAD_BYTES;
  changeQueue(socket, bytes);
  return () => changeQueue(socket, -bytes);
}
