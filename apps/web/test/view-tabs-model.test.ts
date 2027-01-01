import { describe, expect, it } from 'vitest';
import type {
  DatabasePropertyDto,
  DatabaseViewConfigDto,
  DatabaseViewDto,
  DatabaseViewLayoutDto,
} from '../src/database-client.js';
import { createDatabaseClient } from '../src/database-client.js';
import {
  EMPTY_FILTER_CONTROLS,
  PLAIN_TAB_ID,
  cleanLayoutForColumns,
  changeViewDraftOptions,
  clampColumnWidth,
  currentFiltersSorts,
  defaultViewDraft,
  forgetViewDraft,
  isViewDirty,
  layoutToDto,
  listItemForRow,
  normalizeLayout,
  putViewDraft,
  readRememberedTabId,
  resizeWidthBy,
  sameFiltersSorts,
  sameLayout,
  sameViewSettings,
  viewLayoutIssue,
  visibleColumnsFor,
  writeRememberedTabId,
} from '../src/view-tabs-model.js';
import type { ViewDraft, ViewSettingsSnapshot } from '../src/view-tabs-model.js';
import type { ViewControlOptions } from '../src/saved-view-model.js';

const COLUMNS = [
  { name: 'Name', type: 'title', position: 0 },
  { name: 'Stage', type: 'select', position: 1 },
  { name: 'Score', type: 'number', position: 2 },
  { name: 'Notes', type: 'text', position: 3 },
  { name: 'Done', type: 'checkbox', position: 4 },
];

const options = {
  filterOps: new Map([
    ['Name', ['eq', 'contains']],
    ['Score', ['eq', 'gt', 'lt']],
  ]),
  sortProps: ['Name', 'Score'],
};

function makeView(id, config = {}, name = `View ${id}`) {
  const full = { filters: [], sorts: [], ...config };
  return { id, dataSourceId: 'ds-1', name, config: full, position: 0 };
}

const savedFilter = { prop: 'Score', op: 'gt', value: '2' };

function highScores() {
  return makeView(
    'v-high',
    { filters: [savedFilter], sorts: [{ prop: 'Name', order: 'desc' }] },
    'High scores',
  );
}

const dirty = (draft, saved, extra = {}) =>
  isViewDirty({ ...draft, linesConfig: null, view: undefined, ...extra, saved, columns: COLUMNS });

function fakeStorage(fail = false) {
  const data = new Map<string, string>();
  const run = <T>(fn) => {
    if (fail) throw new Error('blocked');
    return fn();
  };
  return {
    data,
    getItem: (key) => run(() => data.get(key) ?? null),
    setItem: (key, value) => run(() => data.set(key, value)),
    removeItem: (key) => run(() => data.delete(key)),
  };
}

