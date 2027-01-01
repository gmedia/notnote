import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FORMULA_FUNCTIONS, FORMULA_FUNCTION_NAMES } from '../src/formula-functions.js';
import {
  applyFormulaSuggestion,
  formulaColumnChoices,
  formulaSuggestions,
  markFormulaError,
} from '../src/formula-editor.js';
import { buildFormulaPreview } from '../src/formula-preview.js';
import { FormulaEditor } from '../src/components/formula-editor.js';
import { FormulaPreview } from '../src/components/formula-preview.js';
import type { DatabasePropertyDto, DatabaseRowDto } from '../src/database-client.js';

const COLUMNS: readonly DatabasePropertyDto[] = [
  { name: 'Name', type: 'title', position: 0 },
  { name: 'Amount', type: 'number', position: 1 },
  { name: 'Due', type: 'date', position: 2 },
  { name: 'Tags', type: 'multi_select', position: 3 },
  { name: 'Links', type: 'relation', position: 4 },
  { name: 'Total', type: 'rollup', position: 5 },
  { name: 'Calc', type: 'formula', position: 6 },
];

const EXPECTED_FUNCTIONS = [
  'abs',
  'ceil',
  'concat',
  'contains',
  'date',
  'dateadd',
  'datebetween',
  'datesubtract',
  'day',
  'empty',
  'floor',
  'format',
  'formatdate',
  'if',
  'ifs',
  'join',
  'length',
  'lower',
  'max',
  'mean',
  'min',
  'month',
  'now',
  'replace',
  'replaceall',
  'round',
  'sqrt',
  'substring',
  'sum',
  'today',
  'tonumber',
  'trim',
  'upper',
  'year',
];

describe('formula help', () => {
  it('lists every function with an example', () => {
    expect([...FORMULA_FUNCTION_NAMES].map((name) => name.toLowerCase()).sort()).toEqual(
      EXPECTED_FUNCTIONS,
    );
    expect(FORMULA_FUNCTIONS).toHaveLength(EXPECTED_FUNCTIONS.length);
    for (const { name, example } of FORMULA_FUNCTIONS) {
      expect(name).not.toBe('');
      expect(example.toLowerCase()).toContain(name.toLowerCase());
      expect(example.length).toBeGreaterThan(name.length);
    }
  });
});

describe('formula suggestions', () => {
  it('offers usable columns without computed or relation columns', () => {
    expect(formulaColumnChoices(COLUMNS).map(({ name }) => name)).toEqual([
      'Name',
      'Amount',
      'Due',
      'Tags',
    ]);
  });

  it('suggests columns inside prop() and inserts prop("Name")', () => {
    const opened = formulaSuggestions('prop("', 6, COLUMNS);
    expect(opened.insideColumn).toBe(true);
    expect(opened.items.map(({ kind, name }) => `${kind}:${name}`)).toEqual([
      'column:Name',
      'column:Amount',
      'column:Due',
      'column:Tags',
    ]);
    expect(
      applyFormulaSuggestion('prop("', 6, { kind: 'column', name: 'Name', detail: '' }),
    ).toEqual({ expression: 'prop("Name")', caret: 12 });
    const filtered = formulaSuggestions('prop("Na', 8, COLUMNS);
    expect(filtered.items.map(({ name }) => name)).toEqual(['Name']);
    expect(
      applyFormulaSuggestion('prop("Na', 8, { kind: 'column', name: 'Name', detail: '' }),
    ).toEqual({ expression: 'prop("Name")', caret: 12 });
    expect(
      applyFormulaSuggestion('prop("Na")', 8, { kind: 'column', name: 'Name', detail: '' }),
    ).toEqual({ expression: 'prop("Name")', caret: 10 });
  });

  it('escapes quotes and backslashes in a column name', () => {
    const name = 'A"B\\C';
    expect(
      applyFormulaSuggestion('prop("', 6, { kind: 'column', name, detail: '' }).expression,
    ).toBe('prop("A\\"B\\\\C")');
  });

  it('suggests functions outside strings and inserts a call', () => {
    const functions = formulaSuggestions('su', 2, []);
    expect(functions.items.map(({ kind, name }) => `${kind}:${name}`)).toEqual([
      'function:substring',
      'function:sum',
    ]);
    expect(applyFormulaSuggestion('su', 2, { kind: 'function', name: 'sum', detail: '' })).toEqual({
      expression: 'sum()',
      caret: 4,
    });
    const next = applyFormulaSuggestion('prop("Amount") * ', 17, {
      kind: 'column',
      name: 'Name',
      detail: '',
    });
    expect(next).toEqual({ expression: 'prop("Amount") * prop("Name")', caret: 29 });
  });

  it('does not suggest inside an ordinary string and matches case-insensitively', () => {
    expect(formulaSuggestions('"Na"', 2, COLUMNS).items).toEqual([]);
    expect(formulaSuggestions('prop("na")', 8, COLUMNS).items.map(({ name }) => name)).toEqual([
      'Name',
    ]);
    expect(formulaSuggestions('SUM', 3, []).items.map(({ name }) => name)).toEqual(['sum']);
  });
});

