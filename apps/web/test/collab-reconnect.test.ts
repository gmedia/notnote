import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  CONFIRM_AFTER_MS,
  FIRST_ANSWER_TIMEOUT_MS,
  MSG_STATE_VECTOR,
  MSG_SYNC_UPDATE,
  OPEN_TIMEOUT_MS,
  PROBE_INTERVAL_MS,
  PROBE_TIMEOUT_MS,
  STABLE_AFTER_MS,
} from '../src/collab-client.js';
import { CollabWorld, serverFrame, textOf } from './fake-collab.js';

// Megabytes of text take long on a busy machine. Only a failing test waits this long.
vi.setConfig({ testTimeout: 60_000 });

const HOUR_MS = 3_600_000;
const TOO_LARGE = 'x'.repeat(2 * 1024 * 1024);

let world: CollabWorld;

beforeEach(() => {
  world = new CollabWorld();
});

afterEach(() => {
  world.destroy();
});

describe('reconnect', () => {
  test('sends text typed after a close, while waiting and while connecting', () => {
    world.session.start();
    world.acceptSession();
    world.type('live ');
    world.socket.closeFromServer(1001);
    expect(world.status).toBe('closed');
    world.type('offline ');
    world.timeToReconnect(2_000);
    expect(world.status).toBe('connecting');
    world.type('connecting');
    world.acceptSession();
    expect(world.status).toBe('open');
    expect(textOf(world.serverDoc)).toBe('live offline connecting');
    world.type('!');
    expect(textOf(world.serverDoc)).toBe('live offline connecting!');
  });

  test('sends a deletion that was made while offline', () => {
    world.session.start();
    world.acceptSession();
    world.type('keep drop');
    world.socket.closeFromServer(1006);
    world.doc.getText('content').delete(4, 5);
    world.timeToReconnect(2_000);
    world.acceptSession();
    expect(textOf(world.serverDoc)).toBe('keep');
  });

  test('waits longer after each failure up to a limit, and never gives up', () => {
    world.session.start();
    const waits = Array.from({ length: 50 }, () => {
      world.socket.fail();
      return world.timeToReconnect(31_000);
    });
    expect(waits.slice(0, 7)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    expect(waits.at(-1)).toBe(30_000);
  });

  test('half of each wait is random', () => {
    world.random = 0;
    world.session.start();
    world.socket.fail();
    expect(world.timeToReconnect(2_000)).toBe(500);
    world.random = 0.5;
    world.socket.fail();
    expect(world.timeToReconnect(2_000)).toBe(1_500);
  });

  test('starts with a short wait again only after an accepted session stayed up', () => {
    world.session.start();
    for (const expected of [1_000, 2_000, 4_000]) {
      world.acceptSession();
      world.clock.advance(STABLE_AFTER_MS - 1);
      world.socket.closeFromServer(1011);
      expect(world.timeToReconnect(5_000)).toBe(expected);
    }
    world.acceptSession();
    world.clock.advance(STABLE_AFTER_MS);
    world.socket.closeFromServer(1011);
    expect(world.timeToReconnect(5_000)).toBe(1_000);
  });

  test.each([undefined, 1001, 1006, 1011, 4503, 4511])('code %s: retries soon', (code) => {
    world.session.start();
    world.acceptSession();
    world.socket.closeFromServer(code);
    expect(world.timeToReconnect(2_000)).toBe(1_000);
    expect(world.denials).toBe(0);
  });

  test.each([1009, 4400, 4429])('code %i: retries, but never quickly', (code) => {
    world.random = 0;
    world.session.start();
    const waits = Array.from({ length: 6 }, () => {
      world.acceptSession();
      world.socket.closeFromServer(code);
      return world.timeToReconnect(HOUR_MS);
    });
    expect(waits).toEqual([15_000, 30_000, 60_000, 120_000, 150_000, 150_000]);
  });

  test('code 4403: never connects again and reports the denial once', () => {
    world.session.start();
    world.acceptSession();
    world.socket.closeFromServer(4403);
    expect([world.status, world.denials]).toEqual(['closed', 1]);
    world.session.retryNow();
    world.clock.advance(HOUR_MS);
    expect([world.sockets.length, world.denials, world.clock.waitingCount]).toEqual([1, 1, 0]);
  });

  test('close() ends a waiting session without a leftover timer or listener', () => {
    world.session.start();
    world.socket.fail();
    world.session.close();
    world.type('later');
    world.clock.advance(HOUR_MS);
    expect([world.sockets.length, world.clock.waitingCount]).toEqual([1, 0]);
    expect(world.session.hasUnconfirmedEdits).toBe(false);
  });

  test('retryNow() ends the wait but does not disturb a running connection', () => {
    world.session.start();
    world.session.retryNow();
    expect(world.sockets).toHaveLength(1);
    world.socket.fail();
    world.session.retryNow();
    expect(world.sockets).toHaveLength(2);
    world.acceptSession();
    world.clock.advance(STABLE_AFTER_MS);
    expect(world.sockets).toHaveLength(2);
  });
});

describe('frame sizes', () => {
  test('accepts a first answer above 2 MiB', () => {
    world.serverDoc.getText('content').insert(0, TOO_LARGE);
    world.session.start();
    world.acceptSession();
    expect(world.status).toBe('open');
    expect(textOf(world.doc)).toHaveLength(TOO_LARGE.length);
  });

  test('an answer above 2 MiB opens no more connections until the text is smaller', () => {
    world.session.start();
    world.type(TOO_LARGE);
    world.acceptSession();
    expect(world.status).toBe('error');
    expect(world.statuses).not.toContain('open');
    world.clock.advance(HOUR_MS);
    expect(world.sockets).toHaveLength(1);
    expect(world.session.hasUnconfirmedEdits).toBe(true);

    world.doc.getText('content').delete(10, TOO_LARGE.length);
    world.timeToReconnect(30_000);
    world.acceptSession();
    expect(world.status).toBe('open');
    expect(textOf(world.serverDoc)).toBe('x'.repeat(10));
  });

  test('stored content above 2 MiB that is loaded late is not sent back', () => {
    world.serverDoc.getText('content').insert(0, TOO_LARGE);
    const stored = Y.encodeStateAsUpdate(world.serverDoc);
    world.session.start();
    world.socket.accept();
    world.socket.receive(serverFrame(MSG_STATE_VECTOR, Y.encodeStateVector(world.serverDoc)));
    const sentBefore = world.socket.sentOfType(MSG_SYNC_UPDATE);
    Y.applyUpdate(world.doc, stored, 'load');
    expect(world.status).toBe('open');
    expect(world.socket.sentOfType(MSG_SYNC_UPDATE)).toBe(sentBefore + 1);
    expect(world.socket.sent.at(-1)?.byteLength).toBeLessThan(100);
  });

  test('a paste above 2 MiB goes offline without a reconnect loop', () => {
    world.session.start();
    world.acceptSession();
    world.type(TOO_LARGE);
    expect(world.status).toBe('error');
    world.clock.advance(HOUR_MS);
    expect(world.sockets).toHaveLength(1);
  });
});

describe('live status', () => {
  test('is open only after the first state vector of the server', () => {
    world.session.start();
    world.socket.accept();
    expect(world.status).toBe('connecting');
    world.socket.receive(serverFrame(MSG_SYNC_UPDATE, Y.encodeStateAsUpdate(world.serverDoc)));
    expect(world.status).toBe('connecting');
    world.socket.receive(serverFrame(MSG_STATE_VECTOR, Y.encodeStateVector(world.serverDoc)));
    expect(world.status).toBe('open');
  });

  test('a server that never answers is left, with more time on each attempt', () => {
    world.session.start();
    for (const limit of [1, 2, 4, 4].map((factor) => factor * FIRST_ANSWER_TIMEOUT_MS)) {
      world.socket.accept();
      world.clock.advance(limit - 1);
      expect(world.status).toBe('connecting');
      world.clock.advance(1);
      expect(world.status).toBe('closed');
      world.timeToReconnect(31_000);
    }
    expect(world.statuses).not.toContain('open');
  });

  test('a socket that never opens is given up', () => {
    world.session.start();
    world.clock.advance(OPEN_TIMEOUT_MS);
    expect(world.status).toBe('closed');
    expect(world.timeToReconnect(2_000)).toBe(1_000);
  });

  test('an accepted connection that goes silent stops being live and is replaced', () => {
    world.session.start();
    world.acceptSession();
    world.muteServer();
    world.clock.advance(PROBE_INTERVAL_MS + PROBE_TIMEOUT_MS - 1);
    expect(world.status).toBe('open');
    world.clock.advance(1);
    expect([world.status, world.socket.readyState]).toEqual(['closed', 3]);
  });

  test('text typed into a dead connection is noticed sooner and sent by the next one', () => {
    world.session.start();
    world.acceptSession();
    world.muteServer();
    world.type('into the void');
    world.clock.advance(CONFIRM_AFTER_MS + PROBE_TIMEOUT_MS);
    expect(world.status).toBe('closed');
    world.timeToReconnect(2_000);
    world.acceptSession();
    expect(textOf(world.serverDoc)).toBe('into the void');
  });

  test('frames of other people prove that the connection is alive', () => {
    world.session.start();
    world.acceptSession();
    world.muteServer();
    world.clock.advance(PROBE_INTERVAL_MS + PROBE_TIMEOUT_MS - 1);
    world.socket.receive(serverFrame(MSG_SYNC_UPDATE, Y.encodeStateAsUpdate(world.serverDoc)));
    world.clock.advance(PROBE_TIMEOUT_MS - 1);
    expect(world.status).toBe('open');
  });

  test('an idle hour sends only state vectors, so the server stores nothing', () => {
    world.session.start();
    world.acceptSession();
    world.type('text');
    const updates = world.socket.sentOfType(MSG_SYNC_UPDATE);
    const vectors = world.socket.sentOfType(MSG_STATE_VECTOR);
    world.clock.advance(HOUR_MS);
    expect(world.sockets).toHaveLength(1);
    expect(world.socket.sentOfType(MSG_SYNC_UPDATE)).toBe(updates);
    expect(world.socket.sentOfType(MSG_STATE_VECTOR) - vectors).toBe(HOUR_MS / PROBE_INTERVAL_MS);
  });

  test('sends everything again when the server says that it lacks a change', () => {
    world.session.start();
    world.acceptSession();
    world.muteServer();
    world.type('refused');
    expect(textOf(world.serverDoc)).toBe('');
    world.acceptSession();
    world.socket.receive(serverFrame(MSG_STATE_VECTOR, Y.encodeStateVector(world.serverDoc)));
    expect(textOf(world.serverDoc)).toBe('refused');
  });
});

describe('flush', () => {
  test('ends at once when the connection is lost, not after its own timeout', async () => {
    world.session.start();
    world.acceptSession();
    world.muteServer();
    let isFlushed = false;
    const flushed = world.session.flush().then(() => {
      isFlushed = true;
    });
    await Promise.resolve();
    expect(isFlushed).toBe(false);
    world.socket.closeFromServer(1006);
    await Promise.resolve();
    expect(isFlushed).toBe(true);
    await flushed;
  });
});

describe('hasUnconfirmedEdits', () => {
  test('ends a short time after the last edit', () => {
    world.session.start();
    world.acceptSession();
    expect(world.session.hasUnconfirmedEdits).toBe(false);
    world.type('one');
    world.clock.advance(CONFIRM_AFTER_MS - 1);
    expect(world.session.hasUnconfirmedEdits).toBe(true);
    world.clock.advance(1);
    expect(world.session.hasUnconfirmedEdits).toBe(false);
  });

  test('costs one question per pause in typing and none while the user types', () => {
    world.session.start();
    world.acceptSession();
    const before = world.socket.sentOfType(MSG_STATE_VECTOR);
    for (let key = 0; key < 30; key += 1) {
      world.type('x');
      world.clock.advance(CONFIRM_AFTER_MS / 2);
    }
    expect(world.socket.sentOfType(MSG_STATE_VECTOR)).toBe(before);
    world.clock.advance(PROBE_INTERVAL_MS / 2);
    expect(world.socket.sentOfType(MSG_STATE_VECTOR)).toBe(before + 1);
  });

  test('asks soon after a first answer, which is older than the offline edits', () => {
    world.session.start();
    world.type('offline');
    world.socket.accept();
    const { socket } = world;
    socket.receive(serverFrame(MSG_STATE_VECTOR, Y.encodeStateVector(world.serverDoc)));
    expect(world.session.hasUnconfirmedEdits).toBe(true);
    world.clock.advance(CONFIRM_AFTER_MS);
    expect(socket.sent.map(([type]) => type)).toEqual([
      MSG_STATE_VECTOR,
      MSG_SYNC_UPDATE,
      MSG_STATE_VECTOR,
    ]);
    socket.receive(serverFrame(MSG_STATE_VECTOR, Y.encodeStateVector(world.doc)));
    expect(world.session.hasUnconfirmedEdits).toBe(false);
  });

  test('a late answer to an older question does not confirm a later deletion', async () => {
    world.session.start();
    world.acceptSession();
    world.type('secret');
    world.clock.advance(CONFIRM_AFTER_MS + PROBE_INTERVAL_MS - 500);
    world.muteServer();
    const flushed = world.session.flush();
    world.doc.getText('content').delete(0, 6);
    world.clock.advance(CONFIRM_AFTER_MS);
    const answer = serverFrame(MSG_STATE_VECTOR, Y.encodeStateVector(world.serverDoc));
    world.socket.receive(answer);
    expect(textOf(world.serverDoc)).toBe('secret');
    expect(world.session.hasUnconfirmedEdits).toBe(true);
    // The question after the deletion was held back until the older one was answered.
    world.socket.receive(answer);
    expect(world.session.hasUnconfirmedEdits).toBe(false);
    world.clock.advance(CONFIRM_AFTER_MS);
    await flushed;
  });

  test('stays true when the server answers without the edit', () => {
    world.session.start();
    world.acceptSession();
    world.muteServer();
    world.type('lost');
    world.clock.advance(PROBE_INTERVAL_MS);
    world.socket.receive(serverFrame(MSG_STATE_VECTOR, Y.encodeStateVector(world.serverDoc)));
    expect(world.session.hasUnconfirmedEdits).toBe(true);
  });
});
