import { describe, expect, it } from 'vitest';
import { MENTION_SEARCH_DELAY_MS, MentionSearchController } from '../src/page-mention-search.js';
import type { MentionSearchSchedule, MentionSearchState } from '../src/page-mention-search.js';
import {
  MentionRecents,
  MentionState,
  NO_ACCESS_TEXT,
  createPageLabel,
  filterMentionPages,
  mentionDisplay,
  mentionScopeKey,
  mergeMentionPages,
  parseMentionTrigger,
} from '../src/page-mentions.js';
import type { MentionPageAvailability } from '../src/page-mentions.js';
import type { PageDto } from '../src/types.js';

const pg = (id: string, title: string, kind: PageDto['kind'] = 'page'): PageDto => ({
  id,
  title,
  parentId: null,
  kind,
});

const scope = { workspaceId: 'w', subject: 'alice', pageId: 'p' };

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function manualSchedule(): {
  readonly schedule: MentionSearchSchedule;
  readonly waiting: Array<{ readonly run: () => void; readonly delay: number }>;
  runNext(): boolean;
} {
  const waiting: Array<{ readonly run: () => void; readonly delay: number }> = [];
  const schedule: MentionSearchSchedule = (run, delay) => {
    const entry = { run, delay };
    waiting.push(entry);
    return () => {
      const index = waiting.indexOf(entry);
      if (index >= 0) waiting.splice(index, 1);
    };
  };
  return {
    schedule,
    waiting,
    runNext: () => {
      const entry = waiting.shift();
      if (entry === undefined) return false;
      entry.run();
      return true;
    },
  };
}

describe('mention triggers', () => {
  it('opens after @ at the start or after a boundary, and after [[ anywhere', () => {
    expect(parseMentionTrigger('@')).toEqual({
      active: true,
      kind: 'at',
      query: '',
      triggerLength: 1,
    });
    expect(parseMentionTrigger('see @Tar')).toEqual({
      active: true,
      kind: 'at',
      query: 'Tar',
      triggerLength: 4,
    });
    expect(parseMentionTrigger('(@Project plan')).toEqual({
      active: true,
      kind: 'at',
      query: 'Project plan',
      triggerLength: 13,
    });
    expect(parseMentionTrigger('note[[')).toEqual({
      active: true,
      kind: 'brackets',
      query: '',
      triggerLength: 2,
    });
    expect(parseMentionTrigger('see [[Project plan')).toEqual({
      active: true,
      kind: 'brackets',
      query: 'Project plan',
      triggerLength: 14,
    });
  });

  it('ignores an @ inside an address and a closed or broken trigger', () => {
    expect(parseMentionTrigger('mail@example.com').active).toBe(false);
    expect(parseMentionTrigger('a@b').active).toBe(false);
    expect(parseMentionTrigger('@ no').active).toBe(false);
    expect(parseMentionTrigger('[[Page]]').active).toBe(false);
    expect(parseMentionTrigger('[[a\ufffcb').active).toBe(false);
    expect(parseMentionTrigger('@a\ufffcb').active).toBe(false);
    expect(parseMentionTrigger(`@${'a'.repeat(101)}`).active).toBe(false);
  });

  it('opens @ after a hard-break boundary but not with an atom inside the query', () => {
    expect(parseMentionTrigger('first\ufffc@')).toEqual({
      active: true,
      kind: 'at',
      query: '',
      triggerLength: 1,
    });
    expect(parseMentionTrigger('first\ufffc@Tar')).toEqual({
      active: true,
      kind: 'at',
      query: 'Tar',
      triggerLength: 4,
    });
    expect(parseMentionTrigger('@Tar\ufffcmore').active).toBe(false);
  });

  it('uses the later trigger when both appear in the same text', () => {
    expect(parseMentionTrigger('@One [[Two')).toMatchObject({
      active: true,
      kind: 'brackets',
      query: 'Two',
      triggerLength: 5,
    });
    expect(parseMentionTrigger('[[One @Two')).toMatchObject({
      active: true,
      kind: 'at',
      query: 'Two',
      triggerLength: 4,
    });
  });
});

