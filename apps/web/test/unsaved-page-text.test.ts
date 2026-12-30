import { afterEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import type { WorkspacePageApi } from '../src/api.js';
import { REMOTE_ORIGIN } from '../src/collab-client.js';
import { ContentSaveOutbox, recoverFailedContentSave } from '../src/content-save-outbox.js';
import type { ContentSaveEvent, PendingContentSaveInput } from '../src/content-save-outbox.js';
import {
  APPEND_TIMEOUT_MS,
  ContentSaveTracker,
  applyLogToDoc,
  createPageUpdatesClient,
  encodeStateUpdate,
  isLocalEditOrigin,
  loadPageContentAtOnce,
} from '../src/page-content-sync.js';
import type { PageUpdatesClient } from '../src/page-content-sync.js';
import { createShellStore } from '../src/shell-store.js';
import { UnloadGuard } from '../src/unload-guard.js';

const SAVED = { seq: '1', createdAt: 'now' };
const PAGE = { workspaceId: 'ws-1', pageId: 'page-1', subject: 'alice' };
type AppendResult = typeof SAVED;

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeInput(append: PageUpdatesClient['append'], pageId = 'page-1') {
  const client: PageUpdatesClient = {
    replay: () => Promise.resolve({ updates: [], nextAfterSeq: '0' }),
    append,
  };
  return { workspaceId: 'ws-1', pageId, subject: 'alice', encoded: `snap-${pageId}`, client };
}

function makeOutbox(retryDelaysMs: readonly number[] = []): ContentSaveOutbox {
  return new ContentSaveOutbox({ retryDelaysMs, onFailure: () => {} });
}

function follow(outbox: ContentSaveOutbox, tracker: ContentSaveTracker, revision: number) {
  return outbox.subscribeEvents(({ type }: ContentSaveEvent) => {
    if (type === 'queued') tracker.markQueued(revision);
    if (type === 'saved') tracker.markQueueSaved(revision);
    if (type === 'failed') tracker.markQueueFailed(revision);
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('outbox count', () => {
  test('counts waiting, running and failed saves and returns to zero after a retry', async () => {
    const gate = deferred<AppendResult>();
    let offline = true;
    const append = vi
      .fn<PageUpdatesClient['append']>()
      .mockImplementationOnce(() => gate.promise)
      .mockImplementation(() =>
        offline ? Promise.reject(new Error('offline')) : Promise.resolve(SAVED),
      );
    const outbox = makeOutbox();
    const first = makeInput(append);
    const second = makeInput(append);
    const running = outbox.enqueue(first);
    const waiting = outbox.enqueue(second);
    expect(outbox.getPendingCount()).toBe(2);
    expect(outbox.getPending(first)).toEqual([first, second]);
    expect(outbox.getPending({ ...first, subject: 'bob' })).toEqual([]);

    gate.resolve(SAVED);
    await running;
    expect(outbox.getPendingCount()).toBe(1);
    await waiting;
    expect(outbox.getPendingCount()).toBe(1);
    expect(outbox.isFailed(second)).toBe(true);

    offline = false;
    await outbox.retryAll();
    expect(outbox.getPendingCount()).toBe(0);
    expect(outbox.getPending(first)).toEqual([]);
  });

  test('drops waiting and failed saves of a deleted page but not of other users or pages', async () => {
    const append = vi.fn(() => Promise.reject(new Error('404')));
    const keep = vi.fn(() => Promise.reject(new Error('offline')));
    const outbox = makeOutbox();
    await outbox.enqueue(makeInput(append));
    await outbox.enqueue(makeInput(keep, 'page-2'));
    await outbox.enqueue({ ...makeInput(keep), subject: 'bob' });
    outbox.discardPage(PAGE);
    expect(append).toHaveBeenCalledTimes(1);
    expect(outbox.getPendingCount()).toBe(2);
    expect(outbox.getFailed().map(({ pageId, subject }) => [pageId, subject])).toEqual([
      ['page-2', 'alice'],
      ['page-1', 'bob'],
    ]);
  });

  test('a deletion does not silently drop text that is queued later', async () => {
    let offline = true;
    const append = vi.fn(() =>
      offline ? Promise.reject(new Error('offline')) : Promise.resolve(SAVED),
    );
    const outbox = makeOutbox();
    outbox.discardPage(PAGE);
    for (const subject of ['alice', 'bob'])
      expect(await outbox.enqueue({ ...makeInput(append), subject })).toEqual({
        state: 'error',
        message: 'offline',
      });
    expect([outbox.getPendingCount(), outbox.getFailed().length]).toEqual([2, 2]);
    offline = false;
    await outbox.retryAll();
    expect([append.mock.calls.length, outbox.getPendingCount()]).toEqual([4, 0]);
  });

  test('tells only the editor of the same page and user about a deletion', () => {
    const outbox = makeOutbox();
    const told: string[] = [];
    const stop = outbox.subscribeDiscard(PAGE, () => told.push('alice'));
    outbox.subscribeDiscard({ ...PAGE, subject: 'bob' }, () => told.push('bob'));
    outbox.subscribeDiscard({ ...PAGE, pageId: 'page-2' }, () => told.push('page-2'));
    outbox.discardPage(PAGE);
    expect(told).toEqual(['alice']);
    stop();
    outbox.discardPage(PAGE);
    expect(told).toEqual(['alice']);
  });

  test('stops retrying a save whose page is deleted while it runs', async () => {
    const gate = deferred<AppendResult>();
    const append = vi.fn(() => gate.promise);
    const outbox = makeOutbox([1, 1]);
    const result = outbox.enqueue(makeInput(append));
    await Promise.resolve();
    outbox.discardPage(PAGE);
    gate.reject(new Error('404'));
    expect((await result).state).toBe('error');
    expect(append).toHaveBeenCalledTimes(1);
    expect(outbox.getPendingCount()).toBe(0);
    expect(outbox.getFailed()).toEqual([]);
  });

  test('a retry that is running when its page is deleted ends without a trace', async () => {
    for (const answer of ['saved', 'failed']) {
      const gate = deferred<AppendResult>();
      const append = vi
        .fn<PageUpdatesClient['append']>()
        .mockRejectedValueOnce(new Error('offline'))
        .mockReturnValue(gate.promise);
      const outbox = makeOutbox();
      await outbox.enqueue(makeInput(append));
      const events: string[] = [];
      outbox.subscribeEvents(({ type }) => events.push(type));
      const retried = outbox.retryAll();
      await Promise.resolve();
      outbox.discardPage(PAGE);
      if (answer === 'saved') gate.resolve(SAVED);
      else gate.reject(new Error('404'));
      await retried;
      expect(append).toHaveBeenCalledTimes(2);
      expect(events).toEqual(['discarded']);
      expect([outbox.getPendingCount(), outbox.getFailed().length]).toEqual([0, 0]);
    }
  });

  test('the shell reports a page as deleted only when it is deleted for good', async () => {
    const onPageDeleted = vi.fn();
    const deletePagePermanently = vi
      .fn()
      .mockRejectedValueOnce(new Error('409'))
      .mockResolvedValue(undefined);
    const workspace = { id: 'ws-1', name: 'One', slug: 'one' };
    const api = {
      listWorkspaces: () => Promise.resolve([workspace]),
      listPages: () => Promise.resolve([]),
      trashPage: () => Promise.resolve(),
      deletePagePermanently,
    } as unknown as WorkspacePageApi;
    const store = createShellStore({ createApi: () => api, onPageDeleted });
    await store.loadWorkspaces();
    // A page in the trash can come back, so its unsent text stays.
    await store.trashPage('page-1');
    expect(onPageDeleted).not.toHaveBeenCalled();
    await store.deletePagePermanently('page-1');
    expect(onPageDeleted).not.toHaveBeenCalled();
    await store.deletePagePermanently('page-1');
    expect(onPageDeleted.mock.calls).toEqual([[PAGE]]);
  });
});

describe('local edits', () => {
  test('counts own edits but not updates from the initial load or other people', () => {
    const remote = new Y.Doc();
    remote.getText('content').insert(0, 'remote');
    const update = encodeStateUpdate(remote);
    const doc = new Y.Doc();
    const tracker = new ContentSaveTracker({
      getEncoded: () => encodeStateUpdate(doc),
      append: () => Promise.resolve(SAVED),
    });
    let updates = 0;
    doc.on('update', (_update: Uint8Array, origin: unknown) => {
      updates += 1;
      if (isLocalEditOrigin(origin)) tracker.markDirty();
    });
    applyLogToDoc(doc, [{ seq: '1', update }]);
    remote.getText('content').insert(0, 'more ');
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote), REMOTE_ORIGIN);
    expect(updates).toBe(2);
    expect([tracker.state, tracker.hasUnsavedEdits]).toEqual(['ready', false]);

    doc.getText('content').insert(0, 'mine ');
    expect([tracker.state, tracker.hasUnsavedEdits]).toEqual(['dirty', true]);
    expect(tracker.hasUnqueuedEdits).toBe(true);
    doc.destroy();
    remote.destroy();
  });

  test('keeps edits typed during a save unsaved and clears them with the next save', async () => {
    const gate = deferred<AppendResult>();
    const append = vi.fn().mockReturnValueOnce(gate.promise).mockResolvedValue(SAVED);
    const tracker = new ContentSaveTracker({ getEncoded: () => 'e', append });
    tracker.markDirty();
    const save = tracker.saveNow();
    expect([tracker.isSaving, tracker.hasUnqueuedEdits]).toEqual([true, true]);
    tracker.markDirty();
    gate.resolve(SAVED);
    await save;
    expect([tracker.isSaving, tracker.hasUnsavedEdits]).toEqual([false, true]);
    await tracker.saveNow();
    expect(tracker.hasUnsavedEdits).toBe(false);
  });
});

describe('queued text and the persisted log', () => {
  function replaceText(doc: Y.Doc, text: string): string {
    const content = doc.getText('content');
    content.delete(0, content.length);
    content.insert(0, text);
    return encodeStateUpdate(doc);
  }

  test('older persisted text does not come back, whichever is applied first', () => {
    const editor = new Y.Doc();
    const persisted = { seq: '1', update: replaceText(editor, 'old server text') };
    const queued = { seq: '2', update: replaceText(editor, 'new queued text') };
    for (const order of [
      [persisted, queued],
      [queued, persisted],
    ]) {
      const doc = new Y.Doc();
      for (const entry of order) applyLogToDoc(doc, [entry]);
      expect(doc.getText('content').toString()).toBe('new queued text');
      doc.destroy();
    }
    editor.destroy();
  });

  test('only queued text shows until the whole log is read, then other edits join it', async () => {
    const editor = new Y.Doc();
    const first = replaceText(editor, 'old');
    const other = new Y.Doc();
    applyLogToDoc(other, [{ seq: '1', update: first }]);
    other.getText('other').insert(0, 'from bob');
    const second = encodeStateUpdate(other);
    const doc = new Y.Doc();
    applyLogToDoc(doc, [{ seq: '1', update: replaceText(editor, 'new') }]);
    const read = () => [doc.getText('content').toString(), doc.getText('other').toString()];
    const origins: unknown[] = [];
    doc.on('update', (_update: Uint8Array, origin: unknown) => origins.push(origin));

    const row = (seq: string, update: string) => ({ seq, update, createdAt: 'now' });
    const failing = loadPageContentAtOnce(
      doc,
      (after) =>
        after === '0'
          ? Promise.resolve({ updates: [row('1', second)], nextAfterSeq: '1' })
          : Promise.reject(new Error('offline')),
      1,
    );
    await expect(failing).rejects.toThrow('offline');
    expect([read(), origins.length]).toEqual([['new', ''], 0]);

    const updates = [row('1', first), row('2', second)];
    const seq = await loadPageContentAtOnce(doc, () =>
      Promise.resolve({ updates, nextAfterSeq: '2' }),
    );
    expect([seq, read()]).toEqual(['2', ['new', 'from bob']]);
    expect(origins.map(isLocalEditOrigin)).toEqual([false]);
    for (const used of [editor, other, doc]) used.destroy();
  });
});

describe('append timeout', () => {
  test('fails after the limit, aborts the request and lets the next save run', async () => {
    vi.useFakeTimers();
    const signals: Array<AbortSignal | null | undefined> = [];
    const fetchImpl: typeof fetch = (_input, init) => {
      signals.push(init?.signal);
      return signals.length === 1
        ? new Promise<Response>(() => {})
        : Promise.resolve(new Response(JSON.stringify(SAVED), { status: 201 }));
    };
    const options = { workspaceId: 'w', pageId: 'p', subject: 'alice', fetchImpl };
    const client = createPageUpdatesClient(options);
    const tracker = new ContentSaveTracker({ getEncoded: () => 'AQ==', append: client.append });
    tracker.markDirty();
    const failed = expect(tracker.saveNow()).rejects.toThrow('No answer within 15 seconds');
    await vi.advanceTimersByTimeAsync(APPEND_TIMEOUT_MS - 1);
    expect([tracker.state, signals[0]?.aborted]).toEqual(['saving', false]);
    await vi.advanceTimersByTimeAsync(1);
    await failed;
    expect([tracker.state, signals[0]?.aborted]).toEqual(['error', true]);
    await tracker.saveNow();
    expect(tracker.state).toBe('saved');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('status after an outbox retry', () => {
  async function failThenQueue(editDuringSave: boolean) {
    const gate = deferred<AppendResult>();
    let offline = true;
    const input: PendingContentSaveInput = makeInput(() =>
      offline ? Promise.reject(new Error('offline')) : Promise.resolve(SAVED),
    );
    const tracker = new ContentSaveTracker({ getEncoded: () => 'e', append: () => gate.promise });
    const outbox = makeOutbox();
    tracker.markDirty();
    follow(outbox, tracker, tracker.currentRevision);
    const result = recoverFailedContentSave({
      save: () => tracker.saveNow(),
      outbox,
      pending: input,
    });
    if (editDuringSave) tracker.markDirty();
    gate.reject(new Error('offline'));
    await result;
    offline = false;
    return { tracker, outbox };
  }

  test('changes from error to saved without queueing the same edits again', async () => {
    const { tracker, outbox } = await failThenQueue(false);
    expect([tracker.state, tracker.hasUnqueuedEdits]).toEqual(['error', false]);
    await outbox.retryAll();
    expect([tracker.state, tracker.hasUnsavedEdits]).toEqual(['saved', false]);
  });

  test('changes from error to dirty when newer edits exist', async () => {
    const { tracker, outbox } = await failThenQueue(true);
    expect([tracker.state, tracker.hasUnqueuedEdits]).toEqual(['error', true]);
    await outbox.retryAll();
    expect([tracker.state, tracker.hasUnsavedEdits]).toEqual(['dirty', true]);
  });

  test('a reopened page starts as unsaved, shows a failed retry and ends as saved', () => {
    const tracker = new ContentSaveTracker({
      getEncoded: () => 'e',
      append: () => Promise.resolve(SAVED),
    });
    const revision = tracker.restoreQueued(false);
    expect([tracker.state, tracker.hasUnqueuedEdits]).toEqual(['dirty', false]);
    tracker.markQueueFailed(revision);
    expect(tracker.state).toBe('error');
    tracker.markQueueSaved(revision);
    expect(tracker.state).toBe('saved');
  });

  test('a page reopened with two queued saves follows each of them', () => {
    const tracker = new ContentSaveTracker({
      getEncoded: () => 'e',
      append: () => Promise.resolve(SAVED),
    });
    const first = tracker.restoreQueued(true);
    const second = tracker.restoreQueued(true);
    expect([tracker.state, tracker.hasUnqueuedEdits]).toEqual(['error', false]);
    tracker.markQueueSaved(first);
    expect([tracker.state, tracker.hasUnsavedEdits]).toEqual(['dirty', true]);
    tracker.markQueueFailed(second);
    expect(tracker.state).toBe('error');
    tracker.markQueueSaved(second);
    expect([tracker.state, tracker.hasUnsavedEdits]).toEqual(['saved', false]);
  });

  test('a save that fails after the closed editor queued its text is not queued twice', async () => {
    const outbox = makeOutbox();
    const append = vi.fn(() => Promise.resolve(SAVED));
    const result = await recoverFailedContentSave({
      save: () => Promise.reject(new Error('offline')),
      outbox,
      pending: makeInput(append),
      isAlreadyQueued: () => true,
    });
    expect(result).toEqual({ state: 'error', message: 'offline' });
    expect(append).not.toHaveBeenCalled();
  });
});

describe('UnloadGuard', () => {
  test('follows unsaved edits and running saves of an editor until both are gone', async () => {
    const guard = new UnloadGuard(() => new EventTarget());
    const gate = deferred<AppendResult>();
    let open = true;
    const append = vi.fn().mockReturnValueOnce(gate.promise).mockResolvedValue(SAVED);
    const tracker: ContentSaveTracker = new ContentSaveTracker({
      getEncoded: () => 'e',
      append,
      onChange: () => guard.syncTracker(tracker, open),
    });
    guard.syncTracker(tracker, open);
    expect(guard.isActive).toBe(false);
    const revision = tracker.restoreQueued(true);
    expect([tracker.state, guard.isActive]).toEqual(['error', true]);
    tracker.markQueueSaved(revision);
    expect(guard.isActive).toBe(false);

    const save = tracker.saveNow();
    expect([tracker.isSaving, guard.isActive]).toEqual([true, true]);
    tracker.markDirty();
    open = false;
    guard.syncTracker(tracker, open);
    expect(guard.isActive).toBe(true);
    gate.resolve(SAVED);
    await save;
    expect([tracker.hasUnsavedEdits, guard.isActive]).toEqual([true, false]);
    open = true;
    guard.syncTracker(tracker, open);
    expect(guard.isActive).toBe(true);
    await tracker.saveNow();
    expect(guard.isActive).toBe(false);
  });

  test('blocks unload exactly while something holds it, including the outbox', async () => {
    const target = new EventTarget();
    const add = vi.spyOn(target, 'addEventListener');
    const remove = vi.spyOn(target, 'removeEventListener');
    const guard = new UnloadGuard(() => target);
    const blocked = (): boolean =>
      !target.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    const editor = {};
    const gate = deferred<AppendResult>();
    const outbox = makeOutbox();
    const stop = guard.watchOutbox(outbox);
    expect(blocked()).toBe(false);

    guard.setHeld(editor, true);
    guard.setHeld(editor, true);
    expect(blocked()).toBe(true);
    const saved = outbox.enqueue(makeInput(() => gate.promise));
    guard.setHeld(editor, false);
    expect(blocked()).toBe(true);
    gate.resolve(SAVED);
    await saved;
    expect(blocked()).toBe(false);
    expect([add.mock.calls.length, remove.mock.calls.length]).toEqual([1, 1]);
    stop();
  });
});
