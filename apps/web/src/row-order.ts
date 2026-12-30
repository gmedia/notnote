import type { DatabaseRowDto } from './database-client.js';
import type { RowsSource } from './rows-source.js';

export function hasSort({ params, view, query }: RowsSource): boolean {
  if (view !== undefined) return view.config.sorts.length > 0;
  if (query !== undefined) return query.sorts.length > 0;
  return (params?.sortProp ?? '') !== '';
}

/** Without a sort, the server orders rows by their random ID. This keeps new rows at the end. */
export function keepRowOrder(
  loaded: readonly DatabaseRowDto[],
  shown: readonly DatabaseRowDto[],
): readonly DatabaseRowDto[] {
  const places = new Map(shown.map((row, index) => [row.id, index] as const));
  const placeOf = (row: DatabaseRowDto): number => places.get(row.id) ?? shown.length;
  return [...loaded].sort((a, b) => placeOf(a) - placeOf(b));
}
