import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { ApiClientError } from '../src/api.js';
import { REMOTE_ORIGIN } from '../src/collab-client.js';
import { PendingContentSaveAlert } from '../src/components/pending-content-save-alert.js';
import { MAX_UPDATE_BYTES, TOO_LARGE_MESSAGE } from '../src/content-changes.js';
import { ContentSaveOutbox, recoverFailedContentSave } from '../src/content-save-outbox.js';
import {
  decodeBase64,
  encodeBase64,
  encodeStateUpdate,
  loadPageContent,
  loadPageContentAtOnce,
} from '../src/page-content-sync.js';
import type { PageUpdatesClient, ReplayPage } from '../src/page-content-sync.js';
import { PageSaves } from '../src/page-saves.js';
import { createDoc, encodeVisibleState, isReadable, tryApplyUpdate } from '../src/safe-update.js';
import { splitUpdate } from '../src/split-update.js';
import { textOf } from './broken-updates.js';

const LARGE = { timeout: 60_000 };
const TARGET = { workspaceId: 'ws', pageId: 'p', subject: 'alice' };

function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** The stored log of one page. `fault` decides what happens to the next save. */
class FakeServer {
  readonly log: Uint8Array[] = [];
  sizes: number[] = [];
  fault: 'none' | 'lost' | 'stored without answer' | number = 'none';

  readonly client: PageUpdatesClient = {
    append: async (encoded) => {
      const update = decodeBase64(encoded);
      this.sizes.push(update.byteLength);
      if (typeof this.fault === 'number') throw new ApiClientError('refused', this.fault, null);
      if (this.fault === 'lost') throw new TypeError('network');
      this.log.push(update);
      if (this.fault === 'stored without answer') throw new Error('No answer within 15 seconds');
      return { seq: String(this.log.length), createdAt: 'now' };
    },
    replay: async (after, limit = 500): Promise<ReplayPage> => {
      const rows = this.log.slice(Number(after), Number(after) + Math.min(limit, 3));
      const next = Number(after) + rows.length;
      return {
        updates: rows.map((update, index) => ({
          seq: String(Number(after) + index + 1),
          update: encodeBase64(update),
          createdAt: 'now',
        })),
        nextAfterSeq: String(next),
        hasMore: next < this.log.length,
      };
    },
  };

  async read(): Promise<Y.Doc> {
    const doc = createDoc();
    await loadPageContent(doc, this.client.replay);
    return doc;
  }
}

function makeOutbox(retryDelaysMs: readonly number[] = []): ContentSaveOutbox {
  return new ContentSaveOutbox({ retryDelaysMs, onFailure: () => {} });
}

/** What the editor does with its document, without the editor. */
class Tab {
  readonly doc = createDoc();
  readonly saves: PageSaves;
  private readonly stop: () => void;

  constructor(
    readonly server: FakeServer,
    readonly outbox: ContentSaveOutbox,
    maxUpdateBytes = MAX_UPDATE_BYTES,
  ) {
    const { doc } = this;
    const { client } = server;
    this.saves = new PageSaves({ doc, target: TARGET, client, outbox, maxUpdateBytes });
    this.stop = outbox.subscribeEvents(({ type, input }) => {
      if (type === 'saved' && this.saves.revisionOf(input) !== undefined) this.saves.confirm(input);
    });
  }

  get text(): Y.Text {
    return this.doc.getText('content');
  }

  async load(): Promise<void> {
    this.saves.restoreQueued(() => 0);
    await this.saves.load(this.server.client.replay);
  }

  save() {
    const pending = this.saves.capture(0);
    const save = () => this.saves.send(pending);
    return recoverFailedContentSave({ save, outbox: this.outbox, pending });
  }

  close(): void {
    this.stop();
  }
}

/** State vector and deletions: everything that a document knows. */
const stateOf = (doc: Y.Doc): string => encodeBase64(encodeVisibleState(doc));

async function expectNothingMissing(tab: Tab): Promise<void> {
  const reader = await tab.server.read();
  const known = Y.decodeStateVector(Y.encodeStateVector(reader));
  for (const [client, clock] of Y.decodeStateVector(tab.saves.stored.vector))
    expect(known.get(client) ?? 0).toBeGreaterThanOrEqual(clock);
}

