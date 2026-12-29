import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  ContentSaveOutbox,
  appendWithConcurrentFlush,
  contentSaveKey,
  recoverFailedContentSave,
} from '../src/content-save-outbox.js';
import type { FailedContentSave, PendingContentSaveInput } from '../src/content-save-outbox.js';
import { ContentSaveTracker, decodeBase64, encodeStateUpdate } from '../src/page-content-sync.js';
import type { PageUpdatesClient } from '../src/page-content-sync.js';
import { CollabSession } from '../src/collab-client.js';
import type {
  WebSocketEventListener,
  WebSocketLike,
  WebSocketMessageListener,
} from '../src/collab-client.js';
import { PendingContentSaveAlert } from '../src/components/pending-content-save-alert.js';

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeClient(append: PageUpdatesClient['append']): PageUpdatesClient {
  return {
    replay: () => Promise.resolve({ updates: [], nextAfterSeq: '0' }),
    append,
  };
}

function makeInput(
  encoded: string,
  append: PageUpdatesClient['append'],
  overrides: Partial<Pick<PendingContentSaveInput, 'workspaceId' | 'pageId' | 'subject'>> = {},
): PendingContentSaveInput {
  return {
    workspaceId: overrides.workspaceId ?? 'ws-1',
    pageId: overrides.pageId ?? 'page-1',
    subject: overrides.subject ?? 'alice',
    encoded,
    client: makeClient(append),
  };
}