describe('formula error marks', () => {
  it('marks the character at a position and clamps out-of-range positions', () => {
    expect(markFormulaError('abc', 1)).toEqual({ before: 'a', at: 'b', after: 'c', position: 1 });
    expect(markFormulaError('abc', -5)).toEqual({ before: '', at: 'a', after: 'bc', position: 0 });
    expect(markFormulaError('abc', 99)).toEqual({ before: 'abc', at: '▏', after: '', position: 3 });
    expect(markFormulaError('a\nb', 1).at).toBe('\u21b5');
  });
});

describe('formula preview', () => {
  const columns: readonly DatabasePropertyDto[] = [
    { name: 'Name', type: 'title', position: 0 },
    {
      name: 'Total',
      type: 'formula',
      position: 1,
      config: { expression: 'prop("Amount") * 2' },
    },
  ];
  const rows: readonly DatabaseRowDto[] = [
    {
      id: 'r1',
      pageId: 'p1',
      values: { Name: 'Zero', Total: { type: 'number', value: 0 } },
    },
    {
      id: 'r2',
      pageId: 'p2',
      values: { Name: 'Text', Total: { type: 'text', value: 'hello' } },
    },
    {
      id: 'r3',
      pageId: 'p3',
      values: { Name: 'Broken', Total: { type: 'error', code: 'division_by_zero' } },
    },
    {
      id: 'r4',
      pageId: 'p4',
      values: { Name: 'Fourth', Total: { type: 'number', value: 4 } },
    },
  ];

  it('uses the first three loaded rows and shows their server values and reasons', () => {
    const preview = buildFormulaPreview(rows, columns, 'Total', { locale: 'en-US' });
    expect(preview.column).toBe('Total');
    expect(preview.totalLoaded).toBe(4);
    expect(preview.rows).toEqual([
      { rowId: 'r1', label: 'Zero', text: '0', reason: null },
      { rowId: 'r2', label: 'Text', text: 'hello', reason: null },
      {
        rowId: 'r3',
        label: 'Broken',
        text: 'Error: The formula divided by zero',
        reason: 'The formula divided by zero',
      },
    ]);
    expect(buildFormulaPreview(rows, columns, 'Total').rows).toHaveLength(3);
  });

  it('shows a missing value with a reason and applies a number format when present', () => {
    const missing = buildFormulaPreview(
      [{ id: 'r1', pageId: 'p1', values: { Name: 'No value' } }],
      columns,
      'Total',
      { locale: 'en-US' },
    );
    expect(missing.rows[0]).toEqual({
      rowId: 'r1',
      label: 'No value',
      text: '-',
      reason: 'No value',
    });
    const formattedColumns: readonly DatabasePropertyDto[] = [
      { name: 'Name', type: 'title', position: 0 },
      {
        name: 'Total',
        type: 'formula',
        position: 1,
        config: { expression: '1', format: 'usd' },
      },
    ];
    expect(
      buildFormulaPreview(
        [
          {
            id: 'r1',
            pageId: 'p1',
            values: { Name: 'Money', Total: { type: 'number', value: 12.5 } },
          },
        ],
        formattedColumns,
        'Total',
        { locale: 'en-US' },
      ).rows[0]?.text,
    ).toBe('$12.50');
  });

  it('renders the preview and the editor help and error place', () => {
    const previewHtml = renderToStaticMarkup(
      h(FormulaPreview, { preview: buildFormulaPreview(rows, columns, 'Total') }),
    );
    expect(previewHtml).toContain('Preview of Total');
    expect(previewHtml).toContain('data-testid="formula-preview-row"');
    expect(previewHtml).toContain('Error: The formula divided by zero');
    expect(previewHtml.split('data-testid="formula-preview-row"').length - 1).toBe(3);

    const editorHtml = renderToStaticMarkup(
      h(FormulaEditor, {
        value: 'prop("Missing")',
        onChange: () => {},
        columns: COLUMNS,
        issues: [{ position: 0, message: 'There is no column "Missing".' }],
        label: 'Formula expression',
        testId: 'formula',
      }),
    );
    expect(editorHtml).toContain('aria-invalid="true"');
    expect(editorHtml).toContain('data-testid="formula-issue"');
    expect(editorHtml).toContain('data-position="0"');
    expect(editorHtml).toContain('There is no column');
    expect(editorHtml).toContain('data-testid="formula-help"');
    for (const { name } of FORMULA_FUNCTIONS) expect(editorHtml).toContain(`<code>${name}</code>`);
  });
});
