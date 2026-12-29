import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  createDoc,
  encodeVisibleState,
  replayUpdates,
  tryApplyUpdate,
} from '../src/safe-update.js';
import {
  HONEST,
  brokenUpdate,
  emptyStructUpdate,
  honestUpdates,
  hugeDeleteSetUpdate,
  hugeStructUpdate,
  isAlive,
  overlappingUpdate,
  textOf,
  uncollectableUpdates,
} from './broken-updates.js';

describe('unreadable updates', () => {
  it('rejects a broken update and keeps the document usable', () => {
    const [first, second] = honestUpdates();
    const doc = new Y.Doc();
    expect(tryApplyUpdate(doc, first)).toBe(true);
    expect(tryApplyUpdate(doc, brokenUpdate(HONEST, 5))).toBe(false);
    expect(tryApplyUpdate(doc, Uint8Array.from([255, 255, 255]))).toBe(false);
    expect(tryApplyUpdate(doc, second)).toBe(true);
    expect(textOf(doc)).toBe('helloabc');
  });

  it('accepts a good update that triggers a broken parked one', () => {
    const [first, second] = honestUpdates();
    const doc = new Y.Doc();
    expect(tryApplyUpdate(doc, first)).toBe(true);
    expect(tryApplyUpdate(doc, brokenUpdate(HONEST, 8))).toBe(true);
    expect(tryApplyUpdate(doc, second)).toBe(true);
    expect(textOf(doc)).toBe('helloabc');
  });

  it('replays every good row around broken ones, also rows that were parked with them', () => {
    const [first, second] = honestUpdates();
    const other = new Y.Doc();
    other.clientID = 5;
    Y.applyUpdate(other, first);
    const start = Y.encodeStateVector(other);
    other.getText('content').insert(0, 'A');
    const a = Y.encodeStateAsUpdate(other, start);
    const afterA = Y.encodeStateVector(other);
    other.getText('content').insert(1, 'B');
    const b = Y.encodeStateAsUpdate(other, afterA);

    const doc = new Y.Doc();
    const rows = [first, b, brokenUpdate(HONEST, 8), second, a, Uint8Array.from([255])];
    expect(replayUpdates(doc, rows)).toBe(2);
    expect(textOf(doc)).toBe('ABhelloabc');
    expect(replayUpdates(new Y.Doc(), [first, second])).toBe(0);
  });

  it('refuses a struct without content, which would silence the document', () => {
    const [first, second] = honestUpdates();
    const empty = emptyStructUpdate(HONEST);
    const unguarded = new Y.Doc();
    Y.applyUpdate(unguarded, first);
    expect(() => Y.applyUpdate(unguarded, empty)).toThrow();
    expect(isAlive(unguarded)).toBe(false);

    const live = new Y.Doc();
    Y.applyUpdate(live, first);
    expect(tryApplyUpdate(live, empty)).toBe(false);
    const loaded = new Y.Doc();
    expect(replayUpdates(loaded, [first, empty, second])).toBe(1);
    expect(textOf(loaded)).toBe('helloabc');
    for (const doc of [live, loaded]) expect(isAlive(doc)).toBe(true);
  });

  it.each([
    ['struct', hugeStructUpdate(HONEST)],
    ['delete set', hugeDeleteSetUpdate(HONEST)],
  ])('refuses a %s with a clock that cannot be counted exactly', (_name, huge) => {
    const [first, second] = honestUpdates();
    const live = new Y.Doc();
    Y.applyUpdate(live, first);
    expect(tryApplyUpdate(live, huge)).toBe(false);
    expect(tryApplyUpdate(live, second)).toBe(true);
    const loaded = new Y.Doc();
    expect(replayUpdates(loaded, [first, huge, second])).toBe(1);
    for (const doc of [live, loaded]) {
      expect(textOf(doc)).toBe('helloabc');
      expect(isAlive(doc)).toBe(true);
    }
  });

  it('survives deleted content that Yjs cannot collect', () => {
    const [first, second] = honestUpdates();
    const rows = [first, ...uncollectableUpdates(), second];
    const unguarded = new Y.Doc();
    replayUpdates(unguarded, rows);
    expect(isAlive(unguarded)).toBe(false);

    const live = createDoc();
    for (const row of rows) expect(tryApplyUpdate(live, row)).toBe(true);
    const loaded = createDoc();
    expect(replayUpdates(loaded, rows)).toBe(0);
    for (const doc of [live, loaded]) {
      expect(textOf(doc)).toBe('helloabc');
      expect(isAlive(doc)).toBe(true);
    }
  });

  it('does not hide an error of an observer', () => {
    const [first] = honestUpdates();
    const doc = new Y.Doc();
    doc.getText('content').observe(() => {
      throw new Error('view is broken');
    });
    expect(tryApplyUpdate(doc, first)).toBe(false);
  });

  it('keeps parked updates out of sync replies and saves', () => {
    const [first] = honestUpdates();
    const rows = [first, overlappingUpdate(HONEST)];
    const room = new Y.Doc();
    const client = new Y.Doc();
    client.clientID = 5;
    for (const doc of [room, client]) expect(replayUpdates(doc, rows)).toBe(0);

    const vector = Y.encodeStateVector(client);
    expect(tryApplyUpdate(client, Y.encodeStateAsUpdate(room, vector))).toBe(false);
    expect(tryApplyUpdate(client, encodeVisibleState(room, vector))).toBe(true);

    client.getText('content').insert(5, ' world');
    const reloaded = new Y.Doc();
    expect(replayUpdates(reloaded, [...rows, encodeVisibleState(client)])).toBe(0);
    expect(textOf(reloaded)).toBe('hello world');
  });

  it('leaves parked updates in the document, so they appear once their predecessor arrives', () => {
    const [first, second] = honestUpdates();
    const doc = new Y.Doc();
    expect(tryApplyUpdate(doc, second)).toBe(true);
    expect(encodeVisibleState(doc)).toEqual(Uint8Array.from([0, 0]));
    expect(tryApplyUpdate(doc, first)).toBe(true);
    expect(textOf(doc)).toBe('helloabc');
  });
});
