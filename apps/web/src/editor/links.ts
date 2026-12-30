import { isSafeLink, webUrl } from '@notnote/editor';

/**
 * Whether a link in a page may be shown as a link: `http:`, `https:`, `mailto:` or an address in
 * this site. Other links that `isSafeLink` knows stay in the page as they are, but cannot be opened.
 */
export function isAllowedLink(href: string): boolean {
  if (webUrl(href) !== null) return true;
  return isSafeLink(href) && !URL.canParse(href.trim());
}

/** Reads what a user typed as an address, with or without a scheme. Null if it is not one. */
export function readLinkInput(value: string): string | null {
  const text = value.trim();
  if (text === '' || /\s/.test(text)) return null;
  const url = webUrl(text);
  if (url !== null) return url;
  if (/^[^@/:]+@[^@/:]+\.[^@/:]+$/.test(text)) return webUrl(`mailto:${text}`);
  // `example.com:8080` has a port. Everything else before a colon is a scheme.
  if (!/^[^/:?#]+\.[^/:?#]+(:\d+)?([/?#]|$)/.test(text)) return null;
  return webUrl(`https://${text}`);
}

/** Images are loaded without a click, so only `http:` and `https:` are possible. */
export function imageUrl(value: unknown): string | null {
  const url = typeof value === 'string' ? webUrl(value) : null;
  return url === null || url.startsWith('mailto:') ? null : url;
}
