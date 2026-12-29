import { NotNoteError } from '@notnote/shared';
import { describe, expect, it } from 'vitest';
import { NOTION_COLUMN_TYPE_MAP, planDatabaseSchema } from '../src/index.js';
import type { DatabaseSchemaPlan, NotionDatabase } from '../src/index.js';

type PropertyFixture = readonly [name: string, type: string];

function makeDatabase(...properties: PropertyFixture[]): NotionDatabase {
  return {
    object: 'database',
    id: 'synthetic-database',
    properties: Object.fromEntries(
      properties.map(([name, type], index) => [
        name,
        { id: `p${index}`, name, type, [type]: { options: [] } },
      ]),
    ),
  };
}

function textProperties(count: number): PropertyFixture[] {
  return Array.from({ length: count }, (_, index): PropertyFixture => [
    `Field ${index + 1}`,
    'rich_text',
  ]);
}

function sourceNames({ columns, skipped }: DatabaseSchemaPlan): string[] {
  return [...columns, ...skipped].map((item) => item.sourceName);
}

function deepFreeze(value: unknown): void {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
}

function captureError(run: () => unknown): NotNoteError {
  try {
    run();
  } catch (error) {
    if (error instanceof NotNoteError) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected the call to throw');
}

describe('NOTION_COLUMN_TYPE_MAP', () => {
  it('maps the 11 supported Notion types to NotNote column types', () => {
    expect(NOTION_COLUMN_TYPE_MAP).toEqual({
      title: 'title',
      rich_text: 'text',
      number: 'number',
      checkbox: 'checkbox',
      select: 'select',
      multi_select: 'multi_select',
      status: 'status',
      date: 'date',
      url: 'url',
      email: 'email',
      phone_number: 'phone',
    });
  });
});

describe('planDatabaseSchema', () => {
  it('plans all supported types with the title first and the rest in source order', () => {
    const plan = planDatabaseSchema(
      makeDatabase(
        ['Notes', 'rich_text'],
        ['Points', 'number'],
        ['Done', 'checkbox'],
        ['Priority', 'select'],
        ['Task', 'title'],
        ['Tags', 'multi_select'],
        ['State', 'status'],
        ['Due', 'date'],
        ['Link', 'url'],
        ['Contact', 'email'],
        ['Mobile', 'phone_number'],
      ),
    );

    expect(plan).toEqual({
      columns: [
        { sourceName: 'Task', name: 'Task', type: 'title' },
        { sourceName: 'Notes', name: 'Notes', type: 'text' },
        { sourceName: 'Points', name: 'Points', type: 'number' },
        { sourceName: 'Done', name: 'Done', type: 'checkbox' },
        { sourceName: 'Priority', name: 'Priority', type: 'select' },
        { sourceName: 'Tags', name: 'Tags', type: 'multi_select' },
        { sourceName: 'State', name: 'State', type: 'status' },
        { sourceName: 'Due', name: 'Due', type: 'date' },
        { sourceName: 'Link', name: 'Link', type: 'url' },
        { sourceName: 'Contact', name: 'Contact', type: 'email' },
        { sourceName: 'Mobile', name: 'Mobile', type: 'phone' },
      ],
      skipped: [],
    });
  });

  it.each([
    'relation',
    'rollup',
    'formula',
    'people',
    'files',
    'created_time',
    'created_by',
    'last_edited_time',
    'last_edited_by',
    'unique_id',
    'hologram',
    'text',
    'phone',
    'toString',
    '',
  ])('skips the unsupported type "%s" with its original name', (notionType) => {
    const plan = planDatabaseSchema(makeDatabase([' Other ', notionType], ['Task', 'title']));

    expect(plan).toEqual({
      columns: [{ sourceName: 'Task', name: 'Task', type: 'title' }],
      skipped: [{ sourceName: ' Other ', notionType, reason: 'unsupported_type' }],
    });
  });

  it('trims column names and keeps the exact source name', () => {
    const { columns, skipped } = planDatabaseSchema(
      makeDatabase([' Task\t', 'title'], ['\n Notes ', 'rich_text']),
    );

    expect(columns).toEqual([
      { sourceName: ' Task\t', name: 'Task', type: 'title' },
      { sourceName: '\n Notes ', name: 'Notes', type: 'text' },
    ]);
    expect(skipped).toEqual([]);
  });

  it.each([
    ['empty', ''],
    ['blank', ' \t '],
    ['101 characters', 'x'.repeat(101)],
    ['a NUL', 'a\0b'],
    ['an unpaired high surrogate', 'a\ud800b'],
    ['an unpaired low surrogate', '\udc00tail'],
    ['a reversed surrogate pair', '\udc00\ud800'],
  ])('rejects a name that is or has %s', (_label, sourceName) => {
    const { skipped } = planDatabaseSchema(makeDatabase(['Task', 'title'], [sourceName, 'number']));
    expect(skipped).toEqual([{ sourceName, notionType: 'number', reason: 'invalid_name' }]);
    expect(planDatabaseSchema(makeDatabase([sourceName, 'title'])).columns).toEqual([
      { sourceName, name: 'Name', type: 'title' },
    ]);
  });

  it('accepts names of 100 characters after trimming and paired surrogates', () => {
    const longest = 'x'.repeat(100);
    const { columns, skipped } = planDatabaseSchema(
      makeDatabase(['Task \u{1f600}', 'title'], [` ${longest} `, 'url'], ['\u{1f680}', 'date']),
    );

    expect(columns.map((column) => column.name)).toEqual(['Task \u{1f600}', longest, '\u{1f680}']);
    expect(skipped).toEqual([]);
  });

  it('keeps the first of several names that are equal after trimming', () => {
    const plan = planDatabaseSchema(
      makeDatabase(
        ['Task', 'title'],
        ['Notes ', 'number'],
        ['Notes', 'rich_text'],
        [' Notes', 'date'],
        ['notes', 'url'],
      ),
    );

    expect(plan).toEqual({
      columns: [
        { sourceName: 'Task', name: 'Task', type: 'title' },
        { sourceName: 'Notes ', name: 'Notes', type: 'number' },
        { sourceName: 'notes', name: 'notes', type: 'url' },
      ],
      skipped: [
        { sourceName: 'Notes', notionType: 'rich_text', reason: 'duplicate_name' },
        { sourceName: ' Notes', notionType: 'date', reason: 'duplicate_name' },
      ],
    });
  });

  it('lets the title keep its name when an earlier property has the same trimmed name', () => {
    const plan = planDatabaseSchema(makeDatabase(['Task ', 'rich_text'], ['Task', 'title']));

    expect(plan).toEqual({
      columns: [{ sourceName: 'Task', name: 'Task', type: 'title' }],
      skipped: [{ sourceName: 'Task ', notionType: 'rich_text', reason: 'duplicate_name' }],
    });
  });

  it('reserves the fallback title name', () => {
    const plan = planDatabaseSchema(makeDatabase(['Name', 'rich_text'], ['  ', 'title']));

    expect(plan).toEqual({
      columns: [{ sourceName: '  ', name: 'Name', type: 'title' }],
      skipped: [{ sourceName: 'Name', notionType: 'rich_text', reason: 'duplicate_name' }],
    });
  });

  it('does not let a skipped property reserve its name', () => {
    const { columns, skipped } = planDatabaseSchema(
      makeDatabase(['Task', 'title'], ['Owner', 'people'], ['Owner ', 'email']),
    );

    expect(columns.at(-1)).toEqual({ sourceName: 'Owner ', name: 'Owner', type: 'email' });
    expect(skipped).toEqual([
      { sourceName: 'Owner', notionType: 'people', reason: 'unsupported_type' },
    ]);
  });

  it('accepts exactly 30 supported properties', () => {
    const { columns, skipped } = planDatabaseSchema(
      makeDatabase(...textProperties(29), ['Task', 'title']),
    );

    expect(columns).toHaveLength(30);
    expect(skipped).toEqual([]);
  });

  it('skips the 31st supported property and still keeps a title listed last', () => {
    const { columns, skipped } = planDatabaseSchema(
      makeDatabase(...textProperties(30), ['Task', 'title']),
    );

    expect(columns.map((column) => column.sourceName)).toEqual([
      'Task',
      ...textProperties(29).map(([name]) => name),
    ]);
    expect(skipped).toEqual([
      { sourceName: 'Field 30', notionType: 'rich_text', reason: 'column_limit' },
    ]);
  });

  it('counts only planned columns and keeps the specific reason after the limit', () => {
    const { columns, skipped } = planDatabaseSchema(
      makeDatabase(
        ['Task', 'title'],
        ['Owner', 'people'],
        ['Task ', 'number'],
        ...textProperties(29),
        ['Total', 'rollup'],
        [' ', 'number'],
        ['Field 1 ', 'number'],
        ['Extra', 'number'],
      ),
    );

    expect(columns).toHaveLength(30);
    expect(skipped).toEqual([
      { sourceName: 'Owner', notionType: 'people', reason: 'unsupported_type' },
      { sourceName: 'Task ', notionType: 'number', reason: 'duplicate_name' },
      { sourceName: 'Total', notionType: 'rollup', reason: 'unsupported_type' },
      { sourceName: ' ', notionType: 'number', reason: 'invalid_name' },
      { sourceName: 'Field 1 ', notionType: 'number', reason: 'duplicate_name' },
      { sourceName: 'Extra', notionType: 'number', reason: 'column_limit' },
    ]);
  });

  it('reports every property exactly once without changing its input', () => {
    const database = makeDatabase(
      ['Files', 'files'],
      ['Notes ', 'rich_text'],
      ['Notes', 'number'],
      ['', 'date'],
      ...textProperties(31),
      ['Task', 'title'],
    );
    const before = structuredClone(database);
    deepFreeze(database);

    const plan = planDatabaseSchema(database);

    expect(sourceNames(plan).sort()).toEqual(Object.keys(before['properties'] ?? {}).sort());
    expect(database).toEqual(before);
    expect(planDatabaseSchema(database)).toEqual(plan);
  });

  it.each([
    ['missing', {}],
    ['null', { properties: null }],
    ['a string', { properties: 'Task' }],
    ['an array', { properties: [{ type: 'title' }] }],
  ])('throws when properties is %s', (_label, database: NotionDatabase) => {
    expect(captureError(() => planDatabaseSchema(database)).code).toBe('invalid_response');
  });

  it.each([
    ['is null', null],
    ['is a string', 'number'],
    ['is an array', ['number']],
    ['has no type', { id: 'p1' }],
    ['has a non-string type', { type: 7 }],
  ])('throws without echoing the name when an entry %s', (_label, entry) => {
    const error = captureError(() =>
      planDatabaseSchema({ properties: { Task: { type: 'title' }, 'Private name': entry } }),
    );

    expect(error.code).toBe('invalid_response');
    expect(error.message).not.toContain('Private name');
  });

  it.each([
    ['no properties', []],
    ['no title', [['Notes', 'rich_text']]],
    [
      'two titles',
      [
        ['Task', 'title'],
        ['Other', 'title'],
      ],
    ],
  ] satisfies [string, PropertyFixture[]][])('throws for a database with %s', (_label, entries) => {
    expect(captureError(() => planDatabaseSchema(makeDatabase(...entries))).code).toBe(
      'invalid_response',
    );
  });
});
