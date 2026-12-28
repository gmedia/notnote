import type { RichTextSpan } from '@notnote/shared';

const MAX_HREF_LENGTH = 2048;

export interface NotionRichTextAnnotationsInput {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly strikethrough: boolean;
  readonly underline: boolean;
  readonly code: boolean;
  readonly color: string;
}

export interface NotionRichTextInput {
  readonly plainText: string;
  readonly href: string | null;
  readonly annotations: NotionRichTextAnnotationsInput;
}

/**
 * Protocol whitelist: ONLY `http:` and `https:` web links are safe rich-text hrefs.
 * All other schemes (`mailto:`, `javascript:`, `data:`, `file:`, `vbscript:`, etc.) are rejected,
 * along with URLs over 2048 chars, NUL characters, embedded credentials, or empty hostnames.
 */
export function isSafeRichTextHref(href: string): boolean {
  if (href.length > MAX_HREF_LENGTH || href.includes('\0')) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(href);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return false;
  }
  return parsed.username === '' && parsed.password === '' && parsed.hostname.length > 0;
}

export function mapSingleRichText(item: NotionRichTextInput): {
  readonly span: RichTextSpan;
  readonly isLinkCandidate: boolean;
  readonly linkResolved: boolean;
} {
  const href = item.href;
  const isLinkCandidate = href !== null && href.trim() !== '';
  let link: string | null = null;
  let linkResolved = false;

  if (isLinkCandidate && href !== null && isSafeRichTextHref(href)) {
    link = href;
    linkResolved = true;
  }

  return {
    span: {
      text: item.plainText,
      annotations: {
        bold: item.annotations.bold,
        italic: item.annotations.italic,
        strikethrough: item.annotations.strikethrough,
        underline: item.annotations.underline,
        code: item.annotations.code,
        color: item.annotations.color,
      },
      link,
    },
    isLinkCandidate,
    linkResolved,
  };
}

export function mapNotionRichText(items: readonly NotionRichTextInput[]): {
  readonly spans: RichTextSpan[];
  readonly linksTotal: number;
  readonly linksResolved: number;
} {
  const spans: RichTextSpan[] = [];
  let linksTotal = 0;
  let linksResolved = 0;

  for (const item of items) {
    const mapped = mapSingleRichText(item);
    spans.push(mapped.span);
    if (mapped.isLinkCandidate) {
      linksTotal += 1;
    }
    if (mapped.linkResolved) {
      linksResolved += 1;
    }
  }

  return { spans, linksTotal, linksResolved };
}
