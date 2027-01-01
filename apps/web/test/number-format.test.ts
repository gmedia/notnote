import { describe, expect, it } from 'vitest';
import {
  browserLocale,
  formatCellValue,
  formatComputedCellValue,
  formatNumber,
} from '../src/number-format.js';

const plain = (text: string) => text.split('\u00a0').join(' ');

describe('formatNumber', () => {
  it('formats plain numbers with the locale and keeps all digits', () => {
    expect(formatNumber(1234.5, 'plain', 'en-US')).toBe('1234.5');
    expect(formatNumber(1234.5, 'plain', 'de-DE')).toBe('1234,5');
    expect(formatNumber(1234.5, 'plain', 'id-ID')).toBe('1234,5');
    expect(formatNumber(0.123456789012345, 'plain', 'en-US')).toBe('0.123456789012345');
    expect(formatNumber(12, undefined, 'en-US')).toBe('12');
    expect(formatNumber(12, 'unknown', 'en-US')).toBe('12');
  });

  it('formats integer and two-decimal numbers with the locale', () => {
    expect(formatNumber(1234.5, 'integer', 'en-US')).toBe('1,235');
    expect(formatNumber(1234.4, 'integer', 'en-US')).toBe('1,234');
    expect(formatNumber(1234.5, 'integer', 'de-DE')).toBe('1.235');
    expect(formatNumber(1234.5, 'decimal2', 'en-US')).toBe('1,234.50');
    expect(formatNumber(1234.5, 'decimal2', 'de-DE')).toBe('1.234,50');
    expect(formatNumber(0, 'decimal2', 'id-ID')).toBe('0,00');
  });

  it('formats percent and currencies with the locale', () => {
    expect(formatNumber(0.1234, 'percent', 'en-US')).toBe('12.34%');
    expect(formatNumber(0.5, 'percent', 'id-ID')).toBe('50%');
    expect(plain(formatNumber(1234.5, 'idr', 'en-US'))).toBe('IDR 1,235');
    expect(plain(formatNumber(1234.5, 'idr', 'id-ID'))).toBe('Rp 1.235');
    expect(plain(formatNumber(1234.5, 'usd', 'en-US'))).toBe('$1,234.50');
    expect(plain(formatNumber(1234.5, 'eur', 'de-DE'))).toBe('1.234,50 €');
  });

  it('returns an empty text for values that are not finite numbers', () => {
    expect(formatNumber(Number.NaN, 'plain', 'en-US')).toBe('');
    expect(formatNumber(Number.POSITIVE_INFINITY, 'usd', 'en-US')).toBe('');
  });

  it('falls back to en-US for an unknown locale and uses the browser locale by default', () => {
    expect(formatNumber(1234.5, 'integer', 'not a locale!')).toBe('1,235');
    expect(formatNumber(1234.5, 'integer')).toBe(formatNumber(1234.5, 'integer', browserLocale()));
  });
});

describe('formatCellValue', () => {
  it('formats number columns with their config and leaves other values alone', () => {
    expect(formatCellValue('number', { format: 'usd' }, 12.5, 'en-US')).toBe('$12.50');
    expect(formatCellValue('number', undefined, 12.5, 'en-US')).toBe('12.5');
    expect(formatCellValue('number', { format: 'usd' }, '12.5', 'en-US')).toBe('12.5');
    expect(formatCellValue('text', { format: 'usd' }, 12.5, 'en-US')).toBe('12.5');
    expect(formatCellValue('select', {}, ['a', 'b'], 'en-US')).toBe('a, b');
  });

  it('formats formula and rollup numbers with a column format, and errors with their reason', () => {
    expect(
      formatCellValue('formula', { format: 'usd' }, { type: 'number', value: 12.5 }, 'en-US'),
    ).toBe('$12.50');
    expect(formatCellValue('formula', {}, { type: 'number', value: 12.5 }, 'en-US')).toBe('12.5');
    expect(formatCellValue('formula', undefined, { type: 'text', value: 'hello' }, 'en-US')).toBe(
      'hello',
    );
    expect(
      formatCellValue('formula', undefined, { type: 'error', code: 'division_by_zero' }, 'en-US'),
    ).toBe('Error: The formula divided by zero');
    expect(
      formatComputedCellValue(
        'formula',
        { format: 'integer' },
        { type: 'number', value: 2.4 },
        'en-US',
      ),
    ).toEqual({ text: '2', reason: null });
    expect(
      formatComputedCellValue('formula', {}, { type: 'error', code: 'division_by_zero' }),
    ).toEqual({
      text: 'Error: The formula divided by zero',
      reason: 'The formula divided by zero',
    });
  });
});
