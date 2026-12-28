import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FIDELITY_TARGETS,
  NOTION_BLOCK_MAP,
  PHONE_MIN_DIGITS,
  isNativeMapping,
  normalizeNotionPropertyValue,
} from '../src/index.js';
import type { NotionPropertyInput, PropertyNormalizeResult } from '../src/index.js';

type OkResult = Extract<PropertyNormalizeResult, { readonly ok: true }>;
type FailResult = Extract<PropertyNormalizeResult, { readonly ok: false }>;

function expectOk(input: NotionPropertyInput): OkResult {
  const r = normalizeNotionPropertyValue(input);
  expect(r.ok).toBe(true);
  if (!r.ok) {
    throw new Error('Expected ok result, got failure: ' + r.reason);
  }
  return r;
}

function expectOkString(input: NotionPropertyInput, expected: string): void {
  const r = expectOk(input);
  expect(typeof r.value).toBe('string');
  expect(r.value).toBe(expected);
}

function expectFailure(input: NotionPropertyInput): FailResult {
  const r = normalizeNotionPropertyValue(input);
  expect(r.ok).toBe(false);
  if (r.ok) {
    throw new Error('Expected failure result, got ok value');
  }
  expect(typeof r.reason).toBe('string');
  expect(r.reason.length).toBeGreaterThan(0);
  expect('value' in r).toBe(false);
  return r;
}

function expectStringArrayValue(input: NotionPropertyInput, expected: readonly string[]): string[] {
  const r = expectOk(input);
  expect(Array.isArray(r.value)).toBe(true);
  if (!Array.isArray(r.value)) {
    throw new Error('Expected string[] value');
  }
  expect(r.value).toEqual(expected);
  return r.value;
}

describe('normalizeNotionPropertyValue exports', () => {
  it('is re-exported from package index alongside unchanged existing exports', () => {
    expect(typeof normalizeNotionPropertyValue).toBe('function');
    expect(PHONE_MIN_DIGITS).toBe(3);
    expect(NOTION_BLOCK_MAP.paragraph).toBe('paragraph');
    expect(NOTION_BLOCK_MAP.unsupported).toBe('unsupported');
    expect(isNativeMapping('paragraph')).toBe(true);
    expect(isNativeMapping('unsupported')).toBe(false);
    expect(DEFAULT_FIDELITY_TARGETS.pageCoverage).toBe(1);
  });
});

describe('normalizeNotionPropertyValue happy cases for all 11 kinds', () => {
  it('title trims surrounding whitespace and preserves inner/unicode text', () => {
    expectOkString({ kind: 'title', plainText: '  Launch plan  ' }, 'Launch plan');
    expectOkString({ kind: 'title', plainText: ' Rencana 🚀 Q3 ' }, 'Rencana 🚀 Q3');
    const maxTitle = 'x'.repeat(500);
    expectOkString({ kind: 'title', plainText: ' ' + maxTitle + ' ' }, maxTitle);
  });

  it('text accepts empty string and keeps exact untrimmed string', () => {
    const empty = expectOk({ kind: 'text', plainText: '' });
    expect(empty).toEqual({ ok: true, value: '' });
    expectOkString(
      { kind: 'text', plainText: '  keep exact spacing\nand newline  ' },
      '  keep exact spacing\nand newline  ',
    );
    expectOkString({ kind: 'text', plainText: 'x'.repeat(20_000) }, 'x'.repeat(20_000));
  });

  it('number preserves 0 and negative fractional numbers without falsy coercion', () => {
    expect(expectOk({ kind: 'number', value: 0 }).value).toBe(0);
    expect(expectOk({ kind: 'number', value: -3.5 }).value).toBe(-3.5);
    expect(expectOk({ kind: 'number', value: 42 }).value).toBe(42);
  });

  it('checkbox returns false and true booleans without coercing false to failure', () => {
    expect(expectOk({ kind: 'checkbox', value: false })).toEqual({ ok: true, value: false });
    expect(expectOk({ kind: 'checkbox', value: true })).toEqual({ ok: true, value: true });
  });

  it('select trims non-blank labels', () => {
    expectOkString({ kind: 'select', name: ' In progress ' }, 'In progress');
  });

  it('status trims non-blank labels', () => {
    expectOkString({ kind: 'status', name: ' In progress ' }, 'In progress');
    expectOkString({ kind: 'status', name: 'Done' }, 'Done');
  });

  it('multi_select returns trimmed fresh array in source order, and fresh [] for empty names', () => {
    const names = [' A ', 'B'];
    const result = expectStringArrayValue({ kind: 'multi_select', names }, ['A', 'B']);
    expect(result).not.toBe(names);
    expect(names).toEqual([' A ', 'B']);

    const emptyNames: readonly string[] = [];
    const emptyResult = expectStringArrayValue({ kind: 'multi_select', names: emptyNames }, []);
    expect(emptyResult).not.toBe(emptyNames);

    const unordered = ['Z', 'A', 'M'];
    expectStringArrayValue({ kind: 'multi_select', names: unordered }, ['Z', 'A', 'M']);
    expect(unordered).toEqual(['Z', 'A', 'M']);

    const twenty = Array.from({ length: 20 }, (_, i) => 'tag' + String(i));
    expectStringArrayValue({ kind: 'multi_select', names: twenty }, twenty);
  });

  it('date accepts exact YYYY-MM-DD and ISO datetime literal date prefix', () => {
    expectOkString({ kind: 'date', start: '2026-05-01' }, '2026-05-01');
    expectOkString({ kind: 'date', start: '2026-05-01T12:30:00.000Z' }, '2026-05-01');
    expectOkString({ kind: 'date', start: '2024-02-29' }, '2024-02-29');
    // Literal leading YYYY-MM-DD segment is kept (not shifted to UTC date 2026-05-02).
    expectOkString({ kind: 'date', start: '2026-05-01T23:30:00-05:00' }, '2026-05-01');
  });

  it('url preserves exact http/https URL string', () => {
    expectOkString({ kind: 'url', text: 'https://example.com/doc' }, 'https://example.com/doc');
    expectOkString(
      { kind: 'url', text: 'http://localhost:8080/x?a=1' },
      'http://localhost:8080/x?a=1',
    );
  });

  it('email trims surrounding whitespace and allows boundary local part', () => {
    expectOkString({ kind: 'email', text: ' user@example.com ' }, 'user@example.com');
    expectOkString({ kind: 'email', text: 'a@b' }, 'a@b');
  });

  it('phone trims and preserves allowed characters with at least PHONE_MIN_DIGITS (3) digits', () => {
    expect(PHONE_MIN_DIGITS).toBe(3);
    expectOkString({ kind: 'phone', text: '+62 812-3456' }, '+62 812-3456');
    expectOkString({ kind: 'phone', text: '123' }, '123');
    expectOkString({ kind: 'phone', text: ' (021) 555-1234 ' }, '(021) 555-1234');
    expectOkString({ kind: 'phone', text: '1-2 (3)' }, '1-2 (3)');
  });
});

