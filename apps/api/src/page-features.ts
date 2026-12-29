import { NotNoteError } from '@notnote/shared';
import { isUuid } from './repository.js';

export const MAX_PAGE_ICON_BYTES = 32;
export const MAX_PAGE_COVER_LENGTH = 2_000;
export const INVALID_ICON_MESSAGE = `icon must be one emoji of at most ${MAX_PAGE_ICON_BYTES} bytes or null`;
export const INVALID_COVER_MESSAGE = `cover must be an http or https URL of at most ${MAX_PAGE_COVER_LENGTH} characters or null, without user name, password, quotes, <, >, backslashes, white space or control characters`;

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
// A flag, a keycap, or a pictograph with only the characters that emoji sequences are made of. The
// list of official emoji depends on the Unicode version of the runtime and would refuse newer ones.
const EMOJI_PATTERN =
  /^(?:\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D\u{E0020}-\u{E007F}]*)$/u;

export function isPageIcon(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== 'string' || value === '') return false;
  // The size comes first, so that a huge string is never split.
  if (Buffer.byteLength(value) > MAX_PAGE_ICON_BYTES) return false;
  return EMOJI_PATTERN.test(value) && [...graphemes.segment(value)].length === 1;
}

/**
 * The text is stored as sent, so everything that `URL` would silently repair is refused, and so is
 * every character that could end an attribute or a CSS string in a client that builds text from it.
 */
export function isPageCover(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== 'string' || value.length > MAX_PAGE_COVER_LENGTH) return false;
  // `\p{Cs}` matches only unpaired surrogates, which Postgres cannot store.
  if (/["'<>\\\s\p{Cc}\p{Cs}]/u.test(value)) return false;
  // An `@` before the path means a user name or password, even an empty one.
  if (!/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value)) return false;
  return URL.canParse(value);
}

export interface PageAppearanceInput {
  readonly icon?: string | null;
  readonly cover?: string | null;
}

/** Takes only the given fields of a request body, so an omitted one stays unchanged. */
export function parsePageAppearance(body: {
  readonly icon?: unknown;
  readonly cover?: unknown;
}): PageAppearanceInput {
  const { icon, cover } = body;
  if (icon !== undefined && !isPageIcon(icon))
    throw new NotNoteError('invalid_body', INVALID_ICON_MESSAGE);
  if (cover !== undefined && !isPageCover(cover))
    throw new NotNoteError('invalid_body', INVALID_COVER_MESSAGE);
  return { ...(icon === undefined ? {} : { icon }), ...(cover === undefined ? {} : { cover }) };
}

export function parseFavoriteOrderBody(body: unknown): string[] {
  const invalid = (message: string): never => {
    throw new NotNoteError('invalid_body', message);
  };
  if (typeof body !== 'object' || body === null || Object.keys(body).join() !== 'pageIds')
    return invalid('Body must be an object with only pageIds');
  const items: unknown = 'pageIds' in body ? body.pageIds : undefined;
  if (!Array.isArray(items) || !items.every(isUuid))
    return invalid('pageIds must be an array of UUID strings');
  const pageIds = items.map((id) => id.toLowerCase());
  if (new Set(pageIds).size !== pageIds.length)
    return invalid('pageIds must not contain duplicates');
  return pageIds;
}

/**
 * Puts the visible favorites in the wanted order. Hidden ones keep their place in the list, and the
 * error does not tell a hidden favorite from an unknown page.
 */
export function reorderFavorites(
  stored: readonly string[],
  visible: ReadonlySet<string>,
  wanted: readonly string[],
): string[] {
  const shown = new Set(stored.filter((id) => visible.has(id)));
  if (wanted.length !== shown.size || wanted.some((id) => !shown.has(id)))
    throw new NotNoteError('invalid_body', 'pageIds must contain exactly all visible favorites');
  const next = wanted.values();
  return stored.map((id) => (shown.has(id) ? (next.next().value ?? id) : id));
}

export function notInTrash(): NotNoteError {
  return new NotNoteError('page_not_in_trash', 'Page is not in the trash');
}
export function rowPageNotTrashable(): NotNoteError {
  return new NotNoteError(
    'row_page_not_trashable',
    'The page of a database row cannot be put in the trash',
  );
}
