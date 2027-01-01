import { describe, expect, it } from 'vitest';
import {
  cellDraftOf,
  cellLink,
  columnOptions,
  draftText,
  emptyRowValues,
  readCellDraft,
  searchOptions,
} from '../src/cell-value.js';

const read = (type: string, text: string, stored?: unknown) =>
  readCellDraft({ name: 'Field', type }, { text, labels: [] }, stored);
const readLabels = (type: string, labels: readonly string[], stored?: unknown) =>
  readCellDraft({ name: 'Field', type }, { text: '', labels }, stored);

describe('readCellDraft', () => {
  it.each([
    ['title', ' New ', 'New'],
    ['text', 'a\nb', 'a\nb'],
    ['number', ' 1e3 ', 1000],
    ['date', '2026-02-28', '2026-02-28'],
    ['url', 'https://example.com/a', 'https://example.com/a'],
    ['email', 'a@example.com', 'a@example.com'],
    ['phone', '+62 (812) 3456', '+62 (812) 3456'],
  ])('reads a %s', (type, text, value) => {
    expect(read(type, text)).toEqual({ ok: true, value, isChanged: true });
  });

  it.each([
    ['title', ' ', 'must not be empty'],
    ['title', 'x'.repeat(501), 'at most 500 characters'],
    ['number', '12abc', 'must be a finite number'],
    ['number', '12345678901234567890', 'too many digits'],
    ['date', '2026-02-30', 'must be a complete date'],
    ['url', 'javascript:alert(1)', 'starts with http:// or https://'],
    ['url', 'mailto:a@example.com', 'starts with http:// or https://'],
    ['email', 'not-an-email', 'must be an email address'],
    ['phone', '12ab', 'must be a phone number'],
  ])('refuses %s %j', (type, text, message) => {
    const result = read(type, text, type === 'title' ? 'Old' : undefined);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain(message);
  });

  it('removes a value with an empty draft and does not send what did not change', () => {
    expect(read('text', '', 'old')).toEqual({ ok: true, value: null, isChanged: true });
    expect(read('number', ' ', 3)).toEqual({ ok: true, value: null, isChanged: true });
    expect(read('number', ' ')).toMatchObject({ ok: true, isChanged: false });
    expect(read('number', '3.0', 3)).toMatchObject({ ok: true, isChanged: false });
    expect(read('title', '')).toMatchObject({ ok: true, isChanged: false });
    expect(read('email', 'old broken value', 'old broken value')).toMatchObject({
      isChanged: false,
    });
  });

  it('writes only visible relation IDs and keeps hidden links in the shown value', () => {
    const stored = { items: [{ rowId: 'r1', title: 'One' }], hiddenCount: 2 };
    const column = { name: 'Links', type: 'relation', config: { dataSourceId: 'ds' } };
    const links = [{ rowId: 'r2', title: 'Two' }];
    expect(readCellDraft(column, { text: '', labels: [], links }, stored)).toEqual({
      ok: true,
      value: ['r2'],
      isChanged: true,
      shownValue: { items: links, hiddenCount: 2 },
    });
    expect(
      readCellDraft(
        column,
        { text: '', labels: [], links: [{ rowId: 'r1', title: 'One' }] },
        stored,
      ),
    ).toEqual({ ok: true, value: stored, isChanged: false });
  });

  it('reads options, also with a comma in them', () => {
    expect(readLabels('select', ['a, b'])).toEqual({ ok: true, value: 'a, b', isChanged: true });
    expect(readLabels('multi_select', ['a', 'b'], ['a'])).toMatchObject({ value: ['a', 'b'] });
    expect(readLabels('status', [], 'Open')).toEqual({ ok: true, value: null, isChanged: true });
    expect(readLabels('multi_select', ['a'], ['a'])).toMatchObject({ isChanged: false });
    const many = Array.from({ length: 21 }, (_, index) => `option ${index}`);
    expect(readLabels('multi_select', many)).toMatchObject({ ok: false });
    expect(readLabels('select', ['x'.repeat(200)])).toMatchObject({ ok: true });
    expect(readLabels('select', ['x'.repeat(201)])).toMatchObject({ ok: false });
  });
});

it('turns a stored value into a draft and a text', () => {
  expect(cellDraftOf({ name: 'A', type: 'number' }, 3)).toEqual({ text: '3', labels: [] });
  const tags = cellDraftOf({ name: 'A', type: 'multi_select' }, ['x', 'y']);
  expect(tags).toEqual({ text: '', labels: ['x', 'y'] });
  expect(draftText({ ...tags, text: 'z' })).toBe('x, y, z');
});

it.each([
  ['url', 'https://example.com/', 'https://example.com/'],
  ['url', 'javascript:alert(1)', null],
  ['url', 'mailto:a@example.com', null],
  ['email', 'a@example.com', 'mailto:a@example.com'],
  ['email', 'a@example.com?bcc=b', 'mailto:a@example.com%3Fbcc%3Db'],
  ['email', 'a%40b@example.com', 'mailto:a%2540b@example.com'],
  ['phone', '+62 (812) 3456', 'tel:+628123456'],
  ['phone', '1', null],
  ['text', 'https://example.com/', null],
])('links the %s %s', (type, value, href) => {
  expect(cellLink(type, value)).toBe(href);
});

it('lists the used options and offers the typed text as a new one', () => {
  const rows = [{ values: { Tag: ['red', 'blue'] } }, { values: { Tag: 'dark red' } }];
  const options = columnOptions(rows, 'Tag', ['red', 'green']);
  expect(options).toEqual(['blue', 'dark red', 'green', 'red']);
  expect(searchOptions(options, ' RED ').map(({ label }) => label)).toEqual([
    'dark red',
    'red',
    'RED',
  ]);
  expect(searchOptions(options, 'red')).toEqual([
    { label: 'red', isNew: false },
    { label: 'dark red', isNew: false },
  ]);
  expect(searchOptions(options, '')).toHaveLength(4);
});

it('gives a new row only its checkboxes', () => {
  const columns = [
    { name: 'Name', type: 'title' },
    { name: 'Done', type: 'checkbox' },
  ];
  expect(emptyRowValues(columns)).toEqual({ Done: false });
});
