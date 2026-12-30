import { isRecord } from './database-schema.js';

// The rules of `apps/api/src/page-features.ts`. A test compares them with that file.
export const MAX_PAGE_ICON_BYTES = 32;
export const MAX_PAGE_COVER_LENGTH = 2_000;

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
const EMOJI_PATTERN =
  /^(?:\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D\u{E0020}-\u{E007F}]*)$/u;

export interface PageLookLoss {
  readonly part: 'icon' | 'cover';
  /** A code and details after a colon. It has no address, because those of Notion change. */
  readonly reason: string;
}

export interface PageLook {
  /** One emoji that NotNote accepts, or `null`. */
  readonly icon: string | null;
  /** An http or https address that NotNote accepts, or `null`. */
  readonly cover: string | null;
  /** At most one for the icon and one for the cover, in this order. */
  readonly losses: readonly PageLookLoss[];
}

type ReadPart = { readonly value: string | null } | { readonly loss: string };

/**
 * Reads the icon and the cover of a page or database from the Notion API.
 *
 * It never throws. What is there but cannot be kept is `null` and has a loss.
 */
export function readPageLook(object: Readonly<Record<string, unknown>>): PageLook {
  const losses: PageLookLoss[] = [];
  const keep = (part: PageLookLoss['part'], read: ReadPart): string | null => {
    if ('value' in read) {
      return read.value;
    }
    losses.push({ part, reason: read.loss });
    return null;
  };
  const icon = keep('icon', readIcon(object['icon']));
  const cover = keep('cover', readCover(object['cover']));
  return { icon, cover, losses };
}

function readIcon(icon: unknown): ReadPart {
  if (icon === null || icon === undefined) {
    return { value: null };
  }
  if (!isRecord(icon) || typeof icon['type'] !== 'string') {
    return { loss: 'invalid_icon: Notion gave no icon that can be read' };
  }
  const { type, emoji } = icon;
  if (type !== 'emoji') {
    return { loss: `unsupported_icon: ${type}, the icon of a page can only be an emoji` };
  }
  if (typeof emoji !== 'string') {
    return { loss: 'invalid_icon: Notion gave no icon that can be read' };
  }
  return isPageIcon(emoji)
    ? { value: emoji }
    : { loss: `refused_icon: not one emoji of at most ${MAX_PAGE_ICON_BYTES} bytes` };
}

function readCover(cover: unknown): ReadPart {
  if (cover === null || cover === undefined) {
    return { value: null };
  }
  if (!isRecord(cover) || typeof cover['type'] !== 'string') {
    return { loss: 'invalid_cover: Notion gave no cover that can be read' };
  }
  const { type, external } = cover;
  if (type === 'file') {
    return { loss: 'cover_not_downloaded: Notion hosts the file, and its address expires' };
  }
  if (type !== 'external') {
    return { loss: `unsupported_cover: ${type}, the cover of a page can only be an address` };
  }
  const url = isRecord(external) ? external['url'] : undefined;
  if (typeof url !== 'string') {
    return { loss: 'invalid_cover: Notion gave no cover that can be read' };
  }
  return isPageCover(url)
    ? { value: url }
    : { loss: 'refused_cover: NotNote does not accept the address of the image' };
}

function isPageIcon(value: string): boolean {
  // The size comes first, so that a huge string is never split.
  if (Buffer.byteLength(value) > MAX_PAGE_ICON_BYTES) {
    return false;
  }
  return EMOJI_PATTERN.test(value) && [...graphemes.segment(value)].length === 1;
}

function isPageCover(value: string): boolean {
  if (value.length > MAX_PAGE_COVER_LENGTH) {
    return false;
  }
  if (/["'<>\\\s\p{Cc}\p{Cs}]/u.test(value)) {
    return false;
  }
  // An `@` before the path means a user name or password, even an empty one.
  if (!/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value)) {
    return false;
  }
  return URL.canParse(value);
}