describe('the title a mention shows', () => {
  const pages = [pg('p1', 'Current title'), pg('p2', '')];

  it('shows the current title when the page is in the loaded tree', () => {
    expect(mentionDisplay({ id: 'p1', kind: 'page', label: 'Old title' }, pages, 'ready')).toEqual({
      kind: 'page',
      pageId: 'p1',
      text: 'Current title',
      openable: true,
    });
    expect(mentionDisplay({ id: 'p2', kind: 'page', label: 'Old title' }, pages, 'ready')).toEqual({
      kind: 'page',
      pageId: 'p2',
      text: 'Untitled',
      openable: true,
    });
  });

  it('shows only neutral text for a page that is gone or not visible', () => {
    const shown = mentionDisplay(
      { id: 'secret', kind: 'page', label: 'Secret title' },
      pages,
      'ready',
      { knownUnavailable: true },
    );
    expect(shown).toEqual({ kind: 'unavailable', text: NO_ACCESS_TEXT, openable: false });
    expect(shown.text).toBe('No access or deleted page');
    expect(JSON.stringify(shown)).not.toContain('Secret title');
  });

  it('keeps the stored label and opening while availability is unknown', () => {
    expect(
      mentionDisplay({ id: 'secret', kind: 'page', label: 'Stored title' }, pages, 'ready'),
    ).toEqual({ kind: 'label', text: 'Stored title', openable: true });
  });

  it('shows the stored label before the tree is known, and for other mention kinds', () => {
    expect(
      mentionDisplay({ id: 'p1', kind: 'page', label: 'Stored title' }, [], 'loading'),
    ).toEqual({ kind: 'label', text: 'Stored title', openable: true });
    expect(mentionDisplay({ id: 'u1', kind: 'user', label: '@Bob' }, pages, 'ready')).toEqual({
      kind: 'label',
      text: '@Bob',
      openable: false,
    });
    expect(mentionDisplay({}, pages, 'ready')).toEqual({
      kind: 'label',
      text: 'Mention (not supported yet)',
      openable: false,
    });
  });

  it('shows a confirmed accessible page by its label in a stale tree', () => {
    expect(
      mentionDisplay({ id: 'new', kind: 'page', label: 'Stored title' }, [], 'ready', {
        confirmedAccessible: true,
      }),
    ).toEqual({ kind: 'label', text: 'Stored title', openable: true });
    expect(
      mentionDisplay({ id: 'gone', kind: 'page', label: 'Stored title' }, [], 'loading', {
        knownUnavailable: true,
      }),
    ).toEqual({ kind: 'unavailable', text: NO_ACCESS_TEXT, openable: false });
  });
});

