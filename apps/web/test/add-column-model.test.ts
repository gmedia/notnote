import { describe, expect, it } from 'vitest';
import { ADD_COLUMN_TYPES, validateNewColumnDraft } from '../src/add-column-model.js';

const failure = (message: string) => ({ ok: false, message });

describe('validateNewColumnDraft', () => {
  it('returns the trimmed name and the type', () => {
    expect(validateNewColumnDraft(' Status ', 'text', ['Name'], ['title'])).toEqual({
      ok: true,
      name: 'Status',
      type: 'text',
    });
  });

  it('accepts each of the 11 editable types', () => {
    expect(ADD_COLUMN_TYPES).toHaveLength(11);
    for (const type of ADD_COLUMN_TYPES) {
      expect(validateNewColumnDraft('Extra', type, [], [])).toEqual({
        ok: true,
        name: 'Extra',
        type,
      });
    }
  });

  it('rejects blank names and names longer than 100 characters', () => {
    expect(validateNewColumnDraft('  ', 'text', [], [])).toEqual(
      failure('Column name is required'),
    );
    expect(validateNewColumnDraft('a'.repeat(100), 'text', [], []).ok).toBe(true);
    expect(validateNewColumnDraft('a'.repeat(101), 'text', [], [])).toEqual(
      failure('Column name must be at most 100 characters'),
    );
  });

  it('rejects a duplicate name after trimming both sides', () => {
    const expected = failure('Column name already exists');
    expect(validateNewColumnDraft(' Status ', 'text', ['Status'], ['text'])).toEqual(expected);
    expect(validateNewColumnDraft('Status', 'text', [' Status '], ['text'])).toEqual(expected);
    expect(validateNewColumnDraft('status', 'text', ['Status'], ['text']).ok).toBe(true);
  });

  it('allows a title column only when none exists', () => {
    expect(validateNewColumnDraft('Heading', 'title', ['Name'], ['title'])).toEqual(
      failure('Database already has a title column'),
    );
    expect(validateNewColumnDraft('Heading', 'title', ['Score'], ['number']).ok).toBe(true);
  });

  it('rejects types outside the editable list', () => {
    for (const type of ['formula', 'relation', '']) {
      expect(validateNewColumnDraft('Total', type, [], [])).toEqual(failure('Unknown column type'));
    }
  });

  it('does not mutate its inputs', () => {
    const names = Object.freeze([' Name ']);
    const types = Object.freeze(['title']);
    validateNewColumnDraft(' Status ', 'status', names, types);
    expect(names).toEqual([' Name ']);
    expect(types).toEqual(['title']);
  });
});
