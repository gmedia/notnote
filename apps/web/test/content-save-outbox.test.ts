import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import {
  ContentSaveOutbox,
  contentSaveKey,
  persistContentSave,
} from '../src/content-save-outbox.js';
import type { FailedContentSave, PendingContentSaveInput } from '../src/content-save-outbox.js';
import type { PageUpdatesClient } from '../src/page-content-sync.js';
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

describe('persistContentSave', () => {
  test('uses tracker save when still mounted and surfaces rejection via onMountedError', async () => {
    const outbox = new ContentSaveOutbox({ retryDelaysMs: [1] });
    const enqueueSpy = vi.spyOn(outbox, 'enqueue');
    const append = async (_encoded: string) => ({ seq: '1', createdAt: 'now' });
    const pending = makeInput('snap-m', append);

    let mountedErrorCount = 0;
    const onMountedError = (): void => {
      mountedErrorCount += 1;
    };
    await persistContentSave({
      isMounted: () => true,
      saveMounted: () => Promise.resolve(),
      onMountedError,
      outbox,
      pending,
    });
    expect(mountedErrorCount).toBe(0);

    await persistContentSave({
      isMounted: () => true,
      saveMounted: () => Promise.reject(new Error('500 server error')),
      onMountedError,
      outbox,
      pending,
    });
    expect(mountedErrorCount).toBe(1);
    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(outbox.getFailed()).toEqual([]);
  });

  test('after navigation persists snapshot via outbox and never silently drops failed POSTs', async () => {
    let shouldFail = true;
    const seen: string[] = [];
    const append = async (encoded: string) => {
      seen.push(encoded);
      if (shouldFail) throw new Error('502 bad gateway');
      return { seq: '5', createdAt: 'now' };
    };
    const reported: FailedContentSave[] = [];
    const outbox = new ContentSaveOutbox({
      retryDelaysMs: [1, 2],
      onFailure: (failure) => reported.push(failure),
    });
    const saveMounted = vi.fn(() => Promise.resolve());
    const pending = makeInput('snapshot-before-navigation', append);

    await persistContentSave({
      isMounted: () => false,
      saveMounted,
      onMountedError: () => {},
      outbox,
      pending,
    });
    expect(seen).toEqual([
      'snapshot-before-navigation',
      'snapshot-before-navigation',
      'snapshot-before-navigation',
    ]);
    expect(reported).toHaveLength(1);
    expect(reported[0]?.message).toBe('502 bad gateway');
    expect(outbox.getFailed()).toHaveLength(1);
    expect(saveMounted).not.toHaveBeenCalled();

    shouldFail = false;
    await outbox.retryAll();
    expect(seen[seen.length - 1]).toBe('snapshot-before-navigation');
    expect(outbox.getFailed()).toEqual([]);
    expect(saveMounted).not.toHaveBeenCalled();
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
      renderToStaticMarkup(createElement(PendingContentSaveAlert, { outbox }));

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