function tick(ms = 5): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('ContentSaveOutbox', () => {
  test('saves on first attempt and exposes no failures', async () => {
    const append = vi.fn(async (_encoded: string) => ({ seq: '1', createdAt: 'now' }));
    const outbox = new ContentSaveOutbox({ retryDelaysMs: [1, 2] });
    const result = await outbox.enqueue(makeInput('snap-1', append));
    expect(result).toEqual({ state: 'saved' });
    expect(append).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledWith('snap-1');
    expect(outbox.getFailed()).toEqual([]);
  });

  test('retries transient failures with the same snapshot and never reports failure once saved', async () => {
    const seen: string[] = [];
    let calls = 0;
    const append = async (encoded: string) => {
      seen.push(encoded);
      calls += 1;
      if (calls < 3) throw new Error('503 unavailable');
      return { seq: '3', createdAt: 'now' };
    };
    const reported: FailedContentSave[] = [];
    const outbox = new ContentSaveOutbox({
      retryDelaysMs: [1, 2, 10],
      onFailure: (failure) => reported.push(failure),
    });
    const result = await outbox.enqueue(makeInput('snap-retry', append));
    expect(result).toEqual({ state: 'saved' });
    expect(seen).toEqual(['snap-retry', 'snap-retry', 'snap-retry']);
    expect(reported).toEqual([]);
    expect(outbox.getFailed()).toEqual([]);
  });

  test('preserves failed snapshot after retries exhaust, surfaces failure, and retries manually', async () => {
    let shouldFail = true;
    const seen: string[] = [];
    const append = async (encoded: string) => {
      seen.push(encoded);
      if (shouldFail) throw new Error('network offline');
      return { seq: '9', createdAt: 'now' };
    };
    const reported: FailedContentSave[] = [];
    let notifications = 0;
    const outbox = new ContentSaveOutbox({
      retryDelaysMs: [1, 2],
      onFailure: (failure) => reported.push(failure),
    });
    const unsubscribe = outbox.subscribe(() => {
      notifications += 1;
    });
    try {
      const input = makeInput('snap-persist', append);
      const result = await outbox.enqueue(input);
      expect(result).toEqual({ state: 'error', message: 'network offline' });
      expect(seen).toEqual(['snap-persist', 'snap-persist', 'snap-persist']);
      expect(outbox.getFailed()).toHaveLength(1);
      expect(outbox.getFailed()[0]?.message).toBe('network offline');
      expect(outbox.getFailed()[0]?.pageId).toBe('page-1');
      expect(reported).toEqual(outbox.getFailed().slice(0, 1));
      expect(notifications).toBe(1);
      expect(outbox.getFailed()).toBe(outbox.getFailed());

      shouldFail = false;
      const failedEntry = outbox.getFailed()[0];
      if (failedEntry === undefined) throw new Error('Expected preserved failed save');
      const retryResult = await outbox.retry(failedEntry.key);
      expect(retryResult).toEqual({ state: 'saved' });
      expect(seen[seen.length - 1]).toBe('snap-persist');
      expect(outbox.getFailed()).toEqual([]);
      expect(notifications).toBe(2);

      await expect(outbox.retry(contentSaveKey(input))).resolves.toEqual({ state: 'saved' });
      expect(seen).toHaveLength(4);
    } finally {
      unsubscribe();
    }
  });

  test('retryAll retries each failed page with its own preserved snapshot', async () => {
    let shouldFail = true;
    const seenA: string[] = [];
    const seenB: string[] = [];
    const appendA = async (encoded: string) => {
      seenA.push(encoded);
      if (shouldFail) throw new Error('boom-a');
      return { seq: '1', createdAt: 'now' };
    };
    const appendB = async (encoded: string) => {
      seenB.push(encoded);
      if (shouldFail) throw new Error('boom-b');
      return { seq: '2', createdAt: 'now' };
    };
    const outbox = new ContentSaveOutbox({ retryDelaysMs: [1], onFailure: () => {} });
    const [resA, resB] = await Promise.all([
      outbox.enqueue(makeInput('snap-A', appendA, { pageId: 'page-a' })),
      outbox.enqueue(makeInput('snap-B', appendB, { pageId: 'page-b' })),
    ]);
    expect(resA.state).toBe('error');
    expect(resB.state).toBe('error');
    expect(
      outbox
        .getFailed()
        .map((f) => f.pageId)
        .sort(),
    ).toEqual(['page-a', 'page-b']);

    shouldFail = false;
    await outbox.retryAll();
    expect(outbox.getFailed()).toEqual([]);
    expect(seenA[seenA.length - 1]).toBe('snap-A');
    expect(seenB[seenB.length - 1]).toBe('snap-B');
  });

  test('retains two failed snapshots for the same key and removes only each exact snapshot that persists', async () => {
    const blocked = new Set(['snap-1', 'snap-2']);
    const seen: string[] = [];
    const append = async (encoded: string) => {
      seen.push(encoded);
      if (blocked.has(encoded)) throw new Error(`offline:${encoded}`);
      return { seq: '1', createdAt: 'now' };
    };
    const reported: FailedContentSave[] = [];
    const outbox = new ContentSaveOutbox({
      retryDelaysMs: [],
      onFailure: (failure) => reported.push(failure),
    });
    const key = contentSaveKey({ workspaceId: 'ws-1', pageId: 'page-1', subject: 'alice' });

    const first = await outbox.enqueue(makeInput('snap-1', append));
    expect(first).toEqual({ state: 'error', message: 'offline:snap-1' });
    expect(outbox.getFailed()).toHaveLength(1);

    const second = await outbox.enqueue(makeInput('snap-2', append));
    expect(second).toEqual({ state: 'error', message: 'offline:snap-2' });
    expect(outbox.getFailed()).toHaveLength(2);
    expect(outbox.getFailed().map((f) => f.message)).toEqual(['offline:snap-1', 'offline:snap-2']);
    expect(reported).toEqual(outbox.getFailed());

    seen.length = 0;
    await outbox.retryAll();
    expect(seen).toEqual(['snap-1', 'snap-2']);
    expect(outbox.getFailed()).toHaveLength(2);

    blocked.delete('snap-2');
    seen.length = 0;
    const partialRetry = await outbox.retry(key);
    expect(partialRetry).toEqual({ state: 'error', message: 'offline:snap-1' });
    expect(seen).toEqual(['snap-1', 'snap-2']);
    expect(outbox.getFailed()).toHaveLength(1);
    expect(outbox.getFailed()[0]?.message).toBe('offline:snap-1');

    const freshLater = await outbox.enqueue(makeInput('snap-3-later', append));
    expect(freshLater).toEqual({ state: 'saved' });
    expect(outbox.getFailed()).toHaveLength(1);
    expect(outbox.getFailed()[0]?.message).toBe('offline:snap-1');

    blocked.delete('snap-1');
    seen.length = 0;
    await expect(outbox.retry(key)).resolves.toEqual({ state: 'saved' });
    expect(seen).toEqual(['snap-1']);
    expect(outbox.getFailed()).toEqual([]);
    await expect(outbox.retry(key)).resolves.toEqual({ state: 'saved' });
  });

  test('retries each queued snapshot through its own original client after two failures', async () => {
    const seenFirstClient: string[] = [];
    const seenSecondClient: string[] = [];
    let firstClientOffline = true;
    const input1: PendingContentSaveInput = {
      workspaceId: 'ws-1',
      pageId: 'page-1',
      subject: 'alice',
      encoded: 'encoded-from-client-1',
      client: makeClient(async (encoded) => {
        seenFirstClient.push(encoded);
        if (firstClientOffline) throw new Error('client-1 offline');
        return { seq: '1', createdAt: 'now' };
      }),
    };
    const input2: PendingContentSaveInput = {
      workspaceId: 'ws-1',
      pageId: 'page-1',
      subject: 'alice',
      encoded: 'encoded-from-client-2',
      client: makeClient(async (encoded) => {
        seenSecondClient.push(encoded);
        throw new Error('client-2 still offline');
      }),
    };
    const outbox = new ContentSaveOutbox({ retryDelaysMs: [], onFailure: () => {} });
    await outbox.enqueue(input1);
    await outbox.enqueue(input2);
    expect(outbox.getFailed()).toHaveLength(2);

    firstClientOffline = false;
    await outbox.retryAll();
    expect(seenFirstClient).toEqual(['encoded-from-client-1', 'encoded-from-client-1']);
    expect(seenSecondClient).toEqual(['encoded-from-client-2', 'encoded-from-client-2']);
    expect(outbox.getFailed()).toHaveLength(1);
  });

  test('serializes saves per page key and isolates saves on different pages', async () => {
    const gate = deferred<{ seq: string; createdAt: string }>();
    const page1Seen: string[] = [];
    const page2Seen: string[] = [];
    let firstCall = true;
    const append1 = (encoded: string): Promise<{ seq: string; createdAt: string }> => {
      page1Seen.push(encoded);
      if (firstCall) {
        firstCall = false;
        return gate.promise;
      }
      return Promise.resolve({ seq: '2', createdAt: 'now' });
    };
    const append2 = async (encoded: string) => {
      page2Seen.push(encoded);
      return { seq: '3', createdAt: 'now' };
    };
    const outbox = new ContentSaveOutbox({ retryDelaysMs: [1] });
    const p1 = outbox.enqueue(makeInput('first-snap', append1, { pageId: 'p1' }));
    const p2 = outbox.enqueue(makeInput('second-snap', append1, { pageId: 'p1' }));
    const pOther = outbox.enqueue(makeInput('other-snap', append2, { pageId: 'p2' }));
    await tick(10);
    expect(page1Seen).toEqual(['first-snap']);
    expect(page2Seen).toEqual(['other-snap']);
    gate.resolve({ seq: '1', createdAt: 'now' });
    await Promise.all([p1, p2, pOther]);
    expect(page1Seen).toEqual(['first-snap', 'second-snap']);
  });
});

