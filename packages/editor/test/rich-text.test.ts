import { describe, expect, it } from 'vitest';
import { COLOR_NAMES, isInlineColor, webUrl } from '../src/index';

describe('webUrl', () => {
  it.each([
    ['https://example.com', 'https://example.com/'],
    [' http://example.com/a b ', 'http://example.com/a%20b'],
    ['mailto:a@example.com', 'mailto:a@example.com'],
  ])('reads %j as %j', (value, expected) => {
    expect(webUrl(value)).toBe(expected);
  });

  it.each([
    '',
    'example.com',
    '/page',
    '#part',
    'javascript:alert(1)',
    'java\nscript:alert(1)',
    'data:text/html,a',
    'ftp://example.com',
    'tel:123',
  ])('refuses %j', (value) => {
    expect(webUrl(value)).toBeNull();
  });
});

describe('isInlineColor', () => {
  it('knows every color as text and as background', () => {
    for (const name of COLOR_NAMES) {
      expect(isInlineColor(name)).toBe(true);
      expect(isInlineColor(`${name}_background`)).toBe(true);
    }
  });

  it.each(['default', 'Red', 'red_', '#ff0000', '', null, undefined, 1])('refuses %j', (value) => {
    expect(isInlineColor(value)).toBe(false);
  });
});
