import { describe, expect, it } from 'vitest';
import {
  DATABASE_COLUMN_TYPES,
  buildRowValuesFromDraft,
  filterOpsForType,
  formatDraftInitialValue,
  isEmptyFilterOp,
  isSortableType,
  parseMultiSelectDraft,
} from '../src/database-values.js';
import type { DatabaseType, RowValues } from '../src/database-values.js';
import { buildRowsQuery, createDatabaseClient, renderCellValue } from '../src/database-client.js';
import type { RowFilterParams } from '../src/database-client.js';

const TEXT_OPS = [
  'eq',
  'neq',
  'contains',
  'not_contains',
  'starts_with',
  'is_empty',
  'is_not_empty',
];
const SELECT_OPS = ['eq', 'neq', 'is_empty', 'is_not_empty'];
const ORDERED_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty'];

describe('DATABASE_COLUMN_TYPES, filterOpsForType, isSortableType', () => {
  it('lists all 11 backend property types in backend order', () => {
    expect(DATABASE_COLUMN_TYPES).toHaveLength(11);
    expect([...DATABASE_COLUMN_TYPES]).toEqual([
      'title',
      'text',
      'number',
      'checkbox',
      'select',
      'multi_select',
      'status',
      'date',
      'url',
      'email',
      'phone',
    ]);
  });

  it.each([
    ['text', TEXT_OPS],
    ['url', TEXT_OPS],
    ['email', TEXT_OPS],
    ['phone', TEXT_OPS],
    ['title', TEXT_OPS],
    ['select', SELECT_OPS],
    ['status', SELECT_OPS],
    ['number', ORDERED_OPS],
    ['date', ORDERED_OPS],
    ['checkbox', ['eq', 'neq']],
    ['multi_select', ['is_empty', 'is_not_empty']],
  ] as Array<[DatabaseType, readonly string[]]>)('filterOpsForType(%s)', (type, expected) => {
    expect([...filterOpsForType(type)]).toEqual(expected);
  });

  it('isEmptyFilterOp matches only is_empty and is_not_empty', () => {
    expect(isEmptyFilterOp('is_empty')).toBe(true);
    expect(isEmptyFilterOp('is_not_empty')).toBe(true);
    for (const op of ['eq', 'neq', 'gt', 'contains', '']) expect(isEmptyFilterOp(op)).toBe(false);
  });

  it('isSortableType is true only for title, text, and number', () => {
    for (const t of ['title', 'text', 'number'] as const) expect(isSortableType(t)).toBe(true);
    for (const t of [
      'checkbox',
      'date',
      'select',
      'multi_select',
      'url',
      'email',
      'phone',
      'status',
    ] as const) {
      expect(isSortableType(t)).toBe(false);
    }
  });
});

describe('parseMultiSelectDraft', () => {
  it('rejects duplicates after trimming and reports a message', () => {
    const res = parseMultiSelectDraft(' A, B ,A ');
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.message.length).toBeGreaterThan(0);
  });

  it('parses clean comma-separated values preserving order and dropping blanks', () => {
    expect(parseMultiSelectDraft('A, B')).toEqual({ ok: true, items: ['A', 'B'] });
    expect(parseMultiSelectDraft('b, a, b2')).toEqual({ ok: true, items: ['b', 'a', 'b2'] });
    expect(parseMultiSelectDraft('')).toEqual({ ok: true, items: [] });
    expect(parseMultiSelectDraft('  ,  ')).toEqual({ ok: true, items: [] });
  });

  it('rejects more than 20 values and labels longer than 100 characters', () => {
    const many = Array.from({ length: 21 }, (_, i) => `tag${i}`).join(',');
    const res = parseMultiSelectDraft(many);
    expect(res).toEqual({ ok: false, message: 'At most 20 values allowed' });
    expect(parseMultiSelectDraft('x'.repeat(101)).ok).toBe(false);
    expect(parseMultiSelectDraft('x'.repeat(100)).ok).toBe(true);
    const twenty = Array.from({ length: 20 }, (_, i) => `t${i}`).join(',');
    const ok20 = parseMultiSelectDraft(twenty);
    expect(ok20.ok).toBe(true);
    if (ok20.ok) expect(ok20.items).toHaveLength(20);
  });
});

const BASE_PROPS = [
  { name: 'Name', type: 'title' },
  { name: 'Age', type: 'number' },
  { name: 'Tags', type: 'multi_select' },
  { name: 'Due', type: 'date' },
  { name: 'Active', type: 'checkbox' },
  { name: 'Kind', type: 'select' },
] as const satisfies readonly { readonly name: string; readonly type: DatabaseType }[];

