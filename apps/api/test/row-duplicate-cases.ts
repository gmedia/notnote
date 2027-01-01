/**
 * Shared by `database-row-duplicate.test.ts` and by `test-integration/database-rows.integration.ts`,
 * so both stores must copy the same rows in the same way.
 */
export const COPY_PROPS = [
  { name: 'Notes', type: 'text' },
  { name: 'Name', type: 'title' },
  { name: 'Score', type: 'number' },
  { name: 'Done', type: 'checkbox' },
  { name: 'Kind', type: 'select' },
  { name: 'Tags', type: 'multi_select' },
  { name: 'State', type: 'status' },
  { name: 'Day', type: 'date' },
  { name: 'Link', type: 'url' },
  { name: 'Mail', type: 'email' },
  { name: 'Phone', type: 'phone' },
] as const;

/** One value of every type. `Notes` has the text of the title, which must not change there. */
export const COPY_VALUES: Readonly<Record<string, unknown>> = {
  Notes: 'Plan',
  Name: 'Plan',
  Score: -2.5,
  Done: false,
  Kind: 'b',
  Tags: ['y', 'x'],
  State: 'open',
  Day: '2028-02-29',
  Link: 'https://example.com/a?b=c#d',
  Mail: 'a@example.com',
  Phone: '+62 (21) 555-0100',
};

const SUFFIX = ' (copy)';
const a = (count: number): string => 'a'.repeat(count);
const EMOJI = '\u{1F600}';
const FAMILY = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
/** One visible character of 500 units; the limit of 493 is in the middle of a surrogate pair. */
const CROWD = '\u{1F468}' + '\u200D\u{1F468}'.repeat(166);

export const COPY_TITLES: ReadonlyArray<readonly [label: string, title: string, expected: string]> =
  [
    ['a short title', 'Plan', 'Plan (copy)'],
    ['a copy of a copy', 'Plan (copy)', 'Plan (copy) (copy)'],
    ['outer spaces', ' Plan ', ' Plan  (copy)'],
    ['the longest title that is not shortened', a(493), a(493) + SUFFIX],
    ['one character too many', a(494), a(493) + SUFFIX],
    ['the longest title', a(500), a(493) + SUFFIX],
    ['an emoji that still fits', a(491) + EMOJI + 'b', a(491) + EMOJI + SUFFIX],
    ['an emoji at the limit', a(492) + EMOJI, a(492) + SUFFIX],
    ['an emoji of several code points at the limit', a(488) + FAMILY, a(488) + SUFFIX],
    ['a letter with a combining accent at the limit', a(492) + 'e\u0301', a(492) + SUFFIX],
    ['one character above the limit', CROWD, CROWD.slice(0, 492) + SUFFIX],
  ];

const PREFIX = 'Copy of ';

export const COPY_OF_TITLES: ReadonlyArray<
  readonly [label: string, title: string, expected: string]
> = [
  ['a short title', 'Plan', PREFIX + 'Plan'],
  ['a copy of a copy', 'Copy of Plan', PREFIX + 'Copy of Plan'],
  ['outer spaces', ' Plan ', PREFIX + ' Plan '],
  ['the longest title that is not shortened', a(192), PREFIX + a(192)],
  ['one character too many', a(193), PREFIX + a(192)],
  ['the longest title', a(500), PREFIX + a(192)],
  ['an emoji that still fits', a(190) + EMOJI + 'b', PREFIX + a(190) + EMOJI],
  ['an emoji at the limit', a(191) + EMOJI, PREFIX + a(191)],
  ['one character above the limit', CROWD, PREFIX + CROWD.slice(0, 192)],
];

/** One stored value for every type that is no longer valid for it, and one without a column. */
export const COPY_INVALID: ReadonlyArray<readonly [prop: string, value: unknown]> = [
  ['Notes', 5],
  ['Name', a(501)],
  ['Name', null],
  ['Score', '5'],
  ['Done', 'true'],
  ['Kind', ' '],
  ['Tags', ['x', 'x']],
  ['State', ['open']],
  ['Day', '2027-02-29'],
  ['Link', 'ftp://example.com'],
  ['Mail', 'nobody'],
  ['Phone', '12'],
  ['Gone', 'x'],
];

/** Single-row copies still reject an explicitly stored empty title. */
export const COPY_INVALID_EMPTY_TITLE = ['Name', ''] as const;
