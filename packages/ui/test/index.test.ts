import { describe, expect, it } from 'vitest';
import {
  colors,
  fontSizes,
  notionColorCss,
  notionColorStyle,
  radii,
  spacing,
  themeCss,
  themes,
} from '../src/index';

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
    grayText: '#646464',
    grayBackground: '#f0f0f0',
    brownText: '#815e46',
    brownBackground: '#f6eee7',
    orangeText: '#cc4e00',
    orangeBackground: '#ffefd6',
    yellowText: '#9e6c00',
    yellowBackground: '#fffab8',
    greenText: '#218358',
    greenBackground: '#e6f6eb',
    blueText: '#0d74ce',
    blueBackground: '#e6f4fe',
    purpleText: '#8145b5',
    purpleBackground: '#f7edfe',
    pinkText: '#c2298a',
    pinkBackground: '#fee9f5',
    redText: '#ce2c31',
    redBackground: '#feebec',
  },
  dark: {
    background: '#111113',
    surface: '#18191b',
    border: '#363a3f',
    text: '#edeef0',
    textMuted: '#b0b4ba',
    accent: '#70b8ff',
    danger: '#ff9592',
    grayText: '#b4b4b4',
    grayBackground: '#222222',
    brownText: '#dbb594',
    brownBackground: '#28211d',
    orangeText: '#ffa057',
    orangeBackground: '#331e0b',
    yellowText: '#f5e147',
    yellowBackground: '#2d2305',
    greenText: '#3dd68c',
    greenBackground: '#132d21',
    blueText: '#70b8ff',
    blueBackground: '#0d2847',
    purpleText: '#d19dff',
    purpleBackground: '#301c3b',
    pinkText: '#ff8dcc',
    pinkBackground: '#37172f',
    redText: '#ff9592',
    redBackground: '#3b1219',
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

const EXPECTED_COLORS = {
  background: 'var(--nn-background)',
  surface: 'var(--nn-surface)',
  border: 'var(--nn-border)',
  text: 'var(--nn-text)',
  textMuted: 'var(--nn-text-muted)',
  accent: 'var(--nn-accent)',
  danger: 'var(--nn-danger)',
  grayText: 'var(--nn-gray-text)',
  grayBackground: 'var(--nn-gray-background)',
  brownText: 'var(--nn-brown-text)',
  brownBackground: 'var(--nn-brown-background)',
  orangeText: 'var(--nn-orange-text)',
  orangeBackground: 'var(--nn-orange-background)',
  yellowText: 'var(--nn-yellow-text)',
  yellowBackground: 'var(--nn-yellow-background)',
  greenText: 'var(--nn-green-text)',
  greenBackground: 'var(--nn-green-background)',
  blueText: 'var(--nn-blue-text)',
  blueBackground: 'var(--nn-blue-background)',
  purpleText: 'var(--nn-purple-text)',
  purpleBackground: 'var(--nn-purple-background)',
  pinkText: 'var(--nn-pink-text)',
  pinkBackground: 'var(--nn-pink-background)',
  redText: 'var(--nn-red-text)',
  redBackground: 'var(--nn-red-background)',
};

const NOTION_COLORS = [
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
] as const;

describe('Notion colors', () => {
  it('has a text and a background token for each of the nine names', () => {
    expect(Object.keys(EXPECTED_COLORS)).toHaveLength(25);
    expect(colors).toStrictEqual(EXPECTED_COLORS);
  });

  it('defines all 25 variables in each of the three rules', () => {
    const expected = Object.values(EXPECTED_COLORS).map(variableName).sort();
    const rules = readRules(themeCss());

    expect(rules).toHaveLength(3);
    for (const { selector, declarations } of rules) {
      const names = declarations
        .map((declaration) => declaration.slice(0, declaration.indexOf(':')))
        .filter((name) => name !== 'color-scheme');
      expect(names.sort(), selector).toEqual(expected);
    }
  });

  it('gives the style for each text and background color', () => {
    for (const name of NOTION_COLORS) {
      expect(notionColorStyle(name)).toStrictEqual({ color: `var(--nn-${name}-text)` });
      expect(notionColorStyle(`${name}_background`)).toStrictEqual({
        backgroundColor: `var(--nn-${name}-background)`,
      });
    }
  });

  it('gives no style for the default colors and for unknown names', () => {
    for (const name of [
      'default',
      'default_background',
      '',
      'teal',
      'Red',
      'red_',
      'constructor',
      '__proto__',
    ]) {
      expect(notionColorStyle(name), name).toStrictEqual({});
    }
  });

  it('keeps colored text and text on colored backgrounds readable', () => {
    const ratios = THEME_NAMES.flatMap((theme) =>
      NOTION_COLORS.flatMap((name) => [
        {
          pair: `${theme}: ${name}Text on background`,
          ratio: contrast(themes[theme][`${name}Text`], themes[theme].background),
        },
        {
          pair: `${theme}: text on ${name}Background`,
          ratio: contrast(themes[theme].text, themes[theme][`${name}Background`]),
        },
      ]),
    );

    expect(ratios).toHaveLength(36);
    for (const { pair, ratio } of ratios) {
      expect(ratio, pair).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('notionColorCss', () => {
  const expectedEntries = NOTION_COLORS.flatMap((name) => [
    { name, selector: `[data-color='${name}']`, declaration: `color: var(--nn-${name}-text)` },
    {
      name: `${name}_background`,
      selector: `[data-color='${name}_background']`,
      declaration: `background-color: var(--nn-${name}-background)`,
    },
  ]);

  it('writes 18 top-level rules in text-then-background order with one trailing line break', () => {
    const css = notionColorCss();
    const rules = readRules(css);

    expect(rules).toHaveLength(18);
    expect(rules.every((rule) => rule.media === '')).toBe(true);
    expect(rules.map((rule) => rule.selector)).toEqual(
      expectedEntries.map((entry) => entry.selector),
    );
    expect(css.length).toBe(1252);
    expect(css.endsWith('\n')).toBe(true);
    expect(css.endsWith('\n\n')).toBe(false);
    expect(css.split('\n')).toHaveLength(55);
    expect(css.split('\n').filter((line) => line !== '')).toHaveLength(54);
  });

  it('sets only the matching color or background-color variable in each rule', () => {
    const rules = readRules(notionColorCss());

    for (const { selector, declaration } of expectedEntries) {
      expect(rules.find((rule) => rule.selector === selector)?.declarations).toEqual([declaration]);
    }
    expect(rules.find((rule) => rule.selector === "[data-color='red']")?.declarations).toEqual([
      'color: var(--nn-red-text)',
    ]);
    expect(
      rules.find((rule) => rule.selector === "[data-color='red_background']")?.declarations,
    ).toEqual(['background-color: var(--nn-red-background)']);
  });

  it('matches notionColorStyle and uses only variables defined in every themeCss rule', () => {
    const rules = readRules(notionColorCss());
    const themeRules = readRules(themeCss());

    expect(themeCss().length).toBe(2425);
    expect(themeCss()).not.toContain('data-color');
    expect(themeRules).toHaveLength(3);

    for (const name of NOTION_COLORS) {
      const textStyle = notionColorStyle(name);
      const backgroundStyle = notionColorStyle(`${name}_background`);
      expect(textStyle.color).toBe(`var(--nn-${name}-text)`);
      expect(backgroundStyle.backgroundColor).toBe(`var(--nn-${name}-background)`);
      expect(
        rules.find((rule) => rule.selector === `[data-color='${name}']`)?.declarations,
      ).toEqual([`color: ${textStyle.color}`]);
      expect(
        rules.find((rule) => rule.selector === `[data-color='${name}_background']`)?.declarations,
      ).toEqual([`background-color: ${backgroundStyle.backgroundColor}`]);
    }

    const references = rules.flatMap((rule) =>
      rule.declarations.map((declaration) => declaration.slice(declaration.indexOf(' ') + 1)),
    );
    for (const reference of references) {
      const variable = variableName(reference);
      for (const themeRule of themeRules) {
        const names = themeRule.declarations
          .map((declaration) => declaration.slice(0, declaration.indexOf(':')))
          .filter((name) => name !== 'color-scheme');
        expect(names, themeRule.selector).toContain(variable);
      }
    }
  });

  it('omits default and teal rules and writes no less-than character', () => {
    const selectors = readRules(notionColorCss()).map((rule) => rule.selector);

    expect(selectors).not.toContain("[data-color='default']");
    expect(selectors).not.toContain("[data-color='default_background']");
    expect(selectors).not.toContain("[data-color='teal']");
    expect(notionColorCss()).not.toContain('<');
  });
});
