import { NotNoteError } from '@notnote/shared';
import type { PageDto, SearchPageDto } from './repository.js';

/** Stored page search text, in UTF-16 code units. */
export const MAX_PAGE_SEARCH_TEXT_LENGTH = 100_000;
/** A search snippet, including any `…` at a cut end, in UTF-16 code units. */
export const MAX_SEARCH_SNIPPET_LENGTH = 160;
/** The standard 1 MiB JSON body limit also fits 100,000 escaped UTF-16 code units. */
export const MAX_SEARCH_TEXT_JSON_BODY_BYTES = 1_048_576;
export const INVALID_SEARCH_TEXT_MESSAGE = `text must be a string of at most ${MAX_PAGE_SEARCH_TEXT_LENGTH} characters without NUL or lone surrogates`;

const NUL = String.fromCharCode(0);

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (isHighSurrogate(code)) {
      const next = value.charCodeAt(index + 1);
      if (!isLowSurrogate(next)) return true;
      index += 1;
    } else if (isLowSurrogate(code)) {
      return true;
    }
  }
  return false;
}

/** The text stored for content search: at most 100,000 code units, no NUL, valid UTF-16. */
export function isValidSearchText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_PAGE_SEARCH_TEXT_LENGTH &&
    !value.includes(NUL) &&
    !hasUnpairedSurrogate(value)
  );
}

export function assertValidSearchText(value: unknown): asserts value is string {
  if (!isValidSearchText(value)) {
    throw new NotNoteError('invalid_body', INVALID_SEARCH_TEXT_MESSAGE);
  }
}

/** Reads the `{ "text": string }` body of the search text endpoint. Unknown keys are ignored. */
export function parsePageSearchTextBody(body: Record<string, unknown>): string {
  const value = body['text'];
  if (!Object.hasOwn(body, 'text') || !isValidSearchText(value)) {
    throw new NotNoteError('invalid_body', INVALID_SEARCH_TEXT_MESSAGE);
  }
  return value;
}

/**
 * The original offsets of the code points whose lowercase covers `[lowerIndex, lowerIndex +
 * needleLength)`. Iterates code points so the mapping follows JS `toLowerCase()`: every code point
 * keeps its length except U+0130 (LATIN CAPITAL LETTER I WITH DOT ABOVE), which lowercases
 * to two code units (`i` + combining dot).
 */
function originalMatchOffsets(
  text: string,
  lowerIndex: number,
  needleLength: number,
): { start: number; end: number } | undefined {
  const matchEnd = lowerIndex + needleLength;
  let lowerOffset = 0;
  let originalOffset = 0;
  let start: number | undefined;
  for (const codePoint of text) {
    const nextLowerOffset = lowerOffset + codePoint.toLowerCase().length;
    if (start === undefined && lowerIndex < nextLowerOffset) start = originalOffset;
    if (matchEnd > lowerOffset && matchEnd <= nextLowerOffset) {
      return start === undefined ? undefined : { start, end: originalOffset + codePoint.length };
    }
    lowerOffset = nextLowerOffset;
    originalOffset += codePoint.length;
  }
  return undefined;
}

/** Rounds `index` down to the start of its code point; never points at a low surrogate. */
function floorCodePointBoundary(text: string, index: number): number {
  if (
    index > 0 &&
    index < text.length &&
    isLowSurrogate(text.charCodeAt(index)) &&
    isHighSurrogate(text.charCodeAt(index - 1))
  ) {
    return index - 1;
  }
  return index;
}

/** Rounds `index` up to the end of its code point; never leaves a high surrogate at the cut. */
function ceilCodePointBoundary(text: string, index: number): number {
  if (
    index > 0 &&
    index < text.length &&
    isHighSurrogate(text.charCodeAt(index - 1)) &&
    isLowSurrogate(text.charCodeAt(index))
  ) {
    return index + 1;
  }
  return index;
}

/** The next code point boundary after `index`, which must already be a code point boundary. */
function nextCodePointBoundary(text: string, index: number): number {
  if (index >= text.length) return text.length;
  return isHighSurrogate(text.charCodeAt(index)) &&
    index + 1 < text.length &&
    isLowSurrogate(text.charCodeAt(index + 1))
    ? index + 2
    : index + 1;
}

/** The previous code point boundary before `index`, which must already be a code point boundary. */
function previousCodePointBoundary(text: string, index: number): number {
  if (index <= 0) return 0;
  return isLowSurrogate(text.charCodeAt(index - 1)) &&
    index >= 2 &&
    isHighSurrogate(text.charCodeAt(index - 2))
    ? index - 2
    : index - 1;
}

/**
 * A snippet around the first match of `needle` in `text`, at most 160 code units including `…` at
 * each end that was cut. Returns undefined when the needle does not occur or is empty. The match is
 * located in the lowercased text and mapped back to the original offsets, and both cut ends are
 * rounded to code point boundaries so a surrogate pair is never split.
 */
export function buildSearchSnippet(text: string, needle: string): string | undefined {
  if (needle.length === 0) return undefined;
  const lowerIndex = text.toLowerCase().indexOf(needle);
  if (lowerIndex === -1) return undefined;
  if (text.length <= MAX_SEARCH_SNIPPET_LENGTH) return text;
  const match = originalMatchOffsets(text, lowerIndex, needle.length);
  if (match === undefined) return undefined;

  const inner = MAX_SEARCH_SNIPPET_LENGTH - 2;
  const matchLength = match.end - match.start;
  let start: number;
  let end: number;
  if (matchLength > inner) {
    start = match.start;
    end = floorCodePointBoundary(text, Math.min(text.length, start + inner));
  } else {
    const before = Math.max(0, Math.floor((inner - matchLength) / 2));
    start = Math.max(0, match.start - before);
    end = Math.min(text.length, start + inner);
    if (end < match.end) {
      end = match.end;
      start = Math.max(0, end - inner);
    }
    if (end - start < inner) start = Math.max(0, end - inner);
    start = floorCodePointBoundary(text, start);
    end = ceilCodePointBoundary(text, end);
    while (end - start > inner) {
      const beforeSlack = match.start - start;
      const afterSlack = end - match.end;
      if (beforeSlack >= afterSlack && beforeSlack > 0) {
        start = nextCodePointBoundary(text, start);
      } else if (afterSlack > 0) {
        end = previousCodePointBoundary(text, end);
      } else if (beforeSlack > 0) {
        start = nextCodePointBoundary(text, start);
      } else {
        break;
      }
    }
  }
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

/**
 * The search result for one page: unchanged when the title matched; with a content snippet when
 * only the stored text matched; undefined when neither matches. A title match never carries a snippet.
 */
export function toSearchResultPage(
  page: PageDto,
  searchText: string,
  needle: string,
): SearchPageDto | undefined {
  if (page.title.toLowerCase().includes(needle)) return page;
  const snippet = buildSearchSnippet(searchText, needle);
  return snippet === undefined ? undefined : { ...page, snippet };
}
