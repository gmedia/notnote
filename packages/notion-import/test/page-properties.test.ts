import { NotNoteError } from '@notnote/shared';
import { describe, expect, it } from 'vitest';
import { NOTION_COLUMN_TYPE_MAP, mapPageProperties, planDatabaseSchema } from '../src/index.js';
import type {
  NotionColumnType,
  NotionPage,
  PagePropertyMapping,
  PlannedDatabaseColumn,
} from '../src/index.js';

const PLAIN = {
  bold: false,
  italic: false,
  strikethrough: false,
  underline: false,
  code: false,
  color: 'default',
};

function richText(
  text: string,
  { href = null, ...annotations }: { href?: string | null; [key: string]: unknown } = {},
) {
  return {
    type: 'text',
    text: { content: text, link: href === null ? null : { url: href } },
    annotations: { ...PLAIN, ...annotations },
    plain_text: text,
    href,
  };
}

function option(name: string) {
  return { id: `option-${name}`, name, color: 'red' };
}

function property(type: string, content: unknown) {
  return { id: 'p1', type, [type]: content };
}

function makePage(properties: Record<string, unknown>): NotionPage {
  return { object: 'page', id: 'synthetic-page', properties };
}

function column(notionType: NotionColumnType, sourceName = 'Field'): PlannedDatabaseColumn {
  return { sourceName, name: sourceName.trim(), type: NOTION_COLUMN_TYPE_MAP[notionType] };
}

function mapOne(notionType: NotionColumnType, content: unknown): PagePropertyMapping {
  return mapPageProperties(makePage({ Field: property(notionType, content) }), [
    column(notionType),
  ]);
}

function mapping(expected: {
  values?: [string, unknown][];
  empty?: string[];
  missing?: string[];
  invalid?: unknown[];
  lossy?: unknown[];
}) {
  return {
    values: new Map(expected.values),
    empty: expected.empty ?? [],
    missing: expected.missing ?? [],
    invalid: expected.invalid ?? [],
    lossy: expected.lossy ?? [],
  };
}

function expectInvalid(result: PagePropertyMapping, reason: string): void {
  expect(result).toEqual(
    mapping({ invalid: [{ name: 'Field', reason: expect.stringContaining(reason) }] }),
  );
}

function deepFreeze(value: unknown): void {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
}

const COLUMN_TYPES = Object.keys(NOTION_COLUMN_TYPE_MAP) as NotionColumnType[];

const NORMAL_VALUES: Record<NotionColumnType, readonly [content: unknown, value: unknown]> = {
  title: [[richText(' Launch '), richText('plan ')], 'Launch plan'],
  rich_text: [[richText('one '), richText('two'), richText('three ')], 'one twothree '],
  number: [12.5, 12.5],
  checkbox: [true, true],
  select: [option('High'), 'High'],
  multi_select: [
    [option('b'), option('a')],
    ['b', 'a'],
  ],
  status: [option('In progress'), 'In progress'],
  date: [{ start: '2026-09-15', end: null, time_zone: null }, '2026-09-15'],
  url: ['https://example.com/launch', 'https://example.com/launch'],
  email: ['alex@example.com', 'alex@example.com'],
  phone_number: ['+1 415 555 0123', '+1 415 555 0123'],
};

