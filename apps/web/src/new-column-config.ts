import type { AddColumnType } from './add-column-model.js';
import { rollupFunctionsFor } from './computed-values.js';
import type { RollupFunction } from './computed-values.js';
import type {
  DatabaseItemDto,
  DatabasePropertyConfigDto,
  DatabasePropertyDto,
} from './database-client.js';
import { relationConfigOf } from './relation-model.js';
import type { RelationLimit } from './relation-model.js';

export interface NewColumnConfigDraft {
  readonly relationTargetId: string;
  readonly relationLimit: RelationLimit;
  readonly rollupRelation: string;
  readonly rollupProperty: string;
  readonly rollupFunction: string;
  readonly formulaExpression: string;
}

export const EMPTY_NEW_COLUMN_CONFIG: NewColumnConfigDraft = {
  relationTargetId: '',
  relationLimit: 'many',
  rollupRelation: '',
  rollupProperty: '',
  rollupFunction: '',
  formulaExpression: '',
};

export type NewColumnConfigResult =
  | { readonly ok: true; readonly config: DatabasePropertyConfigDto | null }
  | { readonly ok: false; readonly message: string };

const TARGET_UNSUPPORTED_TYPES: ReadonlySet<string> = new Set(['relation', 'rollup', 'formula']);

function ordered(properties: readonly DatabasePropertyDto[]): readonly DatabasePropertyDto[] {
  return [...properties].sort((a, b) => a.position - b.position);
}

export function rollupRelationColumns(
  columns: readonly DatabasePropertyDto[],
): readonly DatabasePropertyDto[] {
  return ordered(columns.filter((column) => column.type === 'relation'));
}

export function relationTargetIdFor(
  columns: readonly DatabasePropertyDto[],
  relationName: string,
): string | null {
  const column = columns.find((item) => item.name === relationName && item.type === 'relation');
  return column === undefined ? null : (relationConfigOf(column.config)?.dataSourceId ?? null);
}

export function rollupTargetColumns(
  columns: readonly DatabasePropertyDto[],
  databases: readonly DatabaseItemDto[],
  relationName: string,
): readonly DatabasePropertyDto[] {
  const targetId = relationTargetIdFor(columns, relationName);
  if (targetId === null) return [];
  const target = databases.find((database) => database.dataSourceId === targetId);
  if (target === undefined) return [];
  return ordered(target.properties).filter(
    (property) => !TARGET_UNSUPPORTED_TYPES.has(property.type),
  );
}

export function defaultRollupFunction(propertyType: string | undefined): RollupFunction | '' {
  if (propertyType === undefined) return '';
  return rollupFunctionsFor(propertyType)[0] ?? '';
}

export function buildNewColumnConfig(
  type: AddColumnType,
  columns: readonly DatabasePropertyDto[],
  databases: readonly DatabaseItemDto[],
  draft: NewColumnConfigDraft,
): NewColumnConfigResult {
  if (type === 'relation') {
    const target = draft.relationTargetId.trim();
    if (target === '') return { ok: false, message: 'Choose a database to link to' };
    const config: DatabasePropertyConfigDto = {
      dataSourceId: target,
      ...(draft.relationLimit === 'one' ? { limit: 'one' } : {}),
    };
    return { ok: true, config };
  }
  if (type === 'rollup') {
    const relationColumn = columns.find(
      (column) => column.name === draft.rollupRelation && column.type === 'relation',
    );
    if (relationColumn === undefined) return { ok: false, message: 'Choose a relation column' };
    const targetId = relationConfigOf(relationColumn.config)?.dataSourceId;
    if (targetId === undefined) {
      return { ok: false, message: 'The relation column has no linked database' };
    }
    const target = databases.find((database) => database.dataSourceId === targetId);
    if (target === undefined) return { ok: false, message: 'The linked database is not available' };
    const property = target.properties.find((item) => item.name === draft.rollupProperty);
    if (property === undefined) {
      return { ok: false, message: 'Choose a column of the linked database' };
    }
    const allowed = rollupFunctionsFor(property.type);
    const chosen = allowed.find((name) => name === draft.rollupFunction);
    if (chosen === undefined) {
      return { ok: false, message: 'Choose a function that fits the column' };
    }
    return {
      ok: true,
      config: {
        relation: relationColumn.name,
        property: property.name,
        function: chosen,
      },
    };
  }
  if (type === 'formula') {
    const expression = draft.formulaExpression.trim();
    if (expression === '') return { ok: false, message: 'Enter a formula' };
    return { ok: true, config: { expression } };
  }
  return { ok: true, config: null };
}