type SocketListener = (event: never) => void;

class SilentSocket implements WebSocketLike {
  binaryType = 'blob';
  readyState = 0;
  readonly sent: Uint8Array[] = [];
  private readonly listeners = new Map<string, Set<SocketListener>>();

  open(): void {
    this.readyState = 1;
    this.dispatch('open', new Event('open'));
  }

  send(data: Uint8Array): void {
    if (this.readyState !== 1) throw new Error('Socket is not open');
    this.sent.push(new Uint8Array(data));
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatch('close', new Event('close'));
  }

  addEventListener(type: 'open' | 'close' | 'error', listener: WebSocketEventListener): void;
  addEventListener(type: 'message', listener: WebSocketMessageListener): void;
  addEventListener(
    type: string,
    listener: WebSocketEventListener | WebSocketMessageListener,
  ): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener as SocketListener);
  }

  removeEventListener(type: 'open' | 'close' | 'error', listener: WebSocketEventListener): void;
  removeEventListener(type: 'message', listener: WebSocketMessageListener): void;
  removeEventListener(
    type: string,
    listener: WebSocketEventListener | WebSocketMessageListener,
  ): void {
    this.listeners.get(type)?.delete(listener as SocketListener);
  }

  private dispatch(type: string, event: Event): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event as never);
    }
  }
}