function okValues(
  props: Parameters<typeof buildRowValuesFromDraft>[0],
  drafts: ReadonlyMap<string, string | boolean>,
): RowValues {
  const res = buildRowValuesFromDraft(props, drafts);
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(res.message);
  return res.values;
}

function expectDraftError(
  props: Parameters<typeof buildRowValuesFromDraft>[0],
  drafts: ReadonlyMap<string, string | boolean>,
): string {
  const res = buildRowValuesFromDraft(props, drafts);
  expect(res.ok).toBe(false);
  if (res.ok) throw new Error('Expected draft failure');
  expect(res.message.length).toBeGreaterThan(0);
  return res.message;
}

describe('buildRowValuesFromDraft', () => {
  it('converts drafts into typed backend values (number, string array, trimmed title, label)', () => {
    const drafts = new Map<string, string | boolean>([
      ['Name', '  Doc  '],
      ['Age', '42'],
      ['Tags', 'x,y'],
      ['Due', '2026-03-01'],
      ['Active', true],
      ['Kind', 'High'],
    ]);
    const values = okValues(BASE_PROPS, drafts);
    expect(values).toEqual({
      Name: 'Doc',
      Age: 42,
      Tags: ['x', 'y'],
      Due: '2026-03-01',
      Active: true,
      Kind: 'High',
    });
    expect(typeof values['Age']).toBe('number');
    expect(Array.isArray(values['Tags'])).toBe(true);
  });

  it('omits blank optional keys and includes checkbox boolean false by default', () => {
    const drafts = new Map<string, string | boolean>([
      ['Name', 'Only title'],
      ['Age', '   '],
      ['Tags', ' , '],
      ['Due', ''],
      ['Kind', '  '],
    ]);
    const values = okValues(BASE_PROPS, drafts);
    expect(values).toEqual({ Name: 'Only title', Active: false });
    for (const key of ['Age', 'Tags', 'Due', 'Kind']) {
      expect(Object.hasOwn(values, key)).toBe(false);
    }
    expect(typeof values['Active']).toBe('boolean');
  });

  it('validates title and number drafts and names the failing property', () => {
    const base = new Map<string, string | boolean>([['Name', 'Doc']]);
    const blankTitle = new Map(base).set('Name', '  ');
    expect(expectDraftError(BASE_PROPS, blankTitle)).toContain('Name');
    expect(expectDraftError(BASE_PROPS, new Map(base).set('Name', 'x'.repeat(501)))).toContain(
      'Name',
    );
    expect(expectDraftError(BASE_PROPS, new Map(base).set('Age', 'abc'))).toContain('Age');
    expect(expectDraftError(BASE_PROPS, new Map(base).set('Age', 'Infinity'))).toContain('Age');
    expect(okValues(BASE_PROPS, new Map(base).set('Age', '-2.5'))['Age']).toBe(-2.5);
  });

  it('rejects invalid calendar dates and duplicate multi_select values', () => {
    const base = new Map<string, string | boolean>([['Name', 'Doc']]);
    const badDate = new Map(base).set('Due', '2026-02-30');
    expect(expectDraftError(BASE_PROPS, badDate)).toContain('Invalid date');
    expect(expectDraftError(BASE_PROPS, new Map(base).set('Due', '2026-2-3'))).toContain('Due');
    expect(okValues(BASE_PROPS, new Map(base).set('Due', '2024-02-29'))['Due']).toBe('2024-02-29');
    const dupTags = new Map(base).set('Tags', 'a, a');
    expect(expectDraftError(BASE_PROPS, dupTags)).toContain('Tags');
  });

  it('mirrors backend url, email, and phone validation rules exactly', () => {
    const props = [
      { name: 'Link', type: 'url' },
      { name: 'Mail', type: 'email' },
      { name: 'Tel', type: 'phone' },
      { name: 'Status', type: 'status' },
      { name: 'Body', type: 'text' },
    ] as const;
    expect(okValues(props, new Map([['Link', 'https://example.com/x']]))).toEqual({
      Link: 'https://example.com/x',
    });
    for (const bad of ['javascript:x', 'ftp://example.com/a', 'http://', 'not a url']) {
      expect(buildRowValuesFromDraft(props, new Map([['Link', bad]])).ok).toBe(false);
    }
    expect(okValues(props, new Map([['Mail', 'a@b.co']]))).toEqual({ Mail: 'a@b.co' });
    for (const bad of ['a b@c.co', 'a@', '@b.co', 'a@b@c.co', 'a@b c']) {
      expect(buildRowValuesFromDraft(props, new Map([['Mail', bad]])).ok).toBe(false);
    }
    expect(okValues(props, new Map([['Tel', '+1 (555) 123-4567']]))).toEqual({
      Tel: '+1 (555) 123-4567',
    });
    expect(okValues(props, new Map([['Tel', '12-34-5']]))).toEqual({ Tel: '12-34-5' });
    for (const bad of ['123', '1234', 'abc-12345', '1'.repeat(33), '123-abc']) {
      expect(buildRowValuesFromDraft(props, new Map([['Tel', bad]])).ok).toBe(false);
    }
    expect(
      okValues(
        props,
        new Map([
          ['Status', '  Open  '],
          ['Body', 'hi'],
        ]),
      ),
    ).toEqual({
      Status: 'Open',
      Body: 'hi',
    });
    expect(buildRowValuesFromDraft(props, new Map([['Status', 'x'.repeat(101)]])).ok).toBe(false);
    expect(buildRowValuesFromDraft(props, new Map([['Body', 'y'.repeat(20_001)]])).ok).toBe(false);
  });

  it('returns an object with only expected own enumerable keys', () => {
    const values = okValues(BASE_PROPS, new Map([['Name', 'Safe']]));
    expect(values).toEqual({ Name: 'Safe', Active: false });
    expect(Object.keys(values).sort()).toEqual(['Active', 'Name']);
  });
});

