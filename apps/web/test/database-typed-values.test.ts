import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { panelErrorAlerts } from '../src/components/database-panel.js';
import {
  DATABASE_COLUMN_TYPES,
  INITIAL_PANEL_ERRORS,
  buildRowValuesFromDraft,
  filterOpsForType,
  filterParamsMessage,
  isEmptyFilterOp,
  isSortableType,
  parseMultiSelectDraft,
  reducePanelErrors,
  shouldApplyAsyncResult,
  tableLoadDecision,
} from '../src/database-values.js';
import type { DatabaseType, RowFilterOpName } from '../src/database-values.js';
import {
  buildCreateDatabaseInput,
  buildRowsQuery,
  validateCreatePropertyNames,
} from '../src/database-client.js';

const TEXT_OPS = [
  'eq',
  'neq',
  'contains',
  'not_contains',
  'starts_with',
  'is_empty',
  'is_not_empty',
];
const NUM_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty'];
const SEL_OPS = ['eq', 'neq', 'is_empty', 'is_not_empty'];
const F4 = [false, false, false, false];

const sampleProps: Array<{ name: string; type: DatabaseType }> = [
  { name: 'Name', type: 'title' },
  { name: 'Age', type: 'number' },
  { name: 'Tags', type: 'multi_select' },
  { name: 'Due', type: 'date' },
  { name: 'Active', type: 'checkbox' },
  { name: 'Kind', type: 'select' },
];
const baseDraft = (patch?: Record<string, string | boolean>) =>
  new Map<string, string | boolean>([
    ['Name', 'Ada'],
    ['Age', '42'],
    ['Tags', 'a, b'],
    ['Due', '2026-04-10'],
    ['Active', true],
    ['Kind', 'High'],
    ...(patch ? Object.entries(patch) : []),
  ]);
const buildWith = (patch?: Record<string, string | boolean>) =>
  buildRowValuesFromDraft(sampleProps, baseDraft(patch));
const msOk = (draft: string) => parseMultiSelectDraft(draft).ok;

