/**
 * Deterministic assessment of Notion file/asset URLs whose signed query parameters expire.
 * Callers supply the check time explicitly; this module never reads the system clock.
 */
export interface AssetUrlAssessment {
  readonly url: string;
  readonly validHttpUrl: boolean;
  readonly protocol: string | null;
  readonly signed: boolean;
  readonly expiresAtIso: string | null;
  readonly timeToExpiryMs: number | null;
  readonly expired: boolean | null;
  readonly reason: string | null;
}

const AMZ_DATE_PATTERN = /^\d{8}T\d{6}Z$/;
const AMZ_EXPIRES_PATTERN = /^\d+$/;
const MAX_AMZ_EXPIRES_SECONDS = 86400 * 7;
const MALFORMED_SIGNING_REASON = 'Malformed X-Amz-Date or X-Amz-Expires parameters';

/**
 * Parse a strict AWS SigV4 compact timestamp (`YYYYMMDDTHHMMSSZ`) to epoch milliseconds.
 * Returns `null` for malformed strings, impossible calendar dates, or non-string runtime input.
 */
export function parseAmzDateToIsoMs(rawDate: string): number | null {
  if (typeof rawDate !== 'string' || !AMZ_DATE_PATTERN.test(rawDate)) {
    return null;
  }
  const year = rawDate.slice(0, 4);
  const month = rawDate.slice(4, 6);
  const day = rawDate.slice(6, 8);
  const hour = rawDate.slice(9, 11);
  const minute = rawDate.slice(11, 13);
  const second = rawDate.slice(13, 15);
  const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}Z`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return null;
  }
  if (new Date(ms).toISOString().slice(0, 19) !== iso.slice(0, 19)) {
    return null;
  }
  return ms;
}

/**
 * Assess one asset URL against an explicit ISO check time.
 *
 * - `signed` is `true` only when both `X-Amz-Date` and `X-Amz-Expires` query parameters are present.
 * - `timeToExpiryMs` is the signed difference `expiresMs - nowMs`, so it is negative once overdue.
 * - `skewToleranceMs` (default `0`, must be a non-negative finite number) flags URLs as expired
 *   when `nowMs + skewToleranceMs >= expiresMs`, providing a planning window before real expiry.
 * - Unsigned valid HTTP(S) URLs return `expired: null` (unknown expiry, not assumed non-expiring).
 * - Throws when `nowIso` is not parseable as a timestamp; never falls back to a live clock.
 */
export function assessAssetUrl(
  url: string,
  nowIso: string,
  skewToleranceMs?: number,
): AssetUrlAssessment {
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    throw new Error('nowIso must be a valid ISO timestamp');
  }
  const skewMs = skewToleranceMs ?? 0;
  if (!Number.isFinite(skewMs) || skewMs < 0) {
    throw new Error('skewToleranceMs must be a non-negative finite number');
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {
      url,
      validHttpUrl: false,
      protocol: null,
      signed: false,
      expiresAtIso: null,
      timeToExpiryMs: null,
      expired: null,
      reason: 'Not a valid absolute URL',
    };
  }

  const protocol = parsed.protocol;
  if (protocol !== 'https:' && protocol !== 'http:') {
    return {
      url,
      validHttpUrl: false,
      protocol,
      signed: false,
      expiresAtIso: null,
      timeToExpiryMs: null,
      expired: null,
      reason: 'Unsupported URL protocol',
    };
  }

  const amzDate = parsed.searchParams.get('X-Amz-Date');
  const amzExpires = parsed.searchParams.get('X-Amz-Expires');
  const paramPresent = amzDate !== null || amzExpires !== null;

  if (amzDate !== null && amzExpires !== null) {
    const startMs = parseAmzDateToIsoMs(amzDate);
    const expiresSecNum = Number(amzExpires);
    const expiresValid =
      AMZ_EXPIRES_PATTERN.test(amzExpires) &&
      Number.isFinite(expiresSecNum) &&
      Number.isSafeInteger(expiresSecNum) &&
      expiresSecNum > 0 &&
      expiresSecNum <= MAX_AMZ_EXPIRES_SECONDS;
    if (startMs === null || !expiresValid) {
      return {
        url,
        validHttpUrl: true,
        protocol,
        signed: true,
        expiresAtIso: null,
        timeToExpiryMs: null,
        expired: null,
        reason: MALFORMED_SIGNING_REASON,
      };
    }
    const expMs = startMs + expiresSecNum * 1000;
    if (!Number.isFinite(expMs)) {
      return {
        url,
        validHttpUrl: true,
        protocol,
        signed: true,
        expiresAtIso: null,
        timeToExpiryMs: null,
        expired: null,
        reason: 'Expiry overflow',
      };
    }
    return {
      url,
      validHttpUrl: true,
      protocol,
      signed: true,
      expiresAtIso: new Date(expMs).toISOString(),
      timeToExpiryMs: expMs - nowMs,
      expired: nowMs + skewMs >= expMs,
      reason: null,
    };
  }

  if (paramPresent) {
    return {
      url,
      validHttpUrl: true,
      protocol,
      signed: false,
      expiresAtIso: null,
      timeToExpiryMs: null,
      expired: null,
      reason: 'Incomplete signing query parameters (need both X-Amz-Date and X-Amz-Expires)',
    };
  }

  return {
    url,
    validHttpUrl: true,
    protocol,
    signed: false,
    expiresAtIso: null,
    timeToExpiryMs: null,
    expired: null,
    reason: null,
  };
}

/** Assess multiple asset URLs at the same explicit check time, preserving input order. */
export function assessAssetUrls(
  urls: readonly string[],
  nowIso: string,
): readonly AssetUrlAssessment[] {
  return urls.map((url) => assessAssetUrl(url, nowIso));
}
