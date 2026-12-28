import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import type { PropertyId } from '@notnote/shared';
import { FILTER_OPERATORS, compileView } from '../src/index';
import type { FilterOperator, ViewConfig, ViewFilter, ViewSort } from '../src/index';

const pid = (value: string): PropertyId => value as PropertyId;
const NUMERIC_CMP_OPS = ['gt', 'gte', 'lt', 'lte'] as const;
const TEXT_MATCH_OPS = ['contains', 'not_contains', 'starts_with', 'ends_with'] as const;
const DATE_CMP_OPS = ['before', 'after'] as const;
const EQ_NEQ_OPS = ['eq', 'neq'] as const;

function makeView(overrides: Partial<ViewConfig> = {}): ViewConfig {
  return {
    filters: overrides.filters ?? [],
    sorts: overrides.sorts ?? [],
    ...(overrides.groupBy !== undefined ? { groupBy: overrides.groupBy } : {}),
    ...(overrides.search !== undefined ? { search: overrides.search } : {}),
  };
}

function filterOf(operator: FilterOperator, value?: unknown, propertyId = 'prop'): ViewFilter {
  return value === undefined
    ? { propertyId: pid(propertyId), operator }
    : { propertyId: pid(propertyId), operator, value };
}

function expectContiguousPlaceholders(sql: string, parameterCount: number): void {
  const tokens = sql.match(/\$(\d+)/g) ?? [];
  const numbers = new Set(tokens.map((token) => Number.parseInt(token.slice(1), 10)));
  expect(numbers.size).toBe(parameterCount);
  expect(Math.max(0, ...numbers)).toBe(parameterCount);
  for (let index = 1; index <= parameterCount; index += 1) {
    expect(numbers.has(index)).toBe(true);
  }
}

function expectBalancedParens(sql: string): void {
  let depth = 0;
  for (const ch of sql) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    expect(depth).toBeGreaterThanOrEqual(0);
  }
  expect(depth).toBe(0);
}