describe('view layout helpers', () => {
  it('normalizes a missing or partial layout to a table layout', () => {
    const plain = { type: 'table', hidden: [], widths: {} };
    expect(normalizeLayout(undefined)).toEqual(plain);
    expect(layoutToDto(normalizeLayout(undefined))).toEqual({ type: 'table' });
    const board = { type: 'board', groupBy: 'Stage' };
    const input = { ...board, hidden: ['Notes', 'Notes'], widths: { Score: 200 }, wrap: true };
    const want = { ...board, hidden: ['Notes'], widths: { Score: 200 }, wrap: true };
    expect(normalizeLayout(input)).toEqual(want);
    expect(normalizeLayout(board).type).toBe('board');
    expect(normalizeLayout({ type: 'list', groupBy: 'Stage' }).groupBy).toBeUndefined();
  });

  it('cleans hidden and widths against columns and never hides the title', () => {
    const widths = { Score: 30, Notes: 5000, Gone: 200 };
    const raw = {
      type: 'table',
      groupBy: 'Stage',
      hidden: ['Name', 'Gone', 'Score', 'Score'],
      widths,
      wrap: false,
    };
    const expected = {
      type: 'table',
      hidden: ['Score'],
      widths: { Score: 60, Notes: 1000 },
      wrap: false,
    };
    const layout = cleanLayoutForColumns(raw, COLUMNS);
    expect(layout).toEqual(expected);
    expect(layoutToDto(layout)).toEqual(expected);
  });

  it('clamps widths and keyboard resize steps', () => {
    for (const [input, expected] of [
      [10, 60],
      [2000, 1000],
      [123.6, 124],
    ] as const) {
      expect(clampColumnWidth(input)).toBe(expected);
    }
    for (const [current, delta, expected] of [
      [undefined, 20, 180],
      [60, -20, 60],
      [1000, 20, 1000],
    ] as const) {
      expect(resizeWidthBy(current, delta)).toBe(expected);
    }
  });

  it('lists visible columns and builds one list line per row with at most three values', () => {
    const visible = visibleColumnsFor(COLUMNS, ['Notes']);
    expect(visible.map((c) => c.name)).toEqual(['Name', 'Stage', 'Score', 'Done']);
    const values = { Name: 'Alpha', Stage: 'Todo', Score: 4, Notes: 'secret', Done: false };
    expect(listItemForRow({ values }, visible, 'Name')).toEqual({
      title: 'Alpha',
      values: [
        { column: 'Stage', text: 'Todo', labels: [{ name: 'Todo', color: 'default' }] },
        { column: 'Score', text: '4' },
        { column: 'Done', text: 'false' },
      ],
    });
    const fewerVisible = visibleColumnsFor(COLUMNS, ['Done']);
    const many = listItemForRow(
      { values: { Stage: 'Todo', Score: '', Notes: 'n', Done: true } },
      fewerVisible,
      'Name',
    );
    expect(many.title).toBe('');
    expect(many.values.map((v) => v.column)).toEqual(['Stage', 'Notes']);
  });

  it('reports deleted group columns and layouts the app cannot show', () => {
    const issueFor = (layout) => viewLayoutIssue(makeView('b', { layout }), COLUMNS);
    expect(viewLayoutIssue(highScores(), COLUMNS)).toBeNull();
    expect(issueFor({ type: 'board', groupBy: 'Stage' })).toBeNull();
    for (const [layout, text] of [
      [
        { type: 'board', groupBy: 'Deleted' },
        'The group column "Deleted" of this view was deleted',
      ],
      [{ type: 'board', groupBy: 'Score' }, 'cannot group a board'],
      [{ type: 'board' }, 'no group column'],
      [{ type: 'calendar' }, 'layout "calendar"'],
    ] as const) {
      expect(issueFor(layout)).toContain(text);
    }
  });
});