describe('database-values helpers', () => {
  it('lists 11 DATABASE_COLUMN_TYPES and exact filterOpsForType matrix for all types', () => {
    expect(DATABASE_COLUMN_TYPES).toHaveLength(11);
    expect(new Set(DATABASE_COLUMN_TYPES).size).toBe(11);
    for (const t of ['title', 'text', 'url', 'email', 'phone'] as const)
      expect(filterOpsForType(t)).toEqual(TEXT_OPS);
    for (const t of ['select', 'status'] as const) expect(filterOpsForType(t)).toEqual(SEL_OPS);
    for (const t of ['number', 'date'] as const) expect(filterOpsForType(t)).toEqual(NUM_OPS);
    expect(filterOpsForType('checkbox')).toEqual(['eq', 'neq']);
    expect(filterOpsForType('multi_select')).toEqual(['is_empty', 'is_not_empty']);
  });

  it('isSortableType true only for title/text/number; isEmptyFilterOp exact', () => {
    expect(DATABASE_COLUMN_TYPES.filter(isSortableType)).toEqual(['title', 'text', 'number']);
    expect(DATABASE_COLUMN_TYPES.filter((t) => !isSortableType(t))).toHaveLength(8);
    const op: RowFilterOpName = 'is_empty';
    expect([isEmptyFilterOp(op), isEmptyFilterOp('is_not_empty')]).toEqual([true, true]);
    expect([isEmptyFilterOp('eq'), isEmptyFilterOp('starts_with')]).toEqual([false, false]);
  });

  it('filterParamsMessage rejects only non-empty-prop starts_with with blank/whitespace value', () => {
    const msg = 'Filter value must not be empty for starts_with';
    expect(filterParamsMessage('Name', 'starts_with', '')).toBe(msg);
    expect(filterParamsMessage('Name', 'starts_with', '   ')).toBe(msg);
    expect(filterParamsMessage('Name', 'starts_with', '\t\n ')).toBe(msg);
    expect(filterParamsMessage('Name', 'starts_with', ' RowAl ')).toBeNull();
    expect(filterParamsMessage('', 'starts_with', '   ')).toBeNull();
    expect(filterParamsMessage('Name', 'eq', '   ')).toBeNull();
    expect(filterParamsMessage('Name', 'is_empty', '')).toBeNull();
  });

  it('parseMultiSelectDraft handles duplicates, limits, tokens, and blank', () => {
    const twentyOne = Array.from({ length: 21 }, (_, i) => `t${i}`).join(',');
    expect(['A, B , A', 'a,a', twentyOne, 'x'.repeat(101)].map(msOk)).toEqual(F4);
    expect(msOk(Array.from({ length: 20 }, (_, i) => `t${i}`).join(','))).toBe(true);
    expect(parseMultiSelectDraft('a,b')).toEqual({ ok: true, items: ['a', 'b'] });
    expect(parseMultiSelectDraft('  , ')).toEqual({ ok: true, items: [] });
    expect(parseMultiSelectDraft('')).toEqual({ ok: true, items: [] });
  });

  it('buildRowValuesFromDraft produces typed values for a full valid draft', () => {
    const res = buildWith();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const v = res.values;
    expect([v['Age'], v['Due'], v['Active'], v['Kind']]).toEqual([42, '2026-04-10', true, 'High']);
    expect(typeof v['Age']).toBe('number');
    expect(Array.isArray(v['Tags'])).toBe(true);
    expect(v['Tags']).toEqual(['a', 'b']);
    expect(typeof v['Due']).toBe('string');
    expect(typeof v['Active']).toBe('boolean');
    expect(typeof v['Kind']).toBe('string');
  });

  it('omits blank optional fields and keeps checkbox false boolean', () => {
    const res = buildWith({ Age: '', Due: ' ', Tags: ',', Kind: '', Active: false });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    for (const k of ['Age', 'Due', 'Tags', 'Kind'])
      expect(Object.hasOwn(res.values, k)).toBe(false);
    expect(res.values['Active']).toBe(false);
    const onlyTitle = new Map<string, string | boolean>([['Name', 'A']]);
    const onlyRes = buildRowValuesFromDraft(sampleProps, onlyTitle);
    expect(onlyRes).toEqual({ ok: true, values: { Name: 'A', Active: false } });
  });

  it('rejects invalid title, number, calendar date, and duplicate tags; accepts leap day', () => {
    const bad = [
      { Name: '  ' },
      { Name: 'x'.repeat(501) },
      { Age: 'abc' },
      { Age: 'Infinity' },
      { Due: '2026-02-30' },
      { Due: '2026-02-29' },
      { Tags: 'a, a' },
    ];
    for (const patch of bad) expect(buildWith(patch).ok).toBe(false);
    expect(buildWith({ Due: '2024-02-29' }).ok).toBe(true);
  });

  it('validates url, email, phone by backend rules', () => {
    const extra: Array<{ name: string; type: DatabaseType }> = [
      { name: 'U', type: 'url' },
      { name: 'E', type: 'email' },
      { name: 'P', type: 'phone' },
    ];
    const ok = (k: string, v: string) => buildRowValuesFromDraft(extra, new Map([[k, v]])).ok;
    expect(ok('U', 'https://example.com/a')).toBe(true);
    const urls = ['javascript:alert(1)', 'ftp://example.com', 'http://'].map((u) => ok('U', u));
    expect(urls).toEqual([false, false, false]);
    expect(ok('E', 'ada@example.com')).toBe(true);
    expect(['a@b@c', '@x.y', 'a@', 'a b@x.y'].map((e) => ok('E', e))).toEqual(F4);
    expect(ok('P', '+62 812-3456 789')).toBe(true);
    expect(['1234', 'abc12345'].map((p) => ok('P', p))).toEqual([false, false]);
  });

  it('keeps buildRowsQuery and buildCreateDatabaseInput outputs unchanged', () => {
    expect(buildCreateDatabaseInput('T', { text: 'N' }).properties).toEqual([
      { name: 'Name', type: 'title' },
      { name: 'N', type: 'text' },
    ]);
    expect(buildRowsQuery({ filterProp: 'N', op: 'is_empty', value: '' })).toBe(
      'filterProp=N&op=is_empty&value=',
    );
  });

  it('validateCreatePropertyNames rejects blank and merged duplicate names', () => {
    const base = buildCreateDatabaseInput('T', { text: 'Foo' }).properties;
    expect(validateCreatePropertyNames(base)).toEqual({ ok: true });
    for (const extra of ['Foo', 'Name']) {
      expect(validateCreatePropertyNames([...base, { name: extra }]).ok).toBe(false);
    }
    const optDup = buildCreateDatabaseInput('T', { text: 'Foo', number: 'Foo' }).properties;
    expect(validateCreatePropertyNames(optDup).ok).toBe(false);
    for (const name of ['', '   ', 'x'.repeat(101)]) {
      expect(validateCreatePropertyNames([{ name }]).ok).toBe(false);
    }
  });

  it('shouldApplyAsyncResult requires mounted and unchanged scope', () => {
    const r = shouldApplyAsyncResult;
    expect([
      r('ws1:a', 'ws1:a', true),
      r('ws2:a', 'ws1:a', true),
      r('ws1:b', 'ws1:a', true),
    ]).toEqual([true, false, false]);
    expect(r('ws1:a', 'ws1:a', false)).toBe(false);
  });

  it('filter/create/list error events never clear rowError', () => {
    const s0 = reducePanelErrors(INITIAL_PANEL_ERRORS, { type: 'row', message: 'row err' });
    const next = (['filter', 'create', 'list'] as const).map((type) =>
      reducePanelErrors(s0, { type, message: `${type} err` }),
    );
    const clearedFilter = reducePanelErrors(next[0] ?? s0, { type: 'filter', message: null });
    for (const s of [...next, clearedFilter]) expect(s.rowError).toBe('row err');
    expect(next[0]?.filterError).toBe('filter err');
    expect(reducePanelErrors(s0, { type: 'row', message: null }).rowError).toBeNull();
  });

  it('renders every concurrent error channel in its own role=alert element', () => {
    const s0 = reducePanelErrors(INITIAL_PANEL_ERRORS, { type: 'row', message: 'row failed' });
    const s1 = reducePanelErrors(s0, { type: 'list', message: 'list failed' });
    const s2 = reducePanelErrors(s1, { type: 'create', message: 'create failed' });
    const s3 = reducePanelErrors(s2, { type: 'filter', message: 'filter failed' });
    const allHtml = renderToStaticMarkup(h('div', null, ...panelErrorAlerts(s3)));
    for (const id of ['db-error', 'create-error', 'row-add-error', 'list-error', 'filter-error']) {
      expect(allHtml).toContain(`data-testid="${id}"`);
    }
    for (const msg of ['row failed', 'list failed', 'create failed', 'filter failed']) {
      expect(allHtml).toContain(msg);
    }
    const rowAndListHtml = renderToStaticMarkup(h('div', null, ...panelErrorAlerts(s1)));
    expect(rowAndListHtml).toContain('data-testid="list-error"');
    expect(rowAndListHtml).toContain('data-testid="row-add-error"');
    expect(rowAndListHtml).toContain('list failed');
    expect(rowAndListHtml).not.toContain('data-testid="create-error"');
    expect(rowAndListHtml).not.toContain('data-testid="filter-error"');
    expect(
      renderToStaticMarkup(h('div', null, ...panelErrorAlerts(INITIAL_PANEL_ERRORS))),
    ).not.toContain('role="alert"');
  });

  it('list-channel refresh error renders list-error without row-add-error or touching rowError', () => {
    const listOnly = reducePanelErrors(INITIAL_PANEL_ERRORS, {
      type: 'list',
      message: 'refresh failed',
    });
    const html = renderToStaticMarkup(h('div', null, ...panelErrorAlerts(listOnly)));
    expect(listOnly.rowError).toBeNull();
    expect(html).toContain('data-testid="list-error"');
    expect(html).toContain('refresh failed');
    expect(html).not.toContain('data-testid="row-add-error"');
    const clearedList = reducePanelErrors(listOnly, { type: 'list', message: null });
    expect(clearedList.listError).toBeNull();
    expect(renderToStaticMarkup(h('div', null, ...panelErrorAlerts(clearedList)))).not.toContain(
      'role="alert"',
    );
  });

  it('tableLoadDecision keeps filter error ownership across list refreshes, drops superseded/scope changes', () => {
    const d = tableLoadDecision;
    expect(
      d({ scopeMatches: true, isLatestTableLoad: false, isLatestFilter: true, channel: 'filter' }),
    ).toEqual({ writeRows: false, writeError: true });
    expect(
      d({ scopeMatches: true, isLatestTableLoad: true, isLatestFilter: true, channel: 'filter' }),
    ).toEqual({ writeRows: true, writeError: true });
    expect(
      d({ scopeMatches: true, isLatestTableLoad: true, isLatestFilter: false, channel: 'filter' }),
    ).toEqual({ writeRows: false, writeError: false });
    expect(
      d({ scopeMatches: false, isLatestTableLoad: true, isLatestFilter: true, channel: 'filter' }),
    ).toEqual({ writeRows: false, writeError: false });
    expect(
      d({ scopeMatches: true, isLatestTableLoad: false, isLatestFilter: true, channel: 'list' }),
    ).toEqual({ writeRows: false, writeError: false });
    expect(
      d({ scopeMatches: true, isLatestTableLoad: true, isLatestFilter: false, channel: 'list' }),
    ).toEqual({ writeRows: true, writeError: true });

    let state = reducePanelErrors(INITIAL_PANEL_ERRORS, { type: 'row', message: 'row err' });
    const postAddRefresh = d({
      scopeMatches: true,
      isLatestTableLoad: true,
      isLatestFilter: false,
      channel: 'list',
    });
    expect(postAddRefresh).toEqual({ writeRows: true, writeError: true });
    state = reducePanelErrors(state, { type: 'list', message: null });
    const lateFilter = d({
      scopeMatches: true,
      isLatestTableLoad: false,
      isLatestFilter: true,
      channel: 'filter',
    });
    if (lateFilter.writeError) {
      state = reducePanelErrors(state, { type: 'filter', message: 'filter err' });
    }
    expect(state.filterError).toBe('filter err');
    expect(state.rowError).toBe('row err');
  });
});