function expectInvalidView(input: unknown): NotNoteError {
  let thrown: unknown;
  try {
    compileView(input as ViewConfig);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(NotNoteError);
  const error = thrown as NotNoteError;
  expect(error).not.toBeInstanceOf(TypeError);
  expect(error.code).toBe('invalid_view_config');
  expect(typeof error.message).toBe('string');
  expect(error.message.length).toBeGreaterThan(0);
  return error;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

type CanonicalCase = readonly [
  filter: ViewFilter,
  innerSql: string,
  parameters: readonly unknown[],
];

describe('compileView canonical SQL per operator', () => {
  const cases: readonly CanonicalCase[] = [
    [filterOf('eq', 'hello', 'p_eq_str'), '((values ->> $1) = $2)', ['p_eq_str', 'hello']],
    [filterOf('eq', '', 'p_eq_empty'), '((values ->> $1) = $2)', ['p_eq_empty', '']],
    [
      filterOf('neq', 'hi', 'p_neq_str'),
      '((values ->> $1) IS DISTINCT FROM $2)',
      ['p_neq_str', 'hi'],
    ],
    [
      filterOf('neq', '', 'p_neq_empty'),
      '((values ->> $1) IS DISTINCT FROM $2)',
      ['p_neq_empty', ''],
    ],
    [
      filterOf('eq', 42.5, 'p_eq_num'),
      "(jsonb_typeof(values -> $1) = 'number' AND (values ->> $1)::numeric = $2)",
      ['p_eq_num', 42.5],
    ],
    [
      filterOf('neq', 0, 'p_neq_num'),
      "(jsonb_typeof(values -> $1) = 'number' AND (values ->> $1)::numeric <> $2)",
      ['p_neq_num', 0],
    ],
    [
      filterOf('eq', true, 'p_eq_bool_t'),
      "(jsonb_typeof(values -> $1) = 'boolean' AND (values ->> $1) = $2)",
      ['p_eq_bool_t', 'true'],
    ],
    [
      filterOf('eq', false, 'p_eq_bool_f'),
      "(jsonb_typeof(values -> $1) = 'boolean' AND (values ->> $1) = $2)",
      ['p_eq_bool_f', 'false'],
    ],
    [
      filterOf('neq', true, 'p_neq_bool'),
      "(jsonb_typeof(values -> $1) = 'boolean' AND (values ->> $1) <> $2)",
      ['p_neq_bool', 'true'],
    ],
    [
      filterOf('gt', 10, 'p_gt'),
      "(jsonb_typeof(values -> $1) = 'number' AND (values ->> $1)::numeric > $2)",
      ['p_gt', 10],
    ],
    [
      filterOf('gte', -3, 'p_gte'),
      "(jsonb_typeof(values -> $1) = 'number' AND (values ->> $1)::numeric >= $2)",
      ['p_gte', -3],
    ],
    [
      filterOf('lt', 100, 'p_lt'),
      "(jsonb_typeof(values -> $1) = 'number' AND (values ->> $1)::numeric < $2)",
      ['p_lt', 100],
    ],
    [
      filterOf('lte', 0.25, 'p_lte'),
      "(jsonb_typeof(values -> $1) = 'number' AND (values ->> $1)::numeric <= $2)",
      ['p_lte', 0.25],
    ],
    [
      filterOf('before', '2026-02-01', 'p_before'),
      '((values ->> $1) < $2)',
      ['p_before', '2026-02-01'],
    ],
    [
      filterOf('after', '2026-02-01', 'p_after'),
      '((values ->> $1) > $2)',
      ['p_after', '2026-02-01'],
    ],
    [
      filterOf('contains', 'Abc', 'p_contains'),
      "(position(lower($2) in lower(coalesce(values ->> $1, ''))) > 0)",
      ['p_contains', 'Abc'],
    ],
    [
      filterOf('not_contains', 'Abc', 'p_ncontains'),
      "(position(lower($2) in lower(coalesce(values ->> $1, ''))) = 0)",
      ['p_ncontains', 'Abc'],
    ],
    [
      filterOf('starts_with', 'Ab', 'p_starts'),
      "(left(lower(coalesce(values ->> $1, '')), char_length($2)) = lower($2))",
      ['p_starts', 'Ab'],
    ],
    [
      filterOf('ends_with', 'Yz', 'p_ends'),
      "(right(lower(coalesce(values ->> $1, '')), char_length($2)) = lower($2))",
      ['p_ends', 'Yz'],
    ],
    [
      filterOf('is_empty', undefined, 'p_empty'),
      "((values ->> $1) IS NULL OR (values ->> $1) = '')",
      ['p_empty'],
    ],
    [
      filterOf('is_not_empty', undefined, 'p_nempty'),
      "((values ->> $1) IS NOT NULL AND (values ->> $1) <> '')",
      ['p_nempty'],
    ],
    [
      filterOf('within', [1, 9], 'p_within'),
      "(jsonb_typeof(values -> $1) = 'number' AND (values ->> $1)::numeric >= $2 AND (values ->> $1)::numeric <= $3)",
      ['p_within', 1, 9],
    ],
    [
      filterOf('within', [5, 5], 'p_within_eq'),
      "(jsonb_typeof(values -> $1) = 'number' AND (values ->> $1)::numeric >= $2 AND (values ->> $1)::numeric <= $3)",
      ['p_within_eq', 5, 5],
    ],
  ];

  for (const [filter, innerSql, parameters] of cases) {
    it(`compiles ${filter.operator} case ${String(filter.propertyId)} with exact sql and parameters`, () => {
      const result = compileView(makeView({ filters: [filter] }));
      expect(result.sql).toBe(`WHERE ${innerSql}`);
      expect(result.parameters).toEqual(parameters);
      expectContiguousPlaceholders(result.sql, result.parameters.length);
      expectBalancedParens(result.sql);
    });
  }

  it('covers every one of the 15 FILTER_OPERATORS', () => {
    expect(FILTER_OPERATORS).toHaveLength(15);
    const valueFor = (op: FilterOperator): unknown => {
      if (op === 'within') return [1, 2];
      if ((NUMERIC_CMP_OPS as readonly string[]).includes(op)) return 5;
      return 'v';
    };
    for (const op of FILTER_OPERATORS) {
      const filter =
        op === 'is_empty' || op === 'is_not_empty' ? filterOf(op) : filterOf(op, valueFor(op));
      const result = compileView(makeView({ filters: [filter] }));
      expect(result.sql.startsWith('WHERE (')).toBe(true);
      expectBalancedParens(result.sql);
      expectContiguousPlaceholders(result.sql, result.parameters.length);
    }
  });
});

describe('compileView structure, search, groupBy and sorts', () => {
  it('compiles empty filters and empty sorts to WHERE TRUE with empty parameters', () => {
    const result = compileView({ filters: [], sorts: [] });
    expect(result).toEqual({ sql: 'WHERE TRUE', parameters: [] });
    expectContiguousPlaceholders(result.sql, 0);
  });

  it('compiles search alone and search combined with filters', () => {
    expect(compileView(makeView({ search: 'needle' }))).toEqual({
      sql: 'WHERE (position(lower($1) in lower(values::text)) > 0)',
      parameters: ['needle'],
    });
    const combined = compileView(
      makeView({
        filters: [filterOf('eq', 'open', 'status'), filterOf('contains', 'x', 'title')],
        search: 'needle',
      }),
    );
    expect(combined.sql).toBe(
      "WHERE ((values ->> $1) = $2) AND (position(lower($4) in lower(coalesce(values ->> $3, ''))) > 0) AND (position(lower($5) in lower(values::text)) > 0)",
    );
    expect(combined.parameters).toEqual(['status', 'open', 'title', 'x', 'needle']);
    expectContiguousPlaceholders(combined.sql, combined.parameters.length);
    expectBalancedParens(combined.sql);
  });

  it('treats blank or whitespace search as no search predicate but bounds search length first', () => {
    for (const search of ['', '   ', '\t\n  ']) {
      expect(compileView(makeView({ search }))).toEqual({ sql: 'WHERE TRUE', parameters: [] });
    }
    const maxSearch = 'a'.repeat(500);
    expect(compileView(makeView({ search: maxSearch })).parameters).toEqual([maxSearch]);
    const padded = '  keep spaces  ';
    expect(compileView(makeView({ search: padded })).parameters).toEqual([padded]);
  });

  it('compiles groupBy alone and groupBy combined with sorts (group sort first ASC)', () => {
    expect(compileView(makeView({ groupBy: 'grp' }))).toEqual({
      sql: 'WHERE TRUE ORDER BY (values ->> $1) ASC',
      parameters: ['grp'],
    });
    const sorts: ViewSort[] = [
      { propertyId: pid('s1'), direction: 'desc' },
      { propertyId: pid('s2'), direction: 'asc' },
    ];
    expect(compileView(makeView({ sorts }))).toEqual({
      sql: 'WHERE TRUE ORDER BY (values ->> $1) DESC, (values ->> $2) ASC',
      parameters: ['s1', 's2'],
    });
    const combined = compileView(
      makeView({
        filters: [filterOf('after', '2026-01-01', 'due')],
        sorts,
        groupBy: 'grp',
      }),
    );
    expect(combined).toEqual({
      sql: 'WHERE ((values ->> $1) > $2) ORDER BY (values ->> $3) ASC, (values ->> $4) DESC, (values ->> $5) ASC',
      parameters: ['due', '2026-01-01', 'grp', 's1', 's2'],
    });
    expectContiguousPlaceholders(combined.sql, combined.parameters.length);
    expectBalancedParens(combined.sql);
  });

  it('binds original untrimmed propertyId and groupBy strings consistently', () => {
    const propertyId = '  padded.prop  ';
    const groupBy = ' group ';
    const result = compileView(
      makeView({
        filters: [filterOf('is_not_empty', undefined, propertyId)],
        groupBy: pid(groupBy),
      }),
    );
    expect(result).toEqual({
      sql: "WHERE ((values ->> $1) IS NOT NULL AND (values ->> $1) <> '') ORDER BY (values ->> $2) ASC",
      parameters: [propertyId, groupBy],
    });
  });

  it('ignores value on is_empty and is_not_empty even when provided (one key parameter only)', () => {
    for (const value of ['ignored', '', null, 0, false, { nested: [1] }]) {
      for (const operator of ['is_empty', 'is_not_empty'] as const) {
        const result = compileView(
          makeView({
            filters: [
              { propertyId: pid('p_empty'), operator, ...(value !== undefined ? { value } : {}) },
            ],
          }),
        );
        expect(result.parameters).toEqual(['p_empty']);
        expect(result.parameters).toHaveLength(1);
        expect(result.sql).toBe(
          operator === 'is_empty'
            ? "WHERE ((values ->> $1) IS NULL OR (values ->> $1) = '')"
            : "WHERE ((values ->> $1) IS NOT NULL AND (values ->> $1) <> '')",
        );
        expectContiguousPlaceholders(result.sql, 1);
      }
    }
  });

  it('compiles a multi-clause complex query with contiguous $1..$N matching parameters.length', () => {
    const result = compileView(
      makeView({
        filters: [
          filterOf('eq', 'active', 'p_eq'),
          filterOf('gte', 10, 'p_num'),
          filterOf('starts_with', 'ab', 'p_sw'),
          filterOf('is_empty', undefined, 'p_empty'),
          filterOf('within', [1, 9], 'p_range'),
          filterOf('ends_with', 'z', 'p_ew'),
          filterOf('neq', false, 'p_bool_neq'),
        ],
        search: 'needle',
        groupBy: pid('grp'),
        sorts: [
          { propertyId: pid('s1'), direction: 'desc' },
          { propertyId: pid('s2'), direction: 'asc' },
        ],
      }),
    );
    expect(result.parameters).toEqual([
      'p_eq',
      'active',
      'p_num',
      10,
      'p_sw',
      'ab',
      'p_empty',
      'p_range',
      1,
      9,
      'p_ew',
      'z',
      'p_bool_neq',
      'false',
      'needle',
      'grp',
      's1',
      's2',
    ]);
    const n = result.parameters.length;
    expect(n).toBe(18);
    expectContiguousPlaceholders(result.sql, n);
    expectBalancedParens(result.sql);
    expect(result.sql.startsWith('WHERE ')).toBe(true);
    expect(result.sql).not.toContain('WHERE TRUE');
  });
});

describe('compileView parameterization and injection safety', () => {
  const dangerousStrings = ["a' OR '1'='1", '100%', '_abc'];

  for (const dangerous of dangerousStrings) {
    it(`never interpolates dangerous string ${JSON.stringify(dangerous)} into sql`, () => {
      for (const operator of [...EQ_NEQ_OPS, ...TEXT_MATCH_OPS, ...DATE_CMP_OPS]) {
        const result = compileView(makeView({ filters: [filterOf(operator, dangerous, 'title')] }));
        expect(result.sql.includes(dangerous)).toBe(false);
        expect(result.parameters).toContain(dangerous);
        expect(result.parameters).toContain('title');
        expect(result.sql.toLowerCase().includes('like')).toBe(false);
        expectBalancedParens(result.sql);
        expectContiguousPlaceholders(result.sql, result.parameters.length);
      }
    });
  }

  it('never interpolates hostile propertyId, groupBy, sort propertyId, or search into sql', () => {
    const hostileProp = "p') OR '1'='1' --";
    const hostileGroup = 'g ASC; DROP TABLE rows; --';
    const hostileSort = 's) DESC NULLS FIRST --';
    const hostileSearch = "x' OR true -- 100% _abc";
    const result = compileView(
      makeView({
        filters: [filterOf('contains', '100%', hostileProp)],
        groupBy: pid(hostileGroup),
        sorts: [{ propertyId: pid(hostileSort), direction: 'asc' }],
        search: hostileSearch,
      }),
    );
    for (const userString of [hostileProp, hostileGroup, hostileSort, hostileSearch]) {
      expect(result.sql.includes(userString)).toBe(false);
      expect(result.parameters).toContain(userString);
    }
    expect(result.parameters).toContain('100%');
    expect(result.sql.includes('100%')).toBe(false);
    expect(result.sql.includes('%')).toBe(false);
    expect(result.sql.toLowerCase().includes('like')).toBe(false);
    expect(result.sql.includes('DROP TABLE')).toBe(false);
    expectBalancedParens(result.sql);
    expectContiguousPlaceholders(result.sql, result.parameters.length);
  });

  it('emits direction and comparison operators only as allowlisted literals', () => {
    const result = compileView(
      makeView({
        filters: [
          filterOf('gt', 1, 'a'),
          filterOf('gte', 2, 'b'),
          filterOf('lt', 3, 'c'),
          filterOf('lte', 4, 'd'),
        ],
        sorts: [
          { propertyId: pid('x'), direction: 'desc' },
          { propertyId: pid('y'), direction: 'asc' },
        ],
      }),
    );
    expect(result.sql).toContain('::numeric > $');
    expect(result.sql).toContain('::numeric >= $');
    expect(result.sql).toContain('::numeric < $');
    expect(result.sql).toContain('::numeric <= $');
    expect(result.sql.endsWith('ORDER BY (values ->> $9) DESC, (values ->> $10) ASC')).toBe(true);
    expectContiguousPlaceholders(result.sql, result.parameters.length);
  });
});

describe('compileView boundary values', () => {
  it('accepts exact upper length limits and rejects one character beyond', () => {
    const id200 = 'a'.repeat(200);
    expect(
      compileView(
        makeView({
          filters: [filterOf('eq', 'a'.repeat(2000), id200)],
          groupBy: pid(id200),
        }),
      ).parameters[0],
    ).toBe(id200);
    expectInvalidView(makeView({ filters: [filterOf('eq', 'a'.repeat(2001), 'p')] }));
    for (const operator of [...EQ_NEQ_OPS, ...TEXT_MATCH_OPS]) {
      expect(
        compileView(makeView({ filters: [filterOf(operator, 'a'.repeat(2000))] })),
      ).toBeTruthy();
    }
    for (const operator of DATE_CMP_OPS) {
      expect(compileView(makeView({ filters: [filterOf(operator, 'a'.repeat(64))] }))).toBeTruthy();
      expect(compileView(makeView({ filters: [filterOf(operator, 'a')] }))).toBeTruthy();
    }
    expect(compileView(makeView({ groupBy: pid(id200) })).parameters).toEqual([id200]);
  });

  it('allows single-space values where length >= 1 and padded IDs within 200 chars', () => {
    for (const operator of [...TEXT_MATCH_OPS, ...DATE_CMP_OPS]) {
      expect(compileView(makeView({ filters: [filterOf(operator, ' ')] })).parameters).toHaveLength(
        2,
      );
    }
    const paddedId = ` ${'a'.repeat(198)} `;
    expect(paddedId).toHaveLength(200);
    expect(
      compileView(makeView({ filters: [filterOf('is_empty', undefined, paddedId)] })).parameters,
    ).toEqual([paddedId]);
  });
});

describe('compileView invalid input validation', () => {
  it('rejects non-object config values', () => {
    for (const input of [null, undefined, 0, 42, 'config', true, [], () => null]) {
      expectInvalidView(input);
    }
  });

  it('rejects missing or non-array filters and sorts', () => {
    expectInvalidView({ sorts: [] });
    expectInvalidView({ filters: [] });
    for (const bad of [undefined, null, 'x', 1, {}, true]) {
      expectInvalidView({ filters: bad, sorts: [] });
      expectInvalidView({ filters: [], sorts: bad });
    }
  });

  it('rejects non-object entries inside filters and sorts', () => {
    for (const entry of [null, undefined, 'x', 5, [], true]) {
      expectInvalidView({ filters: [entry], sorts: [] });
      expectInvalidView({ filters: [], sorts: [entry] });
    }
  });

  it('rejects invalid filter and sort propertyId values', () => {
    const badIds: readonly unknown[] = [
      undefined,
      null,
      '',
      '   ',
      '\t\n',
      'a'.repeat(201),
      123,
      {},
      ['p'],
      true,
    ];
    for (const badId of badIds) {
      expectInvalidView({
        filters: [{ propertyId: badId, operator: 'is_empty' }],
        sorts: [],
      });
      expectInvalidView({
        filters: [],
        sorts: [{ propertyId: badId, direction: 'asc' }],
      });
    }
  });

  it('rejects operators outside FILTER_OPERATORS via runtime Set check', () => {
    for (const op of [
      undefined,
      null,
      '',
      'EQ',
      'eq ',
      'like',
      'in',
      'nin',
      'unknown',
      5,
      {},
      ['eq'],
    ]) {
      expectInvalidView({ filters: [{ propertyId: 'p', operator: op, value: 'v' }], sorts: [] });
    }
  });

  it('rejects invalid sort directions and never interpolates them', () => {
    for (const direction of [
      undefined,
      null,
      '',
      'ASC',
      'DESC',
      'asc ',
      'up',
      1,
      0,
      {},
      'desc; DROP TABLE rows',
    ]) {
      expectInvalidView({ filters: [], sorts: [{ propertyId: 'p', direction }] });
    }
  });

  it('rejects invalid optional groupBy values', () => {
    for (const groupBy of ['', '   ', 'a'.repeat(201), null, 123, {}, []]) {
      expectInvalidView({ filters: [], sorts: [], groupBy });
    }
  });

  it('rejects invalid optional search values including over-500 whitespace strings', () => {
    for (const search of [null, 123, true, {}, [], 'a'.repeat(501), ' '.repeat(501)]) {
      expectInvalidView({ filters: [], sorts: [], search });
    }
  });

  it('rejects undefined or missing value on all 13 non-empty-check operators', () => {
    const nonValueOperators = FILTER_OPERATORS.filter(
      (op) => op !== 'is_empty' && op !== 'is_not_empty',
    );
    expect(nonValueOperators).toHaveLength(13);
    for (const operator of nonValueOperators) {
      expectInvalidView(makeView({ filters: [filterOf(operator, undefined, 'p')] }));
      expectInvalidView(makeView({ filters: [{ propertyId: pid('p'), operator }] }));
    }
  });

  it('rejects invalid eq/neq value types including null, non-finite numbers, objects and symbols', () => {
    const invalidValues: readonly unknown[] = [
      null,
      NaN,
      Infinity,
      -Infinity,
      {},
      [1, 2],
      () => 1,
      'a'.repeat(2001),
      Symbol('nope'),
      10n,
    ];
    for (const operator of EQ_NEQ_OPS) {
      for (const value of invalidValues) {
        expectInvalidView(makeView({ filters: [filterOf(operator, value, 'p')] }));
      }
    }
  });

  it('rejects non-finite or non-number values for gt/gte/lt/lte', () => {
    for (const operator of NUMERIC_CMP_OPS) {
      for (const value of [null, '5', true, NaN, Infinity, -Infinity, {}, [5]]) {
        expectInvalidView(makeView({ filters: [filterOf(operator, value, 'p')] }));
      }
    }
  });

  it('rejects out-of-range values for before/after and text match operators', () => {
    for (const operator of DATE_CMP_OPS) {
      for (const value of [null, 123, '', 'a'.repeat(65), {}]) {
        expectInvalidView(makeView({ filters: [filterOf(operator, value, 'p')] }));
      }
    }
    for (const operator of TEXT_MATCH_OPS) {
      for (const value of [null, 5, '', 'a'.repeat(2001), false]) {
        expectInvalidView(makeView({ filters: [filterOf(operator, value, 'p')] }));
      }
    }
  });

  it('rejects malformed within ranges', () => {
    const invalidRanges: readonly unknown[] = [
      null,
      '1,2',
      5,
      {},
      [],
      [1],
      [1, 2, 3],
      ['1', 2],
      [1, '2'],
      [null, 2],
      [1, null],
      [true, 2],
      [NaN, 2],
      [1, NaN],
      [Infinity, 2],
      [1, -Infinity],
      [2, 1],
    ];
    for (const value of invalidRanges) {
      expectInvalidView(makeView({ filters: [filterOf('within', value, 'p')] }));
    }
  });

  it('uses concise non-leaking error messages that never echo user input', () => {
    const sentinelOp = 'sentinel_op_secret_9f8e';
    const sentinelDir = 'sentinel_dir_secret_7d6c';
    const sentinelSearch = 'sentinel_search_secret_5b4a';
    const messages = [
      expectInvalidView(
        makeView({
          filters: [{ propertyId: pid('p'), operator: sentinelOp as FilterOperator, value: 1 }],
        }),
      ).message,
      expectInvalidView({
        filters: [],
        sorts: [{ propertyId: pid('p'), direction: sentinelDir as 'asc' }],
      }).message,
      expectInvalidView(makeView({ search: `${sentinelSearch}_${'a'.repeat(600)}` })).message,
    ];
    for (const message of messages) {
      for (const sentinel of [sentinelOp, sentinelDir, sentinelSearch]) {
        expect(message.includes(sentinel)).toBe(false);
      }
    }
  });
});

describe('compileView purity and frozen inputs', () => {
  it('accepts deeply frozen config, filters, sorts and value arrays and returns identical repeat outputs', () => {
    const config = deepFreeze(
      makeView({
        filters: [
          filterOf('within', [1, 10], 'p_range'),
          filterOf('is_empty', undefined, 'p_empty'),
          filterOf('contains', 'abc', 'p_text'),
        ],
        sorts: [{ propertyId: pid('s1'), direction: 'desc' }],
        groupBy: pid('grp'),
        search: 'needle',
      }),
    );
    const first = compileView(config);
    const second = compileView(config);
    expect(second).toEqual(first);
    expect(second.sql).toBe(first.sql);
    expect(first.parameters).not.toBe(second.parameters);
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.filters)).toBe(true);
    expect(Object.isFrozen(config.sorts)).toBe(true);
    const firstFilter = config.filters[0];
    expect(firstFilter && Object.isFrozen(firstFilter)).toBe(true);
    expectContiguousPlaceholders(first.sql, first.parameters.length);
  });

  it('never mutates non-frozen inputs either', () => {
    const config: ViewConfig = {
      filters: [filterOf('within', [2, 8], 'n'), filterOf('eq', 'x', 't')],
      sorts: [{ propertyId: pid('n'), direction: 'asc' }],
      groupBy: pid('t'),
      search: 'q',
    };
    const before = JSON.stringify(config);
    compileView(config);
    expect(JSON.stringify(config)).toBe(before);
  });
});