describe('the availability a mention remembers', () => {
  const surface = (overrides: Partial<MentionState['surface']> = {}) => ({
    workspaceId: 'w',
    subject: 'alice',
    pageId: 'host',
    pages: [] as readonly PageDto[],
    pagesStatus: 'ready' as const,
    recentPageIds: [] as readonly string[],
    openPage: () => undefined,
    createChildPage: () => Promise.resolve(null),
    ...overrides,
  });

  it('keeps a page confirmed by search visible while the tree is stale, and verifies it after a tree change', async () => {
    const checks: string[] = [];
    const mentions = new MentionState(
      surface({
        pages: [pg('other', 'Other')],
        verifyPageAccess: async (pageId) => {
          checks.push(pageId);
          return 'unavailable';
        },
      }),
    );
    const attrs = { id: 'new', kind: 'page', label: 'Stored title' };
    const token = mentions.captureAccessToken();
    expect(mentions.rememberAccessiblePage(pg('new', 'New title'), token)).toBe(true);
    expect(mentions.display(attrs)).toEqual({
      kind: 'label',
      text: 'Stored title',
      openable: true,
    });
    expect(checks).toEqual([]);
    mentions.update({ ...mentions.surface, pages: [pg('other', 'Other'), pg('new', 'New title')] });
    expect(mentions.display(attrs)).toEqual({
      kind: 'page',
      pageId: 'new',
      text: 'New title',
      openable: true,
    });
    mentions.update({ ...mentions.surface, pages: [pg('other', 'Other')] });
    expect(mentions.display(attrs)).toEqual({
      kind: 'label',
      text: 'Stored title',
      openable: true,
    });
    await settle();
    expect(checks).toEqual(['new']);
    expect(mentions.display(attrs)).toEqual({
      kind: 'unavailable',
      text: NO_ACCESS_TEXT,
      openable: false,
    });
  });

  it('verifies unknown pages before neutralizing them and preserves the label while unknown', async () => {
    const pending = deferred<MentionPageAvailability>();
    const checks: string[] = [];
    const mentions = new MentionState(
      surface({
        pages: [pg('other', 'Other')],
        verifyPageAccess: (pageId) => {
          checks.push(pageId);
          return pending.promise;
        },
      }),
    );
    const attrs = { id: 'hidden', kind: 'page', label: 'Stored title' };
    expect(mentions.display(attrs)).toEqual({
      kind: 'label',
      text: 'Stored title',
      openable: true,
    });
    expect(mentions.display(attrs)).toEqual({
      kind: 'label',
      text: 'Stored title',
      openable: true,
    });
    await Promise.resolve();
    expect(checks).toEqual(['hidden']);
    pending.resolve('unavailable');
    await settle();
    expect(mentions.display(attrs)).toEqual({
      kind: 'unavailable',
      text: NO_ACCESS_TEXT,
      openable: false,
    });
  });

  it('keeps a page verified accessible by label and openable in a stale tree', async () => {
    const mentions = new MentionState(
      surface({
        pages: [pg('other', 'Other')],
        verifyPageAccess: async () => 'accessible',
      }),
    );
    const attrs = { id: 'fresh', kind: 'page', label: 'Stored title' };
    expect(mentions.display(attrs).kind).toBe('label');
    await settle();
    expect(mentions.display(attrs)).toEqual({
      kind: 'label',
      text: 'Stored title',
      openable: true,
    });
    expect(mentions.isAccessiblePage('fresh')).toBe(true);
  });

  it('keeps the label and link while the tree is loading or failed', () => {
    const mentions = new MentionState(surface({ pagesStatus: 'loading' }));
    const attrs = { id: 'gone', kind: 'page', label: 'Stored title' };
    expect(mentions.display(attrs)).toEqual({
      kind: 'label',
      text: 'Stored title',
      openable: true,
    });
    mentions.update({ ...mentions.surface, pagesStatus: 'error' });
    expect(mentions.display(attrs)).toEqual({
      kind: 'label',
      text: 'Stored title',
      openable: true,
    });
  });

  it('keeps known unavailability while the tree is loading or failed', async () => {
    const mentions = new MentionState(surface({ verifyPageAccess: async () => 'unavailable' }));
    const attrs = { id: 'gone', kind: 'page', label: 'Stored title' };
    expect(mentions.display(attrs).kind).toBe('label');
    await settle();
    expect(mentions.display(attrs)).toEqual({
      kind: 'unavailable',
      text: NO_ACCESS_TEXT,
      openable: false,
    });
    mentions.update({ ...mentions.surface, pagesStatus: 'loading' });
    expect(mentions.display(attrs)).toEqual({
      kind: 'unavailable',
      text: NO_ACCESS_TEXT,
      openable: false,
    });
    mentions.update({ ...mentions.surface, pagesStatus: 'error' });
    expect(mentions.display(attrs)).toEqual({
      kind: 'unavailable',
      text: NO_ACCESS_TEXT,
      openable: false,
    });
  });

  it('clears remembered availability when the scope changes', async () => {
    const mentions = new MentionState(surface({ verifyPageAccess: async () => 'unavailable' }));
    const attrs = { id: 'gone', kind: 'page', label: 'Stored title' };
    mentions.display(attrs);
    await settle();
    expect(mentions.display(attrs).kind).toBe('unavailable');
    mentions.update({ ...mentions.surface, pagesStatus: 'loading' });
    expect(mentions.display(attrs).kind).toBe('unavailable');
    mentions.update({ ...mentions.surface, databaseId: 'other-db', pagesStatus: 'loading' });
    expect(mentions.display(attrs)).toEqual({
      kind: 'label',
      text: 'Stored title',
      openable: true,
    });
    mentions.update({ ...mentions.surface, workspaceId: 'other', pagesStatus: 'loading' });
    expect(mentions.display(attrs)).toEqual({
      kind: 'label',
      text: 'Stored title',
      openable: true,
    });
  });

  it('drops an older confirmation after a tree change or a newer explicit denial', async () => {
    const pending = deferred<MentionPageAvailability>();
    const mentions = new MentionState(
      surface({
        pages: [pg('other', 'Other')],
        verifyPageAccess: () => pending.promise,
      }),
    );
    const attrs = { id: 'new', kind: 'page', label: 'Stored title' };
    const beforeTree = mentions.captureAccessToken();
    mentions.update({
      ...mentions.surface,
      pages: [pg('other', 'Other'), pg('another', 'Another')],
    });
    expect(mentions.rememberAccessiblePage(pg('new', 'New title'), beforeTree)).toBe(false);
    expect(mentions.isAccessiblePage('new')).toBe(false);

    const beforeDenial = mentions.captureAccessToken();
    mentions.display(attrs);
    pending.resolve('unavailable');
    await settle();
    expect(mentions.display(attrs)).toEqual({
      kind: 'unavailable',
      text: NO_ACCESS_TEXT,
      openable: false,
    });
    expect(mentions.rememberAccessiblePage(pg('new', 'New title'), beforeDenial)).toBe(false);
    expect(mentions.display(attrs)).toEqual({
      kind: 'unavailable',
      text: NO_ACCESS_TEXT,
      openable: false,
    });

    const afterDenial = mentions.captureAccessToken();
    expect(mentions.rememberAccessiblePage(pg('new', 'New title'), afterDenial)).toBe(true);
    expect(mentions.display(attrs)).toEqual({
      kind: 'label',
      text: 'Stored title',
      openable: true,
    });
  });

  it('drops a delayed creation confirmation after the tree changed', async () => {
    const created = deferred<PageDto | null>();
    const mentions = new MentionState(
      surface({
        pages: [pg('other', 'Other')],
        createChildPage: () => created.promise,
        verifyPageAccess: async () => 'unavailable',
      }),
    );
    const pending = mentions.createChildPage('Child');
    mentions.update({ ...mentions.surface, pages: [pg('other', 'Other'), pg('more', 'More')] });
    created.resolve(pg('child', 'Child'));
    await pending;
    expect(mentions.isAccessiblePage('child')).toBe(false);
    const attrs = { id: 'child', kind: 'page', label: 'Child' };
    expect(mentions.display(attrs).kind).toBe('label');
    await settle();
    expect(mentions.display(attrs)).toEqual({
      kind: 'unavailable',
      text: NO_ACCESS_TEXT,
      openable: false,
    });
  });
});

