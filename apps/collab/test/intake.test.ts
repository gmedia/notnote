import { describe, expect, it } from 'vitest';
import {
  MAX_ROOM_QUEUED_BYTES,
  MAX_SOCKET_QUEUED_BYTES,
  MAX_UNAUTHORIZED_QUEUED_BYTES,
  createRoomIntake,
  createSocketIntake,
  enterRoomIntake,
  queueFrame,
} from '../src/intake';

const createSocket = () => createSocketIntake(() => undefined);

describe('C4: limits for waiting frames', () => {
  it('pauses all sockets of a full room and resumes them when half of it is done', () => {
    const room = createRoomIntake();
    const sockets = Array.from({ length: 20 }, createSocket);
    for (const socket of sockets) enterRoomIntake(socket, room);
    const share = Math.ceil(MAX_ROOM_QUEUED_BYTES / 10);
    const releases = sockets.slice(0, 9).map((socket) => queueFrame(socket, share));
    expect(sockets.some((socket) => socket.paused)).toBe(false);
    releases.push(...sockets.slice(9, 10).map((socket) => queueFrame(socket, share)));
    expect(sockets.every((socket) => socket.paused)).toBe(true);
    for (const release of releases.splice(0, 4)) release();
    expect(sockets.every((socket) => socket.paused)).toBe(true);
    for (const release of releases.splice(0, 2)) release();
    expect(sockets.some((socket) => socket.paused)).toBe(false);
    for (const release of releases) release();
    expect(room.queuedBytes).toBe(0);
  });

  it('allows a stranger less than a member of a room', () => {
    const socket = createSocket();
    const release = queueFrame(socket, MAX_UNAUTHORIZED_QUEUED_BYTES);
    expect(socket.paused).toBe(true);
    enterRoomIntake(socket, createRoomIntake());
    expect(socket.paused).toBe(false);
    queueFrame(socket, MAX_SOCKET_QUEUED_BYTES);
    expect(socket.paused).toBe(true);
    release();
    expect(socket.paused).toBe(true);
  });

  it('counts the cost of frames that are almost empty', () => {
    const socket = createSocket();
    enterRoomIntake(socket, createRoomIntake());
    for (let count = 0; count < 4096; count += 1) queueFrame(socket, 1);
    expect(socket.paused).toBe(true);
  });
});
