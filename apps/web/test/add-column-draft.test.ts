import { describe, expect, it } from 'vitest';
import {
  AddColumnDraftStore,
  EMPTY_ADD_COLUMN_DRAFT,
  isBlankAddColumnDraft,
} from '../src/add-column-draft.js';
import type { AddColumnDraft } from '../src/add-column-draft.js';
import { EMPTY_NEW_COLUMN_CONFIG } from '../src/new-column-config.js';

function formulaDraft(name: string, expression: string): AddColumnDraft {
  return {
    name,
    type: 'formula',
    config: { ...EMPTY_NEW_COLUMN_CONFIG, formulaExpression: expression },
  };
}

describe('AddColumnDraftStore', () => {
  it('returns the empty draft for an unknown scope', () => {
    const store = new AddColumnDraftStore();
    expect(store.get('scope-a')).toEqual(EMPTY_ADD_COLUMN_DRAFT);
  });

  it('keeps drafts separate for each database, workspace and user scope', () => {
    const store = new AddColumnDraftStore();
    const first = formulaDraft('Total', 'prop("Price") * prop("Count")');
    const second = formulaDraft('Other', 'prop("Name")');
    store.set('["alice","ws1","ds1"]', first);
    store.set('["alice","ws1","ds2"]', second);
    store.set('["bob","ws1","ds1"]', second);
    expect(store.get('["alice","ws1","ds1"]')).toEqual(first);
    expect(store.get('["alice","ws1","ds2"]')).toEqual(second);
    expect(store.get('["bob","ws1","ds1"]')).toEqual(second);
    expect(store.get('["alice","ws2","ds1"]')).toEqual(EMPTY_ADD_COLUMN_DRAFT);
  });

  it('clears one scope without touching another', () => {
    const store = new AddColumnDraftStore();
    store.set('a', formulaDraft('A', '1'));
    store.set('b', formulaDraft('B', '2'));
    store.clear('a');
    expect(store.get('a')).toEqual(EMPTY_ADD_COLUMN_DRAFT);
    expect(store.get('b')).toEqual(formulaDraft('B', '2'));
  });

  it('removes a scope when the draft becomes blank again', () => {
    const store = new AddColumnDraftStore();
    const draft = formulaDraft('Temp', '1');
    store.set('a', draft);
    expect(isBlankAddColumnDraft(draft)).toBe(false);
    store.set('a', EMPTY_ADD_COLUMN_DRAFT);
    expect(store.get('a')).toEqual(EMPTY_ADD_COLUMN_DRAFT);
  });

  it('clears only the submitted draft revision and keeps a newer draft', () => {
    const store = new AddColumnDraftStore();
    const submittedDraft = formulaDraft('First', '1');
    const newerDraft = formulaDraft('Second', '2');
    store.set('a', submittedDraft);
    const submitted = store.beginSubmit('a');
    expect(store.isPending('a')).toBe(true);
    store.set('a', newerDraft);
    expect(store.clearIfRevision('a', submitted.revision)).toBe(false);
    expect(store.get('a')).toEqual(newerDraft);
    store.finishSubmit('a', submitted.token);
    expect(store.isPending('a')).toBe(false);
  });

  it('clears the draft when it did not change while the request was pending', () => {
    const store = new AddColumnDraftStore();
    store.set('a', formulaDraft('First', '1'));
    const submitted = store.beginSubmit('a');
    expect(store.clearIfRevision('a', submitted.revision)).toBe(true);
    expect(store.get('a')).toEqual(EMPTY_ADD_COLUMN_DRAFT);
    store.finishSubmit('a', submitted.token);
    expect(store.isPending('a')).toBe(false);
  });

  it('keeps pending state per scope and ignores a late older submission', () => {
    const store = new AddColumnDraftStore();
    const first = store.beginSubmit('a');
    const second = store.beginSubmit('a');
    store.beginSubmit('b');
    store.finishSubmit('a', first.token);
    expect(store.isPending('a')).toBe(true);
    expect(store.isPending('b')).toBe(true);
    store.finishSubmit('a', second.token);
    expect(store.isPending('a')).toBe(false);
    expect(store.isPending('b')).toBe(true);
  });
});
