import { pageDisplayTitle } from './tree-model.js';
import type { TrashedPageDto } from './types.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function filterTrash(
  entries: readonly TrashedPageDto[],
  query: string,
): readonly TrashedPageDto[] {
  const needle = query.trim().toLocaleLowerCase();
  return entries.filter((entry) =>
    pageDisplayTitle(entry.title).toLocaleLowerCase().includes(needle),
  );
}

export function trashedByName(by: TrashedPageDto['trashedBy']): string {
  if (by === null) return 'a deleted user';
  if (by.displayName === null) return 'a former member';
  // Accounts made by the API have their ID as name; the whole of it helps nobody.
  return UUID.test(by.displayName) ? `user ${by.displayName.slice(0, 8)}` : by.displayName;
}

const UNITS: readonly (readonly [Intl.RelativeTimeFormatUnit, number, number])[] = [
  ['minute', 60_000, 60 * 60_000],
  ['hour', 60 * 60_000, 24 * 60 * 60_000],
  ['day', 24 * 60 * 60_000, 7 * 24 * 60 * 60_000],
];

/** "5 minutes ago" within a week, afterwards the date. */
export function timeSince(iso: string, now: number, locale = 'en'): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '';
  const age = now - then;
  if (age < 60_000) return 'just now';
  const unit = UNITS.find(([, , limit]) => age < limit);
  if (unit === undefined) {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(then);
  }
  const [name, size] = unit;
  return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(
    -Math.floor(age / size),
    name,
  );
}
