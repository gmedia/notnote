import { describe, expect, it } from 'vitest';
import type { DatabaseItemDto, DatabasePropertyDto } from '../src/database-client.js';
import {
  EMPTY_NEW_COLUMN_CONFIG,
  buildNewColumnConfig,
  defaultRollupFunction,
  rollupRelationColumns,
  rollupTargetColumns,
} from '../src/new-column-config.js';

const PROPERTIES: readonly DatabasePropertyDto[] = [
  { name: 'Name', type: 'title', position: 0 },
  { name: 'Amount', type: 'number', position: 1 },
  { name: 'Done', type: 'checkbox', position: 2 },
  { name: 'Links', type: 'relation', position: 3, config: { dataSourceId: 'invoices' } },
  { name: 'Total', type: 'rollup', position: 4 },
];

const DATABASES: readonly DatabaseItemDto[] = [
  { id: 'db1', dataSourceId: 'customers', title: 'Customers', properties: PROPERTIES },
  {
    id: 'db2',
    dataSourceId: 'invoices',
    title: 'Invoices',
    properties: [
      { name: 'Name', type: 'title', position: 0 },
      { name: 'Amount', type: 'number', position: 1 },
      { name: 'Done', type: 'checkbox', position: 2 },
      { name: 'Issued', type: 'date', position: 3 },
      { name: 'Link', type: 'relation', position: 4 },
      { name: 'Calc', type: 'formula', position: 5 },
    ],
  },
];

describe('new column config', () => {
  it('builds relation configs with an optional limit', () => {
    const draft = { ...EMPTY_NEW_COLUMN_CONFIG, relationTargetId: 'invoices' };
    expect(buildNewColumnConfig('relation', PROPERTIES, DATABASES, draft)).toEqual({
      ok: true,
      config: { dataSourceId: 'invoices' },
    });
    expect(
      buildNewColumnConfig('relation', PROPERTIES, DATABASES, {
        ...draft,
        relationLimit: 'one',
      }),
    ).toEqual({ ok: true, config: { dataSourceId: 'invoices', limit: 'one' } });
    expect(
      buildNewColumnConfig('relation', PROPERTIES, DATABASES, EMPTY_NEW_COLUMN_CONFIG),
    ).toEqual({ ok: false, message: 'Choose a database to link to' });
  });

  it('finds relation columns and target columns without computed ones', () => {
    expect(rollupRelationColumns(PROPERTIES).map((column) => column.name)).toEqual(['Links']);
    expect(
      rollupTargetColumns(PROPERTIES, DATABASES, 'Links').map((column) => column.name),
    ).toEqual(['Name', 'Amount', 'Done', 'Issued']);
  });

  it('chooses a function that fits the target type', () => {
    expect(defaultRollupFunction('number')).toBe('count');
    expect(defaultRollupFunction('relation')).toBe('');
    const base = {
      ...EMPTY_NEW_COLUMN_CONFIG,
      rollupRelation: 'Links',
      rollupProperty: 'Amount',
    };
    expect(
      buildNewColumnConfig('rollup', PROPERTIES, DATABASES, { ...base, rollupFunction: 'sum' }),
    ).toEqual({
      ok: true,
      config: { relation: 'Links', property: 'Amount', function: 'sum' },
    });
    expect(
      buildNewColumnConfig('rollup', PROPERTIES, DATABASES, {
        ...base,
        rollupFunction: 'percent_checked',
      }),
    ).toEqual({ ok: false, message: 'Choose a function that fits the column' });
    expect(
      buildNewColumnConfig('rollup', PROPERTIES, DATABASES, {
        ...EMPTY_NEW_COLUMN_CONFIG,
        rollupRelation: 'Missing',
      }),
    ).toEqual({ ok: false, message: 'Choose a relation column' });
  });

  it('requires a formula expression and omits config for other types', () => {
    expect(
      buildNewColumnConfig('formula', PROPERTIES, DATABASES, {
        ...EMPTY_NEW_COLUMN_CONFIG,
        formulaExpression: ' prop("Amount") * 2 ',
      }),
    ).toEqual({ ok: true, config: { expression: 'prop("Amount") * 2' } });
    expect(buildNewColumnConfig('formula', PROPERTIES, DATABASES, EMPTY_NEW_COLUMN_CONFIG)).toEqual(
      { ok: false, message: 'Enter a formula' },
    );
    expect(buildNewColumnConfig('text', PROPERTIES, DATABASES, EMPTY_NEW_COLUMN_CONFIG)).toEqual({
      ok: true,
      config: null,
    });
  });
});