async function expectStored(tab: Tab): Promise<void> {
  const reader = await tab.server.read();
  expect(textOf(reader)).toBe(textOf(tab.doc));
  // Adding everything that the editor knows changes nothing.
  const before = stateOf(reader);
  Y.applyUpdate(reader, encodeVisibleState(tab.doc));
  expect(stateOf(reader)).toBe(before);
}

describe('saves send only what the server may lack', () => {
  test('a page grows above 1 MiB across several saves', LARGE, async () => {
    const server = new FakeServer();
    const tab = new Tab(server, makeOutbox());
    await tab.load();
    for (const letter of 'abcd') {
      tab.text.insert(tab.text.length, letter.repeat(400_000));
      expect(await tab.save()).toEqual({ state: 'saved' });
    }
    expect(server.sizes).toHaveLength(4);
    expect(Math.max(...server.sizes)).toBeLessThan(500_000);
    await expectStored(tab);

    const next = new Tab(server, tab.outbox);
    await next.load();
    next.text.delete(0, 3);
    next.text.insert(5, 'later');
    server.sizes = [];
    expect(await next.save()).toEqual({ state: 'saved' });
    expect(server.sizes.every((size) => size < 200)).toBe(true);
    await expectStored(next);
  });

  test('one paste above 1 MiB is saved in several valid updates', LARGE, async () => {
    const server = new FakeServer();
    const tab = new Tab(server, makeOutbox());
    await tab.load();
    tab.text.insert(0, 'before');
    await tab.save();
    tab.text.insert(3, '🌍é'.repeat(400_000));
    server.sizes = [];
    expect(await tab.save()).toEqual({ state: 'saved' });
    expect(server.sizes.length).toBeGreaterThan(1);
    expect(Math.max(...server.sizes)).toBeLessThanOrEqual(MAX_UPDATE_BYTES);
    await expectStored(tab);
  });

  test('a save that stops between two parts continues there', LARGE, async () => {
    const tab = new Tab(new FakeServer(), makeOutbox());
    tab.text.insert(0, 'x'.repeat(2_500_000));
    const pending = tab.saves.capture(0);
    const sent: string[] = [];
    let failAt = 1;
    const send = async (encoded: string): Promise<void> => {
      if (sent.length === failAt) throw new Error('offline');
      sent.push(encoded);
    };
    await expect(pending.changes?.send(send)).rejects.toThrow('offline');
    failAt = -1;
    await pending.changes?.send(send);
    expect(sent.length).toBeGreaterThan(2);
    expect(new Set(sent).size).toBe(sent.length);
    const reader = createDoc();
    for (const part of sent) Y.applyUpdate(reader, decodeBase64(part));
    expect(textOf(reader)).toBe(textOf(tab.doc));
  });

  test('live changes and unanswered saves are sent again until a save is confirmed', async () => {
    const server = new FakeServer();
    const tab = new Tab(server, makeOutbox());
    await tab.load();
    const bob = new Y.Doc();
    bob.getText('content').insert(0, 'from bob');
    Y.applyUpdate(tab.doc, Y.encodeStateAsUpdate(bob), REMOTE_ORIGIN);
    tab.text.insert(0, 'mine ');
    server.fault = 'lost';
    await tab.save();
    tab.text.insert(0, 'more ');
    server.fault = 'none';
    expect(await tab.save()).toEqual({ state: 'saved' });
    await expectStored(tab);
  });

  test('text typed while a save runs is sent with the next one', async () => {
    const server = new FakeServer();
    const tab = new Tab(server, makeOutbox());
    tab.text.insert(0, 'first');
    const running = tab.save();
    tab.text.insert(5, ' second');
    expect(await running).toEqual({ state: 'saved' });
    expect(textOf(await server.read())).toBe('first');
    expect(await tab.save()).toEqual({ state: 'saved' });
    await expectStored(tab);
  });

  test('a deletion alone is saved', async () => {
    const server = new FakeServer();
    const tab = new Tab(server, makeOutbox());
    tab.text.insert(0, 'secret');
    await tab.save();
    tab.text.delete(0, 6);
    await tab.save();
    expect(textOf(await server.read())).toBe('');
  });

  test('parked updates are never sent', async () => {
    const author = new Y.Doc();
    author.getText('content').insert(0, 'missing');
    const vector = Y.encodeStateVector(author);
    author.getText('content').insert(7, 'parked');
    const server = new FakeServer();
    const tab = new Tab(server, makeOutbox());
    Y.applyUpdate(tab.doc, Y.encodeStateAsUpdate(author, vector), REMOTE_ORIGIN);
    expect(tab.doc.store.pendingStructs).not.toBeNull();
    tab.text.insert(0, 'own');
    await tab.save();
    expect(server.log).toHaveLength(1);
    const reader = await server.read();
    expect([textOf(reader), reader.store.pendingStructs]).toEqual(['own', null]);
  });

  test('random sequences never lose text', LARGE, async () => {
    const seen = { split: 0, failed: 0, restored: 0, tooLarge: 0, replaced: 0 };
    for (let seed = 1; seed <= 50; seed += 1) {
      const random = randomFrom(seed);
      const pick = (max: number): number => Math.floor(random() * max);
      const server = new FakeServer();
      const outbox = makeOutbox();
      const bob = createDoc();
      const edit = (doc: Y.Doc): void => {
        const text = doc.getText('content');
        if (text.length > 0 && random() < 0.4) {
          const at = pick(text.length);
          text.delete(at, Math.min(text.length - at, 1 + pick(40)));
        } else text.insert(pick(text.length + 1), `${pick(10)}é🌍`.repeat(1 + pick(150)));
      };
      let tab = new Tab(server, outbox, 900);
      await tab.load();
      for (let step = 0; step < 40; step += 1) {
        const faults = ['none', 'none', 'none', 'lost', 'stored without answer', 503, 400] as const;
        server.fault = faults[pick(faults.length)] ?? 'none';
        const action = random();
        if (action < 0.4) edit(tab.doc);
        else if (action < 0.55) {
          // Live sync: the row of this change may be stored later, or never.
          Y.applyUpdate(bob, encodeVisibleState(tab.doc));
          edit(bob);
          const update = encodeVisibleState(bob, Y.encodeStateVector(tab.doc));
          Y.applyUpdate(tab.doc, update, REMOTE_ORIGIN);
        } else if (action < 0.85) {
          const requests = server.sizes.length;
          const failedBefore = outbox.getFailed().length;
          const result = await tab.save();
          if (result.state === 'saved') await expectStored(tab);
          else seen.failed += 1;
          if (result.state === 'saved' && server.sizes.length > requests + 1) seen.split += 1;
          if (outbox.getFailed().length < failedBefore) seen.replaced += 1;
          if (outbox.getFailed().some(({ tooLarge }) => tooLarge)) seen.tooLarge += 1;
        } else if (action < 0.93) {
          // The editor closes with unsaved text and opens again.
          const text = textOf(tab.doc);
          const input = tab.saves.capture(0);
          tab.close();
          await outbox.enqueue(input);
          if (outbox.getPending(TARGET).length > 0) seen.restored += 1;
          tab = new Tab(server, outbox, 900);
          await tab.load();
          expect(textOf(tab.doc)).toBe(text);
        } else await outbox.retryAll();
        await expectNothingMissing(tab);
      }
      server.fault = 'none';
      const last = new Tab(server, outbox);
      Y.applyUpdate(last.doc, encodeVisibleState(tab.doc));
      last.saves.stored.add(tab.saves.stored.vector);
      expect(await last.save()).toEqual({ state: 'saved' });
      await expectStored(last);
      expect(textOf(await server.read())).toBe(textOf(tab.doc));
      tab.close();
    }
    for (const count of Object.values(seen)) expect(count).toBeGreaterThan(5);
  });
});