describe('normalizeNotionPropertyValue honest failures without fabricated defaults', () => {
  it('number rejects null, NaN, Infinity, and -Infinity with non-empty reason and no value', () => {
    expect(expectFailure({ kind: 'number', value: null }).reason).toBe('Missing number value');
    expectFailure({ kind: 'number', value: Number.NaN });
    expectFailure({ kind: 'number', value: Number.POSITIVE_INFINITY });
    expectFailure({ kind: 'number', value: Number.NEGATIVE_INFINITY });
  });

  it('title rejects blank, >500 trimmed length, and NUL strings', () => {
    expectFailure({ kind: 'title', plainText: '   ' });
    expectFailure({ kind: 'title', plainText: '' });
    expectFailure({ kind: 'title', plainText: 'x'.repeat(501) });
    expectFailure({ kind: 'title', plainText: ' ' + 'x'.repeat(501) + ' ' });
    expectFailure({ kind: 'title', plainText: 'bad\0title' });
  });

  it('text rejects >20000 length and NUL strings', () => {
    expectFailure({ kind: 'text', plainText: 'x'.repeat(20_001) });
    expectFailure({ kind: 'text', plainText: 'bad\0text' });
  });

  it('select and status reject null, blank, >100, and NUL labels', () => {
    expectFailure({ kind: 'select', name: null });
    expectFailure({ kind: 'select', name: '  ' });
    expectFailure({ kind: 'select', name: 'x'.repeat(101) });
    expectFailure({ kind: 'status', name: null });
    expectFailure({ kind: 'status', name: '   ' });
    expectFailure({ kind: 'status', name: 'x'.repeat(101) });
    expectFailure({ kind: 'status', name: 'a\0b' });
  });

  it('multi_select rejects duplicates after trim, >20 items, blank, and overlong items', () => {
    const dup = expectFailure({ kind: 'multi_select', names: ['A', ' A '] });
    expect(dup.reason).toBe('Duplicate option labels in multi_select');
    expectFailure({ kind: 'multi_select', names: ['a', 'a', 'b'] });
    const twentyOne = Array.from({ length: 21 }, (_, i) => 'tag' + String(i));
    expectFailure({ kind: 'multi_select', names: twentyOne });
    expectFailure({ kind: 'multi_select', names: ['   '] });
    expectFailure({ kind: 'multi_select', names: ['ok', 'x'.repeat(101)] });
    expectFailure({ kind: 'multi_select', names: ['a\0b'] });
  });

  it('date rejects null, non-calendar dates, malformed datetimes, and non-exact formats', () => {
    expectFailure({ kind: 'date', start: null });
    expectFailure({ kind: 'date', start: '2026-02-30' });
    expectFailure({ kind: 'date', start: 'not-date' });
    expectFailure({ kind: 'date', start: '2026-13-01' });
    expectFailure({ kind: 'date', start: '2023-02-29' });
    expectFailure({ kind: 'date', start: '2026-02-30T12:00:00.000Z' });
    expectFailure({ kind: 'date', start: '2026-05-01Tnot-a-time' });
    expectFailure({ kind: 'date', start: '2026-5-1' });
    expectFailure({ kind: 'date', start: ' 2026-05-01 ' });
  });

  it('url rejects null, blank, non-http(s) schemes, invalid URLs, empty host, and >2000 length', () => {
    expectFailure({ kind: 'url', text: null });
    expectFailure({ kind: 'url', text: '' });
    expectFailure({ kind: 'url', text: '   ' });
    expectFailure({ kind: 'url', text: 'ftp://example.com' });
    expectFailure({ kind: 'url', text: 'javascript:alert(1)' });
    expectFailure({ kind: 'url', text: 'not a url' });
    expectFailure({ kind: 'url', text: 'mailto:a@b.co' });
    expectFailure({ kind: 'url', text: 'file:///tmp/doc' });
    expectFailure({ kind: 'url', text: 'https://example.com/' + 'a'.repeat(2000) });
  });

  it('email rejects multiple @, missing local/domain parts, whitespace, and bad lengths', () => {
    expectFailure({ kind: 'email', text: null });
    expectFailure({ kind: 'email', text: 'a@@b.co' });
    expectFailure({ kind: 'email', text: '@b.co' });
    expectFailure({ kind: 'email', text: 'a b@c.co' });
    expectFailure({ kind: 'email', text: 'a\tb@c.co' });
    expectFailure({ kind: 'email', text: 'ab' });
    expectFailure({ kind: 'email', text: 'ab@' });
    expectFailure({ kind: 'email', text: 'x'.repeat(65) + '@b.co' });
    expectFailure({ kind: 'email', text: 'x'.repeat(250) + '@b.co' });
  });

  it('phone rejects <3 digits (even at length 3), invalid chars, >32 length, and null', () => {
    expectFailure({ kind: 'phone', text: null });
    expectFailure({ kind: 'phone', text: '12' });
    expectFailure({ kind: 'phone', text: '+12' });
    expectFailure({ kind: 'phone', text: '12abc' });
    expectFailure({ kind: 'phone', text: 'abc' });
    expectFailure({ kind: 'phone', text: '123456789012345678901234567890123' });
  });
});

