import { NotNoteError } from '@notnote/shared';
import { firstTitleProperty, isPlainObject, validateRowValues } from './database-rows.js';
import type { RowValues, ValidatedRowValues } from './database-rows.js';
import { isUuid } from './repository.js';

export const MAX_DUPLICATE_ROWS = 100;
export const DUPLICATE_ROWS_LIMIT_MESSAGE = `Cannot duplicate more than ${MAX_DUPLICATE_ROWS} rows in one call`;
export const DUPLICATE_ROW_TITLE_PREFIX = 'Copy of ';
export const MAX_DUPLICATE_ROW_TITLE_LENGTH = 200;

/** Checks the body of the bulk row duplicate endpoint and returns its deduplicated row IDs. */
export function parseDuplicateRowsBody(body: unknown): string[] {
  if (!isPlainObject(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'rowIds')) {
    throw new NotNoteError('invalid_body', 'Body must be an object with only rowIds');
  }
  const list: unknown = body['rowIds'];
  if (!Array.isArray(list) || list.length < 1) {
    throw new NotNoteError('invalid_body', 'rowIds must be a non-empty array');
  }
  if (list.length > MAX_DUPLICATE_ROWS) {
    throw new NotNoteError('invalid_body', DUPLICATE_ROWS_LIMIT_MESSAGE);
  }
  return normalizeDuplicateRowIds(list);
}

/** Validates row IDs and keeps the first occurrence of each lowercase UUID in order. */
export function normalizeDuplicateRowIds(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const value of values) {
    if (!isUuid(value)) throw new NotNoteError('invalid_body', 'Row ID must be a valid UUID');
    const id = value.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/** `Copy of <title>` with the whole title at most 200 UTF-16 units, never cutting a code point. */
export function duplicateRowTitle(title: string): string {
  if (title === '') return title;
  const room = MAX_DUPLICATE_ROW_TITLE_LENGTH - DUPLICATE_ROW_TITLE_PREFIX.length;
  let end = 0;
  for (const character of title) {
    if (end + character.length > room) break;
    end += character.length;
  }
  return DUPLICATE_ROW_TITLE_PREFIX + title.slice(0, end);
}

/**
 * The values of a copy of a stored row: all stored values validated like a new row, with the title
 * replaced by `Copy of <title>`. A row without a title keeps no title; an explicitly stored empty
 * title stays empty.
 */
export function copyDuplicateRowValues(
  stored: unknown,
  types: ReadonlyMap<string, string>,
): ValidatedRowValues {
  const titleProp = firstTitleProperty(types);
  if (titleProp !== undefined && isPlainObject(stored) && stored[titleProp] === '') {
    const entries = Object.entries(stored);
    const rest = Object.fromEntries(entries.filter(([key]) => key !== titleProp));
    const validated = validateRowValues(rest, types);
    const values: RowValues = {};
    for (const [key] of entries) {
      if (key === titleProp) values[key] = '';
      else if (Object.hasOwn(validated.values, key)) values[key] = validated.values[key];
    }
    return { ...validated, values, pageTitle: '' };
  }
  const { values, pageTitle } = validateRowValues(stored, types);
  if (titleProp === undefined || pageTitle === '') return { values, pageTitle };
  const title = duplicateRowTitle(pageTitle);
  return { values: { ...values, [titleProp]: title }, pageTitle: title };
}