describe('the pages offered by the list', () => {
  const pages = [
    pg('a', 'Alpha'),
    pg('b', 'Beta plan'),
    pg('row', 'Row', 'database_row'),
    pg('c', ''),
  ];

  it('puts recent pages first when nothing is typed and leaves database rows out', () => {
    const listed = filterMentionPages(pages, '', ['b', 'missing', 'a', 'b']);
    expect(listed.map(({ id }) => id)).toEqual(['b', 'a', 'c']);
  });

  it('matches titles without regard to case, also Untitled', () => {
    expect(filterMentionPages(pages, 'PLAN').map(({ id }) => id)).toEqual(['b']);
    expect(filterMentionPages(pages, 'untitled').map(({ id }) => id)).toEqual(['c']);
    expect(filterMentionPages(pages, 'zzz')).toEqual([]);
  });

  it('merges found pages with local matches without duplicates', () => {
    const remote = [pg('b', 'Beta plan'), pg('d', 'Delta plan')];
    const local = [pg('b', 'Beta plan'), pg('e', 'Echo plan'), pg('x', 'Other')];
    expect(mergeMentionPages(remote, local, 'plan').map(({ id }) => id)).toEqual(['b', 'd', 'e']);
  });

  it('names the create row with the typed text', () => {
    expect(createPageLabel('  New page  ')).toBe('Create page "New page"');
  });

  it('keeps recent pages apart per workspace and user without storage', () => {
    const recents = new MentionRecents(2);
    recents.record(scope, 'a');
    recents.record(scope, 'b');
    recents.record(scope, 'a');
    recents.record(scope, 'c');
    expect(recents.list(scope)).toEqual(['c', 'a']);
    expect(recents.list({ workspaceId: 'other', subject: 'alice' })).toEqual([]);
    expect(recents.list({ workspaceId: 'w', subject: 'bob' })).toEqual([]);
  });
});