describe('splitUpdate', () => {
  function readerOf(...updates: readonly Uint8Array[]): Y.Doc {
    const doc = createDoc();
    for (const update of updates) expect(tryApplyUpdate(doc, update)).toBe(true);
    return doc;
  }

  test('a reader sees nothing of a split change until the last part', LARGE, () => {
    for (let seed = 1; seed <= 15; seed += 1) {
      const random = randomFrom(seed);
      const base = createDoc();
      base.getText('content').insert(0, 'old text');
      const old = Y.encodeStateAsUpdate(base);
      const authors = [1, 2, 3].map(() => readerOf(old));
      for (const doc of authors) {
        const root = doc.getXmlFragment('blocks');
        for (let i = 0; i < 20; i += 1) {
          const list = new Y.XmlElement('bulletList');
          const item = new Y.XmlElement('listItem');
          item.setAttribute('level', String(i));
          item.insert(0, [new Y.XmlText('🌍'.repeat(Math.floor(random() * 900)))]);
          list.insert(0, [item]);
          root.insert(Math.floor(random() * (root.length + 1)), [list]);
        }
        doc.getText('content').delete(0, 3);
      }
      const [author] = authors;
      if (author === undefined) throw new Error('No author');
      for (const other of authors) Y.applyUpdate(author, Y.encodeStateAsUpdate(other));
      const change = encodeVisibleState(author, Y.encodeStateVector(base));
      const parts = splitUpdate(change, 8_000, 100) ?? [];
      expect(parts.length).toBeGreaterThan(2);
      expect(parts.every((part) => part.byteLength <= 8_000 && isReadable(part))).toBe(true);
      const reader = readerOf(old);
      for (const part of parts.slice(0, -1)) {
        expect(tryApplyUpdate(reader, part)).toBe(true);
        expect(stateOf(reader)).toBe(stateOf(base));
      }
      expect(tryApplyUpdate(reader, parts.at(-1) ?? new Uint8Array())).toBe(true);
      expect([reader.store.pendingStructs, reader.store.pendingDs]).toEqual([null, null]);
      const blocks = (doc: Y.Doc): string => doc.getXmlFragment('blocks').toString();
      expect([textOf(reader), blocks(reader)]).toEqual([textOf(author), blocks(author)]);
    }
  });

  test('gives up when one change, the deletions or the number of parts is too large', LARGE, () => {
    const attribute = new Y.Doc();
    attribute.getMap('content').set('image', 'x'.repeat(5_000));
    expect(splitUpdate(Y.encodeStateAsUpdate(attribute), 4_000, 16)).toBeNull();

    const deletions = new Y.Doc();
    deletions.getText('content').insert(0, 'x'.repeat(5_000));
    const vector = Y.encodeStateVector(deletions);
    for (let at = 0; at < 2_400; at += 1) deletions.getText('content').delete(at, 1);
    expect(splitUpdate(Y.encodeStateAsUpdate(deletions, vector), 4_000, 16)).toBeNull();

    const long = new Y.Doc();
    long.getText('content').insert(0, 'x'.repeat(500_000));
    const update = Y.encodeStateAsUpdate(long);
    expect(splitUpdate(update, 100_000, 16)).not.toBeNull();
    expect(splitUpdate(update, 100_000, 4)).toBeNull();
  });
});

