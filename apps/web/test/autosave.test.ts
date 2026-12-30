import { describe, expect, it } from 'vitest';
import { AUTOSAVE_IDLE_MS, AUTOSAVE_MAX_WAIT_MS, Autosave } from '../src/autosave.js';
import { ContentSaveOutbox } from '../src/content-save-outbox.js';
import type { PendingContentSaveInput } from '../src/content-save-outbox.js';
import { contentStatusLabel, OFFLINE_LABEL } from '../src/components/page-content-status.js';
import { ContentSaveTracker } from '../src/page-content-sync.js';
import { searchWithRows } from '../src/search-rows.js';
import { treePages } from '../src/tree-model.js';
import { CollabWorld, FakeClock } from './fake-collab.js';

const target = { workspaceId: 'w', pageId: 'p', subject: 'alice' };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** An autosave with a real tracker, whose HTTP saves end when the test says so. */
function world() {
  const clock = new FakeClock();
  const outbox = new ContentSaveOutbox({ retryDelaysMs: [], onFailure: () => undefined });
  const sends: Array<{ finish: () => void }> = [];
  const state = { canSave: true, live: null as boolean | null, stuck: 0 };
  const tracker = new ContentSaveTracker<string>({
    getEncoded: () => 'text',
    append: () => new Promise<void>((finish) => sends.push({ finish })),
  });
  const autosave = new Autosave({
    target,
    tracker,
    outbox,
    canSave: () => state.canSave,
    confirmLive: () => (state.live === null ? null : Promise.resolve(state.live)),
    save: () => tracker.saveNow(),
    onStuck: () => {
      state.stuck += 1;
    },
    schedule: clock.schedule,
  });
  const edit = () => {
    tracker.markDirty();
    autosave.edited();
  };
  const finish = async () => {
    sends.at(-1)?.finish();
    await settle();
  };
  return { clock, outbox, sends, state, tracker, autosave, edit, finish };
}

function input(append: () => Promise<{ seq: string; createdAt: string }>): PendingContentSaveInput {
  const client = { append, replay: () => Promise.resolve({ updates: [], nextAfterSeq: '0' }) };
  return { ...target, client, encoded: 'older' };
}

describe('Autosave', () => {
  it('saves once, a short time after the last edit', () => {
    const { clock, sends, edit } = world();
    edit();
    clock.advance(AUTOSAVE_IDLE_MS - 1);
    edit();
    clock.advance(AUTOSAVE_IDLE_MS - 1);
    expect(sends).toHaveLength(0);
    clock.advance(1);
    expect(sends).toHaveLength(1);
    clock.advance(AUTOSAVE_MAX_WAIT_MS);
    expect(sends).toHaveLength(1);
  });

  it('saves during typing without a pause', () => {
    const { clock, sends, edit } = world();
    for (let time = 0; time < AUTOSAVE_MAX_WAIT_MS; time += 500) {
      edit();
      clock.advance(500);
    }
    expect(sends).toHaveLength(1);
  });

  it('never runs two saves at once, and saves what was typed meanwhile afterwards', async () => {
    const { clock, sends, edit, autosave, finish, tracker } = world();
    edit();
    clock.advance(AUTOSAVE_IDLE_MS);
    edit();
    clock.advance(AUTOSAVE_MAX_WAIT_MS);
    autosave.saveNow();
    expect(sends).toHaveLength(1);
    await finish();
    expect(sends).toHaveLength(2);
    await finish();
    expect(tracker.state).toBe('saved');
  });

  it('sends nothing over HTTP when live sync confirms the edits', async () => {
    const { clock, sends, state, edit, tracker } = world();
    state.live = true;
    edit();
    clock.advance(AUTOSAVE_IDLE_MS);
    await settle();
    expect(sends).toHaveLength(0);
    expect(tracker.state).toBe('saved');
  });

  it('turns to HTTP when live sync does not confirm', async () => {
    const { clock, sends, state, edit } = world();
    state.live = false;
    edit();
    clock.advance(AUTOSAVE_IDLE_MS);
    await settle();
    expect(sends).toHaveLength(1);
  });

  it('waits while the page must not be sent', () => {
    const { clock, sends, state, edit, autosave } = world();
    state.canSave = false;
    edit();
    clock.advance(AUTOSAVE_MAX_WAIT_MS);
    autosave.saveNow();
    expect(sends).toHaveLength(0);
    state.canSave = true;
    autosave.resume();
    expect(sends).toHaveLength(1);
  });

  it('leaves a permanently refused save to the user, and says so', async () => {
    const { clock, outbox, sends, state, edit, autosave } = world();
    let attempts = 0;
    const refused = input(() => {
      attempts += 1;
      return Promise.reject(new Error('never'));
    });
    outbox.hold(refused, new Error('refused'));
    edit();
    clock.advance(AUTOSAVE_IDLE_MS);
    await settle();
    expect([attempts, sends.length]).toEqual([0, 0]);
    expect([state.stuck, autosave.isStuck]).toEqual([1, true]);
    autosave.saveNow();
    expect(sends).toHaveLength(1);
  });

  it('retries a transient failure with the next edit before it sends more', async () => {
    const { clock, outbox, sends, edit } = world();
    let isDown = true;
    await outbox.enqueue(
      input(() =>
        isDown ? Promise.reject(new Error('down')) : Promise.resolve({ seq: '1', createdAt: '' }),
      ),
    );
    edit();
    clock.advance(AUTOSAVE_IDLE_MS);
    await settle();
    expect([outbox.getFailed().length, sends.length]).toEqual([1, 0]);
    isDown = false;
    edit();
    clock.advance(AUTOSAVE_IDLE_MS);
    await settle();
    expect([outbox.getFailed().length, sends.length]).toEqual([0, 1]);
  });

  it('sends the newer edits once the failed save was retried elsewhere', async () => {
    const { clock, outbox, sends, edit, autosave } = world();
    let isDown = true;
    const older = input(() =>
      isDown ? Promise.reject(new Error('down')) : Promise.resolve({ seq: '1', createdAt: '' }),
    );
    await outbox.enqueue(older);
    edit();
    clock.advance(AUTOSAVE_IDLE_MS);
    await settle();
    expect(autosave.isStuck).toBe(true);
    isDown = false;
    await outbox.retryAll();
    autosave.resume();
    await settle();
    expect([autosave.isStuck, sends.length]).toEqual([false, 1]);
  });

  it('does nothing after it was stopped', () => {
    const { clock, sends, edit, autosave } = world();
    edit();
    autosave.stop();
    clock.advance(AUTOSAVE_MAX_WAIT_MS);
    autosave.saveNow();
    expect(sends).toHaveLength(0);
  });
});

