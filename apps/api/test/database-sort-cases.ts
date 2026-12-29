/**
 * Cases shared by `database-sort.test.ts` (SQL text and in-memory order) and by
 * `test-integration/database-rows.integration.ts` (real rows), so both stores are held to one order.
 */
export type SortCaseRow = {
  readonly key: string;
  /** Left out when the row does not have the sorted property. */
  readonly value?: unknown;
  /** The API rejects this value, so a test has to store it directly. */
  readonly raw?: true;
};
export type SortCase = {
  readonly type: string;
  /** `ORDER BY` expressions with the property name bound as `$3`. */
  readonly sql: { readonly asc: string; readonly desc: string };
  readonly rows: readonly SortCaseRow[];
  /** Row keys in order; the keys of one group are tied and follow the ascending row ID. */
  readonly expected: {
    readonly asc: readonly (readonly string[])[];
    readonly desc: readonly (readonly string[])[];
  };
};

const plainText = { asc: '(r.values ->> $3) ASC', desc: '(r.values ->> $3) DESC' };

function guarded(jsonType: string, value: string): SortCase['sql'] {
  const sql = `CASE WHEN jsonb_typeof(r.values -> $3) = '${jsonType}' THEN ${value} END`;
  return { asc: sql + ' ASC NULLS LAST', desc: sql + ' DESC NULLS LAST' };
}

/** `low` twice, `mid` and `high` once, plus one row for each way to have no usable value. */
function typedCase(
  type: string,
  sql: SortCase['sql'],
  [low, mid, high]: readonly [unknown, unknown, unknown],
  wrongTypes: readonly unknown[],
): SortCase {
  const wrong = wrongTypes.map(
    (value, i) => ({ key: 'wrong' + String(i), value, raw: true }) as const,
  );
  const unusable = ['missing', 'empty', 'null', ...wrong.map((row) => row.key)];
  return {
    type,
    sql,
    rows: [
      { key: 'missing' },
      { key: 'high', value: high },
      { key: 'low1', value: low },
      { key: 'empty', value: '', raw: true },
      ...wrong,
      { key: 'mid', value: mid },
      { key: 'null', value: null, raw: true },
      { key: 'low2', value: low },
    ],
    expected: {
      asc: [['low1', 'low2'], ['mid'], ['high'], unusable],
      desc: [['high'], ['mid'], ['low1', 'low2'], unusable],
    },
  };
}

const stringCase = (
  type: string,
  values: readonly [string, string, string],
  wrongTypes: readonly unknown[],
): SortCase =>
  typedCase(type, guarded('string', "NULLIF((r.values ->> $3), '')"), values, wrongTypes);

export const SORT_CASES: readonly SortCase[] = [
  {
    type: 'title',
    sql: plainText,
    rows: [
      { key: 'missing' },
      { key: 'high', value: 'pear' },
      { key: 'low1', value: 'apple' },
      { key: 'low2', value: 'apple' },
    ],
    expected: {
      asc: [['low1', 'low2'], ['high'], ['missing']],
      desc: [['missing'], ['high'], ['low1', 'low2']],
    },
  },
  {
    type: 'text',
    sql: plainText,
    rows: [
      { key: 'high', value: 'pear' },
      { key: 'missing1' },
      { key: 'low', value: 'apple' },
      { key: 'empty', value: '' },
      { key: 'missing2' },
    ],
    expected: {
      asc: [['empty'], ['low'], ['high'], ['missing1', 'missing2']],
      desc: [['missing1', 'missing2'], ['high'], ['low'], ['empty']],
    },
  },
  typedCase('number', guarded('number', '(r.values ->> $3)::numeric'), [-3, 2, 10], ['5', [1]]),
  {
    type: 'checkbox',
    sql: guarded('boolean', '(r.values ->> $3)::boolean'),
    rows: [
      { key: 'on1', value: true },
      { key: 'missing' },
      { key: 'off1', value: false },
      { key: 'empty', value: '', raw: true },
      { key: 'on2', value: true },
      { key: 'wrong1', value: 'true', raw: true },
      { key: 'wrong2', value: 0, raw: true },
      { key: 'off2', value: false },
    ],
    expected: {
      asc: [
        ['off1', 'off2'],
        ['on1', 'on2'],
        ['missing', 'empty', 'wrong1', 'wrong2'],
      ],
      desc: [
        ['on1', 'on2'],
        ['off1', 'off2'],
        ['missing', 'empty', 'wrong1', 'wrong2'],
      ],
    },
  },
  typedCase(
    'date',
    guarded('string', "substring((r.values ->> $3) from '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')"),
    ['2025-12-31', '2026-02-28', '2026-10-01'],
    [20260101, ['2026-01-01'], '2026-1-5', 'soon', '2026-01-01T00:00:00Z'],
  ),
  stringCase('select', ['blue', 'green', 'red'], [7, ['green']]),
  stringCase('status', ['doing', 'done', 'todo'], [true, { name: 'done' }]),
  stringCase(
    'url',
    ['https://a.example/x', 'https://b.example/x', 'https://c.example/x'],
    [false, ['https://b.example/x']],
  ),
  stringCase('email', ['ana@example.com', 'budi@example.com', 'citra@example.com'], [1, {}]),
  stringCase('phone', ['0811000001', '0811000002', '0812000000'], [811000001, [811000002]]),
];
