import { describe, expect, it } from 'vitest';
import { buildUpdateValues, initialEditDrafts } from '../src/row-edit-model.js';
import type { RowEditProperty } from '../src/row-edit-model.js';

const props: readonly RowEditProperty[] = [
  { name: 'Name', type: 'title' },
  { name: 'Score', type: 'number' },
  { name: 'Tags', type: 'multi_select' },
  { name: 'Active', type: 'checkbox' },
  { name: 'Due', type: 'date' },
  { name: 'Notes', type: 'text' },
];

describe('initialEditDrafts', () => {
  it('converts row values into draft strings and booleans without mutating source', () => {
    const values: Record<string, unknown> = {
      Name: 'Alpha',
      Score: 5,
      Tags: ['a', 'b'],
      Active: true,
      Notes: 'hello',
    };
    const snapshot = JSON.stringify(values);
    const drafts = initialEditDrafts({ values }, props);
    expect(drafts.get('Name')).toBe('Alpha');
    expect(drafts.get('Score')).toBe('5');
    expect(drafts.get('Tags')).toBe('a, b');
    expect(drafts.get('Active')).toBe(true);
    expect(drafts.get('Due')).toBe('');
    expect(drafts.get('Notes')).toBe('hello');
    expect(JSON.stringify(values)).toBe(snapshot);
    expect(values['Tags']).toEqual(['a', 'b']);
  });

  it('maps missing, null, false, and non-finite values safely', () => {
    const drafts = initialEditDrafts(
      { values: { Name: null, Score: Number.NaN, Active: false, Tags: 'x, y' } },
      props,
    );
    expect(drafts.get('Name')).toBe('');
    expect(drafts.get('Score')).toBe('');
    expect(drafts.get('Active')).toBe(false);
    expect(drafts.get('Tags')).toBe('x, y');
    expect(drafts.get('Missing')).toBeUndefined();
  });

  it('returns a fresh Map per row', () => {
    const row = { values: { Name: 'A', Active: true } };
    const first = initialEditDrafts(row, props);
    const second = initialEditDrafts(row, props);
    expect(first).not.toBe(second);
    first.set('Name', 'Changed');
    expect(second.get('Name')).toBe('A');
  });
});

describe('buildUpdateValues', () => {
  it('builds complete typed values for non-blank props', () => {
    const drafts = new Map<string, string | boolean>([
      ['Name', 'Alpha'],
      ['Score', '42'],
      ['Tags', 'x, y'],
      ['Active', false],
      ['Due', ''],
      ['Notes', 'note'],
    ]);
    const result = buildUpdateValues(props, drafts);
    expect(result).toEqual({
      ok: true,
      values: { Name: 'Alpha', Score: 42, Tags: ['x', 'y'], Active: false, Notes: 'note' },
    });
  });

  it('includes checkbox false and omits blank optional number and date fields', () => {
    const drafts = new Map<string, string | boolean>([
      ['Name', 'Alpha'],
      ['Score', ''],
      ['Due', '   '],
      ['Active', false],
    ]);
    const result = buildUpdateValues(props, drafts);
    expect(result).toEqual({ ok: true, values: { Name: 'Alpha', Active: false } });
  });

  it('rejects invalid number and blank title', () => {
    const badNumber = buildUpdateValues(
      props,
      new Map<string, string | boolean>([
        ['Name', 'Alpha'],
        ['Score', 'bad'],
      ]),
    );
    expect(badNumber.ok).toBe(false);
    const blankTitle = buildUpdateValues(
      props,
      new Map<string, string | boolean>([
        ['Name', '   '],
        ['Score', '1'],
      ]),
    );
    expect(blankTitle.ok).toBe(false);
  });

  it('ignores stray draft keys not present in props and dedupes multi_select labels', () => {
    const drafts = new Map<string, string | boolean>([
      ['Name', 'Alpha'],
      ['Tags', ' x, y , x, , '],
      ['Stray', 'secret'],
    ]);
    const result = buildUpdateValues(props, drafts);
    expect(result).toEqual({
      ok: true,
      values: { Name: 'Alpha', Tags: ['x', 'y'], Active: false },
    });
    if (!result.ok) return;
    expect(Object.hasOwn(result.values, 'Stray')).toBe(false);
  });

  it('returns a plain object containing only declared properties', () => {
    const drafts = new Map<string, string | boolean>([
      ['Name', ' Alpha '],
      ['Notes', ' note '],
      ['Extra', 'ignored'],
    ]);
    const result = buildUpdateValues(props, drafts);
    expect(result).toEqual({
      ok: true,
      values: { Name: 'Alpha', Notes: ' note ', Active: false },
    });
    if (!result.ok) return;
    expect(Object.getPrototypeOf(result.values)).toBe(Object.prototype);
    expect(Object.hasOwn(result.values, 'Extra')).toBe(false);
  });
});
