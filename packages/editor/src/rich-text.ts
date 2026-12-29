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
