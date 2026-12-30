import type { RichTextSpan } from '@notnote/shared';

const LINK_PROTOCOLS: ReadonlySet<string> = new Set([
  'http:',
  'https:',
  'ftp:',
  'ftps:',
  'mailto:',
  'tel:',
  'callto:',
  'sms:',
  'cid:',
  'xmpp:',
]);

/** The URL parser drops the same hidden characters as a browser, so they cannot disguise a scheme. */
export function isSafeLink(link: string): boolean {
  const trimmed = link.trim();
  if (trimmed === '') return false;
  try {
    return LINK_PROTOCOLS.has(new URL(trimmed, 'https://relative.invalid').protocol);
  } catch {
    return false;
  }
}

const WEB_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'mailto:']);

/**
 * Returns an absolute `http:`, `https:` or `mailto:` URL as the parser reads it, so that a browser
 * cannot read it in another way. Returns null for every other value.
 */
export function webUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!isSafeLink(trimmed) || !URL.canParse(trimmed)) return null;
  const { protocol, href } = new URL(trimmed);
  return WEB_PROTOCOLS.has(protocol) ? href : null;
}

/** The colors of Notion. Text has one of them or the background with that name, never both. */
export const COLOR_NAMES = [
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
] as const;

export type ColorName = (typeof COLOR_NAMES)[number];

/** The value of `RichTextAnnotations.color`, without `default`. */
export type InlineColor = ColorName | `${ColorName}_background`;

const INLINE_COLORS: ReadonlySet<unknown> = new Set(
  COLOR_NAMES.flatMap((name) => [name, `${name}_background`]),
);

export function isInlineColor(value: unknown): value is InlineColor {
  return INLINE_COLORS.has(value);
}

export function escapeText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\u00a0', '&nbsp;');
}

export function escapeAttribute(value: string): string {
  return escapeText(value).replaceAll('"', '&quot;');
}

export function sameAnnotations(
  left: RichTextSpan['annotations'],
  right: RichTextSpan['annotations'],
): boolean {
  return (
    left.bold === right.bold &&
    left.italic === right.italic &&
    left.strikethrough === right.strikethrough &&
    left.underline === right.underline &&
    left.code === right.code &&
    left.color === right.color
  );
}