describe('CollabSession.confirmEdits', () => {
  it('is true once the server has answered for every edit, and false without an answer', async () => {
    const collab = new CollabWorld();
    collab.session.start();
    collab.acceptSession();
    expect(collab.session.isLive).toBe(true);
    collab.type('a');
    const confirmed = collab.session.confirmEdits();
    collab.clock.advance(200);
    await settle();
    collab.clock.advance(200);
    expect(await confirmed).toBe(true);

    collab.muteServer();
    collab.type('b');
    const unconfirmed = collab.session.confirmEdits();
    collab.clock.advance(3_100);
    await settle();
    collab.clock.advance(3_100);
    expect(await unconfirmed).toBe(false);
    collab.destroy();
  });
});

describe('what the user sees', () => {
  const shown = { status: 'dirty', readOnly: null, isOnline: true, isLoaded: true } as const;

  it('says in one short text what happened to the edits', () => {
    expect(contentStatusLabel(shown)).toBe('Saving...');
    expect(contentStatusLabel({ ...shown, status: 'saved' })).toBe('Saved');
    expect(contentStatusLabel({ ...shown, isOnline: false })).toBe(OFFLINE_LABEL);
    expect(contentStatusLabel({ ...shown, status: 'error' })).toBe("Couldn't save");
    expect(contentStatusLabel({ ...shown, status: 'error', isLoaded: false })).toBe(
      "Couldn't load",
    );
    expect(contentStatusLabel({ ...shown, readOnly: { hasUnsentEdits: true } })).toBe('Not saved');
  });

  it('keeps database rows out of the page tree', () => {
    const page = { id: 'a', title: 'A', parentId: null, kind: 'page' } as const;
    const row = { id: 'r', title: 'R', parentId: null, kind: 'database_row' } as const;
    expect(treePages([page, row])).toEqual([page]);
  });

  it('still finds rows by search, once, and finds pages without the page list', async () => {
    const page = { id: 'a', title: 'Plan', parentId: null, kind: 'page' } as const;
    const row = { id: 'r', title: 'Plan row', parentId: null, kind: 'database_row' } as const;
    const found = () => Promise.resolve([page]);
    const list = () => Promise.resolve([page, row]);
    expect(await searchWithRows(found, list, ' PLAN ')).toEqual([page, row]);
    expect(await searchWithRows(found, () => Promise.reject(new Error('down')), 'plan')).toEqual([
      page,
    ]);
  });
});