describe('normalizeNotionPropertyValue immutability and determinism', () => {
  it('does not mutate or throw on frozen multi_select names and returns an independent array', () => {
    const names = Object.freeze([' A ', 'B']);
    const input: NotionPropertyInput = Object.freeze({ kind: 'multi_select', names });
    const out = normalizeNotionPropertyValue(input);
    expect(out.ok).toBe(true);
    if (!out.ok || !Array.isArray(out.value)) {
      throw new Error('Expected ok string[] result');
    }
    expect(out.value).toEqual(['A', 'B']);
    expect(out.value).not.toBe(names);

    out.value.push('Z');
    expect(out.value).toEqual(['A', 'B', 'Z']);
    expect(names).toEqual([' A ', 'B']);
    expect(names.length).toBe(2);
  });

  it('accepts deeply frozen inputs for all kinds without mutating them', () => {
    const inputs: readonly NotionPropertyInput[] = [
      Object.freeze({ kind: 'title', plainText: ' Hello ' }),
      Object.freeze({ kind: 'text', plainText: 'Hello' }),
      Object.freeze({ kind: 'number', value: 7 }),
      Object.freeze({ kind: 'select', name: ' A ' }),
      Object.freeze({ kind: 'status', name: ' B ' }),
      Object.freeze({ kind: 'multi_select', names: Object.freeze([' X ', 'Y']) }),
      Object.freeze({ kind: 'checkbox', value: false }),
      Object.freeze({ kind: 'date', start: '2026-05-01' }),
      Object.freeze({ kind: 'url', text: 'https://example.com/a' }),
      Object.freeze({ kind: 'email', text: ' a@b.co ' }),
      Object.freeze({ kind: 'phone', text: '+1 234 567' }),
    ];
    for (const input of inputs) {
      const first = normalizeNotionPropertyValue(input);
      const second = normalizeNotionPropertyValue(input);
      expect(first).toEqual(second);
      expect(first.ok).toBe(true);
    }
  });
});
