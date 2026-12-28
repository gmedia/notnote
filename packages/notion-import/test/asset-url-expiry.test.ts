import { describe, expect, it } from 'vitest';
import { assessAssetUrl, assessAssetUrls, parseAmzDateToIsoMs } from '../src/index.js';

function signedUrl(expiresSeconds: string, date = '20261228T120000Z'): string {
  const base = new URL('https://s3.example.com/bucket/file.png');
  base.searchParams.set('X-Amz-Date', date);
  base.searchParams.set('X-Amz-Expires', expiresSeconds);
  return base.toString();
}

describe('parseAmzDateToIsoMs', () => {
  it('parses a strict compact AWS timestamp to exact epoch milliseconds', () => {
    expect(parseAmzDateToIsoMs('20261228T120000Z')).toBe(Date.parse('2026-12-28T12:00:00.000Z'));
  });

  it('rejects malformed and impossible timestamps', () => {
    for (const value of [
      '2026-12-28',
      '20260230T120000Z',
      '20261301T000000Z',
      '20261228T250000Z',
      '',
      'abc',
    ]) {
      expect(parseAmzDateToIsoMs(value)).toBeNull();
    }
  });
});

describe('assessAssetUrl', () => {
  it('computes expiry for a valid signed URL', () => {
    const url = signedUrl('3600');
    const result = assessAssetUrl(url, '2026-12-28T12:30:00Z');
    expect(result).toEqual({
      url,
      validHttpUrl: true,
      protocol: 'https:',
      signed: true,
      expiresAtIso: '2026-12-28T13:00:00.000Z',
      timeToExpiryMs: 1800000,
      expired: false,
      reason: null,
    });
  });

  it('respects skew tolerance and inclusive expiry boundaries', () => {
    const url = signedUrl('3600');
    expect(assessAssetUrl(url, '2026-12-28T12:59:59Z').expired).toBe(false);
    expect(assessAssetUrl(url, '2026-12-28T12:59:59Z', 5000).expired).toBe(true);

    const exact = assessAssetUrl(url, '2026-12-28T13:00:00Z');
    expect(exact.expired).toBe(true);
    expect(exact.timeToExpiryMs).toBe(0);

    const after = assessAssetUrl(url, '2026-12-28T13:05:00Z');
    expect(after.expired).toBe(true);
    expect(after.timeToExpiryMs).toBe(-300000);
  });

  it('returns unknown expiry for unsigned valid HTTP URLs', () => {
    const url = 'https://example.com/a.png';
    expect(assessAssetUrl(url, '2026-12-28T12:00:00Z')).toEqual({
      url,
      validHttpUrl: true,
      protocol: 'https:',
      signed: false,
      expiresAtIso: null,
      timeToExpiryMs: null,
      expired: null,
      reason: null,
    });
  });

  it('reports incomplete signing parameters', () => {
    const url = 'https://s3.example.com/bucket/file.png?X-Amz-Date=20261228T120000Z';
    const result = assessAssetUrl(url, '2026-12-28T12:00:00Z');
    expect(result.signed).toBe(false);
    expect(result.expired).toBeNull();
    expect(result.expiresAtIso).toBeNull();
    expect(result.reason).not.toBeNull();
  });

  it('reports malformed X-Amz-Expires without throwing', () => {
    for (const value of ['abc', '0', '-5']) {
      const url = signedUrl(value);
      const result = assessAssetUrl(url, '2026-12-28T12:00:00Z');
      expect(result.signed).toBe(true);
      expect(result.expiresAtIso).toBeNull();
      expect(result.timeToExpiryMs).toBeNull();
      expect(result.expired).toBeNull();
      expect(result.reason).not.toBeNull();
    }
  });

  it('reports malformed X-Amz-Date without throwing', () => {
    const url = signedUrl('3600', '20260230T120000Z');
    const result = assessAssetUrl(url, '2026-12-28T12:00:00Z');
    expect(result.signed).toBe(true);
    expect(result.expiresAtIso).toBeNull();
    expect(result.expired).toBeNull();
    expect(result.reason).not.toBeNull();
  });

  it('rejects non-HTTP URLs and invalid URLs while preserving the input', () => {
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'not-a-url']) {
      const result = assessAssetUrl(url, '2026-12-28T12:00:00Z');
      expect(result.validHttpUrl).toBe(false);
      expect(result.signed).toBe(false);
      expect(result.expiresAtIso).toBeNull();
      expect(result.expired).toBeNull();
      expect(result.reason).not.toBeNull();
      expect(result.url).toBe(url);
    }
  });

  it('parses raw query string signing parameters', () => {
    const url =
      'https://s3.example.com/bucket/file.png?X-Amz-Date=20261228T120000Z&X-Amz-Expires=60';
    const result = assessAssetUrl(url, '2026-12-28T12:00:30Z');
    expect(result.signed).toBe(true);
    expect(result.expiresAtIso).toBe('2026-12-28T12:01:00.000Z');
    expect(result.timeToExpiryMs).toBe(30000);
    expect(result.expired).toBe(false);
    expect(result.reason).toBeNull();
  });

  it('throws on invalid nowIso instead of using the wall clock', () => {
    expect(() => assessAssetUrl('https://example.com/a.png', 'nope')).toThrow(Error);
  });

  it('throws on negative or non-finite skew tolerance', () => {
    const url = 'https://example.com/a.png';
    expect(() => assessAssetUrl(url, '2026-12-28T12:00:00Z', -1)).toThrow(Error);
    expect(() => assessAssetUrl(url, '2026-12-28T12:00:00Z', Number.NaN)).toThrow(Error);
    expect(() => assessAssetUrl(url, '2026-12-28T12:00:00Z', Number.POSITIVE_INFINITY)).toThrow(
      Error,
    );
  });
});

describe('assessAssetUrls', () => {
  it('preserves order and returns a fresh array', () => {
    const urls = ['https://example.com/a.png', 'not-a-url', signedUrl('60')];
    const results = assessAssetUrls(urls, '2026-12-28T12:00:00Z');
    expect(Array.isArray(results)).toBe(true);
    expect(results).not.toBe(urls);
    expect(results.map((result) => result.url)).toEqual(urls);
    expect(results.map((result) => result.validHttpUrl)).toEqual([true, false, true]);
    expect(results[2]?.timeToExpiryMs).toBe(60000);
  });
});
