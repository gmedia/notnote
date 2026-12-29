import { ACCESS_LEVELS, atLeast } from '@notnote/permissions';
import type { AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';

/** What a workspace member may do with a database that has no grant for them. */
const MEMBER_DEFAULT: AccessLevel = 'manage';

/** The effective level from a stored grant. An unknown value is an error, never access. */
export function databaseAccessLevel(granted: unknown): AccessLevel {
  if (granted === null || granted === undefined) return MEMBER_DEFAULT;
  const level = ACCESS_LEVELS.find((known) => known === granted);
  if (level === undefined) throw new Error('Unexpected grant level in database row');
  return level;
}

/** Callers must report `none` as "not found", so a denied database looks like a missing one. */
export function requireDatabaseLevel(level: AccessLevel, required: AccessLevel): void {
  if (!atLeast(level, required)) throw new NotNoteError('forbidden', 'Forbidden');
}