describe('mapPageProperties', () => {
  it.each(COLUMN_TYPES)('maps a normal %s value without a loss', (notionType) => {
    const [content, value] = NORMAL_VALUES[notionType];
    expect(mapOne(notionType, content)).toEqual(mapping({ values: [['Field', value]] }));
  });

  it.each([
    ['checkbox', false],
    ['number', 0],
  ] as const)('keeps the %s value %s', (notionType, content) => {
    expect(mapOne(notionType, content)).toEqual(mapping({ values: [['Field', content]] }));
  });

  it('keeps blank text that is not a title', () => {
    expect(mapOne('rich_text', [richText('  ')])).toEqual(mapping({ values: [['Field', '  ']] }));
  });

  it.each(COLUMN_TYPES)('reports null as empty for %s', (notionType) => {
    expect(mapOne(notionType, null)).toEqual(mapping({ empty: ['Field'] }));
  });

  it.each([
    ['title', 'an empty array', []],
    ['rich_text', 'an empty array', []],
    ['multi_select', 'an empty array', []],
    ['title', 'an empty part', [richText('')]],
    ['rich_text', 'empty parts', [richText(''), richText('')]],
    ['title', 'blank formatted parts', [richText(' ', { bold: true }), richText('\n\t')]],
    ['url', 'an empty string', ''],
    ['email', 'an empty string', ''],
    ['phone_number', 'an empty string', ''],
  ] as const)('reports %s with %s as empty', (notionType, _label, content) => {
    expect(mapOne(notionType, content)).toEqual(mapping({ empty: ['Field'] }));
  });

  it('reports properties the page does not have, including inherited object members', () => {
    const page = makePage({ Other: property('number', 1) });
    const columns = [column('title', ' Task '), column('rich_text', 'toString')];
    expect(mapPageProperties(page, columns)).toEqual(mapping({ missing: ['Task', 'toString'] }));
  });

  it('reads by the exact source name and stores under the column name', () => {
    const page = makePage({ ' Points ': property('number', 1), Points: property('number', 2) });
    expect(mapPageProperties(page, [column('number', ' Points ')])).toEqual(
      mapping({ values: [['Points', 1]] }),
    );
  });

  it.each([
    ['rich_text', 'title'],
    ['select', 'status'],
    ['number', 'people'],
    ['rich_text', 'text'],
    ['rich_text', 'toString'],
  ] as const)('rejects a %s column when the page has type %s', (notionType, actual) => {
    const page = makePage({ Field: property(actual, null) });
    expectInvalid(mapPageProperties(page, [column(notionType)]), `property type "${actual}"`);
  });

  it.each([
    ['null', null],
    ['a string', 'text'],
    ['an array', [property('number', 1)]],
    ['an object without a type', { number: 1 }],
    ['an object with a non-string type', { type: 7 }],
  ])('rejects a property that is %s', (_label, entry) => {
    expectInvalid(
      mapPageProperties(makePage({ Field: entry }), [column('number')]),
      'property must be an object with a string type',
    );
  });

  it.each(COLUMN_TYPES)('rejects a %s property without its content field', (notionType) => {
    const page = makePage({ Field: { type: notionType } });
    expectInvalid(
      mapPageProperties(page, [column(notionType)]),
      `${NOTION_COLUMN_TYPE_MAP[notionType]} content must`,
    );
  });

  const wrongRichText: [string, unknown][] = [
    ['a string', 'text'],
    ['an object', richText('a')],
    ['a null part', [richText('a'), null]],
    ['a string part', ['a']],
    ['no plain_text', [{ href: null, annotations: PLAIN }]],
    ['a non-string plain_text', [{ ...richText('a'), plain_text: 7 }]],
    ['no href', [{ plain_text: 'a', annotations: PLAIN }]],
    ['a non-string href', [{ ...richText('a'), href: {} }]],
    ['no annotations', [{ plain_text: 'a', href: null }]],
    ['annotations as an array', [{ ...richText('a'), annotations: [] }]],
  ];
  const wrongOption: [string, unknown][] = [
    ['a string', 'High'],
    ['an array', [option('High')]],
    ['no name', { id: 'x' }],
    ['a null name', { name: null }],
  ];

  it.each<[NotionColumnType, string, unknown]>([
    ...wrongRichText.map(([label, value]): [NotionColumnType, string, unknown] => [
      'title',
      label,
      value,
    ]),
    ...wrongRichText.map(([label, value]): [NotionColumnType, string, unknown] => [
      'rich_text',
      label,
      value,
    ]),
    ...wrongOption.map(([label, value]): [NotionColumnType, string, unknown] => [
      'select',
      label,
      value,
    ]),
    ...wrongOption.map(([label, value]): [NotionColumnType, string, unknown] => [
      'status',
      label,
      value,
    ]),
    ['multi_select', 'an object', option('a')],
    ['multi_select', 'a string option', ['a']],
    ['multi_select', 'an option without a name', [option('a'), { id: 'x' }]],
    ['date', 'a string', '2026-09-15'],
    ['date', 'an array', ['2026-09-15']],
    ['date', 'no start', { end: null, time_zone: null }],
    ['date', 'a null start', { start: null, end: null, time_zone: null }],
    ['date', 'a non-string end', { start: '2026-09-15', end: 7, time_zone: null }],
    ['date', 'no time_zone', { start: '2026-09-15', end: null }],
    ['number', 'a string', '1'],
    ['number', 'an empty array', []],
    ['checkbox', 'a string', 'true'],
    ['url', 'an object', {}],
    ['email', 'a number', 1],
    ['phone_number', 'a number', 123],
  ])('rejects %s content with the wrong shape: %s', (notionType, _label, content) => {
    expectInvalid(
      mapOne(notionType, content),
      `${NOTION_COLUMN_TYPE_MAP[notionType]} content must`,
    );
  });

  it.each([
    ['title', [richText('x'.repeat(501), { bold: true })], 'title must be 1..500'],
    ['rich_text', [richText('a\0b')], 'text must be at most 20000'],
    ['number', Number.NaN, 'number value must be finite'],
    ['select', option(' '), 'select label must be 1..100'],
    ['multi_select', [option('a'), option('a ')], 'Duplicate option labels'],
    [
      'date',
      { start: '2026-02-30', end: '2026-03-01', time_zone: null },
      'date must be a valid calendar date',
    ],
    ['url', 'ftp://example.com', 'url must use http: or https:'],
    ['email', 'alex', 'email must contain one @'],
    ['phone_number', '12a', 'phone may only contain'],
  ] as const)(
    'reports the reason and no loss when a %s value is rejected',
    (notionType, content, reason) => {
      expectInvalid(mapOne(notionType, content), reason);
    },
  );

  it.each([
    ['an end', '2026-09-15', '2026-09-18', ['date_end']],
    ['a time', '2026-09-15T23:30:00.000-07:00', null, ['date_time']],
    [
      'a time and an end',
      '2026-09-15T09:00:00.000Z',
      '2026-09-15T10:00:00.000Z',
      ['date_end', 'date_time'],
    ],
    ['a time only on the end', '2026-09-15', '2026-09-16T10:00:00Z', ['date_end', 'date_time']],
  ])('keeps the start day and reports a date with %s', (_label, start, end, losses) => {
    expect(mapOne('date', { start, end, time_zone: null })).toEqual(
      mapping({
        values: [['Field', '2026-09-15']],
        lossy: losses.map((loss) => ({ name: 'Field', loss })),
      }),
    );
  });

  it.each(
    (['title', 'rich_text'] as const).flatMap((notionType) =>
      [
        { href: 'https://example.com' },
        { bold: true },
        { italic: true },
        { strikethrough: true },
        { underline: true },
        { code: true },
        { color: 'red_background' },
      ].map((formatting) => [notionType, formatting] as const),
    ),
  )('reports one formatting loss for %s with %o', (notionType, formatting) => {
    const parts = [richText('a'), richText('b', formatting), richText('c', formatting)];
    expect(mapOne(notionType, parts)).toEqual(
      mapping({
        values: [['Field', 'abc']],
        lossy: [{ name: 'Field', loss: 'text_formatting' }],
      }),
    );
  });

  it('maps a page with the plan of its database and reports every column once', () => {
    const schema: [string, string][] = [
      [' Notes ', 'rich_text'],
      ['Points', 'number'],
      ['Done', 'checkbox'],
      ['Task', 'title'],
      ['Tags', 'multi_select'],
      ['Due', 'date'],
      ['Link', 'url'],
      ['Contact', 'email'],
      ['Owner', 'people'],
    ];
    const { columns } = planDatabaseSchema({
      properties: Object.fromEntries(schema.map(([name, type]) => [name, property(type, {})])),
    });
    const page = makePage({
      Owner: property('people', []),
      Contact: property('email', 'not an address'),
      Due: property('date', {
        start: '2026-09-15T09:00:00Z',
        end: '2026-09-16T09:00:00Z',
        time_zone: null,
      }),
      Tags: property('multi_select', []),
      Task: property('title', [richText('Launch', { bold: true })]),
      Done: property('checkbox', false),
      Points: property('rich_text', [richText('5')]),
      ' Notes ': property('rich_text', [richText('Ready')]),
    });
    const before = structuredClone(page);
    deepFreeze(page);
    deepFreeze(columns);

    const result = mapPageProperties(page, columns);

    expect(result).toEqual(
      mapping({
        values: [
          ['Task', 'Launch'],
          ['Notes', 'Ready'],
          ['Done', false],
          ['Due', '2026-09-15'],
        ],
        empty: ['Tags'],
        missing: ['Link'],
        invalid: [
          { name: 'Points', reason: 'property type "rich_text" does not match the number column' },
          { name: 'Contact', reason: expect.stringContaining('email must') },
        ],
        lossy: [
          { name: 'Task', loss: 'text_formatting' },
          { name: 'Due', loss: 'date_end' },
          { name: 'Due', loss: 'date_time' },
        ],
      }),
    );
    expect(
      [
        ...result.values.keys(),
        ...result.empty,
        ...result.missing,
        ...result.invalid.map(({ name }) => name),
      ].sort(),
    ).toEqual(columns.map(({ name }) => name).sort());
    expect(page).toEqual(before);
    expect(mapPageProperties(page, columns)).toEqual(result);
  });

  it.each([
    ['missing', {}],
    ['null', { properties: null }],
    ['a string', { properties: 'Task' }],
    ['an array', { properties: [] }],
  ])('throws invalid_response when properties is %s', (_label, page: NotionPage) => {
    const run = () => mapPageProperties(page, []);
    expect(run).toThrow(NotNoteError);
    expect(run).toThrow(expect.objectContaining({ code: 'invalid_response' }));
  });
});
