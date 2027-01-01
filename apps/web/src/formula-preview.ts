import type { DatabasePropertyDto, DatabaseRowDto } from './database-client.js';
import { formatComputedCellValue } from './number-format.js';

export interface FormulaPreviewRow {
  readonly rowId: string;
  readonly label: string;
  readonly text: string;
  readonly reason: string | null;
}

export interface FormulaPreview {
  readonly column: string;
  readonly rows: readonly FormulaPreviewRow[];
  readonly totalLoaded: number;
}

export interface FormulaPreviewOptions {
  readonly limit?: number;
  readonly locale?: string;
}

function rowLabelFor(row: DatabaseRowDto, columns: readonly DatabasePropertyDto[]): string {
  const titleName = columns.find((column) => column.type === 'title')?.name;
  if (titleName === undefined) return row.id;
  const title = row.values[titleName];
  return typeof title === 'string' && title.trim() !== '' ? title : 'Untitled';
}

export function buildFormulaPreview(
  rows: readonly DatabaseRowDto[],
  columns: readonly DatabasePropertyDto[],
  columnName: string,
  options: FormulaPreviewOptions = {},
): FormulaPreview {
  const limit = options.limit ?? 3;
  const column = columns.find((item) => item.name === columnName);
  const previewRows = rows.slice(0, Math.max(0, limit)).map((row) => {
    const value = Object.hasOwn(row.values, columnName) ? row.values[columnName] : undefined;
    const formatted = formatComputedCellValue('formula', column?.config, value, options.locale);
    return {
      rowId: row.id,
      label: rowLabelFor(row, columns),
      text: formatted.text,
      reason: formatted.reason,
    };
  });
  return { column: columnName, rows: previewRows, totalLoaded: rows.length };
}
