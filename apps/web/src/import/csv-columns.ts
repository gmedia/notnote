import type { AddColumnType } from '../add-column-model.js';

const CSV_COLUMN_TYPES: readonly string[] = [
  'title',
  'text',
  'number',
  'checkbox',
  'select',
  'multi_select',
  'status',
  'date',
  'url',
  'email',
  'phone',
];

function isCsvColumnType(type: string): type is AddColumnType {
  return CSV_COLUMN_TYPES.includes(type);
}

export interface PlannedColumnInput {
  readonly name: string;
  readonly type: string;
}

export interface ColumnTypeFallback {
  readonly name: string;
  readonly sourceType: string;
}

export interface DatabasePropertiesPlan {
  readonly properties: Array<{ name: string; type: AddColumnType }>;
  readonly fallbacks: readonly ColumnTypeFallback[];
}

/** Column types that the database API and the table UI both support. */
export function mapCsvColumnType(type: string): AddColumnType {
  return isCsvColumnType(type) ? type : 'text';
}

/**
 * Builds the `properties` body for `POST /databases` from planned CSV columns.
 *
 * The API requires 1..30 unique names and exactly one `title` column. Types it does not support
 * become `text`, and are listed once per column name in `fallbacks` so the caller can report each
 * once. Names keep the exact spelling `planCsvTable` produced, because row values use them as keys.
 */
export function planDatabaseProperties(
  columns: readonly PlannedColumnInput[],
): DatabasePropertiesPlan {
  const seen = new Set<string>();
  const unique: PlannedColumnInput[] = [];
  for (const column of columns) {
    if (seen.has(column.name)) continue;
    seen.add(column.name);
    unique.push(column);
  }

  let titleIndex = unique.findIndex((column) => mapCsvColumnType(column.type) === 'title');
  if (titleIndex < 0) titleIndex = 0;

  const fallbackNames = new Set<string>();
  const fallbacks: ColumnTypeFallback[] = [];
  const properties = unique.map((column, index) => {
    const mapped = mapCsvColumnType(column.type);
    if (mapped === 'text' && column.type !== 'text' && !fallbackNames.has(column.name)) {
      fallbackNames.add(column.name);
      fallbacks.push({ name: column.name, sourceType: column.type });
    }
    const type: AddColumnType =
      index === titleIndex ? 'title' : mapped === 'title' ? 'text' : mapped;
    return { name: column.name, type };
  });

  return { properties, fallbacks };
}