describe('answers that another attempt cannot change', () => {
  test.each([400, 403, 404, 413])('a %i is not repeated automatically', async (status) => {
    const server = new FakeServer();
    server.fault = status;
    const outbox = makeOutbox([1, 1]);
    const tab = new Tab(server, outbox);
    tab.text.insert(0, 'keep me');
    expect((await tab.save()).state).toBe('error');
    await outbox.retryAllowed();
    expect(server.sizes).toHaveLength(1);
    tab.close();
    await outbox.enqueue(tab.saves.capture(0));
    await outbox.retryAllowed();
    expect(server.sizes).toHaveLength(2);

    const next = new Tab(server, outbox);
    await next.load();
    expect(textOf(next.doc)).toBe('keep me');
    server.fault = 'none';
    await outbox.retryAll();
    expect([textOf(await server.read()), outbox.getPendingCount()]).toEqual(['keep me', 0]);
  });

  test.each([429, 500, 503])('a %i is repeated as before', async (status) => {
    const server = new FakeServer();
    server.fault = status;
    const outbox = makeOutbox([1, 1]);
    const tab = new Tab(server, outbox);
    await tab.save();
    expect(server.sizes).toHaveLength(4);
    await outbox.retryAllowed();
    expect(server.sizes).toHaveLength(7);
  });

  test('a waiting save is repeated although another one of the page was refused', async () => {
    const server = new FakeServer();
    const outbox = makeOutbox();
    const tab = new Tab(server, outbox);
    server.fault = 503;
    await outbox.enqueue(tab.saves.capture(0));
    server.fault = 400;
    await outbox.enqueue(tab.saves.capture(0));
    server.sizes = [];
    server.fault = 'none';
    await outbox.retryAllowed();
    expect([server.sizes.length, outbox.getFailed().length]).toEqual([1, 1]);
  });

  test('a change above the limit is reported and kept, until a smaller one is saved', async () => {
    const server = new FakeServer();
    const outbox = makeOutbox([1, 1]);
    const tab = new Tab(server, outbox, 2_000);
    const alert = () =>
      renderToStaticMarkup(createElement(PendingContentSaveAlert, { outbox, subject: 'alice' }));
    const image = tab.doc.getMap('image');
    tab.text.insert(0, 'text');
    image.set('src', 'x'.repeat(3_000));
    expect(await tab.save()).toEqual({ state: 'error', message: TOO_LARGE_MESSAGE });
    await outbox.retryAll();
    expect(server.sizes).toEqual([]);
    expect(alert()).toContain('too large to save');
    expect(alert()).not.toContain('Retry content saves');
    const next = new Tab(server, outbox, 2_000);
    await next.load();
    expect(next.doc.getMap('image').get('src')).toHaveLength(3_000);

    image.delete('src');
    expect(await tab.save()).toEqual({ state: 'saved' });
    expect([outbox.getPendingCount(), alert()]).toEqual([0, '']);
    expect(textOf(await server.read())).toBe('text');
  });
});

