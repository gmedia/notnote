import { NotNoteError } from '@notnote/shared';
import {
  isDatabasePropertyType,
  isPlainObject,
  validateCreateDatabaseInput,
  validatePropertyConfig,
} from './database-rows.js';
import type {
  CreateDatabaseInput,
  CreateDatabasePropertyInput,
  DatabasePropertyDto,
  DuplicateDatabaseOptions,
} from './database-rows.js';

export const MAX_DUPLICATE_DATABASE_ROWS = 2_000;
export const DUPLICATE_DATABASE_LIMIT_MESSAGE = `Cannot duplicate more than ${MAX_DUPLICATE_DATABASE_ROWS} rows in one call`;
export const DUPLICATE_DATABASE_TITLE_PREFIX = 'Copy of ';
const MAX_DATABASE_TITLE_LENGTH = 200;

/** Optional body of the duplicate endpoint: `{}` or omitted means `includeRows: true`. */
export function parseDuplicateDatabaseBody(body: unknown): DuplicateDatabaseOptions {
  if (!isPlainObject(body)) {
    throw new NotNoteError('invalid_body', 'Request body must be a JSON object');
  }
  if (!Object.hasOwn(body, 'includeRows')) {
    return { includeRows: true };
  }
  const value = body['includeRows'];
  if (typeof value !== 'boolean') {
    throw new NotNoteError('invalid_body', 'includeRows must be a boolean');
  }
  return { includeRows: value };
}

/** `Copy of <title>` with the whole title at most 200 UTF-16 units, never cutting a code point. */
export function duplicateDatabaseTitle(title: string): string {
  const room = MAX_DATABASE_TITLE_LENGTH - DUPLICATE_DATABASE_TITLE_PREFIX.length;
  let end = 0;
  for (const character of title) {
    if (end + character.length > room) break;
    end += character.length;
  }
  return DUPLICATE_DATABASE_TITLE_PREFIX + title.slice(0, end);
}

export function assertDuplicateDatabaseRowLimit(count: number): void {
  if (count > MAX_DUPLICATE_DATABASE_ROWS) {
    throw new NotNoteError('duplicate_limit_exceeded', DUPLICATE_DATABASE_LIMIT_MESSAGE);
  }
}

function duplicateDatabaseProperty(property: DatabasePropertyDto): CreateDatabasePropertyInput {
  if (!isDatabasePropertyType(property.type)) {
    throw new NotNoteError(
      'invalid_body',
      `Cannot duplicate property type ${String(property.type)}`,
    );
  }
  const config = validatePropertyConfig(property.type, property.config ?? {});
  return { name: property.name, type: property.type, config };
}

/** Builds and validates the create-database input of a duplicate before any write. */
export function buildDuplicateDatabaseInput(
  title: string,
  properties: readonly DatabasePropertyDto[],
): CreateDatabaseInput {
  return validateCreateDatabaseInput({
    title: duplicateDatabaseTitle(title),
    properties: properties.map(duplicateDatabaseProperty),
  });
}