describe('formatDraftInitialValue and renderCellValue with arrays', () => {
  it('formats string arrays for drafts and cells without breaking primitives', () => {
    expect(formatDraftInitialValue(['Todo', 'Urgent'])).toBe('Todo, Urgent');
    expect(formatDraftInitialValue('a')).toBe('a');
    expect(formatDraftInitialValue(3)).toBe('3');
    expect(formatDraftInitialValue(false)).toBe('false');
    expect(formatDraftInitialValue(null)).toBe('');
    expect(renderCellValue(['Todo', 'Urgent'])).toBe('Todo, Urgent');
    expect(renderCellValue('Todo')).toBe('Todo');
    expect(renderCellValue(10)).toBe('10');
  });
});

describe('listRows URL encoding for is_empty and typed filters', () => {
  it('buildRowsQuery encodes is_empty with value param and existing params unchanged', () => {
    const qs = buildRowsQuery({ filterProp: 'Notes', op: 'is_empty', value: '' });
    const sp = new URLSearchParams(qs);
    expect(sp.get('filterProp')).toBe('Notes');
    expect(sp.get('op')).toBe('is_empty');
    expect(sp.get('value')).toBe('');
    expect(buildRowsQuery({ filterProp: 'Notes', op: 'eq', value: '50%_ a b' })).toContain(
      '50%25_',
    );
  });

  it('listRows sends backend-valid query params through fetchImpl for is_empty and date gte', async () => {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = (input) => {
      urls.push(String(input));
      return Promise.resolve(
        new Response(JSON.stringify({ rows: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    };
    const client = createDatabaseClient({ workspaceId: 'ws 1', subject: 'alice', fetchImpl });
    await client.listRows('ds-1', { filterProp: 'Notes', op: 'is_empty', value: '' });
    await client.listRows('ds-1', { filterProp: 'DueDate', op: 'gte', value: '2026-04-15' });
    expect(urls).toHaveLength(2);
    const u0 = new URL(urls[0] ?? '', 'http://localhost');
    expect(u0.pathname).toBe('/v1/workspaces/ws%201/data-sources/ds-1/rows');
    expect(u0.searchParams.get('filterProp')).toBe('Notes');
    expect(u0.searchParams.get('op')).toBe('is_empty');
    expect(u0.searchParams.get('value')).toBe('');
    const u1 = new URL(urls[1] ?? '', 'http://localhost');
    expect(u1.searchParams.get('filterProp')).toBe('DueDate');
    expect(u1.searchParams.get('op')).toBe('gte');
    expect(u1.searchParams.get('value')).toBe('2026-04-15');
    const params: RowFilterParams = { filterProp: 'DueDate', op: 'is_not_empty', value: '' };
    expect(new URLSearchParams(buildRowsQuery(params)).get('value')).toBe('');
  });
});
