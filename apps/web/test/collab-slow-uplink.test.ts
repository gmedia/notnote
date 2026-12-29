import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  CONFIRM_AFTER_MS,
  FIRST_ANSWER_TIMEOUT_MS,
  MSG_STATE_VECTOR,
  PROBE_INTERVAL_MS,
  PROBE_TIMEOUT_MS,
} from '../src/collab-client.js';
import { SLOWEST_UPLOAD_BYTES_PER_MS } from '../src/collab-upload.js';
import { CollabWorld, serverFrame, textOf } from './fake-collab.js';

// Megabytes of text take long on a busy machine. Only a failing test waits this long.
vi.setConfig({ testTimeout: 60_000 });

const KBIT_400 = 50;
const MB = 1_000_000;
/** Leaves room for what Yjs adds, so the update still fits in one frame. */
const JUST_BELOW_2_MIB = 2 * 1024 * 1024 - 100;
const MINUTE_MS = 60_000;

let world: CollabWorld;

beforeEach(() => {
  world = new CollabWorld();
});

afterEach(() => {
  world.destroy();
});

const serverVector = (doc: Y.Doc) => serverFrame(MSG_STATE_VECTOR, Y.encodeStateVector(doc));

describe('a large upload on a slow line', () => {
  test.each([
    [MB, KBIT_400],
    [1.5 * MB, KBIT_400],
    [JUST_BELOW_2_MIB, KBIT_400],
    [JUST_BELOW_2_MIB, SLOWEST_UPLOAD_BYTES_PER_MS],
  ])('a paste of %i bytes at %i bytes/ms needs one connection', (bytes, bytesPerMs) => {
    world.uplinkBytesPerMs = bytesPerMs;
    world.session.start();
    world.acceptSession();
    world.clock.advance(MINUTE_MS);
    world.type('x'.repeat(bytes));
    const uploadMs = bytes / bytesPerMs;
    world.clock.advance(uploadMs - 100);
    expect(textOf(world.serverDoc)).toBe('');
    expect(world.session.hasUnconfirmedEdits).toBe(true);
    world.clock.advance(CONFIRM_AFTER_MS);
    expect(textOf(world.serverDoc)).toHaveLength(bytes);
    expect(world.session.hasUnconfirmedEdits).toBe(false);
    world.clock.advance(5 * MINUTE_MS);
    expect(world.sockets).toHaveLength(1);
    expect(world.statuses).toEqual(['connecting', 'open']);
  });

  test('a second paste during the upload of the first needs no new connection', () => {
    world.uplinkBytesPerMs = KBIT_400;
    world.session.start();
    world.acceptSession();
    world.type('x'.repeat(MB));
    world.clock.advance(5_000);
    world.type('x'.repeat(JUST_BELOW_2_MIB));
    world.clock.advance(5 * MINUTE_MS);
    expect(textOf(world.serverDoc)).toHaveLength(MB + JUST_BELOW_2_MIB);
    expect(world.session.hasUnconfirmedEdits).toBe(false);
    expect(world.statuses).toEqual(['connecting', 'open']);
  });

  test('text pasted while offline needs one new connection', () => {
    world.uplinkBytesPerMs = KBIT_400;
    world.session.start();
    world.acceptSession();
    world.clock.advance(1_000);
    world.socket.closeFromServer(1001);
    world.type('x'.repeat(JUST_BELOW_2_MIB));
    world.timeToReconnect(2_000);
    world.acceptSession();
    world.clock.advance(5 * MINUTE_MS);
    expect(textOf(world.serverDoc)).toHaveLength(JUST_BELOW_2_MIB);
    expect(world.session.hasUnconfirmedEdits).toBe(false);
    expect(world.statuses).toEqual(['connecting', 'open', 'closed', 'connecting', 'open']);
  });

  test('a paste gives a question that already waits more time', () => {
    world.session.start();
    world.acceptSession();
    world.muteServer();
    world.clock.advance(PROBE_INTERVAL_MS + PROBE_TIMEOUT_MS - 1);
    world.type('x'.repeat(MB));
    world.clock.advance(30_000);
    expect(world.status).toBe('open');
    world.socket.receive(serverVector(world.doc));
    world.socket.receive(serverVector(world.doc));
    expect(world.session.hasUnconfirmedEdits).toBe(false);
    expect(world.sockets).toHaveLength(1);
  });

  test('a paste before the first answer gives that answer more time', () => {
    world.session.start();
    world.socket.accept();
    world.type('x'.repeat(MB));
    world.clock.advance(FIRST_ANSWER_TIMEOUT_MS + 30_000);
    expect(world.status).toBe('connecting');
    world.socket.receive(serverVector(world.serverDoc));
    expect(world.status).toBe('open');
    expect(world.sockets).toHaveLength(1);
  });
});

describe('a dead connection', () => {
  test('is noticed during a large upload, and the next one saves the text', () => {
    world.uplinkBytesPerMs = KBIT_400;
    world.session.start();
    world.acceptSession();
    world.clock.advance(1_000);
    world.type('x'.repeat(MB));
    world.clock.advance(5_000);
    world.muteServer();
    // 1 s until the question, 15 s for its answer and 58 s for 1 MB at the slowest speed.
    world.clock.advance(65_000);
    expect(world.status).toBe('open');
    world.clock.advance(5_000);
    expect(world.status).toBe('closed');
    world.timeToReconnect(2_000);
    world.acceptSession();
    world.clock.advance(MINUTE_MS);
    expect(textOf(world.serverDoc)).toHaveLength(MB);
    expect(world.session.hasUnconfirmedEdits).toBe(false);
  });

  test('is noticed within the normal time once the upload was answered', () => {
    world.uplinkBytesPerMs = KBIT_400;
    world.session.start();
    world.acceptSession();
    world.type('x'.repeat(JUST_BELOW_2_MIB));
    world.clock.advance(2 * MINUTE_MS);
    expect(world.session.hasUnconfirmedEdits).toBe(false);
    world.muteServer();
    world.clock.advance(PROBE_INTERVAL_MS + PROBE_TIMEOUT_MS);
    expect(world.status).toBe('closed');
  });

  test.each([
    [0, PROBE_INTERVAL_MS + PROBE_TIMEOUT_MS],
    // The paste adds 2.2 s, and the time already waited counts.
    [100_000, PROBE_INTERVAL_MS + PROBE_TIMEOUT_MS + 3_000],
  ])('is not kept open by steady typing after a paste of %i bytes', (bytes, limitMs) => {
    world.session.start();
    world.acceptSession();
    world.muteServer();
    world.type('x'.repeat(bytes));
    const stepMs = CONFIRM_AFTER_MS / 2;
    for (let ms = 0; ms < limitMs; ms += stepMs) {
      world.type('x');
      world.clock.advance(stepMs);
    }
    expect(world.statuses).toContain('closed');
  });
});