describe('dirty and saved view settings', () => {
  it('opens a view clean, marks filter and layout changes, and resets to saved settings', () => {
    const layout = { type: 'table', hidden: ['Notes'], widths: { Score: 180 } };
    const saved = makeView('v1', { filters: [savedFilter], sorts: [], layout });
    const draft = defaultViewDraft(saved, COLUMNS, options);
    expect(draft.filter).toMatchObject({ filterProp: 'Score', value: '2' });
    expect(dirty(draft, saved)).toBe(false);
    const filter = { ...draft.filter, value: '5' };
    const nextLayout = { ...draft.layout, hidden: ['Notes', 'Score'], widths: { Score: 220 } };
    const edited = { ...draft, filter, layout: nextLayout };
    expect(dirty(edited, saved)).toBe(true);
    const reset = defaultViewDraft(saved, COLUMNS, options);
    expect(reset).toEqual(draft);
    expect(dirty(reset, saved)).toBe(false);
  });

  it('clears dirty after Save for everyone, and keeps a newer change made during the request', () => {
    const draft = defaultViewDraft(highScores(), COLUMNS, options);
    const changedFilter = { ...draft.filter, value: '9' };
    expect(dirty({ ...draft, filter: changedFilter }, highScores())).toBe(true);
    const cfg = {
      filters: [{ prop: 'Score', op: 'gt', value: '9' }],
      sorts: [{ prop: 'Name', order: 'desc' }],
    };
    const fromServer = makeView('v-high', { ...cfg, layout: { type: 'table' } });
    expect(dirty({ ...draft, filter: changedFilter }, fromServer)).toBe(false);
    const typedDuringSave = { ...changedFilter, value: '10' };
    expect(dirty({ ...draft, filter: typedDuringSave }, fromServer)).toBe(true);
  });

  it('detects settings changed during a save so they are not overwritten', () => {
    const draft = defaultViewDraft(highScores(), COLUMNS, options);
    const base = {
      filter: { ...draft.filter, value: '9' },
      linesConfig: null,
      view: undefined,
      layout: draft.layout,
    };
    const cases = [
      [{}, true],
      [{ layout: { ...draft.layout, hidden: ['Notes'] } }, false],
      [{ filter: { ...base.filter, value: '10' } }, false],
      [{ filter: { ...base.filter }, layout: { ...base.layout } }, true],
    ];
    for (const [patch, expected] of cases)
      expect(sameViewSettings({ ...base, ...patch }, base)).toBe(expected);
  });

  it('keeps session changes per view in a map so switching tabs and back keeps them', () => {
    const a = makeView('a', { layout: { type: 'board', groupBy: 'Stage' } });
    const b = makeView('b', { filters: [savedFilter] });
    const draftA = defaultViewDraft(a, COLUMNS, options);
    const layout = { ...draftA.layout, groupBy: 'Done' };
    const filter = { ...draftA.filter, sortProp: 'Score', order: 'desc' };
    const editedA = { ...draftA, layout, filter };
    let drafts = new Map();
    drafts = putViewDraft(drafts, a.id, editedA);
    drafts = putViewDraft(drafts, b.id, defaultViewDraft(b, COLUMNS, options));
    expect(drafts.get(a.id)).toEqual(editedA);
    expect(dirty(drafts.get(a.id) ?? draftA, a)).toBe(true);
    drafts = forgetViewDraft(drafts, a.id);
    expect(drafts.has(a.id)).toBe(false);
    expect(forgetViewDraft(drafts, 'missing')).toBe(drafts);
  });

  it('uses applied lines or the server-applied view for dirty checks when controls do not apply', () => {
    const filters = [savedFilter, { prop: 'Score', op: 'lt', value: '8' }];
    const range = makeView('r', { filters });
    const draft = defaultViewDraft(range, COLUMNS, options);
    expect(draft.source.view?.id).toBe('r');
    expect(currentFiltersSorts({ ...draft, linesConfig: null, view: range }).filters).toHaveLength(
      2,
    );
    expect(dirty(draft, range, { view: range })).toBe(false);
    const linesConfig = { filters: [savedFilter], sorts: [] };
    expect(currentFiltersSorts({ ...draft, linesConfig, view: range })).toEqual(linesConfig);
    expect(dirty(draft, range, { view: range, linesConfig })).toBe(true);
  });

  it('follows an option rename in a session view draft', () => {
    const draft: ViewDraft = {
      filter: { filterProp: 'Stage', op: 'eq', value: 'Todo', sortProp: '', order: 'asc' },
      lines: { filters: [{ prop: 'Stage', op: 'eq', value: 'Todo' }], sorts: [] },
      source: { query: { filters: [{ prop: 'Stage', op: 'eq', value: 'Todo' }], sorts: [] } },
      layout: { type: 'table', hidden: [], widths: {} },
    };
    const changed = changeViewDraftOptions(draft, {
      propertyName: 'Stage',
      renames: [{ from: 'Todo', to: 'Doing' }],
      removed: [],
    });
    expect(changed.filter.value).toBe('Doing');
    expect(changed.lines.filters[0]?.value).toBe('Doing');
    expect(changed.source.query?.filters[0]?.value).toBe('Doing');
  });

  it('compares filter and layout values without false differences', () => {
    const emptyF = { filters: [{ prop: 'Name', op: 'is_empty' }], sorts: [] };
    const withValue = { filters: [{ prop: 'Name', op: 'is_empty', value: 'ignored' }], sorts: [] };
    expect(sameFiltersSorts(emptyF, withValue)).toBe(true);
    const l1 = { type: 'table', hidden: ['B', 'A'], widths: { A: 100 } };
    const l2 = { type: 'table', hidden: ['A', 'B'], widths: { A: 100 }, wrap: false };
    expect(sameLayout(l1, l2)).toBe(true);
    expect(defaultViewDraft(highScores(), COLUMNS, options).filter).not.toEqual(
      EMPTY_FILTER_CONTROLS,
    );
    const noFilters = makeView('empty', {});
    expect(defaultViewDraft(noFilters, COLUMNS, options).filter).toEqual(EMPTY_FILTER_CONTROLS);
  });
});