describe('failed saves of several users', () => {
  test('only the current user sees and retries their own saves', async () => {
    const outbox = makeOutbox();
    let offline = true;
    const requests: string[] = [];
    const inputOf = (subject: string) => ({
      ...TARGET,
      subject,
      encoded: subject,
      client: {
        replay: () => Promise.resolve({ updates: [], nextAfterSeq: '0' }),
        append: async (encoded: string) => {
          requests.push(encoded);
          if (offline) throw new Error(`offline ${subject}`);
          return { seq: '1', createdAt: 'now' };
        },
      },
    });
    const alert = (subject: string) =>
      renderToStaticMarkup(createElement(PendingContentSaveAlert, { outbox, subject }));
    await outbox.enqueue(inputOf('alice'));
    expect([alert('bob'), alert('alice').includes('offline alice')]).toEqual(['', true]);
    await outbox.enqueue(inputOf('bob'));
    expect(alert('bob')).toContain('A content save could not');
    expect(alert('bob')).not.toContain('alice');

    offline = false;
    requests.length = 0;
    await outbox.retryAll('bob');
    expect([requests, alert('bob'), outbox.getPendingCount()]).toEqual([['bob'], '', 1]);
    await outbox.retryAllowed('bob');
    expect(alert('alice')).toContain('A content save could not');
    await outbox.retryAllowed('alice');
    expect([requests, alert('alice')]).toEqual([['bob', 'alice'], '']);
  });
});

describe('replies that were cut by their size', () => {
  const author = new Y.Doc();
  const rows: string[] = [];
  author.on('update', (update: Uint8Array) => rows.push(encodeBase64(update)));
  for (const word of ['one ', 'two ', 'three'])
    author.getText('content').insert(author.getText('content').length, word);

  test.each([
    ['loadPageContent', loadPageContent],
    ['loadPageContentAtOnce', loadPageContentAtOnce],
  ])('%s continues after a short reply with hasMore', async (_name, load) => {
    const doc = createDoc();
    const fetchPage = vi.fn(async (after: string): Promise<ReplayPage> => {
      const index = Number(after);
      const seq = String(index + 1);
      const updates = [{ seq, update: rows[index] ?? '', createdAt: 'now' }];
      return { updates, nextAfterSeq: seq, hasMore: index + 1 < rows.length };
    });
    expect(await load(doc, fetchPage)).toBe('3');
    expect([textOf(doc), fetchPage.mock.calls.length]).toEqual(['one two three', 3]);
  });

  test('a full reply without hasMore needs no further request', async () => {
    const update = encodeStateUpdate(author);
    const fetchPage = vi.fn(async () => ({
      updates: [{ seq: '1', update, createdAt: 'now' }],
      nextAfterSeq: '1',
      hasMore: false,
    }));
    await loadPageContent(createDoc(), fetchPage, 1);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });
});
