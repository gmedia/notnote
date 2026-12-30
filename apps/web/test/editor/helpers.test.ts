import { describe, expect, it } from 'vitest';
import { COLOR_NAMES } from '@notnote/editor';
import { notionColorStyle } from '@notnote/ui';
import { CODE_LANGUAGES, languageChoices, readLanguage } from '../../src/editor/code-languages.js';
import { changesPlace, isInside } from '../../src/editor/drop-target.js';
import { EDITOR_CSS } from '../../src/editor/editor-styles.js';
import { CALLOUT_ICONS, nextIcon } from '../../src/editor/emoji-menu.js';
import { placeFloating } from '../../src/editor/floating.js';
import { HIGHLIGHT_COLORS, TEXT_COLORS } from '../../src/editor/inline-commands.js';
import { imageUrl, isAllowedLink, readLinkInput } from '../../src/editor/links.js';
import { nextItem } from '../../src/components/editor/popup-menu.js';
import { build, doc, p } from './documents.js';

describe('links', () => {
  it.each(['https://example.com', 'http://a.b/c?d#e', 'mailto:a@b.c', '/page', '#part', 'page/x'])(
    'allows %j',
    (href) => expect(isAllowedLink(href)).toBe(true),
  );
  it.each([
    'javascript:alert(1)',
    'java\tscript:alert(1)',
    ' JavaScript:x',
    'data:text/html,x',
    'ftp://a.b',
    'tel:1',
    'vbscript:x',
    '',
  ])('refuses %j', (href) => expect(isAllowedLink(href)).toBe(false));
  it.each([
    ['https://example.com/a', 'https://example.com/a'],
    ['example.com', 'https://example.com/'],
    [' example.com:8080/a?b ', 'https://example.com:8080/a?b'],
    ['a@example.com', 'mailto:a@example.com'],
    ['mailto:a@example.com', 'mailto:a@example.com'],
  ])('reads %j as %j', (input, href) => expect(readLinkInput(input)).toBe(href));
  it.each([
    '',
    'word',
    'two words.com',
    'javascript:alert(1)',
    'javascript:a.b',
    'ftp://example.com',
    '/page',
    '//example.com',
  ])('does not read %j as a link', (input) => expect(readLinkInput(input)).toBeNull());
  it('allows only addresses of the web for images', () => {
    expect(imageUrl('https://example.com/a.png')).toBe('https://example.com/a.png');
    for (const value of ['mailto:a@b.c', 'data:image/png;base64,AA', 'a.png', '', null, 1]) {
      expect(imageUrl(value)).toBeNull();
    }
  });
});

describe('code languages', () => {
  it('reads other names, and keeps what it does not know', () => {
    expect(['TS', 'c++', 'yml', 'sh', 'Rust', 'zig'].map(readLanguage)).toEqual([
      'typescript',
      'cpp',
      'yaml',
      'bash',
      'rust',
      'zig',
    ]);
    for (const value of ['', 'plain text', 'TEXT', null, undefined])
      expect(readLanguage(value)).toBeNull();
    expect(readLanguage('constructor')).toBe('constructor');
  });
  it('offers an unknown language only where it is used', () => {
    expect(languageChoices(null)).toEqual(CODE_LANGUAGES);
    expect(languageChoices('rust')).toEqual(CODE_LANGUAGES);
    expect(languageChoices('zig').at(-1)).toEqual({ id: 'zig', label: 'zig' });
  });
});

describe('placeFloating', () => {
  const bounds = { top: 0, left: 0, width: 400, height: 300 };
  const size = { width: 100, height: 50 };
  const place = (top: number, left: number, prefer: 'above' | 'below') =>
    placeFloating({ anchor: { top, left, width: 10, height: 20 }, size, bounds, prefer });
  it('uses the side it prefers, unless there is no space', () => {
    expect(place(100, 20, 'above')).toEqual({ top: 44, left: 20 });
    expect(place(10, 20, 'above')).toEqual({ top: 36, left: 20 });
    expect(place(100, 20, 'below')).toEqual({ top: 126, left: 20 });
    expect(place(270, 20, 'below')).toEqual({ top: 214, left: 20 });
  });
  it('stays between the left and the right edge', () => {
    expect(place(100, 390, 'below').left).toBe(300);
    expect(place(100, -5, 'below').left).toBe(0);
  });
});

describe('keys in menus', () => {
  it('go around in a list', () => {
    expect(nextItem(0, 3, 'ArrowDown')).toBe(1);
    expect(nextItem(2, 3, 'ArrowDown')).toBe(0);
    expect(nextItem(0, 3, 'ArrowUp')).toBe(2);
    expect(nextItem(-1, 3, 'ArrowUp')).toBe(2);
    expect(nextItem(1, 3, 'Home')).toBe(0);
    expect(nextItem(1, 3, 'End')).toBe(2);
    expect(nextItem(1, 3, 'a')).toBeNull();
    expect(nextItem(0, 0, 'ArrowDown')).toBeNull();
  });
  it('go through the rows of the icons', () => {
    const { length } = CALLOUT_ICONS;
    expect(nextIcon(0, 'ArrowDown', length)).toBe(8);
    expect(nextIcon(0, 'ArrowLeft', length)).toBe(length - 1);
    expect(nextIcon(0, 'x', length)).toBeNull();
    expect(new Set(CALLOUT_ICONS).size).toBe(length);
  });
});

describe('colors', () => {
  it('all have a style in the theme', () => {
    expect(TEXT_COLORS).toHaveLength(COLOR_NAMES.length + 1);
    expect(HIGHLIGHT_COLORS).toHaveLength(COLOR_NAMES.length);
    for (const { color } of [...TEXT_COLORS, ...HIGHLIGHT_COLORS]) {
      if (color === null) continue;
      expect(notionColorStyle(color)).not.toEqual({});
      expect(EDITOR_CSS).toContain(`[data-color='${color}']`);
    }
  });
});

describe('drop target', () => {
  it('knows which places change nothing', () => {
    const page = build(doc(p('ab'), p('cd'), p('ef')));
    const block = { pos: 4, node: page.child(1) };
    expect([0, 4, 8, 12].map((gap) => changesPlace(page, block, gap))).toEqual([
      true,
      false,
      false,
      true,
    ]);
    expect(changesPlace(page, block, 13)).toBe(false);
    expect([3, 4, 7, 8].map((pos) => isInside(block, pos))).toEqual([false, true, true, false]);
  });
});
