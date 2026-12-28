/**
 * Minimum number of digits (`0`-`9`) required for a normalized `phone` value.
 * Self-contained pure rule set to `3` by the module contract: `'123'` is valid, `'12'` is not.
 * Note: backend row validation in `apps/api/src/database-rows.ts` currently requires >= 5 digits,
 * so 3-4 digit values passing here can still be rejected downstream by `validateRowValues`.
 */
export const PHONE_MIN_DIGITS = 3;

const PHONE_ALLOWED_CHARS = '0123456789+-() ';
const NUL = '\0';
const MAX_MULTI_SELECT_ITEMS = 20;
const MAX_LABEL_LENGTH = 100;
const MAX_TITLE_LENGTH = 500;
const MAX_TEXT_LENGTH = 20_000;
const MAX_URL_LENGTH = 2000;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_PREFIX_PATTERN = /^\d{4}-\d{2}-\d{2}T/;

/**
 * Already-extracted typed Notion database property payloads.
 * Callers extract/concatenate `plain_text` or select option names upstream; this module only
 * validates and normalizes those explicit values without inspecting raw Notion API JSON variants.
 */
export type NotionPropertyInput =
  | { readonly kind: 'title' | 'text'; readonly plainText: string }
  | { readonly kind: 'number'; readonly value: number | null }
  | { readonly kind: 'select' | 'status'; readonly name: string | null }
  | { readonly kind: 'multi_select'; readonly names: readonly string[] }
  | { readonly kind: 'checkbox'; readonly value: boolean }
  | { readonly kind: 'date'; readonly start: string | null }
  | { readonly kind: 'url' | 'email' | 'phone'; readonly text: string | null };

export type PropertyNormalizeResult =
  | { readonly ok: true; readonly value: string | number | boolean | string[] }
  | { readonly ok: false; readonly reason: string };

function fail(reason: string): PropertyNormalizeResult {
  return { ok: false, reason };
}

function unsupportedKind(kind: never): PropertyNormalizeResult {
  return fail('Unsupported Notion property kind: ' + String(kind));
}

function normalizeCalendarDate(d: string): PropertyNormalizeResult {
  if (!ISO_DATE_PATTERN.test(d)) {
    return fail('date must be in YYYY-MM-DD format');
  }
  const ts = Date.parse(d + 'T00:00:00Z');
  if (!Number.isFinite(ts) || new Date(ts).toISOString().slice(0, 10) !== d) {
    return fail('date must be a valid calendar date');
  }
  return { ok: true, value: d };
}

function normalizeDateStart(start: string | null): PropertyNormalizeResult {
  if (start === null || typeof start !== 'string') {
    return fail('Missing date value');
  }
  if (ISO_DATE_PATTERN.test(start)) {
    return normalizeCalendarDate(start);
  }
  if (ISO_DATETIME_PREFIX_PATTERN.test(start) && Number.isFinite(Date.parse(start))) {
    return normalizeCalendarDate(start.slice(0, 10));
  }
  return fail('date start must be YYYY-MM-DD or a valid ISO datetime');
}

function normalizeUrl(text: string): PropertyNormalizeResult {
  if (text.length > MAX_URL_LENGTH || text.includes(NUL)) {
    return fail('url must be at most 2000 characters without NUL');
  }
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return fail('url must be a valid URL');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.hostname.length === 0
  ) {
    return fail('url must use http: or https: with a non-empty hostname');
  }
  return { ok: true, value: text };
}

function normalizeEmail(text: string | null): PropertyNormalizeResult {
  if (text === null || typeof text !== 'string') {
    return fail('Missing email value');
  }
  const t = text.trim();
  if (t.length < 3 || t.length > 254 || t.includes(NUL)) {
    return fail('email must be 3..254 characters without NUL');
  }
  const at = t.indexOf('@');
  if (at < 1 || at > 64 || at !== t.lastIndexOf('@') || at > t.length - 2) {
    return fail('email must contain one @ between 1 and 64 characters from the start');
  }
  for (let i = 0; i < t.length; i += 1) {
    if (t.charAt(i).trim() === '') {
      return fail('email must not contain whitespace characters');
    }
  }
  return { ok: true, value: t };
}

function normalizePhone(text: string | null): PropertyNormalizeResult {
  if (text === null || typeof text !== 'string') {
    return fail('Missing phone value');
  }
  const t = text.trim();
  if (t.length < 3 || t.length > 32) {
    return fail('phone must be 3..32 characters after trimming');
  }
  let digits = 0;
  for (let i = 0; i < t.length; i += 1) {
    const ch = t.charAt(i);
    if (!PHONE_ALLOWED_CHARS.includes(ch)) {
      return fail('phone may only contain digits, +, -, (, ) and space');
    }
    if (ch >= '0' && ch <= '9') {
      digits += 1;
    }
  }
  if (digits < PHONE_MIN_DIGITS) {
    return fail(`phone must contain at least ${PHONE_MIN_DIGITS} digits`);
  }
  return { ok: true, value: t };
}