describe('remembered tab ID per database', () => {
  it('stores only the view ID per database and removes it for the plain table', () => {
    const storage = fakeStorage();
    writeRememberedTabId(storage, 'ws-1', 'ds-1', 'view-id-1');
    writeRememberedTabId(storage, 'ws-1', 'ds-2', 'view-id-2');
    expect(readRememberedTabId(storage, 'ws-1', 'ds-1')).toBe('view-id-1');
    expect(readRememberedTabId(storage, 'ws-1', 'ds-2')).toBe('view-id-2');
    expect(storage.data.size).toBe(2);
    for (const key of storage.data.keys()) expect(key).not.toContain('ds-1');
    writeRememberedTabId(storage, 'ws-1', 'ds-1', PLAIN_TAB_ID);
    expect(readRememberedTabId(storage, 'ws-1', 'ds-1')).toBe(PLAIN_TAB_ID);
    expect(storage.data.size).toBe(1);
    expect(readRememberedTabId(undefined, 'ws-1', 'ds-1')).toBe('');
  });

  it('ignores storage that throws', () => {
    const storage = fakeStorage(true);
    expect(readRememberedTabId(storage, 'ws', 'ds')).toBe('');
    writeRememberedTabId(storage, 'ws', 'ds', 'v');
  });
});

describe('view layout and order in the database client', () => {
  const makeClient = (fetchImpl) =>
    createDatabaseClient({ workspaceId: 'ws', subject: 'alice', fetchImpl });
  const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status });

  it('sends and reads layout, and reorders views through views-order', async () => {
    const calls = [];
    const layout = {
      type: 'list',
      hidden: ['Notes'],
      widths: { Score: 200 },
    };
    const viewA = makeView('11111111-1111-1111-1111-111111111111', { layout }, 'A');
    const viewB = makeView('22222222-2222-2222-2222-222222222222', {}, 'B');
    const fakeFetch = (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({
        url,
        method,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      });
      const body = url.endsWith('/views-order') ? { views: [viewB, viewA] } : viewA;
      return Promise.resolve(jsonResponse(body, method === 'POST' ? 201 : 200));
    };
    const client = makeClient(fakeFetch);
    const created = await client.createView('ds-1', {
      name: 'A',
      config: { filters: [], sorts: [], layout },
    });
    expect(created.config.layout).toEqual(layout);
    const reordered = await client.reorderViews?.('ds-1', [viewB.id, viewA.id]);
    expect(reordered?.map((v) => v.name)).toEqual(['B', 'A']);
    expect(calls[1]).toMatchObject({ method: 'PUT', body: { viewIds: [viewB.id, viewA.id] } });
    expect(calls[1]?.url.endsWith('/views-order')).toBe(true);
  });

  it('keeps views whose layout type is unknown so the UI can explain them', async () => {
    const weird = makeView('v-weird', { layout: { type: 'gallery' } }, 'Weird');
    const views = await makeClient(() =>
      Promise.resolve(jsonResponse({ views: [weird] })),
    ).listViews('ds-1');
    expect(views).toHaveLength(1);
    expect(viewLayoutIssue(views[0]!, COLUMNS)).toContain('gallery');
  });
});