function startSilentSession(doc: Y.Doc): { session: CollabSession; socket: SilentSocket } {
  const socket = new SilentSocket();
  const session = new CollabSession({
    url: 'ws://example.test/collab',
    doc,
    createSocket: () => socket,
  });
  session.start();
  socket.open();
  return { session, socket };
}

describe('immediate content save with concurrent collab flush', () => {
  test('posts click-time snapshot immediately and tracks dirty edits during in-flight save on silent socket', async () => {
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'click-time');
    const { session, socket } = startSilentSession(doc);
    const httpGate = deferred<{ seq: string; createdAt: string }>();
    const payloads: string[] = [];
    const append = vi.fn((encoded: string) => {
      payloads.push(encoded);
      return httpGate.promise;
    });
    const client = makeClient(append);
    const states: string[] = [];
    const statuses: string[] = [];
    const tracker = new ContentSaveTracker({
      getEncoded: () => encodeStateUpdate(doc),
      append: (encoded) =>
        appendWithConcurrentFlush(
          encoded,
          (value) => client.append(value),
          () => session.flush(),
        ),
      onChange: (next, saving) => {
        states.push(next);
        statuses.push(next === 'dirty' && saving ? 'saving' : next);
      },
    });
    const onDocUpdate = (): void => tracker.markDirty();
    doc.on('update', onDocUpdate);
    const clickSnapshot = encodeStateUpdate(doc);
    const outbox = new ContentSaveOutbox({ retryDelaysMs: [1], onFailure: () => {} });
    try {
      const saveResult = recoverFailedContentSave({
        save: () => tracker.saveNow(),
        outbox,
        pending: makeInput(clickSnapshot, append),
      });
      expect(tracker.state).toBe('saving');
      expect(states).toEqual(['saving']);
      expect(statuses).toEqual(['saving']);
      expect(append).toHaveBeenCalledTimes(1);
      expect(payloads).toEqual([clickSnapshot]);

      doc.getText('content').insert(0, 'later-edit ');
      expect(tracker.state).toBe('dirty');
      expect(states).toEqual(['saving', 'dirty']);
      expect(statuses).toEqual(['saving', 'saving']);

      httpGate.resolve({ seq: '1', createdAt: 'now' });
      await tick(20);

      expect(socket.readyState).toBe(1);
      expect(tracker.state).toBe('dirty');
      expect(statuses[statuses.length - 1]).toBe('saving');
      expect(append).toHaveBeenCalledTimes(1);
      const persistedDoc = new Y.Doc();
      try {
        const persisted = payloads[0];
        if (persisted === undefined) throw new Error('Expected HTTP POST payload');
        Y.applyUpdate(persistedDoc, decodeBase64(persisted));
        expect(persistedDoc.getText('content').toString()).toBe('click-time');
      } finally {
        persistedDoc.destroy();
      }

      session.close();
      await expect(saveResult).resolves.toEqual({ state: 'saved' });
      expect(tracker.state).toBe('dirty');
      expect(statuses[statuses.length - 1]).toBe('dirty');
      expect(outbox.getFailed()).toEqual([]);
      expect(append).toHaveBeenCalledTimes(1);

      await expect(tracker.saveNow()).resolves.toBeUndefined();
      expect(tracker.state).toBe('saved');
      expect(append).toHaveBeenCalledTimes(2);
      const secondPersisted = new Y.Doc();
      try {
        const secondPayload = payloads[1];
        if (secondPayload === undefined) throw new Error('Expected second HTTP POST payload');
        Y.applyUpdate(secondPersisted, decodeBase64(secondPayload));
        expect(secondPersisted.getText('content').toString()).toBe('later-edit click-time');
      } finally {
        secondPersisted.destroy();
      }
    } finally {
      doc.off('update', onDocUpdate);
      session.close();
      doc.destroy();
    }
  });

  test('surfaces HTTP failure immediately without waiting for silent flush and recovers via outbox retry', async () => {
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'recover-me');
    const { session } = startSilentSession(doc);
    const snapshot = encodeStateUpdate(doc);
    let attempts = 0;
    const seen: string[] = [];
    const append = vi.fn(async (encoded: string) => {
      attempts += 1;
      seen.push(encoded);
      if (attempts === 1) throw new Error('503 api unavailable');
      return { seq: '2', createdAt: 'now' };
    });
    const client = makeClient(append);
    const onFailure = vi.fn();
    const outbox = new ContentSaveOutbox({ retryDelaysMs: [5], onFailure });
    try {
      const tracker = new ContentSaveTracker({
        getEncoded: () => encodeStateUpdate(doc),
        append: (encoded) =>
          appendWithConcurrentFlush(
            encoded,
            (value) => client.append(value),
            () => session.flush(),
          ),
      });
      const start = Date.now();
      const result = await recoverFailedContentSave({
        save: () => tracker.saveNow(),
        outbox,
        pending: makeInput(snapshot, append),
      });
      expect(Date.now() - start).toBeLessThan(1_000);
      expect(result).toEqual({ state: 'saved' });
      expect(seen).toEqual([snapshot, snapshot]);
      expect(tracker.state).toBe('error');
      expect(outbox.getFailed()).toEqual([]);
      expect(onFailure).not.toHaveBeenCalled();
    } finally {
      session.close();
      doc.destroy();
    }
  });

  test('preserves and surfaces failed snapshot when HTTP POST and outbox retries all fail on silent socket', async () => {
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'keep-me');
    const { session } = startSilentSession(doc);
    const snapshot = encodeStateUpdate(doc);
    const append = vi.fn(async (_encoded: string) => {
      throw new Error('network offline');
    });
    const client = makeClient(append);
    const reported: FailedContentSave[] = [];
    let notifications = 0;
    const outbox = new ContentSaveOutbox({
      retryDelaysMs: [1, 1],
      onFailure: (failure) => reported.push(failure),
    });
    const unsubscribe = outbox.subscribe(() => {
      notifications += 1;
    });
    try {
      const tracker = new ContentSaveTracker({
        getEncoded: () => encodeStateUpdate(doc),
        append: (encoded) =>
          appendWithConcurrentFlush(
            encoded,
            (value) => client.append(value),
            () => session.flush(),
          ),
      });
      const result = await recoverFailedContentSave({
        save: () => tracker.saveNow(),
        outbox,
        pending: makeInput(snapshot, append),
      });
      expect(result).toEqual({ state: 'error', message: 'network offline' });
      expect(tracker.state).toBe('error');
      expect(append).toHaveBeenCalledTimes(4);
      expect(outbox.getFailed()).toHaveLength(1);
      expect(outbox.getFailed()[0]?.message).toBe('network offline');
      expect(reported).toEqual(outbox.getFailed());
      expect(notifications).toBe(1);
    } finally {
      unsubscribe();
      session.close();
      doc.destroy();
    }
  });

  test('persists click-time snapshot after unmount and socket close without touching unmounted status', async () => {
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'before-nav');
    const { session } = startSilentSession(doc);
    const httpGate = deferred<{ seq: string; createdAt: string }>();
    const payloads: string[] = [];
    const append = vi.fn((encoded: string) => {
      payloads.push(encoded);
      return httpGate.promise;
    });
    const client = makeClient(append);
    let cancelled = false;
    const statuses: string[] = [];
    const tracker = new ContentSaveTracker({
      getEncoded: () => encodeStateUpdate(doc),
      append: (encoded) =>
        appendWithConcurrentFlush(
          encoded,
          (value) => client.append(value),
          () => session.flush(),
        ),
      onChange: (next) => {
        if (!cancelled) statuses.push(next);
      },
    });
    const clickSnapshot = encodeStateUpdate(doc);
    const outbox = new ContentSaveOutbox({ retryDelaysMs: [1], onFailure: () => {} });
    try {
      const saveResult = recoverFailedContentSave({
        save: () => tracker.saveNow(),
        outbox,
        pending: makeInput(clickSnapshot, append),
      });
      expect(statuses).toEqual(['saving']);
      cancelled = true;
      session.close();
      doc.destroy();
      httpGate.resolve({ seq: '7', createdAt: 'now' });
      await expect(saveResult).resolves.toEqual({ state: 'saved' });
      expect(payloads).toEqual([clickSnapshot]);
      expect(statuses).toEqual(['saving']);
      expect(outbox.getFailed()).toEqual([]);
    } finally {
      session.close();
      doc.destroy();
    }
  });

  test('after navigation retries a failed in-flight POST through original client without touching new client', async () => {
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'old-page-edit');
    const { session } = startSilentSession(doc);
    const snapshot = encodeStateUpdate(doc);
    const oldSeen: string[] = [];
    let oldAttempts = 0;
    const oldAppend = async (encoded: string) => {
      oldAttempts += 1;
      oldSeen.push(encoded);
      if (oldAttempts <= 2) throw new Error('old page 502');
      return { seq: '11', createdAt: 'now' };
    };
    const oldClient = makeClient(oldAppend);
    const newClientAppend = vi.fn(async (_encoded: string) => ({ seq: '12', createdAt: 'now' }));
    const newClient = makeClient(newClientAppend);
    let cancelled = false;
    const oldStatuses: string[] = [];
    const oldTracker = new ContentSaveTracker({
      getEncoded: () => encodeStateUpdate(doc),
      append: (encoded) =>
        appendWithConcurrentFlush(
          encoded,
          (value) => oldClient.append(value),
          () => session.flush(),
        ),
      onChange: (next) => {
        if (!cancelled) oldStatuses.push(next);
      },
    });
    const outbox = new ContentSaveOutbox({ retryDelaysMs: [5, 5], onFailure: () => {} });
    try {
      const saveResult = recoverFailedContentSave({
        save: () => oldTracker.saveNow(),
        outbox,
        pending: {
          workspaceId: 'ws-1',
          pageId: 'old-page',
          subject: 'alice',
          encoded: snapshot,
          client: oldClient,
        },
      });
      cancelled = true;
      session.close();
      doc.destroy();
      await expect(saveResult).resolves.toEqual({ state: 'saved' });
      expect(oldSeen).toEqual([snapshot, snapshot, snapshot]);
      expect(oldStatuses).toEqual(['saving']);
      expect(newClientAppend).not.toHaveBeenCalled();
      expect(newClient).not.toBe(oldClient);
      expect(outbox.getFailed()).toEqual([]);
    } finally {
      session.close();
      doc.destroy();
    }
  });
});

describe('PendingContentSaveAlert', () => {
  test('renders nothing when clean and renders a persistent alert when saves fail', async () => {
    let shouldFail = true;
    const append = async (_encoded: string) => {
      if (shouldFail) throw new Error('503 storage down');
      return { seq: '1', createdAt: 'now' };
    };
    const outbox = new ContentSaveOutbox({ retryDelaysMs: [1], onFailure: () => {} });
    const render = (): string =>
      renderToStaticMarkup(createElement(PendingContentSaveAlert, { outbox, subject: 'alice' }));

    expect(render()).toBe('');
    await outbox.enqueue(makeInput('alert-snapshot', append));
    const failedHtml = render();
    expect(failedHtml).toContain('role="alert"');
    expect(failedHtml).toContain('data-testid="pending-content-save-alert"');
    expect(failedHtml).toContain('503 storage down');
    expect(failedHtml).toContain('Retry content saves');

    shouldFail = false;
    await outbox.retryAll();
    expect(render()).toBe('');
  });
});
