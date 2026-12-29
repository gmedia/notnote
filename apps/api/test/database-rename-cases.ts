export type RenameCase = {
  readonly from: string;
  readonly body: unknown;
  readonly status: number;
  /** The new name for `200`, otherwise the error code. */
  readonly result: string;
};

export const RENAME_START = 'Old name';

const to = (from: string, name: string, result = name): RenameCase => ({
  from,
  body: { name },
  status: 200,
  result,
});
const fail = (from: string, body: unknown, status: number, result: string): RenameCase => ({
  from,
  body,
  status,
  result,
});

/**
 * Run in order against a data source with the columns `T`, `Old name`, `N` and `Taken`. Both stores
 * must give the same answers, so the unit and the Postgres integration test share this list.
 */
export const RENAME_CASES: readonly RenameCase[] = [
  to('Old name', 'Two  words'),
  to('Two  words', 'a/b'),
  to('a/b', '100%'),
  to('100%', '%2F'),
  to('%2F', 'Rocket \u{1F680}'),
  to('Rocket \u{1F680}', 'status'),
  to('status', 'Status'),
  to('Status', 'taken'),
  to('taken', 'it\'s {"q"} \\ $1'),
  to('it\'s {"q"} \\ $1', '  Trimmed  ', 'Trimmed'),
  to('Trimmed', 'Trimmed'),
  to('Trimmed', ' Trimmed ', 'Trimmed'),
  to('Trimmed', 'x'.repeat(100)),
  to('x'.repeat(100), 'Last'),
  fail('Last', { name: 'Taken' }, 409, 'property_name_conflict'),
  fail('Last', { name: ' T ' }, 409, 'property_name_conflict'),
  fail('Old name', { name: 'New' }, 404, 'property_not_found'),
  fail('last', { name: 'New' }, 404, 'property_not_found'),
  fail(' Last', { name: 'New' }, 404, 'property_not_found'),
  fail('Gone', { name: 'Gone' }, 404, 'property_not_found'),
  fail('Gone', { name: 'Taken' }, 404, 'property_not_found'),
  fail('nul\0', { name: 'New' }, 404, 'property_not_found'),
  ...[
    null,
    'New',
    ['New'],
    {},
    { title: 'New' },
    { name: 'New', type: 'text' },
    { name: null },
    { name: 7 },
    { name: '' },
    { name: '   ' },
    { name: 'x'.repeat(101) },
    { name: 'nul\0' },
    { name: 'bad\ud800' },
  ].map((body) => fail('Last', body, 400, 'invalid_body')),
];