/**
 * Pure, deterministic normalization of typed Notion database property values into NotNote row values.
 *
 * Never mutates `input` or its arrays, never uses the wall clock (`new Date()` without args or
 * `Date.now()`), and never fabricates defaults for missing/malformed values (`null` number is an
 * error, never `0`; `null` select is an error, never `''`; `false` checkbox and `0` number are valid).
 * Failures return `{ ok: false, reason }` with a non-empty `reason` so callers can report unsupported
 * or unrepresentable values honestly instead of silently dropping or substituting them.
 *
 * Rules per `kind`:
 * - `title`: string without NUL, trimmed length `1..500` -> trimmed value.
 * - `text`: string length `0..20000` without NUL -> exact `plainText` (untrimmed; `''` is valid).
 * - `number`: finite number (including `0` and negatives) -> exact value; `null`/`NaN`/`Infinity` fail.
 * - `checkbox`: returns the input boolean (`false` is valid).
 * - `select`/`status`: non-null name without NUL, trimmed length `1..100` -> trimmed label.
 * - `multi_select`: copies `names` (never mutates caller array), at most 20 items, each trimmed
 *   label `1..100` chars without NUL; preserves source order and returns a fresh array (`[]` allowed).
 *   Duplicate policy: labels that collide after trimming return `ok: false` (`Duplicate option labels
 *   in multi_select`) rather than being silently deduplicated, so source data issues stay visible.
 * - `date`: accepts exact `YYYY-MM-DD` or a datetime starting with `YYYY-MM-DDT` whose full string
 *   parses to a finite `Date.parse` timestamp. The literal leading `YYYY-MM-DD` segment (first 10
 *   characters, never timezone-shifted to UTC) is validated by calendar round-trip
 *   (`Date.parse(d + 'T00:00:00Z')` finite and `toISOString().slice(0, 10) === d`) so results are
 *   deterministic across host timezones. Examples: `'2026-05-01'` and `'2026-05-01T12:30:00.000Z'`
 *   both yield `'2026-05-01'`; `'2026-02-30'` fails.
 * - `url`: non-blank string `<= 2000` chars parseable by `new URL` with protocol `http:` or `https:`
 *   and non-empty hostname -> exact original `text` (not URL-normalized).
 * - `email`: trimmed length `3..254`, no NUL, no whitespace, single `@` at index `1..64` with at
 *   least one character after it -> trimmed value.
 * - `phone`: trimmed length `3..32`, only characters in `0123456789+-() `, and at least
 *   `PHONE_MIN_DIGITS` (`3`) digits -> trimmed value. `'123'` passes, `'12'` fails.
 */
export function normalizeNotionPropertyValue(input: NotionPropertyInput): PropertyNormalizeResult {
  switch (input.kind) {
    case 'title': {
      if (typeof input.plainText !== 'string' || input.plainText.includes(NUL)) {
        return fail('title must be a string without NUL');
      }
      const t = input.plainText.trim();
      if (t.length < 1 || t.length > MAX_TITLE_LENGTH) {
        return fail('title must be 1..500 characters after trimming');
      }
      return { ok: true, value: t };
    }
    case 'text': {
      if (
        typeof input.plainText !== 'string' ||
        input.plainText.length > MAX_TEXT_LENGTH ||
        input.plainText.includes(NUL)
      ) {
        return fail('text must be at most 20000 characters without NUL');
      }
      return { ok: true, value: input.plainText };
    }
    case 'number': {
      if (input.value === null) {
        return fail('Missing number value');
      }
      if (typeof input.value !== 'number' || !Number.isFinite(input.value)) {
        return fail('number value must be finite');
      }
      return { ok: true, value: input.value };
    }
    case 'select':
    case 'status': {
      if (input.name === null) {
        return fail('Missing ' + input.kind + ' label');
      }
      if (typeof input.name !== 'string' || input.name.includes(NUL)) {
        return fail(input.kind + ' label must be a string without NUL');
      }
      const t = input.name.trim();
      if (t.length < 1 || t.length > MAX_LABEL_LENGTH) {
        return fail(input.kind + ' label must be 1..100 characters after trimming');
      }
      return { ok: true, value: t };
    }
    case 'multi_select': {
      const rawItems = [...input.names];
      if (rawItems.length > MAX_MULTI_SELECT_ITEMS) {
        return fail('multi_select allows at most 20 options');
      }
      const trimmed: string[] = [];
      for (const item of rawItems) {
        if (typeof item !== 'string' || item.includes(NUL)) {
          return fail('multi_select options must be strings without NUL');
        }
        const label = item.trim();
        if (label.length < 1 || label.length > MAX_LABEL_LENGTH) {
          return fail('multi_select options must be 1..100 characters after trimming');
        }
        trimmed.push(label);
      }
      if (new Set(trimmed).size !== trimmed.length) {
        return fail('Duplicate option labels in multi_select');
      }
      return { ok: true, value: trimmed };
    }
    case 'checkbox': {
      return { ok: true, value: input.value };
    }
    case 'date': {
      return normalizeDateStart(input.start);
    }
    case 'url': {
      if (input.text === null || input.text.trim() === '') {
        return fail('Missing url value');
      }
      return normalizeUrl(input.text);
    }
    case 'email': {
      return normalizeEmail(input.text);
    }
    case 'phone': {
      return normalizePhone(input.text);
    }
    default:
      return unsupportedKind(input);
  }
}
