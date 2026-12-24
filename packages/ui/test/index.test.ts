import { describe, expect, it } from 'vitest';
import { colors, fontSizes, radii, spacing, themeCss, themes } from '../src/index';

describe('design tokens', () => {
  it('exposes spacing and radius scales', () => {
    expect(spacing[4]).toBe('16px');
    expect(radii.full).toBe('9999px');
  });

  it('uses CSS variables for theming', () => {
    expect(colors.accent).toMatch(/^var\(--nn-/);
  });

  it('keeps type sizes ordered', () => {
    expect(parseInt(fontSizes.xs, 10)).toBeLessThan(parseInt(fontSizes.xxl, 10));
  });
});

const EXPECTED_THEMES = {
  light: {
    background: '#ffffff',
    surface: '#f9f9fb',
    border: '#d9d9e0',
    text: '#1c2024',
    textMuted: '#60646c',
    accent: '#0d74ce',
    danger: '#ce2c31',
  },
  dark: {
    background: '#111113',
    surface: '#18191b',
    border: '#363a3f',
    text: '#edeef0',
    textMuted: '#b0b4ba',
    accent: '#70b8ff',
    danger: '#ff9592',
  },
};

const THEME_NAMES = ['light', 'dark'] as const;
const TEXT_TOKENS = ['text', 'textMuted', 'accent', 'danger'] as const;
const BACKGROUND_TOKENS = ['background', 'surface'] as const;

interface StyleRule {
  readonly media: string;
  readonly selector: string;
  readonly declarations: readonly string[];
}

function readDeclarations(body: string): string[] {
  const declarations: string[] = [];
  const rest = body.replace(/([\w-]+)\s*:([^:;]+);/g, (_match, name: string, value: string) => {
    declarations.push(`${name}: ${value.trim()}`);
    return '';
  });
  expect(rest.trim()).toBe('');
  return declarations;
}

function readRules(css: string, media = ''): StyleRule[] {
  const rules: StyleRule[] = [];
  const rest = css
    .replace(
      /@media([^{}]+)\{((?:[^{}]+\{[^{}]*\})+)\s*\}/g,
      (_match, condition: string, body: string) => {
        rules.push(...readRules(body, condition.trim()));
        return '';
      },
    )
    .replace(/([^{}]+)\{([^{}]*)\}/g, (_match, selector: string, body: string) => {
      rules.push({ media, selector: selector.trim(), declarations: readDeclarations(body) });
      return '';
    });
  expect(rest.trim()).toBe('');
  return rules;
}

function variableName(reference: string): string {
  const name = /^var\((--nn-[a-z]+(?:-[a-z]+)*)\)$/.exec(reference)?.[1];
  if (name === undefined) {
    throw new Error(`Not a plain reference to a variable: ${reference}`);
  }
  return name;
}

function expectedDeclarations(theme: 'light' | 'dark'): string[] {
  const values: Record<string, string> = EXPECTED_THEMES[theme];
  const variables = Object.entries(colors).map(
    ([token, reference]) => `${variableName(reference)}: ${values[token]}`,
  );
  return [`color-scheme: ${theme}`, ...variables];
}

function channel(color: string, start: number): number {
  const value = parseInt(color.slice(start, start + 2), 16) / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function luminance(color: string): number {
  return 0.2126 * channel(color, 1) + 0.7152 * channel(color, 3) + 0.0722 * channel(color, 5);
}

function contrast(first: string, second: string): number {
  const lighter = Math.max(luminance(first), luminance(second));
  const darker = Math.min(luminance(first), luminance(second));
  return (lighter + 0.05) / (darker + 0.05);
}

describe('light and dark theme', () => {
  it('gives every color token its value in both themes', () => {
    expect(themes).toEqual(EXPECTED_THEMES);
    for (const theme of THEME_NAMES) {
      expect(Object.keys(themes[theme]).sort()).toEqual(Object.keys(colors).sort());
      for (const value of Object.values(themes[theme])) {
        expect(value).toMatch(/^#[0-9a-f]{6}$/);
      }
    }
  });

  it('keeps text readable on both backgrounds', () => {
    expect(contrast('#d9d9e0', '#ffffff')).toBeCloseTo(1.4, 2);
    expect(contrast('#ffffff', '#70b8ff')).toBeCloseTo(2.1, 2);

    const ratios = THEME_NAMES.flatMap((theme) =>
      TEXT_TOKENS.flatMap((text) =>
        BACKGROUND_TOKENS.map((background) => ({
          pair: `${theme}: ${text} on ${background}`,
          ratio: contrast(themes[theme][text], themes[theme][background]),
        })),
      ),
    );

    expect(ratios).toHaveLength(16);
    for (const { pair, ratio } of ratios) {
      expect(ratio, pair).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('writes one light rule and two dark rules', () => {
    const places = readRules(themeCss()).map(({ media, selector }) => `${media} ${selector}`);

    expect(places.sort()).toEqual(
      [
        ' :root',
        "(prefers-color-scheme: dark) :root:not([data-theme='light'])",
        " :root[data-theme='dark']",
      ].sort(),
    );
  });

  it.each([
    [':root', 'light'],
    [":root:not([data-theme='light'])", 'dark'],
    [":root[data-theme='dark']", 'dark'],
  ] as const)('defines every variable and the color scheme in %s', (selector, theme) => {
    const rule = readRules(themeCss()).find((candidate) => candidate.selector === selector);

    expect(rule?.declarations.toSorted()).toEqual(expectedDeclarations(theme).sort());
  });

  it('writes no character that could end a style element', () => {
    expect(themeCss()).not.toContain('<');
  });
});