describe('search while typing a mention', () => {
  it('waits 200 ms after the last change and sends one request', async () => {
    const calls: string[] = [];
    const clock = manualSchedule();
    const controller = new MentionSearchController({
      searchPages: async (_workspaceId, query) => {
        calls.push(query);
        return [pg('p', query)];
      },
      schedule: clock.schedule,
    });
    controller.update(scope, 'a');
    controller.update(scope, 'ab');
    controller.update(scope, 'abc');
    expect(clock.waiting).toHaveLength(1);
    expect(clock.waiting[0]?.delay).toBe(MENTION_SEARCH_DELAY_MS);
    expect(MENTION_SEARCH_DELAY_MS).toBe(200);
    expect(clock.runNext()).toBe(true);
    await settle();
    expect(calls).toEqual(['abc']);
    expect(controller.getState().status).toBe('ready');
  });

  it('does not search an empty query', () => {
    const clock = manualSchedule();
    const calls: string[] = [];
    const controller = new MentionSearchController({
      searchPages: async (_workspaceId, query) => {
        calls.push(query);
        return [];
      },
      schedule: clock.schedule,
    });
    controller.update(scope, '   ');
    expect(clock.waiting).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(controller.getState().status).toBe('idle');
  });

  it('drops a late answer for a previous query', async () => {
    const first = deferred<readonly PageDto[]>();
    const clock = manualSchedule();
    const states: MentionSearchState[] = [];
    const controller = new MentionSearchController({
      searchPages: (_workspaceId, query) =>
        query === 'a' ? first.promise : Promise.resolve([pg('b', 'Beta')]),
      schedule: clock.schedule,
      onChange: (state) => states.push(state),
    });
    controller.update(scope, 'a');
    clock.runNext();
    controller.update(scope, 'b');
    clock.runNext();
    await settle();
    expect(controller.getState().results?.map(({ id }) => id)).toEqual(['b']);
    first.resolve([pg('a', 'Alpha')]);
    await settle();
    expect(controller.getState().query).toBe('b');
    expect(controller.getState().results?.map(({ id }) => id)).toEqual(['b']);
    expect(states.at(-1)?.results?.map(({ id }) => id)).toEqual(['b']);
  });

  it('drops a late answer for a previous page, workspace or user', async () => {
    const first = deferred<readonly PageDto[]>();
    const clock = manualSchedule();
    const controller = new MentionSearchController({
      searchPages: () => first.promise,
      schedule: clock.schedule,
    });
    controller.update(scope, 'a');
    clock.runNext();
    const nextScope = { ...scope, pageId: 'other' };
    controller.update(nextScope, 'a');
    first.resolve([pg('old', 'Old page')]);
    await settle();
    expect(controller.getState()).toMatchObject({
      scopeKey: mentionScopeKey(nextScope),
      query: 'a',
      status: 'loading',
      results: null,
      generation: 0,
    });
  });

  it('clears state and drops a late answer after the database changes', async () => {
    const first = deferred<readonly PageDto[]>();
    const clock = manualSchedule();
    const controller = new MentionSearchController({
      searchPages: () => first.promise,
      schedule: clock.schedule,
    });
    const oldScope = { ...scope, databaseId: 'db-one' };
    const nextScope = { ...scope, databaseId: 'db-two' };
    expect(mentionScopeKey(oldScope)).not.toBe(mentionScopeKey(nextScope));
    controller.update(oldScope, 'a');
    expect(clock.runNext()).toBe(true);
    controller.update(nextScope, 'a');
    expect(controller.getState()).toMatchObject({
      scopeKey: mentionScopeKey(nextScope),
      query: 'a',
      status: 'loading',
      results: null,
    });
    first.resolve([pg('old', 'Old page')]);
    await settle();
    expect(controller.getState()).toMatchObject({
      scopeKey: mentionScopeKey(nextScope),
      query: 'a',
      status: 'loading',
      results: null,
    });
    controller.dispose();
  });

  it('drops a late answer for a previous tree generation', async () => {
    const first = deferred<readonly PageDto[]>();
    const clock = manualSchedule();
    const controller = new MentionSearchController({
      searchPages: () => first.promise,
      schedule: clock.schedule,
    });
    controller.update(scope, 'a', { treeGeneration: 0, revision: 0 });
    clock.runNext();
    const nextToken = { treeGeneration: 1, revision: 0 };
    controller.update(scope, 'a', nextToken);
    first.resolve([pg('old', 'Old page')]);
    await settle();
    expect(controller.getState()).toMatchObject({
      scopeKey: mentionScopeKey(scope),
      query: 'a',
      status: 'loading',
      results: null,
      generation: 1,
      token: nextToken,
    });
    controller.dispose();
  });

  it('drops a delayed search answer after an access denial', async () => {
    const first = deferred<readonly PageDto[]>();
    const clock = manualSchedule();
    const controller = new MentionSearchController({
      searchPages: () => first.promise,
      schedule: clock.schedule,
    });
    controller.update(scope, 'a', { treeGeneration: 0, revision: 0 });
    expect(clock.runNext()).toBe(true);
    const deniedToken = { treeGeneration: 0, revision: 1 };
    controller.update(scope, 'a', deniedToken);
    expect(clock.waiting).toHaveLength(1);
    first.resolve([pg('secret', 'Secret title')]);
    await settle();
    expect(controller.getState()).toMatchObject({
      scopeKey: mentionScopeKey(scope),
      query: 'a',
      status: 'loading',
      results: null,
      generation: 0,
      token: deniedToken,
    });
    controller.dispose();
  });

  it('ignores answers after cancel or dispose, and reports failures', async () => {
    const pending = deferred<readonly PageDto[]>();
    const clock = manualSchedule();
    const controller = new MentionSearchController({
      searchPages: () => pending.promise,
      schedule: clock.schedule,
    });
    controller.update(scope, 'a');
    clock.runNext();
    controller.cancel();
    pending.resolve([pg('a', 'Alpha')]);
    await settle();
    expect(controller.getState()).toEqual({
      scopeKey: mentionScopeKey(scope),
      query: '',
      results: null,
      status: 'idle',
      generation: 0,
      token: { treeGeneration: 0, revision: 0 },
    });

    const failing = new MentionSearchController({
      searchPages: () => Promise.reject(new Error('offline')),
      schedule: clock.schedule,
    });
    failing.update(scope, 'a');
    clock.runNext();
    await settle();
    expect(failing.getState()).toEqual({
      scopeKey: mentionScopeKey(scope),
      query: 'a',
      results: null,
      status: 'error',
      generation: 0,
      token: { treeGeneration: 0, revision: 0 },
    });
    const late = deferred<readonly PageDto[]>();
    const disposed = new MentionSearchController({
      searchPages: () => late.promise,
      schedule: clock.schedule,
    });
    disposed.update(scope, 'a');
    clock.runNext();
    disposed.dispose();
    late.resolve([pg('a', 'Alpha')]);
    await settle();
    expect(disposed.getState().results).toBeNull();
  });
});
