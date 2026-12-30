export const LAYOUT_PROPS = [
  { name: 'T', type: 'title' },
  { name: 'Stage', type: 'select' },
  { name: 'State', type: 'status' },
  { name: 'Done', type: 'checkbox' },
  { name: 'Tags', type: 'multi_select' },
  { name: 'Notes', type: 'text' },
  { name: 'Score', type: 'number' },
] as const;

export const FULL_BOARD = {
  type: 'board',
  groupBy: 'Stage',
  hidden: ['Notes', 'Stage'],
  widths: { T: 1000, Stage: 60, Notes: 240 },
  wrap: true,
} as const;

/** The same board after a rename of `Stage` to `Phase`. */
export const RENAMED_BOARD = {
  ...FULL_BOARD,
  groupBy: 'Phase',
  hidden: ['Notes', 'Phase'],
  widths: { T: 1000, Phase: 60, Notes: 240 },
};

export const VALID_LAYOUTS: readonly object[] = [
  { type: 'table' },
  { type: 'list' },
  { type: 'board', groupBy: 'Stage' },
  { type: 'board', groupBy: 'State' },
  { type: 'board', groupBy: 'Done' },
  { type: 'table', hidden: [], widths: {}, wrap: false },
  FULL_BOARD,
];

/**
 * A layout that must be refused in a request, and what is answered when it is stored anyway. Both
 * stores must agree, so the unit and the Postgres integration test share this list.
 */
export const INVALID_LAYOUTS: readonly (readonly [layout: unknown, answer: object])[] = [
  [null, { type: 'table' }],
  ['board', { type: 'table' }],
  [[], { type: 'table' }],
  [{}, { type: 'table' }],
  [{ type: 'calendar' }, { type: 'table' }],
  [{ type: 'Board', groupBy: 'Stage' }, { type: 'table' }],
  [{ type: 'table', extra: 1 }, { type: 'table' }],
  [
    { type: 'board', wrap: true },
    { type: 'table', wrap: true },
  ],
  [
    { type: 'board', groupBy: 'Gone', hidden: ['Notes'] },
    { type: 'table', hidden: ['Notes'] },
  ],
  ...['T', 'Tags', 'Notes', 'Score', 'stage', 7, null, ['Stage']].map(
    (groupBy) => [{ type: 'board', groupBy }, { type: 'table' }] as const,
  ),
  [{ type: 'table', groupBy: 'Stage' }, { type: 'table' }],
  [{ type: 'list', groupBy: 'Stage' }, { type: 'list' }],
  [{ type: 'table', hidden: 'Notes' }, { type: 'table' }],
  [
    { type: 'table', hidden: ['Notes', 'Gone', 'T', 3, null, 'Notes', 'Done'] },
    { type: 'table', hidden: ['Notes', 'Done'] },
  ],
  [
    { type: 'list', hidden: ['T'] },
    { type: 'list', hidden: [] },
  ],
  [
    { type: 'table', hidden: ['Notes', 'Notes'] },
    { type: 'table', hidden: ['Notes'] },
  ],
  [{ type: 'table', widths: [100] }, { type: 'table' }],
  [
    { type: 'table', widths: { T: 59, Stage: 1001, State: 99.5, Done: '99', Gone: 99, Notes: 99 } },
    { type: 'table', widths: { Notes: 99 } },
  ],
  [{ type: 'table', wrap: 'yes' }, { type: 'table' }],
];
